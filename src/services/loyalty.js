'use strict';

const { sendApnsWalletWakeup } = require('./apns');
const { sendGoogleWalletPush } = require('./googleWallet');
const { syncPassToKlaviyo, trackKlaviyoEvent } = require('./klaviyo');

function computeTier(store, lifetimePoints) {
  if (lifetimePoints >= Number(store.tier_gold_points || 1500)) return 'Gold';
  if (lifetimePoints >= Number(store.tier_silver_points || 500)) return 'Silver';
  return 'Bronze';
}

function getActiveMultiplier(store) {
  const mult = Number(store.active_boost_multiplier || 1);
  if (mult <= 1) return 1;
  if (store.active_boost_ends_at && new Date(store.active_boost_ends_at).getTime() < Date.now()) {
    return 1;
  }
  return mult;
}

/**
 * Ensures Apple Wallet lockscreen banners always trigger even if the same text is re-sent
 * by appending a subtle trailing space only when identical to the last message.
 */
function deduplicateAppleMessage(pass, rawMessage) {
  const msg = String(rawMessage || '').trim();
  if (pass.last_push_message && pass.last_push_message === msg) {
    return `${msg} `;
  }
  return msg;
}

/**
 * Unified push dispatcher across Apple Wallet (APNs wake-up + `.pkpass` diff) and Google Wallet (`addMessage`).
 */
async function dispatchPushToPass({
  db,
  store,
  pass,
  title,
  message,
  ctaUrl,
  discountCode,
  campaignName = 'Manual Campaign',
  source = 'dashboard',
  publicBaseUrl
}) {
  const baseUrl = (publicBaseUrl || process.env.PUBLIC_BASE_URL || 'http://localhost:3000').replace(/\/$/, '');
  const finalTargetUrl = ctaUrl
    ? ctaUrl
    : discountCode
      ? `${store.domain}/discount/${encodeURIComponent(discountCode)}?redirect=/&utm_source=lockpass&utm_campaign=${encodeURIComponent(campaignName)}`
      : `${store.domain}/?utm_source=lockpass&utm_campaign=${encodeURIComponent(campaignName)}`;

  const finalMessage = deduplicateAppleMessage(pass, message);
  const channel = pass.wallet_os === 'android'
    ? 'google_wallet'
    : pass.wallet_os === 'ios'
      ? 'apple_apns'
      : 'simulated';

  // Insert as `pending` first so Google's 24h cap query doesn't double-count this attempt
  const pendingPush = await db.createPush({
    store_id: store.id,
    pass_id: pass.id,
    campaign_name: campaignName,
    source,
    title: title || store.name,
    message: finalMessage,
    cta_url: finalTargetUrl,
    channel,
    status: 'pending'
  });

  const trackedLink = `${baseUrl}/go/${pendingPush.click_token}`;

  let delivery;
  if (channel === 'apple_apns') {
    await db.updatePass(pass.id, {
      last_push_message: finalMessage,
      last_cta_url: trackedLink,
      last_push_at: new Date().toISOString()
    });
    const regs = await db.listAppleRegistrationsForPass(pass.id);
    if (regs.length === 0) {
      delivery = {
        ok: true,
        mode: 'simulated',
        detail: 'No physical iOS device registered yet; updated pass payload & simulated lockscreen banner.'
      };
    } else {
      const results = await Promise.all(regs.map((r) => sendApnsWalletWakeup(r.push_token, r.pass_type_id)));
      const anyOk = results.some((r) => r.ok);
      const anyLive = results.some((r) => r.mode === 'live');
      delivery = {
        ok: anyOk,
        mode: anyLive ? 'live' : 'simulated',
        detail: results.map((r) => r.detail).join(' | ')
      };
    }
  } else if (channel === 'google_wallet') {
    delivery = await sendGoogleWalletPush({
      db,
      store,
      pass,
      title: title || store.name,
      message: finalMessage,
      messageId: pendingPush.id
    });
    if (delivery.ok) {
      await db.updatePass(pass.id, {
        last_push_message: finalMessage,
        last_cta_url: trackedLink,
        last_push_at: new Date().toISOString()
      });
    }
  } else {
    await db.updatePass(pass.id, {
      last_push_message: finalMessage,
      last_cta_url: trackedLink,
      last_push_at: new Date().toISOString()
    });
    delivery = {
      ok: true,
      mode: 'simulated',
      detail: 'Pass pending wallet install; queued preview notification.'
    };
  }

  const finalStatus = delivery.rateLimited
    ? 'rate_limited'
    : !delivery.ok
      ? 'failed'
      : delivery.mode === 'live'
        ? 'sent'
        : 'simulated';

  if (db.mode === 'postgres') {
    await db.pool.query(
      'UPDATE pushes SET status = $1, error_detail = $2 WHERE id = $3',
      [finalStatus, delivery.detail || '', pendingPush.id]
    );
  } else {
    pendingPush.status = finalStatus;
    pendingPush.error_detail = delivery.detail || '';
    db._persist();
  }

  return {
    ...pendingPush,
    status: finalStatus,
    error_detail: delivery.detail || '',
    tracked_link: trackedLink
  };
}

