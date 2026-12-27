'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { defaultDeviceConfig, mergeDeviceConfig } = require('./config');
const {
  formatMinorAmount,
  normalizeAllowedSenders,
  parseAmountToMinor,
  redactSteps,
} = require('./extractor');

const ONLINE_TTL_MS = 45_000;
const COMMAND_TTL_MS = 60_000;
const DISPATCHED_TIMEOUT_MS = 75_000;
const ACTION_TTL_MS = 120_000;
const ACTIVE_CMD_STATUSES = new Set(['queued', 'dispatched', 'running']);
const URGENT_CANCEL_ACTIONS = new Set(['cancel_ussd', 'clear_queue']);
const IDEMPOTENCY_TTL_MS = 10 * 60_000;
const PAYMENT_WINDOW_MS = 48 * 60 * 60 * 1000;
const MAX_PENDING_PER_DEVICE = 10;
const LOG_RETENTION_MS = 14 * 24 * 60 * 60 * 1000;
const USSD_LOG_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const TERMINAL_CMD_STATUSES = new Set([
  'success',
  'success_forced',
  'failed',
  'error',
  'timeout',
  'cancelled',
]);
const ALLOWED_MANUAL_PAYMENT_STATUSES = new Set(['UNUSED', 'CLAIMED', 'VOID', 'REFUNDED']);

const DEFAULT_SCRIPTS = [
  {
    id: 'scr_default_bkash',
    name: 'bKash Send Money',
    ussd_code: '*247#',
    steps: ['1', '{{RECIPIENT}}', '{{AMOUNT}}', '{{REFERENCE}}', '{{PIN}}'],
    success_pattern: 'successful',
  },
  {
    id: 'scr_default_balance',
    name: 'Balance Check',
    ussd_code: '*121#',
    steps: [],
    success_pattern: '',
  },
];

// Default methods enforce official SMS sender allowlists (anti-spoofing)
// and match incoming CREDIT transfers only (never outgoing `sent` payouts).
const DEFAULT_METHODS = [
  {
    name: 'bKash',
    identifier: 'bkash',
    active: true,
    webhook_url: '',
    allowed_senders: ['bKash'],
    extractors: [
      {
        field_name: 'amount',
        regex: '(?i)(?:received|cash in|payment received)\\s+Tk\\s+([\\d,]+(?:\\.\\d{1,2})?)',
        group_index: 1,
      },
      {
        field_name: 'trx_id',
        regex: '(?i)TrxID\\s+([A-Z0-9]+)',
        group_index: 1,
      },
      {
        field_name: 'sender',
        regex: '(?i)from\\s+(0?1[0-9]{9}|\\+?[0-9]{7,15})',
        group_index: 1,
      },
    ],
  },
  {
    name: 'Nagad',
    identifier: 'nagad',
    active: true,
    webhook_url: '',
    allowed_senders: ['NAGAD', 'Nagad'],
    extractors: [
      {
        field_name: 'amount',
        regex: '(?i)Amount:\\s*Tk\\s*([\\d,]+(?:\\.\\d{1,2})?)',
        group_index: 1,
      },
      {
        field_name: 'trx_id',
        regex: '(?i)TxnID:\\s*([A-Z0-9]+)',
        group_index: 1,
      },
      {
        field_name: 'sender',
        regex: '(?i)Sender:\\s*(\\+?[0-9]{7,15})',
        group_index: 1,
      },
    ],
  },
];

function normalizeTimestampMs(ts) {
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return Date.now();
  return n < 1_000_000_000_000 ? Math.round(n * 1000) : Math.round(n);
}

/**
 * Dedup key for an incoming SMS. Single source of truth: the stores use it to save, and the
 * reconcile endpoint uses it to check what the server already holds.
 */
// Remembered dedup keys. Larger than before so a long offline device can never replay old SMS.
const SEEN_KEY_CAP = 50000;

function smsDedupKeyFor(deviceId, sender, body, timestamp) {
  const ts = normalizeTimestampMs(timestamp);
  return sha256(`${deviceId}|${sender}|${body}|${ts}`);
}

function sha256(str) {
  return crypto.createHash('sha256').update(String(str)).digest('hex');
}

function normalizeSmsListOpts(limitOrOpts) {
  if (typeof limitOrOpts === 'number' || limitOrOpts == null) {
    return {
      limit: Math.max(1, Math.min(500, Number(limitOrOpts) || 100)),
      offset: 0,
      deviceId: '',
      sender: '',
      q: '',
      isPayment: null,
    };
  }
  const opts = limitOrOpts;
  return {
    limit: Math.max(1, Math.min(500, Number(opts.limit) || 100)),
    offset: Math.max(0, Number(opts.offset) || 0),
    deviceId: String(opts.deviceId || '').trim(),
    sender: String(opts.sender || '').trim(),
    q: String(opts.q || '').trim(),
    isPayment:
      opts.isPayment === true || opts.isPayment === false ? opts.isPayment : null,
  };
}

