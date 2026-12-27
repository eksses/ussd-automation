// Device HMAC signature middleware tests (run by npm test).
const assert = require('node:assert');
const crypto = require('node:crypto');
process.env.DEVICE_TOKENS = 'tok123';
delete process.env.DEVICE_REQUIRE_SIGNATURE;
const { verifyDeviceSignatureMiddleware } = require('../core/auth.js');
function run(headers, body, env = {}) {
  Object.assign(process.env, env);
  const req = { headers, rawBody: Buffer.from(body) };
  let status = 200, out = null, nextCalled = false;
  const res = { status(c) { status = c; return this; }, json(o) { out = o; return this; } };
  verifyDeviceSignatureMiddleware(req, res, () => { nextCalled = true; });
  delete process.env.DEVICE_REQUIRE_SIGNATURE;
  return { status, out, nextCalled };
}
const body = '{"messages":[{"sender":"bKash","body":"x"}]}';
const ts = String(Date.now());
const sig = crypto.createHmac('sha256', 'tok123').update(`${ts}.${body}`).digest('hex');
// unsigned accepted by default
assert.equal(run({}, body).nextCalled, true);
// unsigned rejected when required
assert.equal(run({}, body, { DEVICE_REQUIRE_SIGNATURE: '1' }).status, 401);
// valid signature accepted
assert.equal(run({ 'x-epa-timestamp': ts, 'x-epa-signature': sig, 'x-device-token': 'tok123' }, body).nextCalled, true);
// tampered body rejected
assert.equal(run({ 'x-epa-timestamp': ts, 'x-epa-signature': sig, 'x-device-token': 'tok123' }, body + ' ').status, 401);
// wrong token rejected
assert.equal(run({ 'x-epa-timestamp': ts, 'x-epa-signature': sig, 'x-device-token': 'nope' }, body).status, 401);
// stale timestamp rejected
const old = String(Date.now() - 10 * 60 * 1000);
const oldSig = crypto.createHmac('sha256', 'tok123').update(`${old}.${body}`).digest('hex');
assert.equal(run({ 'x-epa-timestamp': old, 'x-epa-signature': oldSig, 'x-device-token': 'tok123' }, body).status, 401);
console.log('signature middleware tests passed');
