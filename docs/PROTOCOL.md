# EPA Gateway Protocol Specification (`v2.2`)

Unified wire contract implemented across **Node.js 26** (`backends/node/` — Vercel Services `app.js` + standalone `server.js`), **Go 1.22** (`backends/go/`), **Rust** (`backends/rust/`), the **Android Agent** (`android/`), and the **Web PWA** (`dashboard/`).

---

## 1. Authentication & Role Scoping (`C3`, `H3`)

| Caller | Accepted Header / Credential | Env Variable | Scope |
| :--- | :--- | :--- | :--- |
| **Dashboard Admin** | `Authorization: Bearer <jwt>` (HS256 w/ `jti`, obtained from `POST /api/login`) | `ADMIN_USERNAME`, `ADMIN_PASSWORD`, `JWT_SECRET` (≥16 chars) | Full admin access + `/ui` WebSocket |
| **External Merchant** | `X-API-Key: <key>` | `API_KEY` | Scoped **only** to `POST /api/verify`, `POST /api/trigger`, `GET /api/executions/:id`, `POST|DELETE /api/executions/:id[/cancel]`, `GET /api/payments` (`raw_log` stripped), `GET /api/scripts`, `GET /api/devices` |
| **Android Phone** | `X-Device-Token: <token>` or `Authorization: Bearer <token>` (`?token=<token>` on WS) + `X-Device-Id: <id>` | `DEVICE_TOKEN` / `DEVICE_TOKENS` (supports comma-separated `device_id:token` bindings) | Device heartbeat, pending command poll, USSD response ingest, SMS ingest, own config read |

- All secrets are compared with constant-time equality.
- **Fail-closed production device auth (`C3`)**: When `DEVICE_TOKEN`/`DEVICE_TOKENS` is empty in production, device endpoints return `503 DEVICE_AUTH_NOT_CONFIGURED` unless `ALLOW_OPEN_DEVICES=1` is explicitly set.
- **Per-device token binding (`C3`)**: Entries formatted as `phone-1:secretA,phone-2:secretB` in `DEVICE_TOKENS` reject mismatched `X-Device-Id` with `403 FORBIDDEN`.
- **Admin-only guard (`H3`)**: Calling `/api/sync`, `/api/methods*`, `/api/credentials`, `/api/audit`, `/api/sms`, `/api/device/logs`, `/api/ussd/history`, `/api/payments/export.csv`, `PATCH /api/payments/:id`, `POST /api/payments/:id/retry-webhook`, device mutations, script mutations, or `/ui` WebSocket with `X-API-Key` returns `403 ADMIN_ONLY`.
- `GET /api/devices/:id/config` accepts Admin JWT **or** matching phone credentials; mismatched `X-Device-Id` returns `403 FORBIDDEN`.

---

## 2. Standard Error Envelope & Status Codes

```json
{
  "error": "MACHINE_READABLE_CODE",
  "message": "Short human-readable explanation"
}
```

| HTTP | Code | Meaning |
| :--- | :--- | :--- |
| `400` | `INVALID_AMOUNT` | Must be a positive decimal with **≤ 2 decimal places** (`M4`) |
| `400` | `INVALID_SENDER_SUFFIX` | `sender_suffix` must be ≥ 4 chars when `trx_id` is omitted (`M3`) |
| `400` | `REJECT_UNDERPAID` / `REJECT_OVERPAID` | Below required amount, or above when `exact_amount: true` (`M3`) |
| `400` | `REJECT_DEBIT` | Outgoing/debit SMS cannot be claimed as an incoming payment (`C2`) |
| `400` | `INVALID_REGEX` / `UNSAFE_REGEX` / `INVALID_WEBHOOK_URL` | Rule validation or ReDoS / SSRF rejection (`H2`, `M11`) |
| `401` | `UNAUTHORIZED` | Missing/invalid JWT, API key, or device token |
| `403` | `ADMIN_ONLY` / `FORBIDDEN` | Scoped API key on admin route, or cross-device ownership mismatch (`H3`, `H6`) |
| `404` | `NOT_FOUND` / `REJECT_NOT_FOUND` | Unknown execution/device/payment |
| `409` | `DUPLICATE_BURST` | Same phone + USSD + steps triggered within 3s (`allow_duplicate: true` overrides) |
| `409` | `IDEMPOTENCY_KEY_MISMATCH` / `IDEMPOTENCY_IN_PROGRESS` | `Idempotency-Key` reused with different body or concurrent duplicate in flight (`H4`) |
| `409` | `DEVICE_PAUSED` | Target device has `config.paused = true` |
| `409` | `REJECT_ALREADY_CLAIMED` / `REJECT_VOIDED` / `REJECT_AMBIGUOUS` | Payment already claimed, voided/refunded, or multiple unused matches |
| `410` | `REJECT_EXPIRED` | Exact `trx_id` exists but is older than the 48-hour claim window |
| `429` | `RATE_LIMITED` / `DEVICE_QUEUE_FULL` | Sliding-window limit hit (`Retry-After` header) or 10 queued commands per device |
| `503` | `AUTH_NOT_CONFIGURED` / `DEVICE_AUTH_NOT_CONFIGURED` / `STORAGE_NOT_CONFIGURED` | Missing required server env configuration |

