# LockScreenPushCart AI (Gemini Edition) — Owned Apple & Google Wallet Push Channel

Your self-hosted, multi-tenant alternative to Lockscreen.ai. Turn Apple Wallet and Google Wallet passes into an unlimited lockscreen push, loyalty, referral, and revenue-attribution channel plugged directly into Klaviyo, Shopify, Squarespace, or Zapier.

## Upgrade notes (Dec 2026): security, Cart Pusher, Luna Bear Gear branding

- **Admin lockdown:** every `/api/v1` admin route needs `ADMIN_API_KEY` (header `x-admin-key` or `Authorization: Bearer`). A missing or wrong key gets 401. In production with no key set, admin stays **locked**. The dashboard at `/` has a sign-in screen. Store keys and pass tokens are never sent to the public. Only `/api/v1/status` (true/false flags only), the brand icon and the QR code are public.
- **Rotate the webhook key:** go to Dashboard → Start Here → **Rotate webhook API key**, then update Klaviyo, Zapier and order webhooks with the new key.
- **Cart Pusher:** `/embed/luna-bear-gear.js` (same URL) watches the Squarespace cart for VIP pass holders. After 30 minutes it sends a lock-screen reminder, with a 24-hour cooldown per customer, and counts the cart as recovered when an order comes in. You can change these settings and test with **Simulate abandoned cart** in the dashboard. Klaviyo webhooks still work as a second path.
- **Embed UX:** the pill uses forest green, gold and cream, sits bottom-left by default (it stays clear of the George mascot), can be dismissed (stays hidden for 14 days) and is hidden on `/cart` and `/checkout`. Options: `data-position="right"`, `data-bottom="18"`, `data-side="16"`.
- **Join:** `/join/luna-bear-gear` is a POST form with an opt-in consent box. No email or name goes in URLs. Each customer gets a private wallet page `/join/:slug/pass/:serial?t=<token>`.
- **Copy rule:** the default customer copy offers VIP perks, early drops and free gifts, never "$10 Off". Admins can still type any message.
- **Apple:** one `.p12` (`APPLE_PASS_CERT_P12_BASE64` + `APPLE_PASS_CERT_PASSWORD`) is enough for signing and push. The old PEM and `.p8` variables still work.
- **Persistence:** without `DATABASE_URL`, data lives in a local JSON file that is **wiped on every Render deploy**. Attach Postgres. Render's free Postgres expires after 30 days, so use a paid Postgres plan (render.yaml now asks for `basic-256mb`). `/health` reports `db_mode` and uptime.
- **Local dev:** `npm start` uses admin key `lp_dev_secret_change_me`. `SEED_DEMO_DATA=1` adds the demo members.

## What's Inside
- **Gemini AI Engine (`src/services/gemini.js`)**: Powered by `gemini-2.5-flash` (with automatic smart fallback) to draft 3 lockscreen-length push variants per campaign and run 1-to-1 *"AI picks the message"* personalization based on each member's tier trajectory, points balance, and order history.
- **Native Squarespace Commerce Sync & 1-Line Embed**: Auto-polls Squarespace Orders every 5 minutes and injects a floating VIP Pass widget + post-purchase claim modal via `/embed/:storeSlug.js`.
- **Merchant Pass Studio & Live Lockscreen Simulator (`public/index.html`)**: Design multi-tier VIP passes (Bronze, Silver, Gold), preview iPhone lockscreen banners in real time, send segmented campaigns, launch 2x Points Boosts, and track click-through & 48h view-through revenue attribution.
- **1-Tap Smart Install Link (`/join/:storeSlug`)**: Auto-detects iOS (`.pkpass`), Android (Google Wallet Save JWT), or Desktop (QR code handoff).
- **Full 5-Endpoint Apple PassKit Web Service (`/apple/v1/...`)**: Device registration, `passesUpdatedSince` polling, on-the-fly `.pkpass` generation with OpenSSL PKCS#7 signing, HTTP/2 APNs ES256 `.p8` wake-up pushes, and single-`changeMessage` banner hygiene.
- **Google Wallet REST API + Safety Guardrails**: Signed Save JWT links and `addMessage` (`TEXT_AND_NOTIFY`) pushes with automatic **3 pushes / 24h / pass** enforcement and **<= 18 req/sec** rate pacing.
- **Klaviyo 2-Way Sync & Order Webhooks**: Syncs pass install, OS, points, tier, and referral URL back to Klaviyo profiles; accepts Klaviyo Flow Webhooks (`POST /api/v1/webhooks/klaviyo/push`) and Shopify/Squarespace/generic order webhooks (`POST /api/v1/webhooks/orders`).
- **Dual Database Engine**: Zero-config local JSON persistence for instant testing; automatic PostgreSQL initialization (`sql/schema.sql`) when `DATABASE_URL` is set on Render.

