'use strict';
// Daily backups that the site makes and checks itself, and a monthly practice restore.
//
// Netlify stops a scheduled function after about 30 seconds, so the work is split into small steps.
// netlify/functions/backup.js calls tick() every 10 minutes; tick() works for up to ~20 seconds,
// saves where it got to in the "backups" table, and the next call carries on.
//
// A backup:  every table in the public schema (read from the database, so new tables are included),
//   1,000 rows per gzip file -> uploaded files copied once each -> every file read back and its
//   SHA-256 and row count compared -> one download file -> marked "checked" (or "failed").
// A practice restore: the newest checked backup is loaded into scratch tables in a separate schema
//   ("backup_check"), every row is compared with the files, then the scratch tables are dropped.
//   The real tables are never written to.
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { get, all, run, insert } = require('./db');
const { backupStore, uploadSources } = require('./backup-store');
const quality = require('./quality-report');
const secrets = require('./secrets');

const PAGE_ROWS = 1000;
const STEP_BUDGET_MS = Number(process.env.BACKUP_STEP_BUDGET_MS) || 20000;
const START_HOUR_UTC = Number(process.env.BACKUP_HOUR_UTC || 8); // about 3-4am in US Eastern time
const STALE_HOURS = 6;
const KEEP_DAILY_DAYS = 30;
const KEEP_MONTHLY = 12;
const KEEP_FAILED_DAYS = 3;
const SCRATCH_SCHEMA = 'backup_check';

// Left out on purpose (shown on the backups page). Accounts themselves are kept.
const EXCLUDED_TABLES = {
  sessions: 'Open sign-ins (everyone signs in again after a restore)',
  login_attempts: 'Sign-in attempt counters',
  password_resets: 'Customer password-reset links',
  staff_password_resets: 'Staff password-reset links',
  staff_recovery_codes: 'Staff two-step recovery codes',
  backups: 'The backup history itself',
};
const EXCLUDED_COLUMNS = {
  staff: { password_hash: 'Staff passwords', totp_secret_enc: 'Staff two-step sign-in secrets' },
  customers: { password_hash: 'Customer passwords' },
  orders: { token: 'Private order-status links' },
  invoices: { token: 'Private invoice payment links' },
  download_links: { token: 'Private download links' },
  abandoned_checkouts: { token: 'Cart reminder links' },
  practitioner_profiles: { calendar_token: 'Private calendar feed links' },
};
const SETTINGS_SECRETS = secrets.SECRET_FIELDS; // Stripe keys and the email password saved in Settings

function exclusions() {
  const list = Object.values(EXCLUDED_TABLES);
  for (const cols of Object.values(EXCLUDED_COLUMNS)) list.push(...Object.values(cols));
  list.push('Stripe secret key, Stripe webhook secret and email password saved in Settings');
  return list;
}

/* ---------- small helpers ---------- */

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const qi = (name) => `"${String(name).replace(/"/g, '""')}"`;
const parse = (text, fallback) => { try { return JSON.parse(text); } catch { return fallback; } };
const linesOf = (gz) => { const text = zlib.gunzipSync(gz).toString('utf8'); return text ? text.replace(/\n$/, '').split('\n') : []; };
const today = (d = new Date()) => d.toISOString().slice(0, 10);

// Same row, same text, whatever the key order or spacing: used to compare saved and restored rows.
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
  return JSON.stringify(value);
}
// Order-independent fingerprint of a set of rows (sum of each row's SHA-256, mod 2^256).
const MOD = 1n << 256n;
function addRows(digestHex, lines) {
  let d = BigInt(`0x${digestHex || '0'}`);
  for (const line of lines) d = (d + BigInt(`0x${sha256(canonical(JSON.parse(line)))}`)) % MOD;
  return d.toString(16);
}

