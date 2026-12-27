'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  parseStatementList,
  parseStatementDetail,
  pickStatementEntry,
  buildStatementPayment,
} = require('../core/statement');

const LIST = [
  'Statement List:',
  '1.28/12/26 Send Money -Tk 10.00',
  '2.18/12/26 Cash Out -Tk -1000.00',
  '3.18/12/26 Send Money -Tk 1020.00',
  '4.13/12/26 Send Money -Tk -965.00',
  '5.13/12/26 Mobile',
  'n Next',
].join('\n');

const DETAIL = [
  'Fee Tk 0.00',
  'From 01402502437',
  'To 01942789474',
  'TrxID DLS0G77WFS',
  'At 28/12/2026 01:14:37',
].join('\n');

test('statement list: parses incoming types, skips non-amount lines, detects Next', () => {
  const { entries, hasNext } = parseStatementList(LIST);
  assert.equal(hasNext, true);
  assert.deepEqual(
    entries.map((e) => [e.index, e.type, e.incoming, e.amount_minor]),
    [
      [1, 'Send Money', true, 1000],
      [2, 'Cash Out', false, 100000],
      [3, 'Send Money', true, 102000],
      [4, 'Send Money', true, 96500],
    ]
  );
  assert.equal(entries[0].date, '2026-12-28');
});

test('statement list: empty or unrelated text yields no entries', () => {
  assert.deepEqual(parseStatementList('').entries, []);
  assert.deepEqual(parseStatementList('Your balance is Tk 5.00').entries, []);
});

test('statement detail: extracts TrxID, sender, fee and Bangladesh-time timestamp', () => {
  const d = parseStatementDetail(DETAIL);
  assert.equal(d.trx_id, 'DLS0G77WFS');
  assert.equal(d.sender, '01402502437');
  assert.equal(d.to, '01942789474');
  assert.equal(d.fee, '0.00');
  // 28/12/2026 01:14:37 in UTC+6 is 27/12/2026 19:14:37 UTC
  assert.equal(new Date(d.timestamp).toISOString(), '2026-12-27T19:14:37.000Z');
});

test('statement detail: returns null without TrxID or time', () => {
  assert.equal(parseStatementDetail('From 01402502437\nTo 01942789474'), null);
  assert.equal(parseStatementDetail('TrxID DLS0G77WFS'), null);
});

test('matching: exact incoming amount only; ambiguous or outgoing matches are refused', () => {
  const { entries } = parseStatementList(LIST);
  assert.equal(pickStatementEntry(entries, 1000).index, 1);
  // Cash Out with the same amount is never matched
  assert.equal(pickStatementEntry(entries, 100000), null);
  // No such amount
  assert.equal(pickStatementEntry(entries, 1500), null);

  const dup = parseStatementList(
    '1.28/12/26 Send Money -Tk 10.00\n2.27/12/26 Send Money -Tk 10.00'
  ).entries;
  assert.equal(pickStatementEntry(dup, 1000), null);
});

test('payment built from a statement uses the shared TrxID dedup key', () => {
  const detail = parseStatementDetail(DETAIL);
  const { entries } = parseStatementList(LIST);
  const p = buildStatementPayment(detail, entries[0], { identifier: 'bkash' }, 'phone-1');
  assert.equal(p.dedup_key, 'trx:bkash:DLS0G77WFS');
  assert.equal(p.amount_minor, 1000);
  assert.equal(p.amount, '10.00');
  assert.equal(p.status, 'UNUSED');
  assert.equal(p.category, 'CREDIT');
  assert.equal(p.source, 'statement');
});

const { savePaymentsFromStatementScan } = require('../core/statement');

function fakeStore() {
  const keys = new Set();
  return {
    saved: [],
    async savePaymentIfNew(p) {
      if (keys.has(p.dedup_key)) return null;
      keys.add(p.dedup_key);
      this.saved.push(p);
      return { ...p, id: p.internal_id };
    },
  };
}

const method = { identifier: 'bkash' };
const now = Date.parse('2026-12-28T12:00:00Z');
const LIST_PAGE = {
  kind: 'list',
  text: '1.28/12/26 Send Money -Tk 10.00\n2.18/12/26 Cash Out -Tk -1000.00\n3.28/12/26 Cash In -Tk 500.00',
};
const detailAt = (time, trx, from = '01402502437') =>
  `Fee Tk 0.00\nFrom ${from}\nTo 01942789474\nTrxID ${trx}\nAt ${time}`;

test('scan: saves the matching incoming payment and returns the view', async () => {
  const store = fakeStore();
  const res = await savePaymentsFromStatementScan(store, {
    pages: [LIST_PAGE, { kind: 'detail', index: 1, text: detailAt('28/12/2026 01:14:37', 'DLS0G77WFS') }],
    method,
    deviceId: 'phone-1',
    requiredMinor: 1000,
    now,
  });
  assert.equal(res.saved.length, 1);
  assert.equal(store.saved[0].trx_id, 'DLS0G77WFS');
  assert.equal(store.saved[0].dedup_key, 'trx:bkash:DLS0G77WFS');
});

test('scan: amount mismatch, outgoing type, and old entries are never saved', async () => {
  const store = fakeStore();
  const res = await savePaymentsFromStatementScan(store, {
    pages: [
      LIST_PAGE,
      { kind: 'detail', index: 2, text: detailAt('18/12/2026 10:00:00', 'AAA111BBB') }, // Cash Out
      { kind: 'detail', index: 3, text: detailAt('28/12/2026 01:14:37', 'CCC222DDD') }, // 500 != 1000
      { kind: 'detail', index: 1, text: detailAt('20/12/2026 10:00:00', 'EEE333FFF') }, // too old
    ],
    method,
    deviceId: 'phone-1',
    requiredMinor: 1000,
    now,
  });
  assert.equal(store.saved.length, 0);
  assert.deepEqual(
    res.skipped.map((s) => s.reason).sort(),
    ['AMOUNT_MISMATCH', 'NOT_INCOMING', 'OUTSIDE_WINDOW'].sort()
  );
});

test('scan: the same TrxID reported twice creates one payment only', async () => {
  const store = fakeStore();
  const page = { kind: 'detail', index: 1, text: detailAt('28/12/2026 01:14:37', 'DLS0G77WFS') };
  await savePaymentsFromStatementScan(store, { pages: [LIST_PAGE, page], method, deviceId: 'p', requiredMinor: 1000, now });
  const second = await savePaymentsFromStatementScan(store, { pages: [LIST_PAGE, page], method, deviceId: 'p', requiredMinor: 1000, now });
  assert.equal(store.saved.length, 1);
  assert.equal(second.skipped[0].reason, 'ALREADY_RECORDED');
});

test('scan: detail without a list entry or with bad text is skipped, not thrown', async () => {
  const store = fakeStore();
  const res = await savePaymentsFromStatementScan(store, {
    pages: [
      { kind: 'detail', index: 9, text: detailAt('28/12/2026 01:14:37', 'ZZZ999YYY') },
      { kind: 'detail', index: 1, text: 'garbage' },
      { kind: 'list', text: null },
    ],
    method,
    deviceId: 'p',
    requiredMinor: 1000,
    now,
  });
  assert.equal(store.saved.length, 0);
  assert.deepEqual(res.skipped.map((s) => s.reason), ['NO_LIST_ENTRY', 'NO_LIST_ENTRY']);
});
