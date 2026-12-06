'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const WebSocket = require('ws');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'epa-test-'));
const dataFile = path.join(tmpDir, 'store.json');

process.env.NODE_ENV = 'test';
process.env.ADMIN_USERNAME = 'admin';
process.env.ADMIN_PASSWORD = 'super-secret-password';
process.env.JWT_SECRET = 'test-jwt-secret-32-bytes-minimum-ok';
process.env.API_KEY = 'epa_test_api_key_real';
process.env.DEVICE_TOKEN = 'dev_secret_token_xyz';
process.env.WEBHOOK_SECRET = 'whsec_test_12345';
process.env.DATA_FILE = dataFile;
process.env.DISABLE_RATE_LIMIT = '1';
delete process.env.POSTGRES_URL;
delete process.env.NEON_DATABASE_URL;
delete process.env.STORAGE_DRIVER;
delete process.env.MONGODB_URI;
delete process.env.DATABASE_URL;
delete process.env.MONGO_URL;
delete process.env.VERCEL;

const { createStandaloneServer } = require('../server');
const { FileStore } = require('../core/store');
const { parseAmountToMinor, formatMinorAmount } = require('../core/extractor');

async function jsonReq(baseUrl, urlPath, opts = {}) {
  const headers = { Accept: 'application/json', ...(opts.headers || {}) };
  if (opts.body !== undefined && typeof opts.body !== 'string') {
    headers['Content-Type'] = 'application/json';
  }
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method: opts.method || 'GET',
    headers,
    body:
      opts.body === undefined
        ? undefined
        : typeof opts.body === 'string'
        ? opts.body
        : JSON.stringify(opts.body),
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, json, text, headers: res.headers };
}

function waitForWsOpen(ws) {
  return new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
    ws.once('unexpected-response', (_, res) => {
      reject(new Error(`WS_HTTP_${res.statusCode}`));
    });
  });
}

function waitForEvent(queue, predicate, timeoutMs = 4000) {
  const existing = queue.find(predicate);
  if (existing) return Promise.resolve(existing);
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const timer = setInterval(() => {
      const hit = queue.find(predicate);
      if (hit) {
        clearInterval(timer);
        resolve(hit);
      } else if (Date.now() - start > timeoutMs) {
        clearInterval(timer);
        reject(new Error('Timed out waiting for WS event'));
      }
    }, 25);
  });
}

test('Minor-unit amount parsing & formatting', () => {
  assert.equal(parseAmountToMinor('1,250.50'), 125050);
  assert.equal(parseAmountToMinor('500'), 50000);
  assert.equal(parseAmountToMinor('500.5'), 50050);
  assert.equal(parseAmountToMinor('0'), null);
  assert.equal(parseAmountToMinor('0.00'), null);
  assert.equal(parseAmountToMinor('-10.00'), null);
  assert.equal(parseAmountToMinor('abc'), null);
  assert.equal(formatMinorAmount(125050), '1250.50');
  assert.equal(formatMinorAmount(5), '0.05');
});

