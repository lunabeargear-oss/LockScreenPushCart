'use strict';

const KLAVIYO_BASE = 'https://a.klaviyo.com/api';
const KLAVIYO_REVISION = '2024-10-15';

/**
 * Syncs Wallet Pass ownership, OS, tier, points, and referral link back to Klaviyo
 * so existing flows (Abandoned Cart, Winback, Post-Purchase) can branch on `wallet_pass_installed = true`.
 */
async function syncPassToKlaviyo(store, pass, publicBaseUrl) {
  if (!store.klaviyo_api_key) {
    return { synced: false, reason: 'no_klaviyo_key' };
  }

  const baseUrl = (publicBaseUrl || process.env.PUBLIC_BASE_URL || 'http://localhost:3000').replace(/\/$/, '');
  const properties = {
    wallet_pass_installed: Boolean(pass.installed_at),
    wallet_os: pass.wallet_os,
    wallet_serial: pass.serial_number,
    loyalty_points: pass.points,
    loyalty_lifetime_points: pass.lifetime_points,
    loyalty_tier: pass.tier,
    loyalty_referral_code: pass.referral_code,
    loyalty_referral_url: `${baseUrl}/r/${pass.referral_code}`
  };

  try {
    const res = await fetch(`${KLAVIYO_BASE}/profile-import/`, {
      method: 'POST',
      headers: {
        Authorization: `Klaviyo-API-Key ${store.klaviyo_api_key}`,
        revision: KLAVIYO_REVISION,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        data: {
          type: 'profile',
          attributes: {
            email: pass.customer_email,
            properties
          }
        }
      })
    });
    return { synced: res.ok, status: res.status };
  } catch (err) {
    return { synced: false, reason: err.message };
  }
}

async function trackKlaviyoEvent(store, email, metricName, properties = {}) {
  if (!store.klaviyo_api_key) return { tracked: false };

  try {
    const res = await fetch(`${KLAVIYO_BASE}/events/`, {
      method: 'POST',
      headers: {
        Authorization: `Klaviyo-API-Key ${store.klaviyo_api_key}`,
        revision: KLAVIYO_REVISION,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        data: {
          type: 'event',
          attributes: {
            properties,
            metric: { data: { type: 'metric', attributes: { name: metricName } } },
            profile: { data: { type: 'profile', attributes: { email } } }
          }
        }
      })
    });
    return { tracked: res.ok, status: res.status };
  } catch (err) {
    return { tracked: false, reason: err.message };
  }
}

module.exports = { syncPassToKlaviyo, trackKlaviyoEvent };
