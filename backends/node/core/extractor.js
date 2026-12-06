'use strict';

const crypto = require('node:crypto');
const { signWebhookPayload } = require('./auth');
const { isBlockedPrivateHost, isSafeResolvedWebhookHost } = require('./ratelimit');

const MAX_REGEX_LENGTH = 500;
const MAX_TEST_TEXT_LENGTH = 4000;
const SENSITIVE_VAR_RE = /(?:^|_|-)(pin|pass|password|secret|otp|cvv|mpin|tpin)(?:$|_|-)/i;

/**
 * Conservative static ReDoS check for Node's backtracking RegExp engine:
 * rejects nested quantifiers (including multi-level groups and bounded `{m,n}`),
 * quantified alternations, and backreferences.
 */
function assertSafeRegexPattern(source) {
  // Reject backreferences (\1..\9) which can trigger super-linear backtracking
  if (/\\[1-9]/.test(source)) {
    throw new Error('Backreferences are not permitted in SMS extraction rules.');
  }
  // Track per-group whether a quantifier or alternation appears inside
  const stack = [];
  let inCharClass = false;
  let escaped = false;

  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      continue;
    }
    if (inCharClass) {
      if (ch === ']') inCharClass = false;
      continue;
    }
    if (ch === '[') {
      inCharClass = true;
      continue;
    }
    if (ch === '(') {
      stack.push({ hasQuantifier: false, hasAlternation: false });
      continue;
    }
    if (ch === '|' && stack.length > 0) {
      stack[stack.length - 1].hasAlternation = true;
      continue;
    }
    if (ch === ')') {
      const group = stack.pop();
      if (!group) continue;
      const next = source[i + 1] || '';
      const isQuantified = next === '+' || next === '*' || next === '{';
      if (isQuantified && (group.hasQuantifier || group.hasAlternation)) {
        throw new Error(
          'Regex contains a quantified group with nested quantifiers or alternation (ReDoS risk).'
        );
      }
      if (stack.length > 0 && (group.hasQuantifier || isQuantified)) {
        stack[stack.length - 1].hasQuantifier = true;
      }
      continue;
    }
    if (ch === '+' || ch === '*') {
      if (stack.length > 0) stack[stack.length - 1].hasQuantifier = true;
      continue;
    }
    if (ch === '{') {
      const close = source.indexOf('}', i + 1);
      if (close > i + 1) {
        const spec = source.slice(i + 1, close);
        if (/^\d+(?:,\d*)?$/.test(spec)) {
          const parts = spec.split(',');
          const maxRep = parts.length === 2 ? (parts[1] ? Number(parts[1]) : Infinity) : Number(parts[0]);
          if (maxRep > 1 && stack.length > 0) {
            stack[stack.length - 1].hasQuantifier = true;
          }
          if (Number.isFinite(maxRep) && maxRep > 200) {
            throw new Error('Quantifier upper bound exceeds safe limit (200).');
          }
          i = close;
        }
      }
    }
  }
}

/**
 * Compiles cross-language POSIX/Rust/Go inline flags like `(?i)`, `(?im)`, `(?s)`
 * into a safe JS RegExp (never sets `/g` so capture groups stay intact).
 */
function compileSafeRegex(pattern) {
  if (typeof pattern !== 'string') {
    throw new Error('Regex pattern must be a string.');
  }
  const trimmed = pattern.trim();
  if (!trimmed) {
    throw new Error('Regex pattern cannot be empty.');
  }
  if (trimmed.length > MAX_REGEX_LENGTH) {
    throw new Error(`Regex pattern exceeds max length (${MAX_REGEX_LENGTH}).`);
  }

  let flags = '';
  let source = trimmed;
  const inlineMatch = source.match(/^\(\?([ims]+)\)/);
  if (inlineMatch) {
    flags = inlineMatch[1];
    source = source.slice(inlineMatch[0].length);
  }
  assertSafeRegexPattern(source);
  return new RegExp(source, flags);
}

function normalizeAllowedSenders(raw) {
  if (!raw) return [];
  const arr = Array.isArray(raw) ? raw : String(raw).split(',');
  const out = [];
  const seen = new Set();
  for (const item of arr) {
    const clean = String(item || '').trim().slice(0, 32);
    const key = clean.toLowerCase();
    if (clean && !seen.has(key)) {
      seen.add(key);
      out.push(clean);
    }
    if (out.length >= 20) break;
  }
  return out;
}

function isSenderAllowedForMethod(sender, method) {
  const list = normalizeAllowedSenders(method?.allowed_senders);
  if (list.length === 0) return true;
  const clean = String(sender || '').trim().toLowerCase();
  if (!clean) return false;
  return list.some((allowed) => allowed.toLowerCase() === clean);
}

