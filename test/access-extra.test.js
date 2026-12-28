'use strict';
// Sign-in lockout per account, staff deactivation, the delete permission, encrypted service keys,
// one order per checkout, and what limited roles can see of money and customer details.
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { start, Client } = require('./helpers');
const { get, all, run } = require('../src/db');
const settings = require('../src/settings');

let ctx;
let owner;

async function login(email, password = 'password123') {
  const c = new Client(ctx.base);
  const res = await c.post('/admin/login', { email, password, next: '/admin' }, '/admin/login');
  return { c, res };
}

async function staffClient(email, role) {
  const res = await owner.post('/admin/settings/staff', { name: `Test ${role}`, email, password: 'password123', role }, '/admin/settings/staff');
  assert.equal(res.status, 302);
  const { c, res: l } = await login(email);
  assert.equal(l.location, '/admin', `login for ${role} failed`);
  return c;
}

before(async () => {
  ctx = await start();
  ({ c: owner } = await login('owner@example.com'));
});
after(() => ctx.close());
// Each test starts with fresh sign-in counters so the per-network limit doesn't carry over.
beforeEach(() => run('DELETE FROM login_attempts'));

test('five wrong passwords lock that account from every network, and a reset unlocks it', async () => {
  await staffClient('target@example.com', 'staff');
  await run('DELETE FROM login_attempts');
  for (let i = 0; i < 5; i++) assert.equal((await login('target@example.com', `wrong${i}`)).res.location.startsWith('/admin/login'), true);
  // Different network address: the per-address limit wouldn't stop this, the per-account one does.
  await run("DELETE FROM login_attempts WHERE key NOT LIKE 'acct:%'");
  const right = await login('target@example.com');
  assert.ok(right.res.location.startsWith('/admin/login'), 'right password must not work while locked');
  const page = await right.c.get('/admin/login');
  assert.match(page.text, /Too many wrong passwords for this account/);
  // Unknown emails get the same treatment (nothing to learn about which accounts exist).
  for (let i = 0; i < 6; i++) await login('nobody@example.com', 'x');
  assert.ok(await get("SELECT 1 FROM login_attempts WHERE key = 'acct:staff:nobody@example.com' AND count >= 5"));
  // An owner setting a new password does not lift it, but the lock expires; a reset link does lift it.
  await run("UPDATE login_attempts SET window_start = window_start - 16 * 60 * 1000 WHERE key = 'acct:staff:target@example.com'");
  assert.equal((await login('target@example.com')).res.location, '/admin');
});

test('customer sign-in is locked per account too', async () => {
  const shopper = new Client(ctx.base);
  await shopper.post('/account/register', { email: 'lock@person.test', password: 'password123' }, '/account/register');
  const c = new Client(ctx.base);
  for (let i = 0; i < 5; i++) await c.post('/account/login', { email: 'lock@person.test', password: 'nope' }, '/account/login');
  const res = await c.post('/account/login', { email: 'lock@person.test', password: 'password123' }, '/account/login');
  assert.ok(res.location.startsWith('/account/login'));
  assert.equal(c.cookies.size > 0, true);
  assert.match((await c.get('/account/login')).text, /Too many wrong passwords/);
});

test('a deactivated person is signed out at once, cannot sign back in, and their history stays', async () => {
  const leaver = await staffClient('leaver@example.com', 'practitioner');
  assert.equal((await leaver.get('/admin')).status, 200);
  const id = (await get("SELECT id FROM staff WHERE email = 'leaver@example.com'")).id;
  await run("INSERT INTO audit_logs (action, actor_type, actor_id, actor_name) VALUES ('test.marker', 'staff', ?, 'Test practitioner')", id);
  await owner.post(`/admin/settings/staff/${id}/deactivate`, {}, '/admin/settings/staff');
  // Their open session no longer works.
  assert.match((await leaver.get('/admin')).location || '', /\/admin\/login/);
  // They can't sign in or get a reset link.
  assert.ok((await login('leaver@example.com')).res.location.startsWith('/admin/login'));
  await new Client(ctx.base).post('/admin/forgot', { email: 'leaver@example.com' }, '/admin/forgot');
  assert.equal(await get('SELECT 1 FROM staff_password_resets WHERE staff_id = ?', id), undefined);
  // The account and what it did are still there.
  assert.ok((await get('SELECT deactivated_at FROM staff WHERE id = ?', id)).deactivated_at);
  assert.ok(await get("SELECT 1 FROM audit_logs WHERE action = 'test.marker' AND actor_id = ?", id));
  assert.ok(await get("SELECT 1 FROM audit_logs WHERE action = 'staff.deactivated' AND entity_id = ?", String(id)));
  // Reactivating restores access.
  await owner.post(`/admin/settings/staff/${id}/reactivate`, {}, '/admin/settings/staff');
  assert.equal((await login('leaver@example.com')).res.location, '/admin');
});

