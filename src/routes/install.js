'use strict';

const fs = require('fs');
const path = require('path');
const express = require('express');
const QRCode = require('qrcode');
const { generatePkpassBuffer, isAppleSigningConfigured } = require('../services/appleWallet');
const { buildGoogleWalletSaveLink, isGoogleWalletConfigured } = require('../services/googleWallet');
const { syncPassToKlaviyo, trackKlaviyoEvent } = require('../services/klaviyo');
const { recordCartEvent } = require('../services/cartPusher');
const { timingSafeEqualStr } = require('../auth');

const BRAND = {
  green: '#1A3A2A',
  gold: '#D4AF37',
  cream: '#FAF6EE',
  ink: '#14261C',
  muted: '#6B7A70',
  tagline: 'Home of the Garment Dyed Tee • Since 1976 • New Bedford, MA',
  address: '74 Kilburn St, New Bedford, MA 02740',
  email: 'lunabeargear@gmail.com',
  site: 'lunabeargear.com'
};
const EMBED_TEMPLATE = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'embed-template.js'), 'utf8');
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function detectOs(req) {
  const ua = String(req.headers['user-agent'] || '').toLowerCase();
  if (/iphone|ipad|ipod/.test(ua)) return 'ios';
  if (/android/.test(ua)) return 'android';
  return 'desktop';
}

