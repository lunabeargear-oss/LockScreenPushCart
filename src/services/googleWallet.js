'use strict';

const crypto = require('crypto');

const GOOGLE_WALLET_SCOPE = 'https://www.googleapis.com/auth/wallet_object.issuer';
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const GOOGLE_API_BASE = 'https://walletobjects.googleapis.com/walletobjects/v1';

// Google Wallet limits issuers to ~20 req/sec; pace outbound calls cleanly at <= 18 req/sec.
let nextAllowedCallAt = 0;
let cachedOAuth = { token: null, expiresAt: 0 };

function base64Url(input) {
  return Buffer.from(input)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

function getServiceAccount() {
  if (!process.env.GOOGLE_SERVICE_ACCOUNT_JSON_B64 || !process.env.GOOGLE_WALLET_ISSUER_ID) {
    return null;
  }
  try {
    return JSON.parse(Buffer.from(process.env.GOOGLE_SERVICE_ACCOUNT_JSON_B64, 'base64').toString('utf8'));
  } catch {
    return null;
  }
}

function isGoogleWalletConfigured() {
  return Boolean(getServiceAccount());
}

function signRs256Jwt(payloadObj, privateKey) {
  const header = base64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = base64Url(JSON.stringify(payloadObj));
  const input = `${header}.${payload}`;
  const sig = crypto.createSign('RSA-SHA256').update(input).sign(privateKey);
  return `${input}.${base64Url(sig)}`;
}

async function paceGoogleRequest() {
  const now = Date.now();
  const waitMs = Math.max(0, nextAllowedCallAt - now);
  nextAllowedCallAt = Math.max(now, nextAllowedCallAt) + 56; // ~17.8 req/sec
  if (waitMs > 0) {
    await new Promise((r) => setTimeout(r, waitMs));
  }
}

async function getGoogleAccessToken() {
  const sa = getServiceAccount();
  if (!sa) return null;

  if (cachedOAuth.token && Date.now() < cachedOAuth.expiresAt - 60000) {
    return cachedOAuth.token;
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const assertion = signRs256Jwt({
    iss: sa.client_email,
    scope: GOOGLE_WALLET_SCOPE,
    aud: GOOGLE_TOKEN_URL,
    iat: nowSec,
    exp: nowSec + 3600
  }, sa.private_key);

  const res = await fetch(GOOGLE_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion
    })
  });

  if (!res.ok) {
    throw new Error(`Google OAuth failed (${res.status}): ${await res.text()}`);
  }
  const data = await res.json();
  cachedOAuth = {
    token: data.access_token,
    expiresAt: Date.now() + Number(data.expires_in || 3600) * 1000
  };
  return cachedOAuth.token;
}

function buildLoyaltyClassPayload(store, issuerId) {
  const classId = `${issuerId}.lockpass_${store.slug.replace(/[^a-z0-9_]/gi, '_')}`;
  return {
    id: classId,
    issuerName: store.name,
    programName: store.logo_text || `${store.name} VIP`,
    reviewStatus: 'UNDER_REVIEW',
    hexBackgroundColor: store.color_bronze || '#1E293B',
    programLogo: {
      sourceUri: {
        uri: `${(process.env.PUBLIC_BASE_URL || 'http://localhost:3000').replace(/\/$/, '')}/api/v1/stores/${store.id}/icon.png`
      },
      contentDescription: {
        defaultValue: { language: 'en-US', value: `${store.name} Logo` }
      }
    }
  };
}

