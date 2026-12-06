# EPA Gateway Protocol Specification (`v2.1`)

Unified wire contract implemented across **Node.js 26** (`backends/node/` + `api/index.js`), **Go 1.22** (`backends/go/`), **Rust** (`backends/rust/`), the **Android Agent** (`android/`), and the **Web PWA** (`dashboard/`).

---

## 1. Authentication

| Caller | Accepted Header / Credential | Env Variable |
| :--- | :--- | :--- |
| **Dashboard Operator** | `Authorization: Bearer <jwt>` (HS256, obtained from `POST /api/login`) | `ADMIN_USERNAME`, `ADMIN_PASSWORD`, `JWT_SECRET` |
| **External Server / Merchant** | `X-API-Key: <key>` | `API_KEY` |
| **Android Phone** | `Authorization: Bearer <token>` (or `X-Device-Token: <token>`, `?token=<token>` on WS) + `X-Device-Id: <id>` | `DEVICE_TOKEN` / `DEVICE_TOKENS` (empty = open dev mode) |

- All secrets are compared using constant-time equality.
- `GET /api/devices/:id/config` accepts either admin credentials (`JWT` / `X-API-Key`) **or** a matching phone (`X-Device-Token` + `X-Device-Id: <id>`); mismatched `X-Device-Id` returns `403 FORBIDDEN`.

---

## 2. Standard Error Envelope & Status Codes

```json
{
  "error": "Short human-readable message",
  "code": "MACHINE_READABLE_CODE"
}
```

| HTTP | Code | Meaning |
| :--- | :--- | :--- |
| `400` | `INVALID_AMOUNT` / `REJECT_UNDERPAID` / `REJECT_AMBIGUOUS` / `INVALID_REGEX` / `INVALID_WEBHOOK_URL` | Input rejected |
| `401` | `UNAUTHORIZED` | Missing/invalid JWT, API key, or device token |
| `403` | `FORBIDDEN` | Authenticated device requested another device's config |
| `404` | `NOT_FOUND` / `REJECT_NOT_FOUND` | Record or unmatched payment missing |
| `409` | `DUPLICATE_BURST` | Same phone + USSD + steps triggered within 3s (bypass with `"allow_duplicate": true`) |
| `409` | `DEVICE_PAUSED` | Target device has `config.paused = true` |
| `409` | `REJECT_ALREADY_CLAIMED` | Exact `trx_id` already claimed (or lost atomic race) |
| `409` | `REJECT_AMBIGUOUS` | Multiple unused payments matched (provide `trx_id` or `sender_suffix`) |
| `410` | `REJECT_EXPIRED` | Exact `trx_id` exists but is older than 48 hours (`EXPIRED`) |
| `429` | `RATE_LIMITED` | Sliding-window limit hit (includes `Retry-After` header) |
| `429` | `DEVICE_QUEUE_FULL` | Device already has `10` queued commands waiting |
| `503` | `STORAGE_NOT_CONFIGURED` | Vercel serverless started without Postgres or MongoDB URI |

---

## 3. Rate Limits & Anti-Spam Guards

Bypassable in local test suites via `DISABLE_RATE_LIMIT=1`.

| Bucket | Default Limit | Scope |
| :--- | :--- | :--- |
| Login | `15` req / `60s` | Client IP |
| Verify payment | `60` req / `60s` | Client IP |
| Trigger USSD | `40` req / `60s` | Client IP |
| Device ingest / heartbeat | `180` req / `60s` | Client IP |
| WebSocket frames | `80` frames / `10s` | Per socket connection |

