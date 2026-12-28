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

test('verify fallback: no SMS -> phone statement dial -> payment saved -> claimable; wrong TrxID refused', async (t) => {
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
      method, headers, body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : null };
  };
  const pendingDetails = async () =>
    (await call('/api/ussd/pending', { device: 'phone-1' })).json.filter((c) => c.purpose === 'statement_detail');

  const token = (await call('/api/login', { method: 'POST', body: { username: 'admin', password: 'super-secret-password' } })).json.token;
  await call('/api/device/heartbeat', { method: 'POST', device: 'phone-1', body: {} });
  await call('/api/secrets/pin', { method: 'PUT', token, body: { pin: PIN } });

  const now = Date.now();
  const today = bdParts(now);
  const TRX = 'NEWTRX1234';
  const LIST = ['Statement List:', `1.${today.short} Send Money -Tk 15.00`, 'n Next'].join('\n');
  const detailFor = (trx) => [
    'Fee Tk 0.00', 'From 01402502437', 'To 01942789474', `TrxID ${trx}`, `At ${today.long}`,
  ].join('\n');
  const verify = (extra) => call('/api/verify', {
    method: 'POST', apiKey: process.env.API_KEY,
    body: { trx_id: TRX, amount: '15.00', method: 'bkash', ...extra },
  });

  // 1. Without device_id the old behaviour stays: no dial, 404
  const noDevice = await verify({ order_id: 'ORD-0' });
  assert.equal(noDevice.status, 404);
  assert.equal(noDevice.json.error, 'REJECT_NOT_FOUND');

  // 2. With device_id and no SMS -> 202 PENDING and one list dial carrying the match
  const first = await verify({ order_id: 'ORD-1', device_id: 'phone-1' });
  assert.equal(first.status, 202);
  assert.equal(first.json.status, 'PENDING');
  const execId = first.json.execution_id;
  const listCmd = (await call('/api/ussd/pending', { device: 'phone-1' })).json.find((c) => c.execution_id === execId);
  assert.ok(listCmd);
  assert.deepEqual(listCmd.steps, ['9', '2', PIN]);
  assert.equal(listCmd.purpose, 'statement_list');
  assert.equal(listCmd.match, undefined, 'match is server-side only, not sent to the phone');

  // 3. Same order again -> same PENDING, no second dial
  const again = await verify({ order_id: 'ORD-1', device_id: 'phone-1' });
  assert.equal(again.status, 202);
  assert.equal(again.json.execution_id, execId);

  // 4. List page -> detail dial; detail shows a DIFFERENT TrxID -> nothing saved
  await call('/api/ussd/response', { method: 'POST', device: 'phone-1', body: { execution_id: execId, status: 'success', response: LIST } });
  const listResult = await call(`/api/statement/result/${execId}`, { apiKey: process.env.API_KEY });
  assert.equal(listResult.status, 200);
  assert.equal(listResult.json.state, 'ok');
  assert.equal(listResult.json.matched, 1);
  assert.equal(listResult.json.opened, 1);
  assert.equal(listResult.json.entries, 1);
  let details = await pendingDetails();
  assert.equal(details.length, 1);
  await call('/api/ussd/response', { method: 'POST', device: 'phone-1', body: { execution_id: details[0].execution_id, status: 'success', response: detailFor('WRONGTRX01') } });
  assert.equal((await store.listPayments({ q: 'WRONGTRX01' })).length, 0, 'other TrxID not saved');
  assert.equal((await store.listPayments({ q: TRX })).length, 0);

  // 5. New order, same amount -> correct TrxID -> payment saved and claimed by verify
  const second = await verify({ order_id: 'ORD-2', device_id: 'phone-1' });
  assert.equal(second.status, 202);
  const list2 = second.json.execution_id;
  await call('/api/ussd/response', { method: 'POST', device: 'phone-1', body: { execution_id: list2, status: 'success', response: LIST } });
  details = await pendingDetails();
  assert.equal(details.length, 1);
  await call('/api/ussd/response', { method: 'POST', device: 'phone-1', body: { execution_id: details[0].execution_id, status: 'success', response: detailFor(TRX) } });
  const saved = await store.listPayments({ q: TRX });
  assert.equal(saved.length, 1);
  assert.equal(saved[0].amount_minor, 1500);

  const claimed = await verify({ order_id: 'ORD-2', device_id: 'phone-1' });
  assert.equal(claimed.status, 200);
  assert.equal(claimed.json.status, 'SUCCESS');
  assert.equal(claimed.json.payment.trx_id, TRX);
  // The entry cannot be claimed twice, even by another order
  const reuse = await verify({ order_id: 'ORD-3', device_id: 'phone-1' });
  assert.notEqual(reuse.json?.status, 'SUCCESS', 'claimed payment is not reused');
});

