'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'epa-stmt-flow-'));
process.env.NODE_ENV = 'test';
process.env.ADMIN_USERNAME = 'admin';
process.env.ADMIN_PASSWORD = 'super-secret-password';
process.env.JWT_SECRET = 'test-jwt-secret-32-bytes-minimum-ok';
process.env.API_KEY = 'epa_test_api_key_stmt_flow';
process.env.DEVICE_TOKEN = 'dev_tok_stmt_flow';
process.env.DATA_FILE = path.join(tmpDir, 'store.json');
process.env.DISABLE_RATE_LIMIT = '1';
delete process.env.POSTGRES_URL;
delete process.env.DATABASE_URL;
delete process.env.MONGODB_URI;
delete process.env.STORAGE_DRIVER;
delete process.env.VERCEL;

const { createStandaloneServer } = require('../server');
const { FileStore } = require('../core/store');

const PIN = '48213';
const BD_OFFSET = 6 * 60 * 60 * 1000;

// Build statement text relative to "now" so the 48-hour window works on any run date.
function bdParts(ms) {
  const d = new Date(ms + BD_OFFSET);
  const p = (n) => String(n).padStart(2, '0');
  return {
    short: `${p(d.getUTCDate())}/${p(d.getUTCMonth() + 1)}/${String(d.getUTCFullYear()).slice(2)}`,
    long: `${p(d.getUTCDate())}/${p(d.getUTCMonth() + 1)}/${d.getUTCFullYear()} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`,
  };
}