---

## 3. Security & Reliability Guards

Bypassable in local test suites via `DISABLE_RATE_LIMIT=1`. Proxy forwarding headers (`X-Forwarded-For`, `X-Real-IP`) are trusted **only** when `TRUST_PROXY=1` or `VERCEL=1` (`H5`).

| Bucket | Default Limit | Scope |
| :--- | :--- | :--- |
| Login | `15` req / `60s` | Client IP |
| Verify payment | `60` req / `60s` | Client IP |
| Trigger USSD | `40` req / `60s` | Client IP |
| Device ingest / heartbeat | `180` req / `60s` | Client IP |
| WebSocket device frames | `80` frames / `10s` | Per socket |
| WebSocket USSD responses (`ws_resp:`) | `120` frames / `10s` | Per socket (separate bucket so SMS bursts never drop USSD results, `H7`) |
| UI WebSocket clients | `100` concurrent sockets | Global cap |

Key hardening guarantees:
- **SMS Sender Anti-Spoofing (`C1`)**: Every payment method carries `allowed_senders` (defaults: `bKash` → `["bKash"]`, `Nagad` → `["NAGAD", "Nagad"]`). Checked strictly on SMS ingestion (USSD responses bypass sender check).
- **Credit-Only & Debit Isolation (`C2`)**: Default bKash extractor matches incoming credits (`received|cash in|payment received`, `from`). Any rule matching a `DEBIT` transaction stores `status: "RECORDED"`, skips outbound payment webhooks, and fails `/api/verify` with `400 REJECT_DEBIT`.
- **Sensitive USSD Redaction (`H1`)**: Template variables matching `pin|mpin|tpin|epin|pass|password|secret|otp|cvv|token` (or explicit `sensitive_indices`) are replaced with `••••` immediately on WebSocket dispatch, immediately after HTTP poll claim, and in all API/WS/history outputs.
- **Atomic Idempotency (`H4`)**: `Idempotency-Key` on `POST /api/trigger` reserves atomically before dispatch with a SHA-256 payload fingerprint (`10m` TTL). Replays return `X-Idempotent-Replay: true`.
- **DB-Before-WS & Rollback (`H7`)**: Commands are persisted before WebSocket transmit and rolled back to `queued` if send fails. Reconnect draining claims 1 command at a time with rollback. Deleting a device closes its live WebSocket immediately.
- **Command & Execution Expiry (`M2`)**: Queued commands expire after `120s`; `dispatched`/`running` commands with no terminal report expire to `timeout` after `180s` (with sensitive steps scrubbed).
- **SSRF Webhook Guard (`H2`)**: Disables HTTP redirects (`manual`/`none`), performs live DNS resolution before connecting, rejects URLs containing embedded userinfo (`user:pass@`), and blocks loopback, RFC1918, CGNAT (`100.64.0.0/10`), IPv4-mapped IPv6, ULA (`fc00::/7`), link-local (`169.254.0.0/16`, `fe80::/10`), multicast, and cloud metadata endpoints.
- **CSV Formula Injection Protection (`M10`)**: Cells beginning with `=`, `+`, `-`, `@`, `\t`, or `\r` are prefixed with `'`.
- **ReDoS Guard & Sandbox Cap (`M11`)**: Rejects nested/ambiguous regex quantifiers; `/api/methods/test` caps `raw_text` at `4000` characters.