function escapeRegex(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function sanitizeSimSlot(val) {
  if (val === undefined || val === null || val === '') return null;
  const n = Number(val);
  if (!Number.isInteger(n) || n < 0 || n > 3) return null;
  return n;
}

function sanitizeSims(sims) {
  if (!Array.isArray(sims)) return null;
  return sims.slice(0, 4).map((s, idx) => ({
    slot: Number.isInteger(Number(s?.slot)) ? Number(s.slot) : idx,
    carrier: String(s?.carrier || '').trim().slice(0, 64),
    number: String(s?.number || '').trim().slice(0, 32),
  }));
}

function sanitizeDevicePatch(patch = {}) {
  const out = {};
  const sims = sanitizeSims(patch.sims);
  if (sims !== null) out.sims = sims;
  if (typeof patch.battery_level === 'number' && Number.isFinite(patch.battery_level)) {
    out.battery_level = Math.max(0, Math.min(100, Math.round(patch.battery_level)));
  }
  if (typeof patch.is_charging === 'boolean') out.is_charging = patch.is_charging;
  if (typeof patch.battery_temp_c === 'number' && Number.isFinite(patch.battery_temp_c)) {
    out.battery_temp_c = Math.round(Math.max(-20, Math.min(100, patch.battery_temp_c)) * 10) / 10;
  }
  if (typeof patch.signal_level === 'number' && Number.isFinite(patch.signal_level)) {
    out.signal_level = Math.max(0, Math.min(4, Math.round(patch.signal_level)));
  }
  if (typeof patch.is_screen_on === 'boolean') out.is_screen_on = patch.is_screen_on;
  if (typeof patch.is_locked === 'boolean') out.is_locked = patch.is_locked;
  if (typeof patch.is_device_secure === 'boolean') out.is_device_secure = patch.is_device_secure;
  if (typeof patch.queue_size === 'number' && Number.isFinite(patch.queue_size)) {
    out.queue_size = Math.max(0, Math.round(patch.queue_size));
  }
  if (typeof patch.config_version === 'number' && Number.isFinite(patch.config_version)) {
    out.config_version = Math.max(0, Math.round(patch.config_version));
  }
  if (typeof patch.model === 'string' && patch.model.trim()) {
    out.model = patch.model.trim().slice(0, 80);
  }
  if (typeof patch.app_version === 'string' && patch.app_version.trim()) {
    out.app_version = patch.app_version.trim().slice(0, 32);
  }
  if (patch.transport === 'websocket' || patch.transport === 'http') {
    out.transport = patch.transport;
  }
  return out;
}

function scrubPayloadSecrets(payload) {
  if (!payload || typeof payload !== 'object') return payload;
  const indices = Array.isArray(payload.sensitive_indices) ? payload.sensitive_indices : [];
  const hasMaskedCode = typeof payload.masked_ussd_code === 'string' && payload.masked_ussd_code.length > 0;
  if (indices.length === 0 && !hasMaskedCode) return payload;
  return {
    ...payload,
    ...(hasMaskedCode ? { ussd_code: payload.masked_ussd_code } : {}),
    ...(indices.length > 0 ? { steps: redactSteps(payload.steps, indices) } : {}),
  };
}

function stripInternalPayloadFields(payload) {
  if (!payload || typeof payload !== 'object') return payload;
  const copy = { ...payload };
  delete copy.sensitive_indices;
  delete copy.masked_ussd_code;
  delete copy.match; // server-side verify context, never sent to the phone
  return copy;
}

function formatDeviceView(doc, isWsConnected, nowMs = Date.now(), config = null) {
  const wsOn = typeof isWsConnected === 'function' ? Boolean(isWsConnected(doc.device_id)) : false;
  const lastSeen = normalizeTimestampMs(doc.last_seen);
  const httpOn = doc.transport === 'http' && nowMs - lastSeen <= ONLINE_TTL_MS;
  const online = wsOn || httpOn;
  return {
    device_id: doc.device_id,
    status: online ? 'online' : 'offline',
    transport: wsOn ? 'websocket' : doc.transport || 'http',
    last_seen: lastSeen,
    battery_level: typeof doc.battery_level === 'number' ? doc.battery_level : null,
    is_charging: typeof doc.is_charging === 'boolean' ? doc.is_charging : null,
    battery_temp_c: typeof doc.battery_temp_c === 'number' ? doc.battery_temp_c : null,
    signal_level: typeof doc.signal_level === 'number' ? doc.signal_level : null,
    is_screen_on: typeof doc.is_screen_on === 'boolean' ? doc.is_screen_on : null,
    is_locked: typeof doc.is_locked === 'boolean' ? doc.is_locked : null,
    is_device_secure: typeof doc.is_device_secure === 'boolean' ? doc.is_device_secure : null,
    queue_size: typeof doc.queue_size === 'number' ? doc.queue_size : null,
    config_version: typeof doc.config_version === 'number' ? doc.config_version : null,
    model: doc.model || null,
    app_version: doc.app_version || null,
    sims: Array.isArray(doc.sims) ? doc.sims : [],
    config: config || doc.config || defaultDeviceConfig(0),
  };
}

function formatCommandSummary(cmd, latestLog = null) {
  const safe = scrubPayloadSecrets(cmd.payload || {});
  return {
    execution_id: cmd.execution_id,
    device_id: cmd.device_id,
    ussd_code: safe?.ussd_code || '',
    steps: Array.isArray(safe?.steps) ? safe.steps : [],
    step_count: Array.isArray(safe?.steps) ? safe.steps.length : 0,
    sim_slot: safe?.sim_slot ?? null,
    delivery: cmd.delivery || 'http_poll',
    status: cmd.status,
    created_at: Number(cmd.created_at || 0),
    updated_at: Number(cmd.updated_at || 0),
    expires_at: Number(cmd.expires_at || 0),
    final_response: cmd.final_response || latestLog?.response || null,
  };
}

function formatPaymentView(doc, nowMs = Date.now()) {
  const ts = normalizeTimestampMs(doc.timestamp);
  let status = String(doc.status || 'UNUSED').toUpperCase();
  if (status === 'SUCCESS') status = 'CLAIMED';
  if (status === 'UNUSED' && nowMs - ts > PAYMENT_WINDOW_MS) status = 'EXPIRED';
  const minor =
    typeof doc.amount_minor === 'number' && doc.amount_minor > 0
      ? Math.round(doc.amount_minor)
      : parseAmountToMinor(doc.amount) || 0;
  return {
    id: String(doc.id || doc._id || doc.internal_id),
    internal_id: doc.internal_id,
    trx_id: doc.trx_id || null,
    amount: minor > 0 ? formatMinorAmount(minor) : String(doc.amount || '0.00'),
    amount_minor: minor,
    sender: doc.sender || 'UNKNOWN',
    category: doc.category || 'UNKNOWN',
    method: String(doc.method || 'unknown').toLowerCase(),
    status,
    raw_log: doc.raw_log || '',
    device_id: doc.device_id || '',
    sim_slot: sanitizeSimSlot(doc.sim_slot),
    sms_sender: doc.sms_sender || null,
    timestamp: ts,
    claimed_at: doc.claimed_at ? normalizeTimestampMs(doc.claimed_at) : null,
    claimed_reference: doc.claimed_reference || null,
    note: doc.note || null,
    fee: doc.fee || null,
    balance: doc.balance || null,
    webhook_status: doc.webhook_status || null,
    webhook_http_status:
      typeof doc.webhook_http_status === 'number' ? doc.webhook_http_status : null,
    webhook_error: doc.webhook_error || null,
  };
}

function formatMethodView(doc) {
  const ident = String(doc.identifier || '').toLowerCase();
  return {
    id: String(doc.id || doc._id || ident),
    name: doc.name || ident,
    identifier: ident,
    allowed_senders: normalizeAllowedSenders(doc.allowed_senders),
    extractors: Array.isArray(doc.extractors) ? doc.extractors : [],
    webhook_url: doc.webhook_url || '',
    active: doc.active !== false,
    updated_at: normalizeTimestampMs(doc.updated_at),
  };
}

function formatScriptView(doc) {
  const id = String(doc.id || doc._id || '');
  return {
    id,
    _id: id,
    name: doc.name || '',
    ussd_code: doc.ussd_code || '',
    steps: Array.isArray(doc.steps) ? doc.steps : [],
    success_pattern: doc.success_pattern || '',
    updated_at: normalizeTimestampMs(doc.updated_at),
  };
}

function resolveDatabaseChoice() {
  const forced = (process.env.STORAGE_DRIVER || '').trim().toLowerCase();
  const pgExplicit = (process.env.POSTGRES_URL || process.env.NEON_DATABASE_URL || '').trim();
  const mongoExplicit = (process.env.MONGODB_URI || process.env.MONGO_URL || '').trim();
  const generic = (process.env.DATABASE_URL || '').trim();
  const genericIsPg = /^postgres(ql)?:\/\//i.test(generic);
  const genericIsMongo = /^mongodb(\+srv)?:\/\//i.test(generic);

  if (forced === 'postgres' || forced === 'pg' || forced === 'neon') {
    const uri = pgExplicit || (genericIsPg ? generic : '');
    return uri ? { driver: 'postgres', uri } : { driver: 'none', uri: '' };
  }
  if (forced === 'mongo' || forced === 'mongodb') {
    const uri = mongoExplicit || (genericIsMongo ? generic : '');
    return uri ? { driver: 'mongodb', uri } : { driver: 'none', uri: '' };
  }
  if (forced === 'file' || forced === 'json') {
    return { driver: 'file', uri: '' };
  }

  if (pgExplicit) return { driver: 'postgres', uri: pgExplicit };
  if (mongoExplicit) return { driver: 'mongodb', uri: mongoExplicit };
  if (genericIsPg) return { driver: 'postgres', uri: generic };
  if (genericIsMongo) return { driver: 'mongodb', uri: generic };
  return { driver: 'none', uri: '' };
}

function getConfiguredStorageKind({ isServerless = false } = {}) {
  const choice = resolveDatabaseChoice();
  if (choice.driver === 'postgres') return 'postgres';
  if (choice.driver === 'mongodb') return 'mongodb';
  if (isServerless) return 'unconfigured';
  return 'file';
}

function safeRenameSync(tmp, target) {
  try {
    fs.renameSync(tmp, target);
  } catch (err) {
    // Windows fallback when antivirus/indexer briefly holds target handle
    if (err && (err.code === 'EPERM' || err.code === 'EACCES')) {
      fs.copyFileSync(tmp, target);
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
      return;
    }
    throw err;
  }
}

// ============================================================================
// 1. Atomic Local JSON FileStore (dev & lightweight standalone)
// ============================================================================
class FileStore {
  constructor(filePath) {
    this.kind = 'file';
    this.filePath =
      filePath ||
      process.env.DATA_FILE ||
      path.resolve(process.cwd(), 'data', 'epa-store.json');
    this.state = {
      seeded_v2: false,
      devices: {},
      device_configs: {},
      device_actions: [],
      payments: [],
      seen_payment_keys: [],
      sms_logs: [],
      seen_sms_keys: [],
      ussd_logs: [],
      device_logs: [],
      audit_logs: [],
      ussd_commands: [],
      idempotency: {},
      scripts: [],
      methods: [],
      secrets: {},
    };
    this._paymentKeySet = new Set();
    this._smsKeySet = new Set();
    this._flushTimer = null;
    this._dirty = false;
  }

  async init() {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    if (fs.existsSync(this.filePath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
        this.state = { ...this.state, ...(parsed || {}) };
      } catch {
        const backup = `${this.filePath}.corrupt.${Date.now()}`;
        try { fs.renameSync(this.filePath, backup); } catch { /* ignore */ }
      }
    }
    if (!Array.isArray(this.state.seen_payment_keys)) this.state.seen_payment_keys = [];
    if (!Array.isArray(this.state.seen_sms_keys)) this.state.seen_sms_keys = [];
    if (!Array.isArray(this.state.audit_logs)) this.state.audit_logs = [];
    for (const k of this.state.seen_payment_keys) this._paymentKeySet.add(k);
    for (const p of this.state.payments) if (p.dedup_key) this._paymentKeySet.add(p.dedup_key);
    for (const k of this.state.seen_sms_keys) this._smsKeySet.add(k);
    for (const s of this.state.sms_logs) if (s.dedup_key) this._smsKeySet.add(s.dedup_key);

    if (!this.state.seeded_v2) {
      const now = Date.now();
      if (this.state.scripts.length === 0) {
        this.state.scripts = DEFAULT_SCRIPTS.map((s) => ({ ...s, updated_at: now }));
      }
      if (this.state.methods.length === 0) {
        this.state.methods = DEFAULT_METHODS.map((m) => ({
          id: m.identifier,
          ...m,
          updated_at: now,
        }));
      }
      this.state.seeded_v2 = true;
      this._persistSync();
    }
  }

  _persistSync() {
    if (this._flushTimer) {
      clearTimeout(this._flushTimer);
      this._flushTimer = null;
    }
    this._dirty = false;
    const tmp = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2), 'utf8');
    safeRenameSync(tmp, this.filePath);
  }

  _persist(immediate = false) {
    if (immediate || process.env.NODE_ENV === 'test') {
      this._persistSync();
      return;
    }
    this._dirty = true;
    if (this._flushTimer) return;
    this._flushTimer = setTimeout(() => {
      this._flushTimer = null;
      if (this._dirty) {
        try { this._persistSync(); } catch (err) {
          console.error('[FileStore] persist error:', err.message);
        }
      }
    }, 150);
    if (typeof this._flushTimer.unref === 'function') this._flushTimer.unref();
  }

  async flush() {
    if (this._dirty) this._persistSync();
  }

  async upsertDevice(deviceId, patch = {}) {
    const now = Date.now();
    const prev = this.state.devices[deviceId] || {
      device_id: deviceId,
      transport: 'http',
      last_seen: now,
      sims: [],
    };
    const clean = sanitizeDevicePatch(patch);
    const updated = {
      ...prev,
      ...clean,
      device_id: deviceId,
      last_seen: patch.last_seen ? normalizeTimestampMs(patch.last_seen) : now,
    };
    this.state.devices[deviceId] = updated;
    this._persist();
    return updated;
  }

  async getDevice(deviceId, isWsConnected) {
    const doc = this.state.devices[deviceId];
    if (!doc) return null;
    return formatDeviceView(doc, isWsConnected, Date.now(), this.state.device_configs[deviceId]);
  }

  async listDevices(isWsConnected) {
    const now = Date.now();
    return Object.values(this.state.devices)
      .map((d) => formatDeviceView(d, isWsConnected, now, this.state.device_configs[d.device_id]))
      .sort((a, b) => {
        if ((b.status === 'online') !== (a.status === 'online')) {
          return b.status === 'online' ? 1 : -1;
        }
        return b.last_seen - a.last_seen;
      });
  }

  async deleteDevice(deviceId) {
    const existed = Boolean(this.state.devices[deviceId] || this.state.device_configs[deviceId]);
    delete this.state.devices[deviceId];
    delete this.state.device_configs[deviceId];
    this.state.device_actions = this.state.device_actions.filter((a) => a.device_id !== deviceId);
    if (existed) this._persist(true);
    return existed;
  }

  async getDeviceConfig(deviceId) {
    return mergeDeviceConfig(
      this.state.device_configs[deviceId],
      {},
      this.state.device_configs[deviceId]?.updated_at || 0,
      false
    );
  }

  async setDeviceConfig(deviceId, patch) {
    const next = mergeDeviceConfig(this.state.device_configs[deviceId], patch, Date.now(), true);
    this.state.device_configs[deviceId] = next;
    this._persist(true);
    return next;
  }

  async enqueueDeviceAction(deviceId, action) {
    const now = Date.now();
    const entry = {
      id: `act_${crypto.randomBytes(6).toString('hex')}`,
      device_id: deviceId,
      action,
      created_at: now,
      expires_at: now + ACTION_TTL_MS,
    };
    this.state.device_actions = this.state.device_actions.filter((a) => a.expires_at > now);
    this.state.device_actions.push(entry);
    this._persist();
    return entry;
  }

  async drainDeviceActions(deviceId) {
    const now = Date.now();
    const matched = [];
    const remaining = [];
    for (const a of this.state.device_actions) {
      if (a.expires_at <= now) continue;
      if (a.device_id === deviceId) matched.push({ id: a.id, action: a.action, created_at: a.created_at });
      else remaining.push(a);
    }
    if (matched.length > 0 || remaining.length !== this.state.device_actions.length) {
      this.state.device_actions = remaining;
      this._persist();
    }
    return matched;
  }

  async drainCancelActions(deviceId) {
    const now = Date.now();
    const matched = [];
    const remaining = [];
    for (const a of this.state.device_actions) {
      if (a.expires_at <= now) continue;
      if (a.device_id === deviceId && URGENT_CANCEL_ACTIONS.has(a.action)) {
        matched.push({ id: a.id, action: a.action, created_at: a.created_at });
      } else {
        remaining.push(a);
      }
    }
    if (matched.length > 0 || remaining.length !== this.state.device_actions.length) {
      this.state.device_actions = remaining;
      this._persist();
    }
    return matched;
  }

  async getSecret(name) {
    const row = (this.state.secrets || {})[name];
    return row ? { ...row } : null;
  }

  async putSecret(name, row) {
    if (!this.state.secrets) this.state.secrets = {};
    this.state.secrets[name] = { blob: row.blob, updated_at: Number(row.updated_at) };
    this._persist(true);
    return true;
  }

  async deleteSecret(name) {
    if (!this.state.secrets || !this.state.secrets[name]) return false;
    delete this.state.secrets[name];
    this._persist(true);
    return true;
  }

  async listMethods() {
    return this.state.methods
      .map(formatMethodView)
      .sort((a, b) => a.identifier.localeCompare(b.identifier));
  }

  async saveMethod(data) {
    const now = Date.now();
    const ident = String(data.identifier).toLowerCase();
    const doc = {
      id: ident,
      name: data.name,
      identifier: ident,
      allowed_senders: normalizeAllowedSenders(data.allowed_senders),
      extractors: data.extractors,
      webhook_url: data.webhook_url || '',
      active: data.active !== false,
      updated_at: now,
    };
    const idx = this.state.methods.findIndex((m) => m.identifier === ident);
    if (idx >= 0) this.state.methods[idx] = doc;
    else this.state.methods.push(doc);
    this._persist(true);
    return formatMethodView(doc);
  }

  async deleteMethod(identifier) {
    const ident = String(identifier).toLowerCase();
    const before = this.state.methods.length;
    this.state.methods = this.state.methods.filter((m) => m.identifier !== ident);
    if (this.state.methods.length !== before) {
      this._persist(true);
      return true;
    }
    return false;
  }

  async listScripts() {
    return this.state.scripts.map(formatScriptView);
  }

  async getScript(id) {
    const hit = this.state.scripts.find((s) => s.id === id || s._id === id);
    return hit ? formatScriptView(hit) : null;
  }

  async saveScript(data) {
    const now = Date.now();
    const existingId = data.id || data._id || '';
    const idx = existingId ? this.state.scripts.findIndex((s) => s.id === existingId) : -1;
    const isUpdate = idx >= 0;
    const doc = {
      id: isUpdate ? this.state.scripts[idx].id : existingId || `scr_${crypto.randomBytes(6).toString('hex')}`,
      name: data.name,
      ussd_code: data.ussd_code,
      steps: data.steps,
      success_pattern: data.success_pattern || '',
      updated_at: now,
    };
    if (isUpdate) this.state.scripts[idx] = doc;
    else this.state.scripts.push(doc);
    this._persist(true);
    return { script: formatScriptView(doc), created: !isUpdate };
  }

  async deleteScript(id) {
    const before = this.state.scripts.length;
    this.state.scripts = this.state.scripts.filter((s) => s.id !== id && s._id !== id);
    if (this.state.scripts.length !== before) {
      this._persist(true);
      return true;
    }
    return false;
  }

  async hasSmsDedupKey(key) {
    return this._smsKeySet.has(key);
  }

  async saveSmsIfNew(entry) {
    const ts = normalizeTimestampMs(entry.timestamp);
    const dedupKey = sha256(`${entry.device_id}|${entry.sender}|${entry.body}|${ts}`);
    if (this._smsKeySet.has(dedupKey)) {
      return { inserted: false };
    }
    this._smsKeySet.add(dedupKey);
    this.state.seen_sms_keys.push(dedupKey);
    if (this.state.seen_sms_keys.length > SEEN_KEY_CAP) {
      const removed = this.state.seen_sms_keys.splice(0, this.state.seen_sms_keys.length - SEEN_KEY_CAP);
      for (const k of removed) this._smsKeySet.delete(k);
    }
    const doc = {
      id: `sms_${crypto.randomBytes(6).toString('hex')}`,
      dedup_key: dedupKey,
      device_id: entry.device_id,
      sender: entry.sender,
      body: entry.body,
      sim_slot: sanitizeSimSlot(entry.sim_slot),
      timestamp: ts,
      is_payment: Boolean(entry.is_payment),
      payment_id: entry.payment_id || null,
    };
    this.state.sms_logs.push(doc);
    this.state.sms_logs.sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
    if (this.state.sms_logs.length > 2500) this.state.sms_logs.length = 2500;
    this._persist();
    return { inserted: true, sms: doc };
  }

  _filterSms(opts) {
    let rows = this.state.sms_logs;
    if (opts.deviceId) {
      rows = rows.filter((r) => r.device_id === opts.deviceId);
    }
    if (opts.sender) {
      const s = opts.sender.toLowerCase();
      rows = rows.filter((r) => String(r.sender || '').toLowerCase() === s);
    }
    if (opts.isPayment !== null) {
      rows = rows.filter((r) => Boolean(r.is_payment) === opts.isPayment);
    }
    if (opts.q) {
      const needle = opts.q.toLowerCase();
      rows = rows.filter(
        (r) =>
          String(r.sender || '').toLowerCase().includes(needle) ||
          String(r.body || '').toLowerCase().includes(needle) ||
          String(r.device_id || '').toLowerCase().includes(needle)
      );
    }
    return rows;
  }

  async listSms(limitOrOpts = 100) {
    const opts = normalizeSmsListOpts(limitOrOpts);
    return this._filterSms(opts)
      .slice(opts.offset, opts.offset + opts.limit)
      .map(({ dedup_key, ...rest }) => rest);
  }

  async countSms(limitOrOpts = {}) {
    const opts = normalizeSmsListOpts(limitOrOpts);
    return this._filterSms(opts).length;
  }

  async deleteSms(id) {
    const clean = String(id || '').trim();
    if (!clean) return false;
    const before = this.state.sms_logs.length;
    this.state.sms_logs = this.state.sms_logs.filter((r) => r.id !== clean);
    if (this.state.sms_logs.length !== before) {
      this._persist(true);
      return true;
    }
    return false;
  }

  async savePaymentIfNew(payment) {
    if (this._paymentKeySet.has(payment.dedup_key)) {
      return null;
    }
    this._paymentKeySet.add(payment.dedup_key);
    this.state.seen_payment_keys.push(payment.dedup_key);
    if (this.state.seen_payment_keys.length > SEEN_KEY_CAP) {
      const removed = this.state.seen_payment_keys.splice(0, this.state.seen_payment_keys.length - SEEN_KEY_CAP);
      for (const k of removed) this._paymentKeySet.delete(k);
    }
    const doc = {
      id: payment.internal_id,
      ...payment,
      timestamp: normalizeTimestampMs(payment.timestamp),
    };
    this.state.payments.unshift(doc);
    if (this.state.payments.length > 2000) this.state.payments.length = 2000;
    this._persist(true);
    return formatPaymentView(doc);
  }

  async getPaymentById(id) {
    const clean = String(id || '').trim();
    const hit = this.state.payments.find((p) => p.internal_id === clean || p.id === clean);
    return hit ? formatPaymentView(hit) : null;
  }

  async recordPaymentWebhook(internalId, { delivered, status, error }) {
    const hit = this.state.payments.find((p) => p.internal_id === internalId);
    if (!hit) return;
    hit.webhook_status = delivered ? 'delivered' : 'failed';
    hit.webhook_http_status = typeof status === 'number' ? status : null;
    hit.webhook_error = error || null;
    this._persist();
  }

  async updatePaymentStatus(id, { status, note = null }) {
    const targetStatus = String(status || '').trim().toUpperCase();
    if (!ALLOWED_MANUAL_PAYMENT_STATUSES.has(targetStatus)) {
      return { ok: false, status: 400, error: 'INVALID_STATUS' };
    }
    const clean = String(id || '').trim();
    const hit = this.state.payments.find((p) => p.internal_id === clean || p.id === clean);
    if (!hit) return { ok: false, status: 404, error: 'NOT_FOUND' };
    hit.status = targetStatus;
    if (targetStatus === 'CLAIMED') {
      hit.claimed_at = hit.claimed_at || Date.now();
    } else if (targetStatus === 'UNUSED') {
      hit.claimed_at = null;
      hit.claimed_reference = null;
    }
    if (note !== null && note !== undefined) {
      hit.note = String(note).trim().slice(0, 200) || null;
    }
    this._persist(true);
    return { ok: true, payment: formatPaymentView(hit) };
  }

  async listPayments({ status = '', method = '', q = '', limit = 200, offset = 0 } = {}) {
    const now = Date.now();
    const filter = String(status || '').trim().toUpperCase();
    const methodFilter = String(method || '').trim().toLowerCase();
    const search = String(q || '').trim().toLowerCase();
    const matched = [];
    for (const p of this.state.payments) {
      const view = formatPaymentView(p, now);
      if (filter && filter !== 'ALL' && view.status !== filter) continue;
      if (methodFilter && view.method !== methodFilter) continue;
      if (search) {
        const hay = `${view.trx_id || ''} ${view.sender || ''} ${view.method} ${view.amount} ${view.claimed_reference || ''}`.toLowerCase();
        if (!hay.includes(search)) continue;
      }
      matched.push(view);
    }
    return matched.slice(offset, offset + limit);
  }

  async verifyAndClaimPayment({
    trxId = '',
    senderSuffix = '',
    method = '',
    orderId = '',
    exactAmount = false,
    requiredMinor,
  }) {
    const now = Date.now();
    const cutoff = now - PAYMENT_WINDOW_MS;
    const cleanTrx = trxId ? trxId.trim().toUpperCase() : '';
    const cleanSuffix = senderSuffix ? senderSuffix.trim().toLowerCase() : '';
    const cleanMethod = method ? method.trim().toLowerCase() : '';
    const cleanOrderId = orderId ? orderId.trim().slice(0, 128) : '';

    if (cleanTrx) {
      const byTrx = this.state.payments.filter((p) => {
        if (String(p.trx_id || '').toUpperCase() !== cleanTrx) return false;
        if (cleanMethod && String(p.method || '').toLowerCase() !== cleanMethod) return false;
        if (cleanSuffix && !String(p.sender || '').toLowerCase().endsWith(cleanSuffix)) return false;
        return true;
      });
      if (byTrx.length > 0) {
        // Idempotent replay when same merchant order_id retries after timeout
        if (cleanOrderId) {
          const sameOrder = byTrx.find(
            (p) =>
              ['CLAIMED', 'SUCCESS'].includes(String(p.status || '').toUpperCase()) &&
              p.claimed_reference === cleanOrderId
          );
          if (sameOrder) {
            const actual = sameOrder.amount_minor || parseAmountToMinor(sameOrder.amount) || 0;
            return {
              ok: true,
              replayed: true,
              overpaidMinor: Math.max(0, actual - requiredMinor),
              payment: formatPaymentView(sameOrder, now),
            };
          }
        }
        // Reject outgoing DEBIT payouts explicitly
        if (byTrx.every((p) => String(p.category || '').toUpperCase() === 'DEBIT' || String(p.status || '').toUpperCase() === 'RECORDED')) {
          return {
            ok: false,
            status: 400,
            error: 'REJECT_DEBIT',
            message: 'Transaction is an outgoing transfer (DEBIT), not an incoming deposit.',
          };
        }
        const unusedFresh = byTrx.filter((p) => {
          const st = String(p.status || '').toUpperCase();
          return (
            st === 'UNUSED' &&
            String(p.category || '').toUpperCase() !== 'DEBIT' &&
            normalizeTimestampMs(p.timestamp) >= cutoff
          );
        });
        if (unusedFresh.length === 0) {
          if (byTrx.some((p) => ['CLAIMED', 'SUCCESS'].includes(String(p.status || '').toUpperCase()))) {
            return { ok: false, status: 409, error: 'REJECT_ALREADY_CLAIMED', message: 'This payment was already claimed.' };
          }
          if (byTrx.some((p) => ['VOID', 'REFUNDED'].includes(String(p.status || '').toUpperCase()))) {
            return { ok: false, status: 409, error: 'REJECT_VOIDED', message: 'This payment was voided or refunded.' };
          }
          return { ok: false, status: 410, error: 'REJECT_EXPIRED', message: 'This payment is older than the 48-hour claim window.' };
        }
      }
    }

    const candidates = this.state.payments.filter((p) => {
      const st = String(p.status || '').toUpperCase();
      if (st !== 'UNUSED') return false;
      if (String(p.category || '').toUpperCase() === 'DEBIT') return false;
      if (normalizeTimestampMs(p.timestamp) < cutoff) return false;
      if (cleanMethod && String(p.method || '').toLowerCase() !== cleanMethod) return false;
      if (cleanTrx && String(p.trx_id || '').toUpperCase() !== cleanTrx) return false;
      if (cleanSuffix && !String(p.sender || '').toLowerCase().endsWith(cleanSuffix)) return false;
      return true;
    });

    if (candidates.length === 0) {
      return { ok: false, status: 404, error: 'REJECT_NOT_FOUND', message: 'No unused matching payment found within the last 48 hours.' };
    }
    if (candidates.length > 1) {
      return { ok: false, status: 409, error: 'REJECT_AMBIGUOUS', message: 'Multiple unused payments match. Provide trx_id or method to uniquely verify.' };
    }

    const target = candidates[0];
    const actualMinor =
      typeof target.amount_minor === 'number' && target.amount_minor > 0
        ? target.amount_minor
        : parseAmountToMinor(target.amount) || 0;

    if (actualMinor < requiredMinor) {
      return {
        ok: false,
        status: 400,
        error: 'REJECT_UNDERPAID',
        message: `Received ${formatMinorAmount(actualMinor)} but required ${formatMinorAmount(requiredMinor)}.`,
      };
    }
    if (exactAmount && actualMinor > requiredMinor) {
      return {
        ok: false,
        status: 400,
        error: 'REJECT_OVERPAID',
        message: `Received ${formatMinorAmount(actualMinor)} which differs from exact required ${formatMinorAmount(requiredMinor)}.`,
      };
    }

    target.status = 'CLAIMED';
    target.claimed_at = now;
    if (cleanOrderId) target.claimed_reference = cleanOrderId;
    this._persist(true);
    return {
      ok: true,
      replayed: false,
      overpaidMinor: Math.max(0, actualMinor - requiredMinor),
      payment: formatPaymentView(target, now),
    };
  }

  async logUssdResponse(entry) {
    const doc = {
      id: `ul_${crypto.randomBytes(6).toString('hex')}`,
      execution_id: entry.execution_id,
      device_id: entry.device_id,
      status: String(entry.status || '').toLowerCase(),
      response: String(entry.response || ''),
      timestamp: normalizeTimestampMs(entry.timestamp),
    };
    this.state.ussd_logs.unshift(doc);
    if (this.state.ussd_logs.length > 600) this.state.ussd_logs.length = 600;
    this._persist();
    return doc;
  }

  async listUssdHistory(limit = 200) {
    return this.state.ussd_logs.slice(0, limit);
  }

  async addDeviceLogs(deviceId, lines) {
    let count = 0;
    for (const item of lines) {
      const msg = String(item.message || '').slice(0, 2000);
      if (!msg) continue;
      this.state.device_logs.unshift({
        id: `dl_${crypto.randomBytes(6).toString('hex')}`,
        device_id: deviceId,
        message: msg,
        timestamp: normalizeTimestampMs(item.timestamp),
      });
      count += 1;
    }
    if (this.state.device_logs.length > 500) this.state.device_logs.length = 500;
    if (count > 0) this._persist();
    return count;
  }

  async listDeviceLogs(limit = 200) {
    return this.state.device_logs.slice(0, limit);
  }

  async addAuditLog({ actor = 'system', role = 'system', action, target = '', detail = '', ip = '' }) {
    const entry = {
      id: `aud_${crypto.randomBytes(6).toString('hex')}`,
      actor: String(actor).slice(0, 64),
      role: String(role).slice(0, 24),
      action: String(action).slice(0, 64),
      target: String(target).slice(0, 96),
      detail: String(detail).slice(0, 256),
      ip: String(ip).slice(0, 64),
      timestamp: Date.now(),
    };
    this.state.audit_logs.unshift(entry);
    if (this.state.audit_logs.length > 500) this.state.audit_logs.length = 500;
    this._persist();
    return entry;
  }

  async listAuditLogs(limit = 100) {
    return this.state.audit_logs.slice(0, limit);
  }

  async expireStaleCommands(deviceId = null) {
    const now = Date.now();
    let changed = false;
    for (const cmd of this.state.ussd_commands) {
      if (deviceId && cmd.device_id !== deviceId) continue;
      if (cmd.status === 'queued' && cmd.expires_at <= now) {
        cmd.status = 'timeout';
        cmd.updated_at = now;
        cmd.payload = scrubPayloadSecrets(cmd.payload);
        cmd.final_response = 'Command expired in queue before device claimed it.';
        this.state.ussd_logs.unshift({
          id: `ul_${crypto.randomBytes(6).toString('hex')}`,
          execution_id: cmd.execution_id,
          device_id: cmd.device_id,
          status: 'timeout',
          response: cmd.final_response,
          timestamp: now,
        });
        changed = true;
      } else if (
        (cmd.status === 'dispatched' || cmd.status === 'running') &&
        now - (cmd.updated_at || cmd.created_at) >= DISPATCHED_TIMEOUT_MS
      ) {
        cmd.status = 'timeout';
        cmd.updated_at = now;
        cmd.payload = scrubPayloadSecrets(cmd.payload);
        cmd.final_response =
          'No response from phone after dispatch — check carrier SMS/balance before retrying.';
        this.state.ussd_logs.unshift({
          id: `ul_${crypto.randomBytes(6).toString('hex')}`,
          execution_id: cmd.execution_id,
          device_id: cmd.device_id,
          status: 'timeout',
          response: cmd.final_response,
          timestamp: now,
        });
        changed = true;
      }
    }
    if (changed) {
      if (this.state.ussd_logs.length > 600) this.state.ussd_logs.length = 600;
      this._persist();
    }
  }

  async countQueuedCommands(deviceId) {
    await this.expireStaleCommands(deviceId);
    return this.state.ussd_commands.filter(
      (c) => c.device_id === deviceId && c.status === 'queued'
    ).length;
  }

  /**
   * Atomic reservation to prevent concurrent Idempotency-Key TOCTOU double-execution.
   */
  async reserveIdempotencyKey(key, requestHash, ttlMs = IDEMPOTENCY_TTL_MS) {
    if (!key) return { state: 'acquired' };
    const now = Date.now();
    const rec = this.state.idempotency[key];
    if (rec && rec.expires_at > now) {
      if (rec.request_hash && requestHash && rec.request_hash !== requestHash) {
        return { state: 'mismatch' };
      }
      if (rec.in_progress) return { state: 'in_progress' };
      return { state: 'replay', response: rec.response };
    }
    this.state.idempotency[key] = {
      in_progress: true,
      request_hash: requestHash || '',
      response: null,
      expires_at: now + ttlMs,
    };
    return { state: 'acquired' };
  }

  async completeIdempotencyKey(key, requestHash, response, ttlMs = IDEMPOTENCY_TTL_MS) {
    if (!key) return;
    const now = Date.now();
    for (const [k, v] of Object.entries(this.state.idempotency)) {
      if (v.expires_at <= now) delete this.state.idempotency[k];
    }
    this.state.idempotency[key] = {
      in_progress: false,
      request_hash: requestHash || '',
      response,
      expires_at: now + ttlMs,
    };
    this._persist();
  }

  async releaseIdempotencyKey(key) {
    if (!key) return;
    if (this.state.idempotency[key]?.in_progress) {
      delete this.state.idempotency[key];
    }
  }

  async enqueueCommand({
    executionId,
    deviceId,
    payload,
    delivery,
    status,
    successPattern = '',
    scrubImmediately = false,
  }) {
    const now = Date.now();
    const expiresAt = payload.expires_at || now + COMMAND_TTL_MS;
    const storedPayload = scrubImmediately
      ? scrubPayloadSecrets({ ...payload, expires_at: expiresAt })
      : { ...payload, expires_at: expiresAt };
    const doc = {
      execution_id: executionId,
      device_id: deviceId,
      payload: storedPayload,
      success_pattern: String(successPattern || '').slice(0, 128),
      delivery,
      status,
      created_at: now,
      updated_at: now,
      expires_at: expiresAt,
      final_response: null,
    };
    this.state.ussd_commands.push(doc);
    if (this.state.ussd_commands.length > 500) {
      this.state.ussd_commands = this.state.ussd_commands.slice(-500);
    }
    this._persist(true);
    return doc;
  }

  async claimPendingCommands(deviceId, limit = 5) {
    await this.expireStaleCommands(deviceId);
    const now = Date.now();
    const claimed = [];
    for (const cmd of this.state.ussd_commands) {
      if (cmd.device_id === deviceId && cmd.status === 'queued' && cmd.expires_at > now) {
        const wirePayload = stripInternalPayloadFields(cmd.payload);
        cmd.status = 'dispatched';
        cmd.updated_at = now;
        // Scrub PIN/secret step values from persisted state once claimed by the phone
        cmd.payload = scrubPayloadSecrets(cmd.payload);
        claimed.push(wirePayload);
        if (claimed.length >= limit) break;
      }
    }
    if (claimed.length > 0) this._persist(true);
    return claimed;
  }

  async requeueCommand(executionId, originalPayload = null) {
    const cmd = this.state.ussd_commands.find((c) => c.execution_id === executionId);
    if (!cmd || cmd.status !== 'dispatched') return false;
    cmd.status = 'queued';
    cmd.delivery = 'http_poll';
    cmd.updated_at = Date.now();
    if (originalPayload) cmd.payload = originalPayload;
    this._persist(true);
    return true;
  }

  async updateCommandStatus(executionId, deviceId, status, response) {
    const cmd = this.state.ussd_commands.find((c) => c.execution_id === executionId);
    if (!cmd) return { ok: false, reason: 'NOT_FOUND' };
    if (deviceId && cmd.device_id !== deviceId) {
      return { ok: false, reason: 'DEVICE_MISMATCH' };
    }
    if (TERMINAL_CMD_STATUSES.has(cmd.status)) {
      return { ok: false, reason: 'ALREADY_TERMINAL', currentStatus: cmd.status };
    }
    cmd.status = status;
    cmd.updated_at = Date.now();
    if (TERMINAL_CMD_STATUSES.has(status)) {
      cmd.final_response = response;
      cmd.payload = scrubPayloadSecrets(cmd.payload);
    }
    this._persist(TERMINAL_CMD_STATUSES.has(status));
    return { ok: true, successPattern: cmd.success_pattern || '', payload: cmd.payload || null };
  }

  async listActiveCommands(deviceId = null, limit = 50) {
    await this.expireStaleCommands(deviceId);
    const active = this.state.ussd_commands
      .filter((c) => (!deviceId || c.device_id === deviceId) && ACTIVE_CMD_STATUSES.has(c.status))
      .slice()
      .sort((a, b) => (b.created_at || 0) - (a.created_at || 0))
      .slice(0, limit);
    return active.map((cmd) => {
      const latest = this.state.ussd_logs.find((l) => l.execution_id === cmd.execution_id) || null;
      return formatCommandSummary(cmd, latest);
    });
  }

  async cancelExecution(executionId, { force = false, reason = null } = {}) {
    await this.expireStaleCommands();
    const cmd = this.state.ussd_commands.find((c) => c.execution_id === executionId);
    if (!cmd) return { ok: false, status: 404, error: 'NOT_FOUND' };
    if (force) {
      if (!ACTIVE_CMD_STATUSES.has(cmd.status)) {
        return { ok: false, status: 409, error: 'NOT_CANCELLABLE', currentStatus: cmd.status };
      }
    } else if (cmd.status !== 'queued') {
      return { ok: false, status: 409, error: 'NOT_CANCELLABLE', currentStatus: cmd.status };
    }
    const prevStatus = cmd.status;
    const now = Date.now();
    const msg =
      reason ||
      (prevStatus === 'queued'
        ? 'Cancelled by operator before device claimed command.'
        : 'Force-closed by operator while running.');
    cmd.status = 'cancelled';
    cmd.updated_at = now;
    cmd.payload = scrubPayloadSecrets(cmd.payload);
    cmd.final_response = msg;
    this.state.ussd_logs.unshift({
      id: `ul_${crypto.randomBytes(6).toString('hex')}`,
      execution_id: cmd.execution_id,
      device_id: cmd.device_id,
      status: 'cancelled',
      response: msg,
      timestamp: now,
    });
    if (this.state.ussd_logs.length > 600) this.state.ussd_logs.length = 600;
    this._persist(true);
    return {
      ok: true,
      execution_id: executionId,
      device_id: cmd.device_id,
      previous_status: prevStatus,
      status: 'cancelled',
      message: msg,
    };
  }

  async deleteExecution(executionId) {
    const cmdIdx = this.state.ussd_commands.findIndex((c) => c.execution_id === executionId);
    const prevLogsLen = this.state.ussd_logs.length;
    const cmd = cmdIdx >= 0 ? this.state.ussd_commands[cmdIdx] : null;
    const firstLog = this.state.ussd_logs.find((l) => l.execution_id === executionId) || null;
    if (!cmd && !firstLog) return { ok: false, status: 404, error: 'NOT_FOUND' };
    if (cmdIdx >= 0) this.state.ussd_commands.splice(cmdIdx, 1);
    this.state.ussd_logs = this.state.ussd_logs.filter((l) => l.execution_id !== executionId);
    this._persist(true);
    return {
      ok: true,
      execution_id: executionId,
      device_id: cmd?.device_id || firstLog?.device_id || null,
      was_active: Boolean(cmd && ACTIVE_CMD_STATUSES.has(cmd.status)),
      removed_logs: prevLogsLen - this.state.ussd_logs.length,
    };
  }

  async clearActiveCommands(deviceId = null, { purge = false } = {}) {
    await this.expireStaleCommands(deviceId);
    const now = Date.now();
    const targets = this.state.ussd_commands.filter(
      (c) => (!deviceId || c.device_id === deviceId) && ACTIVE_CMD_STATUSES.has(c.status)
    );
    const execIds = targets.map((c) => c.execution_id);
    const deviceIds = Array.from(new Set(targets.map((c) => c.device_id).filter(Boolean)));
    if (targets.length === 0) return { cleared: 0, execution_ids: [], device_ids: [] };
    if (purge) {
      const idSet = new Set(execIds);
      this.state.ussd_commands = this.state.ussd_commands.filter((c) => !idSet.has(c.execution_id));
      this.state.ussd_logs = this.state.ussd_logs.filter((l) => !idSet.has(l.execution_id));
    } else {
      const msg = 'Force-closed by operator (queue cleared).';
      for (const cmd of targets) {
        cmd.status = 'cancelled';
        cmd.updated_at = now;
        cmd.payload = scrubPayloadSecrets(cmd.payload);
        cmd.final_response = msg;
        this.state.ussd_logs.unshift({
          id: `ul_${crypto.randomBytes(6).toString('hex')}`,
          execution_id: cmd.execution_id,
          device_id: cmd.device_id,
          status: 'cancelled',
          response: msg,
          timestamp: now,
        });
      }
      if (this.state.ussd_logs.length > 600) this.state.ussd_logs.length = 600;
    }
    this._persist(true);
    return { cleared: execIds.length, execution_ids: execIds, device_ids: deviceIds };
  }

  async getExecution(executionId) {
    await this.expireStaleCommands();
    const cmd = this.state.ussd_commands.find((c) => c.execution_id === executionId) || null;
    const logs = this.state.ussd_logs
      .filter((l) => l.execution_id === executionId)
      .slice()
      .reverse();
    if (!cmd && logs.length === 0) return null;
    const latest = logs[logs.length - 1] || null;
    const safePayload = cmd ? scrubPayloadSecrets(cmd.payload) : null;
    return {
      execution_id: executionId,
      device_id: cmd?.device_id || latest?.device_id || null,
      status: cmd?.status || latest?.status || 'unknown',
      delivery: cmd?.delivery || null,
      ussd_code: safePayload?.ussd_code || null,
      steps: safePayload?.steps || [],
      created_at: cmd?.created_at || logs[0]?.timestamp || null,
      updated_at: cmd?.updated_at || latest?.timestamp || null,
      expires_at: cmd?.expires_at || null,
      final_response: cmd?.final_response ?? latest?.response ?? null,
      logs,
    };
  }
}

