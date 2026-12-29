'use strict';
// Daily backups: a good backup, a damaged file that must be noticed, a practice restore that matches,
// signed-out visitors refused, the signed Command Center report, retention and the private bucket.
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const zlib = require('node:zlib');

const BACKUP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'backups-test-'));
process.env.BACKUP_DIR = BACKUP_DIR;
process.env.BCC_RETRY_DELAY_MS = '10';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { start, Client } = require('./helpers');
const { get, all, run } = require('../src/db');
const settings = require('../src/settings');
const secrets = require('../src/secrets');
const storage = require('../src/storage');

let ctx;
let owner;
let backups;

// A stand-in Command Center that checks each request exactly as described in the spec.
const received = [];
let answer = 202;
const KEY_ID = 'test-key-id';
const SECRET = 'test-secret-value';
const center = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    const ts = req.headers['x-bcc-timestamp'];
    const nonce = req.headers['x-bcc-nonce'];
    const text = ['v1', 'POST', '/api/v1/quality/report', ts, nonce, crypto.createHash('sha256').update(body).digest('hex')].join('\n');
    const expected = `v1=${crypto.createHmac('sha256', SECRET).update(text).digest('hex')}`;
    const valid = req.method === 'POST' && req.url === '/api/v1/quality/report' && req.headers['content-type'] === 'application/json'
      && req.headers['x-bcc-key'] === KEY_ID && /^\d{13}$/.test(ts) && Math.abs(Date.now() - Number(ts)) < 60000
      && /^[A-Za-z0-9_-]{16,64}$/.test(nonce) && req.headers['x-bcc-signature'] === expected;
    received.push({ valid, body: JSON.parse(body), nonce });
    res.statusCode = valid ? answer : 401;
    res.end();
  });
});

async function runToEnd(kind) {
  let out = await backups.startNow(kind, 60000);
  for (let i = 0; i < 50 && out.result === 'continuing'; i++) out = await backups.continueNow(60000);
  return { ...out, row: await get('SELECT * FROM backups WHERE id = ?', out.id) };
}

const filesOf = (row) => Object.values(JSON.parse(row.tables)).flatMap((t) => t.files);

before(async () => {
  await new Promise((r) => center.listen(0, r));
  process.env.BCC_QUALITY_URL = `http://127.0.0.1:${center.address().port}/api/v1/quality/report`;
  process.env.BCC_QUALITY_KEY_ID = KEY_ID;
  process.env.BCC_QUALITY_SECRET = SECRET;
  ctx = await start();
  backups = require('../src/backups');
  owner = new Client(ctx.base);
  await owner.post('/admin/login', { email: 'owner@example.com', password: 'password123', next: '/admin' }, '/admin/login');
  // Uploaded files to copy: one public image, one private clinic file.
  fs.writeFileSync(path.join(storage.UPLOAD_DIR, 'leaf.png'), Buffer.from('not really a png'));
  fs.mkdirSync(path.join(storage.PRIVATE_DIR, 'patients', '1'), { recursive: true });
  fs.writeFileSync(path.join(storage.PRIVATE_DIR, 'patients', '1', 'note.pdf'), Buffer.from('private document'));
  // A saved service key that must not end up in the backup.
  await settings.save('payments', { stripe_secret_key: secrets.sealForStorage('sk_test_never_in_backup') });
});
after(async () => {
  await ctx.close();
  center.close();
});

