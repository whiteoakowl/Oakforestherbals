'use strict';
// Customer accounts: sign up, log in, order history, addresses and password reset.
const express = require('express');
const bcrypt = require('bcryptjs');
const { get, all, run, insert } = require('../db');
const settings = require('../settings');
const mailer = require('../mailer');
const orders = require('../orders');
const {
  flash, requireCustomer, throttle, filledHoneypot, accountLocked, accountFailed, accountSucceeded, ACCOUNT_LOCKED_MESSAGE,
} = require('../middleware');
const { token, toInt } = require('../utils');
const { COUNTRIES } = require('../countries');

const router = express.Router();

// New session id on login (prevents fixation) while keeping the shopper's cart.
function signIn(req, customerId, done) {
  const { cart, cartNote, pendingBooking } = req.session;
  req.session.regenerate(() => {
    Object.assign(req.session, { cart, cartNote, customerId, pendingBooking });
    done();
  });
}

const safeNext = (n) => (typeof n === 'string' && n.startsWith('/') && !n.startsWith('//') ? n : '/account');

router.use(async (req, res, next) => {
  if (settings.load('checkout').customer_accounts === 'disabled') return res.redirect('/');
  next();
});

router.get('/login', async (req, res) => {
  if (res.locals.customer) return res.redirect('/account');
  res.render('store/account/login', { title: 'Log in', next: safeNext(req.query.next) });
});

router.post('/login', throttle('customer'), async (req, res) => {
  const email = String(req.body.email || '').trim();
  if (await accountLocked('customer', email)) {
    flash(req, 'error', ACCOUNT_LOCKED_MESSAGE);
    return res.redirect(`/account/login?next=${encodeURIComponent(safeNext(req.body.next))}`);
  }
  const customer = await get('SELECT * FROM customers WHERE email = ?', email);
  if (!customer || !customer.password_hash || !bcrypt.compareSync(String(req.body.password || ''), customer.password_hash)) {
    await accountFailed('customer', email);
    flash(req, 'error', 'Incorrect email or password.');
    return res.redirect(`/account/login?next=${encodeURIComponent(safeNext(req.body.next))}`);
  }
  await accountSucceeded('customer', email);
  signIn(req, customer.id, () => res.redirect(safeNext(req.body.next)));
});

router.get('/register', async (req, res) => res.render('store/account/register', { title: 'Create account' }));

router.post('/register', throttle('register'), async (req, res) => {
  if (filledHoneypot(req)) return res.redirect('/account/register'); // spam bot: no account is created
  const email = String(req.body.email || '').trim().toLowerCase();
  const password = String(req.body.password || '');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || password.length < 8) {
    flash(req, 'error', 'Enter a valid email and a password of at least 8 characters.');
    return res.redirect('/account/register');
  }
  const existing = await get('SELECT * FROM customers WHERE email = ?', email);
  if (existing && existing.password_hash) {
    flash(req, 'error', 'An account with this email already exists. Log in or reset your password.');
    return res.redirect('/account/login');
  }
  const hash = bcrypt.hashSync(password, 10);
  const first = String(req.body.first_name || '').trim();
  const last = String(req.body.last_name || '').trim();
  const marketing = req.body.accepts_marketing ? 1 : 0;
  let id;
  if (existing) {
    // Guest checkouts already created a customer record; claim it.
    await run('UPDATE customers SET password_hash = ?, first_name = COALESCE(NULLIF(?, \'\'), first_name), last_name = COALESCE(NULLIF(?, \'\'), last_name), accepts_marketing = GREATEST(accepts_marketing, ?) WHERE id = ?',
      hash, first, last, marketing, existing.id);
    id = existing.id;
  } else {
    id = await insert('INSERT INTO customers (email, first_name, last_name, password_hash, accepts_marketing) VALUES (?, ?, ?, ?, ?)',
      email, first, last, hash, marketing);
  }
  await mailer.notify('customer_welcome', email, `Welcome to ${res.locals.store.name}`, 'welcome', { first_name: first });
  signIn(req, id, () => res.redirect(req.session.pendingBooking ? `/book/${req.session.pendingBooking.typeId}/confirm` : '/account'));
});