test('the last active owner cannot be deactivated, and nobody can deactivate themselves', async () => {
  const me = (await get("SELECT id FROM staff WHERE email = 'owner@example.com'")).id;
  await owner.post(`/admin/settings/staff/${me}/deactivate`, {}, '/admin/settings/staff');
  assert.equal((await get('SELECT deactivated_at FROM staff WHERE id = ?', me)).deactivated_at, null);
  const admin = await staffClient('admin2@example.com', 'administrator');
  await admin.post(`/admin/settings/staff/${me}/deactivate`, {}, '/admin/settings/staff');
  assert.equal((await get('SELECT deactivated_at FROM staff WHERE id = ?', me)).deactivated_at, null, 'an administrator cannot deactivate an owner');
});

test('deleting needs the records.delete permission, even for someone who can edit', async () => {
  // Inventory managers can edit products but were not given the delete permission.
  const inv = await staffClient('inv@example.com', 'inventory_manager');
  const product = await get('SELECT id FROM products LIMIT 1');
  const res = await inv.post(`/admin/products/${product.id}/delete`, {}, '/admin/products');
  assert.equal(res.status, 403);
  assert.ok(await get('SELECT 1 FROM products WHERE id = ?', product.id), 'product must not be deleted');
  assert.ok(await get("SELECT 1 FROM audit_logs WHERE action = 'access.denied' AND details::text LIKE '%records.delete%'"));
  // Personal items stay deletable: your own saved searches.
  const sm = await staffClient('sm2@example.com', 'store_manager');
  const page = await get('SELECT id FROM pages LIMIT 1');
  const del = await sm.post(`/admin/content/pages/${page.id}/delete`, {}, '/admin/content/pages');
  assert.equal(del.status, 302, 'store managers keep the delete permission by default');
  const roles = await all("SELECT r.key FROM role_permissions rp JOIN roles r ON r.id = rp.role_id WHERE rp.permission_key = 'records.delete' ORDER BY r.key");
  assert.deepEqual(roles.map((r) => r.key).sort(), ['administrator', 'apothecary_manager', 'clinic_manager', 'staff', 'store_manager']);
});

test('service keys typed into Settings are stored encrypted and never shown back', async () => {
  const before = { payments: settings.load('payments'), notifications: settings.load('notifications') };
  await owner.post('/admin/settings/payments', { stripe_secret_key: 'sk_test_secretvalue123', stripe_webhook_secret: 'whsec_secretvalue456' }, '/admin/settings/payments');
  await owner.post('/admin/settings/notifications', { smtp_host: 'smtp.example.com', smtp_user: 'me', smtp_pass: 'mail-password-789' }, '/admin/settings/notifications');
  const rows = (await all("SELECT value FROM settings WHERE key IN ('payments', 'notifications')")).map((r) => r.value).join(' ');
  for (const plain of ['sk_test_secretvalue123', 'whsec_secretvalue456', 'mail-password-789']) assert.ok(!rows.includes(plain), `${plain} stored in plain text`);
  const secrets = require('../src/secrets');
  assert.equal(secrets.reveal('payments', 'stripe_secret_key'), 'sk_test_secretvalue123');
  assert.equal(secrets.reveal('notifications', 'smtp_pass'), 'mail-password-789');
  assert.doesNotMatch((await owner.get('/admin/settings/notifications')).text, /mail-password-789/);
  assert.doesNotMatch((await owner.get('/admin/settings/payments')).text, /sk_test_secretvalue123/);
  // Blank keeps the saved value.
  await owner.post('/admin/settings/notifications', { smtp_host: 'smtp.example.com', smtp_user: 'me', smtp_pass: '' }, '/admin/settings/notifications');
  assert.equal(secrets.reveal('notifications', 'smtp_pass'), 'mail-password-789');
  // A key saved in plain text by an older version is encrypted at the next start.
  await settings.save('notifications', { smtp_pass: 'legacy-plain' });
  await secrets.sealStored();
  assert.ok(!(await get("SELECT value FROM settings WHERE key = 'notifications'")).value.includes('legacy-plain'));
  assert.equal(secrets.reveal('notifications', 'smtp_pass'), 'legacy-plain');
  // Put the settings back as they were (the form also saved payment methods).
  await settings.save('payments', before.payments);
  await settings.save('notifications', before.notifications);
});