// ============================================================================
// 2. Neon Postgres / PostgreSQL Store (`pg`)
// ============================================================================
const POSTGRES_DDL = `
CREATE TABLE IF NOT EXISTS epa_meta (
  key TEXT PRIMARY KEY,
  value JSONB NOT NULL DEFAULT '{}'::jsonb
);
CREATE TABLE IF NOT EXISTS epa_devices (
  device_id TEXT PRIMARY KEY,
  transport TEXT NOT NULL DEFAULT 'http',
  last_seen BIGINT NOT NULL,
  battery_level INTEGER,
  is_charging BOOLEAN,
  battery_temp_c DOUBLE PRECISION,
  signal_level INTEGER,
  is_screen_on BOOLEAN,
  is_locked BOOLEAN,
  is_device_secure BOOLEAN,
  queue_size INTEGER,
  config_version INTEGER,
  model TEXT,
  app_version TEXT,
  sims JSONB NOT NULL DEFAULT '[]'::jsonb
);
CREATE TABLE IF NOT EXISTS epa_device_configs (
  device_id TEXT PRIMARY KEY,
  config JSONB NOT NULL
);
CREATE TABLE IF NOT EXISTS epa_device_actions (
  id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL,
  action TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_epa_actions_dev ON epa_device_actions (device_id, expires_at);
CREATE TABLE IF NOT EXISTS epa_secrets (
  name TEXT PRIMARY KEY,
  blob TEXT NOT NULL,
  updated_at BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS epa_payment_methods (
  identifier TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  allowed_senders JSONB NOT NULL DEFAULT '[]'::jsonb,
  extractors JSONB NOT NULL DEFAULT '[]'::jsonb,
  webhook_url TEXT NOT NULL DEFAULT '',
  active BOOLEAN NOT NULL DEFAULT TRUE,
  updated_at BIGINT NOT NULL
);
ALTER TABLE epa_payment_methods ADD COLUMN IF NOT EXISTS allowed_senders JSONB NOT NULL DEFAULT '[]'::jsonb;
CREATE TABLE IF NOT EXISTS epa_ussd_scripts (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  ussd_code TEXT NOT NULL,
  steps JSONB NOT NULL DEFAULT '[]'::jsonb,
  success_pattern TEXT NOT NULL DEFAULT '',
  updated_at BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS epa_sms_logs (
  id TEXT PRIMARY KEY,
  dedup_key TEXT UNIQUE NOT NULL,
  device_id TEXT NOT NULL,
  sender TEXT NOT NULL,
  body TEXT NOT NULL,
  sim_slot INTEGER,
  timestamp BIGINT NOT NULL,
  is_payment BOOLEAN NOT NULL DEFAULT FALSE,
  payment_id TEXT
);
ALTER TABLE epa_sms_logs ADD COLUMN IF NOT EXISTS sim_slot INTEGER;
CREATE INDEX IF NOT EXISTS idx_epa_sms_ts ON epa_sms_logs (timestamp DESC);
CREATE TABLE IF NOT EXISTS epa_payments (
  internal_id TEXT PRIMARY KEY,
  dedup_key TEXT UNIQUE NOT NULL,
  trx_id TEXT,
  amount TEXT NOT NULL,
  amount_minor BIGINT NOT NULL,
  sender TEXT NOT NULL DEFAULT 'UNKNOWN',
  category TEXT NOT NULL DEFAULT 'UNKNOWN',
  method TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'UNUSED',
  raw_log TEXT NOT NULL DEFAULT '',
  device_id TEXT NOT NULL DEFAULT '',
  sim_slot INTEGER,
  sms_sender TEXT,
  timestamp BIGINT NOT NULL,
  claimed_at BIGINT,
  claimed_reference TEXT,
  note TEXT,
  fee TEXT,
  balance TEXT,
  webhook_status TEXT,
  webhook_http_status INTEGER,
  webhook_error TEXT
);
ALTER TABLE epa_payments ADD COLUMN IF NOT EXISTS sim_slot INTEGER;
ALTER TABLE epa_payments ADD COLUMN IF NOT EXISTS sms_sender TEXT;
ALTER TABLE epa_payments ADD COLUMN IF NOT EXISTS claimed_reference TEXT;
ALTER TABLE epa_payments ADD COLUMN IF NOT EXISTS note TEXT;
ALTER TABLE epa_payments ADD COLUMN IF NOT EXISTS webhook_status TEXT;
ALTER TABLE epa_payments ADD COLUMN IF NOT EXISTS webhook_http_status INTEGER;
ALTER TABLE epa_payments ADD COLUMN IF NOT EXISTS webhook_error TEXT;
CREATE INDEX IF NOT EXISTS idx_epa_payments_ts ON epa_payments (timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_epa_payments_trx ON epa_payments (UPPER(trx_id));
CREATE INDEX IF NOT EXISTS idx_epa_payments_status ON epa_payments (status, timestamp DESC);
CREATE TABLE IF NOT EXISTS epa_ussd_commands (
  execution_id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL,
  payload JSONB NOT NULL,
  success_pattern TEXT NOT NULL DEFAULT '',
  delivery TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL,
  final_response TEXT
);
ALTER TABLE epa_ussd_commands ADD COLUMN IF NOT EXISTS success_pattern TEXT NOT NULL DEFAULT '';
CREATE INDEX IF NOT EXISTS idx_epa_cmd_poll ON epa_ussd_commands (device_id, status, created_at ASC);
CREATE TABLE IF NOT EXISTS epa_ussd_logs (
  id TEXT PRIMARY KEY,
  execution_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  status TEXT NOT NULL,
  response TEXT NOT NULL DEFAULT '',
  timestamp BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_epa_ulogs_ts ON epa_ussd_logs (timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_epa_ulogs_exec ON epa_ussd_logs (execution_id, timestamp ASC);
CREATE TABLE IF NOT EXISTS epa_device_logs (
  id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL,
  message TEXT NOT NULL,
  timestamp BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_epa_dlogs_ts ON epa_device_logs (timestamp DESC);
CREATE TABLE IF NOT EXISTS epa_audit_logs (
  id TEXT PRIMARY KEY,
  actor TEXT NOT NULL,
  role TEXT NOT NULL,
  action TEXT NOT NULL,
  target TEXT NOT NULL DEFAULT '',
  detail TEXT NOT NULL DEFAULT '',
  ip TEXT NOT NULL DEFAULT '',
  timestamp BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_epa_audit_ts ON epa_audit_logs (timestamp DESC);
CREATE TABLE IF NOT EXISTS epa_idempotency (
  key TEXT PRIMARY KEY,
  request_hash TEXT NOT NULL DEFAULT '',
  in_progress BOOLEAN NOT NULL DEFAULT FALSE,
  response JSONB,
  expires_at BIGINT NOT NULL
);
ALTER TABLE epa_idempotency ADD COLUMN IF NOT EXISTS request_hash TEXT NOT NULL DEFAULT '';
ALTER TABLE epa_idempotency ADD COLUMN IF NOT EXISTS in_progress BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE epa_idempotency ALTER COLUMN response DROP NOT NULL;
`;