test('Full Unified EPA v2 end-to-end flow (REST + WS + HTTP Poll + Verify + HMAC Webhook)', async (t) => {
  // Start local webhook receiver
  const webhooksReceived = [];
  const webhookServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      webhooksReceived.push({
        event: req.headers['x-gateway-event'],
        deliveryId: req.headers['x-gateway-delivery-id'],
        signature: req.headers['x-gateway-signature'],
        raw,
        body: JSON.parse(raw),
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"received":true}');
    });
  });
  await new Promise((r) => webhookServer.listen(0, '127.0.0.1', r));
  const whPort = webhookServer.address().port;
  const webhookUrl = `http://127.0.0.1:${whPort}/hook`;

  const store = new FileStore(dataFile);
  await store.init();
  const instance = createStandaloneServer({ getStore: async () => store });
  await new Promise((r) => instance.server.listen(0, '127.0.0.1', r));
  const port = instance.server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;
  const wsBase = `ws://127.0.0.1:${port}`;

  t.after(async () => {
    await instance.close();
    await new Promise((r) => webhookServer.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // 1. Health & Auth checks
  const health = await jsonReq(baseUrl, '/api/health');
  assert.equal(health.status, 200);
  assert.equal(health.json.ok, true);
  assert.equal(health.json.engine, 'node');
  assert.equal(health.json.realtime, 'websocket');

  const unauth = await jsonReq(baseUrl, '/api/sync');
  assert.equal(unauth.status, 401);

  // Fake ek_live_* key MUST be rejected (old Rust bypass regression check)
  const fakeKey = await jsonReq(baseUrl, '/api/payments', {
    headers: { 'X-API-Key': 'ek_live_anything_fake' },
  });
  assert.equal(fakeKey.status, 401);

  // Real API key succeeds
  const realKey = await jsonReq(baseUrl, '/api/payments', {
    headers: { 'X-API-Key': process.env.API_KEY },
  });
  assert.equal(realKey.status, 200);
  assert.ok(Array.isArray(realKey.json));

  // Wrong login rejected
  const badLogin = await jsonReq(baseUrl, '/api/login', {
    method: 'POST',
    body: { username: 'admin', password: 'wrong' },
  });
  assert.equal(badLogin.status, 401);

  // Valid login yields JWT
  const login = await jsonReq(baseUrl, '/api/login', {
    method: 'POST',
    body: { username: 'admin', password: process.env.ADMIN_PASSWORD },
  });
  assert.equal(login.status, 200);
  assert.ok(login.json.token);
  const authHeaders = { Authorization: `Bearer ${login.json.token}` };

  // Malformed JSON returns clean 400 (never 500 stack trace)
  const badJson = await jsonReq(baseUrl, '/api/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{not-valid-json',
  });
  assert.equal(badJson.status, 400);

  // 2. Method validation & live server-side regex tester
  const badWh = await jsonReq(baseUrl, '/api/methods', {
    method: 'POST',
    headers: authHeaders,
    body: {
      name: 'Bad',
      identifier: 'bad_method',
      webhook_url: 'javascript:alert(1)',
      extractors: [{ field_name: 'amount', regex: '(\\d+)', group_index: 1 }],
    },
  });
  assert.equal(badWh.status, 400);

  const badRegex = await jsonReq(baseUrl, '/api/methods', {
    method: 'POST',
    headers: authHeaders,
    body: {
      name: 'BadRe',
      identifier: 'bad_re',
      extractors: [{ field_name: 'amount', regex: '[unclosed', group_index: 1 }],
    },
  });
  assert.equal(badRegex.status, 400);

  // Configure bkash webhook URL
  const methodsRes = await jsonReq(baseUrl, '/api/methods', { headers: authHeaders });
  const bkash = methodsRes.json.find((m) => m.identifier === 'bkash');
  assert.ok(bkash, 'Default bkash method should be seeded');

  const updateBkash = await jsonReq(baseUrl, '/api/methods', {
    method: 'POST',
    headers: authHeaders,
    body: { ...bkash, webhook_url: webhookUrl, active: true },
  });
  assert.equal(updateBkash.status, 200);
  assert.equal(updateBkash.json.webhook_url, webhookUrl);

  const testRegex = await jsonReq(baseUrl, '/api/methods/test', {
    method: 'POST',
    headers: authHeaders,
    body: {
      raw_text: 'You have received Tk 1,250.50 from 01712345678. TrxID BK9X12AB34.',
      extractors: bkash.extractors,
    },
  });
  assert.equal(testRegex.status, 200);
  assert.equal(testRegex.json.would_capture_payment, true);
  assert.equal(testRegex.json.fields.amount, '1,250.50');
  assert.equal(testRegex.json.fields.trx_id, 'BK9X12AB34');

  // 3. Device auth strictness (no secret leak into device_id)
  const badDevHb = await jsonReq(baseUrl, '/api/device/heartbeat', {
    method: 'POST',
    headers: { Authorization: 'Bearer wrong_token' },
    body: {},
  });
  assert.equal(badDevHb.status, 401);

  const noIdDevHb = await jsonReq(baseUrl, '/api/device/heartbeat', {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.DEVICE_TOKEN}` },
    body: {},
  });
  assert.equal(noIdDevHb.status, 200);
  assert.match(noIdDevHb.json.device_id, /^device_[0-9a-f]{8}$/);
  assert.ok(!noIdDevHb.json.device_id.includes(process.env.DEVICE_TOKEN));

  // 4. WebSocket security & live lifecycle
  const unauthUiWs = new WebSocket(`${wsBase}/ui`);
  await assert.rejects(() => waitForWsOpen(unauthUiWs));

  const uiEvents = [];
  const uiWs = new WebSocket(`${wsBase}/ui?token=${encodeURIComponent(login.json.token)}`);
  await waitForWsOpen(uiWs);
  uiWs.on('message', (data) => uiEvents.push(JSON.parse(data.toString())));

  const badDevWs = new WebSocket(`${wsBase}/ws`, {
    headers: { Authorization: 'Bearer invalid', 'X-Device-Id': 'pixel-1' },
  });
  await assert.rejects(() => waitForWsOpen(badDevWs));

  const devWs1 = new WebSocket(`${wsBase}/ws`, {
    headers: {
      Authorization: `Bearer ${process.env.DEVICE_TOKEN}`,
      'X-Device-Id': 'pixel-ws-01',
    },
  });
  const devMessages = [];
  await waitForWsOpen(devWs1);
  devWs1.on('message', (d) => devMessages.push(JSON.parse(d.toString())));

  // Wait for online event and verify unreported telemetry is null (NOT fake 95/88)
  const onlineEvt = await waitForEvent(
    uiEvents,
    (e) => e.type === 'DEVICE_STATUS' && e.device_id === 'pixel-ws-01' && e.status === 'online'
  );
  assert.equal(onlineEvt.device.battery_level, null);
  assert.equal(onlineEvt.device.signal_level, null);

  // Stale-socket reconnect guard: connect devWs2 for SAME device_id, then close devWs1
  const devWs2 = new WebSocket(`${wsBase}/ws`, {
    headers: {
      Authorization: `Bearer ${process.env.DEVICE_TOKEN}`,
      'X-Device-Id': 'pixel-ws-01',
    },
  });
  await waitForWsOpen(devWs2);
  devWs2.on('message', (d) => devMessages.push(JSON.parse(d.toString())));
  devWs1.close();
  await new Promise((r) => setTimeout(r, 120));

  const devsAfterSwap = await jsonReq(baseUrl, '/api/devices', { headers: authHeaders });
  const wsDev = devsAfterSwap.json.devices.find((d) => d.device_id === 'pixel-ws-01');
  assert.equal(wsDev.status, 'online', 'Closing stale socket must NOT mark active device offline');

  // Send real DEVICE_INFO with SIMs + battery
  devWs2.send(
    JSON.stringify({
      type: 'DEVICE_INFO',
      battery_level: 72,
      is_charging: true,
      signal_level: 3,
      queue_size: 0,
      model: 'Google Pixel 7',
      sims: [{ slot: 0, carrier: 'Grameenphone', number: '01700000001' }],
    })
  );
  await waitForEvent(uiEvents, (e) => e.type === 'DEVICE_SIMS' && e.device_id === 'pixel-ws-01');

  // Trigger over WebSocket -> 200 DISPATCHED
  const wsTrig = await jsonReq(baseUrl, '/api/trigger', {
    method: 'POST',
    headers: authHeaders,
    body: { device_id: 'pixel-ws-01', ussd_code: '*121#', sim_slot: 0 },
  });
  assert.equal(wsTrig.status, 200);
  assert.equal(wsTrig.json.status, 'DISPATCHED');
  assert.equal(wsTrig.json.delivery, 'websocket');
  const wsExecId = wsTrig.json.execution_id;

  // Device sends legacy USSD response format (without `type`)
  devWs2.send(
    JSON.stringify({
      execution_id: wsExecId,
      status: 'success',
      response: 'Balance: Tk 42.50',
    })
  );
  await waitForEvent(
    uiEvents,
    (e) => e.type === 'USSD_RESULT' && e.execution_id === wsExecId && e.status === 'success'
  );

  // 5. SMS ingestion, dedup, false-positive guard, single HMAC webhook
  const smsBody =
    'You have received Tk 1,250.50 from 01712345678. Fee Tk 0.00. Balance Tk 5,400.00. TrxID BK9X12AB34.';
  const smsTs = Date.now();
  const sms1 = await jsonReq(baseUrl, '/api/device/sms', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${process.env.DEVICE_TOKEN}`,
      'X-Device-Id': 'pixel-ws-01',
    },
    body: {
      messages: [
        { sender: 'bKash', body: smsBody, timestamp: smsTs },
        // Duplicate of exact same SMS in same batch
        { sender: 'bKash', body: smsBody, timestamp: smsTs },
        // False-positive guard: only matches 1 rule (amount word with no sender/TrxID)
        { sender: 'Promo', body: 'You could have received Tk 500 bonus soon!', timestamp: smsTs + 1 },
      ],
    },
  });
  assert.equal(sms1.status, 200);
  assert.equal(sms1.json.inserted, 2);
  assert.equal(sms1.json.duplicates, 1);
  assert.equal(sms1.json.payments_extracted, 1);

  // Different timestamp copy of SAME TrxID must NOT create second payment or second webhook
  const smsDupTrx = await jsonReq(baseUrl, '/api/device/sms', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${process.env.DEVICE_TOKEN}`,
      'X-Device-Id': 'pixel-ws-01',
    },
    body: { sender: 'bKash', body: smsBody, timestamp: smsTs + 5000 },
  });
  assert.equal(smsDupTrx.status, 200);
  assert.equal(smsDupTrx.json.payments_extracted, 0);

  // Give async webhook dispatch a brief tick
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(webhooksReceived.length, 1, 'Webhook must fire exactly once per unique payment');
  assert.equal(webhooksReceived[0].event, 'payment.captured');
  assert.ok(webhooksReceived[0].deliveryId, 'Webhook must include X-Gateway-Delivery-Id');
  assert.equal(webhooksReceived[0].body.amount, '1250.50');
  const expectedSig =
    'sha256=' +
    crypto
      .createHmac('sha256', process.env.WEBHOOK_SECRET)
      .update(webhooksReceived[0].raw)
      .digest('hex');
  assert.equal(webhooksReceived[0].signature, expectedSig);

  // 6. Payment verify edge cases & atomic claim
  const vAmbig = await jsonReq(baseUrl, '/api/verify', {
    method: 'POST',
    headers: authHeaders,
    body: { amount: '100.00' },
  });
  assert.equal(vAmbig.status, 400);
  assert.equal(vAmbig.json.error, 'REJECT_AMBIGUOUS');

  const vZero = await jsonReq(baseUrl, '/api/verify', {
    method: 'POST',
    headers: authHeaders,
    body: { trx_id: 'BK9X12AB34', amount: '0' },
  });
  assert.equal(vZero.status, 400);
  assert.equal(vZero.json.error, 'INVALID_AMOUNT');

  // Short sender_suffix (<4 chars) rejected (M3), and >=4-char regex injection must NOT match
  const vShort = await jsonReq(baseUrl, '/api/verify', {
    method: 'POST',
    headers: authHeaders,
    body: { sender_suffix: '.*', amount: '100.00' },
  });
  assert.equal(vShort.status, 400);
  assert.equal(vShort.json.error, 'INVALID_SENDER_SUFFIX');

  const vRegex = await jsonReq(baseUrl, '/api/verify', {
    method: 'POST',
    headers: authHeaders,
    body: { sender_suffix: '.*.*', amount: '100.00' },
  });
  assert.equal(vRegex.status, 404);

  const vUnder = await jsonReq(baseUrl, '/api/verify', {
    method: 'POST',
    headers: authHeaders,
    body: { trx_id: 'bk9x12ab34', amount: '1500.00' },
  });
  assert.equal(vUnder.status, 400);
  assert.equal(vUnder.json.error, 'REJECT_UNDERPAID');

  // Insert second UNUSED payment with same suffix `5678` to verify 409 ambiguity
  await jsonReq(baseUrl, '/api/device/sms', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${process.env.DEVICE_TOKEN}`,
      'X-Device-Id': 'pixel-ws-01',
    },
    body: {
      sender: 'bKash',
      body: 'You have received Tk 300.00 from 01812345678. TrxID BK9X99ZZ88.',
      timestamp: smsTs + 10000,
    },
  });
  const vMulti = await jsonReq(baseUrl, '/api/verify', {
    method: 'POST',
    headers: authHeaders,
    body: { sender_suffix: '5678', amount: '100.00' },
  });
  assert.equal(vMulti.status, 409);
  assert.equal(vMulti.json.error, 'REJECT_AMBIGUOUS');

  // Claim uniquely with trx_id (case-insensitive)
  const vClaim = await jsonReq(baseUrl, '/api/verify', {
    method: 'POST',
    headers: authHeaders,
    body: { trx_id: 'bk9x12ab34', amount: '1,250.50' },
  });
  assert.equal(vClaim.status, 200);
  assert.equal(vClaim.json.status, 'SUCCESS');
  assert.equal(vClaim.json.payment.status, 'CLAIMED');

  // Double-claim must fail with exact 409 REJECT_ALREADY_CLAIMED
  const vAgain = await jsonReq(baseUrl, '/api/verify', {
    method: 'POST',
    headers: authHeaders,
    body: { trx_id: 'BK9X12AB34', amount: '1250.50' },
  });
  assert.equal(vAgain.status, 409);
  assert.equal(vAgain.json.error, 'REJECT_ALREADY_CLAIMED');

  // Expired payment (>48h old) must fail with exact 410 REJECT_EXPIRED
  const oldTs = Date.now() - 50 * 60 * 60 * 1000;
  await jsonReq(baseUrl, '/api/device/sms', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${process.env.DEVICE_TOKEN}`,
      'X-Device-Id': 'pixel-ws-01',
    },
    body: {
      sender: 'bKash',
      body: 'You have received Tk 200.00 from 01911223344. TrxID BKOLD48H99.',
      timestamp: oldTs,
    },
  });
  const vExpired = await jsonReq(baseUrl, '/api/verify', {
    method: 'POST',
    headers: authHeaders,
    body: { trx_id: 'BKOLD48H99', amount: '200.00' },
  });
  assert.equal(vExpired.status, 410);
  assert.equal(vExpired.json.error, 'REJECT_EXPIRED');

  // 7. HTTP polling device lifecycle (Vercel dual-transport flow)
  const httpDevHeaders = {
    Authorization: `Bearer ${process.env.DEVICE_TOKEN}`,
    'X-Device-Id': 'http-sim-02',
  };
  await jsonReq(baseUrl, '/api/device/heartbeat', {
    method: 'POST',
    headers: httpDevHeaders,
    body: { battery_level: 88, is_charging: false },
  });

  const qTrig = await jsonReq(baseUrl, '/api/trigger', {
    method: 'POST',
    headers: authHeaders,
    body: { device_id: 'http-sim-02', ussd_code: '*121#', execution_method: 'TELEPHONY' },
  });
  assert.equal(qTrig.status, 202);
  assert.equal(qTrig.json.status, 'QUEUED');
  assert.equal(qTrig.json.delivery, 'http_poll');
  const httpExecId = qTrig.json.execution_id;

  const poll1 = await jsonReq(baseUrl, '/api/ussd/pending', { headers: httpDevHeaders });
  assert.equal(poll1.status, 200);
  assert.equal(poll1.json.length, 1);
  assert.equal(poll1.json[0].execution_id, httpExecId);

  // Second poll must not duplicate claimed command
  const poll2 = await jsonReq(baseUrl, '/api/ussd/pending', { headers: httpDevHeaders });
  assert.equal(poll2.status, 200);
  assert.equal(poll2.json.length, 0);

  // Post execution response over HTTP
  const respPost = await jsonReq(baseUrl, '/api/ussd/response', {
    method: 'POST',
    headers: httpDevHeaders,
    body: { execution_id: httpExecId, status: 'success', response: 'Main Bal: Tk 99.00' },
  });
  assert.equal(respPost.status, 200);

  const execStatus = await jsonReq(baseUrl, `/api/executions/${httpExecId}`, {
    headers: authHeaders,
  });
  assert.equal(execStatus.status, 200);
  assert.equal(execStatus.json.status, 'success');
  assert.equal(execStatus.json.final_response, 'Main Bal: Tk 99.00');

  // Offline device rejected with 404
  const offTrig = await jsonReq(baseUrl, '/api/trigger', {
    method: 'POST',
    headers: authHeaders,
    body: { device_id: 'never-seen-device', ussd_code: '*121#' },
  });
  assert.equal(offTrig.status, 404);
  assert.equal(offTrig.json.error, 'DEVICE_OFFLINE');

  // 8. Scripts CRUD + missing template variable rejection
  const savedScript = await jsonReq(baseUrl, '/api/scripts', {
    method: 'POST',
    headers: authHeaders,
    body: {
      name: 'Test Flow',
      ussd_code: '*247#',
      steps: ['1', '{{RECIPIENT}}', '{{AMOUNT}}'],
      success_pattern: 'ok',
    },
  });
  assert.equal(savedScript.status, 201);
  assert.ok(savedScript.json.id);

  const missVar = await jsonReq(baseUrl, '/api/trigger', {
    method: 'POST',
    headers: authHeaders,
    body: {
      device_id: 'pixel-ws-01',
      script_id: savedScript.json.id,
      variables: { RECIPIENT: '01711111111' },
    },
  });
  assert.equal(missVar.status, 400);
  assert.equal(missVar.json.error, 'MISSING_VARIABLES');
  assert.deepEqual(missVar.json.missing_variables, ['AMOUNT']);

  // Delete created script
  const delScript = await jsonReq(baseUrl, `/api/scripts/${savedScript.json.id}`, {
    method: 'DELETE',
    headers: authHeaders,
  });
  assert.equal(delScript.status, 200);

  // 9. /api/sync snapshot contains all unified fields
  const sync = await jsonReq(baseUrl, '/api/sync', { headers: authHeaders });
  assert.equal(sync.status, 200);
  assert.ok(Array.isArray(sync.json.devices));
  assert.ok(Array.isArray(sync.json.payments));
  assert.ok(Array.isArray(sync.json.scripts));
  assert.ok(Array.isArray(sync.json.methods));
  assert.ok(Array.isArray(sync.json.ussd_logs));
  assert.ok(Array.isArray(sync.json.sms_logs));
  assert.ok(Array.isArray(sync.json.device_logs));
  assert.equal(sync.json.credentials.apiKeyConfigured, true);
  assert.equal(sync.json.credentials.webhookSigningConfigured, true);
  assert.equal(sync.json.credentials.deviceAuthConfigured, true);

  // 10. v2.1 Remote device config (clamp + WS push + 403 cross-device check + HTTP heartbeat piggyback)
  const wsCfgSave = await jsonReq(baseUrl, '/api/devices/pixel-ws-01/config', {
    method: 'PUT',
    headers: authHeaders,
    body: {
      transport_mode: 'WEBSOCKET',
      auto_wake_and_home: true,
      poll_active_ms: 9000,
      poll_idle_ms: 5000,
      poll_deep_ms: 4000,
    },
  });
  assert.equal(wsCfgSave.status, 200);
  assert.equal(wsCfgSave.json.delivery, 'websocket');
  assert.ok(wsCfgSave.json.config.version >= 2);
  assert.ok(wsCfgSave.json.config.poll_active_ms <= wsCfgSave.json.config.poll_idle_ms);
  assert.ok(wsCfgSave.json.config.poll_idle_ms <= wsCfgSave.json.config.poll_deep_ms);

  const wsCfgPush = await waitForEvent(devMessages, (m) => m.type === 'CONFIG_UPDATE');
  assert.equal(wsCfgPush.config.version, wsCfgSave.json.config.version);

  // Device reading its OWN config -> 200; reading ANOTHER device's config -> 403
  const ownCfg = await jsonReq(baseUrl, '/api/devices/http-sim-02/config', {
    headers: httpDevHeaders,
  });
  assert.equal(ownCfg.status, 200);
  const crossCfg = await jsonReq(baseUrl, '/api/devices/pixel-ws-01/config', {
    headers: httpDevHeaders,
  });
  assert.equal(crossCfg.status, 403);

  // HTTP-poll device config + remote action piggybacked on heartbeat
  const httpCfgSave = await jsonReq(baseUrl, '/api/devices/http-sim-02/config', {
    method: 'PUT',
    headers: authHeaders,
    body: { sms_forward_enabled: false, paused: true },
  });
  assert.equal(httpCfgSave.status, 200);
  assert.equal(httpCfgSave.json.delivery, 'next_heartbeat');

  // Paused device rejects trigger with 409 DEVICE_PAUSED
  const pausedTrig = await jsonReq(baseUrl, '/api/trigger', {
    method: 'POST',
    headers: authHeaders,
    body: { device_id: 'http-sim-02', ussd_code: '*121#' },
  });
  assert.equal(pausedTrig.status, 409);
  assert.equal(pausedTrig.json.error, 'DEVICE_PAUSED');

  // Unpause for remaining queue tests
  await jsonReq(baseUrl, '/api/devices/http-sim-02/config', {
    method: 'PUT',
    headers: authHeaders,
    body: { paused: false },
  });

  // Invalid action rejected
  const badAct = await jsonReq(baseUrl, '/api/devices/http-sim-02/actions', {
    method: 'POST',
    headers: authHeaders,
    body: { action: 'format_phone' },
  });
  assert.equal(badAct.status, 400);

  // Valid remote action queued for HTTP device & pushed live for WS device
  const qAct = await jsonReq(baseUrl, '/api/devices/http-sim-02/actions', {
    method: 'POST',
    headers: authHeaders,
    body: { action: 'wake_home' },
  });
  assert.equal(qAct.status, 202);
  assert.equal(qAct.json.delivery, 'next_heartbeat');

  const wsAct = await jsonReq(baseUrl, '/api/devices/pixel-ws-01/actions', {
    method: 'POST',
    headers: authHeaders,
    body: { action: 'sync_sms' },
  });
  assert.equal(wsAct.status, 200);
  assert.equal(wsAct.json.delivery, 'websocket');
  await waitForEvent(devMessages, (m) => m.type === 'DEVICE_ACTION' && m.action === 'sync_sms');

  // Heartbeat with stale config_version=0 returns config + drains queued action once
  const hbStale = await jsonReq(baseUrl, '/api/device/heartbeat', {
    method: 'POST',
    headers: httpDevHeaders,
    body: { battery_level: 95, is_charging: true, battery_temp_c: 31.4, is_device_secure: false, config_version: 0 },
  });
  assert.equal(hbStale.status, 200);
  assert.ok(hbStale.json.config, 'Stale heartbeat should include piggybacked config');
  assert.equal(hbStale.json.actions.length, 1);
  assert.equal(hbStale.json.actions[0].action, 'wake_home');

  // Next heartbeat with current config_version omits config & actions are empty
  const hbFresh = await jsonReq(baseUrl, '/api/device/heartbeat', {
    method: 'POST',
    headers: httpDevHeaders,
    body: { config_version: hbStale.json.config.version },
  });
  assert.equal(hbFresh.status, 200);
  assert.equal(hbFresh.json.config, undefined);
  assert.equal(hbFresh.json.actions.length, 0);

  // 11. v2.1 Anti-spam guards: Idempotency-Key, 3s duplicate burst, max 15 steps, cancel, queue full (10)
  const tooManySteps = await jsonReq(baseUrl, '/api/trigger', {
    method: 'POST',
    headers: authHeaders,
    body: { device_id: 'http-sim-02', ussd_code: '*247#', steps: Array(16).fill('1') },
  });
  assert.equal(tooManySteps.status, 400);
  assert.equal(tooManySteps.json.error, 'TOO_MANY_STEPS');

  const idempHeaders = { ...authHeaders, 'Idempotency-Key': 'order-unique-9001' };
  const t1 = await jsonReq(baseUrl, '/api/trigger', {
    method: 'POST',
    headers: idempHeaders,
    body: { device_id: 'http-sim-02', ussd_code: '*555#', steps: ['1'] },
  });
  assert.equal(t1.status, 202);
  const t1Replay = await jsonReq(baseUrl, '/api/trigger', {
    method: 'POST',
    headers: idempHeaders,
    body: { device_id: 'http-sim-02', ussd_code: '*555#', steps: ['1'] },
  });
  assert.equal(t1Replay.status, 202);
  assert.equal(t1Replay.headers.get('x-idempotent-replay'), 'true');
  assert.equal(t1Replay.json.execution_id, t1.json.execution_id);

  // 3s duplicate burst rejected without Idempotency-Key
  const tBurst = await jsonReq(baseUrl, '/api/trigger', {
    method: 'POST',
    headers: authHeaders,
    body: { device_id: 'http-sim-02', ussd_code: '*555#', steps: ['1'] },
  });
  assert.equal(tBurst.status, 409);
  assert.equal(tBurst.json.error, 'DUPLICATE_BURST');

  // Cancel queued command
  const cancelRes = await jsonReq(baseUrl, `/api/executions/${t1.json.execution_id}/cancel`, {
    method: 'POST',
    headers: authHeaders,
  });
  assert.equal(cancelRes.status, 200);
  const afterCancel = await jsonReq(baseUrl, `/api/executions/${t1.json.execution_id}`, {
    headers: authHeaders,
  });
  assert.equal(afterCancel.json.status, 'cancelled');

  // Fill device queue to 10 pending -> 11th returns 429 DEVICE_QUEUE_FULL
  for (let i = 0; i < 10; i++) {
    const q = await jsonReq(baseUrl, '/api/trigger', {
      method: 'POST',
      headers: authHeaders,
      body: { device_id: 'http-sim-02', ussd_code: `*70${i}#`, allow_duplicate: true },
    });
    assert.equal(q.status, 202, `Queue item ${i} should succeed`);
  }
  const q11 = await jsonReq(baseUrl, '/api/trigger', {
    method: 'POST',
    headers: authHeaders,
    body: { device_id: 'http-sim-02', ussd_code: '*799#', allow_duplicate: true },
  });
  assert.equal(q11.status, 429);
  assert.equal(q11.json.error, 'DEVICE_QUEUE_FULL');

  // 12. v2.1 SSRF metadata block & ReDoS nested quantifier guard
  const ssrfMeta = await jsonReq(baseUrl, '/api/methods', {
    method: 'POST',
    headers: authHeaders,
    body: {
      name: 'Meta',
      identifier: 'ssrf_meta',
      webhook_url: 'http://169.254.169.254/latest/meta-data/',
      extractors: [{ field_name: 'amount', regex: '(\\d+)', group_index: 1 }],
    },
  });
  assert.equal(ssrfMeta.status, 400);

  const redos = await jsonReq(baseUrl, '/api/methods', {
    method: 'POST',
    headers: authHeaders,
    body: {
      name: 'ReDoS',
      identifier: 'redos_test',
      extractors: [{ field_name: 'amount', regex: '(a+)+b', group_index: 1 }],
    },
  });
  assert.equal(redos.status, 400);

  // 13. v2.1 Delete device
  const delDev = await jsonReq(baseUrl, '/api/devices/http-sim-02', {
    method: 'DELETE',
    headers: authHeaders,
  });
  assert.equal(delDev.status, 200);
  assert.equal(delDev.json.deleted, true);

  devWs2.close();
  uiWs.close();
});