Additional reliability guards:
- **Idempotency**: Pass `Idempotency-Key: <unique-key>` on `POST /api/trigger` (10-minute TTL). Replays return the original response with header `X-Idempotent-Replay: true` without dispatching a second USSD.
- **Duplicate Burst Guard**: Identical `(device_id, sim_slot, ussd_code, steps)` within `3s` returns `409 DUPLICATE_BURST` unless `allow_duplicate: true`.
- **Queue Cap & Expiry**: Max `10` pending queued commands per device; max `15` menu steps; every command includes `expires_at` (`120s` TTL). Expired commands are automatically transitioned to `expired` on poll/read and skipped by the Android agent.
- **Cancel Queued Command**: `POST /api/executions/:id/cancel` or `DELETE /api/executions/:id` cancels a `queued` command before the phone claims it.
- **SSRF Webhook Guard**: Cloud metadata endpoints (`169.254.169.254`, `metadata.google.internal`, `169.254.170.2`, `fd00:ec2::254`) are **always** blocked. Loopback/private RFC1918 ranges are blocked unless `ALLOW_LOCAL_WEBHOOKS=1` (or `NODE_ENV=test`).
- **ReDoS Guard (Node)**: Rejects nested-quantifier regex patterns in payment rules before evaluation.

---

## 4. HTTP Endpoints

### Public / Health
- `GET /api/health` — Returns `{ ok, engine, version: "2.1.0", storage, realtime, auth_configured, uptime_sec, devices_online }`.
- `POST /api/login` — Body `{ username, password }` → `{ token, expires_in, user }`.
- `GET /api/sync` *(Admin)* — Full initial dashboard snapshot (`devices`, `payments`, `scripts`, `methods`, `ussd_logs`, `sms_logs`, `device_logs`, `credentials`, `meta`).

### Devices & Remote Control (Admin unless noted)
- `GET /api/devices` — Lists devices with live telemetry, SIM slots, online status, transport (`websocket` | `http_poll`), and current `config`.
- `GET /api/devices/:id/config` — Returns `{ device_id, config }` (Admin **or** matching device token).
- `PUT /api/devices/:id/config` — Updates remote device config, increments `version`, clamps all numeric fields, enforces `poll_active_ms <= poll_idle_ms <= poll_deep_ms`, pushes `{ type: "CONFIG_UPDATE", config }` over WebSocket if live or returns `delivery: "next_heartbeat"`.
- `POST /api/devices/:id/actions` — Body `{ action }` where `action` is one of `sync_sms`, `refresh_sims`, `wake_home`, `reconnect`, `ping` (`120s` TTL; WS push `DEVICE_ACTION` or drained on next heartbeat).
- `DELETE /api/devices/:id` — Removes device metadata.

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
- `transport_mode`: `AUTO` | `WEBSOCKET` | `HTTP_POLL`
- `execution_method`: `AUTO` | `ACCESSIBILITY` | `TELEPHONY`
- `default_sim_slot`: `-1` (auto) or `0..3`

### USSD Execution & Scripts (Admin / API Key)
- `POST /api/trigger` — Body `{ device_id, sim_slot?, ussd_code?, steps?, script_id?, variables?, allow_duplicate? }`. Supports `Idempotency-Key` header. Returns `200` (`DISPATCHED` via WebSocket) or `202` (`QUEUED` for HTTP poll) with `{ execution_id, status, delivery, expires_at, payload }`.
- `GET /api/executions/:id` — Returns execution record (`queued` | `dispatched` | `running` | `completed` | `failed` | `timeout` | `cancelled` | `expired`).
- `POST /api/executions/:id/cancel` and `DELETE /api/executions/:id` — Cancels a `queued` execution.
- `GET /api/scripts`, `POST /api/scripts`, `DELETE /api/scripts/:id` — Manage reusable USSD scripts supporting `{{VAR}}` template substitution.

### Payments & Extraction Rules (Admin / API Key)
- `GET /api/payments` — Lists captured payments (`UNUSED`, `CLAIMED`, `EXPIRED`).
- `POST /api/verify` — Atomic payment claim. Body `{ trx_id?, sender_suffix?, method?, amount }`. Exact integer `amount_minor` math (no floating-point drift). At least `trx_id` or `sender_suffix` is required.
- `GET /api/methods`, `POST /api/methods`, `DELETE /api/methods/:identifier` — Manage payment SMS/USSD regex rules and optional webhook URL.
- `POST /api/methods/test` — Dry-run regex test `{ raw_text, extractors }`.