class PostgresStore {
  constructor(uri, { pool = null, isServerless = false } = {}) {
    this.kind = 'postgres';
    this.uri = uri;
    this.pool = pool;
    this.isServerless = isServerless;
    this._lastPruneAt = 0;
  }

  async init() {
    if (!this.pool) {
      const { Pool } = require('pg');
      const needsSsl =
        /sslmode=(require|verify-ca|verify-full)/i.test(this.uri) ||
        /neon\.tech|supabase\.co|railway\.app|render\.com/i.test(this.uri);
      const insecureTls = process.env.PG_TLS_INSECURE === '1';
      this.pool = new Pool({
        connectionString: this.uri,
        max: this.isServerless ? 3 : 10,
        idleTimeoutMillis: this.isServerless ? 10_000 : 30_000,
        connectionTimeoutMillis: 10_000,
        ssl: needsSsl ? { rejectUnauthorized: !insecureTls } : undefined,
      });
      // Prevent unhandled 'error' event crashes when Neon scale-to-zero drops idle sockets
      this.pool.on('error', (err) => {
        if (process.env.NODE_ENV !== 'test') {
          console.error('[PG Pool] idle client error:', err?.message || err);
        }
      });
    }
    await this.pool.query(POSTGRES_DDL);

    // Concurrent-safe deterministic seeding via ON CONFLICT DO NOTHING
    const seedRes = await this.pool.query(
      "INSERT INTO epa_meta (key, value) VALUES ('seed_v2', '{\"ok\":true}'::jsonb) ON CONFLICT (key) DO NOTHING RETURNING key"
    );
    if (seedRes.rowCount > 0) {
      const now = Date.now();
      for (const s of DEFAULT_SCRIPTS) {
        await this.pool.query(
          `INSERT INTO epa_ussd_scripts (id, name, ussd_code, steps, success_pattern, updated_at)
           VALUES ($1, $2, $3, $4::jsonb, $5, $6)
           ON CONFLICT (id) DO NOTHING`,
          [s.id, s.name, s.ussd_code, JSON.stringify(s.steps), s.success_pattern, now]
        );
      }
      for (const m of DEFAULT_METHODS) {
        await this.pool.query(
          `INSERT INTO epa_payment_methods (identifier, name, allowed_senders, extractors, webhook_url, active, updated_at)
           VALUES ($1, $2, $3::jsonb, $4::jsonb, $5, $6, $7)
           ON CONFLICT (identifier) DO NOTHING`,
          [
            m.identifier,
            m.name,
            JSON.stringify(m.allowed_senders),
            JSON.stringify(m.extractors),
            m.webhook_url,
            m.active,
            now,
          ]
        );
      }
    }
  }

  async _maybePruneRetention(nowMs = Date.now()) {
    if (nowMs - this._lastPruneAt < 10 * 60_000) return;
    this._lastPruneAt = nowMs;
    await Promise.allSettled([
      this.pool.query('DELETE FROM epa_idempotency WHERE expires_at <= $1', [nowMs]),
      this.pool.query('DELETE FROM epa_device_actions WHERE expires_at <= $1', [nowMs]),
      this.pool.query('DELETE FROM epa_device_logs WHERE timestamp < $1', [nowMs - LOG_RETENTION_MS]),
      this.pool.query('DELETE FROM epa_ussd_logs WHERE timestamp < $1', [nowMs - USSD_LOG_RETENTION_MS]),
      this.pool.query('DELETE FROM epa_audit_logs WHERE timestamp < $1', [nowMs - LOG_RETENTION_MS]),
    ]);
  }

  async flush() {}

  async upsertDevice(deviceId, patch = {}) {
    const now = Date.now();
    const lastSeen = patch.last_seen ? normalizeTimestampMs(patch.last_seen) : now;
    const c = sanitizeDevicePatch(patch);
    const res = await this.pool.query(
      `INSERT INTO epa_devices (
        device_id, transport, last_seen, battery_level, is_charging, battery_temp_c,
        signal_level, is_screen_on, is_locked, is_device_secure, queue_size,
        config_version, model, app_version, sims
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15::jsonb)
      ON CONFLICT (device_id) DO UPDATE SET
        transport = COALESCE($16, epa_devices.transport),
        last_seen = $3,
        battery_level = COALESCE($4, epa_devices.battery_level),
        is_charging = COALESCE($5, epa_devices.is_charging),
        battery_temp_c = COALESCE($6, epa_devices.battery_temp_c),
        signal_level = COALESCE($7, epa_devices.signal_level),
        is_screen_on = COALESCE($8, epa_devices.is_screen_on),
        is_locked = COALESCE($9, epa_devices.is_locked),
        is_device_secure = COALESCE($10, epa_devices.is_device_secure),
        queue_size = COALESCE($11, epa_devices.queue_size),
        config_version = COALESCE($12, epa_devices.config_version),
        model = COALESCE($13, epa_devices.model),
        app_version = COALESCE($14, epa_devices.app_version),
        sims = COALESCE($17::jsonb, epa_devices.sims)
      RETURNING *`,
      [
        deviceId,
        c.transport || 'http',
        lastSeen,
        c.battery_level ?? null,
        c.is_charging ?? null,
        c.battery_temp_c ?? null,
        c.signal_level ?? null,
        c.is_screen_on ?? null,
        c.is_locked ?? null,
        c.is_device_secure ?? null,
        c.queue_size ?? null,
        c.config_version ?? null,
        c.model ?? null,
        c.app_version ?? null,
        JSON.stringify(c.sims || []),
        c.transport ?? null,
        c.sims ? JSON.stringify(c.sims) : null,
      ]
    );
    return res.rows[0];
  }

  async getDevice(deviceId, isWsConnected) {
    const [dRes, cfg] = await Promise.all([
      this.pool.query('SELECT * FROM epa_devices WHERE device_id = $1', [deviceId]),
      this.getDeviceConfig(deviceId),
    ]);
    if (dRes.rowCount === 0) return null;
    const row = dRes.rows[0];
    return formatDeviceView({ ...row, last_seen: Number(row.last_seen) }, isWsConnected, Date.now(), cfg);
  }

  async listDevices(isWsConnected) {
    const [dRes, cRes] = await Promise.all([
      this.pool.query('SELECT * FROM epa_devices'),
      this.pool.query('SELECT device_id, config FROM epa_device_configs'),
    ]);
    const cfgMap = new Map(cRes.rows.map((r) => [r.device_id, r.config]));
    const now = Date.now();
    return dRes.rows
      .map((r) =>
        formatDeviceView(
          { ...r, last_seen: Number(r.last_seen) },
          isWsConnected,
          now,
          mergeDeviceConfig(cfgMap.get(r.device_id), {}, cfgMap.get(r.device_id)?.updated_at || 0, false)
        )
      )
      .sort((a, b) => {
        if ((b.status === 'online') !== (a.status === 'online')) {
          return b.status === 'online' ? 1 : -1;
        }
        return b.last_seen - a.last_seen;
      });
  }

  async deleteDevice(deviceId) {
    const res = await this.pool.query('DELETE FROM epa_devices WHERE device_id = $1', [deviceId]);
    const cRes = await this.pool.query('DELETE FROM epa_device_configs WHERE device_id = $1', [deviceId]);
    await this.pool.query('DELETE FROM epa_device_actions WHERE device_id = $1', [deviceId]);
    return res.rowCount > 0 || cRes.rowCount > 0;
  }

  async getDeviceConfig(deviceId) {
    const res = await this.pool.query('SELECT config FROM epa_device_configs WHERE device_id = $1', [deviceId]);
    const existing = res.rows[0]?.config || null;
    return mergeDeviceConfig(existing, {}, existing?.updated_at || 0, false);
  }

  async setDeviceConfig(deviceId, patch) {
    const existing = await this.getDeviceConfig(deviceId);
    const hasRow = existing.updated_at > 0 || existing.version > 1;
    const next = mergeDeviceConfig(hasRow ? existing : null, patch, Date.now(), true);
    await this.pool.query(
      `INSERT INTO epa_device_configs (device_id, config) VALUES ($1, $2::jsonb)
       ON CONFLICT (device_id) DO UPDATE SET config = EXCLUDED.config`,
      [deviceId, JSON.stringify(next)]
    );
    return next;
  }

  async enqueueDeviceAction(deviceId, action) {
    const now = Date.now();
    const id = `act_${crypto.randomBytes(6).toString('hex')}`;
    const expiresAt = now + ACTION_TTL_MS;
    await this.pool.query(
      'INSERT INTO epa_device_actions (id, device_id, action, created_at, expires_at) VALUES ($1,$2,$3,$4,$5)',
      [id, deviceId, action, now, expiresAt]
    );
    return { id, device_id: deviceId, action, created_at: now, expires_at: expiresAt };
  }

  async drainDeviceActions(deviceId) {
    const now = Date.now();
    const res = await this.pool.query(
      `DELETE FROM epa_device_actions
       WHERE device_id = $1 AND expires_at > $2
       RETURNING id, action, created_at`,
      [deviceId, now]
    );
    return res.rows
      .map((r) => ({ id: r.id, action: r.action, created_at: Number(r.created_at) }))
      .sort((a, b) => a.created_at - b.created_at);
  }

  async drainCancelActions(deviceId) {
    const now = Date.now();
    const res = await this.pool.query(
      `DELETE FROM epa_device_actions
       WHERE device_id = $1 AND expires_at > $2 AND action IN ('cancel_ussd','clear_queue')
       RETURNING id, action, created_at`,
      [deviceId, now]
    );
    return res.rows
      .map((r) => ({ id: r.id, action: r.action, created_at: Number(r.created_at) }))
      .sort((a, b) => a.created_at - b.created_at);
  }

  async getSecret(name) {
    const res = await this.pool.query('SELECT blob, updated_at FROM epa_secrets WHERE name = $1', [name]);
    const r = res.rows[0];
    return r ? { blob: r.blob, updated_at: Number(r.updated_at) } : null;
  }

  async putSecret(name, row) {
    await this.pool.query(
      `INSERT INTO epa_secrets (name, blob, updated_at) VALUES ($1, $2, $3)
       ON CONFLICT (name) DO UPDATE SET blob = EXCLUDED.blob, updated_at = EXCLUDED.updated_at`,
      [name, row.blob, Number(row.updated_at)]
    );
    return true;
  }

  async deleteSecret(name) {
    const res = await this.pool.query('DELETE FROM epa_secrets WHERE name = $1', [name]);
    return res.rowCount > 0;
  }

  async listMethods() {
    const res = await this.pool.query('SELECT * FROM epa_payment_methods ORDER BY identifier ASC');
    return res.rows.map((r) => formatMethodView({ ...r, updated_at: Number(r.updated_at) }));
  }

  async saveMethod(data) {
    const now = Date.now();
    const ident = String(data.identifier).toLowerCase();
    const allowedSenders = normalizeAllowedSenders(data.allowed_senders);
    const res = await this.pool.query(
      `INSERT INTO epa_payment_methods (identifier, name, allowed_senders, extractors, webhook_url, active, updated_at)
       VALUES ($1, $2, $3::jsonb, $4::jsonb, $5, $6, $7)
       ON CONFLICT (identifier) DO UPDATE SET
         name = EXCLUDED.name,
         allowed_senders = EXCLUDED.allowed_senders,
         extractors = EXCLUDED.extractors,
         webhook_url = EXCLUDED.webhook_url,
         active = EXCLUDED.active,
         updated_at = EXCLUDED.updated_at
       RETURNING *`,
      [
        ident,
        data.name,
        JSON.stringify(allowedSenders),
        JSON.stringify(data.extractors),
        data.webhook_url || '',
        data.active !== false,
        now,
      ]
    );
    const r = res.rows[0];
    return formatMethodView({ ...r, updated_at: Number(r.updated_at) });
  }

  async deleteMethod(identifier) {
    const res = await this.pool.query('DELETE FROM epa_payment_methods WHERE identifier = $1', [
      String(identifier).toLowerCase(),
    ]);
    return res.rowCount > 0;
  }

  async listScripts() {
    const res = await this.pool.query('SELECT * FROM epa_ussd_scripts ORDER BY updated_at DESC');
    return res.rows.map((r) => formatScriptView({ ...r, updated_at: Number(r.updated_at) }));
  }

  async getScript(id) {
    const res = await this.pool.query('SELECT * FROM epa_ussd_scripts WHERE id = $1', [id]);
    if (res.rowCount === 0) return null;
    const r = res.rows[0];
    return formatScriptView({ ...r, updated_at: Number(r.updated_at) });
  }

  async saveScript(data) {
    const now = Date.now();
    const existingId = String(data.id || data._id || '').trim();
    const existed = existingId ? Boolean(await this.getScript(existingId)) : false;
    const id = existingId || `scr_${crypto.randomBytes(6).toString('hex')}`;
    const res = await this.pool.query(
      `INSERT INTO epa_ussd_scripts (id, name, ussd_code, steps, success_pattern, updated_at)
       VALUES ($1, $2, $3, $4::jsonb, $5, $6)
       ON CONFLICT (id) DO UPDATE SET
         name = EXCLUDED.name,
         ussd_code = EXCLUDED.ussd_code,
         steps = EXCLUDED.steps,
         success_pattern = EXCLUDED.success_pattern,
         updated_at = EXCLUDED.updated_at
       RETURNING *`,
      [id, data.name, data.ussd_code, JSON.stringify(data.steps), data.success_pattern || '', now]
    );
    return { script: formatScriptView({ ...res.rows[0], updated_at: Number(res.rows[0].updated_at) }), created: !existed };
  }

  async deleteScript(id) {
    const res = await this.pool.query('DELETE FROM epa_ussd_scripts WHERE id = $1', [id]);
    return res.rowCount > 0;
  }

  async hasSmsDedupKey(key) {
    const res = await this.pool.query('SELECT 1 FROM epa_sms_logs WHERE dedup_key = $1 LIMIT 1', [key]);
    return res.rows.length > 0;
  }

  async saveSmsIfNew(entry) {
    const ts = normalizeTimestampMs(entry.timestamp);
    const dedupKey = sha256(`${entry.device_id}|${entry.sender}|${entry.body}|${ts}`);
    const id = `sms_${crypto.randomBytes(6).toString('hex')}`;
    const simSlot = sanitizeSimSlot(entry.sim_slot);
    const res = await this.pool.query(
      `INSERT INTO epa_sms_logs (id, dedup_key, device_id, sender, body, sim_slot, timestamp, is_payment, payment_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (dedup_key) DO NOTHING
       RETURNING id, device_id, sender, body, sim_slot, timestamp, is_payment, payment_id`,
      [id, dedupKey, entry.device_id, entry.sender, entry.body, simSlot, ts, Boolean(entry.is_payment), entry.payment_id || null]
    );
    if (res.rowCount === 0) return { inserted: false };
    const r = res.rows[0];
    return { inserted: true, sms: { ...r, timestamp: Number(r.timestamp) } };
  }

