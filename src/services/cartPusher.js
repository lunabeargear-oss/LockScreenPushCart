'use strict';

const { dispatchPushToPass } = require('./loyalty');

const DEFAULT_TEMPLATE = 'You left items in your Luna Bear Gear cart 🛒 Come back and grab them!';

function envDefaults() {
  return {
    delay_minutes: Number(process.env.ABANDONED_CART_DELAY_MINUTES || 30),
    cooldown_hours: Number(process.env.CART_ALERT_COOLDOWN_HOURS || 24)
  };
}

async function getCartSettings(db, storeId) {
  const d = envDefaults();
  const raw = await db.getSettings(storeId);
  return {
    enabled: (raw.cart_enabled ?? '1') === '1',
    delay_minutes: Number(raw.cart_delay_minutes || d.delay_minutes),
    cooldown_hours: Number(raw.cart_cooldown_hours ?? d.cooldown_hours),
    template: raw.cart_template || DEFAULT_TEMPLATE,
    discount_code: String(raw.cart_discount_code || '').toUpperCase()
  };
}

async function saveCartSettings(db, storeId, patch) {
  const current = await getCartSettings(db, storeId);
  const p = { ...current, ...(patch || {}) };
  const delay = Number(p.delay_minutes);
  const cool = Number(p.cooldown_hours);
  if (!Number.isFinite(delay) || delay < 1 || delay > 10080) throw new Error('Delay must be 1–10080 minutes.');
  if (!Number.isFinite(cool) || cool < 0 || cool > 720) throw new Error('Cooldown must be 0–720 hours.');
  const template = String(p.template || '').trim().slice(0, 240) || DEFAULT_TEMPLATE;
  await db.setSettings(storeId, {
    cart_enabled: p.enabled === true || p.enabled === 'true' || p.enabled === '1' || p.enabled === 1 ? '1' : '0',
    cart_delay_minutes: String(Math.round(delay)),
    cart_cooldown_hours: String(cool),
    cart_template: template,
    cart_discount_code: String(p.discount_code || '').trim().slice(0, 40).toUpperCase()
  });
  return getCartSettings(db, storeId);
}

function cartMessage(settings, itemCount) {
  let m = settings.template
    .split('{count}').join(String(itemCount))
    .split('{code}').join(settings.discount_code || '');
  if (settings.discount_code && !settings.template.includes('{code}')) {
    m += ' Use code ' + settings.discount_code + ' at checkout.';
  }
  return m.replace(/\s+/g, ' ').trim();
}

/** Record a cart snapshot from the storefront embed. Requires the pass's private token. */
async function recordCartEvent(db, { storeId, serial, token, event, itemCount, cartUrl }) {
  const pass = await db.getPassBySerial(String(serial || ''));
  if (!pass || pass.store_id !== storeId) return null;
  if (!token || String(token) !== pass.auth_token) return null;
  if (!['cart', 'checkout', 'order_complete'].includes(event)) {
    const e = new Error('Unknown event. Use cart, checkout, or order_complete.');
    e.status = 400;
    throw e;
  }

  const count = Math.max(0, Math.min(999, Math.floor(Number(itemCount) || 0)));
  const url = String(cartUrl || '').slice(0, 300);
  const now = new Date().toISOString();
  const cur = await db.getCart(pass.id);
  let state = cur ? cur.state : 'clear';
  let alertedAt = cur ? cur.alerted_at : null;
  let recoveredAt = cur ? cur.recovered_at : null;
  let checkoutAt = cur ? cur.checkout_started_at : null;

  const base = { store_id: storeId, pass_id: pass.id, cart_url: url, updated_at: now };

  if (event === 'order_complete') {
    if (state === 'alerted') { state = 'recovered'; recoveredAt = now; } else if (state !== 'recovered') { state = 'clear'; }
    return db.upsertCart({ ...base, item_count: 0, state, checkout_started_at: null, alerted_at: alertedAt, recovered_at: recoveredAt });
  }
  if (count === 0) {
    return db.upsertCart({ ...base, item_count: 0, state: state === 'recovered' ? 'recovered' : 'clear', checkout_started_at: null, alerted_at: alertedAt, recovered_at: recoveredAt });
  }
  if (event === 'checkout') checkoutAt = now;
  if (state === 'clear' || state === 'recovered') { state = 'active'; alertedAt = null; }
  // 'alerted' stays alerted (no repeat nags for the same cart); 'suppressed' stays suppressed.
  return db.upsertCart({ ...base, item_count: count, state, checkout_started_at: checkoutAt, alerted_at: alertedAt, recovered_at: recoveredAt });
}