test('verify fallback: per-phone dial limit returns 429', async (t) => {
  const store = new FileStore(process.env.DATA_FILE);
  const instance = createStandaloneServer({ getStore: async () => store });
  await new Promise((r) => instance.server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => instance.server.close(r)));
  const base = `http://127.0.0.1:${instance.server.address().port}`;
  const prev = process.env.DISABLE_RATE_LIMIT;
  delete process.env.DISABLE_RATE_LIMIT;
  t.after(() => { process.env.DISABLE_RATE_LIMIT = prev; });

  await fetch(`${base}/api/device/heartbeat`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Device-Id': 'phone-1', 'X-Device-Token': process.env.DEVICE_TOKEN },
    body: '{}',
  });
  const token = (await (await fetch(`${base}/api/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'super-secret-password' }),
  })).json()).token;
  await fetch(`${base}/api/secrets/pin`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ pin: PIN }),
  });

  const statuses = [];
  for (let i = 0; i < 5; i += 1) {
    const res = await fetch(`${base}/api/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': process.env.API_KEY },
      body: JSON.stringify({ trx_id: `RATE${i}XYZ`, amount: '7.00', method: 'bkash', order_id: `RATE-${i}`, device_id: 'phone-1' }),
    });
    statuses.push(res.status);
  }
  assert.deepEqual(statuses, [202, 202, 202, 202, 429]);
});

test('manual USSD test: dials the list only, reports ok/failed via result endpoint', async (t) => {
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
    if (device) { headers['X-Device-Id'] = device; headers['X-Device-Token'] = process.env.DEVICE_TOKEN; }
    const res = await fetch(`${base}${urlPath}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : null };
  };
  const token = (await call('/api/login', { method: 'POST', body: { username: 'admin', password: 'super-secret-password' } })).json.token;
  await call('/api/device/heartbeat', { method: 'POST', device: 'phone-1', body: {} });
  await call('/api/secrets/pin', { method: 'PUT', token, body: { pin: PIN } });

  // Access: admin only
  assert.equal((await call('/api/statement/test', { method: 'POST', apiKey: process.env.API_KEY, body: { device_id: 'phone-1' } })).status, 403);
  assert.equal((await call('/api/statement/test', { method: 'POST', token, body: {} })).status, 400);

  // Good reply: state ok with counts, nothing saved
  const ok = await call('/api/statement/test', { method: 'POST', token, body: { device_id: 'phone-1' } });
  assert.equal(ok.status, 202);
  assert.equal(ok.json.result_url, `/api/statement/result/${ok.json.execution_id}`);
  const cmd = (await call('/api/ussd/pending', { device: 'phone-1' })).json.find((c) => c.execution_id === ok.json.execution_id);
  assert.deepEqual(cmd.steps, ['9', '2', PIN]);
  const pendingState = await call(`/api/statement/result/${ok.json.execution_id}`, { token });
  assert.equal(pendingState.json.state, 'pending');
  const today = bdParts(Date.now());
  await call('/api/ussd/response', { method: 'POST', device: 'phone-1', body: { execution_id: ok.json.execution_id, status: 'success', response: `Statement List:\n1.${today.short} Send Money -Tk 3.00\nn Next` } });
  const okResult = await call(`/api/statement/result/${ok.json.execution_id}`, { token });
  assert.equal(okResult.json.state, 'ok');
  assert.equal(okResult.json.entries, 1);
  assert.equal(okResult.json.incoming, 1);
  assert.equal(okResult.json.saved, undefined);
  const details = (await call('/api/ussd/pending', { device: 'phone-1' })).json.filter((c) => c.purpose === 'statement_detail');
  assert.equal(details.length, 0, 'test never opens entries');

  // Unreadable reply: state failed with a reason
  const bad = await call('/api/statement/test', { method: 'POST', token, body: { device_id: 'phone-1' } });
  await call('/api/ussd/response', { method: 'POST', device: 'phone-1', body: { execution_id: bad.json.execution_id, status: 'success', response: 'Enter your PIN again' } });
  const badResult = await call(`/api/statement/result/${bad.json.execution_id}`, { token });
  assert.equal(badResult.json.state, 'failed');
  assert.equal(badResult.json.reason, 'NO_ENTRIES_PARSED');

  // Unknown execution
  assert.equal((await call('/api/statement/result/exec_missing', { token })).status, 404);
});
