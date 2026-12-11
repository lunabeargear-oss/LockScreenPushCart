'use strict';

const express = require('express');
const QRCode = require('qrcode');
const { generateBrandPng } = require('../utils/assets');
const { generatePkpassBuffer, isAppleSigningConfigured, getTierColor } = require('../services/appleWallet');
const { isApnsConfigured } = require('../services/apns');
const { isGoogleWalletConfigured } = require('../services/googleWallet');
const { dispatchPushToPass, processOrderEvent } = require('../services/loyalty');
const { syncPassToKlaviyo } = require('../services/klaviyo');
const { syncSquarespaceOrders } = require('../services/squarespace');
const { isGeminiConfigured, generateCampaignCopy, pickPersonalizedPush } = require('../services/gemini');
const { appleSigningError } = require('../services/appleWallet');
const { requireAdmin, safeStore, safePass, stripMasked } = require('../auth');
const { getCartSettings, saveCartSettings, simulateAbandonedCart, scanAbandonedCarts } = require('../services/cartPusher');

// Public (no admin key): non-sensitive status booleans and brand images used by Wallet passes / <img> tags.
const PUBLIC_PATHS = [/^\/status$/, /^\/stores\/[^/]+\/icon\.png$/, /^\/stores\/[^/]+\/qr\.svg$/];

