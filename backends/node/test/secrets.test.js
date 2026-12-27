'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'epa-secrets-'));

process.env.NODE_ENV = 'test';
process.env.ADMIN_USERNAME = 'admin';
process.env.ADMIN_PASSWORD = 'super-secret-password';
process.env.JWT_SECRET = 'test-jwt-secret-32-bytes-minimum-ok';
process.env.API_KEY = 'epa_test_api_key_secrets';
process.env.DEVICE_TOKENS = 'phone-1:dev_tok_phone1_abcd,dev_shared_tok_wxyz';
process.env.WEBHOOK_SECRET = 'whsec_secrets_test_9876';
process.env.DATA_FILE = path.join(tmpDir, 'store.json');
process.env.DISABLE_RATE_LIMIT = '1';
delete process.env.POSTGRES_URL;
delete process.env.DATABASE_URL;
delete process.env.MONGODB_URI;
delete process.env.STORAGE_DRIVER;
delete process.env.VERCEL;

const { createStandaloneServer } = require('../server');
const { FileStore } = require('../core/store');

test('Secrets are admin-only, masked by default, and every reveal is audited', async (t) => {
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
  assert.equal(login.status, 200);
  const token = login.json.token;

  // Auth boundaries
  assert.equal((await call('/api/secrets')).status, 401);
  const merchantList = await call('/api/secrets', { apiKey: process.env.API_KEY });
  assert.equal(merchantList.status, 403);
  assert.equal(merchantList.json.error, 'ADMIN_ONLY');
  const merchantReveal = await call('/api/secrets/reveal', {
    method: 'POST',
    apiKey: process.env.API_KEY,
    body: { kind: 'webhook' },
  });
  assert.equal(merchantReveal.status, 403);

  // Masked listing never contains the full values
  const list = await call('/api/secrets', { token });
  assert.equal(list.status, 200);
  assert.equal(list.headers.get('cache-control'), 'no-store');
  assert.ok(!list.text.includes('whsec_secrets_test_9876'));
  assert.ok(!list.text.includes('dev_tok_phone1_abcd'));
  assert.ok(!list.text.includes('dev_shared_tok_wxyz'));
  assert.equal(list.json.webhook_secret.configured, true);
  assert.equal(list.json.webhook_secret.masked, '••••9876');
  assert.deepEqual(
    list.json.device_tokens.map((d) => [d.index, d.device_id, d.masked]),
    [
      [0, 'phone-1', '••••abcd'],
      [1, null, '••••wxyz'],
    ]
  );

  // Reveal returns the real value and writes an audit record first
  const before = (await store.listAuditLogs(500)).length;
  const revealWebhook = await call('/api/secrets/reveal', {
    method: 'POST',
    token,
    body: { kind: 'webhook' },
  });
  assert.equal(revealWebhook.status, 200);
  assert.equal(revealWebhook.json.value, 'whsec_secrets_test_9876');
  assert.equal(revealWebhook.headers.get('cache-control'), 'no-store');

  const revealDevice = await call('/api/secrets/reveal', {
    method: 'POST',
    token,
    body: { kind: 'device', index: 0 },
  });
  assert.equal(revealDevice.status, 200);
  assert.equal(revealDevice.json.value, 'dev_tok_phone1_abcd');

  const audit = await store.listAuditLogs(500);
  const reveals = audit.filter((a) => a.action === 'secret.reveal');
  assert.equal(audit.length - before >= 2, true);
  assert.ok(reveals.some((a) => a.target === 'webhook_secret'));
  assert.ok(reveals.some((a) => a.target === 'device_token:0'));
  // The audit record must not contain the secret itself
  assert.ok(!JSON.stringify(reveals).includes('whsec_secrets_test_9876'));
  assert.ok(!JSON.stringify(reveals).includes('dev_tok_phone1_abcd'));

  // Bad requests
  const badKind = await call('/api/secrets/reveal', { method: 'POST', token, body: { kind: 'x' } });
  assert.equal(badKind.status, 400);
  assert.equal(badKind.json.error, 'INVALID_KIND');
  const missingIndex = await call('/api/secrets/reveal', {
    method: 'POST',
    token,
    body: { kind: 'device', index: 99 },
  });
  assert.equal(missingIndex.status, 404);
  assert.equal(missingIndex.json.error, 'SECRET_NOT_FOUND');
});
