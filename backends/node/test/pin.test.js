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
process.env.PIN_ENCRYPTION_KEY = 'test-pin-encryption-key-of-32-plus-chars';
process.env.DATA_FILE = path.join(tmpDir, 'store.json');
process.env.DISABLE_RATE_LIMIT = '1';
delete process.env.POSTGRES_URL;
delete process.env.DATABASE_URL;
delete process.env.MONGODB_URI;
delete process.env.STORAGE_DRIVER;
delete process.env.VERCEL;

const { encryptSecret, decryptSecret } = require('../core/secret-box');
const { createStandaloneServer } = require('../server');
const { FileStore } = require('../core/store');

test('secret-box: round trip works, ciphertext hides the PIN, tampering is detected', () => {
  const blob = encryptSecret('48213');
  assert.ok(!blob.includes('48213'));
  assert.equal(decryptSecret(blob), '48213');
  const parts = blob.split(':');
  parts[3] = Buffer.from('x'.repeat(5)).toString('base64');
  assert.throws(() => decryptSecret(parts.join(':')));
});

test('secret-box: refuses to run without a 32-character key', () => {
  const saved = process.env.PIN_ENCRYPTION_KEY;
  process.env.PIN_ENCRYPTION_KEY = 'too-short';
  try {
    assert.throws(() => encryptSecret('1234'), { code: 'PIN_ENCRYPTION_NOT_CONFIGURED' });
  } finally {
    process.env.PIN_ENCRYPTION_KEY = saved;
  }
});

test('PIN endpoints: admin only, encrypted, never returned, never audited', async (t) => {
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
  assert.equal(before.json.encryption_ready, true);

  // Invalid PINs
  for (const bad of ['12', '12ab', '123456789', '']) {
    const r = await call('/api/secrets/pin', { method: 'PUT', token, body: { pin: bad } });
    assert.equal(r.status, 400, `expected 400 for "${bad}"`);
    assert.equal(r.json.error, 'INVALID_PIN');
  }

  // Valid PIN is stored encrypted and the response never contains it
  const set = await call('/api/secrets/pin', { method: 'PUT', token, body: { pin: '48213' } });
  assert.equal(set.status, 200);
  assert.equal(set.json.configured, true);
  assert.ok(!set.text.includes('48213'));
  assert.equal(set.headers.get('cache-control'), 'no-store');

  const row = await store.getSecret('bkash_pin');
  assert.ok(row && !row.blob.includes('48213'));
  assert.equal(decryptSecret(row.blob), '48213');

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

test('PIN endpoint refuses to store when PIN_ENCRYPTION_KEY is missing', async (t) => {
  const saved = process.env.PIN_ENCRYPTION_KEY;
  delete process.env.PIN_ENCRYPTION_KEY;
  t.after(() => {
    process.env.PIN_ENCRYPTION_KEY = saved;
  });
  const store = new FileStore(process.env.DATA_FILE);
  const instance = createStandaloneServer({ getStore: async () => store });
  await new Promise((r) => instance.server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => instance.server.close(r)));
  const base = `http://127.0.0.1:${instance.server.address().port}`;
  const login = await fetch(`${base}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'super-secret-password' }),
  });
  const { token } = await login.json();
  const res = await fetch(`${base}/api/secrets/pin`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ pin: '48213' }),
  });
  assert.equal(res.status, 503);
  assert.equal((await res.json()).error, 'PIN_ENCRYPTION_NOT_CONFIGURED');
  assert.equal(await store.getSecret('bkash_pin'), null);
});
