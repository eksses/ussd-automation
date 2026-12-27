# Store Payment Integration: AI Prompt and API Reference

Give this whole file to a developer or an AI coding assistant. It contains the task, the
gateway API calls with real request and response examples, the webhook format, the error codes,
and the security rules. Replace the placeholders in `<angle brackets>` first.

---

## Part 1: The prompt (copy from here)

````text
You are a senior full-stack engineer. Add bKash payment verification to my online store using
the EPA Payment Gateway. My store has a website and a mobile app. Follow every rule below.

GATEWAY
- Base URL: <https://your-gateway.example.com>
- Merchant key: <YOUR_API_KEY>. Keep it on MY SERVER only. Never put it in the browser,
  the mobile app, or any file that is shipped to customers.
- Payment method identifier: "bkash"
- Receiving number shown to customers: <01XXXXXXXXX>

WHAT TO BUILD
1. Checkout: when a customer places an order, create the order on my server with a unique
   order_id, the exact amount, and status PENDING_PAYMENT. Show the receiving number, the
   exact amount, and a field where the customer types the bKash TrxID.
2. Verify endpoint on my server: POST /checkout/verify (called by my website and app).
   - Load the order by order_id from MY database. The amount is taken from my database,
     never from the client.
   - Call the gateway POST /api/verify (section 3.1). Map the result as in section 4.
   - On SUCCESS, mark the order PAID exactly once, inside a database transaction.
   - On a network error or timeout, retry the SAME request (it is safe to repeat).
   - Use a 10-second timeout on the gateway call.
3. Webhook endpoint on my server: POST /webhooks/epa (optional but recommended).
   - Read the raw request body. Verify the X-Gateway-Signature header (section 5) with a
     timing-safe comparison. Reject with 401 if it is missing or wrong.
   - Store each delivery_id you have processed and ignore repeats.
   - Respond 200 quickly, then do the work.
4. Frontend (website and app): show "Checking payment..." while pending, a success screen
   when paid, and a clear message for each error in section 4. Never show the merchant key.
5. Tests: verify mapping (SUCCESS, replayed, REJECT_UNDERPAID, REJECT_NOT_FOUND,
   REJECT_ALREADY_CLAIMED), webhook signature (valid, tampered body, missing header),
   and a double-submit that must mark the order PAID only once.
6. A README with setup steps, environment variables, and a curl example.

RULES (do not break these)
- Never claim an order is paid from the client's word. Only the gateway SUCCESS (or a verified
  webhook for the same order) can mark it paid.
- Always send order_id with every verify call.
- Each TrxID belongs to one order. A TrxID already claimed by another order must be refused.
- Do not store or log the merchant key, the webhook secret, or full customer phone numbers.
- Use HTTPS only.

BEFORE YOU WRITE CODE
- List the files you will create or change.
- List the environment variables you need: EPA_GATEWAY_URL, EPA_API_KEY, EPA_WEBHOOK_SECRET.
- Ask me one question if the database or framework is not known.
````

---

## Part 2: API reference (for the developer or AI)

All requests and responses are JSON (`Content-Type: application/json`).

### 2.1 Health check

`GET /api/health` (no key needed)

```bash
curl https://your-gateway.example.com/api/health
```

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

`ok: false` means the server is not fully configured. Do not send payments until it is `true`.

### 2.2 Verify and claim a payment

`POST /api/verify` with header `X-API-Key: <YOUR_API_KEY>`

Request body:

| Field | Type | Required | Notes |
| --- | --- | --- | --- |
| `trx_id` | string | Yes, unless `sender_suffix` is used | The bKash TrxID, for example `BCD7K2M9PQ`. Case-insensitive. |
| `sender_suffix` | string | Only if `trx_id` is missing | At least 4 characters, last digits of the sender number. |
| `amount` | string | **Yes** | Exact required amount, for example `"500.00"`. Up to 2 decimals. |
| `method` | string | No | `"bkash"` |
| `order_id` | string | **Recommended** | Your order ID, up to 128 characters. Stored as the claim reference. |
| `reference` | string | No | Same as `order_id` (use one of the two). |
| `exact_amount` | boolean | No | `true` rejects overpayments. Default `false`. |

Request:

```bash
curl -X POST https://your-gateway.example.com/api/verify \
  -H "X-API-Key: <YOUR_API_KEY>" \
  -H "Content-Type: application/json" \
  -d '{"trx_id":"BCD7K2M9PQ","amount":"500.00","method":"bkash","order_id":"ORDER-1001"}'
```

Success `200` (first claim):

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

Replay (same TrxID and same `order_id` sent again) `200`: the same payment with
`"replayed": true`. The response header `X-Idempotent-Replay: true` is also set. Treat this as
success for that order only.

Failure (every failure has this shape):

```json
{
  "status": "FAILED",
  "error": "REJECT_UNDERPAID",
  "message": "Received 400.00 but required 500.00."
}
```

