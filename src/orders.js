'use strict';
// Order lifecycle: placement, payment, fulfillment, refunds and cancellation.
const { get, all, run, insert, tx } = require('./db');
const settings = require('./settings');
const { token } = require('./utils');
const mailer = require('./mailer');

function addEvent(orderId, message, author = '') {
  return run('INSERT INTO order_events (order_id, message, author) VALUES (?, ?, ?)', orderId, message, author);
}

function orderName(order) {
  return `${settings.load('store').order_prefix}${order.number}`;
}

async function loadOrder(where, value) {
  const order = await get(`SELECT * FROM orders WHERE ${where} = ?`, value);
  if (!order) return null;
  order.name = orderName(order);
  order.shipping_address = JSON.parse(order.shipping_address || '{}');
  order.billing_address = JSON.parse(order.billing_address || '{}');
  [order.items, order.events, order.fulfillments, order.customer] = await Promise.all([
    all('SELECT * FROM order_items WHERE order_id = ? ORDER BY id', order.id),
    all('SELECT * FROM order_events WHERE order_id = ? ORDER BY id DESC', order.id),
    all('SELECT * FROM fulfillments WHERE order_id = ? ORDER BY id', order.id),
    order.customer_id ? get('SELECT * FROM customers WHERE id = ?', order.customer_id) : null,
  ]);
  return order;
}

const orderById = (id) => loadOrder('id', id);
const orderByToken = (t) => loadOrder('token', t);

// Find or create the customer record for a checkout email.
async function upsertCustomer({ email, first_name, last_name, phone, accepts_marketing }) {
  const existing = await get('SELECT * FROM customers WHERE email = ?', email);
  if (existing) {
    if (accepts_marketing && !existing.accepts_marketing) await run('UPDATE customers SET accepts_marketing = 1 WHERE id = ?', existing.id);
    return existing.id;
  }
  return insert('INSERT INTO customers (email, first_name, last_name, phone, accepts_marketing) VALUES (?, ?, ?, ?, ?)',
    email, first_name || '', last_name || '', phone || '', accepts_marketing ? 1 : 0);
}

/**
 * Places an order from a priced cart. Decrements inventory, increments discount usage
 * and records the customer. Throws (status 409) if stock ran out since the cart was built.
 */
