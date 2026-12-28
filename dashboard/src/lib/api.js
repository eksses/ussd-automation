const TOKEN_KEY = 'epa_jwt';
const BASE_KEY = 'epa_api_base';

export function getApiBase() {
  const saved = (localStorage.getItem(BASE_KEY) || '').trim();
  if (saved) return saved.replace(/\/+$/, '');
  const env = (import.meta.env.VITE_API_URL || '').trim();
  if (env) return env.replace(/\/+$/, '');
  return '';
}

export function setApiBase(url) {
  const clean = String(url || '').trim().replace(/\/+$/, '');
  if (clean) localStorage.setItem(BASE_KEY, clean);
  else localStorage.removeItem(BASE_KEY);
}

export function getToken() {
  return localStorage.getItem(TOKEN_KEY) || '';
}

export function setToken(token) {
  if (token) localStorage.setItem(TOKEN_KEY, token);
  else localStorage.removeItem(TOKEN_KEY);
}

export function buildUiWsUrl(token) {
  const base = getApiBase();
  const origin = base || window.location.origin;
  const u = new URL(origin);
  u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
  u.pathname = '/ui';
  u.search = `?token=${encodeURIComponent(token)}`;
  return u.toString();
}

export function getPublicServerUrl() {
  return getApiBase() || window.location.origin;
}

export class ApiError extends Error {
  constructor(message, status, code, data) {
    super(message);
    this.status = status;
    this.code = code;
    this.data = data;
  }
}

export async function apiFetch(path, options = {}) {
  const { method = 'GET', body, auth = true, headers: extra = {} } = options;
  const headers = { Accept: 'application/json', ...extra };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (auth) {
    const token = getToken();
    if (token) headers.Authorization = `Bearer ${token}`;
  }

  let res;
  try {
    res = await fetch(`${getApiBase()}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new ApiError('Server unreachable', 0, 'NETWORK_ERROR', null);
  }

  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { message: text };
  }

  if (!res.ok) {
    if (res.status === 401 && auth) {
      setToken('');
      window.dispatchEvent(new CustomEvent('epa:unauthorized'));
    }
    throw new ApiError(
      data?.message || data?.error || `HTTP ${res.status}`,
      res.status,
      data?.error || 'REQUEST_FAILED',
      data
    );
  }
  return data;
}

export const api = {
  health: () => apiFetch('/api/health', { auth: false }),
  login: (username, password) =>
    apiFetch('/api/login', { method: 'POST', body: { username, password }, auth: false }),
  sync: () => apiFetch('/api/sync'),
  secrets: () => apiFetch('/api/secrets'),
  revealSecret: (body) => apiFetch('/api/secrets/reveal', { method: 'POST', body }),
  pinStatus: () => apiFetch('/api/secrets/pin'),
  checkStatement: (body) => apiFetch('/api/statement/check', { method: 'POST', body }),
  testStatement: (body) => apiFetch('/api/statement/test', { method: 'POST', body }),
  statementResult: (id) => apiFetch(`/api/statement/result/${encodeURIComponent(id)}`),
  setPin: (pin) => apiFetch('/api/secrets/pin', { method: 'PUT', body: { pin } }),
  clearPin: () => apiFetch('/api/secrets/pin', { method: 'DELETE' }),
  deleteDevice: (id) => apiFetch(`/api/devices/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  getDeviceConfig: (id) => apiFetch(`/api/devices/${encodeURIComponent(id)}/config`),
  saveDeviceConfig: (id, patch) =>
    apiFetch(`/api/devices/${encodeURIComponent(id)}/config`, { method: 'PUT', body: patch }),
  deviceAction: (id, action) =>
    apiFetch(`/api/devices/${encodeURIComponent(id)}/actions`, { method: 'POST', body: { action } }),
  trigger: (payload, idempotencyKey) =>
    apiFetch('/api/trigger', {
      method: 'POST',
      body: payload,
      headers: idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {},
    }),
  listExecutions: (deviceId = null) =>
    apiFetch(deviceId ? `/api/executions?device_id=${encodeURIComponent(deviceId)}` : '/api/executions'),
  getExecution: (id) => apiFetch(`/api/executions/${encodeURIComponent(id)}`),
  cancelExecution: (id, force = false) =>
    apiFetch(`/api/executions/${encodeURIComponent(id)}/cancel`, {
      method: 'POST',
      body: force ? { force: true } : {},
    }),
  deleteExecution: (id) =>
    apiFetch(`/api/executions/${encodeURIComponent(id)}?purge=1`, { method: 'DELETE' }),
  clearExecutions: (deviceId = null, purge = false) =>
    apiFetch('/api/executions/clear', {
      method: 'POST',
      body: { ...(deviceId ? { device_id: deviceId } : {}), purge },
    }),
  verifyPayment: (payload) => apiFetch('/api/verify', { method: 'POST', body: payload }),
  listPayments: (params = {}) => {
    const qs = new URLSearchParams();
    if (params.status && params.status !== 'ALL') qs.set('status', params.status);
    if (params.method && params.method !== 'all') qs.set('method', params.method);
    if (params.q) qs.set('q', params.q);
    if (params.limit != null) qs.set('limit', String(params.limit));
    if (params.offset != null) qs.set('offset', String(params.offset));
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return apiFetch(`/api/payments${suffix}`);
  },
  updatePaymentStatus: (id, status, note) =>
    apiFetch(`/api/payments/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: { status, note },
    }),
  retryPaymentWebhook: (id) =>
    apiFetch(`/api/payments/${encodeURIComponent(id)}/retry-webhook`, { method: 'POST' }),
  getAuditLogs: (limit = 100) => apiFetch(`/api/audit?limit=${encodeURIComponent(limit)}`),
  getHits: (scope = 'all', limit = 120) =>
    apiFetch(`/api/hits?scope=${encodeURIComponent(scope)}&limit=${encodeURIComponent(limit)}`),
  listSms: (params = {}) => {
    const qs = new URLSearchParams();
    if (params.limit != null) qs.set('limit', String(params.limit));
    if (params.offset != null) qs.set('offset', String(params.offset));
    if (params.device_id) qs.set('device_id', params.device_id);
    if (params.sender) qs.set('sender', params.sender);
    if (params.q) qs.set('q', params.q);
    if (params.payment !== undefined && params.payment !== '') qs.set('payment', String(params.payment));
    if (params.paged) qs.set('paged', '1');
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return apiFetch(`/api/sms${suffix}`);
  },
  deleteSms: (id) =>
    apiFetch(`/api/sms/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  downloadPaymentsCsv: async (params = {}) => {
    const qs = new URLSearchParams();
    if (params.status && params.status !== 'ALL') qs.set('status', params.status);
    if (params.method && params.method !== 'all') qs.set('method', params.method);
    if (params.q) qs.set('q', params.q);
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    const token = getToken();
    const res = await fetch(`${getApiBase()}/api/payments/export.csv${suffix}`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    if (!res.ok) throw new ApiError(`Export failed (HTTP ${res.status})`, res.status, 'EXPORT_FAILED', null);
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `epa-payments-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  },
  saveScript: (payload) => apiFetch('/api/scripts', { method: 'POST', body: payload }),
  deleteScript: (id) => apiFetch(`/api/scripts/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  saveMethod: (payload) => apiFetch('/api/methods', { method: 'POST', body: payload }),
  deleteMethod: (ident) =>
    apiFetch(`/api/methods/${encodeURIComponent(ident)}`, { method: 'DELETE' }),
  testMethod: (payload) => apiFetch('/api/methods/test', { method: 'POST', body: payload }),
};