function validateExtractors(extractors) {
  if (!Array.isArray(extractors)) {
    return { ok: false, error: 'extractors must be an array.' };
  }
  if (extractors.length > 20) {
    return { ok: false, error: 'Maximum 20 extractors per payment method.' };
  }
  const cleaned = [];
  for (let i = 0; i < extractors.length; i++) {
    const ext = extractors[i];
    if (!ext || typeof ext !== 'object') {
      return { ok: false, error: `Extractor #${i + 1} must be an object.` };
    }
    const fieldName = String(ext.field_name || '').trim().slice(0, 48);
    const regex = String(ext.regex || '').trim();
    const groupIndex = Number.isInteger(Number(ext.group_index)) ? Number(ext.group_index) : 1;

    if (!fieldName) {
      return { ok: false, error: `Extractor #${i + 1} is missing field_name.` };
    }
    if (!regex) {
      return { ok: false, error: `Extractor "${fieldName}" is missing regex.` };
    }
    if (groupIndex < 0 || groupIndex > 20) {
      return { ok: false, error: `Extractor "${fieldName}" group_index must be 0..20.` };
    }
    try {
      compileSafeRegex(regex);
    } catch (err) {
      return { ok: false, error: `Invalid regex for "${fieldName}": ${err.message}` };
    }
    cleaned.push({ field_name: fieldName, regex, group_index: groupIndex });
  }
  return { ok: true, extractors: cleaned };
}

/**
 * Exact 2-decimal minor-unit currency parser.
 * Rejects >2 decimal places (e.g. "100.999") rather than silently truncating money.
 */
function parseAmountToMinor(value) {
  if (value === null || value === undefined) return null;
  const str = String(value).trim().replace(/,/g, '');
  if (!str) return null;
  const match = str.match(/^(\d+)(?:\.(\d{1,2}))?$/);
  if (!match) return null;
  const whole = Number(match[1]);
  const fracRaw = (match[2] || '').padEnd(2, '0');
  const frac = Number(fracRaw);
  const minor = whole * 100 + frac;
  if (!Number.isSafeInteger(minor) || minor <= 0) return null;
  return minor;
}

function formatMinorAmount(minor) {
  const n = Math.round(Number(minor));
  if (!Number.isFinite(n) || n < 0) return '0.00';
  const whole = Math.floor(n / 100);
  const frac = String(n % 100).padStart(2, '0');
  return `${whole}.${frac}`;
}

function isValidWebhookUrl(raw) {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    if (!parsed.hostname) return false;
    if (parsed.username || parsed.password) return false;
    if (isBlockedPrivateHost(parsed.hostname)) return false;
    return true;
  } catch {
    return false;
  }
}

function isSensitiveVarName(name) {
  return SENSITIVE_VAR_RE.test(String(name || '').trim());
}

function redactSteps(steps, sensitiveIndices = []) {
  if (!Array.isArray(steps)) return [];
  const maskSet = new Set(Array.isArray(sensitiveIndices) ? sensitiveIndices : []);
  return steps.map((val, idx) => (maskSet.has(idx) ? '••••' : val));
}

function extractSuccessReport(rawText) {
  const text = String(rawText || '');
  const trxMatch = text.match(/(?:TrxID|TxnID|TXN\s*ID)[:\s]+([A-Z0-9]{4,32})/i);
  const feeMatch = text.match(/Fee[:\s]+(?:Tk|BDT|৳)?\s*([\d,]+(?:\.\d{1,2})?)/i);
  const balMatch = text.match(/Balance[:\s]+(?:Tk|BDT|৳)?\s*([\d,]+(?:\.\d{1,2})?)/i);
  return {
    trx_id: trxMatch ? trxMatch[1].toUpperCase() : null,
    fee: feeMatch ? feeMatch[1].replace(/,/g, '') : null,
    balance: balMatch ? balMatch[1].replace(/,/g, '') : null,
  };
}

function detectCategory(text) {
  const lower = String(text || '').toLowerCase();
  if (
    ['received', 'cash in', 'credited', 'deposit', 'payment received', 'money received'].some((k) =>
      lower.includes(k)
    )
  ) {
    return 'CREDIT';
  }
  if (
    ['sent', 'cash out', 'debited', 'paid', 'send money', 'withdraw', 'transferred'].some((k) =>
      lower.includes(k)
    )
  ) {
    return 'DEBIT';
  }
  return 'UNKNOWN';
}

