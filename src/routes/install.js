'use strict';

const express = require('express');
const QRCode = require('qrcode');
const { generatePkpassBuffer, isAppleSigningConfigured, getTierColor } = require('../services/appleWallet');
const { buildGoogleWalletSaveLink, isGoogleWalletConfigured } = require('../services/googleWallet');
const { syncPassToKlaviyo, trackKlaviyoEvent } = require('../services/klaviyo');

function detectOs(req) {
  const forced = String(req.query.os || '').toLowerCase();
  if (forced === 'ios' || forced === 'android') return forced;
  const ua = String(req.headers['user-agent'] || '').toLowerCase();
  if (/iphone|ipad|ipod/.test(ua)) return 'ios';
  if (/android/.test(ua)) return 'android';
  return 'desktop';
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function createInstallRouter(db) {
  const router = express.Router();

  /**
   * 1-Tap Universal Pass Install Link:
   *   GET /join/:storeSlug?email=jane@example.com&name=Jane&ref=VIP123
   * - iOS + Apple certs configured -> serves signed `.pkpass` immediately (opens native Apple Wallet sheet)
   * - Android + Google Wallet configured -> redirects straight to Google Wallet Save URL
   * - Desktop or Demo Mode -> renders a branded 1-tap install page with QR code + email claim form
   */
  router.get('/join/:storeSlug', async (req, res) => {
    try {
      const store = await db.getStoreBySlug(req.params.storeSlug);
      if (!store) return res.status(404).send('Store not found.');

      const publicBaseUrl = (process.env.PUBLIC_BASE_URL || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');
      const email = String(req.query.email || '').trim().toLowerCase();
      const name = String(req.query.name || '').trim();
      const refCode = String(req.query.ref || '').trim();
      const os = detectOs(req);

      let pass = null;
      if (email) {
        let referredBy = '';
        if (refCode) {
          const refPass = await db.getPassByReferralCode(refCode);
          if (refPass && refPass.store_id === store.id) referredBy = refPass.id;
        }
        pass = await db.upsertPass(store.id, {
          customer_email: email,
          customer_name: name || email.split('@')[0],
          referred_by_pass_id: referredBy,
          wallet_os: os === 'desktop' ? 'pending' : os
        });

        // Direct native handoff when live OS credentials are configured
        if (os === 'ios' && (isAppleSigningConfigured() || req.query.download === '1')) {
          const { buffer } = await generatePkpassBuffer(store, pass, publicBaseUrl);
          res.setHeader('Content-Type', 'application/vnd.apple.pkpass');
          res.setHeader('Content-Disposition', `attachment; filename="${store.slug}-${pass.serial_number}.pkpass"`);
          return res.status(200).send(buffer);
        }

        if (os === 'android' && isGoogleWalletConfigured()) {
          const gw = buildGoogleWalletSaveLink(store, pass, publicBaseUrl);
          await db.updatePass(pass.id, {
            wallet_os: 'android',
            google_object_id: gw.objectId,
            installed_at: pass.installed_at || new Date().toISOString()
          });
          syncPassToKlaviyo(store, pass, publicBaseUrl).catch(() => {});
          return res.redirect(302, gw.saveUrl);
        }
      }

      const fullJoinUrl = `${publicBaseUrl}${req.originalUrl}`;
      const qrDataUrl = await QRCode.toDataURL(fullJoinUrl, { width: 220, margin: 1 });
      const bg = getTierColor(store, pass ? pass.tier : 'Bronze');
      const gwPreview = pass ? buildGoogleWalletSaveLink(store, pass, publicBaseUrl) : null;

      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      return res.status(200).send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>${escapeHtml(store.name)} — VIP Wallet Pass</title>
  <style>
    * { box-sizing: border-box; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px; background: #0B1120; color: #F8FAFC; }
    .shell { width: 100%; max-width: 420px; background: #111827; border: 1px solid #1F2937; border-radius: 24px; padding: 24px; box-shadow: 0 24px 60px rgba(0,0,0,0.45); }
    .card { border-radius: 18px; padding: 20px; background: ${escapeHtml(bg)}; border: 1px solid rgba(255,255,255,0.14); margin-bottom: 20px; }
    .row { display: flex; justify-content: space-between; align-items: center; }
    .brand { font-size: 13px; letter-spacing: 0.08em; font-weight: 700; opacity: 0.9; }
    .tier { font-size: 11px; font-weight: 700; padding: 4px 10px; border-radius: 999px; background: rgba(255,255,255,0.16); }
    .pts { font-size: 36px; font-weight: 800; margin: 14px 0 4px; }
    .sub { font-size: 13px; opacity: 0.85; }
    .btn { display: block; width: 100%; text-align: center; padding: 13px 16px; border-radius: 12px; font-weight: 700; text-decoration: none; border: none; cursor: pointer; font-size: 15px; margin-top: 10px; }
    .btn-apple { background: #FFFFFF; color: #0F172A; }
    .btn-google { background: #1E293B; color: #F8FAFC; border: 1px solid #334155; }
    input { width: 100%; padding: 12px 14px; border-radius: 10px; border: 1px solid #334155; background: #0F172A; color: #F8FAFC; font-size: 14px; margin-bottom: 10px; }
    .qr { display: grid; place-items: center; background: #FFF; padding: 14px; border-radius: 14px; margin: 16px auto; width: fit-content; }
    .meta { font-size: 12px; color: #94A3B8; text-align: center; margin-top: 14px; line-height: 1.5; }
  </style>
</head>
<body>
  <div class="shell">
    <div class="card">
      <div class="row">
        <span class="brand">${escapeHtml(store.logo_text)}</span>
        <span class="tier">${escapeHtml(pass ? pass.tier.toUpperCase() : 'VIP PASS')}</span>
      </div>
      <div class="pts">${pass ? pass.points.toLocaleString() : '0'} pts</div>
      <div class="sub">${escapeHtml(pass ? pass.customer_name : `Earn ${store.points_per_dollar} pts per $1 · ${store.reward_label}`)}</div>
    </div>
    ${!pass ? `
      <form method="GET" action="/join/${escapeHtml(store.slug)}">
        ${refCode ? `<input type="hidden" name="ref" value="${escapeHtml(refCode)}" />` : ''}
        <input type="text" name="name" placeholder="Your first name" required />
        <input type="email" name="email" placeholder="Your email address" required />
        <button class="btn btn-apple" type="submit">Claim Your Free VIP Wallet Pass</button>
      </form>
    ` : `
      <a class="btn btn-apple" href="/join/${escapeHtml(store.slug)}?email=${encodeURIComponent(pass.customer_email)}&os=ios&download=1">
        Add to Apple Wallet (.pkpass)
      </a>
      ${gwPreview && gwPreview.saveUrl ? `
        <a class="btn btn-google" href="${escapeHtml(gwPreview.saveUrl)}">Add to Google Wallet</a>
      ` : `
        <a class="btn btn-google" href="/api/v1/stores/${escapeHtml(store.id)}/passes/${escapeHtml(pass.id)}/simulate-install?os=android">
          Simulate Android Google Wallet Install
        </a>
      `}
      <div class="qr"><img src="${qrDataUrl}" alt="Scan on phone" width="180" height="180" /></div>
      <div class="meta">
        Scan on your phone or tap above to add your pass.<br />
        ${isAppleSigningConfigured() ? 'Apple PassKit Signing: LIVE' : 'Demo Mode: Add Apple/Google certs in .env to enable native OS install sheets.'}
      </div>
    `}
  </div>
</body>
</html>`);
    } catch (err) {
      return res.status(500).send(`Error: ${err.message}`);
    }
  });

  /**
   * QR Referral Redirect:
   *   GET /r/:referralCode -> redirects friend to store with auto-applied referral discount + ref param
   */
  router.get('/r/:referralCode', async (req, res) => {
    try {
      const pass = await db.getPassByReferralCode(req.params.referralCode);
      if (!pass) return res.status(404).send('Referral link not found.');
      const store = await db.getStoreById(pass.store_id);
      if (!store) return res.status(404).send('Store not found.');

      const target = `${store.domain}/discount/${encodeURIComponent(store.referral_friend_discount_code)}?redirect=/&ref=${encodeURIComponent(pass.referral_code)}&utm_source=lockpass_referral`;
      return res.redirect(302, target);
    } catch (err) {
      return res.status(500).send(err.message);
    }
  });

  /**
   * Tracked Push Click Redirect:
   *   GET /go/:clickToken -> records click for CTR & click-through revenue attribution, then redirects to auto-discount CTA
   */
  router.get('/go/:clickToken', async (req, res) => {
    try {
      const push = await db.getPushByClickToken(req.params.clickToken);
      if (!push) return res.status(404).send('Link expired or not found.');

      await db.recordPushClick(push.id);
      const store = await db.getStoreById(push.store_id);
      const pass = await db.getPassById(push.pass_id);

      if (store && pass) {
        trackKlaviyoEvent(store, pass.customer_email, 'Wallet Push Clicked', {
          campaign_name: push.campaign_name,
          push_id: push.id
        }).catch(() => {});
      }

      return res.redirect(302, push.cta_url || (store ? store.domain : '/'));
    } catch (err) {
      return res.status(500).send(err.message);
    }
  });


  /**
   * 1-Line Storefront Embed Script (Squarespace Code Injection -> Footer):
   *   <script src="https://YOUR-LOCKPASS-URL/embed/luna-bear-gear.js" defer></script>
   * Renders a subtle floating VIP Wallet Pass button + 1-tap modal and auto-prompts on order confirmation pages.
   */
  router.get('/embed/:storeSlug.js', async (req, res) => {
    try {
      const store = await db.getStoreBySlug(req.params.storeSlug);
      if (!store) return res.status(404).type('application/javascript').send('// Store not found');
      const baseUrl = (process.env.PUBLIC_BASE_URL || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');
      res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
      res.setHeader('Cache-Control', 'public, max-age=300');
      res.send(`(function(){
  if (window.__lockpassLoaded) return;
  window.__lockpassLoaded = true;
  var BASE = ${JSON.stringify(baseUrl)};
  var SLUG = ${JSON.stringify(store.slug)};
  var NAME = ${JSON.stringify(store.name)};
  var BG = ${JSON.stringify(store.color_bronze || '#1F3528')};
  var ACCENT = ${JSON.stringify(store.color_gold || '#C88332')};
  var REWARD = ${JSON.stringify(store.reward_label || '$10 Off Next Order')};

  var btn = document.createElement('button');
  btn.id = 'lp-vip-pill';
  btn.innerHTML = '★ ' + NAME + ' VIP Pass';
  btn.setAttribute('style', 'position:fixed;bottom:18px;left:18px;z-index:99990;background:' + BG + ';color:#FAF6F0;border:2px solid ' + ACCENT + ';border-radius:999px;padding:10px 16px;font:700 13px/1 -apple-system,BlinkMacSystemFont,Segoe UI,sans-serif;cursor:pointer;box-shadow:0 8px 24px rgba(0,0,0,0.3);');

  var modal = document.createElement('div');
  modal.id = 'lp-vip-modal';
  modal.setAttribute('style', 'display:none;position:fixed;inset:0;z-index:99999;background:rgba(0,0,0,0.65);place-items:center;padding:16px;font-family:-apple-system,BlinkMacSystemFont,Segoe UI,sans-serif;');
  modal.innerHTML = '<div style="width:100%;max-width:380px;background:#111827;color:#FAF6F0;border:1px solid ' + ACCENT + ';border-radius:20px;padding:22px;box-shadow:0 20px 50px rgba(0,0,0,0.5);">'
    + '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;"><strong style="font-size:16px;">' + NAME + ' VIP Wallet Pass</strong><button id="lp-close" style="background:none;border:none;color:#94A3B8;font-size:20px;cursor:pointer;">&times;</button></div>'
    + '<p style="margin:0 0 14px;font-size:13px;color:#CBD5E1;line-height:1.45;">Add our free VIP card to Apple or Google Wallet in 1 tap. Earn points on every order (' + REWARD + ') and get VIP early-access drops right on your lockscreen.</p>'
    + '<form id="lp-form"><input id="lp-name" type="text" placeholder="First name" required style="width:100%;padding:10px 12px;border-radius:10px;border:1px solid #334155;background:#0F172A;color:#FFF;margin-bottom:8px;font-size:14px;"/>'
    + '<input id="lp-email" type="email" placeholder="Email address" required style="width:100%;padding:10px 12px;border-radius:10px;border:1px solid #334155;background:#0F172A;color:#FFF;margin-bottom:12px;font-size:14px;"/>'
    + '<button type="submit" style="width:100%;padding:12px;border-radius:10px;border:none;background:' + ACCENT + ';color:#FFF;font-weight:700;font-size:14px;cursor:pointer;">Add to Apple / Google Wallet</button></form></div>';

  document.body.appendChild(btn);
  document.body.appendChild(modal);

  btn.addEventListener('click', function(){ modal.style.display = 'grid'; });
  modal.querySelector('#lp-close').addEventListener('click', function(){ modal.style.display = 'none'; });
  modal.addEventListener('click', function(e){ if (e.target === modal) modal.style.display = 'none'; });
  modal.querySelector('#lp-form').addEventListener('submit', function(e){
    e.preventDefault();
    var n = encodeURIComponent(modal.querySelector('#lp-name').value.trim());
    var em = encodeURIComponent(modal.querySelector('#lp-email').value.trim());
    window.open(BASE + '/join/' + SLUG + '?email=' + em + '&name=' + n, '_blank');
    modal.style.display = 'none';
  });

  // Auto-open on Squarespace post-purchase Order Confirmed page
  if (/order-confirmed|checkout\/order-confirmed/i.test(window.location.pathname)) {
    setTimeout(function(){ modal.style.display = 'grid'; }, 1200);
  }
})();`);
    } catch (err) {
      res.status(500).type('application/javascript').send('// Error');
    }
  });

  return router;
}

module.exports = { createInstallRouter };
