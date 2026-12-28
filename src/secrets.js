'use strict';
// Keys for other services that the owner may type into Settings (Stripe secret key and webhook
// secret, the email server password). They are stored encrypted with CLINIC_ENCRYPTION_KEY (see
// src/vault.js), never in plain text, and only read here on the server. Environment variables
// (STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET, SMTP_PASS) still take priority when set.
const settings = require('./settings');
const vault = require('./vault');

const SECRET_FIELDS = {
  payments: ['stripe_secret_key', 'stripe_webhook_secret'],
  notifications: ['smtp_pass'],
};

const isSealed = (v) => /^v[12]:/.test(String(v || ''));

// The plain value of a stored secret, or '' when there is none or it can't be decrypted.
function reveal(group, field) {
  const stored = settings.load(group)[field];
  if (!stored) return '';
  if (!isSealed(stored)) return String(stored); // saved before encryption; sealed at the next boot
  try {
    return String(vault.open(stored) || '');
  } catch (err) {
    console.error(`[secrets] ${group}.${field} could not be decrypted: ${err.message}`);
    return '';
  }
}

const isSet = (group, field) => Boolean(settings.load(group)[field]);

// Encrypts a value for storing. Throws (status 400) when there is no encryption key to use.
function sealForStorage(plain) {
  if (!vault.configured()) {
    throw Object.assign(new Error('Secret keys can only be saved here once CLINIC_ENCRYPTION_KEY is set on the server. Or put the key in your hosting settings instead (STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET, SMTP_PASS).'), { status: 400 });
  }
  return vault.seal(String(plain));
}

// At boot: encrypt any secret still stored in plain text, and re-encrypt ones made with an older key.
async function sealStored() {
  if (!vault.configured()) return;
  for (const [group, fields] of Object.entries(SECRET_FIELDS)) {
    const patch = {};
    for (const field of fields) {
      const stored = settings.load(group)[field];
      if (!stored) continue;
      if (!isSealed(stored)) patch[field] = vault.seal(String(stored));
      else if (!vault.isCurrent(stored)) {
        try { patch[field] = vault.seal(String(vault.open(stored))); } catch { /* unreadable: leave as is */ }
      }
    }
    if (Object.keys(patch).length) await settings.save(group, patch);
  }
}

module.exports = { SECRET_FIELDS, reveal, isSet, isSealed, sealForStorage, sealStored };
