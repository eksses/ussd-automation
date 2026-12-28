# EPA Payment Gateway — Complete Integration Guide

This single document explains everything needed to use the EPA payment gateway from your
mobile app or website: what it does, how a payment is verified, every API endpoint with
request and response examples, webhooks, errors, security, and a ready-to-use AI prompt.

> Placeholders used in this guide:
> - `https://your-gateway.example.com` — your deployed gateway URL
> - `YOUR_API_KEY` — your merchant API key (the `API_KEY` environment variable)
> - `YOUR_WEBHOOK_SECRET` — the `WEBHOOK_SECRET` environment variable
> - `ORDER-1001` — your own order or reference ID
>
> Never put real keys in a mobile app or in browser JavaScript. See [Security](#16-security-checklist).

---

## Table of contents

1. [What the gateway does](#1-what-the-gateway-does)
2. [How it works end to end](#2-how-it-works-end-to-end)
3. [Core concepts](#3-core-concepts)
4. [Base URL, authentication and roles](#4-base-url-authentication-and-roles)
5. [Quick start (5 minutes)](#5-quick-start-5-minutes)
6. [Payment flow for your mobile app or website](#6-payment-flow-for-your-mobile-app-or-website)
7. [Merchant API reference](#7-merchant-api-reference)
8. [Admin API reference](#8-admin-api-reference)
9. [Device API reference (phones)](#9-device-api-reference-phones)
10. [Webhooks](#10-webhooks)
11. [Payment status lifecycle](#11-payment-status-lifecycle)
12. [Idempotency and duplicate protection](#12-idempotency-and-duplicate-protection)
13. [Error reference](#13-error-reference)
14. [Client code examples](#14-client-code-examples)
15. [Testing and troubleshooting](#15-testing-and-troubleshooting)
16. [Security checklist](#16-security-checklist)
17. [Server configuration reference](#17-server-configuration-reference)
18. [AI prompt: build the integration for me](#18-ai-prompt-build-the-integration-for-me)

---

## 1. What the gateway does

The gateway lets you accept mobile-money payments (for example bKash in Bangladesh) **without a
merchant API from the provider**. It works like this:

- An Android phone with a local SIM receives the provider's confirmation SMS.
- The phone forwards the SMS to the gateway. The gateway extracts the **TrxID, amount, sender
  and balance** using rules you define.
- Your app or website asks the gateway: "Did customer X send amount Y with TrxID Z?"
  The gateway answers **once** and marks that payment as **claimed**, so it can never be used
  for a second order.
- The phone can also run USSD menus (for example "Send Money") on request from your backend.

Main capabilities:

| Capability | What it gives you |
| --- | --- |
| Payment verification | `POST /api/verify` matches TrxID / sender suffix + amount and claims the payment atomically |
| Payment history | `GET /api/payments` lists and searches incoming payments |
| Webhooks | Signed `payment.captured` events when a new incoming payment arrives |
| Duplicate protection | The same SMS or TrxID is stored and credited only once |
| Offline safety | Phones keep SMS in a durable outbox and resend them when the server is back |
| USSD automation | `POST /api/trigger` runs USSD steps on a phone and reports the result |
| Live status | Device heartbeat, execution status, and alerts when a phone goes silent |

---

## 2. How it works end to end

```
 Customer                 Your app / website              EPA Gateway                 Phone (SIM)
    |                            |                             |                           |
    | 1. Chooses product         |                             |                           |
    |--------------------------->|                             |                           |
    |                            | 2. Creates order ORDER-1001 |                           |
    |                            |    shows merchant number    |                           |
    | 3. Sends money via bKash   |                             |                           |
    |--------------------------------------------------------------------------------------->|
    |                            |                             | 4. SMS received           |
    |                            |                             |<--------------------------|
    |                            |                             |  parsed, stored, deduped  |
    | 5. Enters TrxID            |                             |                           |
    |--------------------------->|                             |                           |
    |                            | 6. POST /api/verify         |                           |
    |                            |    trx_id, amount, order_id |                           |
    |                            |---------------------------->|                           |
    |                            | 7. SUCCESS, claimed         |                           |
    |                            |<----------------------------|                           |
    | 8. Order fulfilled         |                             |                           |
    |<---------------------------|                             |                           |
```

Optional: instead of polling `/api/verify`, subscribe to the `payment.captured` **webhook** (see
[Webhooks](#10-webhooks)) and mark the order paid when the event arrives. Use both: webhook for
speed, verify for the final claim.

---

## 3. Core concepts

| Term | Meaning |
| --- | --- |
| **Payment** | An incoming (CREDIT) transaction parsed from an SMS. Has a TrxID, amount, sender and status. |
| **TrxID** | The provider's unique transaction ID. The gateway deduplicates on `method + TrxID`. |
| **Method** | A payment provider profile, such as `bkash`. Holds the extraction rules and allowed SMS senders. |
| **Extractor** | A regex rule that pulls one field (`trx_id`, `amount`, `sender`, `balance`, `fee`) out of an SMS. |
| **Allowed senders** | The SMS sender names a method accepts (for example `bKash`). Protects against spoofed SMS. |
| **Claim** | Marking a payment as used by one order. A claimed payment cannot be claimed again. |
| **Category** | `CREDIT` (money in) or `DEBIT` (money out). Only CREDIT can be claimed. |
| **Device** | An Android phone identified by `device_id`, authenticated with a device token. |
| **Execution** | One USSD run started with `POST /api/trigger`. Has an `execution_id` you can poll. |
| **Script** | A saved, reusable USSD sequence with optional `{{VARIABLES}}`. |

Payment claim window: **48 hours** from the SMS time. Older UNUSED payments show status `EXPIRED`
and cannot be claimed.

---

## 4. Base URL, authentication and roles

### Base URL

```
https://your-gateway.example.com
```

All endpoints live under `/api/...`. Send and receive JSON (`Content-Type: application/json`).

### Authentication methods

| Who | How to send credentials | Can call |
| --- | --- | --- |
| **Merchant (your backend or app server)** | Header `X-API-Key: YOUR_API_KEY` | `POST /api/verify`, `POST /api/trigger`, `GET /api/executions/:id`, `POST /api/executions/:id/cancel`, `GET /api/payments`, `GET /api/scripts`, `GET /api/devices` |
| **Admin (operator dashboard)** | `Authorization: Bearer <JWT>` from `POST /api/login` | Everything, including methods, device config, audit, webhooks retry |
| **Device (Android phone)** | Headers `X-Device-Id` and `X-Device-Token` (or `Authorization: Bearer <token>`) | `/api/device/*`, `/api/ussd/pending`, `/api/ussd/response` |

Rules:

- A merchant key is **scoped**. Admin-only routes return `403 ADMIN_ONLY` if called with it.
- Keep the merchant key on **your server**, never in a mobile app bundle or public JavaScript.
- Use the **merchant key only from your backend**. If your mobile app must verify payments
  directly, send the request through your own backend, which holds the key.

### Rate limits (per minute, per client)

| Endpoint group | Limit |
| --- | --- |
| `POST /api/login` | 15 |
| `POST /api/verify` | 60 |
| `POST /api/trigger` | 40 |
| Device endpoints | Not covered by the table above; see server configuration |

When limited you receive `429 Too Many Requests`. Back off and retry after a few seconds.

---

## 5. Quick start (5 minutes)

### Step 1 — Check the gateway is up

```bash
curl https://your-gateway.example.com/api/health
```

Response:

```json
{
  "ok": true,
  "engine": "node",
  "version": "2.2.0",
  "realtime": "websocket",
  "storage": "postgres",
  "auth_configured": true,
  "device_auth_configured": true,
  "timestamp": 1798372800000
}
```

`ok: true` means the server is configured and has storage.

### Step 2 — Confirm your merchant key works

```bash
curl -H "X-API-Key: YOUR_API_KEY" \
  "https://your-gateway.example.com/api/payments?limit=5"
```

Response (an array; `raw_log` is removed for merchant keys):

```json
[
  {
    "id": "pay_7c1f2a9d0b3e",
    "internal_id": "pay_7c1f2a9d0b3e",
    "trx_id": "BCD7K2M9PQ",
    "amount": "500.00",
    "amount_minor": 50000,
    "sender": "017XXXXXXXX",
    "category": "CREDIT",
    "method": "bkash",
    "status": "UNUSED",
    "device_id": "phone-1",
    "sim_slot": 0,
    "sms_sender": "bKash",
    "timestamp": 1798372500000,
    "claimed_at": null,
    "claimed_reference": null,
    "note": null,
    "fee": "0.00",
    "balance": "1250.75",
    "webhook_status": null,
    "webhook_http_status": null
  }
]
```

### Step 3 — Verify a payment for an order

```bash
curl -X POST https://your-gateway.example.com/api/verify \
  -H "X-API-Key: YOUR_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "trx_id": "BCD7K2M9PQ",
    "amount": "500.00",
    "method": "bkash",
    "order_id": "ORDER-1001"
  }'
```

Response (`200`):

```json
{
  "status": "SUCCESS",
  "replayed": false,
  "overpaid_minor": 0,
  "payment": {
    "id": "pay_7c1f2a9d0b3e",
    "internal_id": "pay_7c1f2a9d0b3e",
    "trx_id": "BCD7K2M9PQ",
    "amount": "500.00",
    "amount_minor": 50000,
    "sender": "017XXXXXXXX",
    "category": "CREDIT",
    "method": "bkash",
    "status": "CLAIMED",
    "device_id": "phone-1",
    "sim_slot": 0,
    "sms_sender": "bKash",
    "timestamp": 1798372500000,
    "claimed_at": 1798372620000,
    "claimed_reference": "ORDER-1001",
    "note": null,
    "fee": "0.00",
    "balance": "1250.75",
    "webhook_status": null,
    "webhook_http_status": null
  }
}
```

Mark `ORDER-1001` as paid in your system. Done.

---

## 6. Payment flow for your mobile app or website

### 6.1 Recommended flow

1. **Create an order** in your own database: `order_id`, product, `amount`, status `PENDING_PAYMENT`.
2. **Show payment instructions**: your receiving number, the exact amount, and the reference the
   customer should write if the provider allows a reference.
3. **Collect the TrxID** from the customer. Ask for the **TrxID** (and optionally the sender's
   last digits). Validate the format in your app: a non-empty alphanumeric string.
4. **Call your backend**, which calls `POST /api/verify` with `X-API-Key`.
5. **Handle the result**:
   - `status: "SUCCESS"` → mark order `PAID`. If `overpaid_minor > 0`, decide what to do (refund,
     credit, or accept).
   - `REJECT_UNDERPAID` (400) → ask the customer to pay the difference, or show an error.
   - `REJECT_NOT_FOUND` (404) → payment SMS not received yet. Show "Checking payment…" and retry
     for up to 2–3 minutes, then ask the customer to contact support.
   - `REJECT_ALREADY_CLAIMED` (409) → this TrxID belongs to another order. Show an error.
   - Network error → retry with the **same** request (it is idempotent, see section 12).
6. Optional: subscribe to `payment.captured` webhooks to mark orders paid automatically.

### 6.2 Verifying from a website (backend required)

Never call the gateway from browser JavaScript with your merchant key. Your website calls **your
own** backend endpoint, which calls the gateway:

```
Browser  ──POST /checkout/verify──▶  Your backend  ──POST /api/verify (X-API-Key)──▶  EPA Gateway
```

### 6.3 Verifying from a mobile app (backend required)

Same pattern as the website. Your mobile app calls `https://api.yourshop.com/checkout/verify`
with the customer's session token. Your backend holds `YOUR_API_KEY`.

### 6.4 Checking a payment without claiming it

The gateway currently has no read-only "check" endpoint. Use `GET /api/payments?q=TRXID` with a
merchant key to see whether a payment exists and what its status is. It does **not** claim the
payment. Use `POST /api/verify` only when you are ready to claim.

```bash
curl -H "X-API-Key: YOUR_API_KEY" \
  "https://your-gateway.example.com/api/payments?q=BCD7K2M9PQ"
```

### 6.5 Amount rules

- `amount` is a string with up to 2 decimals, for example `"500"`, `"500.5"`, `"500.00"`.
- The payment must be **at least** the required amount (`REJECT_UNDERPAID` otherwise).
- If you set `"exact_amount": true`, an overpayment is rejected (`REJECT_OVERPAID`).
- Amounts are compared in minor units (paisa): `500.00` → `50000`.

---

## 7. Merchant API reference

All merchant endpoints accept `X-API-Key`. Admin JWT also works.

### 7.1 `GET /api/health`

- **Auth:** none
- **Purpose:** check the server is configured.

Response `200`:

```json
{
  "ok": true,
  "engine": "node",
  "version": "2.2.0",
  "realtime": "websocket",
  "storage": "postgres",
  "auth_configured": true,
  "device_auth_configured": true,
  "timestamp": 1798372800000
}
```

### 7.2 `POST /api/verify` — verify and claim a payment

- **Auth:** `X-API-Key` or admin JWT
- **Purpose:** find an UNUSED incoming payment matching the TrxID (or sender suffix), check the
  amount, and claim it for `order_id` atomically. Only one order can claim a payment.

**Request body**

| Field | Type | Required | Notes |
| --- | --- | --- | --- |
| `trx_id` | string | Yes, unless `sender_suffix` is given | Provider TrxID. Case-insensitive. |
| `sender_suffix` | string | Only if `trx_id` is omitted | At least 4 characters, last digits of sender number. |
| `amount` | string | **Yes** | Required amount, for example `"500.00"`. |
| `method` | string | No | Method identifier, for example `"bkash"`. Narrows the search. |
| `order_id` | string | Recommended | Your order reference, up to 128 chars. Stored as `claimed_reference`. |
| `reference` | string | No | Alias of `order_id`. |
| `exact_amount` | boolean | No | `true` rejects overpayments. Default `false`. |

**Request example**

```json
{
  "trx_id": "BCD7K2M9PQ",
  "amount": "500.00",
  "method": "bkash",
  "order_id": "ORDER-1001",
  "exact_amount": false
}
```

**Success — `200`**

The webhook is sent after the claim, so `webhook_status` may be `null` in this response and fill in later (`delivered` or `failed`).

```json
{
  "status": "SUCCESS",
  "replayed": false,
  "overpaid_minor": 0,
  "payment": {
    "id": "pay_7c1f2a9d0b3e",
    "internal_id": "pay_7c1f2a9d0b3e",
    "trx_id": "BCD7K2M9PQ",
    "amount": "500.00",
    "amount_minor": 50000,
    "sender": "017XXXXXXXX",
    "category": "CREDIT",
    "method": "bkash",
    "status": "CLAIMED",
    "device_id": "phone-1",
    "sim_slot": 0,
    "sms_sender": "bKash",
    "timestamp": 1798372500000,
    "claimed_at": 1798372620000,
    "claimed_reference": "ORDER-1001",
    "note": null,
    "fee": "0.00",
    "balance": "1250.75",
    "webhook_status": null,
    "webhook_http_status": null
  }
}
```

**Replay — same TrxID and same `order_id` again — `200`**

Returns the same payment with `replayed: true`. (The HTTP header `X-Idempotent-Replay: true` is also set on replays.)
This is safe to retry after a timeout.

```json
{
  "status": "SUCCESS",
  "replayed": true,
  "overpaid_minor": 0,
  "payment": { "...": "same payment object" }
}
```

**Error — `400`, `404`, `409`, `410`**

```json
{
  "status": "FAILED",
  "error": "REJECT_UNDERPAID",
  "message": "Received 400.00 but required 500.00."
}
```

Possible `error` values are listed in [Error reference](#13-error-reference).

**Validation errors — `400`**

```json
{
  "status": "FAILED",
  "error": "INVALID_AMOUNT",
  "message": "Amount must be a positive number with up to 2 decimal places (e.g. \"500.00\")."
}
```

```json
{
  "status": "FAILED",
  "error": "REJECT_AMBIGUOUS",
  "message": "Provide trx_id or sender_suffix to verify a payment."
}
```

**Rate limit** — `60` per minute per client.

**Audit:** every successful, non-replayed claim is recorded as `payment.verify` in the audit log.

### 7.3 `GET /api/payments` — list payments

- **Auth:** `X-API-Key` or admin JWT
- **Query parameters**

| Param | Example | Notes |
| --- | --- | --- |
| `status` | `UNUSED` | `ALL`, `UNUSED`, `CLAIMED`, `RECORDED`, `VOID`, `REFUNDED`, `EXPIRED` |
| `method` | `bkash` | Method identifier |
| `q` | `BCD7K2M9PQ` | Searches TrxID, sender, method, amount, reference |
| `limit` | `50` | 1–500, default 200 |
| `offset` | `0` | For paging, up to 100000 |

**Request**

```bash
curl -H "X-API-Key: YOUR_API_KEY" \
  "https://your-gateway.example.com/api/payments?status=UNUSED&method=bkash&limit=20"
```

**Response `200`** — array of payment objects (shape shown in section 5, Step 2). Merchant keys
never receive `raw_log`.

### 7.4 `GET /api/payments/export.csv` — admin only

Download all payments as CSV. Requires admin JWT. Returns `text/csv`.

```bash
curl -H "Authorization: Bearer ADMIN_JWT" \
  -o payments.csv "https://your-gateway.example.com/api/payments/export.csv"
```

### 7.5 `POST /api/trigger` — run a USSD command on a phone

- **Auth:** `X-API-Key` or admin JWT
- **Purpose:** ask a phone to dial a USSD code and optionally send steps (for example a
  mobile-recharge or balance flow). The phone runs it and reports the result.
- **Idempotency:** send the header `Idempotency-Key` (or body `idempotency_key`). Reusing a key
  returns the original response and sets the header `X-Idempotent-Replay: true`. Concurrent duplicates return `409`.

**Request body**

| Field | Type | Notes |
| --- | --- | --- |
| `device_id` | string | **Required.** The phone to run on. |
| `ussd_code` | string | For example `*222#`. Required unless `script_id` is set. |
| `steps` | string[] | Up to 15 values typed in order, for example `["1", "01XXXXXXXXX", "500"]`. |
| `script_id` | string | Use a saved script instead of `ussd_code`/`steps`. |
| `variables` | object | Replaces `{{NAME}}` placeholders in a script, for example `{"AMOUNT":"500"}`. |
| `sensitive_indices` | number[] | Step positions that hold secrets (PINs). They are masked in logs. |
| `success_pattern` | string | Text that marks success in the USSD reply (max 128 chars). |
| `sim_slot` | number | `0` = SIM 1, `1` = SIM 2. |
| `timeout` | number | Milliseconds, clamped to 3000–120000. Default 30000. |
| `idempotency_key` | string | Same as the header. |

**Request example**

```bash
curl -X POST https://your-gateway.example.com/api/trigger \
  -H "X-API-Key: YOUR_API_KEY" \
  -H "Idempotency-Key: order-1001-recharge-1" \
  -H "Content-Type: application/json" \
  -d '{
    "device_id": "phone-1",
    "ussd_code": "*222#",
    "steps": ["1", "01XXXXXXXXX", "100"],
    "sensitive_indices": [],
    "success_pattern": "successful",
    "sim_slot": 0
  }'
```

**Response — `202` (phone is offline, command queued)**

```json
{
  "success": true,
  "status": "QUEUED",
  "delivery": "http_poll",
  "execution_id": "exec_4b9e1c2a7f10",
  "expires_at": 1798372860000
}
```

**Response — `200` (phone online, sent live over WebSocket)**

```json
{
  "success": true,
  "status": "DISPATCHED",
  "delivery": "websocket",
  "execution_id": "exec_4b9e1c2a7f10",
  "expires_at": 1798372860000
}
```

Secrets are always masked in this response.

**Errors**

```json
{ "error": "MISSING_DEVICE_ID", "message": "device_id is required." }
```

```json
{ "error": "TOO_MANY_STEPS", "message": "Maximum 15 interactive steps allowed." }
```

```json
{ "error": "SCRIPT_NOT_FOUND", "message": "Script \"abc\" not found." }
```

**Rate limit:** `40` per minute per client.

### 7.6 `GET /api/executions/:id` — read a USSD execution

Poll this after `POST /api/trigger` until the status is terminal.

```bash
curl -H "X-API-Key: YOUR_API_KEY" \
  https://your-gateway.example.com/api/executions/exec_4b9e1c2a7f10
```

Terminal statuses: `success`, `success_forced`, `failed`, `error`, `timeout`, `cancelled`.
Poll every 2–3 seconds and stop when the status is terminal. Use a 2-minute maximum.

Not found — `404`:

```json
{ "error": "NOT_FOUND", "message": "Execution not found." }
```

### 7.7 `POST /api/executions/:id/cancel`

Cancels a queued or running execution.

```bash
curl -X POST -H "X-API-Key: YOUR_API_KEY" \
  https://your-gateway.example.com/api/executions/exec_4b9e1c2a7f10/cancel
```

Not cancellable — `409`:

```json
{ "error": "NOT_CANCELLABLE", "currentStatus": "success" }
```

### 7.8 `POST /api/executions/:id/force-close` — admin

Force-closes a stuck USSD dialog on the phone. Admin JWT only.

### 7.10 `GET /api/executions` — dashboard

Lists recent executions. This is a dashboard endpoint; use an admin JWT.

### 7.11 `GET /api/scripts` — merchant or admin

Returns saved USSD scripts.

```json
[
  {
    "id": "scr_recharge_v1",
    "name": "Recharge",
    "ussd_code": "*222#",
    "steps": ["1", "{{NUMBER}}", "{{AMOUNT}}"],
    "updated_at": 1798300000000
  }
]
```

Use with `POST /api/trigger`:

```json
{
  "device_id": "phone-1",
  "script_id": "scr_recharge_v1",
  "variables": { "NUMBER": "01XXXXXXXXX", "AMOUNT": "100" }
}
```

### 7.12 `GET /api/devices` — merchant or admin

Lists phones with their live status. Fields are taken from the server's device view.

```json
[
  {
    "device_id": "phone-1",
    "status": "online",
    "transport": "websocket",
    "last_seen": 1798372790000,
    "battery_level": 82,
    "is_charging": false,
    "signal_level": 4,
    "queue_size": 0,
    "config_version": 3,
    "model": "Samsung A14",
    "app_version": "2.2.0"
  }
]
```

`status` is `online` when the phone has a live WebSocket or a recent HTTP heartbeat (45-second
window). Other fields may be `null` when the phone has not reported them yet.

---

## 8. Admin API reference

Admin endpoints need `Authorization: Bearer <JWT>`. Get the token from `POST /api/login`.

### 8.1 `POST /api/login`

**Request**

```json
{ "username": "admin", "password": "your-admin-password" }
```

**Response `200`**

```json
{
  "token": "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...",
  "username": "admin",
  "expires_in": 604800
}
```

`expires_in` is in seconds (7 days). Send the token as `Authorization: Bearer <token>`.

Wrong credentials — `401`:

```json
{ "error": "INVALID_CREDENTIALS", "message": "Invalid username or password." }
```

If the server has no admin credentials configured — `503 AUTH_NOT_CONFIGURED`. Rate limit 15 per minute.

### 8.2 `GET /api/methods` — list payment methods

```json
[
  {
    "id": "bkash",
    "name": "bKash Personal",
    "identifier": "bkash",
    "allowed_senders": ["bKash"],
    "extractors": [
      { "field_name": "trx_id", "regex": "TrxID\\s+([A-Z0-9]+)", "group_index": 1 },
      { "field_name": "amount", "regex": "Tk\\s*([0-9,]+(?:\\.[0-9]{1,2})?)", "group_index": 1 },
      { "field_name": "sender", "regex": "from\\s+(01[0-9]{9})", "group_index": 1 }
    ],
    "webhook_url": "https://api.yourshop.com/webhooks/epa",
    "active": true,
    "updated_at": 1798300000000
  }
]
```

### 8.3 `POST /api/methods` — create or update a method

```json
{
  "name": "bKash Personal",
  "identifier": "bkash",
  "allowed_senders": ["bKash"],
  "active": true,
  "webhook_url": "https://api.yourshop.com/webhooks/epa",
  "extractors": [
    { "field_name": "trx_id", "regex": "TrxID\\s+([A-Z0-9]+)", "group_index": 1 },
    { "field_name": "amount", "regex": "Tk\\s*([0-9,]+(?:\\.[0-9]{1,2})?)", "group_index": 1 }
  ]
}
```

Rules:

- `identifier`: lowercase letters, digits, `_` or `-`, 1–48 characters, must start with a letter or digit.
- `extractors`: at most 20. Each needs `field_name` (max 48 chars), `regex`, and optional `group_index` (0–20, default 1).
- Regex must be safe: no backreferences, limited length. Invalid regex returns `400`.
- `webhook_url` must be `https://` and public (private IPs are blocked unless
  `ALLOW_LOCAL_WEBHOOKS=1` is set for testing).

Errors:

```json
{ "error": "INVALID_IDENTIFIER", "message": "Identifier must be lowercase letters, digits, _ or -." }
```

### 8.4 `POST /api/methods/test` — test rules against sample text

```json
{
  "raw_text": "You have received Tk 500.00 from 017XXXXXXXX. TrxID BCD7K2M9PQ at 10:00. Balance Tk 1250.75.",
  "sms_sender": "bKash",
  "allowed_senders": ["bKash"],
  "extractors": [
    { "field_name": "trx_id", "regex": "TrxID\\s+([A-Z0-9]+)", "group_index": 1 },
    { "field_name": "amount", "regex": "Tk\\s*([0-9,]+(?:\\.[0-9]{1,2})?)", "group_index": 1 }
  ]
}
```

Use this before saving a method to confirm the regex extracts the right values.

### 8.5 `DELETE /api/methods/:identifier`

Deletes a method. Existing payments keep their data.

### 8.6 `PATCH /api/payments/:id` — admin

Change a payment's status manually. There is no single-payment GET endpoint; use `GET /api/payments?q=TRXID` (section 7.3) to read one.

```json
{ "status": "VOID", "note": "Duplicate customer transfer" }
```

Allowed statuses: `UNUSED`, `CLAIMED`, `VOID`, `REFUNDED`. Anything else returns
`400 INVALID_STATUS`.

### 8.7 `POST /api/payments/:id/retry-webhook` — admin

Re-sends the `payment.captured` webhook for a payment. Returns `404 NOT_FOUND` if the payment does not exist. Check the result on the payment's `webhook_status` and `webhook_http_status` fields afterwards.

### 8.8 `GET /api/sms` — admin

Lists stored received SMS. Query parameters:

| Param | Notes |
| --- | --- |
| `limit` | 1–500, default 100 |
| `offset` | 0–100000, default 0 |
| `device_id` | Filter by phone |
| `sender` | Filter by SMS sender name (max 64 chars) |
| `q` | Text search (max 120 chars) |
| `payment` | Filter by whether the SMS produced a payment |
| `paged` | `1` or `true` returns a paged object instead of an array |

```bash
curl -H "Authorization: Bearer ADMIN_JWT" \
  "https://your-gateway.example.com/api/sms?device_id=phone-1&limit=20"
```

The response is the stored SMS record. Example (fields may vary by version):

```json
[
  {
    "device_id": "phone-1",
    "sender": "bKash",
    "body": "You have received Tk 500.00 from 017XXXXXXXX. TrxID BCD7K2M9PQ at 10:00.",
    "sim_slot": 0,
    "timestamp": 1798372500000
  }
]
```

### 8.9 `DELETE /api/sms/:id` — admin

Deletes one stored SMS.

### 8.10 `GET /api/sync` — admin

Dashboard snapshot: devices, recent payments, scripts, methods, USSD logs, SMS, audit. Also
checks for devices whose heartbeat has stopped and sends alerts.

### 8.11 `GET /api/audit` — admin

Audit trail of logins, claims (`payment.verify`), config changes, and device actions.

### 8.12 `GET /api/hits` — admin

Recent payment hits (matched payments) for the dashboard.

### 8.12a `GET /api/secrets` — admin

Lists the webhook signing secret and phone tokens with masked values (last 4 characters only).

```json
{
  "webhook_secret": { "configured": true, "masked": "••••9876" },
  "device_tokens": [
    { "index": 0, "device_id": "phone-1", "masked": "••••abcd" },
    { "index": 1, "device_id": null, "masked": "••••wxyz" }
  ]
}
```

### 8.12b `POST /api/secrets/reveal` — admin

Returns one full secret. The request is written to the audit log (`secret.reveal`) before the
value is sent. Responses use `Cache-Control: no-store`.

```json
{ "kind": "webhook" }
```

```json
{ "kind": "device", "index": 0 }
```

```json
{ "kind": "webhook", "value": "whsec_…" }
```

Errors: `400 INVALID_KIND`, `404 SECRET_NOT_FOUND`, `403 ADMIN_ONLY` for merchant keys.

### 8.12c bKash PIN — admin only

The PIN is saved on the server as entered (plain text). It is never returned by any route.

- `GET /api/secrets/pin` → `{ "configured": true, "updated_at": 1798372800000 }`
- `PUT /api/secrets/pin` with `{ "pin": "48213" }` → same shape. The PIN must be 4 to 8 digits.
  Error: `400 INVALID_PIN`.
- `DELETE /api/secrets/pin` → `{ "configured": false, "updated_at": null }`

Changes are written to the audit log as `pin.set` and `pin.clear`, with no value.

### 8.12d `POST /api/statement/check` — admin

Manual statement check for when the SMS never arrived. The phone dials `*247#`, `9`, `2`, then the
saved bKash PIN, reads the statement list, and opens each Send Money or Cash In entry whose amount
matches and that falls in the last 48 hours. Each matching entry is saved as a payment (dedup on
TrxID), so you can then claim it with `POST /api/verify`.

Request: `{ "device_id": "phone-1", "amount": "500.00" }`

- `202` → `{ "success": true, "status": "QUEUED", "execution_id": "exec_..." }`
- `400 MISSING_DEVICE_ID` / `400 INVALID_AMOUNT`
- `412 PIN_NOT_SET` (save the PIN first), `404 DEVICE_OFFLINE`, `409 DEVICE_PAUSED`

Limits: at most 3 entries are opened per check, and each dial is tried up to 3 times. Only the first
statement page is read in this version. The phone must have accessibility enabled and the bKash menu
must match the steps; test on a device first.

### 8.12e `POST /api/verify` with statement fallback — merchant or admin

Same request as `POST /api/verify` (section 8.x) with one optional field: `device_id`. When no SMS
payment matches **and** `method` is `bkash` **and** `device_id` is given, the server asks that phone
to check its bKash statement, then saves the matching payment. Nothing is dialed otherwise.

Request:

```json
{ "trx_id": "NEWTRX1234", "amount": "15.00", "method": "bkash", "order_id": "ORD-2", "device_id": "phone-1" }
```

Responses:

- First call, statement check started → `202` `{ "status": "PENDING", "execution_id": "exec_...", "retry_after_sec": 20 }`
- Same order within 5 minutes → `202` with the same `execution_id` (no new dial)
- Payment now saved by the statement check → `200` `{ "status": "SUCCESS", "replayed": false, ... }`
- No SMS and no `device_id` → `404` `REJECT_NOT_FOUND` (unchanged)
- `412` `PIN_NOT_SET` · `409` `DEVICE_PAUSED` · `503` `DEVICE_OFFLINE`
- `429` `RATE_LIMITED` with `retry_after_sec`: more than 4 statement dials per phone per minute

Rules: a statement entry is saved only if its TrxID equals `trx_id` (when given) and its sender ends
with `sender_suffix` (when given). Each saved TrxID is unique, so a claimed payment cannot be reused.

### 8.12f `POST /api/statement/test` — admin (manual USSD health test)

Dials the phone's statement list (`*247#` → `9` → `2` → PIN) and reads it. It opens no entry and
saves no payment. Use it to check whether the USSD method works on a phone.

Request: `{ "device_id": "phone-1" }`

- `202` → `{ "success": true, "status": "QUEUED", "execution_id": "exec_...", "result_url": "/api/statement/result/exec_..." }`
- `400 MISSING_DEVICE_ID` · `412 PIN_NOT_SET` · `409 DEVICE_PAUSED` · `404 DEVICE_OFFLINE` · `429 RATE_LIMITED`

### 8.12g `GET /api/statement/result/:execution_id` — merchant or admin

Returns the outcome of a statement dial. Use the `execution_id` from sections 8.12d, 8.12e, or 8.12f.

- Pending: `{ "execution_id": "exec_...", "state": "pending", "reason": null }`
- Test or list read OK: `{ "state": "ok", "purpose": "statement_test", "entries": 1, "incoming": 1, "matched": null, "opened": null, "saved": null, "attempt": 1, "next_execution_id": null, "reason": null, "checked_at": 1798000000000 }`
- Retrying: `state: "retrying"` with `next_execution_id` to follow
- Failed: `state: "failed"`, `reason` such as `NO_ENTRIES_PARSED`, `DIAL_TIMEOUT`, `NO_REPLY_TIMEOUT`
- `404 NOT_FOUND` for an unknown execution

`state: "ok"` for a list dial means the menu was reached and at least one statement line was read.
For a verify-triggered check it does not mean the payment was saved. Call `POST /api/verify` again to
confirm the claim.

### 8.13 `GET /api/credentials` — admin

Shows which credential types are configured (never the secret values).

### 8.14 `GET /api/devices/:id/config` — admin or device

Reads a phone's remote configuration (execution method, timeouts, SMS forwarding, sender allowlist,
and similar settings) along with its `config_version`. The phone uses this to stay in sync. Changing
settings is done through the dashboard; the gateway does not expose a public write endpoint in this
version of this guide.

### 8.15 `POST /api/devices/:id/actions` — admin

Ask a phone to do something. Allowed `action` values: `sync_sms`, `sync_all_sms`, `refresh_sims`, `wake_home`. Any other value returns `400` with the allowed list.

```json
{ "action": "sync_sms" }
```

### 8.16 `DELETE /api/devices/:id` — admin

Removes a phone record from the dashboard.

---

## 9. Device API reference (phones)

Phones use these endpoints. You normally do not call them yourself, but they explain the
data flow.

Device authentication headers:

```
X-Device-Id: phone-1
X-Device-Token: <device token>
```

Optional signed requests for `/api/device/sms` (set `DEVICE_REQUIRE_SIGNATURE=1` to enforce):

```
X-EPA-Timestamp: 1798372500123        (milliseconds)
X-EPA-Signature: HMAC-SHA256(deviceToken, "<timestamp>.<raw JSON body>") as hex
```

Signed requests older than 5 minutes are rejected (`SIGNATURE_EXPIRED`).

| Endpoint | Method | Purpose |
| --- | --- | --- |
| `/api/device/ping` | GET | Connection and token test |
| `/api/device/heartbeat` | POST | Phone is alive; sends battery, SIM, app version |
| `/api/ussd/pending` | GET | Phone polls for queued USSD commands |
| `/api/ussd/response` | POST | Phone reports a USSD step result |
| `/api/device/sms` | POST | Phone uploads SMS (single or `messages` batch, max 100) |
| `/api/device/sms/reconcile` | POST | Phone asks which SMS the server does not have (max 200) |
| `/api/device/logs` | POST | Phone uploads diagnostic logs |

Example: upload one SMS batch.

```json
{
  "messages": [
    {
      "sender": "bKash",
      "body": "You have received Tk 500.00 from 017XXXXXXXX. TrxID BCD7K2M9PQ at 10:00.",
      "timestamp": 1798372500000,
      "sim_slot": 0
    }
  ]
}
```

Response:

```json
{ "success": true, "inserted": 1, "duplicates": 0, "payments_extracted": 1 }
```

Re-sending the same SMS returns `inserted: 0, duplicates: 1`. Nothing is stored twice.

Reconcile request and response:

```json
{ "messages": [ { "sender": "bKash", "body": "...", "timestamp": 1798372500000 } ] }
```

```json
{ "success": true, "checked": 1, "missing": [] }
```

`missing` lists the array indexes the server does not have. The phone then sends those again.

---

## 10. Webhooks

Configure `webhook_url` on a method (section 8.3). When a **new incoming CREDIT payment** is saved,
the gateway sends:

**Request**

```
POST https://api.yourshop.com/webhooks/epa
Content-Type: application/json
User-Agent: EPA-Gateway/2.2
X-Gateway-Event: payment.captured
X-Gateway-Delivery-Id: dlv_9a1b2c3d4e5f6a7b
X-Gateway-Signature: 3f2a…(64 hex characters)
```

**Body**

```json
{
  "event": "payment.captured",
  "delivery_id": "dlv_9a1b2c3d4e5f6a7b",
  "internal_id": "pay_7c1f2a9d0b3e",
  "trx_id": "BCD7K2M9PQ",
  "amount": "500.00",
  "amount_minor": 50000,
  "sender": "017XXXXXXXX",
  "category": "CREDIT",
  "method": "bkash",
  "status": "UNUSED",
  "fee": "0.00",
  "balance": "1250.75",
  "device_id": "phone-1",
  "sim_slot": 0,
  "sms_sender": "bKash",
  "timestamp": 1798372500000
}
```

When webhooks are **not** sent:

- For outgoing DEBIT transfers.
- For historical backfill (old SMS imported from the inbox).
- If the same TrxID was already stored (no duplicate events).

### 10.1 Verify the signature

The signature is `HMAC-SHA256(WEBHOOK_SECRET, raw request body)` in hex. Verify the **raw body
bytes**, before parsing JSON.

**Node.js**

```js
const crypto = require('node:crypto');

function verifyEpaWebhook(rawBody, signatureHex, secret) {
  if (!signatureHex) return false;
  const expected = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  const a = Buffer.from(expected);
  const b = Buffer.from(signatureHex);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Express example — use raw body parser for this route only
app.post('/webhooks/epa', express.raw({ type: 'application/json' }), (req, res) => {
  const ok = verifyEpaWebhook(req.body, req.get('X-Gateway-Signature'), process.env.WEBHOOK_SECRET);
  if (!ok) return res.status(401).end();
  const event = JSON.parse(req.body.toString('utf8'));
  // Idempotency on your side: ignore a delivery_id you already processed.
  // Then mark ORDER by event.trx_id / event.internal_id as paid if you use webhooks.
  res.status(200).end();
});
```

**Kotlin (Android / server)**

```kotlin
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec
import java.security.MessageDigest

fun verifyEpaWebhook(rawBody: ByteArray, signatureHex: String?, secret: String): Boolean {
    if (signatureHex.isNullOrBlank()) return false
    val mac = Mac.getInstance("HmacSHA256")
    mac.init(SecretKeySpec(secret.toByteArray(Charsets.UTF_8), "HmacSHA256"))
    val expected = mac.doFinal(rawBody).joinToString("") { "%02x".format(it) }
    return MessageDigest.isEqual(expected.toByteArray(), signatureHex.toByteArray())
}
```

**PHP**

```php
$raw = file_get_contents('php://input');
$expected = hash_hmac('sha256', $raw, getenv('WEBHOOK_SECRET'));
$given = $_SERVER['HTTP_X_GATEWAY_SIGNATURE'] ?? '';
if (!hash_equals($expected, $given)) { http_response_code(401); exit; }
$event = json_decode($raw, true);
http_response_code(200);
```

### 10.2 Delivery rules

- Respond with any `2xx` status within a few seconds. Do the heavy work afterwards.
- Failed deliveries are retried. You can also resend manually with
  `POST /api/payments/:id/retry-webhook` (admin).
- Use `delivery_id` to ignore duplicate deliveries.
- Webhooks are a notification. For the final claim still call `POST /api/verify` so the
  payment is locked to one order.

---

## 11. Payment status lifecycle

```
            SMS parsed
                │
                ▼
          ┌──────────┐   POST /api/verify (order_id)   ┌──────────┐
          │  UNUSED  │ ───────────────────────────────▶│ CLAIMED  │
          └──────────┘                                  └──────────┘
             │      │
   48h pass  │      │ admin PATCH → VOID / REFUNDED
             ▼      ▼
       ┌─────────┐  ┌──────────┐  ┌──────────┐
       │ EXPIRED │  │   VOID   │  │ REFUNDED │
       └─────────┘  └──────────┘  └──────────┘

   RECORDED = outgoing DEBIT transfers. They are never claimable.
```

| Status | Meaning | Claimable? |
| --- | --- | --- |
| `UNUSED` | Incoming payment, not yet claimed, within 48 hours | Yes |
| `CLAIMED` | Used by one order (`claimed_reference`) | No (replay with the same order returns success) |
| `EXPIRED` | Unused and older than 48 hours | No |
| `VOID` | Cancelled by an admin | No |
| `REFUNDED` | Refunded by an admin | No |
| `RECORDED` | Outgoing (DEBIT) transfer, stored for records | No |

---

## 12. Idempotency and duplicate protection

The gateway is built so that a payment is never counted twice, even when networks retry.

| Layer | Protection |
| --- | --- |
| Phone outbox | Each SMS has a fixed fingerprint. The same SMS cannot be queued twice. |
| Server SMS store | The same device, sender, body and timestamp is stored once (`duplicates` count). |
| Payment record | Key = `method + TrxID`. The same TrxID from two phones creates one payment. |
| Claim | `POST /api/verify` claims atomically. A second order gets `409`. |
| Same order again | Same TrxID + same `order_id` → `200` with `replayed: true`. |
| Trigger | `Idempotency-Key` returns the original response (header `X-Idempotent-Replay: true`), not a second USSD run. |
| Webhook | Only sent when a new payment is saved. Use `delivery_id` on your side. |

Practical rules for your code:

1. Always send `order_id` with `POST /api/verify`. It makes retries safe.
2. Retry verification on timeouts with the **same** body.
3. Use an `Idempotency-Key` for every `POST /api/trigger` you make for a business action.
4. Store the `delivery_id` of processed webhooks.

---

## 13. Error reference

| HTTP | `error` | When | What to do |
| --- | --- | --- | --- |
| 400 | `REJECT_AMBIGUOUS` | No `trx_id` or `sender_suffix` | Send a TrxID |
| 400 | `INVALID_SENDER_SUFFIX` | `sender_suffix` shorter than 4 | Send at least 4 characters |
| 400 | `INVALID_AMOUNT` | Amount missing, negative or malformed | Send a number like `"500.00"` |
| 400 | `REJECT_DEBIT` | TrxID is an outgoing transfer | Ask for the incoming payment |
| 400 | `REJECT_UNDERPAID` | Paid less than required | Ask for the difference |
| 400 | `REJECT_OVERPAID` | `exact_amount: true` and paid more | Ask for the exact amount or allow overpayment |
| 400 | `MISSING_DEVICE_ID` | `/api/trigger` without `device_id` | Add `device_id` |
| 400 | `TOO_MANY_STEPS` | More than 15 steps | Split the flow |
| 400 | `INVALID_STATUS` | Admin status not allowed | Use UNUSED, CLAIMED, VOID or REFUNDED |
| 401 | `UNAUTHORIZED` | No credentials | Send `X-API-Key` or JWT |
| 401 | `INVALID_API_KEY` | Wrong `X-API-Key` | Check the key |
| 401 | `INVALID_DEVICE_TOKEN` | Wrong device token | Re-enter the token in the phone |
| 401 | `INVALID_SIGNATURE` / `SIGNATURE_EXPIRED` | Bad device signature | Check the clock and the token |
| 403 | `ADMIN_ONLY` | Merchant key on an admin route | Use admin JWT |
| 403 | `DEVICE_ID_MISMATCH` | Token bound to another device | Use the right device |
| 404 | `REJECT_NOT_FOUND` | No matching UNUSED payment in 48 h | Wait and retry, then support |
| 404 | `NOT_FOUND` | Unknown execution or payment | Check the ID |
| 404 | `SCRIPT_NOT_FOUND` | Unknown `script_id` | Check the script |
| 409 | `REJECT_ALREADY_CLAIMED` | TrxID claimed by another order | Show an error |
| 409 | `REJECT_AMBIGUOUS` | Several UNUSED payments match | Send the TrxID |
| 409 | `REJECT_VOIDED` | Payment voided or refunded | Show an error |
| 409 | `NOT_CANCELLABLE` | Execution already finished | Nothing to cancel |
| 410 | `REJECT_EXPIRED` | Payment older than 48 hours | Ask for a new payment |
| 429 | (rate limit) | Too many requests | Back off and retry |
| 503 | `AUTH_NOT_CONFIGURED` | Server missing auth settings | Operator fixes environment variables |
| 500 | `INTERNAL_ERROR` | Unexpected server error | Retry later; contact support with the time |

Standard error body:

```json
{ "error": "REJECT_UNDERPAID", "message": "Received 400.00 but required 500.00." }
```

Verify responses also include `"status": "FAILED"`.

---

## 14. Client code examples

### 14.1 JavaScript (your backend, Node.js 18+)

```js
// server/checkout.js — runs on YOUR server, never in the browser
const GATEWAY = process.env.EPA_GATEWAY_URL;   // https://your-gateway.example.com
const API_KEY = process.env.EPA_API_KEY;       // keep secret

export async function verifyBkashPayment({ trxId, amount, orderId }) {
  const res = await fetch(`${GATEWAY}/api/verify`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-API-Key': API_KEY,
    },
    body: JSON.stringify({
      trx_id: trxId,
      amount,
      method: 'bkash',
      order_id: orderId,
    }),
    signal: AbortSignal.timeout(10_000),
  });

  const data = await res.json();

  if (res.ok && data.status === 'SUCCESS') {
    return { paid: true, replayed: data.replayed, payment: data.payment };
  }
  return { paid: false, code: data.error, message: data.message, httpStatus: res.status };
}
```

Use it from your checkout route:

```js
app.post('/checkout/verify', requireCustomer, async (req, res) => {
  const order = await db.orders.find(req.body.orderId);     // your own DB
  if (!order || order.status === 'PAID') return res.json({ ok: order?.status === 'PAID' });

  const result = await verifyBkashPayment({
    trxId: req.body.trxId,
    amount: order.amount.toFixed(2),
    orderId: order.id,
  });

  if (result.paid) {
    await db.orders.update(order.id, { status: 'PAID', trxId: req.body.trxId });
    return res.json({ ok: true });
  }
  if (result.code === 'REJECT_NOT_FOUND') return res.status(202).json({ ok: false, retry: true });
  return res.status(400).json({ ok: false, error: result.code, message: result.message });
});
```

### 14.2 Kotlin (your Android app calling your backend)

Your app never holds `YOUR_API_KEY`. It calls your backend:

```kotlin
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject

class CheckoutApi(private val baseUrl: String, private val sessionToken: String) {
    private val client = OkHttpClient()
    private val json = "application/json".toMediaType()

    /** Calls YOUR backend, which calls /api/verify with the merchant key. */
    fun verifyPayment(orderId: String, trxId: String): VerifyResult {
        val body = JSONObject()
            .put("order_id", orderId)
            .put("trx_id", trxId)
            .toString()
            .toRequestBody(json)
        val req = Request.Builder()
            .url("$baseUrl/checkout/verify")
            .header("Authorization", "Bearer $sessionToken")
            .post(body)
            .build()
        client.newCall(req).execute().use { resp ->
            val text = resp.body?.string().orEmpty()
            val obj = JSONObject(text)
            return if (resp.isSuccessful && obj.optBoolean("ok")) {
                VerifyResult.Paid
            } else {
                VerifyResult.Failed(obj.optString("error", "UNKNOWN"), obj.optString("message"))
            }
        }
    }
}

sealed class VerifyResult {
    object Paid : VerifyResult()
    data class Failed(val code: String, val message: String) : VerifyResult()
}
```

Call `verifyPayment` on a background thread (`Dispatchers.IO` or a background executor), never on
the main thread.

### 14.3 Dart / Flutter (your app calling your backend)

```dart
import 'dart:convert';
import 'package:http/http.dart' as http;

Future<Map<String, dynamic>> verifyPayment(String orderId, String trxId, String sessionToken) async {
  final res = await http.post(
    Uri.parse('https://api.yourshop.com/checkout/verify'),
    headers: {
      'Content-Type': 'application/json',
      'Authorization': 'Bearer $sessionToken',
    },
    body: jsonEncode({'order_id': orderId, 'trx_id': trxId}),
  ).timeout(const Duration(seconds: 10));
  return jsonDecode(res.body) as Map<String, dynamic>;
}
```

### 14.4 cURL (quick tests)

```bash
# Verify
curl -X POST https://your-gateway.example.com/api/verify \
  -H "X-API-Key: YOUR_API_KEY" -H "Content-Type: application/json" \
  -d '{"trx_id":"BCD7K2M9PQ","amount":"500.00","method":"bkash","order_id":"ORDER-1001"}'

# List unused payments
curl -H "X-API-Key: YOUR_API_KEY" \
  "https://your-gateway.example.com/api/payments?status=UNUSED&limit=20"

# Start a USSD run and poll it
EXEC=$(curl -s -X POST https://your-gateway.example.com/api/trigger \
  -H "X-API-Key: YOUR_API_KEY" -H "Idempotency-Key: job-42" \
  -H "Content-Type: application/json" \
  -d '{"device_id":"phone-1","ussd_code":"*222#"}' | node -pe 'JSON.parse(require("fs").readFileSync(0)).execution_id')
curl -H "X-API-Key: YOUR_API_KEY" https://your-gateway.example.com/api/executions/$EXEC
```

---

## 15. Testing and troubleshooting

### 15.1 Test without real money

1. Create a method for `bkash` with a test sender and extractors.
2. Use `POST /api/methods/test` with a sample SMS text to confirm the regex.
3. Send a sample SMS through a test phone, or use the dashboard SMS tester.
4. Verify with `POST /api/verify`.
5. Verify again with the same body: expect `replayed: true`.

### 15.2 Troubleshooting

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| `REJECT_NOT_FOUND` right after the customer paid | SMS not received yet | Wait 1–2 minutes; check `GET /api/sms` |
| `REJECT_NOT_FOUND` for an old payment | Older than 48 hours | Ask customer for a new payment |
| SMS in `GET /api/sms` but not a payment | Extractor regex or sender allowlist mismatch | Check method rules with `/api/methods/test` |
| `REJECT_UNDERPAID` | Customer sent less | Ask for the difference |
| `REJECT_ALREADY_CLAIMED` | TrxID used by another order | Check `claimed_reference` in `GET /api/payments` |
| `401 INVALID_API_KEY` | Wrong or rotated key | Update your backend secret |
| Webhook not received | URL not public HTTPS, or your endpoint returned non-2xx | Check `webhook_status` on the payment; use retry |
| Phone shows offline | No heartbeat for 45 seconds | Check battery, network, app running, Accessibility enabled |
| USSD `timeout` | Carrier menu changed or slow network | Adjust `success_pattern` and timeouts; check logs |

### 15.3 Health checks for operators

- `GET /api/health` every minute from your uptime monitor.
- Watch the `device.heartbeat_stopped` alert (requires `ALERT_WEBHOOK_URL`).
- Check `GET /api/executions` for failed or timed-out runs.

---

## 16. Security checklist

- [ ] Merchant `X-API-Key` only on your server, never in a mobile app or browser code.
- [ ] Use HTTPS everywhere. Reject plain HTTP.
- [ ] Rotate `API_KEY`, `WEBHOOK_SECRET` and device tokens if they leak.
- [ ] Verify webhook signatures on the raw body before using the data.
- [ ] Always pass `order_id` to `/api/verify`; treat `replayed: true` as success only for the same order.
- [ ] Never accept the customer's amount as the final amount. Use the amount stored on your order.
- [ ] Keep an audit trail of your own (who verified which TrxID and when).
- [ ] Enable device request signing (`DEVICE_REQUIRE_SIGNATURE=1`) once every phone runs the signing build.
- [ ] Restrict `ADMIN_PASSWORD` and `JWT_SECRET` to strong values (JWT secret at least 16 characters).
- [ ] Set `CORS_ORIGINS` to your own domains only.
- [ ] Keep `ALLOW_OPEN_DEVICES` unset in production.
- [ ] Do not log `X-API-Key`, device tokens or webhook secrets.

---

## 17. Server configuration reference

| Variable | Required | Purpose |
| --- | --- | --- |
| `API_KEY` | Yes (for merchants) | Merchant key for `X-API-Key` |
| `STORAGE_DRIVER` | Optional | Storage backend selection |
| `NEON_DATABASE_URL` / `MONGO_URL` / `MONGODB_DB` | Optional | Alternative database settings |
| `DISABLE_RATE_LIMIT` | Testing only | Turns off rate limits; never in production |
| `TRUST_PROXY` | Behind a proxy | Trust `X-Forwarded-For` for client IPs |
| `PG_TLS_INSECURE` | Avoid | Disables Postgres TLS verification; do not use in production |
| `EPA_LOG_HTTP` | Optional | Extra HTTP request logging |
| `ADMIN_USERNAME` / `ADMIN_PASSWORD` | Yes (production) | Admin login |
| `JWT_SECRET` | Yes (production, ≥ 16 chars) | Signs admin tokens |
| `DEVICE_TOKENS` | Yes (production) | Device tokens, `phone-1:token` pairs or plain tokens |
| `WEBHOOK_SECRET` | Recommended | Signs outgoing webhooks |
| `ALERT_WEBHOOK_URL` | Optional | Receives device alerts |
| `DEVICE_REQUIRE_SIGNATURE` | Optional | `1` = reject unsigned device SMS |
| `POSTGRES_URL` / `DATABASE_URL` / `MONGODB_URI` | One for production storage | Database connection |
| `DATA_FILE` | Local only | JSON file store path |
| `CORS_ORIGINS` | Recommended | Allowed browser origins |
| `ALLOW_LOCAL_WEBHOOKS` | Testing only | Allows private-network webhook URLs |
| `PORT` / `HOST` | Optional | Listen address (default port 3000) |

---

## 18. AI prompt: build the integration for me

Copy the prompt below into an AI coding assistant. Replace the bracketed values first.

````text
You are a senior full-stack engineer. Build a checkout integration that accepts bKash payments
through the EPA Payment Gateway.

Gateway facts (use exactly these):
- Base URL: [https://your-gateway.example.com]
- Merchant key header: X-API-Key (server-side only; never in the browser or mobile app)
- Verify endpoint: POST /api/verify
  Body: { "trx_id": string, "amount": "500.00", "method": "bkash", "order_id": string, "exact_amount": boolean (optional) }
  Success: 200 { "status": "SUCCESS", "replayed": boolean, "overpaid_minor": number, "payment": {...} }
  Errors: { "status": "FAILED", "error": "<CODE>", "message": string } with codes
  REJECT_UNDERPAID (400), REJECT_OVERPAID (400), REJECT_NOT_FOUND (404), REJECT_ALREADY_CLAIMED (409),
  REJECT_VOIDED (409), REJECT_EXPIRED (410), REJECT_AMBIGUOUS (409), REJECT_DEBIT (400), INVALID_AMOUNT (400)
- Replay: same trx_id + same order_id returns 200 with replayed: true. Safe to retry.
- Webhook (optional): POST to my URL with header X-Gateway-Signature = HMAC-SHA256(WEBHOOK_SECRET, raw body) hex,
  event "payment.captured", body includes internal_id, trx_id, amount, amount_minor, sender, method, status, timestamp, delivery_id.
- Payments are claimable for 48 hours. Each TrxID can be claimed by one order only.

Build:
1. Backend route POST /checkout/verify (my server, uses EPA_API_KEY from environment):
   - Loads my order by order_id; the amount comes from MY database, never from the client.
   - Returns "paid" only when the gateway returns SUCCESS. Map REJECT_NOT_FOUND to "pending" (client
     retries for up to 3 minutes). Map other errors to clear messages.
   - Uses a 10-second timeout and retries network errors with the same body (idempotent).
   - Marks the order PAID exactly once, inside a database transaction.
2. Webhook receiver POST /webhooks/epa:
   - Reads the raw body, verifies X-Gateway-Signature with timing-safe comparison, rejects if invalid.
   - Ignores delivery_id values already processed (store them).
   - Responds 200 quickly; processes the event after responding.
3. Frontend (website or mobile): a checkout screen that shows the merchant number and exact amount, asks
   for the TrxID, calls /checkout/verify, shows "Checking payment…" while pending, and shows success or
   a clear error. Never display the API key.
4. Tests: unit tests for the verify mapping (SUCCESS, replayed, UNDERPAID, NOT_FOUND, ALREADY_CLAIMED),
   the webhook signature check (valid, tampered body, missing header), and an idempotent double-submit.
5. A short README: setup, environment variables, and a curl example.

Constraints:
- Language and framework: [Node.js/Express | Next.js | Kotlin | Flutter | PHP]
- Database: [Postgres | MySQL | MongoDB | SQLite]
- Do not add any dependency that is not needed.
- Do not store or log the API key, webhook secret, or full phone numbers.

Before writing code, list the files you will create and the environment variables required.
````

---

## Appendix A — Full payment object fields

| Field | Type | Meaning |
| --- | --- | --- |
| `id`, `internal_id` | string | Gateway payment ID (use this for admin calls) |
| `trx_id` | string or null | Provider TrxID |
| `amount` | string | Formatted amount, for example `"500.00"` |
| `amount_minor` | number | Amount in minor units, for example `50000` |
| `sender` | string | Sender phone number (masked or as received) |
| `category` | string | `CREDIT`, `DEBIT`, or `UNKNOWN` |
| `method` | string | Method identifier, for example `"bkash"` |
| `status` | string | See section 11 |
| `device_id` | string | Phone that received the SMS |
| `sim_slot` | number or null | `0` = SIM 1, `1` = SIM 2 |
| `sms_sender` | string or null | Sender name on the SMS, for example `"bKash"` |
| `timestamp` | number | SMS time in milliseconds since epoch |
| `claimed_at` | number or null | When the order claimed it |
| `claimed_reference` | string or null | Your `order_id` |
| `note` | string or null | Admin note |
| `fee`, `balance` | string or null | Values parsed from the SMS |
| `webhook_status` | string or null | `delivered`, `failed`, or null |
| `webhook_http_status` | number or null | Last webhook HTTP status |
| `raw_log` | string | Original SMS text (admin only; removed for merchant keys) |

## Appendix B — Quick decision table

| I want to… | Use |
| --- | --- |
| Confirm a customer paid for an order | `POST /api/verify` |
| Show recent incoming payments | `GET /api/payments` |
| Get told automatically when money arrives | Webhook `payment.captured` |
| Run a USSD flow on a phone | `POST /api/trigger` then poll `GET /api/executions/:id` |
| Check a phone is online | `GET /api/devices` |
| Set up payment rules for a new provider | `POST /api/methods` then `POST /api/methods/test` (admin) |
| Fix a wrong payment status | `PATCH /api/payments/:id` (admin) |