  _buildSmsWhere(opts) {
    const clauses = [];
    const params = [];
    if (opts.deviceId) {
      params.push(opts.deviceId);
      clauses.push(`device_id = $${params.length}`);
    }
    if (opts.sender) {
      params.push(opts.sender);
      clauses.push(`LOWER(sender) = LOWER($${params.length})`);
    }
    if (opts.isPayment !== null) {
      params.push(opts.isPayment);
      clauses.push(`is_payment = $${params.length}`);
    }
    if (opts.q) {
      params.push(`%${opts.q}%`);
      const idx = params.length;
      clauses.push(`(sender ILIKE $${idx} OR body ILIKE $${idx} OR device_id ILIKE $${idx})`);
    }
    return { where: clauses.length ? `WHERE ${clauses.join(' AND ')}` : '', params };
  }

  async listSms(limitOrOpts = 100) {
    const opts = normalizeSmsListOpts(limitOrOpts);
    const { where, params } = this._buildSmsWhere(opts);
    params.push(opts.limit, opts.offset);
    const res = await this.pool.query(
      `SELECT id, device_id, sender, body, sim_slot, timestamp, is_payment, payment_id
       FROM epa_sms_logs ${where}
       ORDER BY timestamp DESC
       LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );
    return res.rows.map((r) => ({ ...r, timestamp: Number(r.timestamp) }));
  }

  async countSms(limitOrOpts = {}) {
    const opts = normalizeSmsListOpts(limitOrOpts);
    const { where, params } = this._buildSmsWhere(opts);
    const res = await this.pool.query(`SELECT COUNT(*)::int AS cnt FROM epa_sms_logs ${where}`, params);
    return Number(res.rows[0]?.cnt || 0);
  }

  async deleteSms(id) {
    const clean = String(id || '').trim();
    if (!clean) return false;
    const res = await this.pool.query(`DELETE FROM epa_sms_logs WHERE id = $1`, [clean]);
    return res.rowCount > 0;
  }

  async savePaymentIfNew(payment) {
    const ts = normalizeTimestampMs(payment.timestamp);
    const initialStatus = payment.status === 'RECORDED' ? 'RECORDED' : 'UNUSED';
    const res = await this.pool.query(
      `INSERT INTO epa_payments (
        internal_id, dedup_key, trx_id, amount, amount_minor, sender, category,
        method, status, raw_log, device_id, sim_slot, sms_sender, timestamp,
        claimed_at, claimed_reference, note, fee, balance
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,NULL,NULL,NULL,$15,$16)
      ON CONFLICT (dedup_key) DO NOTHING
      RETURNING *`,
      [
        payment.internal_id,
        payment.dedup_key,
        payment.trx_id || null,
        payment.amount,
        payment.amount_minor,
        payment.sender || 'UNKNOWN',
        payment.category || 'UNKNOWN',
        payment.method,
        initialStatus,
        payment.raw_log || '',
        payment.device_id || '',
        sanitizeSimSlot(payment.sim_slot),
        payment.sms_sender || null,
        ts,
        payment.fee || null,
        payment.balance || null,
      ]
    );
    if (res.rowCount === 0) return null;
    const row = res.rows[0];
    return formatPaymentView({ ...row, amount_minor: Number(row.amount_minor), timestamp: Number(row.timestamp) });
  }

  async getPaymentById(id) {
    const res = await this.pool.query('SELECT * FROM epa_payments WHERE internal_id = $1', [String(id || '').trim()]);
    if (res.rowCount === 0) return null;
    const r = res.rows[0];
    return formatPaymentView({
      ...r,
      amount_minor: Number(r.amount_minor),
      timestamp: Number(r.timestamp),
      claimed_at: r.claimed_at ? Number(r.claimed_at) : null,
    });
  }

  async recordPaymentWebhook(internalId, { delivered, status, error }) {
    await this.pool.query(
      `UPDATE epa_payments
       SET webhook_status = $1, webhook_http_status = $2, webhook_error = $3
       WHERE internal_id = $4`,
      [delivered ? 'delivered' : 'failed', typeof status === 'number' ? status : null, error || null, internalId]
    );
  }

  async updatePaymentStatus(id, { status, note = null }) {
    const targetStatus = String(status || '').trim().toUpperCase();
    if (!ALLOWED_MANUAL_PAYMENT_STATUSES.has(targetStatus)) {
      return { ok: false, status: 400, error: 'INVALID_STATUS' };
    }
    const cleanNote = note !== null && note !== undefined ? String(note).trim().slice(0, 200) || null : undefined;
    const now = Date.now();
    let res;
    if (targetStatus === 'CLAIMED') {
      res = await this.pool.query(
        `UPDATE epa_payments
         SET status = 'CLAIMED', claimed_at = COALESCE(claimed_at, $1), note = COALESCE($2, note)
         WHERE internal_id = $3 RETURNING *`,
        [now, cleanNote ?? null, String(id || '').trim()]
      );
    } else if (targetStatus === 'UNUSED') {
      res = await this.pool.query(
        `UPDATE epa_payments
         SET status = 'UNUSED', claimed_at = NULL, claimed_reference = NULL, note = COALESCE($1, note)
         WHERE internal_id = $2 RETURNING *`,
        [cleanNote ?? null, String(id || '').trim()]
      );
    } else {
      res = await this.pool.query(
        `UPDATE epa_payments
         SET status = $1, note = COALESCE($2, note)
         WHERE internal_id = $3 RETURNING *`,
        [targetStatus, cleanNote ?? null, String(id || '').trim()]
      );
    }
    if (res.rowCount === 0) return { ok: false, status: 404, error: 'NOT_FOUND' };
    const r = res.rows[0];
    return {
      ok: true,
      payment: formatPaymentView({
        ...r,
        amount_minor: Number(r.amount_minor),
        timestamp: Number(r.timestamp),
        claimed_at: r.claimed_at ? Number(r.claimed_at) : null,
      }),
    };
  }

  async listPayments({ status = '', method = '', q = '', limit = 200, offset = 0 } = {}) {
    const now = Date.now();
    const cutoff = now - PAYMENT_WINDOW_MS;
    const filter = String(status || '').trim().toUpperCase();
    const methodFilter = String(method || '').trim().toLowerCase();
    const search = String(q || '').trim().toLowerCase();
    const params = [];
    const conds = [];

    if (filter && filter !== 'ALL') {
      if (filter === 'UNUSED') {
        params.push(cutoff);
        conds.push(`status = 'UNUSED' AND timestamp >= $${params.length}`);
      } else if (filter === 'EXPIRED') {
        params.push(cutoff);
        conds.push(`(status = 'EXPIRED' OR (status = 'UNUSED' AND timestamp < $${params.length}))`);
      } else if (filter === 'CLAIMED') {
        conds.push(`status IN ('CLAIMED', 'SUCCESS')`);
      } else {
        params.push(filter);
        conds.push(`status = $${params.length}`);
      }
    }
    if (methodFilter) {
      params.push(methodFilter);
      conds.push(`LOWER(method) = $${params.length}`);
    }
    if (search) {
      const escaped = search.replace(/[\\%_]/g, '\\$&');
      params.push(`%${escaped}%`);
      const p = `$${params.length}`;
      conds.push(
        `(LOWER(COALESCE(trx_id,'')) LIKE ${p} ESCAPE '\\' OR LOWER(sender) LIKE ${p} ESCAPE '\\' OR LOWER(method) LIKE ${p} ESCAPE '\\' OR amount LIKE ${p} ESCAPE '\\' OR LOWER(COALESCE(claimed_reference,'')) LIKE ${p} ESCAPE '\\')`
      );
    }

    const where = conds.length > 0 ? `WHERE ${conds.join(' AND ')}` : '';
    params.push(limit, offset);
    const res = await this.pool.query(
      `SELECT * FROM epa_payments ${where} ORDER BY timestamp DESC LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );
    return res.rows.map((r) =>
      formatPaymentView(
        {
          ...r,
          amount_minor: Number(r.amount_minor),
          timestamp: Number(r.timestamp),
          claimed_at: r.claimed_at ? Number(r.claimed_at) : null,
        },
        now
      )
    );
  }

  async verifyAndClaimPayment({
    trxId = '',
    senderSuffix = '',
    method = '',
    orderId = '',
    exactAmount = false,
    requiredMinor,
  }) {
    const now = Date.now();
    const cutoff = now - PAYMENT_WINDOW_MS;
    const cleanTrx = trxId ? trxId.trim().toUpperCase() : '';
    const cleanSuffix = senderSuffix ? senderSuffix.trim().toLowerCase() : '';
    const cleanMethod = method ? method.trim().toLowerCase() : '';
    const cleanOrderId = orderId ? orderId.trim().slice(0, 128) : '';

    if (cleanTrx) {
      const pArr = [cleanTrx];
      const cArr = ['UPPER(trx_id) = $1'];
      if (cleanMethod) {
        pArr.push(cleanMethod);
        cArr.push(`LOWER(method) = $${pArr.length}`);
      }
      const byTrxRes = await this.pool.query(
        `SELECT * FROM epa_payments WHERE ${cArr.join(' AND ')} LIMIT 5`,
        pArr
      );
      if (byTrxRes.rowCount > 0) {
        const rows = cleanSuffix
          ? byTrxRes.rows.filter((r) => String(r.sender || '').toLowerCase().endsWith(cleanSuffix))
          : byTrxRes.rows;
        if (rows.length === 0) {
          return { ok: false, status: 404, error: 'REJECT_NOT_FOUND', message: 'No matching payment found for TrxID and sender suffix.' };
        }
        if (cleanOrderId) {
          const sameOrder = rows.find(
            (r) =>
              ['CLAIMED', 'SUCCESS'].includes(String(r.status).toUpperCase()) &&
              r.claimed_reference === cleanOrderId
          );
          if (sameOrder) {
            const actual = Number(sameOrder.amount_minor) || parseAmountToMinor(sameOrder.amount) || 0;
            return {
              ok: true,
              replayed: true,
              overpaidMinor: Math.max(0, actual - requiredMinor),
              payment: formatPaymentView(
                {
                  ...sameOrder,
                  amount_minor: actual,
                  timestamp: Number(sameOrder.timestamp),
                  claimed_at: sameOrder.claimed_at ? Number(sameOrder.claimed_at) : null,
                },
                now
              ),
            };
          }
        }
        if (rows.every((r) => String(r.category).toUpperCase() === 'DEBIT' || String(r.status).toUpperCase() === 'RECORDED')) {
          return {
            ok: false,
            status: 400,
            error: 'REJECT_DEBIT',
            message: 'Transaction is an outgoing transfer (DEBIT), not an incoming deposit.',
          };
        }
        const unusedFresh = rows.filter(
          (r) =>
            String(r.status).toUpperCase() === 'UNUSED' &&
            String(r.category).toUpperCase() !== 'DEBIT' &&
            Number(r.timestamp) >= cutoff
        );
        if (unusedFresh.length === 0) {
          if (rows.some((r) => ['CLAIMED', 'SUCCESS'].includes(String(r.status).toUpperCase()))) {
            return { ok: false, status: 409, error: 'REJECT_ALREADY_CLAIMED', message: 'This payment was already claimed.' };
          }
          if (rows.some((r) => ['VOID', 'REFUNDED'].includes(String(r.status).toUpperCase()))) {
            return { ok: false, status: 409, error: 'REJECT_VOIDED', message: 'This payment was voided or refunded.' };
          }
          return { ok: false, status: 410, error: 'REJECT_EXPIRED', message: 'This payment is older than the 48-hour claim window.' };
        }
      }
    }

    const params = [cutoff];
    const conds = ["status = 'UNUSED'", "UPPER(category) <> 'DEBIT'", 'timestamp >= $1'];
    if (cleanMethod) {
      params.push(cleanMethod);
      conds.push(`LOWER(method) = $${params.length}`);
    }
    if (cleanTrx) {
      params.push(cleanTrx);
      conds.push(`UPPER(trx_id) = $${params.length}`);
    }
    if (cleanSuffix) {
      const escaped = cleanSuffix.replace(/[\\%_]/g, '\\$&');
      params.push(`%${escaped}`);
      conds.push(`LOWER(sender) LIKE $${params.length} ESCAPE '\\'`);
    }

    const found = await this.pool.query(
      `SELECT * FROM epa_payments WHERE ${conds.join(' AND ')} LIMIT 5`,
      params
    );
    if (found.rowCount === 0) {
      return { ok: false, status: 404, error: 'REJECT_NOT_FOUND', message: 'No unused matching payment found within the last 48 hours.' };
    }
    if (found.rowCount > 1) {
      return { ok: false, status: 409, error: 'REJECT_AMBIGUOUS', message: 'Multiple unused payments match. Provide trx_id or method to uniquely verify.' };
    }

    const target = found.rows[0];
    const actualMinor = Number(target.amount_minor) || parseAmountToMinor(target.amount) || 0;
    if (actualMinor < requiredMinor) {
      return {
        ok: false,
        status: 400,
        error: 'REJECT_UNDERPAID',
        message: `Received ${formatMinorAmount(actualMinor)} but required ${formatMinorAmount(requiredMinor)}.`,
      };
    }
    if (exactAmount && actualMinor > requiredMinor) {
      return {
        ok: false,
        status: 400,
        error: 'REJECT_OVERPAID',
        message: `Received ${formatMinorAmount(actualMinor)} which differs from exact required ${formatMinorAmount(requiredMinor)}.`,
      };
    }

    const claimed = await this.pool.query(
      `UPDATE epa_payments
       SET status = 'CLAIMED', claimed_at = $1, claimed_reference = COALESCE($2, claimed_reference)
       WHERE internal_id = $3 AND status = 'UNUSED' AND UPPER(category) <> 'DEBIT'
       RETURNING *`,
      [now, cleanOrderId || null, target.internal_id]
    );
    if (claimed.rowCount === 0) {
      return { ok: false, status: 409, error: 'REJECT_ALREADY_CLAIMED', message: 'Payment was already claimed by another request.' };
    }
    const r = claimed.rows[0];
    return {
      ok: true,
      replayed: false,
      overpaidMinor: Math.max(0, actualMinor - requiredMinor),
      payment: formatPaymentView(
        { ...r, amount_minor: Number(r.amount_minor), timestamp: Number(r.timestamp), claimed_at: now },
        now
      ),
    };
  }

  async logUssdResponse(entry) {
    const id = `ul_${crypto.randomBytes(6).toString('hex')}`;
    const ts = normalizeTimestampMs(entry.timestamp);
    const status = String(entry.status || '').toLowerCase();
    const response = String(entry.response || '');
    await this.pool.query(
      `INSERT INTO epa_ussd_logs (id, execution_id, device_id, status, response, timestamp)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [id, entry.execution_id, entry.device_id, status, response, ts]
    );
    return { id, execution_id: entry.execution_id, device_id: entry.device_id, status, response, timestamp: ts };
  }

  async listUssdHistory(limit = 200) {
    const res = await this.pool.query('SELECT * FROM epa_ussd_logs ORDER BY timestamp DESC LIMIT $1', [limit]);
    return res.rows.map((r) => ({ ...r, timestamp: Number(r.timestamp) }));
  }

  async addDeviceLogs(deviceId, lines) {
    const ids = [];
    const msgs = [];
    const tss = [];
    for (const item of lines) {
      const msg = String(item.message || '').slice(0, 2000);
      if (!msg) continue;
      ids.push(`dl_${crypto.randomBytes(6).toString('hex')}`);
      msgs.push(msg);
      tss.push(normalizeTimestampMs(item.timestamp));
    }
    if (ids.length === 0) return 0;
    // Single batched UNNEST insert (avoids N+1 round-trips on Neon Postgres)
    await this.pool.query(
      `INSERT INTO epa_device_logs (id, device_id, message, timestamp)
       SELECT u.id, $1, u.msg, u.ts
       FROM UNNEST($2::text[], $3::text[], $4::bigint[]) AS u(id, msg, ts)`,
      [deviceId, ids, msgs, tss]
    );
    return ids.length;
  }

  async listDeviceLogs(limit = 200) {
    const res = await this.pool.query('SELECT * FROM epa_device_logs ORDER BY timestamp DESC LIMIT $1', [limit]);
    return res.rows.map((r) => ({ ...r, timestamp: Number(r.timestamp) }));
  }

  async addAuditLog({ actor = 'system', role = 'system', action, target = '', detail = '', ip = '' }) {
    const id = `aud_${crypto.randomBytes(6).toString('hex')}`;
    const ts = Date.now();
    await this.pool.query(
      `INSERT INTO epa_audit_logs (id, actor, role, action, target, detail, ip, timestamp)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [
        id,
        String(actor).slice(0, 64),
        String(role).slice(0, 24),
        String(action).slice(0, 64),
        String(target).slice(0, 96),
        String(detail).slice(0, 256),
        String(ip).slice(0, 64),
        ts,
      ]
    );
    return { id, actor, role, action, target, detail, ip, timestamp: ts };
  }

  async listAuditLogs(limit = 100) {
    const res = await this.pool.query('SELECT * FROM epa_audit_logs ORDER BY timestamp DESC LIMIT $1', [limit]);
    return res.rows.map((r) => ({ ...r, timestamp: Number(r.timestamp) }));
  }

  async expireStaleCommands(deviceId = null) {
    const now = Date.now();
    const queueMsg = 'Command expired in queue before device claimed it.';
    const dispMsg = 'No response from phone after dispatch — check carrier SMS/balance before retrying.';
    const dispCutoff = now - DISPATCHED_TIMEOUT_MS;

    const qRes = deviceId
      ? await this.pool.query(
          `UPDATE epa_ussd_commands SET status = 'timeout', updated_at = $1, final_response = $2
           WHERE device_id = $3 AND status = 'queued' AND expires_at <= $1
           RETURNING execution_id, device_id`,
          [now, queueMsg, deviceId]
        )
      : await this.pool.query(
          `UPDATE epa_ussd_commands SET status = 'timeout', updated_at = $1, final_response = $2
           WHERE status = 'queued' AND expires_at <= $1
           RETURNING execution_id, device_id`,
          [now, queueMsg]
        );
    for (const row of qRes.rows) {
      await this.logUssdResponse({ execution_id: row.execution_id, device_id: row.device_id, status: 'timeout', response: queueMsg, timestamp: now });
    }

    const dRes = deviceId
      ? await this.pool.query(
          `UPDATE epa_ussd_commands SET status = 'timeout', updated_at = $1, final_response = $2
           WHERE device_id = $3 AND status IN ('dispatched','running') AND updated_at <= $4
           RETURNING execution_id, device_id`,
          [now, dispMsg, deviceId, dispCutoff]
        )
      : await this.pool.query(
          `UPDATE epa_ussd_commands SET status = 'timeout', updated_at = $1, final_response = $2
           WHERE status IN ('dispatched','running') AND updated_at <= $3
           RETURNING execution_id, device_id`,
          [now, dispMsg, dispCutoff]
        );
    for (const row of dRes.rows) {
      await this.logUssdResponse({ execution_id: row.execution_id, device_id: row.device_id, status: 'timeout', response: dispMsg, timestamp: now });
    }

    await this._maybePruneRetention(now);
  }

