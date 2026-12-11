'use strict';

const http2 = require('http2');
const crypto = require('crypto');

let cachedJwt = { token: null, issuedAt: 0 };

function base64Url(input) {
  return Buffer.from(input)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

function hasP8() {
  return Boolean(process.env.APPLE_APNS_KEY_ID && process.env.APPLE_APNS_P8_B64);
}

/** APNs works with either a .p8 auth key (token auth) or the Pass Type ID certificate (.p12 / PEM pair). */
function isApnsConfigured() {
  if (!process.env.APPLE_TEAM_ID || !process.env.APPLE_PASS_TYPE_ID) return false;
  if (hasP8()) return true;
  return Boolean(
    process.env.APPLE_PASS_CERT_P12_BASE64 ||
    (process.env.APPLE_PASS_CERT_PEM_B64 && process.env.APPLE_PASS_KEY_PEM_B64)
  );
}

/**
 * Generates an ES256 JWT for APNs token-based authentication.
 * Apple caches/allows reusing the token for up to 50 minutes (we refresh at 45 min).
 */
function getApnsJwt() {
  const nowSec = Math.floor(Date.now() / 1000);
  if (cachedJwt.token && (nowSec - cachedJwt.issuedAt) < 2700) {
    return cachedJwt.token;
  }

  const header = base64Url(JSON.stringify({
    alg: 'ES256',
    kid: process.env.APPLE_APNS_KEY_ID
  }));
  const payload = base64Url(JSON.stringify({
    iss: process.env.APPLE_TEAM_ID,
    iat: nowSec
  }));

  const privateKey = Buffer.from(process.env.APPLE_APNS_P8_B64, 'base64').toString('utf8');
  const signingInput = `${header}.${payload}`;
  const sig = crypto.sign('sha256', Buffer.from(signingInput), {
    key: privateKey,
    dsaEncoding: 'ieee-p1363'
  });

  const token = `${signingInput}.${base64Url(sig)}`;
  cachedJwt = { token, issuedAt: nowSec };
  return token;
}

/**
 * Sends an empty `{}` wake-up push over HTTP/2 to Apple's production APNs host.
 * iOS responds by calling your PassKit Web Service to download the updated `.pkpass`
 * and displays the changed `changeMessage` field as a branded lockscreen banner.
 */
async function sendApnsWalletWakeup(pushToken, passTypeId = process.env.APPLE_PASS_TYPE_ID) {
  if (!isApnsConfigured()) {
    return {
      ok: true,
      mode: 'simulated',
      detail: 'APNs credentials not set; recorded simulated Apple lockscreen wake-up.'
    };
  }

  let connectOpts = {};
  const headers = {};
  try {
    if (hasP8()) {
      headers.authorization = `bearer ${getApnsJwt()}`;
    } else {
      // Certificate-based APNs auth with the same Pass Type ID cert used for signing.
      const { getAppleCertConfig } = require('./appleWallet');
      const cfg = getAppleCertConfig();
      connectOpts = { cert: cfg.certPem, key: cfg.keyPem, passphrase: cfg.passphrase || undefined };
    }
  } catch (err) {
    return { ok: false, mode: 'live', detail: err.message };
  }
  return new Promise((resolve) => {
    const client = http2.connect('https://api.push.apple.com:443', connectOpts);
    client.on('error', (err) => {
      resolve({ ok: false, mode: 'live', detail: err.message });
    });

    const req = client.request({
      ':method': 'POST',
      ':path': `/3/device/${pushToken}`,
      ...headers,
      'apns-topic': passTypeId,
      'apns-push-type': 'background',
      'content-type': 'application/json'
    });

    let status = 0;
    let body = '';
    req.on('response', (headers) => {
      status = Number(headers[':status'] || 0);
    });
    req.setEncoding('utf8');
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      client.close();
      resolve({
        ok: status >= 200 && status < 300,
        status,
        mode: 'live',
        detail: body || `HTTP ${status}`
      });
    });
    req.on('error', (err) => {
      client.close();
      resolve({ ok: false, mode: 'live', detail: err.message });
    });

    req.end('{}');
  });
}

module.exports = { isApnsConfigured, getApnsJwt, sendApnsWalletWakeup };