/** Mark a pass's alerted cart as recovered when an order lands (webhook / Squarespace sync). */
async function markRecoveredForPass(db, passId) {
  const cur = await db.getCart(passId);
  if (!cur) return null;
  const now = new Date().toISOString();
  const state = cur.state === 'alerted' ? 'recovered' : (cur.state === 'recovered' ? 'recovered' : 'clear');
  return db.upsertCart({ ...cur, item_count: 0, state, recovered_at: state === 'recovered' ? (cur.recovered_at || now) : cur.recovered_at, updated_at: now });
}

/** Alert carts idle past the delay. force=true ignores delay + cooldown (admin simulation). */
async function scanAbandonedCarts(db, { storeId = null, force = false, passIds = null, publicBaseUrl, now = Date.now() } = {}) {
  const stores = storeId ? [await db.getStoreById(storeId)].filter(Boolean) : await db.listStores();
  let alerted = 0;
  let suppressed = 0;

  for (const store of stores) {
    const settings = await getCartSettings(db, store.id);
    if (!settings.enabled && !force) continue;
    const cutoff = now - settings.delay_minutes * 60000;
    let carts = await db.listActiveCarts(store.id);
    if (passIds) carts = carts.filter((c) => passIds.includes(c.pass_id));

    for (const cart of carts) {
      if (!force && new Date(cart.updated_at).getTime() > cutoff) continue;
      const pass = await db.getPassById(cart.pass_id);
      if (!pass) continue;
      const coolMs = settings.cooldown_hours * 3600000;
      if (!force && pass.last_cart_alert_at && now - new Date(pass.last_cart_alert_at).getTime() < coolMs) {
        await db.upsertCart({ ...cart, state: 'suppressed' });
        suppressed += 1;
        continue;
      }
      await dispatchPushToPass({
        db,
        store,
        pass,
        title: store.name + ' — Cart Reminder',
        message: cartMessage(settings, cart.item_count),
        discountCode: settings.discount_code || undefined,
        ctaUrl: settings.discount_code ? undefined : (cart.cart_url || store.domain + '/cart'),
        campaignName: 'Abandoned Cart',
        source: 'cart_pusher',
        publicBaseUrl
      });
      const ts = new Date(now).toISOString();
      await db.upsertCart({ ...cart, state: 'alerted', alerted_at: ts });
      await db.updatePass(pass.id, { last_cart_alert_at: ts });
      alerted += 1;
    }
  }
  return { alerted, suppressed };
}

async function simulateAbandonedCart(db, { storeId, passId, publicBaseUrl }) {
  const store = await db.getStoreById(storeId);
  if (!store) throw new Error('Store not found');
  let pass = passId ? await db.getPassById(passId) : null;
  if (!pass || pass.store_id !== storeId) {
    pass = await db.upsertPass(storeId, { customer_email: 'cart-test@example.com', customer_name: 'Cart Test' });
  }
  await db.upsertCart({
    store_id: storeId,
    pass_id: pass.id,
    item_count: 2,
    cart_url: store.domain + '/cart',
    state: 'active',
    updated_at: new Date(Date.now() - 3600000).toISOString(),
    checkout_started_at: null,
    alerted_at: null,
    recovered_at: null
  });
  const result = await scanAbandonedCarts(db, { storeId, force: true, passIds: [pass.id], publicBaseUrl });
  return { ...result, pass_id: pass.id, customer_name: pass.customer_name, message: (await db.getPassById(pass.id)).last_push_message };
}

function startCartScheduler(db) {
  const seconds = Math.max(15, Number(process.env.CART_SCAN_INTERVAL_SECONDS || 60));
  const timer = setInterval(() => {
    scanAbandonedCarts(db, { publicBaseUrl: process.env.PUBLIC_BASE_URL || '' })
      .catch((err) => console.error('[cart-pusher] scan failed:', err.message));
  }, seconds * 1000);
  if (typeof timer.unref === 'function') timer.unref();
  return timer;
}

module.exports = {
  DEFAULT_TEMPLATE,
  cartMessage,
  getCartSettings,
  saveCartSettings,
  recordCartEvent,
  markRecoveredForPass,
  scanAbandonedCarts,
  simulateAbandonedCart,
  startCartScheduler
};
