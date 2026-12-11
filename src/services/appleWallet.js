'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const archiver = require('archiver');
const { generateBrandPng, hexToRgb } = require('../utils/assets');

function rgbString(hex) {
  const [r, g, b] = hexToRgb(hex);
  return `rgb(${r}, ${g}, ${b})`;
}

function getTierColor(store, tier) {
  if (tier === 'Gold') return store.color_gold || '#92400E';
  if (tier === 'Silver') return store.color_silver || '#334155';
  return store.color_bronze || '#1E293B';
}

function wwdrB64() {
  return process.env.APPLE_WWDR_PEM_B64 || process.env.APPLE_WWDR_CERT_PEM_BASE64 || '';
}

function hasPemPair() {
  return Boolean(process.env.APPLE_PASS_CERT_PEM_B64 && process.env.APPLE_PASS_KEY_PEM_B64);
}

function hasP12() {
  return Boolean(process.env.APPLE_PASS_CERT_P12_BASE64);
}

function isAppleSigningConfigured() {
  return Boolean(
    process.env.APPLE_TEAM_ID &&
    process.env.APPLE_PASS_TYPE_ID &&
    wwdrB64() &&
    (hasPemPair() || hasP12())
  );
}

let p12Cache = { key: '', value: null };

/** Convert a base64 .p12 (+ password) into PEM cert + unencrypted PEM key via the openssl CLI. */
function pemFromP12(p12B64, password) {
  const cacheKey = crypto.createHash('sha256').update(p12B64 + '|' + password).digest('hex');
  if (p12Cache.key === cacheKey) return p12Cache.value;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p12-'));
  try {
    const p12Path = path.join(tmpDir, 'pass.p12');
    fs.writeFileSync(p12Path, Buffer.from(p12B64, 'base64'));
    const env = { ...process.env, LP_P12_PASS: password || '' };
    const run = (extra) => {
      const attempt = (legacy) => execFileSync('openssl', [
        'pkcs12', '-in', p12Path, '-passin', 'env:LP_P12_PASS', '-nodes', ...extra, ...(legacy ? ['-legacy'] : [])
      ], { env, stdio: ['ignore', 'pipe', 'pipe'] });
      try { return attempt(false); } catch { return attempt(true); } // older Keychain exports need -legacy
    };
    const certPem = run(['-clcerts', '-nokeys']);
    const keyPem = run(['-nocerts']);
    if (!/BEGIN CERTIFICATE/.test(certPem.toString()) || !/PRIVATE KEY/.test(keyPem.toString())) {
      throw new Error('The .p12 must contain the Pass Type ID certificate AND its private key.');
    }
    const value = { certPem, keyPem };
    p12Cache = { key: cacheKey, value };
    return value;
  } catch (err) {
    throw new Error('Could not open APPLE_PASS_CERT_P12_BASE64 (check APPLE_PASS_CERT_PASSWORD): ' + String(err.message).split('\n')[0]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

/** Signing material from env: PEM pair (legacy vars) or single .p12 + password. */
function getAppleCertConfig() {
  const wwdrPem = Buffer.from(wwdrB64(), 'base64');
  if (hasPemPair()) {
    return {
      certPem: Buffer.from(process.env.APPLE_PASS_CERT_PEM_B64, 'base64'),
      keyPem: Buffer.from(process.env.APPLE_PASS_KEY_PEM_B64, 'base64'),
      wwdrPem,
      passphrase: process.env.APPLE_PASS_KEY_PASSPHRASE || ''
    };
  }
  const { certPem, keyPem } = pemFromP12(process.env.APPLE_PASS_CERT_P12_BASE64, process.env.APPLE_PASS_CERT_PASSWORD || '');
  return { certPem, keyPem, wwdrPem, passphrase: '' };
}

/** Readable error for the setup checklist, or null when Apple signing material opens fine. */
function appleSigningError() {
  if (!isAppleSigningConfigured()) return null;
  try { getAppleCertConfig(); return null; } catch (err) { return err.message; }
}

/**
 * Builds Apple Wallet `pass.json` following PassKit best practices:
 * - Only ONE field (`latest_alert` in backFields) carries `changeMessage: "%@"`.
 * - Updating points, tier, or boost updates silently unless we specifically mutate `latest_alert`,
 *   preventing iOS from collapsing multiple field diffs into a generic "Pass changed" banner.
 */
function buildApplePassJson(store, pass, publicBaseUrl) {
  const baseUrl = (publicBaseUrl || process.env.PUBLIC_BASE_URL || 'http://localhost:3000').replace(/\/$/, '');
  const tierBg = getTierColor(store, pass.tier);
  const nextTier = pass.tier === 'Bronze'
    ? { name: 'Silver', target: store.tier_silver_points }
    : pass.tier === 'Silver'
      ? { name: 'Gold', target: store.tier_gold_points }
      : null;

  const progressText = nextTier
    ? `${Math.max(0, nextTier.target - pass.lifetime_points)} pts to ${nextTier.name}`
    : 'Top VIP Tier Unlocked';

  const hasActiveBoost = store.active_boost_multiplier > 1 &&
    (!store.active_boost_ends_at || new Date(store.active_boost_ends_at).getTime() > Date.now());

  const referralUrl = `${baseUrl}/r/${pass.referral_code}`;
  const redeemUrl = `${store.domain}/discount/${encodeURIComponent(store.reward_discount_code)}?redirect=/&utm_source=lockpass&utm_medium=wallet_pass`;
  const activeCta = pass.last_cta_url || redeemUrl;

  const auxiliaryFields = [
    {
      key: 'member',
      label: 'MEMBER',
      value: pass.customer_name || 'VIP Member'
    },
    {
      key: 'progress',
      label: 'NEXT TIER',
      value: progressText
    }
  ];

  if (hasActiveBoost) {
    auxiliaryFields.push({
      key: 'boost',
      label: 'ACTIVE BOOST',
      value: store.active_boost_label || `${store.active_boost_multiplier}x POINTS`
    });
  }

  return {
    formatVersion: 1,
    passTypeIdentifier: process.env.APPLE_PASS_TYPE_ID || 'pass.com.lockpass.demo',
    serialNumber: pass.serial_number,
    teamIdentifier: process.env.APPLE_TEAM_ID || 'DEMO000000',
    organizationName: store.name,
    description: `${store.name} VIP Pass`,
    logoText: store.logo_text || store.name,
    webServiceURL: `${baseUrl}/apple`,
    authenticationToken: pass.auth_token,
    foregroundColor: 'rgb(255, 255, 255)',
    labelColor: rgbString(store.accent_color || '#38BDF8'),
    backgroundColor: rgbString(tierBg),
    barcodes: [
      {
        message: referralUrl,
        format: 'PKBarcodeFormatQR',
        messageEncoding: 'iso-8859-1',
        altText: `Refer a friend: ${pass.referral_code}`
      }
    ],
    storeCard: {
      headerFields: [
        {
          key: 'tier',
          label: 'TIER',
          value: pass.tier.toUpperCase()
        }
      ],
      primaryFields: [
        {
          key: 'points',
          label: 'POINTS BALANCE',
          value: pass.points
        }
      ],
      secondaryFields: [
        {
          key: 'reward',
          label: 'REWARD READY',
          value: pass.points >= store.reward_threshold_points
            ? `${store.reward_label} (${store.reward_discount_code})`
            : `${store.reward_threshold_points - pass.points} pts to ${store.reward_label}`
        }
      ],
      auxiliaryFields,
      backFields: [
        {
          key: 'latest_alert',
          label: 'LATEST VIP MESSAGE',
          value: pass.last_push_message || `Welcome to ${store.name} VIP! Show or scan your pass anytime.`,
          changeMessage: '%@'
        },
        {
          key: 'quick_shop',
          label: 'REDEEM & SHOP NOW (AUTO-APPLIED)',
          value: activeCta,
          attributedValue: `<a href="${activeCta}">Tap to shop with VIP reward applied</a>`
        },
        {
          key: 'referral_link',
          label: `REFER A FRIEND (+${store.referral_bonus_points} PTS)`,
          value: referralUrl,
          attributedValue: `<a href="${referralUrl}">Share your referral link (${store.referral_friend_discount_code})</a>`
        },
        {
          key: 'member_email',
          label: 'ACCOUNT',
          value: pass.customer_email
        }
      ]
    }
  };
}

function signManifestWithOpenSSL(manifestBuffer, certConfig = null) {
  const cfg = certConfig || getAppleCertConfig();

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkpass-sign-'));
  try {
    const manifestPath = path.join(tmpDir, 'manifest.json');
    const certPath = path.join(tmpDir, 'pass_cert.pem');
    const keyPath = path.join(tmpDir, 'pass_key.pem');
    const wwdrPath = path.join(tmpDir, 'wwdr.pem');
    const sigPath = path.join(tmpDir, 'signature');

    fs.writeFileSync(manifestPath, manifestBuffer);
    fs.writeFileSync(certPath, cfg.certPem);
    fs.writeFileSync(keyPath, cfg.keyPem);
    fs.writeFileSync(wwdrPath, cfg.wwdrPem);

    const args = [
      'smime', '-binary', '-sign',
      '-certfile', wwdrPath,
      '-signer', certPath,
      '-inkey', keyPath,
      '-in', manifestPath,
      '-out', sigPath,
      '-outform', 'DER'
    ];
    if (cfg.passphrase) {
      args.push('-passin', 'env:LP_KEY_PASS'); // keep the passphrase out of the process list
    }

    execFileSync('openssl', args, { stdio: 'pipe', env: { ...process.env, LP_KEY_PASS: cfg.passphrase || '' } });
    return fs.readFileSync(sigPath);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

/**
 * Generates a `.pkpass` ZIP buffer.
 * When Apple certs are configured (or passed in certConfig), includes a real PKCS#7 DER `signature`.
 */
async function generatePkpassBuffer(store, pass, publicBaseUrl, certConfig = null) {
  const passJson = buildApplePassJson(store, pass, publicBaseUrl);
  const tierBg = getTierColor(store, pass.tier);
  const accent = store.accent_color || '#38BDF8';

  const files = {
    'pass.json': Buffer.from(JSON.stringify(passJson, null, 2), 'utf8'),
    'icon.png': generateBrandPng(29, 29, tierBg, accent),
    'icon@2x.png': generateBrandPng(58, 58, tierBg, accent),
    'logo.png': generateBrandPng(50, 50, tierBg, accent),
    'logo@2x.png': generateBrandPng(100, 100, tierBg, accent)
  };

  const manifestObj = {};
  for (const [name, buf] of Object.entries(files)) {
    manifestObj[name] = crypto.createHash('sha1').update(buf).digest('hex');
  }
  const manifestBuf = Buffer.from(JSON.stringify(manifestObj, null, 2), 'utf8');
  files['manifest.json'] = manifestBuf;

  let signed = false;
  if (certConfig || isAppleSigningConfigured()) {
    files['signature'] = signManifestWithOpenSSL(manifestBuf, certConfig);
    signed = true;
  }

  const zipBuffer = await new Promise((resolve, reject) => {
    const chunks = [];
    const archive = archiver('zip', { zlib: { level: 9 } });
    archive.on('data', (chunk) => chunks.push(chunk));
    archive.on('end', () => resolve(Buffer.concat(chunks)));
    archive.on('error', reject);

    for (const [name, buf] of Object.entries(files)) {
      archive.append(buf, { name });
    }
    archive.finalize();
  });

  return { buffer: zipBuffer, signed, passJson };
}

module.exports = {
  getAppleCertConfig,
  appleSigningError,
  isAppleSigningConfigured,
  buildApplePassJson,
  signManifestWithOpenSSL,
  generatePkpassBuffer,
  getTierColor
};
