'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { execFileSync } = require('child_process');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lp-upgrade-'));
let n = 0;

async function boot(env) {
  for (const k of ['ADMIN_API_KEY', 'NODE_ENV', 'SEED_DEMO_DATA', 'APPLE_TEAM_ID', 'APPLE_PASS_TYPE_ID', 'APPLE_PASS_CERT_P12_BASE64', 'APPLE_PASS_CERT_PASSWORD', 'APPLE_WWDR_PEM_B64', 'PUBLIC_BASE_URL']) delete process.env[k];
  Object.assign(process.env, env, { LOCAL_DB_PATH: path.join(tmp, 'db' + (n++) + '.json') });
  delete require.cache[require.resolve('../src/server')];
  const { createApp } = require('../src/server');
  const { app, db } = await createApp();
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  return { db, base: 'http://127.0.0.1:' + server.address().port, close: () => new Promise((r) => server.close(r)) };
}
const json = (body, headers = {}) => ({ method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });

test('admin API rejects missing/wrong key (key set) and stays locked in production when unset', async () => {
  const a = await boot({ ADMIN_API_KEY: 'k_secret_123' });
  try {
    const store = (await a.db.listStores())[0];
    for (const [method, p] of [['GET', '/api/v1/stores'], ['GET', '/api/v1/stores/' + store.id + '/passes'], ['POST', '/api/v1/stores/' + store.id + '/campaigns/send'], ['GET', '/api/v1/setup']]) {
      const opts = { method, headers: { 'Content-Type': 'application/json' }, body: method === 'POST' ? '{"message":"x"}' : undefined };
      assert.equal((await fetch(a.base + p, opts)).status, 401, 'missing key ' + p);
      assert.equal((await fetch(a.base + p, { ...opts, headers: { ...opts.headers, 'x-admin-key': 'wrong' } })).status, 401, 'wrong key ' + p);
    }
    assert.equal((await fetch(a.base + '/api/v1/stores?admin_key=k_secret_123')).status, 401, 'query-string keys are not accepted');
    const ok = await fetch(a.base + '/api/v1/stores', { headers: { 'x-admin-key': 'k_secret_123' } });
    assert.equal(ok.status, 200);
    const okBearer = await fetch(a.base + '/api/v1/stores', { headers: { Authorization: 'Bearer k_secret_123' } });
    assert.equal(okBearer.status, 200);
    const s = (await ok.json()).stores[0];
    assert.equal(s.klaviyo_api_key, '');
    const status = await (await fetch(a.base + '/api/v1/status')).json();
    assert.equal(JSON.stringify(status).includes('lp_live_'), false, 'public status has no keys');
  } finally { await a.close(); }

  const b = await boot({ NODE_ENV: 'production' });
  try {
    const r = await fetch(b.base + '/api/v1/stores', { headers: { 'x-admin-key': 'lp_dev_secret_change_me' } });
    assert.equal(r.status, 401);
    assert.equal((await r.json()).setup_required, true);
    assert.equal((await fetch(b.base + '/api/v1/stores')).status, 401);
    const h = await fetch(b.base + '/health');
    assert.equal(h.status, 200);
    const hj = await h.json();
    assert.equal(hj.ok, true); assert.equal(typeof hj.uptime_seconds, 'number'); assert.equal(hj.db_mode, 'local');
    assert.equal((await b.db.listPasses((await b.db.listStores())[0].id)).length, 0, 'no demo members seeded by default');
  } finally { await b.close(); }
});

test('webhook key rotation: old key stops working, new key works', async () => {
  const a = await boot({ ADMIN_API_KEY: 'k1' });
  try {
    const store = (await a.db.listStores())[0];
    const oldKey = store.api_key;
    const H = { 'x-admin-key': 'k1' };
    const rot = await (await fetch(a.base + '/api/v1/stores/' + store.id + '/rotate-api-key', json({}, H))).json();
    assert.ok(rot.store.api_key.startsWith('lp_live_')); assert.notEqual(rot.store.api_key, oldKey);
    const msg = { email: 'nobody@example.com', message: 'hi' };
    assert.equal((await fetch(a.base + '/api/v1/webhooks/klaviyo/push', json(msg, { 'x-api-key': oldKey }))).status, 401);
    assert.equal((await fetch(a.base + '/api/v1/webhooks/klaviyo/push', json(msg, { 'x-api-key': rot.store.api_key }))).status, 200);
  } finally { await a.close(); }
});