/**
 * Processes an e-commerce order (Shopify, Squarespace, Stripe, or custom):
 * 1. Awards loyalty points (applying any active 2x Points Boost).
 * 2. Checks for Bronze -> Silver -> Gold tier upgrade and fires an automatic lockscreen push.
 * 3. Credits QR referral bonus points to the referrer if a referral code was used.
 * 4. Attributes order revenue to either a clicked push (`click_through`) or a recent delivered push (`view_through_48h`).
 */
async function processOrderEvent({
  db,
  store,
  externalOrderId,
  customerEmail,
  customerName,
  subtotalDollars,
  referralCodeUsed = '',
  publicBaseUrl
}) {
  const email = String(customerEmail || '').trim().toLowerCase();
  const subtotalCents = Math.round(Number(subtotalDollars || 0) * 100);
  if (!email || subtotalCents <= 0) {
    throw new Error('Order requires a valid customer_email and positive subtotal.');
  }

  let pass = await db.getPassByEmail(store.id, email);
  if (!pass) {
    pass = await db.upsertPass(store.id, {
      customer_email: email,
      customer_name: customerName || email.split('@')[0]
    });
  }

  const attrPush = await db.getRecentPushForAttribution(pass.id, 48);
  const attributionType = !attrPush
    ? 'none'
    : attrPush.clicked_at
      ? 'click_through'
      : 'view_through_48h';

  const multiplier = getActiveMultiplier(store);
  const pointsAwarded = Math.floor((subtotalCents / 100) * Number(store.points_per_dollar || 10) * multiplier);

  const order = await db.createOrder({
    store_id: store.id,
    external_order_id: externalOrderId,
    pass_id: pass.id,
    customer_email: email,
    subtotal_cents: subtotalCents,
    points_awarded: pointsAwarded,
    referral_code_used: referralCodeUsed,
    attributed_push_id: attrPush ? attrPush.id : null,
    attribution_type: attributionType
  });

  if (!order) {
    return { duplicate: true, message: 'Order already processed.' };
  }

  // Cart Pusher: an order after a cart reminder counts as a recovered cart.
  try {
    await require('./cartPusher').markRecoveredForPass(db, pass.id);
  } catch (err) {
    console.error('[cart-pusher] recovery mark failed:', err.message);
  }

  const newPoints = Number(pass.points) + pointsAwarded;
  const newLifetime = Number(pass.lifetime_points) + pointsAwarded;
  const oldTier = pass.tier;
  const newTier = computeTier(store, newLifetime);

  const updatedPass = await db.updatePass(pass.id, {
    points: newPoints,
    lifetime_points: newLifetime,
    tier: newTier
  });

  await db.addPointsLedger({
    store_id: store.id,
    pass_id: pass.id,
    delta: pointsAwarded,
    reason: multiplier > 1
      ? `Order #${order.external_order_id} (${multiplier}x Boost)`
      : `Order #${order.external_order_id}`
  });

  const pushMessage = newTier !== oldTier
    ? `You just unlocked ${newTier} VIP! +${pointsAwarded} pts added (balance: ${newPoints} pts).`
    : `+${pointsAwarded} VIP points earned from order #${order.external_order_id}! Balance: ${newPoints} pts.`;

  const loyaltyPush = await dispatchPushToPass({
    db,
    store,
    pass: updatedPass,
    title: newTier !== oldTier ? `${store.name} — ${newTier} Tier Unlocked!` : `${store.name} Points Earned`,
    message: pushMessage,
    discountCode: newPoints >= store.reward_threshold_points ? store.reward_discount_code : '',
    campaignName: newTier !== oldTier ? 'Tier Upgrade' : 'Order Points Earned',
    source: 'loyalty',
    publicBaseUrl
  });

  let referralCredited = null;
  if (referralCodeUsed) {
    const referrer = await db.getPassByReferralCode(referralCodeUsed);
    if (referrer && referrer.id !== pass.id && referrer.store_id === store.id) {
      const bonus = Number(store.referral_bonus_points || 200);
      const refNewPoints = Number(referrer.points) + bonus;
      const refNewLifetime = Number(referrer.lifetime_points) + bonus;
      const refNewTier = computeTier(store, refNewLifetime);
      const updatedRef = await db.updatePass(referrer.id, {
        points: refNewPoints,
        lifetime_points: refNewLifetime,
        tier: refNewTier
      });
      await db.addPointsLedger({
        store_id: store.id,
        pass_id: referrer.id,
        delta: bonus,
        reason: `Friend referral (${email})`
      });
      await dispatchPushToPass({
        db,
        store,
        pass: updatedRef,
        title: `${store.name} Referral Bonus!`,
        message: `${customerName || 'A friend'} ordered with your pass QR — +${bonus} points added!`,
        campaignName: 'Referral Reward',
        source: 'loyalty',
        publicBaseUrl
      });
      referralCredited = { referrer_email: referrer.customer_email, bonus_points: bonus };
    }
  }

  await syncPassToKlaviyo(store, updatedPass, publicBaseUrl);
  if (newTier !== oldTier) {
    await trackKlaviyoEvent(store, email, 'Wallet Tier Upgraded', { old_tier: oldTier, new_tier: newTier });
  }

  return {
    duplicate: false,
    order,
    pass: updatedPass,
    tier_upgraded: newTier !== oldTier ? { from: oldTier, to: newTier } : null,
    loyalty_push: loyaltyPush,
    referral_credited: referralCredited
  };
}

module.exports = {
  computeTier,
  getActiveMultiplier,
  dispatchPushToPass,
  processOrderEvent
};