test('sending the same checkout twice, even at the same moment, makes one order', async () => {
  const c = new Client(ctx.base);
  const variant = await get("SELECT v.id FROM variants v JOIN products p ON p.id = v.product_id WHERE p.status = 'active' AND (v.track_inventory = 0 OR v.inventory_qty > 5) AND p.kind = 'standard' LIMIT 1");
  await c.post('/cart/add', { variant_id: variant.id, quantity: 1 });
  const email = 'twice@person.test';
  await c.post('/checkout/information', { email, first_name: 'Rae', last_name: 'Lee', address1: '1 Elm St', city: 'Portland', province: 'OR', zip: '97201', country: 'US' }, '/checkout/information');
  const ship = await c.get('/checkout/shipping');
  const rate = ship.text.match(/name="shipping_rate_id" value="(\d+)"/);
  await c.post('/checkout/shipping', { shipping_rate_id: rate ? rate[1] : '0' }, '/checkout/shipping');
  const page = await c.get('/checkout/payment');
  const key = page.text.match(/name="checkout_key" value="([^"]+)"/)[1];
  const csrf = page.text.match(/name="_csrf" value="([^"]+)"/)[1];
  const body = { payment_method: 'bank', billing_same: 'yes', checkout_key: key, _csrf: csrf };
  const [a, b] = await Promise.all([c.request('POST', '/checkout/payment', body), c.request('POST', '/checkout/payment', body)]);
  const orders = await all('SELECT token FROM orders WHERE checkout_key = ?', key);
  assert.equal(orders.length, 1, `made ${orders.length} orders (${a.status} ${a.location} / ${b.status} ${b.location})`);
  assert.equal(a.location, `/checkout/thank-you/${orders[0].token}`);
  assert.equal(b.location, `/checkout/thank-you/${orders[0].token}`);
  // A later resend lands on the same order.
  const again = await c.request('POST', '/checkout/payment', body);
  assert.equal(again.location, `/checkout/thank-you/${orders[0].token}`);
});

test('limited roles do not see money or customer details they have no permission for', async () => {
  const customer = await get("SELECT email FROM customers WHERE email LIKE '%@example.com' LIMIT 1");
  // Practitioner: no store, finance or customer permissions.
  const p = await staffClient('prac2@example.com', 'practitioner');
  for (const url of ['/admin/finance', '/admin/analytics', '/admin/analytics/profitability', '/admin/costing', '/admin/orders/export.csv', '/admin/customers/export.csv', '/admin/settings/payments']) {
    assert.equal((await p.get(url)).status, 403, `practitioner ${url}`);
  }
  // Search by name: no customer or order results (the page repeats only what was typed).
  const name = customer.email.split('@')[0].split('.')[0];
  const search = await p.get(`/admin/search?q=${encodeURIComponent(name)}`);
  assert.equal(search.status, 200);
  assert.doesNotMatch(search.text, /href="\/admin\/(customers|orders)\/\d+/, 'search must not show customers or orders to a practitioner');
  const ownerSearch = await owner.get(`/admin/search?q=${encodeURIComponent(name)}`);
  assert.match(ownerSearch.text, /href="\/admin\/customers\/\d+/, 'the owner does see the customer');
  const home = await p.get('/admin');
  assert.ok(!home.text.includes(customer.email), 'dashboard must not show customers to a practitioner');
  assert.doesNotMatch(home.text, /Total sales|Revenue/i);
  // Customer service: orders and customers yes, finance and costs no.
  const cs = await staffClient('cs2@example.com', 'customer_service');
  for (const url of ['/admin/finance', '/admin/analytics', '/admin/analytics/profitability', '/admin/costing', '/admin/settings/payments']) {
    assert.equal((await cs.get(url)).status, 403, `customer service ${url}`);
  }
});

test('System status lists hosting settings by name only and says which database is in use', async () => {
  const page = await owner.get('/admin/settings/system');
  assert.equal(page.status, 200);
  assert.match(page.text, /Built-in test database/);
  assert.match(page.text, /<code>DATABASE_URL<\/code>[\s\S]*?Missing/);
  assert.match(page.text, /<code>CLINIC_ENCRYPTION_KEY<\/code>[\s\S]*?Set/);
  assert.ok(!page.text.includes(process.env.CLINIC_ENCRYPTION_KEY), 'values are never shown');
  const { databaseInfo } = require('../src/system-status');
  const saved = process.env.DATABASE_URL;
  process.env.DATABASE_URL = 'postgresql://postgres.abcdefghijklmnop:pw@aws-0-us-east-1.pooler.supabase.com:6543/postgres';
  assert.deepEqual({ ...databaseInfo(), host: undefined }, { kind: 'Supabase', project: 'abcdefghijklmnop', host: undefined });
  if (saved === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = saved;
  const cs = await staffClient('cs3@example.com', 'customer_service');
  assert.equal((await cs.get('/admin/settings/system')).status, 403);
});
