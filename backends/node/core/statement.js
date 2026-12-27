'use strict';

/**
 * Parsers for the mobile-money statement shown over USSD (bKash "Statement" menu).
 *
 * Used only as a fallback when an SMS for a payment never arrived. The text comes from
 * the phone's USSD replies; nothing here touches the network or the device.
 *
 * Time zone: statement times are Bangladesh local time (UTC+6, no DST).
 */

const BD_UTC_OFFSET_MS = 6 * 60 * 60 * 1000;

// Only these statement types are treated as incoming money. Other types (Cash Out, Mobile
// recharge, bills, etc.) are never matched, even if the amount is equal.
const INCOMING_TYPES = new Set(['send money', 'cash in']);

const MAX_STATEMENT_TEXT = 4000;

function toMinor(text) {
  const clean = String(text || '').replace(/,/g, '').trim();
  if (!/^-?\d+(\.\d{1,2})?$/.test(clean)) return null;
  const negative = clean.startsWith('-');
  const [whole, frac = ''] = clean.replace('-', '').split('.');
  const minor = Number(whole) * 100 + Number((frac + '00').slice(0, 2));
  return negative ? -minor : minor;
}

/**
 * Parses the statement list page.
 * Example line: "1.28/12/26 Send Money -Tk 10.00"
 * Returns entries in list order. Lines without an amount (e.g. "5.13/12/26 Mobile") are skipped.
 */
function parseStatementList(rawText) {
  const text = String(rawText || '').slice(0, MAX_STATEMENT_TEXT);
  const entries = [];
  const lineRe = /^\s*(\d{1,2})\.\s*(\d{2})\/(\d{2})\/(\d{2})\s+(.+?)\s+-?Tk\s*(-?[\d,]+(?:\.\d{1,2})?)\s*$/;
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(lineRe);
    if (!m) continue;
    const [, index, dd, mm, yy, typeRaw, amountRaw] = m;
    const amountSigned = toMinor(amountRaw);
    if (amountSigned === null) continue;
    const type = typeRaw.trim().replace(/\s+/g, ' ');
    entries.push({
      index: Number(index),
      date: `20${yy}-${mm}-${dd}`,
      type,
      incoming: INCOMING_TYPES.has(type.toLowerCase()),
      // Amount as shown in the list, positive. The list sign is not used for direction.
      amount_minor: Math.abs(amountSigned),
      list_amount_sign: amountSigned < 0 ? -1 : 1,
    });
  }
  const hasNext = /(^|\n)\s*n\s+Next\b/i.test(text);
  return { entries, hasNext };
}

/**
 * Parses one statement detail page.
 * Example:
 *   Fee Tk 0.00
 *   From 01402502437
 *   To 01942789474
 *   TrxID DLS0G77WFS
 *   At 28/12/2026 01:14:37
 * Returns null unless the TrxID and the time are both present.
 */
function parseStatementDetail(rawText) {
  const text = String(rawText || '').slice(0, MAX_STATEMENT_TEXT);
  const trx = text.match(/^\s*TrxID\s+([A-Z0-9]{6,20})\b/im);
  const at = text.match(/^\s*At\s+(\d{2})\/(\d{2})\/(\d{4})\s+(\d{2}):(\d{2}):(\d{2})\b/im);
  if (!trx || !at) return null;

  const [, dd, mm, yyyy, hh, mi, ss] = at;
  const timestamp =
    Date.UTC(Number(yyyy), Number(mm) - 1, Number(dd), Number(hh), Number(mi), Number(ss)) - BD_UTC_OFFSET_MS;
  if (!Number.isFinite(timestamp)) return null;

  const from = text.match(/^\s*From\s+(\+?\d{8,15})\b/im);
  const to = text.match(/^\s*To\s+(\+?\d{8,15})\b/im);
  const fee = text.match(/^\s*Fee\s+Tk\s*(-?[\d,]+(?:\.\d{1,2})?)/im);

  return {
    trx_id: trx[1].toUpperCase(),
    sender: from ? from[1] : 'UNKNOWN',
    to: to ? to[1] : null,
    fee: fee ? fee[1].replace(/,/g, '') : null,
    timestamp,
    raw_text: text,
  };
}

/**
 * Chooses the statement entry to open for a verify request: an incoming entry whose amount
 * equals the expected amount. Returns null when there is no match or when the match is
 * ambiguous (two incoming entries with the same amount), so the operator must decide.
 */
function pickStatementEntry(entries, amountMinor) {
  const candidates = entries.filter((e) => e.incoming && e.amount_minor === amountMinor);
  if (candidates.length !== 1) return null;
  return candidates[0];
}

/**
 * Builds a payment candidate from a statement detail. The dedup key is the same as for SMS and
 * USSD payments (`trx:<method>:<TRXID>`), so the statement can produce at most one payment.
 */
function buildStatementPayment(detail, entry, method, deviceId) {
  return {
    dedup_key: `trx:${method.identifier}:${detail.trx_id}`,
    internal_id: `pay_${require('node:crypto').randomBytes(8).toString('hex')}`,
    trx_id: detail.trx_id,
    amount: (entry.amount_minor / 100).toFixed(2),
    amount_minor: entry.amount_minor,
    sender: detail.sender,
    category: 'CREDIT',
    method: method.identifier,
    status: 'UNUSED',
    raw_log: detail.raw_text,
    device_id: deviceId,
    sim_slot: null,
    sms_sender: null,
    source: 'statement',
    timestamp: detail.timestamp,
    claimed_at: null,
    claimed_reference: null,
    note: 'Recovered from USSD statement (SMS not received)',
    fee: detail.fee,
    balance: null,
    webhook_status: null,
    webhook_http_status: null,
    webhook_error: null,
  };
}