function stripSettingsSecrets(line) {
  const row = JSON.parse(line);
  const fields = SETTINGS_SECRETS[row.key];
  if (!fields) return line;
  const value = parse(row.value, null);
  if (!value || typeof value !== 'object') return line;
  for (const f of fields) delete value[f];
  return JSON.stringify({ ...row, value: JSON.stringify(value) });
}

async function publicTables() {
  const rows = await all(`SELECT c.relname AS name,
      (SELECT string_agg(a.attname, ',' ORDER BY k.n) FROM pg_index i
        JOIN LATERAL unnest(i.indkey) WITH ORDINALITY k(attnum, n) ON true
        JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
        WHERE i.indrelid = c.oid AND i.indisprimary) AS pk
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') ORDER BY c.relname`);
  return rows.map((r) => ({ name: r.name, pk: r.pk ? r.pk.split(',') : [] }));
}

function rowExpression(table) {
  const cols = Object.keys(EXCLUDED_COLUMNS[table] || {});
  return cols.length ? `(to_jsonb(t) - ARRAY[${cols.map((c) => `'${c}'`).join(', ')}]::text[])::text` : 'to_jsonb(t)::text';
}

/* ---------- run bookkeeping ---------- */

async function load(id) {
  const b = await get('SELECT * FROM backups WHERE id = ?', id);
  if (!b) return null;
  return { ...b, state: parse(b.state, {}), tables: parse(b.tables, {}), uploads: parse(b.uploads, []), failures: parse(b.failures, []) };
}
async function save(b, extra = {}) {
  await run('UPDATE backups SET state = ?, tables = ?, uploads = ?, failures = ? WHERE id = ?',
    JSON.stringify(b.state), JSON.stringify(b.tables), JSON.stringify(b.uploads), JSON.stringify(b.failures), b.id);
  for (const [k, v] of Object.entries(extra)) await run(`UPDATE backups SET ${k} = ? WHERE id = ?`, v, b.id);
}
// Only one worker at a time: a short lease that a crashed worker can't hold forever.
async function claim(id) {
  return (await run("UPDATE backups SET lease_until = now() + interval '90 seconds' WHERE id = ? AND status = 'running' AND (lease_until IS NULL OR lease_until < now())", id)).changes > 0;
}
const release = (id) => run('UPDATE backups SET lease_until = NULL WHERE id = ?', id);

async function finish(b, { status, error = null }) {
  const tables = Object.values(b.tables);
  const passed = tables.filter((t) => t.checked === true).length;
  let failed = tables.filter((t) => t.checked === false).length;
  if (status === 'failed' && failed === 0) failed = 1; // stopped early or failed outside a table: never report a clean pass
  await save(b);
  await run(`UPDATE backups SET status = ?, finished_at = now(), checked_at = CASE WHEN ? = 'checked' THEN now() ELSE NULL END,
    tables_passed = ?, tables_failed = ?, error = ?, lease_until = NULL WHERE id = ?`, status, status, passed, failed, error, b.id);
  const name = b.kind === 'backup' ? 'Daily backup' : 'Practice restore';
  const reportStatus = await quality.send({ name, passed, failed, failures: status === 'failed' ? b.failures : [] });
  await run('UPDATE backups SET report_status = ? WHERE id = ?', reportStatus, b.id);
  if (b.kind === 'backup' && status === 'checked') await applyRetention().catch((err) => console.error('[backups] retention failed:', err.message));
  return status;
}

function fail(b, reason) {
  if (!b.failures.includes(reason)) b.failures.push(reason);
}

/* ---------- backup steps ---------- */