function extractPayment(rawText, deviceId, method, options = {}) {
  if (
    !method ||
    method.active === false ||
    !Array.isArray(method.extractors) ||
    method.extractors.length === 0
  ) {
    return null;
  }
  // Enforce official SMS sender whitelist when extracting from incoming SMS
  if (options.source === 'sms' && !isSenderAllowedForMethod(options.smsSender, method)) {
    return null;
  }

  const text = String(rawText || '').slice(0, MAX_TEST_TEXT_LENGTH);
  if (!text.trim()) return null;

  const fields = {};
  let matchedCount = 0;

  for (const ext of method.extractors) {
    try {
      const re = compileSafeRegex(ext.regex);
      const m = text.match(re);
      const idx = Number.isInteger(Number(ext.group_index)) ? Number(ext.group_index) : 1;
      if (m && m[idx] !== undefined) {
        const val = String(m[idx]).trim();
        if (val) {
          fields[ext.field_name] = val;
          matchedCount += 1;
        }
      }
    } catch {
      // Skip invalid compiled regex safely
    }
  }

  if (matchedCount === 0) return null;
  const amountMinor = parseAmountToMinor(fields.amount);
  if (amountMinor === null) return null;

  // False-positive protection: require >= 2 matched fields whenever >1 extractor is defined
  if (method.extractors.length > 1 && matchedCount < 2) {
    return null;
  }

  const report = extractSuccessReport(text);
  const trxId = fields.trx_id ? fields.trx_id.toUpperCase() : report.trx_id;
  const sender = fields.sender || 'UNKNOWN';
  const category = fields.category ? fields.category.toUpperCase() : detectCategory(text);
  const fee = fields.fee ? fields.fee.replace(/,/g, '') : report.fee;
  const balance = fields.balance ? fields.balance.replace(/,/g, '') : report.balance;
  const ident = String(method.identifier || 'unknown').toLowerCase();

  const dedupKey = trxId
    ? `trx:${ident}:${trxId}`
    : `raw:${deviceId}:${crypto.createHash('sha256').update(text).digest('hex')}`;

  // Outgoing DEBIT records are logged as RECORDED so they can never be claimed as incoming deposits
  const initialStatus = category === 'DEBIT' ? 'RECORDED' : 'UNUSED';

  return {
    dedup_key: dedupKey,
    internal_id: `pay_${crypto.randomBytes(8).toString('hex')}`,
    trx_id: trxId || null,
    amount: formatMinorAmount(amountMinor),
    amount_minor: amountMinor,
    sender,
    category,
    method: ident,
    status: initialStatus,
    raw_log: text,
    device_id: deviceId,
    sim_slot: Number.isInteger(options.simSlot) ? options.simSlot : null,
    sms_sender: options.smsSender ? String(options.smsSender).slice(0, 64) : null,
    timestamp: Date.now(),
    claimed_at: null,
    claimed_reference: null,
    note: null,
    fee: fee || null,
    balance: balance || null,
    webhook_status: null,
    webhook_http_status: null,
    webhook_error: null,
  };
}

function testExtractors(rawText, extractors, { smsSender = '', allowedSenders = [] } = {}) {
  const text = String(rawText || '').slice(0, MAX_TEST_TEXT_LENGTH);
  const list = Array.isArray(extractors) ? extractors : [];
  const fields = {};
  const errors = {};
  let matchedCount = 0;

  for (const ext of list) {
    const key = String(ext?.field_name || 'unnamed').trim() || 'unnamed';
    try {
      const re = compileSafeRegex(String(ext?.regex || ''));
      const m = text.match(re);
      const idx = Number.isInteger(Number(ext?.group_index)) ? Number(ext.group_index) : 1;
      const val = m && m[idx] !== undefined ? String(m[idx]).trim() : '';
      if (val) {
        fields[key] = val;
        matchedCount += 1;
      } else {
        fields[key] = null;
      }
    } catch (err) {
      fields[key] = null;
      errors[key] = err.message;
    }
  }

  const normalizedAllowed = normalizeAllowedSenders(allowedSenders);
  const senderAllowed =
    !smsSender ||
    normalizedAllowed.length === 0 ||
    isSenderAllowedForMethod(smsSender, { allowed_senders: normalizedAllowed });

  const preview = senderAllowed
    ? extractPayment(text, 'sandbox', {
        identifier: 'sandbox',
        active: true,
        extractors: list,
        allowed_senders: normalizedAllowed,
      })
    : null;

  return {
    fields,
    errors,
    matched_count: matchedCount,
    sender_allowed: senderAllowed,
    would_capture_payment: Boolean(preview),
    preview: preview
      ? {
          amount: preview.amount,
          trx_id: preview.trx_id,
          sender: preview.sender,
          category: preview.category,
          status: preview.status,
          fee: preview.fee,
          balance: preview.balance,
        }
      : null,
  };
}