test('statement check: dials list, opens matching entry, saves payment once, retries bad replies', async (t) => {
  const store = new FileStore(process.env.DATA_FILE);
  const instance = createStandaloneServer({ getStore: async () => store });
  await new Promise((r) => instance.server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => instance.server.close(r)));
  const base = `http://127.0.0.1:${instance.server.address().port}`;

  const call = async (urlPath, { method = 'GET', token, apiKey, device, body } = {}) => {
    const headers = { Accept: 'application/json' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (token) headers.Authorization = `Bearer ${token}`;
    if (apiKey) headers['X-API-Key'] = apiKey;
    if (device) {
      headers['X-Device-Id'] = device;
      headers['X-Device-Token'] = process.env.DEVICE_TOKEN;
    }
    const res = await fetch(`${base}${urlPath}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : null };
  };

  const token = (await call('/api/login', {
    method: 'POST',
    body: { username: 'admin', password: 'super-secret-password' },
  })).json.token;

  // Phone is online and the PIN is saved
  await call('/api/device/heartbeat', { method: 'POST', device: 'phone-1', body: {} });
  await call('/api/secrets/pin', { method: 'PUT', token, body: { pin: PIN } });

  const now = Date.now();
  const today = bdParts(now);
  const yesterday = bdParts(now - 24 * 3600 * 1000);
  const trx = 'DLS0G77WFS';
  const LIST = [
    'Statement List:',
    `1.${today.short} Send Money -Tk 10.00`,
    `2.${yesterday.short} Cash Out -Tk -1000.00`,
    `3.${yesterday.short} Send Money -Tk 1020.00`,
    'n Next',
  ].join('\n');
  const DETAIL = [
    'Fee Tk 0.00',
    'From 01402502437',
    'To 01942789474',
    `TrxID ${trx}`,
    `At ${today.long}`,
  ].join('\n');

  // Access rules
  assert.equal((await call('/api/statement/check', { method: 'POST', body: { device_id: 'phone-1', amount: '10.00' } })).status, 401);
  assert.equal((await call('/api/statement/check', { method: 'POST', apiKey: process.env.API_KEY, body: { device_id: 'phone-1', amount: '10.00' } })).status, 403);
  assert.equal((await call('/api/statement/check', { method: 'POST', token, body: { amount: '10.00' } })).status, 400);
  assert.equal((await call('/api/statement/check', { method: 'POST', token, body: { device_id: 'phone-1', amount: 'abc' } })).json.error, 'INVALID_AMOUNT');

  // Start a check: the phone gets the list dial with the PIN as the third step
  const started = await call('/api/statement/check', { method: 'POST', token, body: { device_id: 'phone-1', amount: '10.00' } });
  assert.equal(started.status, 202);
  const listExec = started.json.execution_id;
  let pending = (await call('/api/ussd/pending', { device: 'phone-1' })).json;
  const listCmd = pending.find((c) => c.execution_id === listExec);
  assert.ok(listCmd, 'list dial queued for phone');
  assert.deepEqual(listCmd.steps, ['9', '2', PIN]);
  assert.equal(listCmd.ussd_code, '*247#');

  // Phone reports the list page -> one detail dial for the matching entry (index 1)
  await call('/api/ussd/response', {
    method: 'POST', device: 'phone-1',
    body: { execution_id: listExec, status: 'success', response: LIST },
  });
  pending = (await call('/api/ussd/pending', { device: 'phone-1' })).json;
  const detailCmd = pending.find((c) => c.purpose === 'statement_detail');
  assert.ok(detailCmd, 'detail dial queued');
  assert.deepEqual(detailCmd.steps, ['9', '2', PIN, '1']);

  // Phone reports the detail -> payment saved, claimable with the TrxID
  await call('/api/ussd/response', {
    method: 'POST', device: 'phone-1',
    body: { execution_id: detailCmd.execution_id, status: 'success', response: DETAIL },
  });
  let payments = await store.listPayments({ q: trx });
  assert.equal(payments.length, 1);
  assert.equal(payments[0].trx_id, trx);
  assert.equal(payments[0].amount_minor, 1000);
  assert.equal(payments[0].status, 'UNUSED');

  // The same detail reported again does not create a second payment
  const repeat = await call('/api/statement/check', { method: 'POST', token, body: { device_id: 'phone-1', amount: '10.00' } });
  const repeatList = (await call('/api/ussd/pending', { device: 'phone-1' })).json.find((c) => c.execution_id === repeat.json.execution_id);
  await call('/api/ussd/response', { method: 'POST', device: 'phone-1', body: { execution_id: repeat.json.execution_id, status: 'success', response: LIST } });
  const repeatDetail = (await call('/api/ussd/pending', { device: 'phone-1' })).json.find((c) => c.purpose === 'statement_detail');
  await call('/api/ussd/response', { method: 'POST', device: 'phone-1', body: { execution_id: repeatDetail.execution_id, status: 'success', response: DETAIL } });
  payments = await store.listPayments({ q: trx });
  assert.equal(payments.length, 1, 'no duplicate payment for the same TrxID');
  assert.ok(repeatList);

  // Unexpected list reply is retried once more (attempt 2), then stops at attempt 3
  const retryStart = await call('/api/statement/check', { method: 'POST', token, body: { device_id: 'phone-1', amount: '99.00' } });
  await call('/api/ussd/response', { method: 'POST', device: 'phone-1', body: { execution_id: retryStart.json.execution_id, status: 'success', response: 'Service unavailable, try later' } });
  let retry = (await call('/api/ussd/pending', { device: 'phone-1' })).json.find((c) => c.purpose === 'statement_list' && c.attempt === 2);
  assert.ok(retry, 'second attempt queued');
  await call('/api/ussd/response', { method: 'POST', device: 'phone-1', body: { execution_id: retry.execution_id, status: 'failed', response: 'timeout' } });
  const third = (await call('/api/ussd/pending', { device: 'phone-1' })).json.find((c) => c.purpose === 'statement_list' && c.attempt === 3);
  assert.ok(third, 'third attempt queued');
  await call('/api/ussd/response', { method: 'POST', device: 'phone-1', body: { execution_id: third.execution_id, status: 'failed', response: 'timeout' } });
  const extra = (await call('/api/ussd/pending', { device: 'phone-1' })).json.filter((c) => c.purpose === 'statement_list' && c.required_minor === 9900);
  assert.equal(extra.length, 0, 'no fourth attempt');
});

test('statement check: refused when the PIN is not saved', async (t) => {
  const store = new FileStore(process.env.DATA_FILE);
  await store.deleteSecret('bkash_pin');
  const instance = createStandaloneServer({ getStore: async () => store });
  await new Promise((r) => instance.server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => instance.server.close(r)));
  const base = `http://127.0.0.1:${instance.server.address().port}`;
  const login = await fetch(`${base}/api/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'super-secret-password' }),
  });
  const { token } = await login.json();
  await fetch(`${base}/api/device/heartbeat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Device-Id': 'phone-1', 'X-Device-Token': process.env.DEVICE_TOKEN },
    body: '{}',
  });
  const res = await fetch(`${base}/api/statement/check`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ device_id: 'phone-1', amount: '10.00' }),
  });
  assert.equal(res.status, 412);
  assert.equal((await res.json()).error, 'PIN_NOT_SET');
});