async function backupStep(b, store) {
  const s = b.state;
  switch (s.phase) {
    case 'start': {
      await store.ensure();
      const tables = (await publicTables()).filter((t) => !EXCLUDED_TABLES[t.name]);
      s.tables = tables;
      for (const t of tables) b.tables[t.name] = { rows: 0, files: [], excludedColumns: Object.keys(EXCLUDED_COLUMNS[t.name] || {}) };
      Object.assign(s, { phase: 'tables', ti: 0, offset: 0, page: 0 });
      return;
    }
    case 'tables': {
      const t = s.tables[s.ti];
      if (!t) { s.phase = 'uploads-list'; return; }
      const order = t.pk.length ? t.pk.map(qi).join(', ') : 't::text';
      const rows = await all(`SELECT ${rowExpression(t.name)} AS r FROM public.${qi(t.name)} t ORDER BY ${order} LIMIT ${PAGE_ROWS} OFFSET ${Number(s.offset)}`);
      if (rows.length) {
        let lines = rows.map((r) => r.r);
        if (t.name === 'settings') lines = lines.map(stripSettingsSecrets);
        const gz = zlib.gzipSync(Buffer.from(`${lines.join('\n')}\n`, 'utf8'));
        const key = `${b.prefix}/db/${t.name}/${String(s.page).padStart(5, '0')}.jsonl.gz`;
        await store.put(key, gz, 'application/gzip');
        b.tables[t.name].files.push({ key, sha256: sha256(gz), rows: lines.length, bytes: gz.length });
        b.tables[t.name].rows += lines.length;
        s.offset += rows.length;
        s.page += 1;
      }
      if (rows.length < PAGE_ROWS) Object.assign(s, { ti: s.ti + 1, offset: 0, page: 0 });
      return;
    }
    case 'uploads-list': {
      const queue = [];
      for (const src of uploadSources()) {
        for (const f of await src.store.list('')) if (!f.key.split('/').some((p) => p.startsWith('.'))) queue.push({ b: src.name, n: f.key, e: f.etag, z: f.size });
      }
      const prior = await get("SELECT uploads FROM backups WHERE kind = 'backup' AND status = 'checked' AND deleted_at IS NULL ORDER BY started_at DESC LIMIT 1");
      s.prior = Object.fromEntries(parse(prior && prior.uploads, []).map((u) => [`${u.b}\n${u.n}\n${u.e}`, u.s]));
      s.existing = (await store.list('files')).map((f) => f.key.slice('files/'.length));
      Object.assign(s, { phase: 'uploads-copy', queue, ui: 0 });
      return;
    }
    case 'uploads-copy': {
      const item = s.queue[s.ui];
      if (!item) { Object.assign(s, { phase: 'verify', vi: 0, queue: [], prior: {}, existing: [] }); return; }
      const known = s.prior[`${item.b}\n${item.n}\n${item.e}`];
      if (known && s.existing.includes(known)) {
        b.uploads.push({ ...item, s: known });
      } else {
        const src = uploadSources().find((x) => x.name === item.b);
        const data = await src.store.get(item.n);
        const hash = sha256(data);
        if (!s.existing.includes(hash)) {
          await store.put(`files/${hash}`, data);
          // Read the copy straight back: it must be byte for byte the same.
          if (sha256(await store.get(`files/${hash}`)) !== hash) fail(b, 'uploaded files: a copy did not match');
          s.existing.push(hash);
        }
        b.uploads.push({ ...item, s: hash, z: data.length });
        s.newUploads = (s.newUploads || 0) + 1;
      }
      s.ui += 1;
      return;
    }
    case 'verify': {
      // Every database file is read back; its SHA-256 and row count must match what was saved.
      const files = Object.entries(b.tables).flatMap(([name, t]) => t.files.map((f) => ({ name, ...f })));
      const f = files[s.vi];
      if (!f) {
        for (const [name, t] of Object.entries(b.tables)) if (t.checked !== false) t.checked = true;
        // Every uploaded file this backup lists must have its copy in storage, with the right size.
        const stored = new Map((await store.list('files')).map((x) => [x.key.slice('files/'.length), x.size]));
        const missing = b.uploads.filter((u) => !stored.has(u.s) || (u.z && stored.get(u.s) !== u.z)).length;
        if (missing) fail(b, `uploaded files: ${missing} copies missing or wrong size`);
        s.phase = 'bundle';
        return;
      }
      let ok = false;
      try {
        const gz = await store.get(f.key);
        ok = sha256(gz) === f.sha256 && linesOf(gz).length === f.rows;
      } catch { ok = false; }
      if (!ok) { b.tables[f.name].checked = false; fail(b, `${f.name}: file did not match its checksum or row count`); }
      s.vi += 1;
      return;
    }
    case 'bundle': {
      // One file the owner can download: a tar archive of the manifest and every database file.
      const manifest = {
        format: 'oakforest-backup-1', version: quality.VERSION, backup_id: b.id, created_at: b.started_at,
        excluded: exclusions(),
        tables: Object.fromEntries(Object.entries(b.tables).map(([n, t]) => [n, { rows: t.rows, files: t.files.map(({ key, sha256: h, rows }) => ({ file: key.slice(b.prefix.length + 1), sha256: h, rows })) }])),
        uploaded_files: b.uploads.map((u) => ({ bucket: u.b, name: u.n, sha256: u.s, bytes: u.z })),
        note: 'Uploaded files are kept in the backups bucket under files/<sha256>; they are not inside this download.',
      };
      const entries = [{ name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest, null, 2)) }];
      for (const t of Object.values(b.tables)) for (const f of t.files) entries.push({ name: f.key.slice(b.prefix.length + 1), data: await store.get(f.key) });
      await store.put(`${b.prefix}/manifest.json`, entries[0].data, 'application/json');
      const tar = makeTar(entries);
      const key = `${b.prefix}/oakforest-backup-${b.prefix.split('/')[1].slice(0, 10)}.tar`;
      await store.put(key, tar, 'application/x-tar');
      const hash = sha256(tar);
      if (sha256(await store.get(key)) !== hash) fail(b, 'download file: did not match after saving');
      await save(b, { bundle_key: key, bundle_bytes: tar.length, bundle_sha256: hash });
      s.phase = 'finish';
      return;
    }
    case 'finish': {
      const tables = Object.values(b.tables);
      const files = tables.reduce((n, t) => n + t.files.length, 0);
      const bytes = tables.reduce((n, t) => n + t.files.reduce((m, f) => m + f.bytes, 0), 0);
      await save(b, {
        table_count: tables.length, row_count: tables.reduce((n, t) => n + t.rows, 0), file_count: files, size_bytes: bytes, upload_count: b.uploads.length,
      });
      s.phase = 'done';
      return finish(b, { status: b.failures.length ? 'failed' : 'checked', error: b.failures.length ? 'Some files did not match after saving.' : null });
    }
    default:
      return null;
  }
}