  async countQueuedCommands(deviceId) {
    await this.expireStaleCommands(deviceId);
    const res = await this.pool.query(
      "SELECT COUNT(*)::int AS c FROM epa_ussd_commands WHERE device_id = $1 AND status = 'queued'",
      [deviceId]
    );
    return Number(res.rows[0]?.c || 0);
  }

  async reserveIdempotencyKey(key, requestHash, ttlMs = IDEMPOTENCY_TTL_MS) {
    if (!key) return { state: 'acquired' };
    const now = Date.now();
    // Purge expired row for this specific key before attempting atomic insert
    await this.pool.query('DELETE FROM epa_idempotency WHERE key = $1 AND expires_at <= $2', [key, now]);
    const ins = await this.pool.query(
      `INSERT INTO epa_idempotency (key, request_hash, in_progress, response, expires_at)
       VALUES ($1, $2, TRUE, NULL, $3)
       ON CONFLICT (key) DO NOTHING
       RETURNING key`,
      [key, requestHash || '', now + ttlMs]
    );
    if (ins.rowCount > 0) return { state: 'acquired' };

    const existing = await this.pool.query(
      'SELECT request_hash, in_progress, response FROM epa_idempotency WHERE key = $1',
      [key]
    );
    const row = existing.rows[0];
    if (!row) return { state: 'in_progress' };
    if (row.request_hash && requestHash && row.request_hash !== requestHash) {
      return { state: 'mismatch' };
    }
    if (row.in_progress || !row.response) return { state: 'in_progress' };
    return { state: 'replay', response: row.response };
  }

  async completeIdempotencyKey(key, requestHash, response, ttlMs = IDEMPOTENCY_TTL_MS) {
    if (!key) return;
    const now = Date.now();
    await this.pool.query(
      `INSERT INTO epa_idempotency (key, request_hash, in_progress, response, expires_at)
       VALUES ($1, $2, FALSE, $3::jsonb, $4)
       ON CONFLICT (key) DO UPDATE SET
         request_hash = EXCLUDED.request_hash,
         in_progress = FALSE,
         response = EXCLUDED.response,
         expires_at = EXCLUDED.expires_at`,
      [key, requestHash || '', JSON.stringify(response), now + ttlMs]
    );
  }

  async releaseIdempotencyKey(key) {
    if (!key) return;
    await this.pool.query('DELETE FROM epa_idempotency WHERE key = $1 AND in_progress = TRUE', [key]);
  }

  async enqueueCommand({
    executionId,
    deviceId,
    payload,
    delivery,
    status,
    successPattern = '',
    scrubImmediately = false,
  }) {
    const now = Date.now();
    const expiresAt = payload.expires_at || now + COMMAND_TTL_MS;
    const storedPayload = scrubImmediately
      ? scrubPayloadSecrets({ ...payload, expires_at: expiresAt })
      : { ...payload, expires_at: expiresAt };
    await this.pool.query(
      `INSERT INTO epa_ussd_commands (execution_id, device_id, payload, success_pattern, delivery, status, created_at, updated_at, expires_at)
       VALUES ($1, $2, $3::jsonb, $4, $5, $6, $7, $7, $8)`,
      [
        executionId,
        deviceId,
        JSON.stringify(storedPayload),
        String(successPattern || '').slice(0, 128),
        delivery,
        status,
        now,
        expiresAt,
      ]
    );
    return { execution_id: executionId, expires_at: expiresAt, payload: storedPayload };
  }

  async claimPendingCommands(deviceId, limit = 5) {
    await this.expireStaleCommands(deviceId);
    const now = Date.now();
    const res = await this.pool.query(
      `WITH picked AS (
         SELECT execution_id FROM epa_ussd_commands
         WHERE device_id = $1 AND status = 'queued' AND expires_at > $2
         ORDER BY created_at ASC
         LIMIT $3
         FOR UPDATE SKIP LOCKED
       )
       UPDATE epa_ussd_commands c
       SET status = 'dispatched', updated_at = $2
       FROM picked
       WHERE c.execution_id = picked.execution_id
       RETURNING c.execution_id, c.payload`,
      [deviceId, now, limit]
    );
    const out = [];
    for (const r of res.rows) {
      out.push(stripInternalPayloadFields(r.payload));
      if (Array.isArray(r.payload?.sensitive_indices) && r.payload.sensitive_indices.length > 0) {
        await this.pool.query(
          'UPDATE epa_ussd_commands SET payload = $1::jsonb WHERE execution_id = $2',
          [JSON.stringify(scrubPayloadSecrets(r.payload)), r.execution_id]
        );
      }
    }
    return out;
  }

  async requeueCommand(executionId, originalPayload = null) {
    const now = Date.now();
    const res = originalPayload
      ? await this.pool.query(
          `UPDATE epa_ussd_commands SET status = 'queued', delivery = 'http_poll', updated_at = $1, payload = $2::jsonb
           WHERE execution_id = $3 AND status = 'dispatched'`,
          [now, JSON.stringify(originalPayload), executionId]
        )
      : await this.pool.query(
          `UPDATE epa_ussd_commands SET status = 'queued', delivery = 'http_poll', updated_at = $1
           WHERE execution_id = $2 AND status = 'dispatched'`,
          [now, executionId]
        );
    return res.rowCount > 0;
  }

  async updateCommandStatus(executionId, deviceId, status, response) {
    const existing = await this.pool.query(
      'SELECT device_id, status, success_pattern, payload FROM epa_ussd_commands WHERE execution_id = $1',
      [executionId]
    );
    if (existing.rowCount === 0) return { ok: false, reason: 'NOT_FOUND' };
    const row = existing.rows[0];
    if (deviceId && row.device_id !== deviceId) return { ok: false, reason: 'DEVICE_MISMATCH' };
    if (TERMINAL_CMD_STATUSES.has(row.status)) {
      return { ok: false, reason: 'ALREADY_TERMINAL', currentStatus: row.status };
    }
    const now = Date.now();
    const isTerminal = TERMINAL_CMD_STATUSES.has(status);
    if (isTerminal) {
      const scrubbed = scrubPayloadSecrets(row.payload);
      await this.pool.query(
        'UPDATE epa_ussd_commands SET status = $1, updated_at = $2, final_response = $3, payload = $4::jsonb WHERE execution_id = $5',
        [status, now, response, JSON.stringify(scrubbed), executionId]
      );
    } else {
      await this.pool.query(
        'UPDATE epa_ussd_commands SET status = $1, updated_at = $2 WHERE execution_id = $3',
        [status, now, executionId]
      );
    }
    return { ok: true, successPattern: row.success_pattern || '', payload: row.payload || null };
  }

  async listActiveCommands(deviceId = null, limit = 50) {
    await this.expireStaleCommands(deviceId);
    const res = deviceId
      ? await this.pool.query(
          `SELECT c.*,
             (SELECT l.response FROM epa_ussd_logs l
              WHERE l.execution_id = c.execution_id
              ORDER BY l.timestamp DESC LIMIT 1) AS latest_log_response
           FROM epa_ussd_commands c
           WHERE c.device_id = $1 AND c.status IN ('queued','dispatched','running')
           ORDER BY c.created_at DESC LIMIT $2`,
          [deviceId, limit]
        )
      : await this.pool.query(
          `SELECT c.*,
             (SELECT l.response FROM epa_ussd_logs l
              WHERE l.execution_id = c.execution_id
              ORDER BY l.timestamp DESC LIMIT 1) AS latest_log_response
           FROM epa_ussd_commands c
           WHERE c.status IN ('queued','dispatched','running')
           ORDER BY c.created_at DESC LIMIT $1`,
          [limit]
        );
    return res.rows.map((r) =>
      formatCommandSummary(r, r.latest_log_response ? { response: r.latest_log_response } : null)
    );
  }

  async cancelExecution(executionId, { force = false, reason = null } = {}) {
    await this.expireStaleCommands();
    const existing = await this.pool.query(
      'SELECT execution_id, device_id, status, payload FROM epa_ussd_commands WHERE execution_id = $1',
      [executionId]
    );
    if (existing.rowCount === 0) return { ok: false, status: 404, error: 'NOT_FOUND' };
    const prev = existing.rows[0];
    if (force) {
      if (!ACTIVE_CMD_STATUSES.has(prev.status)) {
        return { ok: false, status: 409, error: 'NOT_CANCELLABLE', currentStatus: prev.status };
      }
    } else if (prev.status !== 'queued') {
      return { ok: false, status: 409, error: 'NOT_CANCELLABLE', currentStatus: prev.status };
    }
    const now = Date.now();
    const msg =
      reason ||
      (prev.status === 'queued'
        ? 'Cancelled by operator before device claimed command.'
        : 'Force-closed by operator while running.');
    const allowedStatuses = force ? ['queued', 'dispatched', 'running'] : ['queued'];
    const res = await this.pool.query(
      `UPDATE epa_ussd_commands SET status = 'cancelled', updated_at = $1, final_response = $2, payload = $3::jsonb
       WHERE execution_id = $4 AND status = ANY($5::text[])
       RETURNING execution_id, device_id`,
      [now, msg, JSON.stringify(scrubPayloadSecrets(prev.payload)), executionId, allowedStatuses]
    );
    if (res.rowCount > 0) {
      await this.logUssdResponse({
        execution_id: executionId,
        device_id: prev.device_id,
        status: 'cancelled',
        response: msg,
        timestamp: now,
      });
      return {
        ok: true,
        execution_id: executionId,
        device_id: prev.device_id,
        previous_status: prev.status,
        status: 'cancelled',
        message: msg,
      };
    }
    const latest = await this.pool.query('SELECT status FROM epa_ussd_commands WHERE execution_id = $1', [executionId]);
    if (latest.rowCount === 0) return { ok: false, status: 404, error: 'NOT_FOUND' };
    return { ok: false, status: 409, error: 'NOT_CANCELLABLE', currentStatus: latest.rows[0].status };
  }

  async deleteExecution(executionId) {
    const cmdRes = await this.pool.query(
      'DELETE FROM epa_ussd_commands WHERE execution_id = $1 RETURNING device_id, status',
      [executionId]
    );
    const logRes = await this.pool.query(
      'DELETE FROM epa_ussd_logs WHERE execution_id = $1 RETURNING device_id',
      [executionId]
    );
    if (cmdRes.rowCount === 0 && logRes.rowCount === 0) {
      return { ok: false, status: 404, error: 'NOT_FOUND' };
    }
    const cmd = cmdRes.rows[0] || null;
    return {
      ok: true,
      execution_id: executionId,
      device_id: cmd?.device_id || logRes.rows[0]?.device_id || null,
      was_active: Boolean(cmd && ACTIVE_CMD_STATUSES.has(cmd.status)),
      removed_logs: logRes.rowCount || 0,
    };
  }

  async clearActiveCommands(deviceId = null, { purge = false } = {}) {
    await this.expireStaleCommands(deviceId);
    const now = Date.now();
    if (purge) {
      const delRes = deviceId
        ? await this.pool.query(
            `DELETE FROM epa_ussd_commands
             WHERE device_id = $1 AND status IN ('queued','dispatched','running')
             RETURNING execution_id, device_id`,
            [deviceId]
          )
        : await this.pool.query(
            `DELETE FROM epa_ussd_commands
             WHERE status IN ('queued','dispatched','running')
             RETURNING execution_id, device_id`
          );
      const execIds = delRes.rows.map((r) => r.execution_id);
      if (execIds.length > 0) {
        await this.pool.query('DELETE FROM epa_ussd_logs WHERE execution_id = ANY($1::text[])', [execIds]);
      }
      return {
        cleared: execIds.length,
        execution_ids: execIds,
        device_ids: Array.from(new Set(delRes.rows.map((r) => r.device_id).filter(Boolean))),
      };
    }
    const msg = 'Force-closed by operator (queue cleared).';
    const updRes = deviceId
      ? await this.pool.query(
          `UPDATE epa_ussd_commands SET status = 'cancelled', updated_at = $1, final_response = $2
           WHERE device_id = $3 AND status IN ('queued','dispatched','running')
           RETURNING execution_id, device_id, payload`,
          [now, msg, deviceId]
        )
      : await this.pool.query(
          `UPDATE epa_ussd_commands SET status = 'cancelled', updated_at = $1, final_response = $2
           WHERE status IN ('queued','dispatched','running')
           RETURNING execution_id, device_id, payload`,
          [now, msg]
        );
    for (const row of updRes.rows) {
      if (Array.isArray(row.payload?.sensitive_indices) && row.payload.sensitive_indices.length > 0) {
        await this.pool.query(
          'UPDATE epa_ussd_commands SET payload = $1::jsonb WHERE execution_id = $2',
          [JSON.stringify(scrubPayloadSecrets(row.payload)), row.execution_id]
        );
      }
      await this.logUssdResponse({
        execution_id: row.execution_id,
        device_id: row.device_id,
        status: 'cancelled',
        response: msg,
        timestamp: now,
      });
    }
    return {
      cleared: updRes.rowCount || 0,
      execution_ids: updRes.rows.map((r) => r.execution_id),
      device_ids: Array.from(new Set(updRes.rows.map((r) => r.device_id).filter(Boolean))),
    };
  }

  async getExecution(executionId) {
    await this.expireStaleCommands();
    const [cmdRes, logsRes] = await Promise.all([
      this.pool.query('SELECT * FROM epa_ussd_commands WHERE execution_id = $1', [executionId]),
      this.pool.query('SELECT * FROM epa_ussd_logs WHERE execution_id = $1 ORDER BY timestamp ASC', [executionId]),
    ]);
    const cmd = cmdRes.rows[0] || null;
    const logs = logsRes.rows.map((r) => ({ ...r, timestamp: Number(r.timestamp) }));
    if (!cmd && logs.length === 0) return null;
    const latest = logs[logs.length - 1] || null;
    const safePayload = cmd ? scrubPayloadSecrets(cmd.payload) : null;
    return {
      execution_id: executionId,
      device_id: cmd?.device_id || latest?.device_id || null,
      status: cmd?.status || latest?.status || 'unknown',
      delivery: cmd?.delivery || null,
      ussd_code: safePayload?.ussd_code || null,
      steps: safePayload?.steps || [],
      created_at: cmd ? Number(cmd.created_at) : logs[0]?.timestamp || null,
      updated_at: cmd ? Number(cmd.updated_at) : latest?.timestamp || null,
      expires_at: cmd ? Number(cmd.expires_at) : null,
      final_response: cmd?.final_response ?? latest?.response ?? null,
      logs,
    };
  }
}

// ============================================================================
// 3. MongoDB Atlas / Self-hosted Store (`mongodb`)
// ============================================================================
class MongoStore {
  constructor(uri) {
    this.kind = 'mongodb';
    this.uri = uri;
    this.client = null;
    this.db = null;
  }

  async init() {
    const { MongoClient } = require('mongodb');
    this.client = new MongoClient(this.uri, {
      maxPoolSize: 5,
      serverSelectionTimeoutMS: 8000,
    });
    await this.client.connect();
    const dbName = (process.env.MONGODB_DB || 'epa').trim() || 'epa';
    this.db = this.client.db(dbName);

    await Promise.allSettled([
      this.db.collection('devices').createIndex({ device_id: 1 }, { unique: true }),
      this.db.collection('device_configs').createIndex({ device_id: 1 }, { unique: true }),
      this.db.collection('payment_methods').createIndex({ identifier: 1 }, { unique: true }),
      this.db.collection('secrets').createIndex({ name: 1 }, { unique: true }),
      this.db.collection('payments').createIndex({ dedup_key: 1 }, { unique: true, sparse: true }),
      this.db.collection('payments').createIndex({ trx_id: 1 }),
      this.db.collection('payments').createIndex({ status: 1, timestamp: -1 }),
      this.db.collection('sms_logs').createIndex({ dedup_key: 1 }, { unique: true, sparse: true }),
      this.db.collection('ussd_commands').createIndex({ execution_id: 1 }, { unique: true }),
      this.db.collection('idempotency').createIndex({ key: 1 }, { unique: true }),
      // Automatic TTL retention indexes (prevents M0 free-tier 512MB quota exhaustion)
      this.db.collection('idempotency').createIndex({ expire_at_date: 1 }, { expireAfterSeconds: 0 }),
      this.db.collection('device_actions').createIndex({ expire_at_date: 1 }, { expireAfterSeconds: 0 }),
      this.db.collection('device_logs').createIndex({ created_at_date: 1 }, { expireAfterSeconds: 14 * 86400 }),
      this.db.collection('ussd_logs').createIndex({ created_at_date: 1 }, { expireAfterSeconds: 30 * 86400 }),
    ]);

    try {
      await this.db.collection('_meta').insertOne({ _id: 'seed_v2', at: Date.now() });
      const now = Date.now();
      for (const s of DEFAULT_SCRIPTS) {
        await this.db.collection('ussd_scripts').updateOne(
          { id: s.id },
          { $setOnInsert: { ...s, updated_at: now } },
          { upsert: true }
        );
      }
      for (const m of DEFAULT_METHODS) {
        await this.db.collection('payment_methods').updateOne(
          { identifier: m.identifier },
          { $setOnInsert: { ...m, updated_at: now } },
          { upsert: true }
        );
      }
    } catch (err) {
      if (err?.code !== 11000) throw err;
    }
  }

