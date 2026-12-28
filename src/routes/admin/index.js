'use strict';
const express = require('express');
const { requireStaff, requirePermission: allow, flash, denied } = require('../../middleware');
const { navFor, showSettings } = require('../../admin-nav');

const router = express.Router();

router.use(async (req, res, next) => {
  res.locals.adminPath = req.originalUrl.split('?')[0];
  next();
});

router.use(require('./auth'));
router.use(requireStaff);
// Staff who can see patient records are signed out after a period without activity.
router.use((req, res, next) => {
  const staff = res.locals.staff;
  const minutes = Number(require('../../settings').load('security').clinical_idle_minutes) || 0;
  const clinical = [...staff.permissions].some((p) => p.startsWith('clinic.'));
  const now = Date.now();
  if (clinical && minutes > 0 && req.session.lastActive && now - req.session.lastActive > minutes * 60000) {
    return req.session.regenerate(() => {
      flash(req, 'info', `You were signed out after ${minutes} minutes without activity.`);
      res.redirect(`/admin/login?next=${encodeURIComponent(req.originalUrl)}`);
    });
  }
  req.session.lastActive = now;
  next();
});
// A temporary password (from deploy settings) must be replaced before anything else.
router.use((req, res, next) => {
  if (!res.locals.staff.must_change_password || req.path === '/profile' || req.path === '/logout') return next();
  flash(req, 'info', 'Choose your own password to continue — the one you signed in with was temporary.');
  res.redirect('/admin/profile');
});
// When the owner requires two-step sign-in, staff without it can only reach the page that sets it up.
router.use((req, res, next) => {
  const staff = res.locals.staff;
  if (staff.two_factor || !require('../../twofactor').required(staff)) return next();
  if (req.path.startsWith('/profile') || req.path === '/logout') return next();
  flash(req, 'info', 'Your store requires two-step sign-in. Set it up to continue.');
  res.redirect('/admin/profile/two-factor');
});
router.use(async (req, res, next) => {
  res.locals.adminNav = navFor(res.locals.can);
  // The "+ New" menu in the top bar: shortcuts to whatever this person can create.
  const can = res.locals.can;
  res.locals.quickCreate = [
    ['/admin/schedule/appointments/new', 'Appointment', can('scheduling.manage') || can('scheduling.own')],
    ['/admin/clinic/patients/new', 'Client record', can('clinic.records.manage')],
    ['/admin/leads', 'Lead', can('leads.manage')],
    ['/admin/customers/new', 'Customer', can('customers.manage')],
    ['/admin/invoices/new', 'Invoice', can('invoices.manage')],
    ['/admin/pos', 'Counter sale', can('pos.use')],
    ['/admin/orders/new', 'Order', can('orders.manage')],
    ['/admin/products/new', 'Product', can('products.manage')],
    ['/admin/formulas/new', 'Formula', can('formulas.manage')],
    ['/admin/production/new', 'Production batch', can('production.manage')],
    ['/admin/herbs/new', 'Herb', can('herbs.manage')],
    ['/admin/gift-cards/new', 'Gift card', can('orders.manage')],
    ['/admin/finance/expenses', 'Expense', can('expenses.manage')],
  ].filter(([, , ok]) => ok).map(([href, label]) => [href, label]);
  res.locals.showSettings = showSettings(res.locals.can);
  if (req.method === 'GET') res.locals.unreadCount = (await require('../../comms').forStaff(res.locals.staff, { unreadOnly: true, limit: 99 })).length;
  next();
});

// Every staff member gets a home page; the sales dashboard needs analytics access.
router.get('/', async (req, res, next) => {
  res.locals.widgets = await require('../../dashboard-widgets').build(res.locals.staff, res.locals.can);
  return res.locals.can('analytics.view') ? next() : res.render('admin/home-basic', { title: 'Home' });
});
router.post('/dashboard/widgets', async (req, res) => {
  const w = require('../../dashboard-widgets');
  const show = new Set([].concat(req.body.show || []));
  await w.setHidden(res.locals.staff.id, w.WIDGETS.map(([k]) => k).filter((k) => !show.has(k)));
  res.redirect('/admin');
});
// Deleting needs its own permission on top of the area's edit permission. Personal items (your own
// saved searches and time off) and un-assigning a practitioner aren't record deletions.
const DELETE_ROUTE = /\/(delete|remove)$/;
const PERSONAL_DELETE = /^\/(herbs\/saved\/\d+|schedule\/time-off\/\d+|clinic\/patients\/\d+\/assignments\/\d+)\/delete$/;
router.use((req, res, next) => {
  if (req.method !== 'POST' || !DELETE_ROUTE.test(req.path) || PERSONAL_DELETE.test(req.path)) return next();
  if (!res.locals.can('records.delete')) return denied(req, res, 'records.delete');
  next();
});
router.use('/analytics/profitability', allow('costing.manage'), require('./profitability'));
router.use('/analytics', allow('analytics.view'));
router.use(require('./dashboard'));

router.use('/products', allow('products.manage'), require('./products'));
router.use('/collections', allow('products.manage'), require('./collections'));
router.use('/reviews', allow('products.manage'), require('./reviews'));
router.use('/gift-cards', allow('orders.manage'), require('./giftcards'));
router.use('/subscriptions', allow('orders.view', 'orders.manage'), require('./subscriptions'));
router.use('/orders', allow('orders.view', 'orders.manage'), require('./orders'));
router.use('/customers', allow('customers.view', 'customers.manage'), require('./customers'));
router.use('/discounts', allow('discounts.manage'), require('./discounts'));
router.use('/costing', allow('costing.manage'), require('./costing'));
router.use('/pos', allow('pos.use'), require('./pos'));
router.use('/clinic/forms', allow('clinic.records.manage'), require('./clinic-forms'));
router.use('/clinic', require('./clinic'));
router.use('/education', allow('education.manage'), require('./education'));
router.use('/communities', require('./communities'));
router.use('/schedule', require('./schedule'));
router.use('/communications', require('./communications'));
router.use('/search', require('./search'));
router.use('/leads', allow('leads.manage'), require('./leads'));
router.use('/assistant', allow('assistant.use'), require('./assistant'));
router.use('/invoices', allow('invoices.manage'), require('./finance').invoices);
router.use('/finance', require('./finance').finance);
router.use('/herbs', require('./herbs'));
router.use('/inventory', allow('inventory.manage'), require('./inventory'));
router.use('/formulas', require('./formulas'));
router.use('/fullscript', allow('formulas.view', 'formulas.manage'), require('./fullscript'));
router.use('/production', allow('production.manage', 'production.manage'), require('./production'));
router.use('/content', allow('content.manage'), require('./content'));
router.use('/themes', allow('themes.manage'), require('./theme'));
router.use('/settings', require('./access'));
router.use('/settings', require('./settings'));
router.use('/profile', require('./profile'));

router.use(async (req, res) => res.status(404).render('admin/error', { title: 'Not found', message: 'This admin page does not exist.' }));

module.exports = router;
