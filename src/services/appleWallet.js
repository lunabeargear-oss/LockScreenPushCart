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

function isAppleSigningConfigured() {
  return Boolean(
    process.env.APPLE_TEAM_ID &&
    process.env.APPLE_PASS_TYPE_ID &&
    process.env.APPLE_PASS_CERT_PEM_B64 &&
    process.env.APPLE_PASS_KEY_PEM_B64 &&
    process.env.APPLE_WWDR_PEM_B64
  );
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
  const cfg = certConfig || {
    certPem: Buffer.from(process.env.APPLE_PASS_CERT_PEM_B64, 'base64'),
    keyPem: Buffer.from(process.env.APPLE_PASS_KEY_PEM_B64, 'base64'),
    wwdrPem: Buffer.from(process.env.APPLE_WWDR_PEM_B64, 'base64'),
    passphrase: process.env.APPLE_PASS_KEY_PASSPHRASE || ''
  };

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
      args.push('-passin', `pass:${cfg.passphrase}`);
    }

    execFileSync('openssl', args, { stdio: 'pipe' });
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
  isAppleSigningConfigured,
  buildApplePassJson,
  signManifestWithOpenSSL,
  generatePkpassBuffer,
  getTierColor
};
