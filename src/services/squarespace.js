'use strict';

const { processOrderEvent } = require('./loyalty');

const SQUARESPACE_ORDERS_URL = 'https://api.squarespace.com/1.0/commerce/orders';

/**
 * Syncs recent orders from Squarespace Commerce Orders API (`Orders: Read` API key).
 * Works directly on Squarespace Core+ plans without needing a custom OAuth app or Zapier.
 */
async function syncSquarespaceOrders(db, store, publicBaseUrl) {
  const apiKey = store.squarespace_api_key || process.env.SQUARESPACE_API_KEY;
  if (!apiKey) {
    return { synced: false, reason: 'missing_squarespace_api_key', imported: 0 };
  }

  const modifiedAfter = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
  const modifiedBefore = new Date().toISOString();
  const url = `${SQUARESPACE_ORDERS_URL}?modifiedAfter=${encodeURIComponent(modifiedAfter)}&modifiedBefore=${encodeURIComponent(modifiedBefore)}`;

  const res = await fetch(url, {
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'User-Agent': 'LockPass-Commerce-Sync/1.0'
    }
  });

  if (!res.ok) {
    const errText = await res.text();
    return { synced: false, status: res.status, reason: errText.slice(0, 300), imported: 0 };
  }

  const data = await res.json();
  const results = Array.isArray(data.result) ? data.result : [];
  let imported = 0;
  let skipped = 0;

  for (const sqOrder of results) {
    const email = sqOrder.customerEmail;
    const subtotal = Number(
      (sqOrder.subtotal && sqOrder.subtotal.value) ??
      (sqOrder.grandTotal && sqOrder.grandTotal.value) ??
      0
    );
    if (!email || subtotal <= 0) {
      skipped += 1;
      continue;
    }

    const billing = sqOrder.billingAddress || {};
    const customerName = `${billing.firstName || ''} ${billing.lastName || ''}`.trim() || email.split('@')[0];
    const discountCodes = Array.isArray(sqOrder.discountLines)
      ? sqOrder.discountLines.map((d) => d.promoCode).filter(Boolean)
      : [];

    const outcome = await processOrderEvent({
      db,
      store,
      externalOrderId: String(sqOrder.orderNumber || sqOrder.id),
      customerEmail: email,
      customerName,
      subtotalDollars: subtotal,
      referralCodeUsed: discountCodes[0] || '',
      publicBaseUrl
    });

    if (outcome.duplicate) skipped += 1;
    else imported += 1;
  }

  return { synced: true, fetched: results.length, imported, skipped };
}

/**
 * Starts a lightweight 5-minute background Squarespace sync loop for any store with an API key.
 */
function startSquarespacePoller(db) {
  const intervalMs = 5 * 60 * 1000;
  const timer = setInterval(async () => {
    try {
      const stores = await db.listStores();
      for (const store of stores) {
        if (store.squarespace_api_key || process.env.SQUARESPACE_API_KEY) {
          await syncSquarespaceOrders(db, store, process.env.PUBLIC_BASE_URL);
        }
      }
    } catch (err) {
      console.warn('[Squarespace Poller]', err.message);
    }
  }, intervalMs);
  if (timer.unref) timer.unref();
  return timer;
}

module.exports = { syncSquarespaceOrders, startSquarespacePoller };
