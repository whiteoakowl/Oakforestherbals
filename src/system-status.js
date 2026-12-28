'use strict';
// "Settings → System status": which hosting settings are filled in (names only, never values) and
// which database this copy of the site is using, so production, previews and local copies can be
// told apart at a glance.
const { get } = require('./db');
const secrets = require('./secrets');
const vault = require('./vault');
const storage = require('./storage');

// Supabase project id from the connection string (not secret: it is part of the project's web address).
function databaseInfo() {
  const raw = process.env.DATABASE_URL;
  if (!raw) return { kind: 'Built-in test database (on this machine only)', project: null };
  try {
    const u = new URL(raw);
    const project = (u.username.match(/^postgres\.([a-z0-9]+)$/) || u.hostname.match(/^db\.([a-z0-9]+)\.supabase\.co$/) || [])[1] || null;
    return { kind: /supabase/.test(u.hostname) ? 'Supabase' : 'Postgres', project, host: u.hostname };
  } catch {
    return { kind: 'Postgres (connection string could not be read)', project: null };
  }
}

const set = (name) => Boolean(process.env[name]);

async function status() {
  const migrations = await get('SELECT COUNT(*) AS n, MAX(id) AS latest FROM schema_migrations').catch(() => ({ n: 0, latest: null }));
  const stripeSource = set('STRIPE_SECRET_KEY') ? 'hosting setting' : secrets.isSet('payments', 'stripe_secret_key') ? 'Settings → Payments (encrypted)' : null;
  // [name, needed for, is it set, required?]
  const variables = [
    ['DATABASE_URL', 'Saving everything (orders, customers, clinic records)', set('DATABASE_URL'), true],
    ['SUPABASE_URL', 'Product and page images', set('SUPABASE_URL'), true],
    ['SUPABASE_SERVICE_ROLE_KEY', 'Product and page images', set('SUPABASE_SERVICE_ROLE_KEY'), true],
    ['CLINIC_ENCRYPTION_KEY', 'Clinic records, two-step sign-in, saved service keys', vault.configured() && set('CLINIC_ENCRYPTION_KEY'), true],
    ['SESSION_SECRET', 'Sign-ins (otherwise made from DATABASE_URL)', set('SESSION_SECRET'), false],
    ['BASE_URL', 'Links in emails and search results, if you use your own domain', set('BASE_URL'), false],
    ['STRIPE_SECRET_KEY', `Card payments${stripeSource && !set('STRIPE_SECRET_KEY') ? ` (set in ${stripeSource})` : ''}`, Boolean(stripeSource), false],
    ['STRIPE_WEBHOOK_SECRET', 'Marking card orders paid if the shopper closes the page', set('STRIPE_WEBHOOK_SECRET') || secrets.isSet('payments', 'stripe_webhook_secret'), false],
    ['SMTP_PASS', 'Sending email (or set in Settings → Notifications, encrypted)', set('SMTP_PASS') || secrets.isSet('notifications', 'smtp_pass'), false],
    ['ANTHROPIC_API_KEY', 'The AI assistant', set('ANTHROPIC_API_KEY'), false],
    ['TWILIO_ACCOUNT_SID', 'Text message reminders', set('TWILIO_ACCOUNT_SID') && set('TWILIO_AUTH_TOKEN'), false],
    ['SETUP_KEY', 'Creating the first owner account (not needed afterwards)', set('SETUP_KEY'), false],
  ];
  // Netlify tells functions which kind of deploy they belong to on some plans; show it when present.
  const context = process.env.CONTEXT || process.env.NETLIFY_CONTEXT || null;
  return {
    database: databaseInfo(),
    imagesInSupabase: storage.useSupabase,
    migrations,
    variables,
    context,
    deployUrl: process.env.DEPLOY_URL || process.env.DEPLOY_PRIME_URL || null,
    siteUrl: process.env.URL || null,
    missingRequired: variables.filter(([, , ok, req]) => req && !ok).map(([n]) => n),
  };
}

module.exports = { status, databaseInfo };