router.post('/logout', async (req, res) => {
  const cart = req.session.cart;
  req.session.regenerate(() => {
    req.session.cart = cart;
    res.redirect('/');
  });
});

router.get('/recover', async (req, res) => res.render('store/account/recover', { title: 'Reset your password' }));

router.post('/recover', throttle('recover'), async (req, res) => {
  const customer = await get('SELECT * FROM customers WHERE email = ?', String(req.body.email || '').trim());
  if (customer) {
    const t = token(24);
    await run('INSERT INTO password_resets (token, customer_id, expires_at) VALUES (?, ?, ?)', t, customer.id, Date.now() + 60 * 60 * 1000);
    const url = `${req.protocol}://${req.get('host')}/account/reset/${t}`;
    await mailer.notify(null, customer.email, 'Reset your password', 'password-reset', { url });
  }
  flash(req, 'success', 'If that email has an account, we sent a link to reset your password.');
  res.redirect('/account/login');
});

async function validReset(t) {
  return await get('SELECT * FROM password_resets WHERE token = ? AND expires_at > ?', t, Date.now());
}

router.get('/reset/:token', async (req, res) => {
  if (!await validReset(req.params.token)) {
    flash(req, 'error', 'This reset link is invalid or has expired.');
    return res.redirect('/account/recover');
  }
  res.render('store/account/reset', { title: 'Choose a new password', token: req.params.token });
});

router.post('/reset/:token', async (req, res) => {
  const reset = await validReset(req.params.token);
  const password = String(req.body.password || '');
  if (!reset) return res.redirect('/account/recover');
  if (password.length < 8) {
    flash(req, 'error', 'Password must be at least 8 characters.');
    return res.redirect(`/account/reset/${req.params.token}`);
  }
  await run('UPDATE customers SET password_hash = ? WHERE id = ?', bcrypt.hashSync(password, 10), reset.customer_id);
  // A new password lifts the wrong-password lock on the account.
  await accountSucceeded('customer', (await get('SELECT email FROM customers WHERE id = ?', reset.customer_id)).email);
  await run('DELETE FROM password_resets WHERE customer_id = ?', reset.customer_id);
  signIn(req, reset.customer_id, () => res.redirect('/account'));
});

router.use(requireCustomer);

router.get('/', async (req, res) => {
  const list = (await all('SELECT * FROM orders WHERE customer_id = ? ORDER BY id DESC', res.locals.customer.id))
    .map((o) => ({ ...o, name: orders.orderName(o) }));
  const address = await get('SELECT * FROM addresses WHERE customer_id = ? ORDER BY is_default DESC, id LIMIT 1', res.locals.customer.id);
  res.render('store/account/index', { title: 'My account', orders: list, address });
});

router.post('/profile', async (req, res) => {
  await run('UPDATE customers SET first_name = ?, last_name = ?, phone = ?, accepts_marketing = ? WHERE id = ?',
    String(req.body.first_name || ''), String(req.body.last_name || ''), String(req.body.phone || ''),
    req.body.accepts_marketing ? 1 : 0, res.locals.customer.id);
  flash(req, 'success', 'Profile updated.');
  res.redirect('/account');
});

router.get('/orders/:number', async (req, res, next) => {
  const row = await get('SELECT id FROM orders WHERE number = ? AND customer_id = ?', toInt(req.params.number), res.locals.customer.id);
  if (!row) return next();
  const order = await orders.orderById(row.id);
  res.render('store/account/order', { title: `Order ${order.name}`, order });
});

/* ---------- Addresses ---------- */

const FIELDS = ['first_name', 'last_name', 'company', 'address1', 'address2', 'city', 'province', 'zip', 'country', 'phone'];

router.get('/addresses', async (req, res) => {
  const addresses = await all('SELECT * FROM addresses WHERE customer_id = ? ORDER BY is_default DESC, id', res.locals.customer.id);
  res.render('store/account/addresses', { title: 'Addresses', addresses, COUNTRIES });
});