/* ---------- practice restore steps ---------- */

async function restoreStep(b, store) {
  const s = b.state;
  switch (s.phase) {
    case 'start': {
      const src = await load(b.source_backup_id);
      if (!src) throw Object.assign(new Error('There is no checked backup to practise with yet.'), { reason: 'no checked backup to practise with' });
      await run(`CREATE SCHEMA IF NOT EXISTS ${SCRATCH_SCHEMA}`);
      s.source = Object.entries(src.tables).map(([name, t]) => ({ name, rows: t.rows, files: t.files, excluded: t.excludedColumns || [] }));
      for (const t of s.source) b.tables[t.name] = { rows: t.rows };
      Object.assign(s, { phase: 'table', ti: 0 });
      return;
    }
    case 'table': {
      const t = s.source[s.ti];
      if (!t) { s.phase = 'finish'; return; }
      const exists = await get("SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relname = ?", t.name);
      if (!exists) { b.tables[t.name].checked = false; fail(b, `${t.name}: table no longer exists`); s.ti += 1; return; }
      const scratch = `${SCRATCH_SCHEMA}.${qi(t.name)}`;
      await run(`DROP TABLE IF EXISTS ${scratch}`);
      await run(`CREATE TABLE ${scratch} (LIKE public.${qi(t.name)})`);
      // Columns left out of the backup come back empty, so no column may insist on a value.
      const notNull = await all(`SELECT attname FROM pg_attribute WHERE attrelid = '${scratch.replace(/'/g, "''")}'::regclass AND attnum > 0 AND NOT attisdropped AND attnotnull`);
      if (notNull.length) await run(`ALTER TABLE ${scratch} ${notNull.map((c) => `ALTER COLUMN ${qi(c.attname)} DROP NOT NULL`).join(', ')}`);
      Object.assign(s, { phase: 'load', fi: 0, digest: '0', count: 0 });
      return;
    }
    case 'load': {
      const t = s.source[s.ti];
      const f = t.files[s.fi];
      if (!f) { s.phase = 'compare'; return; }
      const gz = await store.get(f.key);
      if (sha256(gz) !== f.sha256) {
        b.tables[t.name].checked = false;
        fail(b, `${t.name}: file did not match its checksum`);
        s.phase = 'drop';
        return;
      }
      const lines = linesOf(gz);
      s.digest = addRows(s.digest, lines);
      s.count += lines.length;
      const scratch = `${SCRATCH_SCHEMA}.${qi(t.name)}`;
      await run(`INSERT INTO ${scratch} SELECT * FROM jsonb_populate_recordset(NULL::${scratch}, ?::jsonb)`, `[${lines.join(',')}]`);
      s.fi += 1;
      return;
    }
    case 'compare': {
      const t = s.source[s.ti];
      const scratch = `${SCRATCH_SCHEMA}.${qi(t.name)}`;
      const minus = t.excluded.length ? ` - ARRAY[${t.excluded.map((c) => `'${c.replace(/'/g, "''")}'`).join(', ')}]::text[]` : '';
      const restored = (await all(`SELECT (to_jsonb(r)${minus})::text AS r FROM ${scratch} r`)).map((x) => x.r);
      const ok = restored.length === s.count && s.count === t.rows && addRows('0', restored) === s.digest;
      b.tables[t.name].checked = ok;
      b.tables[t.name].restored = restored.length;
      if (!ok) fail(b, `${t.name}: restored rows did not match the backup`);
      s.phase = 'drop';
      return;
    }
    case 'drop': {
      await run(`DROP TABLE IF EXISTS ${SCRATCH_SCHEMA}.${qi(s.source[s.ti].name)}`);
      Object.assign(s, { phase: 'table', ti: s.ti + 1 });
      return;
    }
    case 'finish': {
      await run(`DROP SCHEMA IF EXISTS ${SCRATCH_SCHEMA} CASCADE`);
      const tables = Object.values(b.tables);
      await save(b, { table_count: tables.length, row_count: tables.reduce((n, t) => n + (t.restored || 0), 0) });
      s.phase = 'done';
      return finish(b, { status: b.failures.length ? 'failed' : 'checked', error: b.failures.length ? 'Some tables did not restore exactly.' : null });
    }
    default:
      return null;
  }
}

