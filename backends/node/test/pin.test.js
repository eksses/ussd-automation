'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'epa-pin-'));
process.env.NODE_ENV = 'test';
process.env.ADMIN_USERNAME = 'admin';
process.env.ADMIN_PASSWORD = 'super-secret-password';
process.env.JWT_SECRET = 'test-jwt-secret-32-bytes-minimum-ok';
process.env.API_KEY = 'epa_test_api_key_pin';
process.env.DATA_FILE = path.join(tmpDir, 'store.json');
process.env.DISABLE_RATE_LIMIT = '1';
delete process.env.POSTGRES_URL;
delete process.env.DATABASE_URL;
delete process.env.MONGODB_URI;
delete process.env.STORAGE_DRIVER;
delete process.env.VERCEL;

const { createStandaloneServer } = require('../server');
const { FileStore } = require('../core/store');

test('PIN endpoints: admin only, never returned, never audited', async (t) => {
  const store = new FileStore(process.env.DATA_FILE);
  const instance = createStandaloneServer({ getStore: async () => store });
  await new Promise((r) => instance.server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => instance.server.close(r)));
  const base = `http://127.0.0.1:${instance.server.address().port}`;

  const call = async (urlPath, { method = 'GET', token, apiKey, body } = {}) => {
    const headers = { Accept: 'application/json' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (token) headers.Authorization = `Bearer ${token}`;
    if (apiKey) headers['X-API-Key'] = apiKey;
    const res = await fetch(`${base}${urlPath}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, headers: res.headers, text, json: text ? JSON.parse(text) : null };
  };

  const login = await call('/api/login', {
    method: 'POST',
    body: { username: 'admin', password: 'super-secret-password' },
  });
  const token = login.json.token;

  // Auth boundaries
  assert.equal((await call('/api/secrets/pin')).status, 401);
  const merchant = await call('/api/secrets/pin', { method: 'PUT', apiKey: process.env.API_KEY, body: { pin: '48213' } });
  assert.equal(merchant.status, 403);

  // Starts unset
  const before = await call('/api/secrets/pin', { token });
  assert.equal(before.json.configured, false);

  // Invalid PINs
  for (const bad of ['12', '12ab', '123456789', '']) {
    const r = await call('/api/secrets/pin', { method: 'PUT', token, body: { pin: bad } });
    assert.equal(r.status, 400, `expected 400 for "${bad}"`);
    assert.equal(r.json.error, 'INVALID_PIN');
  }

  // Valid PIN is stored and the response never contains it
  const set = await call('/api/secrets/pin', { method: 'PUT', token, body: { pin: '48213' } });
  assert.equal(set.status, 200);
  assert.equal(set.json.configured, true);
  assert.ok(!set.text.includes('48213'));
  assert.equal(set.headers.get('cache-control'), 'no-store');

  const row = await store.getSecret('bkash_pin');
  assert.equal(row.blob, '48213');

  const status = await call('/api/secrets/pin', { token });
  assert.equal(status.json.configured, true);
  assert.ok(!status.text.includes('48213'));

  // Audit records the change, never the value
  const audit = await store.listAuditLogs(500);
  const setEntries = audit.filter((a) => a.action === 'pin.set');
  assert.ok(setEntries.length >= 1);
  assert.ok(!JSON.stringify(audit).includes('48213'));

  // Clear
  const cleared = await call('/api/secrets/pin', { method: 'DELETE', token });
  assert.equal(cleared.json.configured, false);
  assert.equal(await store.getSecret('bkash_pin'), null);
  const audit2 = await store.listAuditLogs(500);
  assert.ok(audit2.some((a) => a.action === 'pin.clear'));
});