function escapeHtml(str) {
  return String(str == null ? '' : str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function baseUrlOf(req) {
  return (process.env.PUBLIC_BASE_URL || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');
}

/** Store origins allowed to call the public JSON API (cart + join) from the browser. */
function allowedOrigins(store) {
  const out = new Set();
  const add = (u) => {
    try {
      const x = new URL(u);
      out.add(x.origin);
      const host = x.hostname.startsWith('www.') ? x.hostname.slice(4) : 'www.' + x.hostname;
      out.add(`${x.protocol}//${host}${x.port ? ':' + x.port : ''}`);
    } catch { /* ignore */ }
  };
  if (store && store.domain) add(store.domain);
  String(process.env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean).forEach(add);
  return out;
}

function rateLimiter(max, windowMs) {
  const hits = new Map();
  return (req, res, next) => {
    const now = Date.now();
    const key = req.ip + '|' + req.path;
    const list = (hits.get(key) || []).filter((t) => now - t < windowMs);
    if (list.length >= max) return res.status(429).json({ error: 'Too many requests — please try again in a minute.' });
    list.push(now);
    hits.set(key, list);
    if (hits.size > 5000) {
      for (const [k, v] of hits) if (!v.some((t) => now - t < windowMs)) hits.delete(k);
    }
    return next();
  };
}

function css() {
  return `
  :root{--green:${BRAND.green};--gold:${BRAND.gold};--cream:${BRAND.cream};--ink:${BRAND.ink};--muted:${BRAND.muted};--line:#E3DCCB}
  *{box-sizing:border-box}
  body{margin:0;background:var(--cream);color:var(--ink);font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;-webkit-text-size-adjust:100%}
  .wrap{max-width:440px;margin:0 auto;padding:22px 18px 40px}
  .hero{text-align:center;margin:4px 0 18px}.hero h1{margin:0;font-size:25px;line-height:1.2;color:var(--green)}.hero p{margin:8px 0 0;color:var(--muted);font-size:15px;line-height:1.4}
  .pass{background:linear-gradient(160deg,var(--green) 0%,#10261B 100%);color:var(--cream);border-radius:20px;padding:20px;border:1px solid rgba(212,175,55,.45);box-shadow:0 14px 34px rgba(26,58,42,.3)}
  .pass .top{display:flex;align-items:center;gap:10px;margin-bottom:14px}
  .moon{width:34px;height:34px;border-radius:50%;border:2px solid var(--gold);position:relative;flex:none;background:var(--green)}
  .moon:after{content:'';position:absolute;left:6px;top:6px;width:18px;height:18px;border-radius:50%;background:var(--cream);box-shadow:5px -2px 0 0 var(--green)}
  .ptitle{font-weight:800;letter-spacing:.06em;font-size:13px;color:var(--gold)}
  .tier{margin-left:auto;font-size:11px;letter-spacing:.12em;color:var(--gold);border:1px solid var(--gold);padding:3px 8px;border-radius:99px}
  .label{font-size:10px;letter-spacing:.12em;color:var(--gold);text-transform:uppercase;margin-bottom:3px}
  .name{font-size:24px;font-weight:800;margin-bottom:10px;word-break:break-word}
  .row{display:flex;gap:18px;margin-bottom:12px}.row b{display:block;font-size:18px}
  .tag{font-size:12px;opacity:.85;margin-bottom:12px}
  .alert{background:rgba(250,246,238,.08);border:1px solid rgba(212,175,55,.35);border-radius:12px;padding:12px;font-size:14px;line-height:1.4}
  .card{background:#fff;border:1px solid var(--line);border-radius:16px;padding:16px;margin-top:16px}
  .card h2{margin:0 0 6px;font-size:18px;color:var(--green)}
  label.f{display:block;font-size:13px;font-weight:600;margin:10px 0 4px}
  input[type=text],input[type=email]{width:100%;padding:13px;border:1px solid #CFC7B4;border-radius:10px;background:#fff;font-size:16px;color:var(--ink)}
  .consent{display:flex;gap:10px;align-items:flex-start;font-size:13px;line-height:1.45;margin:14px 0 4px;color:#3D4D43}
  .consent input{margin-top:2px;width:18px;height:18px;flex:none;accent-color:var(--green)}
  .btn{display:flex;align-items:center;justify-content:center;width:100%;padding:14px 16px;border:0;border-radius:12px;font-weight:700;font-size:16px;cursor:pointer;text-decoration:none;margin-top:10px}
  .gold{background:var(--gold);color:var(--green)}.dark{background:#000;color:#fff}.white{background:#fff;color:#1F1F1F;border:1px solid #CFCFCF}.ghost{background:transparent;color:var(--green);border:2px solid var(--green)}
  .note{font-size:12px;color:var(--muted);margin-top:10px;line-height:1.45}
  .preview{border:1px dashed var(--gold);background:#FFFAF0;border-radius:12px;padding:12px;font-size:13px;margin-top:12px;line-height:1.45}
  .qr{display:grid;place-items:center;margin-top:14px}.qr img{background:#fff;padding:10px;border-radius:12px;border:1px solid var(--line)}
  .perks{margin:8px 0 0;padding-left:18px;font-size:14px;line-height:1.6;color:#3D4D43}
  .err{color:#9B1C1C;font-size:14px;margin-top:8px}
  .foot{text-align:center;font-size:12px;color:var(--muted);margin-top:24px;line-height:1.6}.foot a{color:var(--green)}
  `;
}

function page(title, body) {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="theme-color" content="${BRAND.green}"><meta name="robots" content="noindex">
<meta name="referrer" content="no-referrer">
<title>${escapeHtml(title)}</title><style>${css()}</style></head><body><div class="wrap">${body}
<div class="foot">Luna Bear Gear • ${BRAND.address}<br><a href="https://lunabeargear.com">${BRAND.site}</a> • ${BRAND.email}</div>
</div></body></html>`;
}

function passCard(store, pass) {
  const nextLine = pass && pass.last_push_message
    ? pass.last_push_message
    : 'Welcome to the VIP list! Early drops, VIP perks and free-gift alerts will land right here.';
  return `<div class="pass">
  <div class="top"><div class="moon"></div><div class="ptitle">LUNA BEAR GEAR — VIP PASS</div><div class="tier">${escapeHtml(pass ? String(pass.tier).toUpperCase() : 'VIP')}</div></div>
  <div class="label">Member</div><div class="name">${escapeHtml(pass ? pass.customer_name : 'Your Name')}</div>
  <div class="row"><div><div class="label">Points</div><b>${pass ? Number(pass.points || 0).toLocaleString() : '0'}</b></div><div><div class="label">Perk</div><b style="font-size:14px">${escapeHtml(store.reward_label)}</b></div></div>
  <div class="tag">${escapeHtml(BRAND.tagline)}</div>
  <div class="alert"><div class="label">Latest alert</div>${escapeHtml(nextLine)}</div>
</div>`;
}

function joinForm(store, { refCode = '', redirect = '', error = '', name = '' } = {}) {
  return page(`${store.name} — VIP Wallet Pass`, `
  <div class="hero"><h1>Your ${escapeHtml(store.name)} VIP Pass</h1><p>VIP perks, early access to new drops and free gifts — right on your lock screen.</p></div>
  ${passCard(store, null)}
  <form class="card" method="POST" action="/join/${escapeHtml(store.slug)}">
    <h2>Claim your free pass</h2>
    <ul class="perks"><li>First look at new drops</li><li>Free gifts &amp; VIP-only perks</li><li>Earn ${escapeHtml(store.points_per_dollar)} pts per $1</li></ul>
    ${refCode ? `<input type="hidden" name="ref" value="${escapeHtml(refCode)}">` : ''}
    ${redirect ? `<input type="hidden" name="redirect" value="${escapeHtml(redirect)}">` : ''}
    <label class="f" for="name">First name</label><input id="name" type="text" name="name" maxlength="60" autocomplete="given-name" value="${escapeHtml(name)}" placeholder="Luna">
    <label class="f" for="email">Email</label><input id="email" type="email" name="email" maxlength="120" autocomplete="email" required placeholder="you@example.com">
    <label class="consent"><input type="checkbox" name="consent" value="yes" required><span>Yes, send me VIP perks, early-drop alerts and cart reminders on my Wallet pass. I can remove the pass any time to stop.</span></label>
    ${error ? `<div class="err">${escapeHtml(error)}</div>` : ''}
    <button class="btn gold" type="submit">Get my free VIP Pass</button>
    <div class="note">We never sell your info. Your email is only used for your pass and Luna Bear Gear updates.</div>
  </form>`);
}

function safeRedirect(store, raw) {
  try {
    const u = new URL(String(raw || ''));
    if (u.protocol !== 'https:') return '';
    const origins = allowedOrigins(store);
    return origins.has(u.origin) ? u.toString().split('#')[0] : '';
  } catch {
    return '';
  }
}

async function createMember(db, store, { name, email, ref }) {
  const cleanEmail = String(email || '').trim().toLowerCase().slice(0, 120);
  if (!EMAIL_RE.test(cleanEmail)) {
    const e = new Error('Please enter a valid email address.');
    e.status = 400;
    throw e;
  }
  const cleanName = String(name || '').trim().slice(0, 60) || cleanEmail.split('@')[0];
  let referredBy = '';
  if (ref) {
    const refPass = await db.getPassByReferralCode(String(ref).slice(0, 20));
    if (refPass && refPass.store_id === store.id) referredBy = refPass.id;
  }
  const existing = await db.getPassByEmail(store.id, cleanEmail);
  const pass = await db.upsertPass(store.id, {
    customer_email: cleanEmail,
    customer_name: cleanName,
    referred_by_pass_id: existing ? existing.referred_by_pass_id : referredBy
  });
  return pass;
}

function createInstallRouter(db) {
  const router = express.Router();
  const joinLimiter = rateLimiter(20, 60000);
  const cartLimiter = rateLimiter(120, 60000);

  async function loadOwnedPass(req, store) {
    const pass = await db.getPassBySerial(String(req.params.serial || ''));
    if (!pass || pass.store_id !== store.id) return null;
    if (!timingSafeEqualStr(String(req.query.t || ''), pass.auth_token)) return null;
    return pass;
  }

  /** Signup page. Legacy ?email=&name= links are ignored (no PII in URLs anymore). */
  router.get('/join/:storeSlug', async (req, res) => {
    try {
      const store = await db.getStoreBySlug(req.params.storeSlug);
      if (!store) return res.status(404).send('Store not found.');
      if (req.query.email || req.query.name) {
        const q = new URLSearchParams();
        if (req.query.ref) q.set('ref', String(req.query.ref));
        return res.redirect(302, `/join/${encodeURIComponent(store.slug)}${q.toString() ? '?' + q : ''}`);
      }
      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).type('html').send(joinForm(store, {
        refCode: String(req.query.ref || '').slice(0, 20),
        redirect: safeRedirect(store, req.query.redirect)
      }));
    } catch (err) {
      return res.status(500).send('Something went wrong.');
    }
  });

  /** Form POST signup: creates the pass, then sends the customer to their private wallet page. */
  router.post('/join/:storeSlug', joinLimiter, express.urlencoded({ extended: false, limit: '10kb' }), async (req, res) => {
    const store = await db.getStoreBySlug(req.params.storeSlug).catch(() => null);
    if (!store) return res.status(404).send('Store not found.');
    const body = req.body || {};
    if (!body.consent) {
      return res.status(400).type('html').send(joinForm(store, { refCode: body.ref, redirect: safeRedirect(store, body.redirect), name: body.name, error: 'Please tick the box to agree to Wallet pass alerts.' }));
    }
    try {
      const pass = await createMember(db, store, { name: body.name, email: body.email, ref: body.ref });
      syncPassToKlaviyo(store, pass, baseUrlOf(req)).catch(() => {});
      const back = safeRedirect(store, body.redirect);
      const qs = new URLSearchParams({ t: pass.auth_token });
      if (back) qs.set('redirect', back);
      return res.redirect(303, `/join/${encodeURIComponent(store.slug)}/pass/${encodeURIComponent(pass.serial_number)}?${qs}`);
    } catch (err) {
      return res.status(err.status || 500).type('html').send(joinForm(store, { refCode: body.ref, name: body.name, error: err.status ? err.message : 'Something went wrong. Please try again.' }));
    }
  });

  /** Private wallet page for one pass (token-scoped). */
  router.get('/join/:storeSlug/pass/:serial', async (req, res) => {
    try {
      const store = await db.getStoreBySlug(req.params.storeSlug);
      if (!store) return res.status(404).send('Store not found.');
      const pass = await loadOwnedPass(req, store);
      if (!pass) return res.status(404).send('Pass not found.');
      const base = baseUrlOf(req);
      const t = encodeURIComponent(pass.auth_token);
      const appleHref = `/join/${encodeURIComponent(store.slug)}/pass/${encodeURIComponent(pass.serial_number)}/apple.pkpass?t=${t}`;
      const googleHref = `/join/${encodeURIComponent(store.slug)}/pass/${encodeURIComponent(pass.serial_number)}/google?t=${t}`;
      const appleLive = isAppleSigningConfigured();
      const googleLive = isGoogleWalletConfigured();
      if (req.query.wallet === 'apple' && appleLive) return res.redirect(302, appleHref);
      if (req.query.wallet === 'google' && googleLive) return res.redirect(302, googleHref);

      const back = safeRedirect(store, req.query.redirect);
      const backHref = back ? back + '#lp=' + encodeURIComponent(pass.serial_number + '.' + pass.auth_token) : '';
      const selfUrl = `${base}/join/${encodeURIComponent(store.slug)}/pass/${encodeURIComponent(pass.serial_number)}?t=${t}`;
      const qr = detectOs(req) === 'desktop' ? await QRCode.toDataURL(selfUrl, { width: 180, margin: 1 }) : '';
      const previewNote = !appleLive || !googleLive
        ? `<div class="preview"><b>Live preview.</b> ${!appleLive ? 'Apple Wallet turns on once our Apple pass certificate is added. ' : ''}${!googleLive ? 'Google Wallet turns on once our Google issuer key is added. ' : ''}Your pass is saved and will be ready then.</div>`
        : '';
      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).type('html').send(page(`${store.name} — Your VIP Pass`, `
  <div class="hero"><h1>Your pass is ready</h1><p>Add it to your phone — perks and early-drop alerts show up on your lock screen.</p></div>
  ${passCard(store, pass)}
  <div class="card">
    <a class="btn dark" href="${appleLive ? appleHref : '#apple-preview'}">Add to Apple Wallet</a>
    <a class="btn white" href="${googleLive ? googleHref : '#google-preview'}">Add to Google Wallet</a>
    ${backHref ? `<a class="btn ghost" href="${escapeHtml(backHref)}">Back to lunabeargear.com</a>` : ''}
    ${previewNote}
    ${qr ? `<div class="qr"><img src="${qr}" width="160" height="160" alt="Scan to open on your phone"></div><div class="note" style="text-align:center">On a computer? Scan with your phone to add the pass.</div>` : ''}
  </div>`));
    } catch (err) {
      return res.status(500).send('Something went wrong.');
    }
  });

  router.get('/join/:storeSlug/pass/:serial/apple.pkpass', async (req, res) => {
    try {
      const store = await db.getStoreBySlug(req.params.storeSlug);
      if (!store) return res.status(404).send('Store not found.');
      const pass = await loadOwnedPass(req, store);
      if (!pass) return res.status(404).send('Pass not found.');
      if (!isAppleSigningConfigured()) {
        return res.status(200).json({ ok: false, mode: 'preview', message: 'Apple Wallet signing is not set up yet.' });
      }
      const { buffer } = await generatePkpassBuffer(store, pass, baseUrlOf(req));
      res.setHeader('Content-Type', 'application/vnd.apple.pkpass');
      res.setHeader('Content-Disposition', `attachment; filename="${store.slug}-vip.pkpass"`);
      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).send(buffer);
    } catch (err) {
      return res.status(500).json({ error: 'Could not build the Apple pass.' });
    }
  });

  router.get('/join/:storeSlug/pass/:serial/google', async (req, res) => {
    try {
      const store = await db.getStoreBySlug(req.params.storeSlug);
      if (!store) return res.status(404).send('Store not found.');
      const pass = await loadOwnedPass(req, store);
      if (!pass) return res.status(404).send('Pass not found.');
      if (!isGoogleWalletConfigured()) {
        return res.status(200).json({ ok: false, mode: 'preview', message: 'Google Wallet is not set up yet.' });
      }
      const gw = buildGoogleWalletSaveLink(store, pass, baseUrlOf(req));
      await db.updatePass(pass.id, { wallet_os: 'android', google_object_id: gw.objectId, installed_at: pass.installed_at || new Date().toISOString() });
      trackKlaviyoEvent(store, pass.customer_email, 'Wallet Pass Installed', { wallet_os: 'android' }).catch(() => {});
      return res.redirect(302, gw.saveUrl);
    } catch (err) {
      return res.status(500).json({ error: 'Could not build the Google pass.' });
    }
  });

  // ---------------- Public JSON API for the storefront embed (CORS: store origins only) ----------------
  async function publicCors(req, res, next) {
    const store = await db.getStoreBySlug(req.params.storeSlug).catch(() => null);
    if (!store) return res.status(404).json({ error: 'Store not found' });
    req.lpStore = store;
    const origin = req.get('origin');
    if (origin && allowedOrigins(store).has(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      res.setHeader('Access-Control-Max-Age', '600');
    } else if (origin) {
      // Browsers from other sites are refused; server-to-server calls (no Origin) still work for testing.
      return res.status(403).json({ error: 'Origin not allowed' });
    }
    if (req.method === 'OPTIONS') return res.status(204).end();
    return next();
  }
  const json = express.json({ limit: '10kb' });

  router.options('/api/public/:storeSlug/join', publicCors);
  router.post('/api/public/:storeSlug/join', publicCors, joinLimiter, json, async (req, res) => {
    try {
      const body = req.body || {};
      if (!body.consent) return res.status(400).json({ error: 'Please tick the box to agree to Wallet pass alerts.' });
      const store = req.lpStore;
      const pass = await createMember(db, store, { name: body.name, email: body.email, ref: body.ref });
      const base = baseUrlOf(req);
      syncPassToKlaviyo(store, pass, base).catch(() => {});
      return res.status(201).json({
        serial: pass.serial_number,
        token: pass.auth_token,
        wallet_url: `${base}/join/${encodeURIComponent(store.slug)}/pass/${encodeURIComponent(pass.serial_number)}?t=${encodeURIComponent(pass.auth_token)}`
      });
    } catch (err) {
      return res.status(err.status || 500).json({ error: err.status ? err.message : 'Something went wrong' });
    }
  });

  router.options('/api/public/:storeSlug/cart', publicCors);
  router.post('/api/public/:storeSlug/cart', publicCors, cartLimiter, json, async (req, res) => {
    try {
      const b = req.body || {};
      const cart = await recordCartEvent(db, {
        storeId: req.lpStore.id,
        serial: b.serial,
        token: b.token,
        event: b.event,
        itemCount: b.itemCount,
        cartUrl: b.cartUrl
      });
      if (!cart) return res.status(401).json({ error: 'Unknown pass' });
      return res.json({ ok: true, state: cart.state, item_count: cart.item_count });
    } catch (err) {
      return res.status(err.status || 500).json({ error: err.status ? err.message : 'Something went wrong' });
    }
  });

  /** QR referral redirect */
  router.get('/r/:referralCode', async (req, res) => {
    try {
      const pass = await db.getPassByReferralCode(req.params.referralCode);
      if (!pass) return res.status(404).send('Referral link not found.');
      const store = await db.getStoreById(pass.store_id);
      if (!store) return res.status(404).send('Store not found.');
      const target = `${store.domain}/discount/${encodeURIComponent(store.referral_friend_discount_code)}?redirect=/&ref=${encodeURIComponent(pass.referral_code)}&utm_source=lockpass_referral`;
      return res.redirect(302, target);
    } catch (err) {
      return res.status(500).send('Something went wrong.');
    }
  });

  /** Tracked push click redirect (CTR + click-through attribution) */
  router.get('/go/:clickToken', async (req, res) => {
    try {
      const push = await db.getPushByClickToken(req.params.clickToken);
      if (!push) return res.status(404).send('Link expired or not found.');
      await db.recordPushClick(push.id);
      const store = await db.getStoreById(push.store_id);
      const pass = await db.getPassById(push.pass_id);
      if (store && pass) {
        trackKlaviyoEvent(store, pass.customer_email, 'Wallet Push Clicked', { campaign_name: push.campaign_name, push_id: push.id }).catch(() => {});
      }
      return res.redirect(302, push.cta_url || (store ? store.domain : '/'));
    } catch (err) {
      return res.status(500).send('Something went wrong.');
    }
  });

  /**
   * Storefront embed (same URL as before, so the Squarespace Footer tag keeps working):
   *   <script src="https://lockscreenpushcart.onrender.com/embed/luna-bear-gear.js" defer><\/script>
   */
  router.get('/embed/:storeSlug.js', async (req, res) => {
    try {
      const store = await db.getStoreBySlug(req.params.storeSlug);
      res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
      if (!store) return res.status(404).send('// Store not found');
      const cfg = {
        base: baseUrlOf(req),
        slug: store.slug,
        name: store.name,
        perk: store.reward_label || 'Free gift + VIP early access'
      };
      const cfgJson = JSON.stringify(cfg).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
      res.setHeader('Cache-Control', 'public, max-age=300');
      res.setHeader('Access-Control-Allow-Origin', '*');
      return res.send(EMBED_TEMPLATE.replace('__LP_CONFIG__', cfgJson));
    } catch (err) {
      return res.status(500).send('// Error');
    }
  });

  return router;
}

module.exports = { createInstallRouter, allowedOrigins };