async function createOrder({ cart, totals, contact, shippingAddress, billingAddress, shipping, discount, payment, note, customerId, source = 'web', giftCard = null, allowOversell = false, checkoutKey = null }) {
  const orderId = await tx(async () => {
    await get('SELECT pg_advisory_xact_lock(72001)'); // serializes order-number assignment
    const costs = new Map();
    // Units each variant must supply: the variant itself, or a bundle's components.
    const need = new Map();
    const bundles = await require('./bundles').componentsFor(cart.lines.map((l) => l.variant_id));
    for (const line of cart.lines) {
      const comps = bundles.get(line.variant_id);
      if (comps) for (const c of comps) need.set(c.variant_id, (need.get(c.variant_id) || 0) + c.quantity * line.quantity);
      else need.set(line.variant_id, (need.get(line.variant_id) || 0) + line.quantity);
    }
    // FOR UPDATE holds the rows (in id order, so concurrent checkouts can't deadlock) and nobody
    // else can take the last unit meanwhile.
    for (const id of [...need.keys()].sort((a, b) => a - b)) {
      const v = await get('SELECT v.*, p.title AS product_title FROM variants v JOIN products p ON p.id = v.product_id WHERE v.id = ? FOR UPDATE OF v', id);
      costs.set(id, v.cost);
      if (!allowOversell && v.track_inventory && !v.continue_selling && v.inventory_qty < need.get(id)) {
        const line = cart.lines.find((l) => l.variant_id === id);
        throw Object.assign(new Error(`Only ${Math.max(0, v.inventory_qty)} of ${line ? line.title : v.product_title} left in stock.`), { status: 409 });
      }
    }
    for (const line of cart.lines) {
      const comps = bundles.get(line.variant_id);
      if (comps) {
        const v = await get('SELECT cost FROM variants WHERE id = ?', line.variant_id);
        costs.set(line.variant_id, v.cost !== null ? v.cost : comps.every((c) => costs.get(c.variant_id) !== null && costs.get(c.variant_id) !== undefined) ? comps.reduce((sum, c) => sum + costs.get(c.variant_id) * c.quantity, 0) : null);
      } else if (!costs.has(line.variant_id)) costs.set(line.variant_id, (await get('SELECT cost FROM variants WHERE id = ?', line.variant_id)).cost);
    }
    // Walk-in point-of-sale customers may give no email; their order has no customer record.
    const cid = customerId || (!contact.email ? null : await upsertCustomer({
      email: contact.email,
      first_name: shippingAddress.first_name,
      last_name: shippingAddress.last_name,
      phone: contact.phone || shippingAddress.phone,
      accepts_marketing: contact.accepts_marketing,
    }));
    const last = await get('SELECT MAX(number) AS n FROM orders');
    const number = Math.max(1000, last.n || 1000) + 1;
    const id = await insert(`INSERT INTO orders (number, token, customer_id, email, phone, financial_status, currency, subtotal,
        discount_total, shipping_total, tax_total, total, discount_code, shipping_method, shipping_address,
        billing_address, payment_method, note, source, checkout_key) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    number, token(16), cid, contact.email, contact.phone || '', settings.load('store').currency,
    totals.subtotal, totals.discount_total, totals.shipping_total, totals.tax_total, totals.total,
    discount ? discount.code : '', shipping ? shipping.name : '', JSON.stringify(shippingAddress || {}),
    JSON.stringify(billingAddress || shippingAddress || {}), payment.name, note || '', source, checkoutKey || null);
    for (const line of cart.lines) {
      const comps = bundles.get(line.variant_id);
      const itemId = await insert(`INSERT INTO order_items (order_id, product_id, variant_id, title, variant_title, sku, image, price, quantity, requires_shipping, unit_cost,
          product_kind, properties, bundle_snapshot)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, id, line.product_id, line.variant_id, line.title, line.variant_title,
      line.sku, line.image, line.price, line.quantity, line.requires_shipping ? 1 : 0, costs.get(line.variant_id) ?? null,
      line.product_kind || 'standard', JSON.stringify(line.properties || {}), comps ? JSON.stringify(comps.map((c) => ({ variant_id: c.variant_id, quantity: c.quantity, title: c.title }))) : null);
      const production = require('./production');
      if (comps) {
        // A bundle takes its components' stock and production lots; its cost is theirs added up.
        let unitCost = 0;
        let known = true;
        for (const c of comps) {
          const actual = await production.allocateSale(itemId, c.variant_id, c.quantity * line.quantity, costs.get(c.variant_id) ?? null);
          if (actual === null || actual === undefined) known = false; else unitCost += actual * c.quantity;
          await run('UPDATE variants SET inventory_qty = inventory_qty - ? WHERE id = ? AND track_inventory = 1', c.quantity * line.quantity, c.variant_id);
        }
        if (known) await run('UPDATE order_items SET unit_cost = ? WHERE id = ?', unitCost, itemId);
        continue;
      }
      // Units made in production batches are drawn from their lots (oldest first) at their actual cost.
      const actual = await production.allocateSale(itemId, line.variant_id, line.quantity, costs.get(line.variant_id) ?? null);
      if (actual !== (costs.get(line.variant_id) ?? null)) await run('UPDATE order_items SET unit_cost = ? WHERE id = ?', actual, itemId);
      await run('UPDATE variants SET inventory_qty = inventory_qty - ? WHERE id = ? AND track_inventory = 1', line.quantity, line.variant_id);
    }
    if (giftCard && totals.total > 0) {
      // Gift cards can't buy gift cards (that would let a balance be turned into a new code).
      const payable = totals.total - cart.lines.filter((l) => l.product_kind === 'gift_card').reduce((sum, l) => sum + l.line_price, 0);
      const taken = await require('./giftcards').redeem(giftCard.id, id, Math.min(payable, giftCard.amount || payable), contact.email || 'POS');
      await run('UPDATE orders SET gift_card_total = ?, gift_card_id = ? WHERE id = ?', taken, giftCard.id, id);
    }
    if (discount) await run('UPDATE discounts SET used_count = used_count + 1 WHERE id = ?', discount.id);
    if (!cart.requires_shipping) await run("UPDATE orders SET fulfillment_status = 'fulfilled' WHERE id = ?", id);
    await addEvent(id, source === 'pos'
      ? `In-person sale${contact.email ? ` to ${contact.email}` : ''} paid by ${payment.name}.`
      : source === 'subscription' ? `Subscription delivery for ${contact.email}, billed by Stripe.`
        : `Order placed by ${contact.email} using ${payment.name}.`);
    return id;
  });

  const order = await orderById(orderId);
  if (order.email) await mailer.notify('order_confirmation', order.email, `Order ${order.name} confirmed`, 'order-confirmation', { order });
  const staffEmail = settings.load('notifications').staff_order_email;
  if (staffEmail) await mailer.notify(null, staffEmail, `[${settings.load('store').name}] New order ${order.name}`, 'staff-order', { order });
  return order;
}