test('a good backup saves every table, leaves secrets out, copies uploads, checks everything and reports a pass', async () => {
  received.length = 0;
  const { result, row } = await runToEnd('backup');
  assert.equal(result, 'checked', row.error || '');
  assert.equal(row.status, 'checked');
  assert.ok(row.checked_at);

  // Every public table except the deliberate exclusions, with exact row counts.
  const tables = JSON.parse(row.tables);
  const expected = (await all("SELECT c.relname AS n FROM pg_class c JOIN pg_namespace s ON s.oid = c.relnamespace WHERE s.nspname = 'public' AND c.relkind = 'r'"))
    .map((r) => r.n).filter((n) => !backups.EXCLUDED_TABLES[n]).sort();
  assert.deepEqual(Object.keys(tables).sort(), expected);
  for (const name of ['products', 'orders', 'customers', 'staff', 'herb_terms']) {
    assert.equal(tables[name].rows, Number((await get(`SELECT COUNT(*) AS n FROM ${name}`)).n), name);
  }
  assert.ok(!tables.sessions && !tables.backups);
  assert.equal(row.tables_passed, expected.length);
  assert.equal(row.tables_failed, 0);

  // Files really exist, match their checksum, and hold no passwords, link tokens or saved keys.
  const all1 = filesOf(row).map((f) => zlib.gunzipSync(fs.readFileSync(path.join(BACKUP_DIR, f.key))).toString());
  const text = all1.join('\n');
  assert.ok(!text.includes('password_hash'), 'password hashes left out');
  assert.ok(!text.includes('totp_secret_enc'));
  assert.ok(!text.includes('sk_test_never_in_backup') && !text.includes('stripe_secret_key'), 'saved keys left out');
  const order = await get('SELECT token FROM orders LIMIT 1');
  assert.ok(!text.includes(order.token), 'private order links left out');
  for (const f of filesOf(row)) {
    const buf = fs.readFileSync(path.join(BACKUP_DIR, f.key));
    assert.equal(crypto.createHash('sha256').update(buf).digest('hex'), f.sha256);
  }

  // Uploaded files copied, by content.
  const uploads = JSON.parse(row.uploads);
  assert.equal(uploads.length, 2);
  for (const u of uploads) assert.ok(fs.existsSync(path.join(BACKUP_DIR, 'files', u.s)));

  // One download file: a tar starting with the manifest.
  const tar = fs.readFileSync(path.join(BACKUP_DIR, row.bundle_key));
  assert.equal(tar.subarray(0, 13).toString(), 'manifest.json');
  assert.equal(crypto.createHash('sha256').update(tar).digest('hex'), row.bundle_sha256);

  // The Command Center got one valid, signed report with exactly the agreed fields.
  assert.equal(received.length, 1);
  assert.ok(received[0].valid);
  assert.deepEqual(received[0].body, { version: '1.0.0', category: 'backup', name: 'Daily backup', passed: expected.length, failed: 0, skipped: 0 });
  assert.equal(row.report_status, 'accepted (202)');
});

test('the backups table has row level security and no access rules for visitors or customers', async () => {
  const t = await get("SELECT c.relrowsecurity AS rls FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relname = 'backups'");
  assert.equal(t.rls, true);
  assert.equal((await all("SELECT 1 FROM pg_policies WHERE tablename = 'backups'")).length, 0);
});

test('a damaged file is noticed: the backup is marked failed and reported with the table name only', async () => {
  received.length = 0;
  let out = await backups.startNow('backup', 1);
  let b = await backups.load(out.id);
  for (let i = 0; i < 500 && b.state.phase !== 'verify'; i++) { await backups.continueNow(1); b = await backups.load(out.id); }
  assert.equal(b.state.phase, 'verify');
  const victim = b.tables.products.files[0];
  fs.writeFileSync(path.join(BACKUP_DIR, victim.key), zlib.gzipSync(Buffer.from('{"id": 1}\n'))); // damaged after saving
  out = await backups.continueNow(60000);
  for (let i = 0; i < 50 && out.result === 'continuing'; i++) out = await backups.continueNow(60000);
  const row = await get('SELECT * FROM backups WHERE id = ?', out.id);
  assert.equal(row.status, 'failed');
  assert.equal(row.checked_at, null);
  assert.ok(row.tables_failed >= 1);
  assert.match(row.failures, /products: file did not match/);
  const last = received.at(-1);
  assert.ok(last.valid);
  assert.ok(last.body.failed >= 1);
  assert.ok(last.body.failures.every((f) => !/@|sk_|password/i.test(f)), 'failure reasons hold no data');
  // A failed backup never becomes the one offered for download.
  assert.notEqual((await backups.latestChecked()).id, row.id);
});

