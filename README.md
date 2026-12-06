# EPA Gateway — USSD & SMS Payment Automation (`v2.2`)

Turn an always-charging Android phone into a hardened, unattended **USSD dialer** and **SMS payment verification gateway** — controllable from a clean, mobile-first web app (PWA) or simple REST API.

Built for zero-human operation after setup: the phone wakes itself, bypasses a non-PIN lock screen, returns to the home screen, dials multi-step USSD menus automatically, forwards allowlisted payment SMS (with offline retry & dual-SIM slot tagging), and accepts **live remote configuration** from your dashboard.

---

## What's Inside

```text
ussd-automation/
├── android/            # Android agent app (Kotlin + Jetpack Compose, Android 8+, specialUse FGS)
├── dashboard/          # Mobile-first Web PWA — Vercel `dashboard` service (React 19, Vite 6, Tailwind v4)
├── backends/
│   ├── node/           # Node.js 26 backend — Vercel `backend` service (`app.js`) + standalone WS (`server.js`)
│   ├── go/             # Go 1.22 static binary backend (Neon Postgres + JSON)
│   └── rust/           # Rust Axum backend (MongoDB + ultra-low RAM)
├── docs/
│   └── PROTOCOL.md     # Complete EPA v2.2 API, WebSocket & webhook contract
├── vercel.json         # Single-project Vercel Services config (`services.backend` + `services.dashboard`)
└── .env.example        # Shared environment variable template
```

> **Node.js Version Policy:** This repository uses **Node.js 26 LTS (`26.x`) strictly** everywhere (`.nvmrc`, `.node-version`, `package.json` `engines`, Vercel Functions, and GitHub Actions).

---

## Security Highlights (`v2.2`)

- **Anti-SMS-Spoofing & Credit Isolation**: Per-method `allowed_senders` SMS whitelist (defaults: `bKash`, `NAGAD`/`Nagad`), credit-only bKash extractor, and `DEBIT` → `RECORDED` isolation (never claimable via `/api/verify`, never triggers `payment.captured` webhooks).
- **Fail-Closed Device Auth & Per-Device Tokens**: Production requires `DEVICE_TOKEN` or per-device `DEVICE_TOKENS=phone-1:tokA,phone-2:tokB` (returns `503 DEVICE_AUTH_NOT_CONFIGURED` unless `ALLOW_OPEN_DEVICES=1`). Supports `X-Device-Token`.
- **Scoped Merchant API Key**: `X-API-Key` is restricted to `/api/verify`, `/api/trigger`, `/api/executions/*`, and read-only listings (`raw_log` stripped). All config, rule, audit, CSV export, and `/ui` WebSocket operations require an Admin JWT (`403 ADMIN_ONLY`).
- **PIN / OTP Redaction**: Sensitive USSD variables (`pin`, `mpin`, `otp`, `pass`, `secret`, `token`, `cvv`) are scrubbed from DB, logs, WS broadcasts, and responses immediately upon dispatch/claim.
- **Strict SSRF Webhook Defense**: Disables redirects, checks live DNS answers, rejects userinfo URLs, and blocks private/loopback/CGNAT/ULA/link-local/metadata IP ranges.
- **Android Hardening**: Confirmation dialog on `epa://setup` deep links, `network_security_config.xml` (HTTPS required outside loopback), `foregroundServiceType="specialUse"` (Android 14 compliant), no blind Tier-2 re-dial for parameterized USSD codes, offline SMS retry queue with 2-minute overlap, persisted `seenExecutionIds`, and carrier error text detection.

---

## Backend Ranking & Which One to Choose

All three backends speak the **exact same `EPA v2.2` protocol** — the Android app and Web Dashboard work identically with every single one (including remote device config, remote actions, anti-spam rate limits, atomic idempotency keys, SSRF webhook protection, CSV formula neutralization, and atomic payment verification).

| Rank | Backend | Databases | Best For | Memory | Real-Time WS | Serverless (Vercel) |
| :---: | :--- | :--- | :--- | :---: | :---: | :---: |
| **#1** | **Node.js 26** (`backends/node`) | **Neon Postgres**, **MongoDB**, JSON | Most users, **Vercel hosting**, fastest setup, all databases | ~45–80 MB | Yes (VPS) / Poll (Vercel) | **Yes (native)** |
| **#2** | **Go 1.22** (`backends/go`) | **Neon Postgres**, JSON | Self-hosted **VPS / Raspberry Pi / Windows PC** with a single executable | ~12–25 MB | Yes (native) | No |
| **#3** | **Rust** (`backends/rust`) | **MongoDB** | High-throughput Linux/Windows servers wanting **lowest RAM & strict memory safety** | ~6–15 MB | Yes (native) | No |

### Why Pick Each One?