async function markPaid(orderId, { ref = '', author = '' } = {}) {
  const order = await get('SELECT * FROM orders WHERE id = ?', orderId);
  if (!order || order.financial_status === 'paid') return;
  const claimed = await run("UPDATE orders SET financial_status = 'paid', payment_ref = COALESCE(NULLIF(?, ''), payment_ref) WHERE id = ? AND financial_status != 'paid'", ref, orderId);
  if (!claimed.changes) return;
  // Every payment also lands in the ledger used by financial reports; a gift card's share separately.
  const giftPart = order.gift_card_total || 0;
  if (order.total - giftPart > 0 || !giftPart) await run("INSERT INTO payments (order_id, amount, method, reference, kind, recorded_by) VALUES (?, ?, ?, ?, 'payment', ?)", orderId, order.total - giftPart, order.payment_method, ref || order.payment_ref || '', author || 'System');
  if (giftPart) await run("INSERT INTO payments (order_id, amount, method, reference, kind, recorded_by) VALUES (?, ?, 'Gift card', ?, 'payment', ?)", orderId, giftPart, `card ending ${(await get('SELECT last4 FROM gift_cards WHERE id = ?', order.gift_card_id) || {}).last4 || ''}`, author || 'System');
  await addEvent(orderId, `Payment of ${(order.total / 100).toFixed(2)} ${order.currency} was marked as received${giftPart ? ` (${(giftPart / 100).toFixed(2)} by gift card)` : ''}${ref ? ` (ref ${ref})` : ''}.`, author);
  await afterPaid(orderId);
}

// Paid orders release what was bought online: gift card codes and download links.
async function afterPaid(orderId) {
  try {
    await require('./giftcards').issueForOrder(orderId);
    await require('./downloads').grantForOrder(orderId);
  } catch (err) {
    console.error('[after paid]', orderId, err.message);
    await addEvent(orderId, `Couldn't finish issuing gift cards or downloads: ${err.message}. Open the order to retry.`);
  }
}