---

## 4. HTTP Endpoints

### Public / Health
- `GET /api/health` — Returns redacted status `{ ok, engine, version: "2.2.0", storage, realtime, auth_configured, device_auth_configured, timestamp }` (no env variable name disclosure, `L3`).
- `POST /api/login` — Body `{ username, password }` → `{ token, expires_in, username }`.
- `GET /api/sync` *(Admin JWT)* — Full initial dashboard snapshot (`devices`, `payments`, `scripts`, `methods`, `ussd_logs`, `sms_logs`, `device_logs`, `credentials`).

### Devices & Remote Control
- `GET /api/devices` *(Admin JWT / API Key)* — Lists devices with live telemetry, SIMs, status, transport, and config.
- `GET /api/devices/:id/config` *(Admin JWT or matching phone)* — Returns `{ device_id, config }`.
- `PUT /api/devices/:id/config` *(Admin JWT)* — Updates remote config (`version++`, clamps numeric timings, enforces `poll_active_ms <= poll_idle_ms <= poll_deep_ms`, includes `sms_sender_allowlist`).
- `POST /api/devices/:id/actions` *(Admin JWT)* — Body `{ action }` (`sync_sms`, `refresh_sims`, `wake_home`, `reconnect`, `ping`).
- `DELETE /api/devices/:id` *(Admin JWT)* — Removes device and immediately closes any active WebSocket session.

### Remote Device Config Schema
```json
{
  "version": 1,
  "updated_at": 1765000000000,
  "transport_mode": "AUTO",
  "execution_method": "AUTO",
  "default_sim_slot": -1,
  "sms_forward_enabled": true,
  "remote_debug_logs": false,
  "auto_wake_and_home": true,
  "dismiss_after_ussd": true,
  "keep_awake_on_charge": false,
  "paused": false,
  "sms_sender_allowlist": [],
  "inter_command_delay_ms": 1500,
  "poll_active_ms": 4000,
  "poll_idle_ms": 12000,
  "poll_deep_ms": 25000,
  "grace_period_ms": 2000,
  "step_cooldown_ms": 2000,
  "step_input_delay_ms": 350,
  "tier2_timeout_ms": 35000,
  "settling_delay_ms": 600
}
```

### USSD Execution & Scripts
- `POST /api/trigger` *(Admin JWT / API Key)* — Body `{ device_id, sim_slot?, ussd_code?, steps?, script_id?, variables?, sensitive_indices?, success_pattern?, allow_duplicate? }`. Supports `Idempotency-Key`. Returns `200` (`DISPATCHED`) or `202` (`QUEUED`) with redacted steps.
- `GET /api/executions/:id` *(Admin JWT / API Key)* — Returns execution record (steps redacted).
- `POST /api/executions/:id/cancel` and `DELETE /api/executions/:id` *(Admin JWT / API Key)* — Cancels a `queued` execution and redacts sensitive steps.
- `GET /api/scripts` *(Admin JWT / API Key)*; `POST /api/scripts`, `DELETE /api/scripts/:id` *(Admin JWT)* — Manage reusable USSD scripts (`{{VAR}}` templates + optional `success_pattern` regex).

### Payments & Extraction Rules
- `GET /api/payments` *(Admin JWT / API Key; `raw_log` stripped for API keys)* — Supports query params `status` (`UNUSED|CLAIMED|RECORDED|VOID|REFUNDED|EXPIRED`), `method`, `q`, `limit` (`1..500`), `offset` (`M12`).
- `GET /api/payments/export.csv` *(Admin JWT)* — Formula-safe RFC-4180 CSV export honoring the same filter params (`M10`).
- `PATCH /api/payments/:id` *(Admin JWT)* — Manual status override `{ status: "UNUSED"|"CLAIMED"|"VOID"|"REFUNDED", note? }`. Broadcasts `PAYMENT_DETECTED`.
- `POST /api/payments/:id/retry-webhook` *(Admin JWT, Node.js engine)* — Re-dispatches outbound webhook for a captured payment.
- `POST /api/verify` *(Admin JWT / API Key)* — Atomic claim `{ trx_id?, sender_suffix?, method?, order_id?, exact_amount?, amount }`. Returns `{ status: "SUCCESS", replayed, overpaid_minor, payment }` (`X-Idempotent-Replay: true` when replayed by `order_id`). Broadcasts `PAYMENT_DETECTED` (`L5`).
- `GET /api/methods`, `POST /api/methods`, `DELETE /api/methods/:identifier` *(Admin JWT)* — Manage payment rules (`allowed_senders`, `extractors`, `webhook_url`, `active`).
- `POST /api/methods/test` *(Admin JWT)* — Dry-run regex + sender whitelist check `{ raw_text, sms_sender?, allowed_senders?, extractors }`.

