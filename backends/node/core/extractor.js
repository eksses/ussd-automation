'use strict';

const crypto = require('node:crypto');
const { signWebhookPayload } = require('./auth');
const { isBlockedPrivateHost } = require('./ratelimit');

const MAX_REGEX_LENGTH = 500;
const NESTED_QUANTIFIER_RE = /\((?:[^()\\]|\\.)*[+*](?:[^()\\]|\\.)*\)[+*{]/;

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
  if (NESTED_QUANTIFIER_RE.test(trimmed)) {
    throw new Error('Regex pattern contains nested quantifiers that risk slow backtracking (ReDoS).');
  }

  let flags = '';
  let source = trimmed;
  const inlineMatch = source.match(/^\(\?([ims]+)\)/);
  if (inlineMatch) {
    flags = inlineMatch[1];
    source = source.slice(inlineMatch[0].length);
  }
  return new RegExp(source, flags);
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

function parseAmountToMinor(value) {
  if (value === null || value === undefined) return null;
  const str = String(value).trim().replace(/,/g, '');
  if (!str) return null;
  const match = str.match(/^(\d+)(?:\.(\d{1,4}))?$/);
  if (!match) return null;
  const whole = Number(match[1]);
  const fracRaw = (match[2] || '').padEnd(2, '0').slice(0, 2);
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
    if (isBlockedPrivateHost(parsed.hostname)) return false;
    return true;
  } catch {
    return false;
  }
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
  if (['received', 'cash in', 'credited', 'deposit', 'payment received'].some((k) => lower.includes(k))) {
    return 'CREDIT';
  }
  if (['sent', 'cash out', 'debited', 'paid', 'send money', 'withdraw'].some((k) => lower.includes(k))) {
    return 'DEBIT';
  }
  return 'UNKNOWN';
}

function extractPayment(rawText, deviceId, method) {
  if (!method || method.active === false || !Array.isArray(method.extractors) || method.extractors.length === 0) {
    return null;
  }
  const text = String(rawText || '');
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

  return {
    dedup_key: dedupKey,
    internal_id: `pay_${crypto.randomBytes(8).toString('hex')}`,
    trx_id: trxId || null,
    amount: formatMinorAmount(amountMinor),
    amount_minor: amountMinor,
    sender,
    category,
    method: ident,
    status: 'UNUSED',
    raw_log: text,
    device_id: deviceId,
    timestamp: Date.now(),
    claimed_at: null,
    fee: fee || null,
    balance: balance || null,
  };
}

function testExtractors(rawText, extractors) {
  const text = String(rawText || '');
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

  const preview = extractPayment(text, 'sandbox', {
    identifier: 'sandbox',
    active: true,
    extractors: list,
  });

  return {
    fields,
    errors,
    matched_count: matchedCount,
    would_capture_payment: Boolean(preview),
    preview: preview
      ? {
          amount: preview.amount,
          trx_id: preview.trx_id,
          sender: preview.sender,
          category: preview.category,
          fee: preview.fee,
          balance: preview.balance,
        }
      : null,
  };
}

/**
 * Single-shot + 1 quick retry on 5xx/network failure with unique X-Gateway-Delivery-Id
 * for receiver idempotency. Short per-attempt timeout ensures reliable execution on Vercel.
 */
async function dispatchWebhook(webhookUrl, payment, { isServerless = false } = {}) {
  if (!isValidWebhookUrl(webhookUrl)) return { delivered: false, skipped: true };

  const deliveryId = `dlv_${crypto.randomBytes(8).toString('hex')}`;
  const body = JSON.stringify({
    event: 'payment.captured',
    delivery_id: deliveryId,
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
    timestamp: payment.timestamp,
  });

  const headers = {
    'Content-Type': 'application/json',
    'User-Agent': 'EPA-Gateway/2.1',
    'X-Gateway-Event': 'payment.captured',
    'X-Gateway-Delivery-Id': deliveryId,
  };
  const sig = signWebhookPayload(body);
  if (sig) headers['X-Gateway-Signature'] = sig;

  const maxAttempts = isServerless ? 1 : 2;
  const timeoutMs = isServerless ? 4000 : 6000;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    try {
      const res = await fetch(webhookUrl.trim(), {
        method: 'POST',
        headers,
        body,
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (res.ok || (res.status >= 400 && res.status < 500)) {
        return { delivered: res.ok, status: res.status, deliveryId };
      }
    } catch {
      clearTimeout(timer);
    }
    if (attempt < maxAttempts) {
      await new Promise((r) => setTimeout(r, 1500));
    }
  }
  return { delivered: false, deliveryId };
}

module.exports = {
  MAX_REGEX_LENGTH,
  compileSafeRegex,
  validateExtractors,
  parseAmountToMinor,
  formatMinorAmount,
  isValidWebhookUrl,
  extractSuccessReport,
  extractPayment,
  testExtractors,
  dispatchWebhook,
};