Failure codes and what to do:

| HTTP | `error` | Meaning | What your code should do |
| --- | --- | --- | --- |
| 400 | `REJECT_AMBIGUOUS` | Neither `trx_id` nor `sender_suffix` was sent | Fix the request; ask the customer for the TrxID |
| 400 | `INVALID_SENDER_SUFFIX` | `sender_suffix` shorter than 4 characters | Send at least 4 characters |
| 400 | `INVALID_AMOUNT` | Amount missing, negative, or malformed | Send `"500.00"` style text |
| 400 | `REJECT_DEBIT` | This TrxID is an outgoing transfer | Ask for the incoming payment |
| 400 | `REJECT_UNDERPAID` | Customer paid less | Ask for the difference |
| 400 | `REJECT_OVERPAID` | Paid more, and `exact_amount` was `true` | Ask for the exact amount, or allow overpayment |
| 404 | `REJECT_NOT_FOUND` | No unused matching payment in the last 48 hours | Show "checking payment"; retry for up to 3 minutes; then ask for support |
| 409 | `REJECT_ALREADY_CLAIMED` | TrxID already used by another order | Show an error; do not mark paid |
| 409 | `REJECT_VOIDED` | Payment was voided or refunded | Show an error |
| 409 | `REJECT_AMBIGUOUS` | Several unused payments match | Ask the customer for the exact TrxID |
| 410 | `REJECT_EXPIRED` | Payment is older than 48 hours | Ask for a new payment |
| 401 | `INVALID_API_KEY` | Wrong key | Fix the server's key |
| 429 | (rate limit) | Too many calls (60 per minute) | Back off and retry later |

### 2.3 Find payments (for your admin pages)

`GET /api/payments?status=UNUSED&method=bkash&limit=20` with `X-API-Key`

Query parameters: `status` (`ALL`, `UNUSED`, `CLAIMED`, `RECORDED`, `VOID`, `REFUNDED`,
`EXPIRED`), `method`, `q` (searches TrxID, sender, amount, or reference), `limit` (1 to 500,
default 200), `offset`.

```bash
curl -H "X-API-Key: <YOUR_API_KEY>" \
  "https://your-gateway.example.com/api/payments?q=BCD7K2M9PQ"
```

Response `200` is an array of payment objects in the same shape as section 2.2. The `raw_log`
field is removed for merchant keys.

### 2.4 Webhook (payment.captured)

If you set a webhook URL on the bKash method, the gateway POSTs to it when a new incoming
payment is saved.

Headers sent by the gateway:

```
Content-Type: application/json
User-Agent: EPA-Gateway/2.2
X-Gateway-Event: payment.captured
X-Gateway-Delivery-Id: dlv_9a1b2c3d4e5f6a7b
X-Gateway-Signature: <64 hex characters>
```

Body:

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

Your endpoint must return any 2xx status quickly. A webhook tells you money arrived; it does not
claim it for an order. Still call `POST /api/verify` with `order_id` before you mark the order
paid.

### 2.5 Signature check (Node.js)

The signature is HMAC-SHA256 of the raw body, using `WEBHOOK_SECRET`, as lowercase hex.

```js
const crypto = require('node:crypto');

function isValidEpaSignature(rawBody, signatureHex, secret) {
  if (!signatureHex) return false;
  const expected = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  const a = Buffer.from(expected);
  const b = Buffer.from(signatureHex);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
```

Use the raw body bytes, before any JSON parsing.

### 2.6 Duplicate protection

- The same TrxID is stored once, even if it reaches the gateway from two phones.
- Calling verify again with the same TrxID and the same `order_id` returns `replayed: true`.
- Calling verify with the same TrxID for a different order returns `409 REJECT_ALREADY_CLAIMED`.
- Your own order update must also run once. Use a database transaction and check the order
  status first, so two parallel requests cannot both mark it PAID.

### 2.7 Environment variables for your store server

| Variable | Example | Purpose |
| --- | --- | --- |
| `EPA_GATEWAY_URL` | `https://your-gateway.example.com` | Gateway base URL |
| `EPA_API_KEY` | (secret) | Merchant key, server only |
| `EPA_WEBHOOK_SECRET` | (secret) | Verifies webhook signatures |

---

## Part 3: Test script (use before going live)

1. Send a real small bKash payment to the receiving number.
2. Wait until `GET /api/payments?q=<TrxID>` shows the payment with `"status": "UNUSED"`.
3. Call `POST /api/verify` with the right amount and an `order_id`. Expect `SUCCESS`.
4. Repeat step 3 with the same body. Expect `"replayed": true`.
5. Call `POST /api/verify` with the same TrxID and another `order_id`. Expect `409 REJECT_ALREADY_CLAIMED`.
6. Call `POST /api/verify` with a wrong amount on a new TrxID. Expect `400 REJECT_UNDERPAID`.
