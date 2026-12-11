'use strict';

const crypto = require('crypto');

// Local-only fallback (NODE_ENV !== 'production' and ADMIN_API_KEY unset). Documented in README.
const DEV_ADMIN_KEY = 'lp_dev_secret_change_me';

function timingSafeEqualStr(a, b) {
  const x = Buffer.from(String(a || ''), 'utf8');
  const y = Buffer.from(String(b || ''), 'utf8');
  if (x.length !== y.length) return false;
  return crypto.timingSafeEqual(x, y);
}

/** Effective admin key: env value, or the local-dev fallback outside production. null = locked. */
function getAdminKey() {
  if (process.env.ADMIN_API_KEY) return process.env.ADMIN_API_KEY;
  if (process.env.NODE_ENV === 'production') return null;
  return DEV_ADMIN_KEY;
}

function extractAdminKey(req) {
  const header = req.headers['x-admin-key'];
  if (header) return String(header);
  const auth = String(req.headers.authorization || '');
  const bearer = /^Bearer\s+(.+)$/i.exec(auth);
  if (bearer) return bearer[1].trim();
  return '';
}

/**
 * Strict admin gate: rejects a missing OR wrong key with 401.
 * Production with ADMIN_API_KEY unset => everything locked (401 + setup_required).
 */
function requireAdmin(req, res, next) {
  res.setHeader('Cache-Control', 'no-store');
  const expected = getAdminKey();
  if (expected === null) {
    return res.status(401).json({
      error: 'Admin is locked: set ADMIN_API_KEY in Render > Environment, redeploy, then sign in with that key.',
      setup_required: true
    });
  }
  const provided = extractAdminKey(req);
  if (!provided || !timingSafeEqualStr(provided, expected)) {
    return res.status(401).json({ error: 'Admin login required.' });
  }
  return next();
}

const MASK = '••••••••';

/** Strip/mask secrets from a store before it leaves the server. */
function safeStore(store, { includeWebhookKey = false } = {}) {
  if (!store) return null;
  const out = { ...store };
  for (const k of ['klaviyo_api_key', 'squarespace_api_key', 'gemini_api_key', 'shopify_webhook_secret']) {
    out[k] = store[k] ? MASK : '';
  }
  if (!includeWebhookKey) delete out.api_key;
  return out;
}

/** Ignore masked placeholder values when the dashboard saves settings. */
function stripMasked(patch) {
  const out = { ...(patch || {}) };
  for (const [k, v] of Object.entries(out)) {
    if (typeof v === 'string' && v.includes('••')) delete out[k];
  }
  return out;
}

function safePass(pass) {
  if (!pass) return null;
  const out = { ...pass };
  delete out.auth_token;
  return out;
}

module.exports = {
  DEV_ADMIN_KEY,
  MASK,
  getAdminKey,
  extractAdminKey,
  requireAdmin,
  safeStore,
  safePass,
  stripMasked,
  timingSafeEqualStr
};
