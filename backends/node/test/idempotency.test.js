// Idempotency guarantees: a replayed SMS or the same bKash/payment TrxID must never be stored twice.
// Run by `npm test`. Uses an isolated JSON data file.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { FileStore, smsDedupKeyFor } = require('../core/store');

const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'epa-idem-')), 'store.json');
const store = new FileStore(file);

const now = Date.now();
const smsEntry = {
  device_id: 'phone-1',
  sender: 'bKash',
  body: 'You have received Tk 500.00 from 017XXXXXXXX. TrxID ABC123XYZ at 10:00.',
  sim_slot: 0,
  timestamp: now - 60_000,
  is_payment: true,
  payment_id: 'pay_1',
};

(async () => {
  // 1) Same SMS delivered twice (WebSocket retry, HTTP fallback, catch-up overlap) -> stored once.
  const first = await store.saveSmsIfNew(smsEntry);
  const second = await store.saveSmsIfNew({ ...smsEntry });
  assert.equal(first.inserted, true);
  assert.equal(second.inserted, false, 'duplicate SMS must not be inserted twice');

  // 2) Same payment (same method + TrxID) saved twice -> one row.
  const payment = {
    internal_id: 'pay_1',
    dedup_key: 'trx:bkash:ABC123XYZ',
    trx_id: 'ABC123XYZ',
    amount: '500.00',
    amount_minor: 50000,
    sender: '017XXXXXXXX',
    category: 'CREDIT',
    method: 'bkash',
    status: 'UNUSED',
    raw_log: smsEntry.body,
    device_id: 'phone-1',
    timestamp: now - 60_000,
  };
  const p1 = await store.savePaymentIfNew(payment);
  const p2 = await store.savePaymentIfNew({ ...payment, internal_id: 'pay_dup' });
  assert.ok(p1, 'first payment saved');
  assert.equal(p2, null, 'same TrxID must not create a second payment');

  // 3) Same TrxID reported by a second phone (same SMS on two devices) -> still one payment.
  const p3 = await store.savePaymentIfNew({ ...payment, internal_id: 'pay_dev2', device_id: 'phone-2' });
  assert.equal(p3, null, 'same TrxID from another device must not double-count');

  const payments = await store.listPayments({ limit: 50 });
  assert.equal(payments.filter((p) => p.trx_id === 'ABC123XYZ').length, 1);
  const sms = await store.listSms({ limit: 50 });
  assert.equal(sms.filter((s) => s.body === smsEntry.body).length, 1);

  // 4) Reconcile: an SMS the server holds is not reported missing; an unknown one is.
  const heldKey = smsDedupKeyFor(smsEntry.device_id, smsEntry.sender, smsEntry.body, smsEntry.timestamp);
  assert.equal(await store.hasSmsDedupKey(heldKey), true);
  const unknownKey = smsDedupKeyFor('phone-1', 'bKash', 'not stored', now);
  assert.equal(await store.hasSmsDedupKey(unknownKey), false);

  console.log('idempotency tests passed');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