  async flush() {}

  async upsertDevice(deviceId, patch = {}) {
    const now = Date.now();
    const clean = sanitizeDevicePatch(patch);
    const setFields = {
      ...clean,
      device_id: deviceId,
      last_seen: patch.last_seen ? normalizeTimestampMs(patch.last_seen) : now,
    };
    const setOnInsert = {};
    if (!clean.transport) setOnInsert.transport = 'http';
    if (!clean.sims) setOnInsert.sims = [];
    const update = { $set: setFields };
    if (Object.keys(setOnInsert).length > 0) update.$setOnInsert = setOnInsert;
    await this.db.collection('devices').updateOne({ device_id: deviceId }, update, { upsert: true });
    return this.db.collection('devices').findOne({ device_id: deviceId });
  }

  async getDevice(deviceId, isWsConnected) {
    const [doc, cfg] = await Promise.all([
      this.db.collection('devices').findOne({ device_id: deviceId }),
      this.getDeviceConfig(deviceId),
    ]);
    if (!doc) return null;
    return formatDeviceView(doc, isWsConnected, Date.now(), cfg);
  }

  async listDevices(isWsConnected) {
    const [docs, cfgs] = await Promise.all([
      this.db.collection('devices').find({}).toArray(),
      this.db.collection('device_configs').find({}).toArray(),
    ]);
    const cfgMap = new Map(cfgs.map((c) => [c.device_id, c.config]));
    const now = Date.now();
    return docs
      .map((d) =>
        formatDeviceView(
          d,
          isWsConnected,
          now,
          mergeDeviceConfig(cfgMap.get(d.device_id), {}, cfgMap.get(d.device_id)?.updated_at || 0, false)
        )
      )
      .sort((a, b) => {
        if ((b.status === 'online') !== (a.status === 'online')) {
          return b.status === 'online' ? 1 : -1;
        }
        return b.last_seen - a.last_seen;
      });
  }

  async deleteDevice(deviceId) {
    const [d, c] = await Promise.all([
      this.db.collection('devices').deleteOne({ device_id: deviceId }),
      this.db.collection('device_configs').deleteOne({ device_id: deviceId }),
      this.db.collection('device_actions').deleteMany({ device_id: deviceId }),
    ]);
    return d.deletedCount > 0 || c.deletedCount > 0;
  }

  async getDeviceConfig(deviceId) {
    const doc = await this.db.collection('device_configs').findOne({ device_id: deviceId });
    return mergeDeviceConfig(doc?.config, {}, doc?.config?.updated_at || 0, false);
  }

  async setDeviceConfig(deviceId, patch) {
    const existing = await this.db.collection('device_configs').findOne({ device_id: deviceId });
    const next = mergeDeviceConfig(existing?.config, patch, Date.now(), true);
    await this.db
      .collection('device_configs')
      .updateOne({ device_id: deviceId }, { $set: { device_id: deviceId, config: next } }, { upsert: true });
    return next;
  }

  async enqueueDeviceAction(deviceId, action) {
    const now = Date.now();
    const expiresAt = now + ACTION_TTL_MS;
    const entry = {
      id: `act_${crypto.randomBytes(6).toString('hex')}`,
      device_id: deviceId,
      action,
      created_at: now,
      expires_at: expiresAt,
      expire_at_date: new Date(expiresAt),
    };
    await this.db.collection('device_actions').insertOne(entry);
    return entry;
  }

  async drainDeviceActions(deviceId) {
    const now = Date.now();
    const coll = this.db.collection('device_actions');
    const out = [];
    for (let i = 0; i < 20; i++) {
      const hit = await coll.findOneAndDelete(
        { device_id: deviceId, expires_at: { $gt: now } },
        { sort: { created_at: 1 } }
      );
      if (!hit) break;
      out.push({ id: hit.id, action: hit.action, created_at: hit.created_at });
    }
    return out;
  }

  async drainCancelActions(deviceId) {
    const now = Date.now();
    const coll = this.db.collection('device_actions');
    const out = [];
    for (let i = 0; i < 10; i++) {
      const hit = await coll.findOneAndDelete(
        {
          device_id: deviceId,
          expires_at: { $gt: now },
          action: { $in: ['cancel_ussd', 'clear_queue'] },
        },
        { sort: { created_at: 1 } }
      );
      if (!hit) break;
      out.push({ id: hit.id, action: hit.action, created_at: hit.created_at });
    }
    return out;
  }

  async getSecret(name) {
    const doc = await this.db.collection('secrets').findOne({ name });
    return doc ? { blob: doc.blob, updated_at: Number(doc.updated_at) } : null;
  }

  async putSecret(name, row) {
    await this.db
      .collection('secrets')
      .updateOne({ name }, { $set: { blob: row.blob, updated_at: Number(row.updated_at) } }, { upsert: true });
    return true;
  }

  async deleteSecret(name) {
    const res = await this.db.collection('secrets').deleteOne({ name });
    return res.deletedCount > 0;
  }

  async listMethods() {
    const docs = await this.db.collection('payment_methods').find({}).sort({ identifier: 1 }).toArray();
    return docs.map(formatMethodView);
  }

  async saveMethod(data) {
    const now = Date.now();
    const ident = String(data.identifier).toLowerCase();
    const doc = {
      name: data.name,
      identifier: ident,
      allowed_senders: normalizeAllowedSenders(data.allowed_senders),
      extractors: data.extractors,
      webhook_url: data.webhook_url || '',
      active: data.active !== false,
      updated_at: now,
    };
    await this.db.collection('payment_methods').updateOne({ identifier: ident }, { $set: doc }, { upsert: true });
    return formatMethodView({ id: ident, ...doc });
  }

  async deleteMethod(identifier) {
    const res = await this.db.collection('payment_methods').deleteOne({ identifier: String(identifier).toLowerCase() });
    return res.deletedCount > 0;
  }

  async listScripts() {
    const docs = await this.db.collection('ussd_scripts').find({}).sort({ updated_at: -1 }).toArray();
    return docs.map(formatScriptView);
  }

  async getScript(id) {
    const doc = await this.db.collection('ussd_scripts').findOne({ $or: [{ id }, { _id: id }] });
    return doc ? formatScriptView(doc) : null;
  }

  async saveScript(data) {
    const now = Date.now();
    const existingId = String(data.id || data._id || '').trim();
    const existed = existingId ? Boolean(await this.getScript(existingId)) : false;
    const id = existingId || `scr_${crypto.randomBytes(6).toString('hex')}`;
    const doc = {
      id,
      name: data.name,
      ussd_code: data.ussd_code,
      steps: data.steps,
      success_pattern: data.success_pattern || '',
      updated_at: now,
    };
    await this.db.collection('ussd_scripts').updateOne({ id }, { $set: doc }, { upsert: true });
    return { script: formatScriptView(doc), created: !existed };
  }

  async deleteScript(id) {
    const res = await this.db.collection('ussd_scripts').deleteOne({ $or: [{ id }, { _id: id }] });
    return res.deletedCount > 0;
  }

  async hasSmsDedupKey(key) {
    const doc = await this.db.collection('sms_logs').findOne({ dedup_key: key }, { projection: { _id: 1 } });
    return Boolean(doc);
  }

  async saveSmsIfNew(entry) {
    const ts = normalizeTimestampMs(entry.timestamp);
    const dedupKey = sha256(`${entry.device_id}|${entry.sender}|${entry.body}|${ts}`);
    const doc = {
      dedup_key: dedupKey,
      device_id: entry.device_id,
      sender: entry.sender,
      body: entry.body,
      sim_slot: sanitizeSimSlot(entry.sim_slot),
      timestamp: ts,
      is_payment: Boolean(entry.is_payment),
      payment_id: entry.payment_id || null,
    };
    try {
      const ins = await this.db.collection('sms_logs').insertOne(doc);
      return { inserted: true, sms: { id: String(ins.insertedId), ...doc } };
    } catch (err) {
      if (err?.code === 11000) return { inserted: false };
      throw err;
    }
  }

  _buildSmsFilter(opts) {
    const q = {};
    if (opts.deviceId) q.device_id = opts.deviceId;
    if (opts.sender) q.sender = { $regex: `^${escapeRegex(opts.sender)}$`, $options: 'i' };
    if (opts.isPayment !== null) q.is_payment = opts.isPayment;
    if (opts.q) {
      const rx = { $regex: escapeRegex(opts.q), $options: 'i' };
      q.$or = [{ sender: rx }, { body: rx }, { device_id: rx }];
    }
    return q;
  }

  async listSms(limitOrOpts = 100) {
    const opts = normalizeSmsListOpts(limitOrOpts);
    const docs = await this.db
      .collection('sms_logs')
      .find(this._buildSmsFilter(opts))
      .sort({ timestamp: -1, _id: -1 })
      .skip(opts.offset)
      .limit(opts.limit)
      .toArray();
    return docs.map((d) => ({
      id: String(d._id),
      device_id: d.device_id,
      sender: d.sender,
      body: d.body,
      sim_slot: sanitizeSimSlot(d.sim_slot),
      timestamp: normalizeTimestampMs(d.timestamp),
      is_payment: Boolean(d.is_payment),
      payment_id: d.payment_id || null,
    }));
  }

  async countSms(limitOrOpts = {}) {
    const opts = normalizeSmsListOpts(limitOrOpts);
    return this.db.collection('sms_logs').countDocuments(this._buildSmsFilter(opts));
  }

  async deleteSms(id) {
    const clean = String(id || '').trim();
    if (!clean) return false;
    const filters = [{ _id: clean }];
    if (/^[a-fA-F0-9]{24}$/.test(clean)) {
      try {
        const { ObjectId } = require('mongodb');
        filters.push({ _id: new ObjectId(clean) });
      } catch {
        // ignore if mongodb package missing
      }
    }
    const res = await this.db.collection('sms_logs').deleteOne({ $or: filters });
    return res.deletedCount > 0;
  }

  async savePaymentIfNew(payment) {
    const doc = {
      ...payment,
      trx_id: payment.trx_id ? String(payment.trx_id).toUpperCase() : null,
      sim_slot: sanitizeSimSlot(payment.sim_slot),
      timestamp: normalizeTimestampMs(payment.timestamp),
    };
    try {
      const ins = await this.db.collection('payments').insertOne(doc);
      return formatPaymentView({ _id: ins.insertedId, ...doc });
    } catch (err) {
      if (err?.code === 11000) return null;
      throw err;
    }
  }

  async getPaymentById(id) {
    const doc = await this.db.collection('payments').findOne({ internal_id: String(id || '').trim() });
    return doc ? formatPaymentView(doc) : null;
  }

  async recordPaymentWebhook(internalId, { delivered, status, error }) {
    await this.db.collection('payments').updateOne(
      { internal_id: internalId },
      {
        $set: {
          webhook_status: delivered ? 'delivered' : 'failed',
          webhook_http_status: typeof status === 'number' ? status : null,
          webhook_error: error || null,
        },
      }
    );
  }

  async updatePaymentStatus(id, { status, note = null }) {
    const targetStatus = String(status || '').trim().toUpperCase();
    if (!ALLOWED_MANUAL_PAYMENT_STATUSES.has(targetStatus)) {
      return { ok: false, status: 400, error: 'INVALID_STATUS' };
    }
    const set = { status: targetStatus };
    if (targetStatus === 'CLAIMED') set.claimed_at = Date.now();
    if (targetStatus === 'UNUSED') {
      set.claimed_at = null;
      set.claimed_reference = null;
    }
    if (note !== null && note !== undefined) {
      set.note = String(note).trim().slice(0, 200) || null;
    }
    const hit = await this.db.collection('payments').findOneAndUpdate(
      { internal_id: String(id || '').trim() },
      { $set: set },
      { returnDocument: 'after' }
    );
    if (!hit) return { ok: false, status: 404, error: 'NOT_FOUND' };
    return { ok: true, payment: formatPaymentView(hit) };
  }

  async listPayments({ status = '', method = '', q = '', limit = 200, offset = 0 } = {}) {
    const now = Date.now();
    const cutoff = now - PAYMENT_WINDOW_MS;
    const filter = String(status || '').trim().toUpperCase();
    const methodFilter = String(method || '').trim().toLowerCase();
    const search = String(q || '').trim();
    const query = {};
    const andConds = [];

    if (filter && filter !== 'ALL') {
      if (filter === 'UNUSED') {
        andConds.push({ status: 'UNUSED', timestamp: { $gte: cutoff } });
      } else if (filter === 'EXPIRED') {
        andConds.push({ $or: [{ status: 'EXPIRED' }, { status: 'UNUSED', timestamp: { $lt: cutoff } }] });
      } else if (filter === 'CLAIMED') {
        andConds.push({ status: { $in: ['CLAIMED', 'SUCCESS'] } });
      } else {
        andConds.push({ status: filter });
      }
    }
    if (methodFilter) andConds.push({ method: methodFilter });
    if (search) {
      const rx = { $regex: escapeRegex(search), $options: 'i' };
      andConds.push({ $or: [{ trx_id: rx }, { sender: rx }, { method: rx }, { amount: rx }, { claimed_reference: rx }] });
    }
    if (andConds.length > 0) query.$and = andConds;

    const docs = await this.db
      .collection('payments')
      .find(query)
      .sort({ timestamp: -1, _id: -1 })
      .skip(offset)
      .limit(limit)
      .toArray();
    return docs.map((d) => formatPaymentView(d, now));
  }

  async verifyAndClaimPayment({
    trxId = '',
    senderSuffix = '',
    method = '',
    orderId = '',
    exactAmount = false,
    requiredMinor,
  }) {
    const now = Date.now();
    const cutoffMs = now - PAYMENT_WINDOW_MS;
    const cutoffSec = Math.floor(cutoffMs / 1000);
    const cleanTrx = trxId ? trxId.trim().toUpperCase() : '';
    const cleanSuffix = senderSuffix ? senderSuffix.trim() : '';
    const cleanMethod = method ? method.trim().toLowerCase() : '';
    const cleanOrderId = orderId ? orderId.trim().slice(0, 128) : '';
    const coll = this.db.collection('payments');

    if (cleanTrx) {
      const trxQuery = { trx_id: cleanTrx };
      if (cleanMethod) trxQuery.method = cleanMethod;
      let byTrx = await coll.find(trxQuery).limit(5).toArray();
      if (byTrx.length === 0) {
        const rxQuery = { trx_id: { $regex: `^${escapeRegex(cleanTrx)}$`, $options: 'i' } };
        if (cleanMethod) rxQuery.method = cleanMethod;
        byTrx = await coll.find(rxQuery).limit(5).toArray();
      }
      if (byTrx.length > 0) {
        const rows = cleanSuffix
          ? byTrx.filter((p) => String(p.sender || '').toLowerCase().endsWith(cleanSuffix.toLowerCase()))
          : byTrx;
        if (rows.length === 0) {
          return { ok: false, status: 404, error: 'REJECT_NOT_FOUND', message: 'No matching payment found for TrxID and sender suffix.' };
        }
        if (cleanOrderId) {
          const sameOrder = rows.find(
            (p) =>
              ['CLAIMED', 'SUCCESS'].includes(String(p.status).toUpperCase()) &&
              p.claimed_reference === cleanOrderId
          );
          if (sameOrder) {
            const actual = sameOrder.amount_minor || parseAmountToMinor(sameOrder.amount) || 0;
            return { ok: true, replayed: true, overpaidMinor: Math.max(0, actual - requiredMinor), payment: formatPaymentView(sameOrder, now) };
          }
        }
        if (rows.every((p) => String(p.category).toUpperCase() === 'DEBIT' || String(p.status).toUpperCase() === 'RECORDED')) {
          return { ok: false, status: 400, error: 'REJECT_DEBIT', message: 'Transaction is an outgoing transfer (DEBIT), not an incoming deposit.' };
        }
        const unusedFresh = rows.filter(
          (p) =>
            String(p.status).toUpperCase() === 'UNUSED' &&
            String(p.category).toUpperCase() !== 'DEBIT' &&
            normalizeTimestampMs(p.timestamp) >= cutoffMs
        );
        if (unusedFresh.length === 0) {
          if (rows.some((p) => ['CLAIMED', 'SUCCESS'].includes(String(p.status).toUpperCase()))) {
            return { ok: false, status: 409, error: 'REJECT_ALREADY_CLAIMED', message: 'This payment was already claimed.' };
          }
          if (rows.some((p) => ['VOID', 'REFUNDED'].includes(String(p.status).toUpperCase()))) {
            return { ok: false, status: 409, error: 'REJECT_VOIDED', message: 'This payment was voided or refunded.' };
          }
          return { ok: false, status: 410, error: 'REJECT_EXPIRED', message: 'This payment is older than the 48-hour claim window.' };
        }
      }
    }

    const query = {
      status: 'UNUSED',
      category: { $ne: 'DEBIT' },
      $or: [
        { timestamp: { $gte: cutoffMs } },
        { timestamp: { $lt: 1_000_000_000_000, $gte: cutoffSec } },
      ],
    };
    if (cleanMethod) query.method = cleanMethod;
    if (cleanTrx) query.trx_id = { $regex: `^${escapeRegex(cleanTrx)}$`, $options: 'i' };
    if (cleanSuffix) query.sender = { $regex: `${escapeRegex(cleanSuffix)}$`, $options: 'i' };

    const candidates = await coll.find(query).limit(5).toArray();
    if (candidates.length === 0) {
      return { ok: false, status: 404, error: 'REJECT_NOT_FOUND', message: 'No unused matching payment found within the last 48 hours.' };
    }
    if (candidates.length > 1) {
      return { ok: false, status: 409, error: 'REJECT_AMBIGUOUS', message: 'Multiple unused payments match. Provide trx_id or method to uniquely verify.' };
    }

    const target = candidates[0];
    const actualMinor =
      typeof target.amount_minor === 'number' && target.amount_minor > 0
        ? target.amount_minor
        : parseAmountToMinor(target.amount) || 0;
    if (actualMinor < requiredMinor) {
      return {
        ok: false,
        status: 400,
        error: 'REJECT_UNDERPAID',
        message: `Received ${formatMinorAmount(actualMinor)} but required ${formatMinorAmount(requiredMinor)}.`,
      };
    }
    if (exactAmount && actualMinor > requiredMinor) {
      return {
        ok: false,
        status: 400,
        error: 'REJECT_OVERPAID',
        message: `Received ${formatMinorAmount(actualMinor)} which differs from exact required ${formatMinorAmount(requiredMinor)}.`,
      };
    }

    const updateSet = { status: 'CLAIMED', claimed_at: now };
    if (cleanOrderId) updateSet.claimed_reference = cleanOrderId;
    const claimed = await coll.findOneAndUpdate(
      { _id: target._id, status: 'UNUSED', category: { $ne: 'DEBIT' } },
      { $set: updateSet },
      { returnDocument: 'after' }
    );
    if (!claimed) {
      return { ok: false, status: 409, error: 'REJECT_ALREADY_CLAIMED', message: 'Payment was already claimed by another request.' };
    }
    return {
      ok: true,
      replayed: false,
      overpaidMinor: Math.max(0, actualMinor - requiredMinor),
      payment: formatPaymentView(claimed, now),
    };
  }