### Feeds & Credentials (Admin)
- `GET /api/ussd/history` — Recent USSD execution results.
- `GET /api/sms` — Recent captured SMS messages.
- `GET /api/device/logs` — Recent remote diagnostic logs.
- `GET /api/credentials` — Returns configured API key info and auth/webhook flags.

### Device HTTP Transport (Android Phone — `Authorization: Bearer <token>` + `X-Device-Id`)
Used automatically on Vercel serverless or whenever WebSocket is unavailable:
- `POST /api/device/heartbeat` — Reports telemetry (`device_id`, `model`, `app_version`, `battery_level`, `is_charging`, `battery_temp_c`, `signal_level`, `is_screen_on`, `is_locked`, `is_device_secure`, `queue_size`, `config_version`, `sims`).
  Returns:
  ```json
  {
    "ok": true,
    "device_id": "phone-1",
    "server_time": 1765000000000,
    "config_version": 3,
    "config": { "...included only when client config_version < server..." },
    "actions": [{ "id": "act_...", "action": "wake_home", "created_at": 1765000000000 }]
  }
  ```
- `GET /api/ussd/pending` — Atomically claims queued, non-expired commands (FIFO; `FOR UPDATE SKIP LOCKED` in Postgres).
- `POST /api/ussd/response` — Reports execution status and final USSD response.
- `POST /api/device/sms` — Submits single SMS or `{ messages: [...] }` batch (`sender`, `body`, `timestamp`, `device_id`, `sim_slot`).
- `POST /api/device/logs` — Optional diagnostic line/batch (when `remote_debug_logs` is enabled).

---

## 5. WebSocket Protocol (Self-Hosted / VPS)

- **Phone Socket**: `ws(s)://<host>/ws?device_id=<id>&token=<device_token>` (or `Authorization: Bearer <token>` + `X-Device-Id: <id>` headers)
  - **Phone → Server**: `DEVICE_INFO`, `HEARTBEAT`, `DEVICE_SMS`, `DEVICE_SMS_BATCH`, `DEVICE_LOG`, `USSD_RESPONSE` (and legacy `{ execution_id, status, response }`)
  - **Server → Phone**: Direct execution JSON (`{ execution_id, ussd_code, steps, sim_slot?, expires_at }`), `CONFIG_UPDATE` (`{ type, config }`), `DEVICE_ACTION` (`{ type, action, timestamp }`)
- **Dashboard Socket**: `ws(s)://<host>/ui?token=<jwt>`
  - Pushes real-time events (`DEVICE_STATUS`, `DEVICE_SIMS`, `DEVICE_CONFIG_UPDATED`, `DEVICE_REMOVED`, `USSD_RESULT`, `PAYMENT`, `DEVICE_SMS`, `DEVICE_LOG`).
  - Dashboard automatically falls back to `6s` HTTP polling on serverless hosts where WebSocket is absent.

---

## 6. Outbound Payment Webhooks

When a payment method has a `webhook_url`, the backend sends `POST <webhook_url>` with:
- `Content-Type: application/json`
- `X-Gateway-Event: payment.captured`
- `X-Gateway-Delivery-Id: <uuid>` (safe for consumer deduplication)
- `X-Gateway-Signature: sha256=<hex>` (HMAC-SHA256 of raw JSON body when `WEBHOOK_SECRET` is configured)

On Vercel serverless (`api/index.js`), webhook delivery is awaited with a `4s` timeout before returning from the SMS ingest function so the runtime never terminates the request mid-flight.

---

## 7. Quick-Pair Deep Link (`epa://setup`)

```text
epa://setup?url=https%3A%2F%2Fgateway.example.com&id=phone-1&token=secret
```

Supported directly by Android intent filter and 1-tap clipboard paste in the Android app.