module.exports = {
  parseStatementList,
  parseStatementDetail,
  pickStatementEntry,
  buildStatementPayment,
  INCOMING_TYPES,
};

const WINDOW_MS = 48 * 60 * 60 * 1000;
const FUTURE_SKEW_MS = 5 * 60 * 1000;

/**
 * Turns the pages a phone reported for one statement scan into payments.
 *
 * pages: [{ kind: 'list', text }, { kind: 'detail', index, text }]
 *   - list pages give the entries (type, amount, index)
 *   - detail pages are the opened entries, tagged with the list index they came from
 *
 * Rules (all must hold to save a payment):
 *   - the entry type is Send Money or Cash In (type only, by configuration)
 *   - the entry amount equals requiredMinor (when given)
 *   - the detail has a TrxID and a time within the last 48 hours
 *   - the TrxID is not already stored (savePaymentIfNew dedups on trx:<method>:<TRXID>)
 *
 * Returns { saved: [payment views], skipped: [{ index, reason }] } and never throws on bad text.
 */
async function savePaymentsFromStatementScan(store, { pages, method, deviceId, requiredMinor = null, now = Date.now() }) {
  const entries = new Map();
  for (const page of Array.isArray(pages) ? pages : []) {
    if (page?.kind !== 'list') continue;
    for (const e of parseStatementList(page.text).entries) {
      if (!entries.has(e.index)) entries.set(e.index, e);
    }
  }

  const saved = [];
  const skipped = [];
  for (const page of Array.isArray(pages) ? pages : []) {
    if (page?.kind !== 'detail') continue;
    const entry = entries.get(Number(page.index));
    if (!entry) {
      skipped.push({ index: page.index, reason: 'NO_LIST_ENTRY' });
      continue;
    }
    if (!entry.incoming) {
      skipped.push({ index: page.index, reason: 'NOT_INCOMING' });
      continue;
    }
    if (requiredMinor !== null && entry.amount_minor !== requiredMinor) {
      skipped.push({ index: page.index, reason: 'AMOUNT_MISMATCH' });
      continue;
    }
    const detail = parseStatementDetail(page.text);
    if (!detail) {
      skipped.push({ index: page.index, reason: 'BAD_DETAIL' });
      continue;
    }
    if (detail.timestamp < now - WINDOW_MS || detail.timestamp > now + FUTURE_SKEW_MS) {
      skipped.push({ index: page.index, reason: 'OUTSIDE_WINDOW' });
      continue;
    }
    const candidate = buildStatementPayment(detail, entry, method, deviceId);
    const view = await store.savePaymentIfNew(candidate);
    if (view) saved.push(view);
    else skipped.push({ index: page.index, reason: 'ALREADY_RECORDED' });
  }
  return { saved, skipped };
}

/** Bangladesh calendar date (YYYY-MM-DD) for an epoch-ms instant. */
function bdDate(ms) {
  return new Date(ms + BD_UTC_OFFSET_MS).toISOString().slice(0, 10);
}

/**
 * Picks the list entries worth opening: incoming, exact amount, and dated within the window.
 * List rows carry a date but no time, so the window is applied by calendar day (Bangladesh time).
 */
function pickStatementEntries(entries, requiredMinor, now = Date.now()) {
  if (!Number.isInteger(requiredMinor)) return [];
  const cutoff = bdDate(now - WINDOW_MS);
  return entries.filter((e) => e.incoming && e.amount_minor === requiredMinor && e.date >= cutoff);
}

/**
 * Saves one payment from a single statement detail page. Returns { view, reason }.
 * reason is null when saved; otherwise BAD_DETAIL, OUTSIDE_WINDOW, or ALREADY_RECORDED.
 */
async function savePaymentFromDetail(store, { text, requiredMinor, method, deviceId, now = Date.now(), match = null }) {
  const detail = parseStatementDetail(text);
  if (!detail) return { view: null, reason: 'BAD_DETAIL' };
  if (detail.timestamp < now - WINDOW_MS || detail.timestamp > now + FUTURE_SKEW_MS) {
    return { view: null, reason: 'OUTSIDE_WINDOW' };
  }
  // A verify-driven dial only saves the entry the caller asked for (TrxID and/or sender suffix).
  if (match && match.trx_id && detail.trx_id !== match.trx_id) {
    return { view: null, reason: 'NOT_MATCH' };
  }
  if (match && match.sender_suffix && !String(detail.sender).endsWith(match.sender_suffix)) {
    return { view: null, reason: 'NOT_MATCH' };
  }
  const entry = { amount_minor: requiredMinor };
  const view = await store.savePaymentIfNew(buildStatementPayment(detail, entry, method, deviceId));
  return view ? { view, reason: null } : { view: null, reason: 'ALREADY_RECORDED' };
}

module.exports.savePaymentsFromStatementScan = savePaymentsFromStatementScan;
module.exports.savePaymentFromDetail = savePaymentFromDetail;
module.exports.pickStatementEntries = pickStatementEntries;
module.exports.bdDate = bdDate;
module.exports.WINDOW_MS = WINDOW_MS;