### Feeds, Audit & Credentials *(Admin JWT)*
- `GET /api/ussd/history` — Recent USSD execution results.
- `GET /api/sms` — Recent captured SMS messages (includes `sim_slot` when reported).
- `GET /api/device/logs` — Recent diagnostic logs.
- `GET /api/audit` *(Node.js engine)* — Administrative audit log (`actor`, `role`, `action`, `target`, `detail`, `ip`, `timestamp`).
- `GET /api/credentials` — Returns configured API key and security flags.

### Device HTTP Transport *(Android Phone — `X-Device-Token` / `Authorization: Bearer` + `X-Device-Id`)*
- `POST /api/device/heartbeat` — Telemetry + piggybacked remote `config` (when stale) & pending `actions`.
- `GET /api/ussd/pending` — Atomically claims queued, non-expired commands (FIFO; scrubs sensitive step indices after claim).
- `POST /api/ussd/response` — Reports execution update. Enforces existence (`404`), device ownership (`403`), terminal-state idempotency (`200 { ignored: true }`), and `success_pattern` evaluation (`H6`, `M8`).
- `POST /api/device/sms` — Single SMS or `{ messages: [...] }` batch (`sender`, `body`, `timestamp`, `sim_slot?`).
- `POST /api/device/logs` — Optional diagnostic line/batch.

---

## 5. WebSocket Protocol (Self-Hosted / VPS)

- **Phone Socket**: `ws(s)://<host>/ws?device_id=<id>&token=<device_token>` (or `X-Device-Token` / `Authorization: Bearer` + `X-Device-Id` headers)
  - **Phone → Server**: `DEVICE_INFO`, `HEARTBEAT`, `DEVICE_SMS`, `DEVICE_SMS_BATCH`, `DEVICE_LOG`, `USSD_RESPONSE`
  - **Server → Phone**: Direct execution JSON (`{ execution_id, ussd_code, steps, sim_slot?, expires_at }`), `CONFIG_UPDATE`, `DEVICE_ACTION`
- **Dashboard Socket**: `ws(s)://<host>/ui?token=<admin_jwt>` *(Admin JWT only; max 100 clients)*
  - Pushes real-time events: `DEVICE_STATUS`, `DEVICE_SIMS`, `DEVICE_CONFIG_UPDATED`, `DEVICE_REMOVED`, `COMMAND_DISPATCHED`, `USSD_RESULT`, `PAYMENT_DETECTED`, `DEVICE_SMS`, `DEVICE_LOG`.
  - Dashboard re-syncs automatically on WS reconnect, browser `online`, and tab foreground, and re-probes WS every `5m` if fallen back to HTTP polling (`M7`).

---

## 6. Outbound Payment Webhooks & Ops Alerts

For `CREDIT` payments (`status: "UNUSED"`), when `webhook_url` is set, the backend sends `POST <webhook_url>` with:
- `Content-Type: application/json`
- `X-Gateway-Event: payment.captured`
- `X-Gateway-Delivery-Id: <uuid>` (idempotency key preserved across the automatic retry, `L4`)
- `X-Gateway-Signature: sha256=<hex>` (HMAC-SHA256 of raw JSON body when `WEBHOOK_SECRET` is configured)

Transient network/5xx errors retry once with backoff. `DEBIT` (`RECORDED`) payments never trigger `payment.captured`. On Node.js, optional `ALERT_WEBHOOK_URL` sends operational alerts (high battery temp, offline phone).

---

## 7. Quick-Pair Deep Link (`epa://setup`)

```text
epa://setup?url=https%3A%2F%2Fgateway.example.com&id=phone-1&token=secret
```

Rendered as an inline SVG QR code inside **Phones → Pair**. The Android app displays an explicit confirmation dialog showing server URL, device ID, and token replacement before saving (`C4`).