test('join: POST signup with consent, no PII in URLs, brand + perks copy, legacy ?email links scrubbed', async () => {
  const a = await boot({ ADMIN_API_KEY: 'k1' });
  try {
    const page = await (await fetch(a.base + '/join/luna-bear-gear')).text();
    assert.match(page, /method="POST"/); assert.match(page, /#1A3A2A/); assert.match(page, /#D4AF37/); assert.match(page, /#FAF6EE/);
    assert.match(page, /Yes, send me VIP perks/); assert.doesNotMatch(page, /\$10 Off/i);
    assert.match(page, /74 Kilburn St, New Bedford, MA 02740/);
    const legacy = await fetch(a.base + '/join/luna-bear-gear?email=x@y.com&name=X', { redirect: 'manual' });
    assert.equal(legacy.status, 302); assert.doesNotMatch(legacy.headers.get('location'), /email|x@y/);
    const form = (o) => ({ method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(o).toString() });
    assert.equal((await fetch(a.base + '/join/luna-bear-gear', form({ name: 'Layla', email: 'layla@example.com' }))).status, 400, 'consent required');
    const r = await fetch(a.base + '/join/luna-bear-gear', form({ name: 'Layla', email: 'layla@example.com', consent: 'yes', redirect: 'https://www.lunabeargear.com/shop' }));
    assert.equal(r.status, 303);
    const loc = r.headers.get('location');
    assert.doesNotMatch(loc, /layla|example\.com|%40|@/i);
    const wallet = await (await fetch(a.base + loc)).text();
    assert.match(wallet, /Add to Apple Wallet/); assert.match(wallet, /Layla/); assert.match(wallet, /#lp=LP-/);
    const serial = loc.split('/pass/')[1].split('?')[0];
    assert.equal((await fetch(a.base + '/join/luna-bear-gear/pass/' + serial + '?t=bad')).status, 404, 'token-scoped');
  } finally { await a.close(); }
});

test('embed script: same URL, valid JS, branded, dismissible pill, hidden on cart/checkout, CORS allowlist', async () => {
  const a = await boot({});
  try {
    const r = await fetch(a.base + '/embed/luna-bear-gear.js');
    assert.equal(r.status, 200); assert.match(r.headers.get('content-type'), /javascript/);
    const js = await r.text();
    assert.doesNotThrow(() => new vm.Script(js), 'embed must compile with zero syntax errors');
    assert.doesNotMatch(js, /\$10 Off/i);
    assert.match(js, /lp_dismissed_/); assert.match(js, /\^\/\(cart\|checkout\)/); assert.match(js, /'data-position', 'left'/);
    const pre = await fetch(a.base + '/api/public/luna-bear-gear/cart', { method: 'OPTIONS', headers: { Origin: 'https://www.lunabeargear.com' } });
    assert.equal(pre.status, 204); assert.equal(pre.headers.get('access-control-allow-origin'), 'https://www.lunabeargear.com');
    const pre2 = await fetch(a.base + '/api/public/luna-bear-gear/cart', { method: 'OPTIONS', headers: { Origin: 'https://lunabeargear.com' } });
    assert.equal(pre2.headers.get('access-control-allow-origin'), 'https://lunabeargear.com');
    const evil = await fetch(a.base + '/api/public/luna-bear-gear/join', json({ email: 'a@b.co', consent: true }, { Origin: 'https://evil.example' }));
    assert.equal(evil.status, 403);
  } finally { await a.close(); }
});

test('Cart Pusher: watcher event -> delay -> lock-screen push -> cooldown -> recovery; admin controls + simulate', async () => {
  const a = await boot({ ADMIN_API_KEY: 'k1' });
  const { scanAbandonedCarts } = require('../src/services/cartPusher');
  try {
    const store = (await a.db.listStores())[0];
    const O = { Origin: 'https://www.lunabeargear.com' };
    const j = await (await fetch(a.base + '/api/public/luna-bear-gear/join', json({ name: 'Maya', email: 'maya@example.com', consent: true }, O))).json();
    assert.ok(j.serial && j.token && j.wallet_url);
    const ev = (event, itemCount, token = j.token) => fetch(a.base + '/api/public/luna-bear-gear/cart', json({ serial: j.serial, token, event, itemCount, cartUrl: 'https://www.lunabeargear.com/cart' }, O));
    assert.equal((await ev('cart', 2, 'wrong')).status, 401);
    assert.equal((await (await ev('cart', 2)).json()).state, 'active');
    assert.deepEqual(await scanAbandonedCarts(a.db, { storeId: store.id }), { alerted: 0, suppressed: 0 }, 'too soon');
    const later = Date.now() + 31 * 60000;
    assert.deepEqual(await scanAbandonedCarts(a.db, { storeId: store.id, now: later }), { alerted: 1, suppressed: 0 });
    let pass = await a.db.getPassBySerial(j.serial);
    assert.match(pass.last_push_message, /You left items in your Luna Bear Gear cart/);
    const pushes = await a.db.listPushes(store.id);
    assert.equal(pushes[0].source, 'cart_pusher');
    assert.deepEqual(await scanAbandonedCarts(a.db, { storeId: store.id, now: later }), { alerted: 0, suppressed: 0 }, 'no repeat for same cart');
    assert.equal((await (await ev('order_complete', 0)).json()).state, 'recovered');
    // new cart inside 24h cooldown -> suppressed, never spammed
    await ev('cart', 1);
    assert.deepEqual(await scanAbandonedCarts(a.db, { storeId: store.id, now: Date.now() + 40 * 60000 }), { alerted: 0, suppressed: 1 });

    const H = { 'x-admin-key': 'k1' };
    const put = await fetch(a.base + '/api/v1/stores/' + store.id + '/cart-pusher', { method: 'PUT', headers: { 'Content-Type': 'application/json', ...H }, body: JSON.stringify({ enabled: true, delay_minutes: 45, cooldown_hours: 12, template: 'Still thinking about your {count} item(s)?', discount_code: 'vipgift' }) });
    const ps = await put.json();
    assert.equal(ps.settings.delay_minutes, 45); assert.equal(ps.settings.discount_code, 'VIPGIFT'); assert.equal(ps.stats.recovered, 1);
    const sim = await (await fetch(a.base + '/api/v1/stores/' + store.id + '/cart-pusher/simulate', json({}, H))).json();
    assert.equal(sim.result.alerted, 1); assert.match(sim.result.message, /Still thinking about your 2 item\(s\)\? Use code VIPGIFT/);
    assert.equal((await fetch(a.base + '/api/v1/stores/' + store.id + '/cart-pusher/simulate', json({}))).status, 401);

    // order webhook also marks a reminded cart recovered (Klaviyo/Squarespace path)
    await a.db.upsertCart({ ...(await a.db.getCart(pass.id)), state: 'alerted' });
    const store2 = await a.db.getStoreById(store.id);
    await fetch(a.base + '/api/v1/webhooks/orders', json({ order_id: 'T-1', customer_email: 'maya@example.com', subtotal: 40 }, { 'x-api-key': store2.api_key }));
    assert.equal((await a.db.getCart(pass.id)).state, 'recovered');
  } finally { await a.close(); }
});

test('Apple Wallet: single .p12 + password signs a real .pkpass', async () => {
  const dir = path.join(tmp, 'p12');
  fs.mkdirSync(dir);
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', path.join(dir, 'k.pem'), '-out', path.join(dir, 'c.pem'), '-days', '1', '-subj', '/CN=Pass Type ID Test'], { stdio: 'pipe' });
  execFileSync('openssl', ['pkcs12', '-export', '-inkey', path.join(dir, 'k.pem'), '-in', path.join(dir, 'c.pem'), '-out', path.join(dir, 'p.p12'), '-passout', 'pass:pw123'], { stdio: 'pipe' });
  const a = await boot({
    ADMIN_API_KEY: 'k1', APPLE_TEAM_ID: 'TEAM123456', APPLE_PASS_TYPE_ID: 'pass.com.lunabeargear.vip',
    APPLE_PASS_CERT_P12_BASE64: fs.readFileSync(path.join(dir, 'p.p12')).toString('base64'), APPLE_PASS_CERT_PASSWORD: 'pw123',
    APPLE_WWDR_PEM_B64: fs.readFileSync(path.join(dir, 'c.pem')).toString('base64')
  });
  try {
    const setup = await (await fetch(a.base + '/api/v1/setup', { headers: { 'x-admin-key': 'k1' } })).json();
    assert.equal(setup.items.find((i) => i.key === 'apple').ok, true);
    const j = await (await fetch(a.base + '/api/public/luna-bear-gear/join', json({ name: 'Owen', email: 'owen@example.com', consent: true }))).json();
    const pk = await fetch(a.base + '/join/luna-bear-gear/pass/' + j.serial + '/apple.pkpass?t=' + j.token);
    assert.equal(pk.status, 200); assert.equal(pk.headers.get('content-type'), 'application/vnd.apple.pkpass');
    const buf = Buffer.from(await pk.arrayBuffer());
    assert.equal(buf.slice(0, 2).toString(), 'PK');
    assert.ok(buf.includes(Buffer.from('signature')), 'zip contains signature');
  } finally { await a.close(); }
});