test('a practice restore loads the newest checked backup into scratch tables, matches every row and cleans up', async () => {
  received.length = 0;
  const before1 = Number((await get('SELECT COUNT(*) AS n FROM products')).n);
  const { result, row } = await runToEnd('restore_test');
  assert.equal(result, 'checked', row.error || row.failures);
  assert.equal(row.tables_failed, 0);
  assert.equal(row.tables_passed, row.table_count);
  assert.equal(row.source_backup_id, (await backups.latestChecked()).id);
  assert.equal(await get(`SELECT 1 FROM pg_namespace WHERE nspname = '${backups.SCRATCH_SCHEMA}'`), undefined, 'scratch tables removed');
  assert.equal(Number((await get('SELECT COUNT(*) AS n FROM products')).n), before1, 'real tables untouched');
  assert.deepEqual({ ...received.at(-1).body, passed: undefined }, { version: '1.0.0', category: 'backup', name: 'Practice restore', passed: undefined, failed: 0, skipped: 0 });
});

test('a practice restore notices a damaged backup file', async () => {
  const latest = await backups.latestChecked();
  const f = filesOf(latest).find((x) => x.key.includes('/db/customers/'));
  const original = fs.readFileSync(path.join(BACKUP_DIR, f.key));
  fs.writeFileSync(path.join(BACKUP_DIR, f.key), zlib.gzipSync(Buffer.from('{"id": 999}\n')));
  const { row } = await runToEnd('restore_test');
  fs.writeFileSync(path.join(BACKUP_DIR, f.key), original);
  assert.equal(row.status, 'failed');
  assert.match(row.failures, /customers/);
  assert.equal(await get(`SELECT 1 FROM pg_namespace WHERE nspname = '${backups.SCRATCH_SCHEMA}'`), undefined);
});

test('signed-out visitors and non-owners cannot see, start or download backups, and the files are not on the web', async () => {
  const visitor = new Client(ctx.base);
  for (const url of ['/admin/settings/backups', '/admin/settings/backups/download']) {
    const res = await visitor.get(url);
    assert.equal(res.status, 302, url);
    assert.match(res.location, /\/admin\/login/);
  }
  assert.equal((await visitor.request('POST', '/admin/settings/backups/run', { kind: 'backup' })).status, 403); // no valid form token
  await owner.post('/admin/settings/staff', { name: 'Admin', email: 'adm@example.com', password: 'password123', role: 'administrator' }, '/admin/settings/staff');
  const admin = new Client(ctx.base);
  await admin.post('/admin/login', { email: 'adm@example.com', password: 'password123', next: '/admin' }, '/admin/login');
  assert.equal((await admin.get('/admin/settings/backups')).status, 403);
  assert.equal((await admin.get('/admin/settings/backups/download')).status, 403);
  assert.equal((await admin.post('/admin/settings/backups/run', { kind: 'backup' }, '/admin/settings/system')).status, 403);
  const latest = await backups.latestChecked();
  for (const url of [`/data/backups/${latest.bundle_key}`, `/${latest.bundle_key}`, `/backups/${latest.bundle_key}`, `/public/../data/backups/${latest.bundle_key}`]) {
    assert.notEqual((await visitor.get(url)).status, 200, url);
  }
  // The owner can see the page and download the newest checked backup.
  const page = await owner.get('/admin/settings/backups');
  assert.equal(page.status, 200);
  assert.match(page.text, /Customer passwords/);
  const dl = await fetch(`${ctx.base}/admin/settings/backups/download`, { headers: { cookie: [...owner.cookies].map(([k, v]) => `${k}=${v}`).join('; ') } });
  assert.equal(dl.status, 200);
  assert.equal(crypto.createHash('sha256').update(Buffer.from(await dl.arrayBuffer())).digest('hex'), latest.bundle_sha256);
});

test('a report the Command Center refuses is retried three times and does not fail the backup', async () => {
  received.length = 0;
  answer = 401;
  const { row } = await runToEnd('backup');
  answer = 202;
  assert.equal(row.status, 'checked');
  assert.equal(received.length, 3);
  assert.equal(new Set(received.map((r) => r.nonce)).size, 3, 'a new nonce each try');
  assert.match(row.report_status, /failed after 3 tries: HTTP 401/);
});

