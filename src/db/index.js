'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const SCHEMA_PATH = path.join(__dirname, '..', '..', 'sql', 'schema.sql');
const DEFAULT_DATA_PATH = path.join(__dirname, '..', '..', 'data', 'lockpass-db.json');

function uid(prefix) {
  return `${prefix}_${crypto.randomBytes(8).toString('hex')}`;
}

function nowIso() {
  return new Date().toISOString();
}

/**
 * Dual-mode DB adapter:
 * - Production (Render): Uses PostgreSQL automatically when DATABASE_URL is set.
 * - Local / Zero-Config: Uses an atomic local JSON datastore so `npm start` works in 5 seconds.
 */
class LockPassDB {
  constructor() {
    this.mode = process.env.DATABASE_URL ? 'postgres' : 'local';
    this.pool = null;
    this.filePath = process.env.LOCAL_DB_PATH || DEFAULT_DATA_PATH;
    this.state = null;
  }

  async init() {
    if (this.mode === 'postgres') {
      const { Pool } = require('pg');
      this.pool = new Pool({
        connectionString: process.env.DATABASE_URL,
        ssl: process.env.NODE_ENV === 'production' ? { rejectUnauthorized: false } : false
      });
      const schemaSql = fs.readFileSync(SCHEMA_PATH, 'utf8');
      await this.pool.query(schemaSql);
    } else {
      const dir = path.dirname(this.filePath);
      fs.mkdirSync(dir, { recursive: true });
      if (fs.existsSync(this.filePath)) {
        this.state = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
        this.state.carts = this.state.carts || [];
        this.state.settings = this.state.settings || [];
      } else {
        this.state = {
          stores: [],
          passes: [],
          apple_registrations: [],
          pushes: [],
          orders: [],
          points_ledger: [],
          carts: [],
          settings: []
        };
        this._persist();
      }
    }

    await this._seedDefaultStoreIfEmpty();
  }

