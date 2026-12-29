'use strict';
// Reports backup and practice-restore results to the owner's Command Center, as one signed request.
// Needs BCC_QUALITY_KEY_ID and BCC_QUALITY_SECRET (hosting settings, server only). Sends counts and
// table names only: never rows, names, email addresses or keys. A failed send is retried three times
// and never changes the result of the backup itself.
const crypto = require('node:crypto');

const DEFAULT_URL = 'https://business-dashboard-2.netlify.app/api/v1/quality/report';
const VERSION = (() => {
  try { return require('../package.json').version || '1.0.0'; } catch { return '1.0.0'; }
})();

const sha256hex = (s) => crypto.createHash('sha256').update(s).digest('hex');

// The exact body: these fields in this order, plus "failures" only when there are any.
function buildBody({ name, passed, failed, failures = [] }) {
  const body = { version: VERSION, category: 'backup', name, passed: Number(passed) || 0, failed: Number(failed) || 0, skipped: 0 };
  const list = failures.map((f) => String(f).slice(0, 120)).filter(Boolean).slice(0, 25);
  if (list.length) body.failures = list;
  return JSON.stringify(body);
}

function signedHeaders({ path, body, keyId, secret, now = Date.now() }) {
  const timestamp = String(now);
  const nonce = crypto.randomBytes(24).toString('base64url'); // 32 characters of letters, digits, - and _
  const text = ['v1', 'POST', path, timestamp, nonce, sha256hex(body)].join('\n');
  const signature = `v1=${crypto.createHmac('sha256', secret).update(text).digest('hex')}`;
  return {
    'Content-Type': 'application/json',
    'X-BCC-Key': keyId,
    'X-BCC-Timestamp': timestamp,
    'X-BCC-Nonce': nonce,
    'X-BCC-Signature': signature,
  };
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// Returns a short status for the backups page, e.g. "accepted (202)" or "failed: HTTP 401 (key, signature or clock)".
async function send(result, { url = process.env.BCC_QUALITY_URL || DEFAULT_URL, attempts = 3, retryDelayMs = Number(process.env.BCC_RETRY_DELAY_MS) || 1500 } = {}) {
  const keyId = process.env.BCC_QUALITY_KEY_ID;
  const secret = process.env.BCC_QUALITY_SECRET;
  if (!keyId || !secret) return 'not sent: BCC_QUALITY_KEY_ID / BCC_QUALITY_SECRET not set';
  const body = buildBody(result);
  const path = new URL(url).pathname;
  let last = '';
  for (let i = 1; i <= attempts; i++) {
    try {
      const res = await fetch(url, { method: 'POST', headers: signedHeaders({ path, body, keyId, secret }), body, signal: AbortSignal.timeout(8000) });
      if (res.status === 202) return 'accepted (202)';
      last = `HTTP ${res.status}${res.status === 401 ? ' (key, signature or clock)' : ''}`;
    } catch (err) {
      last = err.name === 'TimeoutError' ? 'no answer within 8 seconds' : 'could not connect';
    }
    if (i < attempts) await wait(retryDelayMs * i);
  }
  console.error('[command center] report not accepted:', last);
  return `failed after ${attempts} tries: ${last}`;
}

module.exports = { send, buildBody, signedHeaders, VERSION, DEFAULT_URL };