test('keeps 30 daily and 12 monthly backups, never the newest that passed, and removes the rest', async () => {
  await run("UPDATE backups SET deleted_at = now() WHERE kind = 'backup'"); // start from a clean slate
  const day = 86400000;
  const now = new Date('2027-06-15T12:00:00Z');
  const make = async (date, status = 'checked') => {
    const prefix = `daily/test-${date.toISOString().slice(0, 10)}-${Math.random().toString(36).slice(2, 8)}`;
    fs.mkdirSync(path.join(BACKUP_DIR, prefix), { recursive: true });
    fs.writeFileSync(path.join(BACKUP_DIR, prefix, 'x.gz'), 'x');
    const r = await get("INSERT INTO backups (kind, status, started_at, prefix) VALUES ('backup', ?, ?, ?) RETURNING id", status, date.toISOString(), prefix);
    return { id: r.id, prefix };
  };
  const recent = [];
  for (let i = 0; i < 40; i++) recent.push(await make(new Date(now - i * day)));
  const monthly = [];
  for (let m = 2; m <= 14; m++) monthly.push(await make(new Date(Date.UTC(2027, 5 - m, 1, 9))));
  const oldFailed = await make(new Date(now - 10 * day), 'failed');
  await backups.applyRetention(now);
  const kept = new Set((await all("SELECT id FROM backups WHERE kind = 'backup' AND deleted_at IS NULL")).map((r) => r.id));
  for (let i = 0; i < 31; i++) assert.ok(kept.has(recent[i].id), `day ${i} kept`);
  for (let i = 32; i < 39; i++) assert.ok(!kept.has(recent[i].id), `day ${i} removed`);
  assert.ok(kept.has(recent[39].id), 'the earliest backup of May is kept as that month\'s copy');
  for (let m = 0; m < 10; m++) assert.ok(kept.has(monthly[m].id), `month ${m + 2} ago kept`);
  assert.ok(!kept.has(monthly[11].id) && !kept.has(monthly[12].id), 'more than a year ago removed');
  assert.ok(!fs.existsSync(path.join(BACKUP_DIR, monthly[12].prefix, 'x.gz')), 'its files are deleted');
  assert.ok(!kept.has(oldFailed.id), 'old failed runs removed');

  // Even when every passing backup is old, the newest one that passed stays.
  await run("UPDATE backups SET deleted_at = now() WHERE kind = 'backup'");
  const lonely = await make(new Date(now - 400 * day));
  await backups.applyRetention(now);
  assert.ok(await get('SELECT 1 FROM backups WHERE id = ? AND deleted_at IS NULL', lonely.id));
});

test('runs by itself: starts once a day after the set hour, then does the monthly practice restore', async () => {
  await run('DELETE FROM backups');
  const morning = new Date();
  morning.setUTCHours(backups.START_HOUR_UTC + 1 > 23 ? 23 : backups.START_HOUR_UTC + 1);
  const early = new Date(morning);
  early.setUTCHours(Math.max(0, backups.START_HOUR_UTC - 1));
  if (backups.START_HOUR_UTC > 0) assert.deepEqual(await backups.tick({ now: early, budgetMs: 60000 }), { action: 'nothing to do' });
  let r = await backups.tick({ now: morning, budgetMs: 60000 });
  for (let i = 0; i < 50 && r.result === 'continuing'; i++) r = await backups.tick({ now: morning, budgetMs: 60000 });
  assert.equal(r.result, 'checked');
  // Next tick: the practice restore for this month.
  r = await backups.tick({ now: morning, budgetMs: 60000 });
  for (let i = 0; i < 50 && r.result === 'continuing'; i++) r = await backups.tick({ now: morning, budgetMs: 60000 });
  assert.equal(r.result, 'checked');
  assert.equal((await get("SELECT kind FROM backups WHERE id = ?", r.id)).kind, 'restore_test');
  // Then nothing more today.
  assert.deepEqual(await backups.tick({ now: morning, budgetMs: 60000 }), { action: 'nothing to do' });
  // A run that stopped hours ago is marked failed and reported, never left "running".
  received.length = 0;
  await run("INSERT INTO backups (kind, status, started_at, state) VALUES ('backup', 'running', now() - interval '7 hours', '{\"phase\":\"tables\"}')");
  await backups.tick({ now: morning, budgetMs: 60000 });
  assert.equal((await get("SELECT status FROM backups WHERE started_at < now() - interval '6 hours'")).status, 'failed');
  assert.ok(received.some((x) => x.body.failed >= 1 && x.body.failures.some((f) => /stopped early/.test(f))));
});