function createApiRouter(db) {
  const router = express.Router();

  // STRICT admin gate: every route except PUBLIC_PATHS needs ADMIN_API_KEY (missing or wrong => 401).
  router.use((req, res, next) => {
    if (req.method === 'GET' && PUBLIC_PATHS.some((re) => re.test(req.path))) return next();
    return requireAdmin(req, res, next);
  });

  router.get('/status', (req, res) => {
    res.json({
      service: 'LockScreenPushCart AI (Gemini Edition)',
      db_mode: db.mode,
      apple_signing_live: isAppleSigningConfigured(),
      apple_apns_live: isApnsConfigured(),
      google_wallet_live: isGoogleWalletConfigured(),
      gemini_ai_live: isGeminiConfigured()
    });
  });

  router.get('/auth/check', (req, res) => res.json({ ok: true }));

  /** Setup checklist for the dashboard (booleans only, never secret values). */
  router.get('/setup', async (req, res) => {
    const base = (process.env.PUBLIC_BASE_URL || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');
    const stores = await db.listStores();
    const store = stores.find((s) => s.slug === 'luna-bear-gear') || stores[0];
    const appleErr = appleSigningError();
    res.json({
      items: [
        { key: 'admin', label: 'Admin key (ADMIN_API_KEY)', ok: Boolean(process.env.ADMIN_API_KEY), hint: process.env.ADMIN_API_KEY ? 'Set' : 'Using the local dev key — set ADMIN_API_KEY before going live' },
        { key: 'database', label: 'Database (Postgres)', ok: db.mode === 'postgres', hint: db.mode === 'postgres' ? 'Postgres connected' : 'Local JSON file — data is wiped on every Render deploy. Set DATABASE_URL.' },
        { key: 'base_url', label: 'Public URL (PUBLIC_BASE_URL)', ok: Boolean(process.env.PUBLIC_BASE_URL), hint: process.env.PUBLIC_BASE_URL || 'Not set — using ' + base },
        { key: 'gemini', label: 'Gemini API key', ok: isGeminiConfigured() || Boolean(store && store.gemini_api_key), hint: isGeminiConfigured() ? 'GEMINI_API_KEY set' : 'Smart fallback copy until GEMINI_API_KEY is set' },
        { key: 'apple', label: 'Apple Wallet certificate', ok: isAppleSigningConfigured() && !appleErr, hint: appleErr || (isAppleSigningConfigured() ? 'Signing ready' : 'Add APPLE_PASS_CERT_P12_BASE64 + APPLE_PASS_CERT_PASSWORD + APPLE_WWDR_PEM_B64 + team/pass IDs') },
        { key: 'apns', label: 'Apple push (APNs)', ok: isApnsConfigured(), hint: isApnsConfigured() ? 'Ready' : 'Uses the same .p12 (or an APNs .p8 key)' },
        { key: 'google', label: 'Google Wallet key', ok: isGoogleWalletConfigured(), hint: isGoogleWalletConfigured() ? 'Issuer + service account ready' : 'Add GOOGLE_WALLET_ISSUER_ID + GOOGLE_SERVICE_ACCOUNT_JSON_B64' }
      ],
      snippet: store ? `<script src="${base}/embed/${store.slug}.js" defer></script>` : '',
      join_url: store ? `${base}/join/${store.slug}` : ''
    });
  });

  // ---------------- STORES ----------------
  router.get('/stores', async (req, res) => {
    const stores = await db.listStores();
    res.json({ stores: stores.map((s) => safeStore(s, { includeWebhookKey: true })) });
  });

  router.post('/stores', async (req, res) => {
    try {
      const store = await db.createStore(req.body || {});
      res.status(201).json({ store: safeStore(store, { includeWebhookKey: true }) });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.patch('/stores/:storeId', async (req, res) => {
    try {
      const store = await db.updateStore(req.params.storeId, stripMasked(req.body));
      if (!store) return res.status(404).json({ error: 'Store not found' });
      res.json({ store: safeStore(store, { includeWebhookKey: true }) });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  /** Rotate the store's webhook key (Klaviyo / Zapier / order webhooks). The old key stops working immediately. */
  router.post('/stores/:storeId/rotate-api-key', async (req, res) => {
    const store = await db.rotateStoreApiKey(req.params.storeId);
    if (!store) return res.status(404).json({ error: 'Store not found' });
    res.json({ ok: true, store: safeStore(store, { includeWebhookKey: true }) });
  });

  // ---------------- CART PUSHER ----------------
  router.get('/stores/:storeId/cart-pusher', async (req, res) => {
    const store = await db.getStoreById(req.params.storeId);
    if (!store) return res.status(404).json({ error: 'Store not found' });
    res.json({ settings: await getCartSettings(db, store.id), stats: await db.cartStats(store.id) });
  });

  router.put('/stores/:storeId/cart-pusher', async (req, res) => {
    try {
      const store = await db.getStoreById(req.params.storeId);
      if (!store) return res.status(404).json({ error: 'Store not found' });
      res.json({ settings: await saveCartSettings(db, store.id, req.body || {}), stats: await db.cartStats(store.id) });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.post('/stores/:storeId/cart-pusher/simulate', async (req, res) => {
    try {
      const publicBaseUrl = process.env.PUBLIC_BASE_URL || `${req.protocol}://${req.get('host')}`;
      const result = await simulateAbandonedCart(db, { storeId: req.params.storeId, passId: (req.body || {}).pass_id, publicBaseUrl });
      res.json({ ok: true, result, stats: await db.cartStats(req.params.storeId) });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.post('/stores/:storeId/cart-pusher/scan', async (req, res) => {
    const publicBaseUrl = process.env.PUBLIC_BASE_URL || `${req.protocol}://${req.get('host')}`;
    res.json(await scanAbandonedCarts(db, { storeId: req.params.storeId, publicBaseUrl }));
  });

  router.get('/stores/:storeId/icon.png', async (req, res) => {
    const store = await db.getStoreById(req.params.storeId);
    if (!store) return res.status(404).end();
    const png = generateBrandPng(120, 120, store.color_bronze, store.accent_color);
    res.setHeader('Content-Type', 'image/png');
    res.send(png);
  });

  router.get('/stores/:storeId/qr.svg', async (req, res) => {
    const store = await db.getStoreById(req.params.storeId);
    if (!store) return res.status(404).end();
    const baseUrl = (process.env.PUBLIC_BASE_URL || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');
    const joinUrl = `${baseUrl}/join/${store.slug}`;
    const svg = await QRCode.toString(joinUrl, { type: 'svg', margin: 1 });
    res.setHeader('Content-Type', 'image/svg+xml');
    res.send(svg);
  });

  // ---------------- PASSES ----------------
  router.get('/stores/:storeId/passes', async (req, res) => {
    const passes = await db.listPasses(req.params.storeId);
    res.json({ passes: passes.map(safePass) });
  });

  router.post('/stores/:storeId/passes', async (req, res) => {
    try {
      const store = await db.getStoreById(req.params.storeId);
      if (!store) return res.status(404).json({ error: 'Store not found' });
      const { customer_email, customer_name, wallet_os, points } = req.body || {};
      if (!customer_email) return res.status(400).json({ error: 'customer_email is required' });

      const pass = await db.upsertPass(store.id, {
        customer_email,
        customer_name,
        wallet_os: wallet_os || 'ios',
        points: Number(points || 0),
        lifetime_points: Number(points || 0),
        installed_at: new Date().toISOString()
      });

      const baseUrl = (process.env.PUBLIC_BASE_URL || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');
      syncPassToKlaviyo(store, pass, baseUrl).catch(() => {});
      res.status(201).json({
        pass: safePass(pass),
        install_url: `${baseUrl}/join/${store.slug}/pass/${encodeURIComponent(pass.serial_number)}?t=${encodeURIComponent(pass.auth_token)}`
      });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.get('/stores/:storeId/passes/:passId/pkpass', async (req, res) => {
    try {
      const store = await db.getStoreById(req.params.storeId);
      const pass = await db.getPassById(req.params.passId);
      if (!store || !pass || pass.store_id !== store.id) {
        return res.status(404).json({ error: 'Pass not found' });
      }
      const baseUrl = process.env.PUBLIC_BASE_URL || `${req.protocol}://${req.get('host')}`;
      const { buffer, signed } = await generatePkpassBuffer(store, pass, baseUrl);
      res.setHeader('Content-Type', 'application/vnd.apple.pkpass');
      res.setHeader('X-LockPass-Signed', String(signed));
      res.setHeader('Content-Disposition', `attachment; filename="${store.slug}-${pass.serial_number}.pkpass"`);
      res.send(buffer);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.get('/stores/:storeId/passes/:passId/simulate-install', async (req, res) => {
    const pass = await db.getPassById(req.params.passId);
    if (!pass) return res.status(404).send('Pass not found');
    const os = req.query.os === 'android' ? 'android' : 'ios';
    await db.updatePass(pass.id, { wallet_os: os, installed_at: new Date().toISOString() });
    res.redirect(302, '/');
  });

  // ---------------- CAMPAIGNS & BOOSTS ----------------
  router.post('/stores/:storeId/campaigns/send', async (req, res) => {
    try {
      const store = await db.getStoreById(req.params.storeId);
      if (!store) return res.status(404).json({ error: 'Store not found' });

      const {
        segment = 'all', // all | Bronze | Silver | Gold | ios | android | single
        pass_id,
        campaign_name = 'Flash Campaign',
        title,
        message,
        discount_code,
        cta_url
      } = req.body || {};

      if (!message) return res.status(400).json({ error: 'message is required' });

      let targets = await db.listPasses(store.id);
      if (segment === 'single' && pass_id) {
        targets = targets.filter((p) => p.id === pass_id);
      } else if (['Bronze', 'Silver', 'Gold'].includes(segment)) {
        targets = targets.filter((p) => p.tier === segment);
      } else if (['ios', 'android'].includes(segment)) {
        targets = targets.filter((p) => p.wallet_os === segment);
      }

      const publicBaseUrl = process.env.PUBLIC_BASE_URL || `${req.protocol}://${req.get('host')}`;
      const results = [];
      for (const pass of targets) {
        const push = await dispatchPushToPass({
          db,
          store,
          pass,
          title: title || store.name,
          message,
          discountCode: discount_code,
          ctaUrl: cta_url,
          campaignName: campaign_name,
          source: 'dashboard',
          publicBaseUrl
        });
        results.push(push);
      }

      res.json({
        targeted: targets.length,
        sent: results.filter((r) => r.status === 'sent' || r.status === 'simulated').length,
        rate_limited: results.filter((r) => r.status === 'rate_limited').length,
        pushes: results
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // ---------------- GEMINI AI COPYWRITER & 1-TO-1 PERSONALIZATION ----------------
  router.post('/stores/:storeId/ai/draft-campaign', async (req, res) => {
    try {
      const store = await db.getStoreById(req.params.storeId);
      if (!store) return res.status(404).json({ error: 'Store not found' });
      const { goal = 'VIP Flash Sale', segment = 'all', discount_code = '', extra_context = '' } = req.body || {};
      const result = await generateCampaignCopy({
        store,
        goal,
        segment,
        discountCode: discount_code,
        extraContext: extra_context
      });
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.post('/stores/:storeId/ai/personalized-send', async (req, res) => {
    try {
      const store = await db.getStoreById(req.params.storeId);
      if (!store) return res.status(404).json({ error: 'Store not found' });

      const { segment = 'all', pass_id, campaign_name = 'Gemini 1-to-1 Smart Push' } = req.body || {};
      let targets = await db.listPasses(store.id);
      if (segment === 'single' && pass_id) {
        targets = targets.filter((p) => p.id === pass_id);
      } else if (['Bronze', 'Silver', 'Gold'].includes(segment)) {
        targets = targets.filter((p) => p.tier === segment);
      } else if (['ios', 'android'].includes(segment)) {
        targets = targets.filter((p) => p.wallet_os === segment);
      }

      const [allOrders, allPushes] = await Promise.all([
        db.listOrders(store.id, 500),
        db.listPushes(store.id, 500)
      ]);
      const publicBaseUrl = process.env.PUBLIC_BASE_URL || `${req.protocol}://${req.get('host')}`;
      const results = [];

      for (const pass of targets) {
        const memberOrders = allOrders.filter((o) => o.pass_id === pass.id);
        const memberPushes = allPushes.filter((p) => p.pass_id === pass.id);
        const picked = await pickPersonalizedPush({
          store,
          pass,
          recentOrders: memberOrders,
          recentPushes: memberPushes
        });
        const push = await dispatchPushToPass({
          db,
          store,
          pass,
          title: picked.title,
          message: picked.message,
          discountCode: picked.discount_code,
          campaignName: campaign_name,
          source: 'gemini_ai',
          publicBaseUrl
        });
        results.push({ ...push, ai_engine: picked.engine, ai_reasoning: picked.reasoning });
      }

      res.json({
        targeted: targets.length,
        sent: results.filter((r) => r.status === 'sent' || r.status === 'simulated').length,
        rate_limited: results.filter((r) => r.status === 'rate_limited').length,
        pushes: results
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.post('/stores/:storeId/boosts', async (req, res) => {
    try {
      const store = await db.getStoreById(req.params.storeId);
      if (!store) return res.status(404).json({ error: 'Store not found' });

      const { multiplier = 2, label = '2x POINTS · WEEKEND', hours = 48, broadcast = true } = req.body || {};
      const endsAt = Number(multiplier) > 1
        ? new Date(Date.now() + Number(hours) * 3600 * 1000).toISOString()
        : null;

      const updatedStore = await db.updateStore(store.id, {
        active_boost_multiplier: Number(multiplier),
        active_boost_label: Number(multiplier) > 1 ? label : '',
        active_boost_ends_at: endsAt
      });

      let pushed = 0;
      if (broadcast && Number(multiplier) > 1) {
        const passes = await db.listPasses(store.id);
        const publicBaseUrl = process.env.PUBLIC_BASE_URL || `${req.protocol}://${req.get('host')}`;
        for (const pass of passes) {
          await dispatchPushToPass({
            db,
            store: updatedStore,
            pass,
            title: `${updatedStore.name} — ${label}`,
            message: `${label} is live now! Earn ${updatedStore.points_per_dollar * Number(multiplier)} pts per $1 for the next ${hours}h.`,
            campaignName: `Points Boost (${label})`,
            source: 'loyalty',
            publicBaseUrl
          });
          pushed += 1;
        }
      }

      res.json({ store: updatedStore, passes_notified: pushed });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.post('/stores/:storeId/simulate-order', async (req, res) => {
    try {
      const store = await db.getStoreById(req.params.storeId);
      if (!store) return res.status(404).json({ error: 'Store not found' });

      const { customer_email, customer_name, subtotal_dollars, referral_code } = req.body || {};
      const publicBaseUrl = process.env.PUBLIC_BASE_URL || `${req.protocol}://${req.get('host')}`;
      const outcome = await processOrderEvent({
        db,
        store,
        externalOrderId: `SIM-${Math.floor(1000 + Math.random() * 9000)}`,
        customerEmail: customer_email,
        customerName: customer_name,
        subtotalDollars: Number(subtotal_dollars || 75),
        referralCodeUsed: referral_code || '',
        publicBaseUrl
      });

      res.json(outcome && outcome.pass ? { ...outcome, pass: safePass(outcome.pass) } : outcome);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.get('/stores/:storeId/pushes', async (req, res) => {
    const pushes = await db.listPushes(req.params.storeId, 50);
    res.json({ pushes });
  });

  router.get('/stores/:storeId/orders', async (req, res) => {
    const orders = await db.listOrders(req.params.storeId, 50);
    res.json({ orders });
  });

  router.post('/stores/:storeId/sync-squarespace', async (req, res) => {
    try {
      const store = await db.getStoreById(req.params.storeId);
      if (!store) return res.status(404).json({ error: 'Store not found' });
      const baseUrl = process.env.PUBLIC_BASE_URL || `${req.protocol}://${req.get('host')}`;
      const result = await syncSquarespaceOrders(db, store, baseUrl);
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.get('/stores/:storeId/analytics', async (req, res) => {
    const store = await db.getStoreById(req.params.storeId);
    if (!store) return res.status(404).json({ error: 'Store not found' });
    const analytics = await db.getAnalytics(store.id);
    res.json({ analytics, tier_colors: { Bronze: getTierColor(store, 'Bronze'), Silver: getTierColor(store, 'Silver'), Gold: getTierColor(store, 'Gold') } });
  });

  return router;
}

module.exports = { createApiRouter };