function buildLoyaltyObjectPayload(store, pass, issuerId, publicBaseUrl) {
  const baseUrl = (publicBaseUrl || process.env.PUBLIC_BASE_URL || 'http://localhost:3000').replace(/\/$/, '');
  const classId = `${issuerId}.lockpass_${store.slug.replace(/[^a-z0-9_]/gi, '_')}`;
  const objectId = `${issuerId}.${pass.serial_number.replace(/[^a-z0-9_.-]/gi, '_')}`;
  const referralUrl = `${baseUrl}/r/${pass.referral_code}`;

  return {
    id: objectId,
    classId,
    state: 'ACTIVE',
    accountId: pass.customer_email,
    accountName: pass.customer_name || 'VIP Member',
    loyaltyPoints: {
      label: 'Points',
      balance: { int: pass.points }
    },
    barcode: {
      type: 'QR_CODE',
      value: referralUrl,
      alternateText: `Refer & Earn: ${pass.referral_code}`
    },
    textModulesData: [
      { id: 'tier', header: 'VIP TIER', body: pass.tier },
      { id: 'reward', header: 'REWARD', body: `${store.reward_label} (Code: ${store.reward_discount_code})` }
    ],
    linksModuleData: {
      uris: [
        {
          id: 'shop_cta',
          uri: pass.last_cta_url || `${store.domain}/discount/${encodeURIComponent(store.reward_discount_code)}`,
          description: `Redeem ${store.reward_label}`
        },
        {
          id: 'referral',
          uri: referralUrl,
          description: `Share referral link (+${store.referral_bonus_points} pts)`
        }
      ]
    }
  };
}

/**
 * Creates a signed "Add to Google Wallet" Save URL (`https://pay.google.com/gp/v/save/<JWT>`).
 * Returns a preview payload when Google Wallet credentials are not configured yet.
 */
function buildGoogleWalletSaveLink(store, pass, publicBaseUrl) {
  const sa = getServiceAccount();
  const issuerId = process.env.GOOGLE_WALLET_ISSUER_ID || 'DEMO_ISSUER';
  const loyaltyClass = buildLoyaltyClassPayload(store, issuerId);
  const loyaltyObject = buildLoyaltyObjectPayload(store, pass, issuerId, publicBaseUrl);

  if (!sa) {
    return {
      configured: false,
      objectId: loyaltyObject.id,
      saveUrl: null,
      loyaltyClass,
      loyaltyObject
    };
  }

  const baseUrl = (publicBaseUrl || process.env.PUBLIC_BASE_URL || 'http://localhost:3000').replace(/\/$/, '');
  const jwt = signRs256Jwt({
    iss: sa.client_email,
    aud: 'google',
    origins: [baseUrl],
    typ: 'savetowallet',
    payload: {
      loyaltyClasses: [loyaltyClass],
      loyaltyObjects: [loyaltyObject]
    }
  }, sa.private_key);

  return {
    configured: true,
    objectId: loyaltyObject.id,
    saveUrl: `https://pay.google.com/gp/v/save/${jwt}`,
    loyaltyClass,
    loyaltyObject
  };
}

/**
 * Pushes a lockscreen notification to an Android Google Wallet pass via `addMessage`.
 * Enforces Google's 3-messages-per-24h-per-object limit before making any network call.
 */
async function sendGoogleWalletPush({ db, store, pass, title, message, messageId }) {
  const sentLast24h = await db.countGooglePushesLast24h(pass.id);
  if (sentLast24h >= 3) {
    return {
      ok: false,
      rateLimited: true,
      mode: isGoogleWalletConfigured() ? 'live' : 'simulated',
      detail: 'Google Wallet daily cap reached (max 3 push notifications per pass per 24h).'
    };
  }

  if (!isGoogleWalletConfigured()) {
    return {
      ok: true,
      mode: 'simulated',
      detail: `Google Wallet credentials not set; simulated TEXT_AND_NOTIFY push (${sentLast24h + 1}/3 in 24h).`
    };
  }

  await paceGoogleRequest();
  const token = await getGoogleAccessToken();
  const issuerId = process.env.GOOGLE_WALLET_ISSUER_ID;
  const objectId = pass.google_object_id || `${issuerId}.${pass.serial_number.replace(/[^a-z0-9_.-]/gi, '_')}`;

  const res = await fetch(`${GOOGLE_API_BASE}/loyaltyObject/${encodeURIComponent(objectId)}/addMessage`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      message: {
        id: messageId || `msg_${Date.now()}`,
        header: title || store.name,
        body: message,
        messageType: 'TEXT_AND_NOTIFY'
      }
    })
  });

  if (!res.ok) {
    return {
      ok: false,
      mode: 'live',
      detail: `Google Wallet API error (${res.status}): ${await res.text()}`
    };
  }

  return { ok: true, mode: 'live', detail: 'Delivered via Google Wallet addMessage (TEXT_AND_NOTIFY).' };
}

module.exports = {
  isGoogleWalletConfigured,
  buildGoogleWalletSaveLink,
  sendGoogleWalletPush
};