router.post('/addresses', async (req, res) => {
  const cid = res.locals.customer.id;
  const values = FIELDS.map((f) => String(req.body[f] || '').trim());
  const id = toInt(req.body.id);
  const makeDefault = req.body.is_default || !await get('SELECT 1 FROM addresses WHERE customer_id = ?', cid);
  if (makeDefault) await run('UPDATE addresses SET is_default = 0 WHERE customer_id = ?', cid);
  if (id) {
    await run(`UPDATE addresses SET ${FIELDS.map((f) => `${f} = ?`).join(', ')}${makeDefault ? ', is_default = 1' : ''} WHERE id = ? AND customer_id = ?`, ...values, id, cid);
  } else {
    await run(`INSERT INTO addresses (customer_id, ${FIELDS.join(', ')}, is_default) VALUES (?, ${FIELDS.map(() => '?').join(', ')}, ?)`, cid, ...values, makeDefault ? 1 : 0);
  }
  flash(req, 'success', 'Address saved.');
  res.redirect('/account/addresses');
});

router.post('/addresses/:id/delete', async (req, res) => {
  await run('DELETE FROM addresses WHERE id = ? AND customer_id = ?', toInt(req.params.id), res.locals.customer.id);
  flash(req, 'success', 'Address removed.');
  res.redirect('/account/addresses');
});

/* ---------- Subscriptions ---------- */

router.get('/subscriptions', async (req, res) => {
  const subs = require('../subscriptions');
  const list = await subs.forCustomer(res.locals.customer.id);
  res.render('store/account/subscriptions', { title: 'Subscriptions', list, every: subs.every, started: req.query.started === '1' });
});

async function mySubscription(req, res) {
  const sub = await get('SELECT * FROM subscriptions WHERE id = ? AND customer_id = ?', toInt(req.params.id), res.locals.customer.id);
  if (!sub || !sub.stripe_subscription_id) { res.status(404).render('store/404', { title: 'Not found' }); return null; }
  return sub;
}

router.post('/subscriptions/:id/cancel', async (req, res) => {
  const sub = await mySubscription(req, res);
  if (!sub) return;
  const stripe = require('../stripe');
  try {
    // Ends after the period already paid for, so the last delivery still arrives.
    await require('../subscriptions').upsert(await stripe.updateSubscription(sub.stripe_subscription_id, { cancel_at_period_end: req.body.resume === '1' ? 'false' : 'true' }));
    flash(req, 'success', req.body.resume === '1' ? 'Your subscription will carry on.' : 'Your subscription will end after the current period.');
  } catch (err) {
    console.error('[stripe]', err.message);
    flash(req, 'error', 'We couldn’t change your subscription just now. Please try again or contact us.');
  }
  res.redirect('/account/subscriptions');
});

router.post('/subscriptions/:id/billing', async (req, res) => {
  const sub = await mySubscription(req, res);
  if (!sub) return;
  try {
    res.redirect(303, await require('../stripe').billingPortal(sub.stripe_customer_id, `${req.protocol}://${req.get('host')}/account/subscriptions`));
  } catch (err) {
    console.error('[stripe]', err.message);
    flash(req, 'error', 'Card details can’t be changed online right now. Please contact us.');
    res.redirect('/account/subscriptions');
  }
});

router.post('/preferences', requireCustomer, async (req, res) => {
  const { normalizePhone } = require('../comms');
  const wantsSms = req.body.sms_opt_in === '1';
  const phone = normalizePhone(req.body.sms_phone);
  if (wantsSms && !phone) {
    flash(req, 'error', 'Enter your mobile number with the country code, like +15551234567.');
    return res.redirect('/account');
  }
  const c = res.locals.customer;
  await run(`UPDATE customers SET email_reminders = ?, sms_opt_in = ?, sms_opt_in_at = CASE WHEN ? = 1 AND sms_opt_in = 0 THEN now() ELSE sms_opt_in_at END, phone = COALESCE(?, phone) WHERE id = ?`,
    req.body.email_reminders === '1' ? 1 : 0, wantsSms ? 1 : 0, wantsSms ? 1 : 0, phone, c.id);
  flash(req, 'success', 'Reminder preferences saved.');
  res.redirect('/account');
});

module.exports = router;
