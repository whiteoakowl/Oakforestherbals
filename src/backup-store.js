'use strict';
// Where backups are kept, and where uploaded files are read from.
// On the live site: a PRIVATE Supabase Storage bucket named "backups", reached only by server code
// with the service key (never sent to a browser). Locally and in tests: a folder (data/backups).
const fs = require('node:fs');
const path = require('node:path');
const storage = require('./storage');

const BACKUP_BUCKET = 'backups';

function supabaseStore({ url, key, bucket = BACKUP_BUCKET, mustBePrivate = true }) {
  const base = `${String(url).replace(/\/$/, '')}/storage/v1`;
  const headers = (extra = {}) => ({ apikey: key, ...(String(key).startsWith('sb_') ? {} : { Authorization: `Bearer ${key}` }), ...extra });
  const enc = (k) => k.split('/').map(encodeURIComponent).join('/');
  async function call(method, p, { json, body, extra = {}, missingOk = false } = {}) {
    const res = await fetch(base + p, {
      method,
      headers: headers({ ...(json !== undefined ? { 'Content-Type': 'application/json' } : {}), ...extra }),
      body: json !== undefined ? JSON.stringify(json) : body,
    });
    if (missingOk && (res.status === 404 || res.status === 400)) return null;
    if (!res.ok) throw new Error(`storage ${method} ${p.split('/').slice(0, 3).join('/')} answered ${res.status}`);
    return res;
  }
  let ready;
  return {
    kind: 'supabase',
    bucket,
    // Creates the bucket as private, or refuses to run if someone made it public.
    ensure() {
      ready = ready || (async () => {
        const res = await call('GET', `/bucket/${bucket}`, { missingOk: true });
        if (res) {
          const b = await res.json();
          if (mustBePrivate && b.public) {
            throw Object.assign(new Error(`The "${bucket}" storage bucket is public. In Supabase open Storage, click the bucket's menu, choose Edit bucket and turn off "Public bucket". Backups won't run until it is private.`), { code: 'BUCKET_PUBLIC' });
          }
          return;
        }
        await call('POST', '/bucket', { json: { id: bucket, name: bucket, public: false } });
      })().catch((err) => { ready = null; throw err; });
      return ready;
    },
    async put(k, buf, type = 'application/octet-stream') {
      await call('POST', `/object/${bucket}/${enc(k)}`, { body: buf, extra: { 'Content-Type': type, 'x-upsert': 'true' } });
    },
    async get(k) {
      const res = await call('GET', `/object/authenticated/${bucket}/${enc(k)}`);
      return Buffer.from(await res.arrayBuffer());
    },
    // Every object under a prefix (folders are walked), as { key, size, etag }.
    async list(prefix = '') {
      const out = [];
      const queue = [prefix.replace(/\/$/, '')];
      while (queue.length) {
        const p = queue.shift();
        for (let offset = 0; ; offset += 1000) {
          const res = await call('POST', `/object/list/${bucket}`, { json: { prefix: p, limit: 1000, offset, sortBy: { column: 'name', order: 'asc' } } });
          const items = await res.json();
          for (const it of items) {
            const k = p ? `${p}/${it.name}` : it.name;
            if (it.id === null || it.id === undefined) queue.push(k);
            else out.push({ key: k, size: Number((it.metadata && it.metadata.size) || 0), etag: String((it.metadata && (it.metadata.eTag || it.metadata.etag)) || it.updated_at || '') });
          }
          if (items.length < 1000) break;
        }
      }
      return out;
    },
    async remove(keys) {
      for (let i = 0; i < keys.length; i += 100) await call('DELETE', `/object/${bucket}`, { json: { prefixes: keys.slice(i, i + 100) } });
    },
    // A link that works for `seconds`, made on the server for the signed-in owner only.
    async signedUrl(k, seconds = 60) {
      const res = await call('POST', `/object/sign/${bucket}/${enc(k)}`, { json: { expiresIn: seconds } });
      const j = await res.json();
      return base + (j.signedURL || j.signedUrl);
    },
  };
}

function localStore(dir, { skip } = {}) {
  const root = path.resolve(dir);
  const skipDir = skip ? path.resolve(skip) : null;
  const full = (k) => {
    const p = path.resolve(root, k);
    if (p !== root && !p.startsWith(root + path.sep)) throw new Error('Invalid backup file name.');
    return p;
  };
  return {
    kind: 'local',
    dir: root,
    async ensure() { fs.mkdirSync(root, { recursive: true, mode: 0o700 }); },
    async put(k, buf) { const p = full(k); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, buf); },
    async get(k) { return fs.readFileSync(full(k)); },
    async list(prefix = '') {
      const out = [];
      const walk = (d) => {
        if (!fs.existsSync(d)) return;
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
          if (e.name.startsWith('.')) continue;
          const p = path.join(d, e.name);
          if (p === skipDir) continue; // a folder copied separately (e.g. private files inside the uploads folder)
          if (e.isDirectory()) walk(p);
          else {
            const st = fs.statSync(p);
            out.push({ key: path.relative(root, p).split(path.sep).join('/'), size: st.size, etag: `${st.size}-${Math.round(st.mtimeMs)}` });
          }
        }
      };
      walk(prefix ? full(prefix) : root);
      return out;
    },
    async remove(keys) { for (const k of keys) { try { fs.unlinkSync(full(k)); } catch { /* already gone */ } } },
    async signedUrl() { return null; },
    localPath: (k) => full(k),
  };
}

function backupStore() {
  if (storage.useSupabase) return supabaseStore({ url: storage.SUPABASE_URL, key: storage.SUPABASE_KEY });
  return localStore(process.env.BACKUP_DIR || path.join(__dirname, '..', 'data', 'backups'));
}

// Uploaded files to copy: product/page images and the private clinic and download files.
function uploadSources() {
  if (storage.useSupabase) {
    const opts = { url: storage.SUPABASE_URL, key: storage.SUPABASE_KEY, mustBePrivate: false };
    return [
      { name: storage.BUCKET, store: supabaseStore({ ...opts, bucket: storage.BUCKET }) },
      { name: storage.PRIVATE_BUCKET, store: supabaseStore({ ...opts, bucket: storage.PRIVATE_BUCKET }) },
    ];
  }
  return [
    { name: 'uploads', store: localStore(storage.UPLOAD_DIR, { skip: storage.PRIVATE_DIR }) },
    { name: 'private-uploads', store: localStore(storage.PRIVATE_DIR) },
  ];
}

module.exports = { BACKUP_BUCKET, supabaseStore, localStore, backupStore, uploadSources };
