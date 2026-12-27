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
