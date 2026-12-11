'use strict';

const express = require('express');
const { dispatchPushToPass, processOrderEvent } = require('../services/loyalty');
const { safePass } = require('../auth');

function createWebhooksRouter(db) {
  const router = express.Router();

  async function resolveStoreFromKey(req, res) {
    const apiKey = req.headers['x-api-key'] || req.query.api_key; // query kept for Zapier/Klaviyo backwards compat
    const store = await db.getStoreByApiKey(apiKey);
    if (!store) {
      res.status(401).json({ error: 'Invalid or missing x-api-key header.' });
      return null;
    }
    return store;
  }

  /**
   * Inbound Klaviyo Flow Webhook (or Zapier Webhook):
   *   POST /api/v1/webhooks/klaviyo/push
   *   Headers: x-api-key: <store.api_key>
   *   Body: { email, title, message, cta_url?, discount_code?, campaign_name? }
   */
  async function handlePushWebhook(req, res, sourceName) {
    try {
      const store = await resolveStoreFromKey(req, res);
      if (!store) return;

      const { email, title, message, cta_url, discount_code, campaign_name } = req.body || {};
      if (!email || !message) {
        return res.status(400).json({ error: 'Both `email` and `message` are required.' });
      }

      const pass = await db.getPassByEmail(store.id, email);
      if (!pass) {
        return res.status(200).json({
          delivered: false,
          reason: 'no_wallet_pass_for_email',
          email
        });
      }

      const publicBaseUrl = process.env.PUBLIC_BASE_URL || `${req.protocol}://${req.get('host')}`;
      const result = await dispatchPushToPass({
        db,
        store,
        pass,
        title: title || store.name,
        message,
        ctaUrl: cta_url,
        discountCode: discount_code,
        campaignName: campaign_name || `${sourceName} Flow`,
        source: sourceName,
        publicBaseUrl
      });

      return res.status(200).json({
        delivered: result.status === 'sent' || result.status === 'simulated',
        push: result
      });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  }

  router.post('/klaviyo/push', (req, res) => handlePushWebhook(req, res, 'klaviyo'));
  router.post('/zapier/push', (req, res) => handlePushWebhook(req, res, 'zapier'));

  /**
   * Inbound Order Webhook (normalizes Shopify `orders/paid`, Squarespace, Stripe, or custom JSON):
   *   POST /api/v1/webhooks/orders
   *   Headers: x-api-key: <store.api_key>
   */
  router.post('/orders', async (req, res) => {
    try {
      const store = await resolveStoreFromKey(req, res);
      if (!store) return;

      const body = req.body || {};
      // Auto-normalize Shopify, Squarespace, and generic payloads
      const externalOrderId = String(body.order_id || body.order_number || body.id || body.orderNumber || Date.now());
      const customerEmail = body.customer_email || body.email || body.customerEmail || (body.customer && body.customer.email);
      const customerName = body.customer_name ||
        (body.customer && [body.customer.first_name, body.customer.last_name].filter(Boolean).join(' ')) ||
        (body.billingAddress && `${body.billingAddress.firstName || ''} ${body.billingAddress.lastName || ''}`.trim()) ||
        'VIP Member';
      const subtotalDollars = Number(
        body.subtotal ??
        body.subtotal_price ??
        body.total_price ??
        (body.subtotal && body.subtotal.value) ??
        (body.grandTotal && body.grandTotal.value) ??
        0
      );
      const referralCodeUsed = body.referral_code ||
        (Array.isArray(body.discount_codes) && body.discount_codes[0] && body.discount_codes[0].code) ||
        '';

      const publicBaseUrl = process.env.PUBLIC_BASE_URL || `${req.protocol}://${req.get('host')}`;
      const outcome = await processOrderEvent({
        db,
        store,
        externalOrderId,
        customerEmail,
        customerName,
        subtotalDollars,
        referralCodeUsed,
        publicBaseUrl
      });

      return res.status(200).json(outcome && outcome.pass ? { ...outcome, pass: safePass(outcome.pass) } : outcome);
    } catch (err) {
      return res.status(400).json({ error: err.message });
    }
  });

  return router;
}

module.exports = { createWebhooksRouter };