/* ---------- tar (for the download) ---------- */

function makeTar(entries) {
  const blocks = [];
  for (const { name, data } of entries) {
    const h = Buffer.alloc(512);
    h.write(name.slice(0, 99), 0, 'utf8');
    h.write('0000600\0', 100); h.write('0000000\0', 108); h.write('0000000\0', 116);
    h.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124);
    h.write(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, '0')}\0`, 136);
    h.write('        ', 148); h.write('0', 156); h.write('ustar\0', 257); h.write('00', 263);
    let sum = 0;
    for (const byte of h) sum += byte;
    h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
    blocks.push(h, data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return Buffer.concat(blocks);
}

/* ---------- retention ---------- */

// Keeps: the newest checked backup (always), one per day for 30 days, the first of each month for 12
// months, and failed runs for 3 days. Everything else has its files deleted; the history row stays.
async function applyRetention(now = new Date()) {
  const store = backupStore();
  const rows = await all("SELECT id, started_at, status, prefix FROM backups WHERE kind = 'backup' AND deleted_at IS NULL AND status IN ('checked', 'failed') ORDER BY started_at DESC");
  const keep = new Set();
  const ageDays = (r) => (now - new Date(r.started_at)) / 86400000;
  const checked = rows.filter((r) => r.status === 'checked');
  if (checked[0]) keep.add(checked[0].id);
  const days = new Set();
  for (const r of checked) {
    const day = new Date(r.started_at).toISOString().slice(0, 10);
    if (ageDays(r) <= KEEP_DAILY_DAYS && !days.has(day)) { days.add(day); keep.add(r.id); }
  }
  const months = new Set();
  for (const r of [...checked].reverse()) {
    const month = new Date(r.started_at).toISOString().slice(0, 7);
    if (ageDays(r) <= KEEP_MONTHLY * 31 && !months.has(month)) { months.add(month); keep.add(r.id); }
  }
  for (const r of rows) if (r.status === 'failed' && ageDays(r) <= KEEP_FAILED_DAYS) keep.add(r.id);
  for (const r of rows) {
    if (keep.has(r.id) || !r.prefix) continue;
    const files = (await store.list(r.prefix)).map((f) => f.key);
    if (files.length) await store.remove(files);
    await run('UPDATE backups SET deleted_at = now() WHERE id = ?', r.id);
  }
  // Uploaded-file copies no kept backup refers to any more (a running backup's copies are kept too).
  const referenced = new Set();
  for (const r of await all("SELECT uploads FROM backups WHERE kind = 'backup' AND deleted_at IS NULL AND status IN ('checked', 'running')")) {
    for (const u of parse(r.uploads, [])) referenced.add(u.s);
  }
  if (await get("SELECT 1 FROM backups WHERE kind = 'backup' AND status = 'running'")) return; // a run may be copying right now
  const orphans = (await store.list('files')).map((f) => f.key).filter((k) => !referenced.has(k.slice('files/'.length)));
  if (orphans.length) await store.remove(orphans);
}

/* ---------- starting and running ---------- */

async function start(kind, trigger) {
  if (await get("SELECT 1 FROM backups WHERE status = 'running'")) return null;
  if (kind === 'restore_test') {
    const src = await get("SELECT id FROM backups WHERE kind = 'backup' AND status = 'checked' AND deleted_at IS NULL ORDER BY started_at DESC LIMIT 1");
    return insert("INSERT INTO backups (kind, trigger, source_backup_id, state) VALUES ('restore_test', ?, ?, ?)", trigger, src ? src.id : null, JSON.stringify({ phase: 'start' }));
  }
  const id = await insert("INSERT INTO backups (kind, trigger, state) VALUES ('backup', ?, ?)", trigger, JSON.stringify({ phase: 'start' }));
  await run('UPDATE backups SET prefix = ? WHERE id = ?', `daily/${new Date().toISOString().replace(/[:.]/g, '-')}-${id}`, id);
  return id;
}

// Works on the running backup or practice restore until the time budget is used.
async function work(id, deadline) {
  if (!await claim(id)) return 'busy';
  const store = backupStore();
  let b = await load(id);
  try {
    // At least one step per call, then as many as fit in the time budget.
    do {
      const result = await (b.kind === 'backup' ? backupStep(b, store) : restoreStep(b, store));
      if (result === 'checked' || result === 'failed') return result;
      await save(b);
    } while (Date.now() < deadline && b.state.phase !== 'done');
    await release(id);
    return 'continuing';
  } catch (err) {
    // Reasons sent to the Command Center name the step or table only, never data.
    const t = b.state.tables && b.state.tables[b.state.ti];
    fail(b, err.code === 'BUCKET_PUBLIC' ? 'backups bucket is public' : err.reason || `stopped during ${b.state.phase}${t && t.name ? ` (${t.name})` : ''}`);
    console.error(`[backups] ${b.kind} ${id} failed:`, err.message);
    if (b.kind === 'restore_test') await run(`DROP SCHEMA IF EXISTS ${SCRATCH_SCHEMA} CASCADE`).catch(() => {});
    return finish(b, { status: 'failed', error: err.code === 'BUCKET_PUBLIC' || err.reason ? err.message : `Stopped during the "${b.state.phase}" step: ${err.message}`.slice(0, 500) });
  }
}

// Called every 10 minutes (and by the owner's buttons). Decides what, if anything, needs doing.
async function tick({ now = new Date(), budgetMs = STEP_BUDGET_MS, trigger = 'schedule' } = {}) {
  const deadline = Date.now() + budgetMs;
  // A run that hasn't finished in 6 hours has stopped for good.
  for (const stale of await all(`SELECT id FROM backups WHERE status = 'running' AND started_at < now() - interval '${STALE_HOURS} hours'`)) {
    const b = await load(stale.id);
    fail(b, 'stopped early: did not finish within 6 hours');
    await finish(b, { status: 'failed', error: 'Stopped early: did not finish within 6 hours.' });
  }
  let running = await get("SELECT id FROM backups WHERE status = 'running' ORDER BY id LIMIT 1");
  if (!running && now.getUTCHours() >= START_HOUR_UTC
    && !await get("SELECT 1 FROM backups WHERE kind = 'backup' AND started_at >= ?::date", today(now))) {
    running = { id: await start('backup', trigger) };
  }
  if (!running && !await get("SELECT 1 FROM backups WHERE kind = 'restore_test' AND started_at >= date_trunc('month', ?::timestamptz)", now.toISOString())
    && await get("SELECT 1 FROM backups WHERE kind = 'backup' AND status = 'checked' AND deleted_at IS NULL")) {
    running = { id: await start('restore_test', trigger) };
  }
  if (!running || !running.id) return { action: 'nothing to do' };
  return { id: running.id, result: await work(running.id, deadline) };
}

// The owner's "Start backup now" / "Practice restore now" buttons.
async function startNow(kind, budgetMs) {
  const id = await start(kind, 'manual');
  if (!id) return { result: 'already running' };
  return { id, result: await work(id, Date.now() + budgetMs) };
}

async function continueNow(budgetMs) {
  const running = await get("SELECT id FROM backups WHERE status = 'running' ORDER BY id LIMIT 1");
  return running ? { id: running.id, result: await work(running.id, Date.now() + budgetMs) } : { result: 'nothing running' };
}

const latestChecked = () => get("SELECT * FROM backups WHERE kind = 'backup' AND status = 'checked' AND deleted_at IS NULL AND bundle_key IS NOT NULL ORDER BY started_at DESC LIMIT 1");

// Space used in the backups bucket: kept database backups and download files, plus uploaded-file copies once each.
async function storageUsed() {
  const db = await get("SELECT COALESCE(SUM(size_bytes + bundle_bytes), 0) AS n, COUNT(*) AS c FROM backups WHERE kind = 'backup' AND deleted_at IS NULL AND status = 'checked'");
  const uploads = new Map();
  for (const r of await all("SELECT uploads FROM backups WHERE kind = 'backup' AND deleted_at IS NULL AND status = 'checked'")) {
    for (const u of parse(r.uploads, [])) uploads.set(u.s, Number(u.z) || 0);
  }
  const uploadBytes = [...uploads.values()].reduce((a, b) => a + b, 0);
  return { backups: Number(db.c), databaseBytes: Number(db.n), uploadBytes, total: Number(db.n) + uploadBytes };
}

module.exports = {
  tick, startNow, continueNow, applyRetention, latestChecked, storageUsed, exclusions, load,
  EXCLUDED_TABLES, EXCLUDED_COLUMNS, SCRATCH_SCHEMA, makeTar, canonical, START_HOUR_UTC,
};
