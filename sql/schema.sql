-- LockPass Multi-Tenant PostgreSQL Schema

CREATE TABLE IF NOT EXISTS stores (
  id TEXT PRIMARY KEY,
  slug TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  domain TEXT NOT NULL,
  api_key TEXT UNIQUE NOT NULL,
  klaviyo_api_key TEXT DEFAULT '',
  squarespace_api_key TEXT DEFAULT '',
  gemini_api_key TEXT DEFAULT '',
  shopify_webhook_secret TEXT DEFAULT '',
  points_per_dollar INTEGER DEFAULT 10,
  referral_bonus_points INTEGER DEFAULT 200,
  referral_friend_discount_code TEXT DEFAULT 'WELCOME10',
  reward_threshold_points INTEGER DEFAULT 500,
  reward_discount_code TEXT DEFAULT 'VIP10',
  reward_label TEXT DEFAULT 'Free gift + VIP early access',
  tier_silver_points INTEGER DEFAULT 500,
  tier_gold_points INTEGER DEFAULT 1500,
  color_bronze TEXT DEFAULT '#1F3528',
  color_silver TEXT DEFAULT '#8E2924',
  color_gold TEXT DEFAULT '#C88332',
  accent_color TEXT DEFAULT '#FAF6F0',
  logo_text TEXT NOT NULL,
  active_boost_multiplier INTEGER DEFAULT 1,
  active_boost_label TEXT DEFAULT '',
  active_boost_ends_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS passes (
  id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  serial_number TEXT UNIQUE NOT NULL,
  auth_token TEXT NOT NULL,
  customer_email TEXT NOT NULL,
  customer_name TEXT DEFAULT 'VIP Member',
  klaviyo_profile_id TEXT DEFAULT '',
  wallet_os TEXT DEFAULT 'pending', -- ios | android | pending
  google_object_id TEXT DEFAULT '',
  points INTEGER DEFAULT 0,
  lifetime_points INTEGER DEFAULT 0,
  tier TEXT DEFAULT 'Bronze', -- Bronze | Silver | Gold
  referral_code TEXT UNIQUE NOT NULL,
  referred_by_pass_id TEXT DEFAULT '',
  last_push_message TEXT DEFAULT '',
  last_cta_url TEXT DEFAULT '',
  last_push_at TIMESTAMPTZ,
  installed_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ DEFAULT NOW(),
  created_at TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE(store_id, customer_email)
);

CREATE TABLE IF NOT EXISTS apple_registrations (
  id TEXT PRIMARY KEY,
  pass_id TEXT NOT NULL REFERENCES passes(id) ON DELETE CASCADE,
  serial_number TEXT NOT NULL,
  pass_type_id TEXT NOT NULL,
  device_library_id TEXT NOT NULL,
  push_token TEXT NOT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE(device_library_id, pass_type_id, serial_number)
);

CREATE TABLE IF NOT EXISTS pushes (
  id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  pass_id TEXT NOT NULL REFERENCES passes(id) ON DELETE CASCADE,
  campaign_name TEXT DEFAULT 'Manual Campaign',
  source TEXT DEFAULT 'dashboard', -- dashboard | klaviyo | loyalty | zapier
  title TEXT DEFAULT '',
  message TEXT NOT NULL,
  cta_url TEXT DEFAULT '',
  click_token TEXT UNIQUE NOT NULL,
  channel TEXT NOT NULL, -- apple_apns | google_wallet | simulated
  status TEXT NOT NULL, -- pending | sent | simulated | rate_limited | failed
  error_detail TEXT DEFAULT '',
  clicked_at TIMESTAMPTZ,
  click_count INTEGER DEFAULT 0,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  external_order_id TEXT NOT NULL,
  pass_id TEXT REFERENCES passes(id) ON DELETE SET NULL,
  customer_email TEXT NOT NULL,
  subtotal_cents INTEGER NOT NULL,
  points_awarded INTEGER DEFAULT 0,
  referral_code_used TEXT DEFAULT '',
  attributed_push_id TEXT REFERENCES pushes(id) ON DELETE SET NULL,
  attribution_type TEXT DEFAULT 'none', -- click_through | view_through_48h | none
  created_at TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE(store_id, external_order_id)
);

CREATE TABLE IF NOT EXISTS points_ledger (
  id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  pass_id TEXT NOT NULL REFERENCES passes(id) ON DELETE CASCADE,
  delta INTEGER NOT NULL,
  reason TEXT NOT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_passes_store_email ON passes(store_id, customer_email);
CREATE INDEX IF NOT EXISTS idx_pushes_pass_created ON pushes(pass_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_apple_reg_device ON apple_registrations(device_library_id, pass_type_id);
CREATE INDEX IF NOT EXISTS idx_orders_store_created ON orders(store_id, created_at DESC);

-- ---- Upgrade: Cart Pusher + per-store settings (idempotent) ----
ALTER TABLE passes ADD COLUMN IF NOT EXISTS last_cart_alert_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS store_settings (
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  PRIMARY KEY (store_id, key)
);

CREATE TABLE IF NOT EXISTS carts (
  pass_id TEXT PRIMARY KEY REFERENCES passes(id) ON DELETE CASCADE,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  item_count INTEGER NOT NULL DEFAULT 0,
  cart_url TEXT DEFAULT '',
  state TEXT NOT NULL DEFAULT 'clear', -- clear | active | alerted | suppressed | recovered
  updated_at TIMESTAMPTZ DEFAULT NOW(),
  checkout_started_at TIMESTAMPTZ,
  alerted_at TIMESTAMPTZ,
  recovered_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_carts_store_state ON carts(store_id, state);
