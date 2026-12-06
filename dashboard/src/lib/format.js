const SENSITIVE_VAR_RE = /(?:^|[^a-z])(pin|mpin|tpin|epin|pass|password|secret|otp|cvv|token)(?:[^a-z]|$)/i;

export function isSensitiveVarName(name = '') {
  return SENSITIVE_VAR_RE.test(String(name || '').trim());
}

export function normTs(ts) {
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n < 1_000_000_000_000 ? n * 1000 : n;
}

export function formatTime(ts) {
  const ms = normTs(ts);
  if (!ms) return '—';
  return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

export function formatShortTime(ts) {
  const ms = normTs(ts);
  if (!ms) return '—';
  const d = new Date(ms);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) {
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }
  return d.toLocaleDateString([], { month: 'short', day: 'numeric' });
}

export function timeAgo(ts) {
  const ms = normTs(ts);
  if (!ms) return '—';
  const sec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (sec < 10) return 'now';
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h`;
  return `${Math.floor(hr / 24)}d`;
}

export function formatAmount(val) {
  const n = Number(String(val ?? '0').replace(/,/g, ''));
  if (!Number.isFinite(n)) return '0.00';
  return n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

export function extractTemplateVars(code = '', steps = []) {
  const combined = `${code} ${(Array.isArray(steps) ? steps : []).join(' ')}`;
  const seen = new Set();
  const out = [];
  for (const m of combined.matchAll(/\{\{([^}]+)\}\}/g)) {
    const k = m[1].trim();
    if (k && !seen.has(k)) {
      seen.add(k);
      out.push(k);
    }
  }
  return out;
}

/** Neutralizes spreadsheet formula injection (M10) before RFC-4180 CSV quoting. */
export function csvEscapeCell(val) {
  let s = String(val ?? '');
  if (/^[=+\-@\t\r]/.test(s)) {
    s = `'${s}`;
  }
  return `"${s.replace(/"/g, '""')}"`;
}

export function exportPaymentsCsv(payments) {
  const cols = [
    'timestamp',
    'method',
    'category',
    'status',
    'amount',
    'trx_id',
    'sender',
    'sms_sender',
    'sim_slot',
    'device_id',
    'order_id',
    'webhook_status',
  ];
  const lines = [cols.join(',')];
  for (const p of payments) {
    lines.push(
      [
        normTs(p.timestamp) ? new Date(normTs(p.timestamp)).toISOString() : '',
        p.method,
        p.category || 'CREDIT',
        p.status,
        p.amount,
        p.trx_id || '',
        p.sender || '',
        p.sms_sender || '',
        p.sim_slot !== null && p.sim_slot !== undefined ? `SIM ${Number(p.sim_slot) + 1}` : '',
        p.device_id || '',
        p.claimed_reference || '',
        p.webhook_status || '',
      ]
        .map(csvEscapeCell)
        .join(',')
    );
  }
  const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `epa-payments-${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
  URL.revokeObjectURL(url);
}

export function buildSetupUri(serverUrl, deviceId = '', token = '') {
  const params = new URLSearchParams();
  params.set('url', serverUrl);
  if (deviceId.trim()) params.set('id', deviceId.trim());
  if (token.trim()) params.set('token', token.trim());
  return `epa://setup?${params.toString()}`;
}

export function makeIdempKey() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `req_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

export function parseCsvList(raw = '') {
  return String(raw || '')
    .split(/[\n,]/)
    .map((s) => s.trim())
    .filter(Boolean)
    .filter((v, i, arr) => arr.findIndex((x) => x.toLowerCase() === v.toLowerCase()) === i)
    .slice(0, 50);
}