- **#1 — Node.js 26 (`backends/node`) — The All-Rounder (Recommended)**
  - **Specialties:** Only backend supporting **all three storage drivers** out of the box — normalized **Neon Postgres** (`FOR UPDATE SKIP LOCKED` atomic queue claiming), **MongoDB**, and zero-config local **JSON** for quick local tests.
  - **Best feature:** Deploys directly to **Vercel** (dashboard + API in one project) with awaited HMAC webhooks so serverless never drops callbacks. Also includes a built-in ReDoS regex guard for user-edited SMS rules.
  - **Pick this if:** You want the easiest setup, free/cheap Vercel + Neon Postgres hosting, or full flexibility to switch databases with one env var.

- **#2 — Go 1.22 (`backends/go`) — The Single-Binary Tank**
  - **Specialties:** Compiles with `CGO_ENABLED=0` to **one tiny standalone file** (~10 MB) for Linux or Windows — no Node, no runtime, no `node_modules`. Supports **Neon Postgres** snapshot persistence (`epa_state_snapshots`) or plain **JSON**.
  - **Best feature:** Drop the binary on a $4 VPS, old laptop, or Windows shop PC and run `./epa-gateway`. Handles persistent Android WebSockets effortlessly with minimal RAM and fast restarts.
  - **Pick this if:** You run your own server/PC and want instant real-time WebSockets with zero runtime dependencies.

- **#3 — Rust (`backends/rust`) — The Speed & Safety Specialist**
  - **Specialties:** Built on **Axum 0.7 + Tokio + DashMap + MongoDB 3.1 (`rustls-tls`)** with zero garbage collector and zero `.unwrap()` panics in request paths.
  - **Best feature:** Tiny, flat memory footprint (~10 MB) under heavy concurrent traffic, strict compile-time safety, and native TLS with no OpenSSL headaches.
  - **Pick this if:** You already use **MongoDB** and run high-volume payment verification on a dedicated Linux or Windows server.

---

## Quick Start (5 Minutes)

### Option A — Deploy Free on Vercel Services + Neon Postgres (Recommended)

> Uses **Vercel Services** (in **Beta** on all Vercel plans) via `services` in `vercel.json` to build and deploy both the Express API (`backend` at `backends/node`, entrypoint `app.js`) and the Vite React PWA (`dashboard` at `dashboard`) inside a **single Vercel project** on one domain.

1. Push this repo to GitHub and import it in **Vercel** (keep **Root Directory** as the repo root `.` and Framework Preset set to **Services** — auto-detected by `vercel link`).
2. Attach a **Neon Postgres** database (from Vercel Marketplace — sets `POSTGRES_URL` automatically) **or** paste a `MONGODB_URI`.
3. Add these environment variables in Vercel Project Settings:
   - `ADMIN_USERNAME` — Dashboard username (e.g. `admin`)
   - `ADMIN_PASSWORD` — Strong password
   - `JWT_SECRET` — Long random string (32+ chars)
   - `API_KEY` — Key for your store/website calling `/api/verify` or `/api/trigger`
   - `DEVICE_TOKEN` — Shared secret for your Android phone(s)
   - `WEBHOOK_SECRET` — *(optional)* Enables `X-Gateway-Signature: sha256=...`
4. Deploy! Vercel builds each service independently using **Node.js 26** and routes `/api` & `/api/*` → `backend` and `/*` → `dashboard` (with services private by default outside declared `rewrites`).

To preview the multi-service setup locally with the Vercel CLI (requires `.env` credentials + database URI):

```bash
npm run dev:vercel   # runs `vercel dev --local`
```

> On Vercel serverless, persistent WebSockets aren't available — the Android app and dashboard automatically switch to smart adaptive HTTP polling (`4s` active → `12s` idle → `25s` deep idle).

### Option B — Run Locally or on a VPS (Node.js 26)

```bash
# Make sure Node.js 26 is active
nvm use 26

# Copy and edit environment variables
cp .env.example .env

# Install dependencies & build the Web PWA
npm install
npm --prefix dashboard install
npm run build

# Start HTTP + WebSocket gateway (serves dashboard on http://localhost:3000)
npm start
```

> Local dev defaults to a safe JSON file store (`backends/node/data/db.json`) if no `POSTGRES_URL` or `MONGODB_URI` is set. Set either URI in `.env` (or `STORAGE_DRIVER=postgres|mongo|file`) to switch databases instantly.

### Option C — Run the Go Backend

```bash
cd backends/go
go mod tidy
go build -o epa-gateway .

# Optional: set POSTGRES_URL for Neon Postgres (otherwise saves to data/gateway.json)
PORT=3000 ADMIN_PASSWORD=change-me JWT_SECRET=long-secret DEVICE_TOKEN=phone-secret ./epa-gateway
```

### Option D — Run the Rust Backend

```bash
cd backends/rust
cp .env.example .env
# Edit .env and set MONGODB_URI, ADMIN_PASSWORD, JWT_SECRET, DEVICE_TOKEN
cargo run --release
```