## Quick Start (Local — 10 Seconds)
```bash
npm install
npm start
# Open http://localhost:3000
```

Run the automated end-to-end integration test suite (verifies `.pkpass` ZIP + OpenSSL PKCS#7 signing, all 5 Apple PassKit endpoints, Google Wallet 3/24h cap, Klaviyo webhooks, order tier upgrades, and revenue attribution):
```bash
npm test
```

## 1-Click Deploy on Render
1. Push this directory to a GitHub repo (for example `lunabeargear-oss/LockScreenPushCart`).
2. In Render, click **New → Blueprint**, select the repo, and approve `render.yaml` (provisions the Node web service + PostgreSQL database automatically).
3. Set `PUBLIC_BASE_URL` in Render to your live HTTPS URL (for example `https://lockscreenpushcart.onrender.com`).

## Switching From Demo Mode to Live Apple & Google Wallet Pushes
Everything works in **Demo / Simulator Mode** immediately with zero credentials. To sign live iPhone & Android passes:

### Apple Wallet + APNs (~15 min one-time setup)
1. In your Apple Developer Account, create a **Pass Type ID** (for example `pass.com.lunabeargear.vip`) and download the **Pass Type ID Certificate** (`.p12`) plus Apple’s **WWDR G4** certificate.
2. Convert `.p12` to PEM and base64-encode:
   ```bash
   openssl pkcs12 -in pass.p12 -clcerts -nokeys -out pass_cert.pem
   openssl pkcs12 -in pass.p12 -nocerts -out pass_key.pem
   base64 -w 0 pass_cert.pem   # -> APPLE_PASS_CERT_PEM_B64
   base64 -w 0 pass_key.pem    # -> APPLE_PASS_KEY_PEM_B64
   base64 -w 0 wwdr.pem        # -> APPLE_WWDR_PEM_B64
   ```
3. Create an **APNs Auth Key (`.p8`)** in Apple Developer → Keys and set `APPLE_TEAM_ID`, `APPLE_PASS_TYPE_ID`, `APPLE_APNS_KEY_ID`, and `APPLE_APNS_P8_B64`.

### Google Wallet (~10 min one-time setup)
1. Create an issuer in the **Google Pay & Wallet Console** and note your `GOOGLE_WALLET_ISSUER_ID`.
2. In Google Cloud, enable **Google Wallet API**, create a Service Account JSON key, invite its email as a Developer in the Wallet Console, and set `GOOGLE_SERVICE_ACCOUNT_JSON_B64`.

## Wiring Into Klaviyo Flows
Add a **Webhook** action inside any Klaviyo Flow (Abandoned Checkout, Abandoned Cart, Winback, Post-Purchase):
- **Destination URL:** `https://YOUR-DOMAIN/api/v1/webhooks/klaviyo/push`
- **Header:** `x-api-key: <your store API key from Dashboard -> Integrations>`
- **JSON Body:**
```json
{
  "email": "{{ person.email }}",
  "title": "Luna Bear Gear VIP",
  "message": "Your cart is still waiting — VIPs get a free gift with this order.",
  "discount_code": "",
  "campaign_name": "Abandoned Cart 30m"
}
```