  async logUssdResponse(entry) {
    const ts = normalizeTimestampMs(entry.timestamp);
    const doc = {
      execution_id: entry.execution_id,
      device_id: entry.device_id,
      status: String(entry.status || '').toLowerCase(),
      response: String(entry.response || ''),
      timestamp: ts,
      created_at_date: new Date(ts),
    };
    const ins = await this.db.collection('ussd_logs').insertOne(doc);
    return { id: String(ins.insertedId), execution_id: doc.execution_id, device_id: doc.device_id, status: doc.status, response: doc.response, timestamp: ts };
  }

  async listUssdHistory(limit = 200) {
    const docs = await this.db.collection('ussd_logs').find({}).sort({ timestamp: -1, _id: -1 }).limit(limit).toArray();
    return docs.map((d) => ({
      id: String(d._id),
      execution_id: d.execution_id,
      device_id: d.device_id,
      status: d.status,
      response: d.response,
      timestamp: normalizeTimestampMs(d.timestamp),
    }));
  }

  async addDeviceLogs(deviceId, lines) {
    const docs = lines
      .map((l) => {
        const ts = normalizeTimestampMs(l.timestamp);
        return {
          device_id: deviceId,
          message: String(l.message || '').slice(0, 2000),
          timestamp: ts,
          created_at_date: new Date(ts),
        };
      })
      .filter((d) => d.message);
    if (docs.length > 0) await this.db.collection('device_logs').insertMany(docs);
    return docs.length;
  }

  async listDeviceLogs(limit = 200) {
    const docs = await this.db.collection('device_logs').find({}).sort({ timestamp: -1, _id: -1 }).limit(limit).toArray();
    return docs.map((d) => ({
      id: String(d._id),
      device_id: d.device_id,
      message: d.message,
      timestamp: normalizeTimestampMs(d.timestamp),
    }));
  }

  async addAuditLog({ actor = 'system', role = 'system', action, target = '', detail = '', ip = '' }) {
    const doc = {
      id: `aud_${crypto.randomBytes(6).toString('hex')}`,
      actor: String(actor).slice(0, 64),
      role: String(role).slice(0, 24),
      action: String(action).slice(0, 64),
      target: String(target).slice(0, 96),
      detail: String(detail).slice(0, 256),
      ip: String(ip).slice(0, 64),
      timestamp: Date.now(),
    };
    await this.db.collection('audit_logs').insertOne(doc);
    return doc;
  }

  async listAuditLogs(limit = 100) {
    const docs = await this.db.collection('audit_logs').find({}).sort({ timestamp: -1 }).limit(limit).toArray();
    return docs.map(({ _id, ...rest }) => rest);
  }

  async expireStaleCommands(deviceId = null) {
    const now = Date.now();
    const coll = this.db.collection('ussd_commands');
    const qFilter = { status: 'queued', expires_at: { $lte: now } };
    if (deviceId) qFilter.device_id = deviceId;
    const stale = await coll.find(qFilter).limit(20).toArray();
    for (const cmd of stale) {
      const hit = await coll.findOneAndUpdate(
        { _id: cmd._id, status: 'queued' },
        {
          $set: {
            status: 'timeout',
            updated_at: now,
            payload: scrubPayloadSecrets(cmd.payload),
            final_response: 'Command expired in queue before device claimed it.',
          },
        }
      );
      if (hit) {
        await this.logUssdResponse({
          execution_id: cmd.execution_id,
          device_id: cmd.device_id,
          status: 'timeout',
          response: 'Command expired in queue before device claimed it.',
          timestamp: now,
        });
      }
    }

    const dFilter = {
      status: { $in: ['dispatched', 'running'] },
      updated_at: { $lte: now - DISPATCHED_TIMEOUT_MS },
    };
    if (deviceId) dFilter.device_id = deviceId;
    const stuck = await coll.find(dFilter).limit(20).toArray();
    const dispMsg = 'No response from phone after dispatch — check carrier SMS/balance before retrying.';
    for (const cmd of stuck) {
      const hit = await coll.findOneAndUpdate(
        { _id: cmd._id, status: { $in: ['dispatched', 'running'] } },
        {
          $set: {
            status: 'timeout',
            updated_at: now,
            payload: scrubPayloadSecrets(cmd.payload),
            final_response: dispMsg,
          },
        }
      );
      if (hit) {
        await this.logUssdResponse({
          execution_id: cmd.execution_id,
          device_id: cmd.device_id,
          status: 'timeout',
          response: dispMsg,
          timestamp: now,
        });
      }
    }
  }

  async countQueuedCommands(deviceId) {
    await this.expireStaleCommands(deviceId);
    return this.db.collection('ussd_commands').countDocuments({ device_id: deviceId, status: 'queued' });
  }

  async reserveIdempotencyKey(key, requestHash, ttlMs = IDEMPOTENCY_TTL_MS) {
    if (!key) return { state: 'acquired' };
    const now = Date.now();
    const coll = this.db.collection('idempotency');
    await coll.deleteMany({ key, expires_at: { $lte: now } });
    try {
      await coll.insertOne({
        key,
        request_hash: requestHash || '',
        in_progress: true,
        response: null,
        expires_at: now + ttlMs,
        expire_at_date: new Date(now + ttlMs),
      });
      return { state: 'acquired' };
    } catch (err) {
      if (err?.code !== 11000) throw err;
    }
    const existing = await coll.findOne({ key });
    if (!existing) return { state: 'in_progress' };
    if (existing.request_hash && requestHash && existing.request_hash !== requestHash) {
      return { state: 'mismatch' };
    }
    if (existing.in_progress || !existing.response) return { state: 'in_progress' };
    return { state: 'replay', response: existing.response };
  }

  async completeIdempotencyKey(key, requestHash, response, ttlMs = IDEMPOTENCY_TTL_MS) {
    if (!key) return;
    const now = Date.now();
    await this.db.collection('idempotency').updateOne(
      { key },
      {
        $set: {
          key,
          request_hash: requestHash || '',
          in_progress: false,
          response,
          expires_at: now + ttlMs,
          expire_at_date: new Date(now + ttlMs),
        },
      },
      { upsert: true }
    );
  }

  async releaseIdempotencyKey(key) {
    if (!key) return;
    await this.db.collection('idempotency').deleteOne({ key, in_progress: true });
  }

  async enqueueCommand({
    executionId,
    deviceId,
    payload,
    delivery,
    status,
    successPattern = '',
    scrubImmediately = false,
  }) {
    const now = Date.now();
    const expiresAt = payload.expires_at || now + COMMAND_TTL_MS;
    const storedPayload = scrubImmediately
      ? scrubPayloadSecrets({ ...payload, expires_at: expiresAt })
      : { ...payload, expires_at: expiresAt };
    const doc = {
      execution_id: executionId,
      device_id: deviceId,
      payload: storedPayload,
      success_pattern: String(successPattern || '').slice(0, 128),
      delivery,
      status,
      created_at: now,
      updated_at: now,
      expires_at: expiresAt,
      final_response: null,
    };
    await this.db.collection('ussd_commands').insertOne(doc);
    return doc;
  }

  async claimPendingCommands(deviceId, limit = 5) {
    await this.expireStaleCommands(deviceId);
    const now = Date.now();
    const coll = this.db.collection('ussd_commands');
    const claimed = [];
    for (let i = 0; i < limit; i++) {
      const doc = await coll.findOneAndUpdate(
        { device_id: deviceId, status: 'queued', expires_at: { $gt: now } },
        { $set: { status: 'dispatched', updated_at: now } },
        { sort: { created_at: 1 }, returnDocument: 'after' }
      );
      if (!doc) break;
      claimed.push(stripInternalPayloadFields(doc.payload));
      if (Array.isArray(doc.payload?.sensitive_indices) && doc.payload.sensitive_indices.length > 0) {
        await coll.updateOne({ _id: doc._id }, { $set: { payload: scrubPayloadSecrets(doc.payload) } });
      }
    }
    return claimed;
  }

  async requeueCommand(executionId, originalPayload = null) {
    const set = { status: 'queued', delivery: 'http_poll', updated_at: Date.now() };
    if (originalPayload) set.payload = originalPayload;
    const res = await this.db
      .collection('ussd_commands')
      .updateOne({ execution_id: executionId, status: 'dispatched' }, { $set: set });
    return res.modifiedCount > 0;
  }

  async updateCommandStatus(executionId, deviceId, status, response) {
    const coll = this.db.collection('ussd_commands');
    const existing = await coll.findOne({ execution_id: executionId });
    if (!existing) return { ok: false, reason: 'NOT_FOUND' };
    if (deviceId && existing.device_id !== deviceId) return { ok: false, reason: 'DEVICE_MISMATCH' };
    if (TERMINAL_CMD_STATUSES.has(existing.status)) {
      return { ok: false, reason: 'ALREADY_TERMINAL', currentStatus: existing.status };
    }
    const update = { status, updated_at: Date.now() };
    if (TERMINAL_CMD_STATUSES.has(status)) {
      update.final_response = response;
      update.payload = scrubPayloadSecrets(existing.payload);
    }
    await coll.updateOne({ _id: existing._id }, { $set: update });
    return { ok: true, successPattern: existing.success_pattern || '', payload: existing.payload || null };
  }

  async listActiveCommands(deviceId = null, limit = 50) {
    await this.expireStaleCommands(deviceId);
    const filter = { status: { $in: ['queued', 'dispatched', 'running'] } };
    if (deviceId) filter.device_id = deviceId;
    const docs = await this.db
      .collection('ussd_commands')
      .find(filter)
      .sort({ created_at: -1 })
      .limit(limit)
      .toArray();
    const out = [];
    for (const cmd of docs) {
      const latest = await this.db
        .collection('ussd_logs')
        .findOne({ execution_id: cmd.execution_id }, { sort: { timestamp: -1, _id: -1 } });
      out.push(formatCommandSummary(cmd, latest));
    }
    return out;
  }

  async cancelExecution(executionId, { force = false, reason = null } = {}) {
    await this.expireStaleCommands();
    const coll = this.db.collection('ussd_commands');
    const existing = await coll.findOne({ execution_id: executionId });
    if (!existing) return { ok: false, status: 404, error: 'NOT_FOUND' };
    if (force) {
      if (!ACTIVE_CMD_STATUSES.has(existing.status)) {
        return { ok: false, status: 409, error: 'NOT_CANCELLABLE', currentStatus: existing.status };
      }
    } else if (existing.status !== 'queued') {
      return { ok: false, status: 409, error: 'NOT_CANCELLABLE', currentStatus: existing.status };
    }
    const now = Date.now();
    const msg =
      reason ||
      (existing.status === 'queued'
        ? 'Cancelled by operator before device claimed command.'
        : 'Force-closed by operator while running.');
    const statusFilter = force ? { $in: ['queued', 'dispatched', 'running'] } : 'queued';
    const hit = await coll.findOneAndUpdate(
      { execution_id: executionId, status: statusFilter },
      {
        $set: {
          status: 'cancelled',
          updated_at: now,
          final_response: msg,
          payload: scrubPayloadSecrets(existing.payload),
        },
      }
    );
    if (hit) {
      await this.logUssdResponse({
        execution_id: executionId,
        device_id: hit.device_id,
        status: 'cancelled',
        response: msg,
        timestamp: now,
      });
      return {
        ok: true,
        execution_id: executionId,
        device_id: hit.device_id,
        previous_status: hit.status,
        status: 'cancelled',
        message: msg,
      };
    }
    const latest = await coll.findOne({ execution_id: executionId });
    if (!latest) return { ok: false, status: 404, error: 'NOT_FOUND' };
    return { ok: false, status: 409, error: 'NOT_CANCELLABLE', currentStatus: latest.status };
  }

  async deleteExecution(executionId) {
    const cmd = await this.db.collection('ussd_commands').findOneAndDelete({ execution_id: executionId });
    const logRes = await this.db.collection('ussd_logs').deleteMany({ execution_id: executionId });
    if (!cmd && (!logRes || logRes.deletedCount === 0)) {
      return { ok: false, status: 404, error: 'NOT_FOUND' };
    }
    return {
      ok: true,
      execution_id: executionId,
      device_id: cmd?.device_id || null,
      was_active: Boolean(cmd && ACTIVE_CMD_STATUSES.has(cmd.status)),
      removed_logs: logRes?.deletedCount || 0,
    };
  }

  async clearActiveCommands(deviceId = null, { purge = false } = {}) {
    await this.expireStaleCommands(deviceId);
    const filter = { status: { $in: ['queued', 'dispatched', 'running'] } };
    if (deviceId) filter.device_id = deviceId;
    const coll = this.db.collection('ussd_commands');
    const targets = await coll.find(filter).toArray();
    if (targets.length === 0) return { cleared: 0, execution_ids: [], device_ids: [] };
    const execIds = targets.map((c) => c.execution_id);
    const deviceIds = Array.from(new Set(targets.map((c) => c.device_id).filter(Boolean)));
    const now = Date.now();
    if (purge) {
      await coll.deleteMany({ execution_id: { $in: execIds } });
      await this.db.collection('ussd_logs').deleteMany({ execution_id: { $in: execIds } });
    } else {
      const msg = 'Force-closed by operator (queue cleared).';
      for (const cmd of targets) {
        const hit = await coll.findOneAndUpdate(
          { _id: cmd._id, status: { $in: ['queued', 'dispatched', 'running'] } },
          {
            $set: {
              status: 'cancelled',
              updated_at: now,
              final_response: msg,
              payload: scrubPayloadSecrets(cmd.payload),
            },
          }
        );
        if (hit) {
          await this.logUssdResponse({
            execution_id: cmd.execution_id,
            device_id: cmd.device_id,
            status: 'cancelled',
            response: msg,
            timestamp: now,
          });
        }
      }
    }
    return { cleared: execIds.length, execution_ids: execIds, device_ids: deviceIds };
  }

  async getExecution(executionId) {
    await this.expireStaleCommands();
    const [cmd, logs] = await Promise.all([
      this.db.collection('ussd_commands').findOne({ execution_id: executionId }),
      this.db.collection('ussd_logs').find({ execution_id: executionId }).sort({ timestamp: 1, _id: 1 }).toArray(),
    ]);
    if (!cmd && logs.length === 0) return null;
    const views = logs.map((d) => ({
      id: String(d._id),
      execution_id: d.execution_id,
      device_id: d.device_id,
      status: d.status,
      response: d.response,
      timestamp: normalizeTimestampMs(d.timestamp),
    }));
    const latest = views[views.length - 1] || null;
    const safePayload = cmd ? scrubPayloadSecrets(cmd.payload) : null;
    return {
      execution_id: executionId,
      device_id: cmd?.device_id || latest?.device_id || null,
      status: cmd?.status || latest?.status || 'unknown',
      delivery: cmd?.delivery || null,
      ussd_code: safePayload?.ussd_code || null,
      steps: safePayload?.steps || [],
      created_at: cmd?.created_at || views[0]?.timestamp || null,
      updated_at: cmd?.updated_at || latest?.timestamp || null,
      expires_at: cmd?.expires_at || null,
      final_response: cmd?.final_response ?? latest?.response ?? null,
      logs: views,
    };
  }
}

class StorageNotConfiguredError extends Error {
  constructor() {
    super('Configure POSTGRES_URL (Neon Postgres) or MONGODB_URI for persistent serverless storage.');
    this.code = 'STORAGE_NOT_CONFIGURED';
    this.status = 503;
  }
}

let sharedPromise = null;

async function getSharedStore({ isServerless = false } = {}) {
  const choice = resolveDatabaseChoice();
  // Fail closed on serverless even if operator accidentally set STORAGE_DRIVER=file
  if (isServerless && (choice.driver === 'none' || choice.driver === 'file')) {
    throw new StorageNotConfiguredError();
  }
  if (!sharedPromise) {
    sharedPromise = (async () => {
      let store;
      if (choice.driver === 'postgres') {
        store = new PostgresStore(choice.uri, { isServerless });
      } else if (choice.driver === 'mongodb') {
        store = new MongoStore(choice.uri);
      } else {
        store = new FileStore();
      }
      await store.init();
      return store;
    })().catch((err) => {
      sharedPromise = null;
      throw err;
    });
  }
  return sharedPromise;
}

module.exports = {
  ONLINE_TTL_MS,
  smsDedupKeyFor,
  COMMAND_TTL_MS,
  DISPATCHED_TIMEOUT_MS,
  PAYMENT_WINDOW_MS,
  MAX_PENDING_PER_DEVICE,
  TERMINAL_CMD_STATUSES,
  ALLOWED_MANUAL_PAYMENT_STATUSES,
  POSTGRES_DDL,
  normalizeTimestampMs,
  sanitizeSimSlot,
  scrubPayloadSecrets,
  resolveDatabaseChoice,
  getConfiguredStorageKind,
  FileStore,
  PostgresStore,
  MongoStore,
  StorageNotConfiguredError,
  getSharedStore,
};