  _persist() {
    if (this.mode !== 'local') return;
    const tmp = `${this.filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2), 'utf8');
    fs.renameSync(tmp, this.filePath);
  }

  async _seedDefaultStoreIfEmpty() {
    const stores = await this.listStores();
    if (stores.length > 0) {
      await this._migrateBrandColors(stores);
      return;
    }

    const store = await this.createStore({
      slug: 'luna-bear-gear',
      name: 'Luna Bear Gear',
      domain: 'https://lunabeargear.com',
      logo_text: 'LUNA BEAR GEAR',
      points_per_dollar: 10,
      referral_bonus_points: 200,
      referral_friend_discount_code: 'FRIEND10',
      reward_threshold_points: 500,
      reward_discount_code: 'VIP10',
      reward_label: 'Free gift + VIP early access',
      tier_silver_points: 500,
      tier_gold_points: 1500,
      color_bronze: '#1A3A2A',
      color_silver: '#24513B',
      color_gold: '#D4AF37',
      accent_color: '#FAF6EE'
    });

    // Demo members are ONLY seeded when explicitly requested (never in production by default).
    if (process.env.SEED_DEMO_DATA !== '1') return;
    const passA = await this.upsertPass(store.id, {
      customer_email: 'alex@example.com',
      customer_name: 'Alex Rivera',
      wallet_os: 'ios',
      points: 620,
      lifetime_points: 620,
      tier: 'Silver',
      installed_at: nowIso()
    });
    await this.upsertPass(store.id, {
      customer_email: 'jordan@example.com',
      customer_name: 'Jordan Lee',
      wallet_os: 'android',
      points: 1680,
      lifetime_points: 1680,
      tier: 'Gold',
      installed_at: nowIso()
    });

    await this.addPointsLedger({
      store_id: store.id,
      pass_id: passA.id,
      delta: 620,
      reason: 'Welcome + Starter Demo Balance'
    });
  }

  /** One-time: move the original Luna Bear Gear store onto the official brand palette. */
  async _migrateBrandColors(stores) {
    const lbg = stores.find((s) => s.slug === 'luna-bear-gear');
    // Brand rule: VIP perks / free gifts / early drops, not price-slashing copy.
    if (lbg && /\$\s*\d+\s*off/i.test(lbg.reward_label || '')) {
      await this.updateStore(lbg.id, { reward_label: 'Free gift + VIP early access' });
    }
    if (lbg && lbg.color_bronze === '#1F3528' && lbg.color_gold === '#C88332') {
      await this.updateStore(lbg.id, {
        color_bronze: '#1A3A2A',
        color_silver: '#24513B',
        color_gold: '#D4AF37',
        accent_color: '#FAF6EE',
        logo_text: 'LUNA BEAR GEAR'
      });
    }
  }

  async rotateStoreApiKey(id) {
    const key = `lp_live_${crypto.randomBytes(16).toString('hex')}`;
    if (this.mode === 'postgres') {
      const { rows } = await this.pool.query('UPDATE stores SET api_key = $1 WHERE id = $2 RETURNING *', [key, id]);
      return rows[0] || null;
    }
    const s = this.state.stores.find((x) => x.id === id);
    if (!s) return null;
    s.api_key = key;
    this._persist();
    return s;
  }

  // ---------------- SETTINGS (per store key/value) ----------------
  async getSettings(storeId) {
    if (this.mode === 'postgres') {
      const { rows } = await this.pool.query('SELECT key, value FROM store_settings WHERE store_id = $1', [storeId]);
      return Object.fromEntries(rows.map((r) => [r.key, r.value]));
    }
    return Object.fromEntries(this.state.settings.filter((r) => r.store_id === storeId).map((r) => [r.key, r.value]));
  }

  async setSettings(storeId, obj) {
    for (const [key, value] of Object.entries(obj)) {
      if (this.mode === 'postgres') {
        await this.pool.query(
          `INSERT INTO store_settings (store_id, key, value) VALUES ($1, $2, $3)
           ON CONFLICT (store_id, key) DO UPDATE SET value = EXCLUDED.value`,
          [storeId, key, String(value)]
        );
      } else {
        const row = this.state.settings.find((r) => r.store_id === storeId && r.key === key);
        if (row) row.value = String(value);
        else this.state.settings.push({ store_id: storeId, key, value: String(value) });
      }
    }
    this._persist();
  }

  // ---------------- CARTS (Cart Pusher) ----------------
  async getCart(passId) {
    if (this.mode === 'postgres') {
      const { rows } = await this.pool.query('SELECT * FROM carts WHERE pass_id = $1', [passId]);
      return rows[0] || null;
    }
    return this.state.carts.find((c) => c.pass_id === passId) || null;
  }

  async upsertCart(cart) {
    const row = {
      pass_id: cart.pass_id,
      store_id: cart.store_id,
      item_count: Number(cart.item_count || 0),
      cart_url: cart.cart_url || '',
      state: cart.state || 'clear',
      updated_at: cart.updated_at ? new Date(cart.updated_at).toISOString() : nowIso(),
      checkout_started_at: cart.checkout_started_at || null,
      alerted_at: cart.alerted_at || null,
      recovered_at: cart.recovered_at || null
    };
    if (this.mode === 'postgres') {
      const cols = Object.keys(row);
      const vals = Object.values(row);
      const ph = cols.map((_, i) => `${i + 1}`).join(', ');
      const sets = cols.filter((c) => c !== 'pass_id').map((c) => `${c} = EXCLUDED.${c}`).join(', ');
      const { rows } = await this.pool.query(
        `INSERT INTO carts (${cols.join(', ')}) VALUES (${ph}) ON CONFLICT (pass_id) DO UPDATE SET ${sets} RETURNING *`,
        vals
      );
      return rows[0];
    }
    const idx = this.state.carts.findIndex((c) => c.pass_id === row.pass_id);
    if (idx === -1) this.state.carts.push(row);
    else this.state.carts[idx] = row;
    this._persist();
    return row;
  }

  async listActiveCarts(storeId) {
    if (this.mode === 'postgres') {
      const { rows } = await this.pool.query(
        "SELECT * FROM carts WHERE store_id = $1 AND state = 'active' AND item_count > 0",
        [storeId]
      );
      return rows;
    }
    return this.state.carts.filter((c) => c.store_id === storeId && c.state === 'active' && c.item_count > 0);
  }

  async cartStats(storeId) {
    let carts;
    if (this.mode === 'postgres') {
      ({ rows: carts } = await this.pool.query('SELECT state, recovered_at FROM carts WHERE store_id = $1', [storeId]));
    } else {
      carts = this.state.carts.filter((c) => c.store_id === storeId);
    }
    return {
      active: carts.filter((c) => c.state === 'active').length,
      alerted: carts.filter((c) => c.state === 'alerted').length,
      suppressed: carts.filter((c) => c.state === 'suppressed').length,
      recovered: carts.filter((c) => c.state === 'recovered' || c.recovered_at).length
    };
  }

  // ---------------- STORES ----------------
  async listStores() {
    if (this.mode === 'postgres') {
      const { rows } = await this.pool.query('SELECT * FROM stores ORDER BY created_at ASC');
      return rows;
    }
    return [...this.state.stores];
  }

  async getStoreById(id) {
    if (this.mode === 'postgres') {
      const { rows } = await this.pool.query('SELECT * FROM stores WHERE id = $1', [id]);
      return rows[0] || null;
    }
    return this.state.stores.find((s) => s.id === id) || null;
  }

  async getStoreBySlug(slug) {
    if (this.mode === 'postgres') {
      const { rows } = await this.pool.query('SELECT * FROM stores WHERE slug = $1', [slug]);
      return rows[0] || null;
    }
    return this.state.stores.find((s) => s.slug === slug) || null;
  }

  async getStoreByApiKey(apiKey) {
    if (!apiKey) return null;
    if (this.mode === 'postgres') {
      const { rows } = await this.pool.query('SELECT * FROM stores WHERE api_key = $1', [apiKey]);
      return rows[0] || null;
    }
    return this.state.stores.find((s) => s.api_key === apiKey) || null;
  }

  async createStore(data) {
    const slug = String(data.slug || data.name || 'store')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '') || uid('store');
    const store = {
      id: uid('st'),
      slug,
      name: data.name || 'New Brand',
      domain: (data.domain || 'https://example.com').replace(/\/$/, ''),
      api_key: `lp_live_${crypto.randomBytes(16).toString('hex')}`,
      klaviyo_api_key: data.klaviyo_api_key || '',
      squarespace_api_key: data.squarespace_api_key || '',
      gemini_api_key: data.gemini_api_key || '',
      shopify_webhook_secret: data.shopify_webhook_secret || '',
      points_per_dollar: Number(data.points_per_dollar || 10),
      referral_bonus_points: Number(data.referral_bonus_points || 200),
      referral_friend_discount_code: data.referral_friend_discount_code || 'WELCOME10',
      reward_threshold_points: Number(data.reward_threshold_points || 500),
      reward_discount_code: data.reward_discount_code || 'VIP10',
      reward_label: data.reward_label || 'Free gift + VIP early access',
      tier_silver_points: Number(data.tier_silver_points || 500),
      tier_gold_points: Number(data.tier_gold_points || 1500),
      color_bronze: data.color_bronze || '#1E293B',
      color_silver: data.color_silver || '#334155',
      color_gold: data.color_gold || '#92400E',
      accent_color: data.accent_color || '#38BDF8',
      logo_text: data.logo_text || (data.name || 'VIP PASS').toUpperCase(),
      active_boost_multiplier: Number(data.active_boost_multiplier || 1),
      active_boost_label: data.active_boost_label || '',
      active_boost_ends_at: data.active_boost_ends_at || null,
      created_at: nowIso()
    };

    if (this.mode === 'postgres') {
      const cols = Object.keys(store);
      const vals = Object.values(store);
      const placeholders = cols.map((_, i) => `$${i + 1}`).join(', ');
      const { rows } = await this.pool.query(
        `INSERT INTO stores (${cols.join(', ')}) VALUES (${placeholders}) RETURNING *`,
        vals
      );
      return rows[0];
    }

    this.state.stores.push(store);
    this._persist();
    return store;
  }

  async updateStore(id, patch) {
    const allowed = [
      'name', 'domain', 'klaviyo_api_key', 'squarespace_api_key', 'gemini_api_key', 'shopify_webhook_secret',
      'points_per_dollar', 'referral_bonus_points', 'referral_friend_discount_code',
      'reward_threshold_points', 'reward_discount_code', 'reward_label',
      'tier_silver_points', 'tier_gold_points', 'color_bronze', 'color_silver',
      'color_gold', 'accent_color', 'logo_text',
      'active_boost_multiplier', 'active_boost_label', 'active_boost_ends_at'
    ];
    const clean = {};
    for (const k of allowed) {
      if (patch[k] !== undefined) clean[k] = patch[k];
    }

    if (this.mode === 'postgres') {
      const keys = Object.keys(clean);
      if (keys.length === 0) return this.getStoreById(id);
      const sets = keys.map((k, i) => `${k} = $${i + 1}`).join(', ');
      const vals = [...keys.map((k) => clean[k]), id];
      const { rows } = await this.pool.query(
        `UPDATE stores SET ${sets} WHERE id = $${keys.length + 1} RETURNING *`,
        vals
      );
      return rows[0] || null;
    }

    const idx = this.state.stores.findIndex((s) => s.id === id);
    if (idx === -1) return null;
    this.state.stores[idx] = { ...this.state.stores[idx], ...clean };
    this._persist();
    return this.state.stores[idx];
  }

  // ---------------- PASSES ----------------
  async listPasses(storeId) {
    if (this.mode === 'postgres') {
      const { rows } = await this.pool.query(
        'SELECT * FROM passes WHERE store_id = $1 ORDER BY updated_at DESC',
        [storeId]
      );
      return rows;
    }
    return this.state.passes
      .filter((p) => p.store_id === storeId)
      .sort((a, b) => new Date(b.updated_at) - new Date(a.updated_at));
  }

  async getPassById(id) {
    if (this.mode === 'postgres') {
      const { rows } = await this.pool.query('SELECT * FROM passes WHERE id = $1', [id]);
      return rows[0] || null;
    }
    return this.state.passes.find((p) => p.id === id) || null;
  }

  async getPassBySerial(serialNumber) {
    if (this.mode === 'postgres') {
      const { rows } = await this.pool.query('SELECT * FROM passes WHERE serial_number = $1', [serialNumber]);
      return rows[0] || null;
    }
    return this.state.passes.find((p) => p.serial_number === serialNumber) || null;
  }

  async getPassByEmail(storeId, email) {
    const normalized = String(email || '').trim().toLowerCase();
    if (!normalized) return null;
    if (this.mode === 'postgres') {
      const { rows } = await this.pool.query(
        'SELECT * FROM passes WHERE store_id = $1 AND LOWER(customer_email) = $2',
        [storeId, normalized]
      );
      return rows[0] || null;
    }
    return this.state.passes.find(
      (p) => p.store_id === storeId && p.customer_email.toLowerCase() === normalized
    ) || null;
  }

  async getPassByReferralCode(code) {
    if (!code) return null;
    const upper = String(code).trim().toUpperCase();
    if (this.mode === 'postgres') {
      const { rows } = await this.pool.query('SELECT * FROM passes WHERE UPPER(referral_code) = $1', [upper]);
      return rows[0] || null;
    }
    return this.state.passes.find((p) => p.referral_code.toUpperCase() === upper) || null;
  }

  async upsertPass(storeId, data) {
    const email = String(data.customer_email || '').trim().toLowerCase();
    const existing = await this.getPassByEmail(storeId, email);
    if (existing) {
      return this.updatePass(existing.id, {
        customer_name: data.customer_name || existing.customer_name,
        wallet_os: data.wallet_os || existing.wallet_os,
        installed_at: data.installed_at || existing.installed_at
      });
    }

    const pass = {
      id: uid('ps'),
      store_id: storeId,
      serial_number: `LP-${crypto.randomBytes(6).toString('hex').toUpperCase()}`,
      auth_token: crypto.randomBytes(20).toString('hex'),
      customer_email: email,
      customer_name: data.customer_name || email.split('@')[0] || 'VIP Member',
      klaviyo_profile_id: data.klaviyo_profile_id || '',
      wallet_os: data.wallet_os || 'pending',
      google_object_id: data.google_object_id || '',
      points: Number(data.points || 0),
      lifetime_points: Number(data.lifetime_points || data.points || 0),
      tier: data.tier || 'Bronze',
      referral_code: `VIP${crypto.randomBytes(3).toString('hex').toUpperCase()}`,
      referred_by_pass_id: data.referred_by_pass_id || '',
      last_push_message: '',
      last_cta_url: '',
      last_push_at: null,
      installed_at: data.installed_at || null,
      updated_at: nowIso(),
      created_at: nowIso()
    };

    if (this.mode === 'postgres') {
      const cols = Object.keys(pass);
      const vals = Object.values(pass);
      const placeholders = cols.map((_, i) => `$${i + 1}`).join(', ');
      const { rows } = await this.pool.query(
        `INSERT INTO passes (${cols.join(', ')}) VALUES (${placeholders}) RETURNING *`,
        vals
      );
      return rows[0];
    }

    this.state.passes.push(pass);
    this._persist();
    return pass;
  }

  async updatePass(id, patch) {
    const clean = { ...patch, updated_at: nowIso() };
    delete clean.id;
    delete clean.store_id;

    if (this.mode === 'postgres') {
      const keys = Object.keys(clean);
      const sets = keys.map((k, i) => `${k} = $${i + 1}`).join(', ');
      const vals = [...keys.map((k) => clean[k]), id];
      const { rows } = await this.pool.query(
        `UPDATE passes SET ${sets} WHERE id = $${keys.length + 1} RETURNING *`,
        vals
      );
      return rows[0] || null;
    }

    const idx = this.state.passes.findIndex((p) => p.id === id);
    if (idx === -1) return null;
    this.state.passes[idx] = { ...this.state.passes[idx], ...clean };
    this._persist();
    return this.state.passes[idx];
  }

  // ---------------- APPLE REGISTRATIONS ----------------
  async upsertAppleRegistration({ pass_id, serial_number, pass_type_id, device_library_id, push_token }) {
    if (this.mode === 'postgres') {
      const { rows } = await this.pool.query(
        `INSERT INTO apple_registrations (id, pass_id, serial_number, pass_type_id, device_library_id, push_token)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (device_library_id, pass_type_id, serial_number)
         DO UPDATE SET push_token = EXCLUDED.push_token
         RETURNING *`,
        [uid('areg'), pass_id, serial_number, pass_type_id, device_library_id, push_token]
      );
      return rows[0];
    }

    const existing = this.state.apple_registrations.find(
      (r) => r.device_library_id === device_library_id &&
        r.pass_type_id === pass_type_id &&
        r.serial_number === serial_number
    );
    if (existing) {
      existing.push_token = push_token;
      this._persist();
      return existing;
    }
    const reg = {
      id: uid('areg'),
      pass_id,
      serial_number,
      pass_type_id,
      device_library_id,
      push_token,
      created_at: nowIso()
    };
    this.state.apple_registrations.push(reg);
    this._persist();
    return reg;
  }

  async deleteAppleRegistration({ device_library_id, pass_type_id, serial_number }) {
    if (this.mode === 'postgres') {
      await this.pool.query(
        `DELETE FROM apple_registrations
         WHERE device_library_id = $1 AND pass_type_id = $2 AND serial_number = $3`,
        [device_library_id, pass_type_id, serial_number]
      );
      return;
    }
    this.state.apple_registrations = this.state.apple_registrations.filter(
      (r) => !(r.device_library_id === device_library_id &&
        r.pass_type_id === pass_type_id &&
        r.serial_number === serial_number)
    );
    this._persist();
  }

  async listAppleRegistrationsForPass(passId) {
    if (this.mode === 'postgres') {
      const { rows } = await this.pool.query(
        'SELECT * FROM apple_registrations WHERE pass_id = $1',
        [passId]
      );
      return rows;
    }
    return this.state.apple_registrations.filter((r) => r.pass_id === passId);
  }

  async listUpdatedSerialsForDevice(deviceLibraryId, passTypeId, passesUpdatedSince) {
    const sinceMs = passesUpdatedSince ? Number(passesUpdatedSince) : 0;
    if (this.mode === 'postgres') {
      const { rows } = await this.pool.query(
        `SELECT p.serial_number, p.updated_at
         FROM apple_registrations r
         JOIN passes p ON p.id = r.pass_id
         WHERE r.device_library_id = $1 AND r.pass_type_id = $2`,
        [deviceLibraryId, passTypeId]
      );
      return rows
        .filter((row) => !sinceMs || new Date(row.updated_at).getTime() > sinceMs)
        .map((row) => ({ serialNumber: row.serial_number, updatedAt: new Date(row.updated_at).getTime() }));
    }

    const regs = this.state.apple_registrations.filter(
      (r) => r.device_library_id === deviceLibraryId && r.pass_type_id === passTypeId
    );
    const out = [];
    for (const r of regs) {
      const p = this.state.passes.find((x) => x.id === r.pass_id);
      if (!p) continue;
      const t = new Date(p.updated_at).getTime();
      if (!sinceMs || t > sinceMs) {
        out.push({ serialNumber: p.serial_number, updatedAt: t });
      }
    }
    return out;
  }

  // ---------------- PUSHES ----------------
  async createPush(data) {
    const push = {
      id: uid('psh'),
      store_id: data.store_id,
      pass_id: data.pass_id,
      campaign_name: data.campaign_name || 'Manual Campaign',
      source: data.source || 'dashboard',
      title: data.title || '',
      message: data.message,
      cta_url: data.cta_url || '',
      click_token: crypto.randomBytes(6).toString('hex'),
      channel: data.channel || 'simulated',
      status: data.status || 'simulated',
      error_detail: data.error_detail || '',
      clicked_at: null,
      click_count: 0,
      created_at: nowIso()
    };

    if (this.mode === 'postgres') {
      const cols = Object.keys(push);
      const vals = Object.values(push);
      const placeholders = cols.map((_, i) => `$${i + 1}`).join(', ');
      const { rows } = await this.pool.query(
        `INSERT INTO pushes (${cols.join(', ')}) VALUES (${placeholders}) RETURNING *`,
        vals
      );
      return rows[0];
    }

    this.state.pushes.push(push);
    this._persist();
    return push;
  }

  async listPushes(storeId, limit = 100) {
    if (this.mode === 'postgres') {
      const { rows } = await this.pool.query(
        'SELECT * FROM pushes WHERE store_id = $1 ORDER BY created_at DESC LIMIT $2',
        [storeId, limit]
      );
      return rows;
    }
    return this.state.pushes
      .filter((p) => p.store_id === storeId)
      .sort((a, b) => new Date(b.created_at) - new Date(a.created_at))
      .slice(0, limit);
  }

  async countGooglePushesLast24h(passId) {
    const cutoff = Date.now() - 24 * 60 * 60 * 1000;
    if (this.mode === 'postgres') {
      const { rows } = await this.pool.query(
        `SELECT COUNT(*)::int AS cnt FROM pushes
         WHERE pass_id = $1 AND channel = 'google_wallet' AND status IN ('sent', 'simulated')
           AND created_at >= NOW() - INTERVAL '24 hours'`,
        [passId]
      );
      return rows[0].cnt;
    }
    return this.state.pushes.filter(
      (p) => p.pass_id === passId &&
        p.channel === 'google_wallet' &&
        (p.status === 'sent' || p.status === 'simulated') &&
        new Date(p.created_at).getTime() >= cutoff
    ).length;
  }

  async getPushByClickToken(token) {
    if (this.mode === 'postgres') {
      const { rows } = await this.pool.query('SELECT * FROM pushes WHERE click_token = $1', [token]);
      return rows[0] || null;
    }
    return this.state.pushes.find((p) => p.click_token === token) || null;
  }

  async recordPushClick(pushId) {
    if (this.mode === 'postgres') {
      const { rows } = await this.pool.query(
        `UPDATE pushes SET click_count = click_count + 1, clicked_at = COALESCE(clicked_at, NOW())
         WHERE id = $1 RETURNING *`,
        [pushId]
      );
      return rows[0] || null;
    }
    const push = this.state.pushes.find((p) => p.id === pushId);
    if (!push) return null;
    push.click_count += 1;
    if (!push.clicked_at) push.clicked_at = nowIso();
    this._persist();
    return push;
  }

  async getRecentPushForAttribution(passId, windowHours = 48) {
    const cutoff = Date.now() - windowHours * 60 * 60 * 1000;
    if (this.mode === 'postgres') {
      const { rows } = await this.pool.query(
        `SELECT * FROM pushes
         WHERE pass_id = $1 AND status IN ('sent', 'simulated')
           AND created_at >= NOW() - ($2 || ' hours')::interval
         ORDER BY (clicked_at IS NOT NULL) DESC, created_at DESC
         LIMIT 1`,
        [passId, String(windowHours)]
      );
      return rows[0] || null;
    }
    const matches = this.state.pushes
      .filter(
        (p) => p.pass_id === passId &&
          (p.status === 'sent' || p.status === 'simulated') &&
          new Date(p.created_at).getTime() >= cutoff
      )
      .sort((a, b) => {
        if (Boolean(b.clicked_at) !== Boolean(a.clicked_at)) {
          return b.clicked_at ? 1 : -1;
        }
        return new Date(b.created_at) - new Date(a.created_at);
      });
    return matches[0] || null;
  }

  // ---------------- ORDERS & POINTS LEDGER ----------------
  async createOrder(data) {
    const order = {
      id: uid('ord'),
      store_id: data.store_id,
      external_order_id: String(data.external_order_id || uid('ext')),
      pass_id: data.pass_id || null,
      customer_email: String(data.customer_email || '').toLowerCase(),
      subtotal_cents: Math.round(Number(data.subtotal_cents || 0)),
      points_awarded: Number(data.points_awarded || 0),
      referral_code_used: data.referral_code_used || '',
      attributed_push_id: data.attributed_push_id || null,
      attribution_type: data.attribution_type || 'none',
      created_at: nowIso()
    };

    if (this.mode === 'postgres') {
      const cols = Object.keys(order);
      const vals = Object.values(order);
      const placeholders = cols.map((_, i) => `$${i + 1}`).join(', ');
      const { rows } = await this.pool.query(
        `INSERT INTO orders (${cols.join(', ')}) VALUES (${placeholders})
         ON CONFLICT (store_id, external_order_id) DO NOTHING RETURNING *`,
        vals
      );
      return rows[0] || null;
    }

    const dup = this.state.orders.find(
      (o) => o.store_id === order.store_id && o.external_order_id === order.external_order_id
    );
    if (dup) return null;
    this.state.orders.push(order);
    this._persist();
    return order;
  }

  async listOrders(storeId, limit = 100) {
    if (this.mode === 'postgres') {
      const { rows } = await this.pool.query(
        'SELECT * FROM orders WHERE store_id = $1 ORDER BY created_at DESC LIMIT $2',
        [storeId, limit]
      );
      return rows;
    }
    return this.state.orders
      .filter((o) => o.store_id === storeId)
      .sort((a, b) => new Date(b.created_at) - new Date(a.created_at))
      .slice(0, limit);
  }

  async addPointsLedger({ store_id, pass_id, delta, reason }) {
    const entry = {
      id: uid('pts'),
      store_id,
      pass_id,
      delta: Number(delta),
      reason,
      created_at: nowIso()
    };
    if (this.mode === 'postgres') {
      const { rows } = await this.pool.query(
        'INSERT INTO points_ledger (id, store_id, pass_id, delta, reason) VALUES ($1, $2, $3, $4, $5) RETURNING *',
        [entry.id, entry.store_id, entry.pass_id, entry.delta, entry.reason]
      );
      return rows[0];
    }
    this.state.points_ledger.push(entry);
    this._persist();
    return entry;
  }

  async getAnalytics(storeId) {
    const [passes, pushes, orders] = await Promise.all([
      this.listPasses(storeId),
      this.listPushes(storeId, 1000),
      this.listOrders(storeId, 1000)
    ]);

    const installedPasses = passes.filter((p) => Boolean(p.installed_at)).length;
    const deliveredPushes = pushes.filter((p) => p.status === 'sent' || p.status === 'simulated');
    const clickedPushes = deliveredPushes.filter((p) => p.click_count > 0);
    const attributedOrders = orders.filter((o) => o.attribution_type !== 'none');
    const attributedRevenueCents = attributedOrders.reduce((acc, o) => acc + Number(o.subtotal_cents || 0), 0);
    const totalRevenueCents = orders.reduce((acc, o) => acc + Number(o.subtotal_cents || 0), 0);

    return {
      total_passes: passes.length,
      installed_passes: installedPasses,
      ios_passes: passes.filter((p) => p.wallet_os === 'ios').length,
      android_passes: passes.filter((p) => p.wallet_os === 'android').length,
      tier_breakdown: {
        Bronze: passes.filter((p) => p.tier === 'Bronze').length,
        Silver: passes.filter((p) => p.tier === 'Silver').length,
        Gold: passes.filter((p) => p.tier === 'Gold').length
      },
      pushes_sent: deliveredPushes.length,
      pushes_clicked: clickedPushes.length,
      ctr_percent: deliveredPushes.length
        ? Number(((clickedPushes.length / deliveredPushes.length) * 100).toFixed(1))
        : 0,
      attributed_orders: attributedOrders.length,
      click_through_orders: attributedOrders.filter((o) => o.attribution_type === 'click_through').length,
      view_through_orders: attributedOrders.filter((o) => o.attribution_type === 'view_through_48h').length,
      attributed_revenue_cents: attributedRevenueCents,
      total_tracked_revenue_cents: totalRevenueCents
    };
  }
}

module.exports = { LockPassDB, uid };