test('Sliding-window rate limiter enforces 429 RATE_LIMITED with Retry-After', () => {
  const { SlidingWindowLimiter } = require('../core/ratelimit');
  const prev = process.env.DISABLE_RATE_LIMIT;
  delete process.env.DISABLE_RATE_LIMIT;
  try {
    const lim = new SlidingWindowLimiter({ maxBuckets: 16 });
    const now = Date.now();
    assert.equal(lim.check('1.2.3.4', 2, 60_000, now).allowed, true);
    assert.equal(lim.check('1.2.3.4', 2, 60_000, now + 10).allowed, true);
    const third = lim.check('1.2.3.4', 2, 60_000, now + 20);
    assert.equal(third.allowed, false);
    assert.ok(third.retryAfterSec >= 1);
  } finally {
    if (prev !== undefined) process.env.DISABLE_RATE_LIMIT = prev;
  }
});

test('Vercel Services backend entrypoint fails closed with 503 when env vars or DB URI are missing', () => {
  const repoRoot = path.resolve(__dirname, '..', '..', '..');
  const probeScript = `
    const http = require('node:http');
    const app = require('./backends/node/app.js');
    const srv = http.createServer(app);
    srv.listen(0, '127.0.0.1', async () => {
      const base = 'http://127.0.0.1:' + srv.address().port;
      const rootApi = await fetch(base + '/api').then(async r => ({ s: r.status, b: await r.json() }));
      const h = await fetch(base + '/api/health').then(async r => ({ s: r.status, b: await r.json() }));
      const l = await fetch(base + '/api/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'pw' })
      }).then(async r => ({ s: r.status, b: await r.json() }));
      const sync = await fetch(base + '/api/sync', {
        headers: l.b && l.b.token ? { Authorization: 'Bearer ' + l.b.token } : {}
      }).then(async r => ({ s: r.status, b: await r.json() }));
      srv.close(() => {
        console.log(JSON.stringify({ rootApi, h, l, sync }));
      });
    });
  `;

  // Case A: VERCEL=1 with NO auth env vars -> 503 AUTH_NOT_CONFIGURED (and bare /api -> JSON 404)
  const outNoAuth = JSON.parse(
    execFileSync(process.execPath, ['-e', probeScript], {
      cwd: repoRoot,
      env: { PATH: process.env.PATH, VERCEL: '1' },
      encoding: 'utf8',
    })
  );
  assert.equal(outNoAuth.rootApi.s, 404);
  assert.equal(outNoAuth.rootApi.b.error, 'NOT_FOUND');
  assert.equal(outNoAuth.h.b.engine, 'vercel');
  assert.equal(outNoAuth.h.b.realtime, 'polling');
  assert.equal(outNoAuth.h.b.auth_configured, false);
  assert.equal(outNoAuth.l.s, 503);
  assert.equal(outNoAuth.l.b.error, 'AUTH_NOT_CONFIGURED');

  // Case B: VERCEL=1 with auth env vars but NO POSTGRES_URL / MONGODB_URI -> login OK, /api/sync -> 503 STORAGE_NOT_CONFIGURED
  const outNoDb = JSON.parse(
    execFileSync(process.execPath, ['-e', probeScript], {
      cwd: repoRoot,
      env: {
        PATH: process.env.PATH,
        VERCEL: '1',
        ADMIN_PASSWORD: 'pw',
        JWT_SECRET: 'secret-value-for-vercel-test-only',
      },
      encoding: 'utf8',
    })
  );
  assert.equal(outNoDb.h.b.storage, 'unconfigured');
  assert.equal(outNoDb.l.s, 200);
  assert.equal(outNoDb.sync.s, 503);
  assert.equal(outNoDb.sync.b.error, 'STORAGE_NOT_CONFIGURED');
});