test('on Supabase the backups bucket is created private, and a public one is refused', async () => {
  const { supabaseStore } = require('../src/backup-store');
  const buckets = new Map();
  const objects = new Map();
  const fake = http.createServer((req, res) => {
    let body = [];
    req.on('data', (c) => body.push(c));
    req.on('end', () => {
      body = Buffer.concat(body);
      const u = req.url;
      if (req.headers.apikey !== 'sb_secret_test') { res.statusCode = 401; return res.end(); }
      let m;
      if (req.method === 'GET' && (m = u.match(/^\/storage\/v1\/bucket\/(.+)$/))) {
        if (!buckets.has(m[1])) { res.statusCode = 400; return res.end('{"statusCode":"404"}'); }
        return res.end(JSON.stringify({ id: m[1], public: buckets.get(m[1]) }));
      }
      if (req.method === 'POST' && u === '/storage/v1/bucket') { const j = JSON.parse(body); buckets.set(j.id, j.public); return res.end('{}'); }
      if (req.method === 'POST' && (m = u.match(/^\/storage\/v1\/object\/sign\/([^/]+)\/(.+)$/))) return res.end(JSON.stringify({ signedURL: `/object/sign/${m[1]}/${m[2]}?token=t` }));
      if (req.method === 'POST' && (m = u.match(/^\/storage\/v1\/object\/list\/(.+)$/))) {
        const { prefix } = JSON.parse(body);
        const names = [...objects.keys()].filter((k) => k.startsWith(`${m[1]}/${prefix ? `${prefix}/` : ''}`)).map((k) => k.slice(m[1].length + 1 + (prefix ? prefix.length + 1 : 0)));
        const seen = new Map();
        for (const n of names) { const [first, ...rest] = n.split('/'); seen.set(first, rest.length ? null : objects.get(`${m[1]}/${prefix ? `${prefix}/` : ''}${n}`).length); }
        return res.end(JSON.stringify([...seen].map(([name, size]) => (size === null ? { name, id: null } : { name, id: 'x', metadata: { size, eTag: `"${size}"` } }))));
      }
      if (req.method === 'POST' && (m = u.match(/^\/storage\/v1\/object\/([^/]+)\/(.+)$/))) { objects.set(`${m[1]}/${decodeURIComponent(m[2])}`, body); return res.end('{}'); }
      if (req.method === 'GET' && (m = u.match(/^\/storage\/v1\/object\/authenticated\/([^/]+)\/(.+)$/))) {
        const o = objects.get(`${m[1]}/${decodeURIComponent(m[2])}`);
        if (!o) { res.statusCode = 404; return res.end(); }
        return res.end(o);
      }
      if (req.method === 'DELETE' && (m = u.match(/^\/storage\/v1\/object\/(.+)$/))) { for (const p of JSON.parse(body).prefixes) objects.delete(`${m[1]}/${p}`); return res.end('[]'); }
      res.statusCode = 404; res.end();
    });
  });
  await new Promise((r) => fake.listen(0, r));
  const url = `http://127.0.0.1:${fake.address().port}`;
  try {
    const store = supabaseStore({ url, key: 'sb_secret_test' });
    await store.ensure();
    assert.equal(buckets.get('backups'), false, 'created as private');
    await store.put('daily/a/db/t/00000.jsonl.gz', Buffer.from('hello'));
    assert.equal((await store.get('daily/a/db/t/00000.jsonl.gz')).toString(), 'hello');
    assert.deepEqual((await store.list('daily')).map((f) => f.key), ['daily/a/db/t/00000.jsonl.gz']);
    assert.match(await store.signedUrl('daily/a/db/t/00000.jsonl.gz'), /^http:\/\/127\.0\.0\.1:\d+\/storage\/v1\/object\/sign\/backups\/.+token=/);
    await store.remove(['daily/a/db/t/00000.jsonl.gz']);
    assert.deepEqual(await store.list('daily'), []);
    buckets.set('backups', true); // someone made it public
    await assert.rejects(supabaseStore({ url, key: 'sb_secret_test' }).ensure(), /is public/);
  } finally {
    fake.close();
  }
});
