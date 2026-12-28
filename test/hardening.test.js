'use strict';
// Site health: foreign-key indexes, Content-Security-Policy, asset caching, canonical/share/structured
// data on public pages, and spam protection on the public forms.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { start, Client } = require('./helpers');
const { get, all } = require('../src/db');

let ctx;
before(async () => { ctx = await start(); });
after(async () => { await ctx.close(); });

test('every column that links to another table has an index', async () => {
  const missing = await all(`
    SELECT c.conrelid::regclass::text AS tbl, a.attname AS col
    FROM pg_constraint c
    JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
    WHERE c.contype = 'f'
      AND NOT EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid = c.conrelid AND i.indkey[0] = c.conkey[1])`);
  assert.deepEqual(missing, [], `unindexed foreign keys: ${missing.map((r) => `${r.tbl}.${r.col}`).join(', ')}`);
});

test('pages send a Content-Security-Policy, and every script tag carries its nonce', async () => {
  for (const url of ['/', '/admin/login', '/pages/contact']) {
    const res = await fetch(ctx.base + url);
    const csp = res.headers.get('content-security-policy');
    assert.ok(csp, `${url} has no CSP`);
    const nonce = csp.match(/'nonce-([^']+)'/)[1];
    assert.match(csp, /object-src 'none'/);
    assert.match(csp, /frame-ancestors 'self'/);
    const html = await res.text();
    const scripts = html.match(/<script\b[^>]*>/g) || [];
    assert.ok(scripts.length > 0);
    for (const tag of scripts) assert.ok(tag.includes(`nonce="${nonce}"`), `${url}: ${tag}`);
  }
});

test('no template uses inline event handlers, which the policy would block', () => {
  const offenders = [];
  const walk = (dir) => {
    for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, f.name);
      if (f.isDirectory()) walk(p);
      else if (/\.(ejs|html)$/.test(f.name) && /\son[a-z]+=["']/i.test(fs.readFileSync(p, 'utf8'))) offenders.push(p);
    }
  };
  walk(path.join(__dirname, '..', 'views'));
  walk(path.join(__dirname, '..', 'public'));
  assert.deepEqual(offenders, []);
});

test('stylesheets and scripts use versioned URLs that can be cached for a year', async () => {
  const html = await (await fetch(`${ctx.base}/`)).text();
  const m = html.match(/\/public\/js\/store\.js\?v=([0-9a-f]{10})/);
  assert.ok(m, 'store.js is not versioned');
  assert.match(html, /\/public\/css\/store\.css\?v=[0-9a-f]{10}/);
  assert.match(html, /\/public\/js\/pwa\.js\?v=[0-9a-f]{10}/);
  const res = await fetch(`${ctx.base}/public/js/store.js?v=${m[1]}`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('cache-control'), /max-age=31536000/);
});

test('public pages have a canonical address, a share image and (home) structured data', async () => {
  const home = await (await fetch(`${ctx.base}/?utm_source=x`)).text();
  assert.match(home, new RegExp(`<link rel="canonical" href="${ctx.base}/">`));
  const og = home.match(/<meta property="og:image" content="([^"]+)">/);
  assert.ok(og && /^https?:\/\//.test(og[1]) && !og[1].endsWith('.svg'), `og:image ${og && og[1]}`);
  assert.equal((await fetch(og[1].replace(/^https?:\/\/[^/]+/, ctx.base))).status, 200);
  const ld = home.match(/<script type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/);
  assert.ok(ld, 'no structured data on the home page');
  const data = JSON.parse(ld[1]);
  assert.equal(data[0]['@type'], 'OnlineStore');
  assert.ok(data[0].name && data[0].url && data[0].logo);

  const all2 = await (await fetch(`${ctx.base}/collections/all?page=2&sort=x`)).text();
  assert.match(all2, new RegExp(`<link rel="canonical" href="${ctx.base}/collections/all\\?page=2">`));
  for (const url of ['/collections', '/blogs/news', '/pages/contact']) {
    assert.match(await (await fetch(ctx.base + url)).text(), new RegExp(`<link rel="canonical" href="${ctx.base}${url}">`));
  }
});

test('spam bots that fill the hidden field create no subscriber, enquiry or account', async () => {
  const c = new Client(ctx.base);
  await c.post('/newsletter', { email: 'bot1@spam.test', website: 'http://spam.test' });
  assert.equal(await get("SELECT 1 FROM customers WHERE email = 'bot1@spam.test'"), undefined);
  await c.post('/contact', { email: 'bot2@spam.test', message: 'buy now', website: 'http://spam.test' }, '/pages/contact');
  assert.equal(await get("SELECT 1 FROM leads WHERE email = 'bot2@spam.test'").catch(() => undefined), undefined);
  await c.post('/account/register', { email: 'bot3@spam.test', password: 'password123', website: 'x' }, '/account/register');
  assert.equal(await get("SELECT 1 FROM customers WHERE email = 'bot3@spam.test'"), undefined);

  // People still get through.
  await c.post('/newsletter', { email: 'real@person.test' });
  assert.ok(await get("SELECT 1 FROM customers WHERE email = 'real@person.test'"));
  const linky = await c.post('/contact', { email: 'p@person.test', message: 'http://a http://b http://c http://d' }, '/pages/contact');
  assert.equal(linky.status, 302);
  assert.equal(await get("SELECT 1 FROM leads WHERE email = 'p@person.test'").catch(() => undefined), undefined);
});

test('the contact form is rate limited per address', async () => {
  const c = new Client(ctx.base);
  let last;
  for (let i = 0; i < 12; i++) last = await c.post('/contact', { email: `r${i}@person.test`, message: 'hello' }, '/pages/contact');
  assert.equal(last.status, 429);
});

test('every applied migration is also listed in Supabase\'s migration history', async () => {
  const applied = (await all('SELECT id FROM schema_migrations ORDER BY id')).map((r) => r.id);
  const listed = await all('SELECT version, name FROM supabase_migrations.schema_migrations ORDER BY version');
  assert.deepEqual(listed.map((r) => `${r.version}_${r.name}`), ['0000_base_schema', ...applied]);
  assert.ok(applied.includes('0023_checkout_idempotency'));
});