/**
 * Neutralizes spreadsheet formula injection (`=`, `+`, `-`, `@`, `\t`, `\r`)
 * before quoting a value for RFC-4180 CSV export.
 */
function csvEscapeCell(val) {
  let str = String(val ?? '');
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  return `"${str.replace(/"/g, '""')}"`;
}

/**
 * Hardened webhook dispatch:
 * - Static + live DNS SSRF validation (blocks rebinding to private/metadata IPs)
 * - Disables HTTP 3xx redirects (`redirect: 'error'`)
 * - Unique `X-Gateway-Delivery-Id` + optional HMAC-SHA256 `X-Gateway-Signature`
 * - Returns delivery status metadata for dead-letter tracking & UI retry
 */
async function dispatchSignedJsonWebhook(
  webhookUrl,
  eventName,
  payloadObj,
  { isServerless = false } = {}
) {
  if (!isValidWebhookUrl(webhookUrl)) {
    return { delivered: false, skipped: true, status: null, error: 'Blocked or invalid webhook URL' };
  }

  let parsed;
  try {
    parsed = new URL(webhookUrl.trim());
  } catch {
    return { delivered: false, skipped: true, status: null, error: 'Invalid URL' };
  }

  const dnsSafe = await isSafeResolvedWebhookHost(parsed.hostname);
  if (!dnsSafe) {
    return {
      delivered: false,
      skipped: true,
      status: null,
      error: 'DNS resolved to blocked private/metadata IP',
    };
  }

  const deliveryId = `dlv_${crypto.randomBytes(8).toString('hex')}`;
  const body = JSON.stringify({
    event: eventName,
    delivery_id: deliveryId,
    ...payloadObj,
  });

  const headers = {
    'Content-Type': 'application/json',
    'User-Agent': 'EPA-Gateway/2.2',
    'X-Gateway-Event': eventName,
    'X-Gateway-Delivery-Id': deliveryId,
  };
  const sig = signWebhookPayload(body);
  if (sig) headers['X-Gateway-Signature'] = sig;

  const maxAttempts = isServerless ? 1 : 2;
  const timeoutMs = isServerless ? 4000 : 6000;
  let lastStatus = null;
  let lastError = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    try {
      const res = await fetch(webhookUrl.trim(), {
        method: 'POST',
        headers,
        body,
        redirect: 'error',
        signal: controller.signal,
      });
      clearTimeout(timer);
      lastStatus = res.status;
      if (res.ok) {
        return { delivered: true, status: res.status, deliveryId, error: null };
      }
      if (res.status >= 400 && res.status < 500) {
        return { delivered: false, status: res.status, deliveryId, error: `HTTP ${res.status}` };
      }
      lastError = `HTTP ${res.status}`;
    } catch (err) {
      clearTimeout(timer);
      lastError = err?.name === 'AbortError' ? 'Timeout' : String(err?.message || 'Network error').slice(0, 120);
    }
    if (attempt < maxAttempts) {
      await new Promise((r) => setTimeout(r, 1500));
    }
  }
  return { delivered: false, status: lastStatus, deliveryId, error: lastError };
}

async function dispatchWebhook(webhookUrl, payment, { isServerless = false } = {}) {
  return dispatchSignedJsonWebhook(
    webhookUrl,
    'payment.captured',
    {
      internal_id: payment.internal_id,
      trx_id: payment.trx_id,
      amount: payment.amount,
      amount_minor: payment.amount_minor,
      sender: payment.sender,
      category: payment.category,
      method: payment.method,
      status: payment.status,
      fee: payment.fee,
      balance: payment.balance,
      device_id: payment.device_id,
      sim_slot: payment.sim_slot ?? null,
      sms_sender: payment.sms_sender ?? null,
      timestamp: payment.timestamp,
    },
    { isServerless }
  );
}

module.exports = {
  MAX_REGEX_LENGTH,
  MAX_TEST_TEXT_LENGTH,
  assertSafeRegexPattern,
  compileSafeRegex,
  normalizeAllowedSenders,
  isSenderAllowedForMethod,
  validateExtractors,
  parseAmountToMinor,
  formatMinorAmount,
  isValidWebhookUrl,
  isSensitiveVarName,
  redactSteps,
  extractSuccessReport,
  extractPayment,
  testExtractors,
  csvEscapeCell,
  dispatchSignedJsonWebhook,
  dispatchWebhook,
};