test('vercel.json conforms to single-project Vercel Services schema and routing rules', () => {
  const repoRoot = path.resolve(__dirname, '..', '..', '..');
  const cfg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'vercel.json'), 'utf8'));

  // Disallowed legacy / ambiguous top-level keys when `services` is configured
  const forbiddenTopLevel = [
    'version',
    'builds',
    'experimentalServices',
    'experimentalServicesV2',
    'functions',
    'installCommand',
    'buildCommand',
    'devCommand',
    'ignoreCommand',
    'outputDirectory',
    'framework',
  ];
  for (const key of forbiddenTopLevel) {
    assert.equal(key in cfg, false, `vercel.json must not set top-level "${key}" with services`);
  }

  assert.ok(cfg.services && typeof cfg.services === 'object', 'vercel.json must define services');
  const serviceNameRe = /^[a-z]([a-z_-]*[a-z])?$/;
  const allowedServiceKeys = new Set([
    'root',
    'framework',
    'runtime',
    'entrypoint',
    'command',
    'installCommand',
    'buildCommand',
    'devCommand',
    'ignoreCommand',
    'outputDirectory',
    'bindings',
    'functions',
    'headers',
    'redirects',
    'rewrites',
    'routes',
    'cleanUrls',
    'trailingSlash',
  ]);

  for (const [name, svc] of Object.entries(cfg.services)) {
    assert.ok(name.length <= 64 && serviceNameRe.test(name), `Invalid service name "${name}"`);
    assert.equal(typeof svc.root, 'string');
    assert.ok(svc.root.length > 0 && !svc.root.startsWith('/') && !svc.root.includes('..'));
    assert.ok(fs.existsSync(path.join(repoRoot, svc.root)), `Service root missing: ${svc.root}`);
    for (const k of Object.keys(svc)) {
      assert.ok(allowedServiceKeys.has(k), `Disallowed key "${k}" on service "${name}"`);
    }
    if (svc.functions) {
      for (const fnCfg of Object.values(svc.functions)) {
        if ('includeFiles' in fnCfg) assert.equal(typeof fnCfg.includeFiles, 'string');
        if ('excludeFiles' in fnCfg) assert.equal(typeof fnCfg.excludeFiles, 'string');
      }
    }
  }

  // Backend Express service entrypoint exists and imports express directly for @vercel/express & @vercel/backends
  const backend = cfg.services.backend;
  assert.equal(backend.root, 'backends/node');
  assert.equal(backend.framework, 'express');
  assert.equal(backend.entrypoint, 'app.js');
  const entrySource = fs.readFileSync(path.join(repoRoot, backend.root, backend.entrypoint), 'utf8');
  assert.match(entrySource, /(?:from|require|import)\s*(?:\(\s*)?["']express["']\s*(?:\))?/);

  // Dashboard Vite service configuration (optional service-scoped rewrites allowed)
  const dashboard = cfg.services.dashboard;
  assert.equal(dashboard.root, 'dashboard');
  assert.equal(dashboard.framework, 'vite');
  assert.equal(dashboard.outputDirectory, 'dist');
  if (dashboard.rewrites !== undefined) {
    assert.ok(Array.isArray(dashboard.rewrites));
  }

  // Public top-level rewrites must target declared services and route /api before /(.*)
  assert.ok(Array.isArray(cfg.rewrites) && cfg.rewrites.length >= 3);
  for (const r of cfg.rewrites) {
    assert.equal(typeof r.destination, 'object');
    assert.ok(r.destination.service in cfg.services, `Unknown target service: ${r.destination.service}`);
  }
  const idxApiExact = cfg.rewrites.findIndex((r) => r.source === '/api' && r.destination.service === 'backend');
  const idxApiWild = cfg.rewrites.findIndex((r) => r.source === '/api/(.*)' && r.destination.service === 'backend');
  const idxCatchAll = cfg.rewrites.findIndex((r) => r.source === '/(.*)' && r.destination.service === 'dashboard');
  assert.ok(idxApiExact >= 0 && idxApiWild >= 0 && idxCatchAll >= 0);
  assert.ok(idxApiExact < idxCatchAll && idxApiWild < idxCatchAll, '/api rewrites must precede /(.*) catch-all');
});

test('EPA v2.2.0 security & audit hardening suite (C1-C3, H1-H7, M2-M4, M8, M10-M12, L3-L5, audit)', async (t) => {
  const { isValidWebhookUrl, csvEscapeCell, assertSafeRegexPattern } = require('../core/extractor');
  const { getClientIp } = require('../core/ratelimit');

  // M4: Strict <= 2 decimal places
  assert.equal(parseAmountToMinor('100.123'), null);
  assert.equal(parseAmountToMinor('100.12'), 10012);
  assert.equal(parseAmountToMinor('100.1'), 10010);

  // M10: CSV formula injection escaping
  assert.equal(csvEscapeCell('=SUM(A1:A2)'), '"\'=SUM(A1:A2)"');
  assert.equal(csvEscapeCell('+1234'), '"\'+1234"');
  assert.equal(csvEscapeCell('-cmd'), '"\'-cmd"');
  assert.equal(csvEscapeCell('@evil'), '"\'@evil"');
  assert.equal(csvEscapeCell('normal'), '"normal"');

  // M11: ReDoS guard
  assert.throws(() => assertSafeRegexPattern('(a+)+$'));
  assert.doesNotThrow(() => assertSafeRegexPattern('(?i)TrxID\\s+([A-Z0-9]+)'));

  // H2: SSRF validator blocks metadata, userinfo, CGNAT, loopback, IPv4-mapped IPv6 in production
  const prevNodeEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  assert.equal(isValidWebhookUrl('http://169.254.169.254/latest/meta-data/'), false);
  assert.equal(isValidWebhookUrl('https://user:pass@example.com/hook'), false);
  assert.equal(isValidWebhookUrl('http://100.64.0.1/hook'), false);
  assert.equal(isValidWebhookUrl('http://127.0.0.1/hook'), false);
  assert.equal(isValidWebhookUrl('http://[::ffff:169.254.169.254]/hook'), false);
  assert.equal(isValidWebhookUrl('http://[::ffff:127.0.0.1]/hook'), false);
  assert.equal(isValidWebhookUrl('https://hooks.example.com/epa'), true);
  process.env.NODE_ENV = prevNodeEnv;

  // H5: Proxy headers ignored unless TRUST_PROXY=1
  const origTrust = process.env.TRUST_PROXY;
  delete process.env.TRUST_PROXY;
  const fakeReq = {
    headers: { 'x-forwarded-for': '203.0.113.99' },
    socket: { remoteAddress: '198.51.100.7' },
  };
  assert.equal(getClientIp(fakeReq), '198.51.100.7');
  process.env.TRUST_PROXY = '1';
  assert.equal(getClientIp(fakeReq), '203.0.113.99');
  if (origTrust === undefined) delete process.env.TRUST_PROXY;
  else process.env.TRUST_PROXY = origTrust;

  // C3: Prod fail-closed device auth + per-device token binding check in subprocess
  const prodProbe = `
    const http = require('node:http');
    const { createApp } = require('./backends/node/core/app');
    const { FileStore } = require('./backends/node/core/store');
    (async () => {
      const store = new FileStore(process.env.DATA_FILE);
      await store.init();
      const app = createApp({ getStore: async () => store, isServerless: false });
      const srv = http.createServer(app);
      srv.listen(0, '127.0.0.1', async () => {
        const base = 'http://127.0.0.1:' + srv.address().port;
        const r = await fetch(base + '/api/device/heartbeat', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Device-Id': 'dev-1' },
          body: '{}'
        });
        console.log(JSON.stringify({ status: r.status, body: await r.json() }));
        srv.close();
      });
    })();
  `;
  const tmpSec = fs.mkdtempSync(path.join(os.tmpdir(), 'epa-sec-'));
  const secDataFile = path.join(tmpSec, 'store.json');
  const prodOut = JSON.parse(
    execFileSync(process.execPath, ['-e', prodProbe], {
      cwd: path.resolve(__dirname, '..', '..', '..'),
      env: {
        PATH: process.env.PATH,
        NODE_ENV: 'production',
        ADMIN_PASSWORD: 'pw',
        JWT_SECRET: 'long-prod-jwt-secret-minimum-32-chars',
        DATA_FILE: path.join(tmpSec, 'prod.json'),
      },
      encoding: 'utf8',
    })
  );
  assert.equal(prodOut.status, 503);
  assert.equal(prodOut.body.error, 'DEVICE_AUTH_NOT_CONFIGURED');

  // Spin up dedicated v2.2 test server with per-device token bindings (DEVICE_TOKENS)
  const prevDevTokens = process.env.DEVICE_TOKENS;
  process.env.DEVICE_TOKENS = 'phone-a:tok_alpha,phone-b:tok_beta';

  const whHits = [];
  const whSrv = http.createServer((req, res) => {
    const buf = [];
    req.on('data', (c) => buf.push(c));
    req.on('end', () => {
      whHits.push({
        id: req.headers['x-gateway-delivery-id'],
        body: JSON.parse(Buffer.concat(buf).toString('utf8')),
      });
      res.writeHead(200);
      res.end('ok');
    });
  });
  await new Promise((r) => whSrv.listen(0, '127.0.0.1', r));
  const whUrl = `http://127.0.0.1:${whSrv.address().port}/hook`;

  const store = new FileStore(secDataFile);
  await store.init();
  const inst = createStandaloneServer({ getStore: async () => store });
  await new Promise((r) => inst.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${inst.server.address().port}`;
  const wsBase = `ws://127.0.0.1:${inst.server.address().port}`;

  t.after(async () => {
    if (prevDevTokens === undefined) delete process.env.DEVICE_TOKENS;
    else process.env.DEVICE_TOKENS = prevDevTokens;
    await inst.close();
    await new Promise((r) => whSrv.close(r));
    fs.rmSync(tmpSec, { recursive: true, force: true });
  });

  // L3: /api/health is redacted & reports v2.2.0 + device_auth_configured
  const health = await jsonReq(base, '/api/health');
  assert.equal(health.status, 200);
  assert.equal(health.json.version, '2.2.0');
  assert.equal(health.json.device_auth_configured, true);
  assert.equal(health.json.missing_env, undefined);
  assert.equal(health.json.using_dev_defaults, undefined);

  const login = await jsonReq(base, '/api/login', {
    method: 'POST',
    body: { username: 'admin', password: process.env.ADMIN_PASSWORD },
  });
  const adminHdr = { Authorization: `Bearer ${login.json.token}` };
  const apiKeyHdr = { 'X-API-Key': process.env.API_KEY };

  // H3: Scoped API key blocked from admin-only endpoints (403 ADMIN_ONLY) and /ui WS
  for (const [m, p] of [
    ['GET', '/api/sync'],
    ['GET', '/api/methods'],
    ['GET', '/api/credentials'],
    ['GET', '/api/audit'],
    ['GET', '/api/sms'],
    ['GET', '/api/payments/export.csv'],
    ['DELETE', '/api/devices/phone-a'],
  ]) {
    const r = await jsonReq(base, p, { method: m, headers: apiKeyHdr });
    assert.equal(r.status, 403, `Expected 403 on ${m} ${p}, got ${r.status}`);
    assert.equal(r.json.error, 'ADMIN_ONLY');
  }
  const uiApiWs = new WebSocket(`${wsBase}/ui?token=${encodeURIComponent(process.env.API_KEY)}`);
  await assert.rejects(() => waitForWsOpen(uiApiWs), /WS_HTTP_40[13]/);

  // Open admin UI WS to assert L5 PAYMENT_DETECTED broadcast on /api/verify
  const uiEvents = [];
  const uiWs = new WebSocket(`${wsBase}/ui?token=${encodeURIComponent(login.json.token)}`);
  uiWs.on('message', (d) => uiEvents.push(JSON.parse(d.toString())));
  await waitForWsOpen(uiWs);
  t.after(() => uiWs.close());

  // C3: Per-device token binding rejects mismatched X-Device-Id, accepts X-Device-Token
  const wrongBind = await jsonReq(base, '/api/device/heartbeat', {
    method: 'POST',
    headers: { 'X-Device-Token': 'tok_alpha', 'X-Device-Id': 'phone-b' },
    body: {},
  });
  assert.equal(wrongBind.status, 403);

  const okBindA = await jsonReq(base, '/api/device/heartbeat', {
    method: 'POST',
    headers: { 'X-Device-Token': 'tok_alpha', 'X-Device-Id': 'phone-a' },
    body: {},
  });
  assert.equal(okBindA.status, 200);
  await jsonReq(base, '/api/device/heartbeat', {
    method: 'POST',
    headers: { 'X-Device-Token': 'tok_beta', 'X-Device-Id': 'phone-b' },
    body: {},
  });

  // Wire webhook URL on default bkash rule
  const methods = (await jsonReq(base, '/api/methods', { headers: adminHdr })).json;
  const bkash = methods.find((m) => m.identifier === 'bkash');
  assert.deepEqual(bkash.allowed_senders, ['bKash']);
  await jsonReq(base, '/api/methods', {
    method: 'POST',
    headers: adminHdr,
    body: { ...bkash, webhook_url: whUrl },
  });

  // C1: Spoofed SMS from random mobile number pretending to be bKash MUST be rejected
  const spoofSms = await jsonReq(base, '/api/device/sms', {
    method: 'POST',
    headers: { 'X-Device-Token': 'tok_alpha', 'X-Device-Id': 'phone-a' },
    body: {
      sender: '+8801999999999',
      body: 'You have received Tk 9,999.00 from 01700000001. TrxID SPOOF001.',
      timestamp: Date.now(),
    },
  });
  assert.equal(spoofSms.status, 200);
  assert.equal(spoofSms.json.payments_extracted, 0);

  // C2: Outgoing bKash debit ("You have sent Tk ...") ignored by credit-only default rule
  const debitDefault = await jsonReq(base, '/api/device/sms', {
    method: 'POST',
    headers: { 'X-Device-Token': 'tok_alpha', 'X-Device-Id': 'phone-a' },
    body: {
      sender: 'bKash',
      body: 'You have sent Tk 500.00 to 01711111111. TrxID DEBITDEF1.',
      timestamp: Date.now(),
    },
  });
  assert.equal(debitDefault.json.payments_extracted, 0);

  // C2: Even when a custom rule matches a DEBIT text, status=RECORDED, no webhook, 400 REJECT_DEBIT
  await jsonReq(base, '/api/methods', {
    method: 'POST',
    headers: adminHdr,
    body: {
      name: 'Custom',
      identifier: 'custom_pay',
      allowed_senders: ['CUSTOM'],
      webhook_url: whUrl,
      extractors: [
        { field_name: 'amount', regex: '(?i)(?:sent|received)\\s+Tk\\s+([\\d.]+)', group_index: 1 },
        { field_name: 'trx_id', regex: '(?i)Ref\\s+([A-Z0-9]+)', group_index: 1 },
      ],
    },
  });
  await jsonReq(base, '/api/device/sms', {
    method: 'POST',
    headers: { 'X-Device-Token': 'tok_alpha', 'X-Device-Id': 'phone-a' },
    body: {
      sender: 'CUSTOM',
      body: 'You have sent Tk 250.00 to 01722222222. Ref DEB999.',
      timestamp: Date.now(),
    },
  });
  const verifyDebit = await jsonReq(base, '/api/verify', {
    method: 'POST',
    headers: apiKeyHdr,
    body: { trx_id: 'DEB999', amount: '250.00' },
  });
  assert.equal(verifyDebit.status, 400);
  assert.equal(verifyDebit.json.error, 'REJECT_DEBIT');
  assert.equal(whHits.length, 0, 'DEBIT payment must not fire webhook');

  // Genuine credit SMS with sim_slot=1
  const legSms = await jsonReq(base, '/api/device/sms', {
    method: 'POST',
    headers: { 'X-Device-Token': 'tok_alpha', 'X-Device-Id': 'phone-a' },
    body: {
      sender: 'bKash',
      body: 'You have received Tk 550.00 from 01712349876. TrxID REAL550.',
      timestamp: Date.now(),
      sim_slot: 1,
    },
  });
  assert.equal(legSms.json.payments_extracted, 1);

  // H3: Scoped API key strips raw_log from GET /api/payments; admin sees raw_log
  const merchPays = (await jsonReq(base, '/api/payments?method=bkash&status=UNUSED&q=REAL550', { headers: apiKeyHdr })).json;
  assert.equal(merchPays.length, 1);
  assert.equal(merchPays[0].sim_slot, 1);
  assert.equal(merchPays[0].raw_log, undefined);
  const adminPays = (await jsonReq(base, '/api/payments?method=bkash&status=UNUSED&q=REAL550', { headers: adminHdr })).json;
  assert.ok(adminPays[0].raw_log.includes('REAL550'));

  // M3: exact_amount rejects overpayment with 400 REJECT_OVERPAID
  const overpaidRej = await jsonReq(base, '/api/verify', {
    method: 'POST',
    headers: apiKeyHdr,
    body: { trx_id: 'REAL550', method: 'bkash', amount: '500.00', exact_amount: true },
  });
  assert.equal(overpaidRej.status, 400);
  assert.equal(overpaidRej.json.error, 'REJECT_OVERPAID');

  // M3 + L5: Verify with order_id succeeds, returns overpaid_minor=5000, broadcasts PAYMENT_DETECTED
  const claimed = await jsonReq(base, '/api/verify', {
    method: 'POST',
    headers: apiKeyHdr,
    body: { trx_id: 'REAL550', method: 'bkash', order_id: 'ORD-777', amount: '500.00' },
  });
  assert.equal(claimed.status, 200);
  assert.equal(claimed.json.replayed, false);
  assert.equal(claimed.json.overpaid_minor, 5000);
  assert.equal(claimed.json.payment.claimed_reference, 'ORD-777');
  assert.equal(claimed.json.payment.raw_log, undefined);

  await waitForEvent(
    uiEvents,
    (e) => e.type === 'PAYMENT_DETECTED' && e.payment?.trx_id === 'REAL550' && e.payment?.status === 'CLAIMED'
  );

  // M3: Idempotent replay by same order_id
  const replayed = await jsonReq(base, '/api/verify', {
    method: 'POST',
    headers: apiKeyHdr,
    body: { trx_id: 'REAL550', method: 'bkash', order_id: 'ORD-777', amount: '500.00' },
  });
  assert.equal(replayed.status, 200);
  assert.equal(replayed.json.replayed, true);
  assert.equal(replayed.headers.get('x-idempotent-replay'), 'true');

  // PATCH /api/payments/:id -> VOID blocks verify with 409 REJECT_VOIDED
  const payId = claimed.json.payment.internal_id;
  const voided = await jsonReq(base, `/api/payments/${payId}`, {
    method: 'PATCH',
    headers: adminHdr,
    body: { status: 'VOID', note: 'Disputed' },
  });
  assert.equal(voided.status, 200);
  assert.equal(voided.json.payment.status, 'VOID');
  const checkVoid = await jsonReq(base, '/api/verify', {
    method: 'POST',
    headers: apiKeyHdr,
    body: { trx_id: 'REAL550', amount: '500.00' },
  });
  assert.equal(checkVoid.status, 409);
  assert.equal(checkVoid.json.error, 'REJECT_VOIDED');

  // Manual webhook retry endpoint
  const retryWh = await jsonReq(base, `/api/payments/${payId}/retry-webhook`, {
    method: 'POST',
    headers: adminHdr,
  });
  assert.equal(retryWh.status, 200);
  assert.equal(retryWh.json.delivered, true);

  // Server CSV export endpoint (M10)
  const csvRes = await jsonReq(base, '/api/payments/export.csv?method=bkash', { headers: adminHdr });
  assert.equal(csvRes.status, 200);
  assert.ok(csvRes.text.includes('REAL550'));

  // H1 + M8 + H4 + H6: PIN redaction, success_pattern check, idempotency hash mismatch, ownership
  const scRes = await jsonReq(base, '/api/scripts', {
    method: 'POST',
    headers: adminHdr,
    body: {
      name: 'SendMoney',
      ussd_code: '*247#',
      steps: ['1', '{{PHONE}}', '{{AMOUNT}}', '{{PIN}}'],
      success_pattern: 'Send Money Tk .* successful',
    },
  });
  assert.equal(scRes.status, 201);

  const trig = await jsonReq(base, '/api/trigger', {
    method: 'POST',
    headers: { ...apiKeyHdr, 'Idempotency-Key': 'key-send-1' },
    body: {
      device_id: 'phone-a',
      script_id: scRes.json.id,
      variables: { PHONE: '01711112222', AMOUNT: '100', PIN: '98765' },
    },
  });
  assert.equal(trig.status, 202);
  assert.equal(trig.json.payload.steps[3], '••••', 'PIN must be masked in trigger response');
  const execId = trig.json.execution_id;

  // H4: Same Idempotency-Key with different payload -> 409 IDEMPOTENCY_KEY_MISMATCH
  const mismatch = await jsonReq(base, '/api/trigger', {
    method: 'POST',
    headers: { ...apiKeyHdr, 'Idempotency-Key': 'key-send-1' },
    body: {
      device_id: 'phone-a',
      script_id: scRes.json.id,
      variables: { PHONE: '01711112222', AMOUNT: '999', PIN: '98765' },
    },
  });
  assert.equal(mismatch.status, 409);
  assert.equal(mismatch.json.error, 'IDEMPOTENCY_KEY_MISMATCH');

  // Phone polls and receives unredacted PIN, while DB is scrubbed right after claim
  const pending = await jsonReq(base, '/api/ussd/pending', {
    headers: { 'X-Device-Token': 'tok_alpha', 'X-Device-Id': 'phone-a' },
  });
  assert.equal(pending.json.length, 1);
  assert.equal(pending.json[0].steps[3], '98765');

  const execView = await jsonReq(base, `/api/executions/${execId}`, { headers: apiKeyHdr });
  assert.equal(execView.json.steps[3], '••••');

  // H6: Unknown execution -> 404; wrong device -> 403
  const unkResp = await jsonReq(base, '/api/ussd/response', {
    method: 'POST',
    headers: { 'X-Device-Token': 'tok_alpha', 'X-Device-Id': 'phone-a' },
    body: { execution_id: 'exec_does_not_exist', status: 'success', response: 'ok' },
  });
  assert.equal(unkResp.status, 404);

  const wrongDevResp = await jsonReq(base, '/api/ussd/response', {
    method: 'POST',
    headers: { 'X-Device-Token': 'tok_beta', 'X-Device-Id': 'phone-b' },
    body: { execution_id: execId, status: 'success', response: 'spoof' },
  });
  assert.equal(wrongDevResp.status, 403);

  // M8: success_pattern mismatch converts device "success" to "failed"
  const failPattern = await jsonReq(base, '/api/ussd/response', {
    method: 'POST',
    headers: { 'X-Device-Token': 'tok_alpha', 'X-Device-Id': 'phone-a' },
    body: { execution_id: execId, status: 'success', response: 'Wrong PIN entered.' },
  });
  assert.equal(failPattern.status, 200);
  const afterFail = await jsonReq(base, `/api/executions/${execId}`, { headers: adminHdr });
  assert.equal(afterFail.json.status, 'failed');

  // H6: Terminal idempotency ignores duplicate report
  const dupTerm = await jsonReq(base, '/api/ussd/response', {
    method: 'POST',
    headers: { 'X-Device-Token': 'tok_alpha', 'X-Device-Id': 'phone-a' },
    body: { execution_id: execId, status: 'success', response: 'Send Money Tk 100 successful' },
  });
  assert.equal(dupTerm.status, 200);
  assert.equal(dupTerm.json.ignored, true);

  // H7: Deleting a WS-connected device immediately closes its socket
  const devWs = new WebSocket(`${wsBase}/ws?device_id=phone-b&token=tok_beta`);
  await waitForWsOpen(devWs);
  const closedPromise = new Promise((resolve) => devWs.once('close', resolve));
  const delRes = await jsonReq(base, '/api/devices/phone-b', { method: 'DELETE', headers: adminHdr });
  assert.equal(delRes.status, 200);
  await closedPromise;

  // Audit log recorded admin mutations
  const auditRows = (await jsonReq(base, '/api/audit?limit=50', { headers: adminHdr })).json;
  assert.ok(auditRows.some((a) => a.action === 'payment.status'));
  assert.ok(auditRows.some((a) => a.action === 'payment.retry_webhook'));
  assert.ok(auditRows.some((a) => a.action === 'device.delete'));

  // Device ping endpoint + persistent HTTP hit logs (/api/hits & /api/sync.audit_logs)
  const badPing = await jsonReq(base, '/api/device/ping', {
    headers: { 'X-Device-Id': 'phone-a', 'X-Device-Token': 'wrong_tok' },
  });
  assert.equal(badPing.status, 401);
  assert.equal(badPing.json.error, 'INVALID_DEVICE_TOKEN');

  const okPing = await jsonReq(base, '/api/device/ping', {
    headers: { 'X-Device-Id': 'phone-a', 'X-Device-Token': 'tok_alpha' },
  });
  assert.equal(okPing.status, 200);
  assert.equal(okPing.json.ok, true);
  assert.equal(okPing.json.device_id, 'phone-a');

  await new Promise((r) => setTimeout(r, 30));
  const errHits = (await jsonReq(base, '/api/hits?scope=errors&limit=50', { headers: adminHdr })).json;
  assert.ok(
    errHits.some((h) => h.target === 'GET /api/device/ping' && String(h.detail).includes('401') && String(h.detail).includes('INVALID_DEVICE_TOKEN')),
    'Expected 401 INVALID_DEVICE_TOKEN ping hit to be recorded in /api/hits'
  );
  const devHits = (await jsonReq(base, '/api/hits?scope=device&limit=50', { headers: adminHdr })).json;
  assert.ok(
    devHits.some((h) => h.target === 'GET /api/device/ping' && h.actor === 'phone-a' && String(h.detail).startsWith('200')),
    'Expected 200 ping hit to be recorded in /api/hits?scope=device'
  );
  const syncSnap = (await jsonReq(base, '/api/sync', { headers: adminHdr })).json;
  assert.ok(Array.isArray(syncSnap.audit_logs) && syncSnap.audit_logs.length > 0);

  // M2: Dispatched/running command older than 180s auto-expires to timeout
  await store.enqueueCommand({
    executionId: 'exec_stale_disp_1',
    deviceId: 'phone-a',
    payload: {
      execution_id: 'exec_stale_disp_1',
      ussd_code: '*247#',
      steps: ['1', '9999'],
      sensitive_indices: [1],
    },
    delivery: 'websocket',
    status: 'dispatched',
  });
  const staleCmd = store.state.ussd_commands.find((c) => c.execution_id === 'exec_stale_disp_1');
  staleCmd.updated_at = Date.now() - 200_000;
  await store.expireStaleCommands('phone-a');
  assert.equal(staleCmd.status, 'timeout');
  assert.equal(staleCmd.payload.steps[1], '••••');

  // Force-close running USSD (signals phone via X-EPA-Action), delete execution, and clear queue
  await store.enqueueCommand({
    executionId: 'exec_running_fc_1',
    deviceId: 'phone-a',
    payload: { execution_id: 'exec_running_fc_1', ussd_code: '*247#', steps: ['1'] },
    delivery: 'http_poll',
    status: 'running',
  });
  await store.enqueueCommand({
    executionId: 'exec_queued_clr_1',
    deviceId: 'phone-a',
    payload: { execution_id: 'exec_queued_clr_1', ussd_code: '*121#', steps: [] },
    delivery: 'http_poll',
    status: 'queued',
  });
  const activeList = (await jsonReq(base, '/api/executions', { headers: adminHdr })).json;
  assert.equal(activeList.length, 2);

  // Non-force cancel on running still returns 409
  const nonForce = await jsonReq(base, '/api/executions/exec_running_fc_1/cancel', {
    method: 'POST',
    headers: adminHdr,
  });
  assert.equal(nonForce.status, 409);

  // Force-close cancels running execution and queues cancel_ussd header for next /api/ussd/pending poll
  const fcRes = await jsonReq(base, '/api/executions/exec_running_fc_1/cancel', {
    method: 'POST',
    headers: adminHdr,
    body: { force: true },
  });
  assert.equal(fcRes.status, 200);
  assert.equal(fcRes.json.status, 'cancelled');
  assert.equal(fcRes.json.signaled_device, true);

  const pollHdrResp = await fetch(`${base}/api/ussd/pending`, {
    headers: { 'X-Device-Id': 'phone-a', 'X-Device-Token': 'tok_alpha' },
  });
  assert.equal(pollHdrResp.status, 200);
  assert.equal(pollHdrResp.headers.get('x-epa-action'), 'cancel_ussd');

  // Purge/delete single execution removes both command & logs
  const purgeExecRes = await jsonReq(base, '/api/executions/exec_running_fc_1?purge=1', {
    method: 'DELETE',
    headers: adminHdr,
  });
  assert.equal(purgeExecRes.status, 200);
  assert.equal(purgeExecRes.json.deleted, true);
  const afterDel = await jsonReq(base, '/api/executions/exec_running_fc_1', { headers: adminHdr });
  assert.equal(afterDel.status, 404);

  // Clear remaining active queue (with purge)
  const clrRes = await jsonReq(base, '/api/executions/clear', {
    method: 'POST',
    headers: adminHdr,
    body: { device_id: 'phone-a', purge: true },
  });
  assert.equal(clrRes.status, 200);
  assert.equal(clrRes.json.cleared, 1);
  const activeAfter = (await jsonReq(base, '/api/executions', { headers: adminHdr })).json;
  assert.equal(activeAfter.length, 0);

  // Full SMS box backfill, newest-first sorting, search/pagination, sync_all_sms action & delete
  const syncAllAct = await jsonReq(base, '/api/devices/phone-a/actions', {
    method: 'POST',
    headers: adminHdr,
    body: { action: 'sync_all_sms' },
  });
  assert.equal(syncAllAct.status, 202);
  const phoneAHdr = { 'X-Device-Id': 'phone-a', 'X-Device-Token': 'tok_alpha' };
  const hbDrainSyncAll = await jsonReq(base, '/api/device/heartbeat', {
    method: 'POST',
    headers: phoneAHdr,
    body: {},
  });
  assert.ok(
    Array.isArray(hbDrainSyncAll.json.actions) &&
      hbDrainSyncAll.json.actions.some((a) => a.action === 'sync_all_sms')
  );

  const oldTs = Date.now() - 10 * 24 * 60 * 60 * 1000;
  const recentTs = Date.now() - 15_000;
  const backfillRes = await jsonReq(base, '/api/device/sms', {
    method: 'POST',
    headers: phoneAHdr,
    body: {
      backfill: true,
      messages: [
        { sender: 'BankOTP', body: 'Your verification code is 482910', timestamp: recentTs, sim_slot: 0 },
        { sender: 'bKash', body: 'You have received Tk 999.00 from 01700000001. Fee Tk 0.00. Balance Tk 999.00. TrxID OLD999999', timestamp: oldTs, sim_slot: 1 },
      ],
    },
  });
  assert.equal(backfillRes.status, 200);
  assert.equal(backfillRes.json.inserted, 2);
  // Historical (>24h) backfill payment SMS must NOT create a stale UNUSED payment
  assert.equal(backfillRes.json.payments_extracted, 0);

  // Newest-first ordering even after backfilling an older SMS second
  const smsOrdered = await jsonReq(base, '/api/sms?device_id=phone-a', { headers: adminHdr });
  assert.equal(smsOrdered.status, 200);
  const idxRecent = smsOrdered.json.findIndex((m) => m.sender === 'BankOTP');
  const idxOld = smsOrdered.json.findIndex((m) => String(m.body || '').includes('OLD999999'));
  assert.ok(idxRecent !== -1 && idxOld !== -1 && idxRecent < idxOld);

  const smsPaged = await jsonReq(base, '/api/sms?paged=1&q=482910&device_id=phone-a', {
    headers: adminHdr,
  });
  assert.equal(smsPaged.status, 200);
  assert.equal(smsPaged.json.total, 1);
  assert.equal(smsPaged.json.items[0].sender, 'BankOTP');

  const delSmsId = smsPaged.json.items[0].id;
  const delSmsRes = await jsonReq(base, `/api/sms/${encodeURIComponent(delSmsId)}`, {
    method: 'DELETE',
    headers: adminHdr,
  });
  assert.equal(delSmsRes.status, 200);
  assert.equal(delSmsRes.json.deleted, true);
});
