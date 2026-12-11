'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { createApp } = require('../src/server');
const { generatePkpassBuffer } = require('../src/services/appleWallet');

async function runTests() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lockpass-test-'));
  process.env.LOCAL_DB_PATH = path.join(tmpDir, 'test-db.json');
  process.env.SEED_DEMO_DATA = '1';
  process.env.ADMIN_API_KEY = 'test_admin_key';
  // Admin calls now require the key; webhooks keep using the store x-api-key.
  const realFetch = global.fetch;
  global.fetch = (url, opts = {}) => {
    if (/\/api\/v1\//.test(String(url)) && !/\/webhooks\//.test(String(url))) {
      opts = { ...opts, headers: { ...(opts.headers || {}), 'x-admin-key': 'test_admin_key' } };
    }
    return realFetch(url, opts);
  };

  const { app, db } = await createApp();
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    console.log('1. Checking /health and /api/v1/status...');
    const health = await (await fetch(`${base}/health`)).json();
    assert.strictEqual(health.ok, true);

    const storesRes = await (await fetch(`${base}/api/v1/stores`)).json();
    assert.ok(storesRes.stores.length >= 1, 'Expected seeded default store');
    const store = storesRes.stores[0];

    console.log('2. Testing Pass Creation & 1-Tap Universal Install Page...');
    const passRes = await (await fetch(`${base}/api/v1/stores/${store.id}/passes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        customer_name: 'Sam Tester',
        customer_email: 'sam@test.io',
        wallet_os: 'ios',
        points: 200
      })
    })).json();
    assert.ok(passRes.pass.serial_number.startsWith('LP-'));
    assert.strictEqual(passRes.pass.auth_token, undefined, 'auth_token must not leak in admin API responses');
    passRes.pass = await db.getPassBySerial(passRes.pass.serial_number);

    const joinHtml = await (await fetch(passRes.install_url)).text();
    assert.ok(joinHtml.includes('Add to Apple Wallet'), 'Join page should render Apple Wallet button');

    console.log('3. Testing Real .pkpass ZIP + OpenSSL PKCS#7 DER Signing...');
    const certDir = path.join(tmpDir, 'certs');
    fs.mkdirSync(certDir);
    execFileSync('openssl', [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
      '-keyout', path.join(certDir, 'key.pem'),
      '-out', path.join(certDir, 'cert.pem'),
      '-days', '1', '-subj', '/CN=LockPass Test Cert'
    ], { stdio: 'pipe' });
    const testCert = fs.readFileSync(path.join(certDir, 'cert.pem'));
    const testKey = fs.readFileSync(path.join(certDir, 'key.pem'));

    const pk = await generatePkpassBuffer(store, passRes.pass, base, {
      certPem: testCert,
      keyPem: testKey,
      wwdrPem: testCert,
      passphrase: ''
    });
    assert.strictEqual(pk.signed, true, 'Pass should be PKCS#7 signed');
    assert.strictEqual(pk.buffer.slice(0, 2).toString('utf8'), 'PK', 'Output must be a valid ZIP archive');
    assert.strictEqual(
      pk.passJson.storeCard.backFields.filter((f) => f.changeMessage).length,
      1,
      'Apple Wallet pass must have exactly 1 changeMessage field so iOS renders custom text'
    );

    console.log('4. Testing All 5 Official Apple PassKit Web Service Endpoints...');
    const passTypeId = 'pass.com.lockpass.demo';
    const serial = passRes.pass.serial_number;
    const authHeader = { Authorization: `ApplePass ${passRes.pass.auth_token}` };

    // (a) Register device
    const regRes = await fetch(`${base}/apple/v1/devices/dev123/registrations/${passTypeId}/${serial}`, {
      method: 'POST',
      headers: { ...authHeader, 'Content-Type': 'application/json' },
      body: JSON.stringify({ pushToken: 'apns_device_token_abc123' })
    });
    assert.strictEqual(regRes.status, 201, 'Device registration must return 201');

    // (b) List updated serials
    const listRes = await fetch(`${base}/apple/v1/devices/dev123/registrations/${passTypeId}`);
    assert.strictEqual(listRes.status, 200);
    const listJson = await listRes.json();
    assert.ok(listJson.serialNumbers.includes(serial));

    // (c) Download latest pass & verify Last-Modified / 304 Not Modified
    const dlRes = await fetch(`${base}/apple/v1/passes/${passTypeId}/${serial}`, { headers: authHeader });
    assert.strictEqual(dlRes.status, 200);
    assert.strictEqual(dlRes.headers.get('content-type'), 'application/vnd.apple.pkpass');
    const lastMod = dlRes.headers.get('last-modified');
    const notModRes = await fetch(`${base}/apple/v1/passes/${passTypeId}/${serial}`, {
      headers: { ...authHeader, 'If-Modified-Since': lastMod }
    });
    assert.strictEqual(notModRes.status, 304, 'Should return 304 when unmodified');

    // (d) Log endpoint
    const logRes = await fetch(`${base}/apple/v1/log`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ logs: ['Test PassKit log'] })
    });
    assert.strictEqual(logRes.status, 200);

    // (e) Unregister device
    const unregRes = await fetch(`${base}/apple/v1/devices/dev123/registrations/${passTypeId}/${serial}`, {
      method: 'DELETE',
      headers: authHeader
    });
    assert.strictEqual(unregRes.status, 200);

    console.log('5. Testing Klaviyo Flow Webhook + Tracked Click Redirect (/go/:token)...');
    const klavRes = await (await fetch(`${base}/api/v1/webhooks/klaviyo/push`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': store.api_key },
      body: JSON.stringify({
        email: 'sam@test.io',
        title: 'Cart Waiting!',
        message: 'Complete checkout for 15% off automatically.',
        discount_code: 'CART15',
        campaign_name: 'Klaviyo Abandoned Cart'
      })
    })).json();
    assert.strictEqual(klavRes.delivered, true);

    const clickRes = await fetch(`${base}/go/${klavRes.push.click_token}`, { redirect: 'manual' });
    assert.strictEqual(clickRes.status, 302);
    assert.ok(clickRes.headers.get('location').includes('/discount/CART15'));

    console.log('6. Testing 2x Points Boost + Order Webhook + Tier Upgrade + Referral + Click Attribution...');
    await fetch(`${base}/api/v1/stores/${store.id}/boosts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ multiplier: 2, label: '2x WEEKEND', hours: 24, broadcast: false })
    });

    const passesBefore = await db.listPasses(store.id);
    const referrer = passesBefore.find((p) => p.customer_email === 'alex@example.com');

    const orderRes = await (await fetch(`${base}/api/v1/webhooks/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': store.api_key },
      body: JSON.stringify({
        order_id: 'ORD-9001',
        customer_email: 'sam@test.io',
        customer_name: 'Sam Tester',
        subtotal: 80.00,
        referral_code: referrer.referral_code
      })
    })).json();

    // $80 * 10 pts/$ * 2x boost = 1600 pts -> 200 + 1600 = 1800 pts -> Gold tier!
    assert.strictEqual(orderRes.order.points_awarded, 1600);
    assert.strictEqual(orderRes.order.attribution_type, 'click_through');
    assert.strictEqual(orderRes.pass.tier, 'Gold');
    assert.strictEqual(orderRes.referral_credited.referrer_email, 'alex@example.com');

    console.log('7. Testing Google Wallet 3-Pushes-Per-24h Safety Cap...');
    const androidPass = passesBefore.find((p) => p.wallet_os === 'android');
    const statuses = [];
    for (let i = 1; i <= 4; i++) {
      const r = await (await fetch(`${base}/api/v1/stores/${store.id}/campaigns/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          segment: 'single',
          pass_id: androidPass.id,
          campaign_name: `Cap Test #${i}`,
          message: `Android test push #${i}`
        })
      })).json();
      statuses.push(r.pushes[0].status);
    }
    assert.deepStrictEqual(statuses, ['simulated', 'simulated', 'simulated', 'rate_limited']);


    console.log('8. Testing Gemini AI Campaign Copywriter & 1-to-1 Personalized Push Engine...');
    const draftRes = await (await fetch(`${base}/api/v1/stores/${store.id}/ai/draft-campaign`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ goal: 'Weekend Garment-Dyed Drop', segment: 'Gold', discount_code: 'GOLD20' })
    })).json();
    assert.strictEqual(draftRes.variants.length, 3, 'Gemini draft should return 3 lockscreen variants');

    const persRes = await (await fetch(`${base}/api/v1/stores/${store.id}/ai/personalized-send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ segment: 'single', pass_id: passRes.pass.id })
    })).json();
    assert.strictEqual(persRes.sent, 1, 'Gemini 1-to-1 push should send to targeted pass');
    assert.ok(persRes.pushes[0].ai_reasoning, 'Should include AI personalization reasoning');

    console.log('\nALL 8 END-TO-END INTEGRATION TESTS PASSED!');
  } finally {
    server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

runTests().then(() => process.exit(0)).catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