// items: [{ id, quantity }] of order_items to fulfill; empty = everything remaining.
async function fulfill(orderId, { items = [], tracking_company = '', tracking_number = '', tracking_url = '', notify = true, author = '' }) {
  const order = await orderById(orderId);
  if (!order) return null;
  const wanted = new Map(items.map((i) => [Number(i.id), Number(i.quantity)]));
  const fulfilled = [];
  await tx(async () => {
    for (const item of order.items) {
      const remaining = item.quantity - item.fulfilled_qty;
      const qty = wanted.size ? Math.min(remaining, wanted.get(item.id) || 0) : remaining;
      if (qty > 0) {
        await run('UPDATE order_items SET fulfilled_qty = fulfilled_qty + ? WHERE id = ?', qty, item.id);
        fulfilled.push({ id: item.id, title: item.title, variant_title: item.variant_title, quantity: qty });
      }
    }
    if (!fulfilled.length) return;
    await run('INSERT INTO fulfillments (order_id, tracking_company, tracking_number, tracking_url, items) VALUES (?, ?, ?, ?, ?)',
      orderId, tracking_company, tracking_number, tracking_url, JSON.stringify(fulfilled));
    const left = (await get('SELECT SUM(quantity - fulfilled_qty) AS n FROM order_items WHERE order_id = ?', orderId)).n;
    await run('UPDATE orders SET fulfillment_status = ? WHERE id = ?', left > 0 ? 'partial' : 'fulfilled', orderId);
    await addEvent(orderId, `${fulfilled.reduce((s, i) => s + i.quantity, 0)} item(s) fulfilled${tracking_number ? ` — tracking ${tracking_company} ${tracking_number}` : ''}.`, author);
  });
  if (fulfilled.length && notify) {
    const fresh = await orderById(orderId);
    await mailer.notify('shipping_confirmation', fresh.email, `Your order ${fresh.name} is on the way`, 'shipping-confirmation', {
      order: fresh, fulfillment: { tracking_company, tracking_number, tracking_url, items: fulfilled },
    });
  }
  return fulfilled;
}

async function restockItems(order) {
  for (const item of order.items) {
    if (item.bundle_snapshot) {
      for (const c of JSON.parse(item.bundle_snapshot)) await run('UPDATE variants SET inventory_qty = inventory_qty + ? WHERE id = ? AND track_inventory = 1', c.quantity * item.quantity, c.variant_id);
    } else if (item.variant_id) await run('UPDATE variants SET inventory_qty = inventory_qty + ? WHERE id = ? AND track_inventory = 1', item.quantity, item.variant_id);
    await require('./production').returnSale(item.id);
  }
}

async function refund(orderId, { amount, restock = false, reason = '', author = '' }) {
  const order = await orderById(orderId);
  if (!order) return;
  const refundable = order.total - order.refunded_total;
  const value = Math.min(Math.max(0, amount | 0), refundable);
  if (value <= 0 && !restock) return;
  await tx(async () => {
    if (restock) await restockItems(order);
    const refunded = order.refunded_total + value;
    const status = refunded >= order.total ? 'refunded' : refunded > 0 ? 'partially_refunded' : order.financial_status;
    await run('UPDATE orders SET refunded_total = ?, financial_status = ? WHERE id = ?', refunded, status, orderId);
    if (value > 0) await run("INSERT INTO payments (order_id, amount, method, reference, kind, recorded_by) VALUES (?, ?, ?, ?, 'refund', ?)", orderId, -value, order.payment_method, reason, author || 'System');
    await addEvent(orderId, `Refunded ${(value / 100).toFixed(2)} ${order.currency}${restock ? ' and restocked items' : ''}${reason ? ` — ${reason}` : ''}.`, author);
  });
}

async function cancel(orderId, { restock = true, reason = '', author = '', notify = true } = {}) {
  const order = await orderById(orderId);
  if (!order || order.status === 'cancelled') return;
  await tx(async () => {
    if (restock) await restockItems(order);
    // Gift card balance used on an unpaid order goes back on the card.
    if (order.financial_status !== 'paid' && order.gift_card_total) await require('./giftcards').restoreForOrder(orderId, author);
    const financial = order.financial_status === 'paid' ? order.financial_status : 'voided';
    await run("UPDATE orders SET status = 'cancelled', cancelled_at = now(), financial_status = ? WHERE id = ?", financial, orderId);
    await addEvent(orderId, `Order cancelled${reason ? ` — ${reason}` : ''}${restock ? '; items restocked' : ''}.`, author);
  });
  if (notify) await mailer.notify('order_cancelled', order.email, `Order ${order.name} has been cancelled`, 'order-cancelled', { order, reason });
}

module.exports = { orderById, orderByToken, orderName, createOrder, markPaid, afterPaid, fulfill, refund, cancel, addEvent, upsertCustomer };