---

## Setting Up the Android Phone (24/7 Unattended Server)

The Android app (`android/`) is designed for a **dedicated phone that stays plugged into a charger 24/7** — zero manual tapping after setup.

1. **Install the APK** — Download from GitHub Actions (`Android CI` artifact) or open `android/` in Android Studio (JDK 17, Android 8.0 / API 26+).
2. **Pair in 1 Tap** — In your Web Dashboard, open **Phones → Pair**, copy the `epa://setup?...` link, and paste it in the Android app (or tap the link directly on the phone).
3. **Complete the Calm Setup Checklist** (inside the app):
   - **Phone & Call** permission — lets the app dial USSD codes.
   - **SMS** permission — reads incoming payment SMS.
   - **Accessibility Service (`EPA Gateway`)** — reads & replies to multi-step USSD menus automatically.
   - **Unrestricted Battery** — stops Android from freezing the background service.
   - **Remove Lock Screen PIN / Pattern** *(swipe or "None")* — **critical for unattended multi-layer USSD!** Android security blocks apps from bypassing a PIN/password; with lock screen set to None/Swipe, EPA automatically wakes the screen, dismisses the keyguard, goes to the Home screen, dials every menu step, and dismisses the dialog when done.
4. **Plug into a good charger** and tap **Start**.
   - Notification is ultra-minimal (`IMPORTANCE_MIN`, tiny dot only — no sound, no vibration, no screen clutter).
   - Keep the phone in a cool spot (the dashboard shows live **battery temperature in °C** and turns red at `45°C+`).

> **Xiaomi / MIUI / Oppo / Vivo / Samsung tip:** Enable *Autostart* and *Display pop-up windows while running in the background* in Android App Info so the system never blocks screen wake during USSD.

---

## Using the Remote Controls & Dashboard

The PWA is built mobile-first with safe-area notch/cutout support (`Install to Home Screen` works like a native app) and just **4 bottom tabs** + **Setup** gear:

- **Home** — At-a-glance status tiles (phones online, unused payments, claimed total) + recent payments + quick dial shortcut.
- **Phones** — Live battery, charging state, temperature (`°C`), signal, lock-screen readiness (`Open` vs `PIN`), SIM cards, **1-tap actions** (*Wake & Home*, *Sync SMS*, *Refresh SIMs*, *Pause/Resume*), **Pair Phone** link generator, and **Remote Config** (change transport mode, SIM slot, wake/home switches, SMS forwarding, remote logs, and all timing delays over the air — pushed immediately via WebSocket or applied on the phone's next heartbeat).
- **Payments** — Filter by `Unused` / `Claimed` / `Expired`, search by TrxID/sender/method, export CSV, inspect raw SMS, and manually **Verify & Claim**.
- **Run** — Switch between saved **Scripts** (supports `{{AMOUNT}}`, `{{PHONE}}`, `{{PIN}}`), direct **Dial** (multi-step USSD with live status & queued cancel button), and live **Feed** (USSD / SMS / debug logs).
- **Setup** *(gear icon)* — Edit payment **Rules** with a live SMS regex tester, plus **API** keys and ready-to-copy `curl` examples.

---

## API Cheatsheet

### Verify & Atomically Claim a Payment

```bash
curl -X POST https://your-gateway.vercel.app/api/verify \
  -H "X-API-Key: YOUR_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"trx_id": "BK99X123", "amount": "500.00"}'
```

- `200` — Claimed (`UNUSED` → `CLAIMED`, exact integer math, impossible to double-claim)
- `400` — Invalid or underpaid amount / missing `trx_id` & `sender_suffix`
- `404` — Not found
- `409` — Already claimed (`REJECT_ALREADY_CLAIMED`) or multiple matches (`REJECT_AMBIGUOUS`)
- `410` — Expired (>48h old, `REJECT_EXPIRED`)

### Trigger a Multi-Step USSD Command

```bash
curl -X POST https://your-gateway.vercel.app/api/trigger \
  -H "X-API-Key: YOUR_API_KEY" \
  -H "Idempotency-Key: order-88421" \
  -H "Content-Type: application/json" \
  -d '{
    "device_id": "phone-1",
    "sim_slot": 0,
    "ussd_code": "*247#",
    "steps": ["1", "01711000000", "500"]
  }'
```

Full API, remote config, WebSocket, error codes, and webhook signature docs live in [`docs/PROTOCOL.md`](docs/PROTOCOL.md).

---

## Testing & Development

```bash
# Build Dashboard PWA
npm run build

# Run Node.js v2.2 API & security regression test suite
npm test

# Run dashboard in live Vite dev mode (proxies /api, /ws, /ui -> :3000)
npm --prefix dashboard run dev
```

Built with zero mocked/fake payment or USSD responses — every status returned reflects real phone execution or real stored SMS data.
