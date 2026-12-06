'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { defaultDeviceConfig, mergeDeviceConfig } = require('./config');
const { formatMinorAmount, parseAmountToMinor } = require('./extractor');

const ONLINE_TTL_MS = 45_000;
const COMMAND_TTL_MS = 120_000;
const ACTION_TTL_MS = 120_000;
const IDEMPOTENCY_TTL_MS = 10 * 60_000;
const PAYMENT_WINDOW_MS = 48 * 60 * 60 * 1000;
const MAX_PENDING_PER_DEVICE = 10;

const DEFAULT_SCRIPTS = [
  {
    name: 'bKash Send Money',
    ussd_code: '*247#',
    steps: ['1', '{{RECIPIENT}}', '{{AMOUNT}}', '{{REFERENCE}}', '{{PIN}}'],
    success_pattern: 'successful',
  },
  {
    name: 'Balance Check',
    ussd_code: '*121#',
    steps: [],
    success_pattern: '',
  },
];

const DEFAULT_METHODS = [
  {
    name: 'bKash',
    identifier: 'bkash',
    active: true,
    webhook_url: '',
    extractors: [
      {
        field_name: 'amount',
        regex: '(?i)(?:received|cash in|payment|sent)\\s+Tk\\s+([\\d,]+(?:\\.\\d{1,2})?)',
        group_index: 1,
      },
      {
        field_name: 'trx_id',
        regex: '(?i)TrxID\\s+([A-Z0-9]+)',
        group_index: 1,
      },
      {
        field_name: 'sender',
        regex: '(?i)(?:from|to)\\s+(0?1[0-9]{9}|\\+?[0-9]{7,15})',
        group_index: 1,
      },
    ],
  },
  {
    name: 'Nagad',
    identifier: 'nagad',
    active: true,
    webhook_url: '',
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

function sha256(str) {
  return crypto.createHash('sha256').update(String(str)).digest('hex');
}

function escapeRegex(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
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
    timestamp: ts,
    claimed_at: doc.claimed_at ? normalizeTimestampMs(doc.claimed_at) : null,
    fee: doc.fee || null,
    balance: doc.balance || null,
  };
}

function formatMethodView(doc) {
  const ident = String(doc.identifier || '').toLowerCase();
  return {
    id: String(doc.id || doc._id || ident),
    name: doc.name || ident,
    identifier: ident,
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
      sms_logs: [],
      ussd_logs: [],
      device_logs: [],
      ussd_commands: [],
      idempotency: {},
      scripts: [],
      methods: [],
    };
  }

  async init() {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    if (fs.existsSync(this.filePath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
        this.state = { ...this.state, ...(parsed || {}) };
      } catch {
        // Backup corrupt file and start fresh cleanly
        const backup = `${this.filePath}.corrupt.${Date.now()}`;
        try { fs.renameSync(this.filePath, backup); } catch { /* ignore */ }
      }
    }
    if (!this.state.seeded_v2) {
      const now = Date.now();
      if (this.state.scripts.length === 0) {
        this.state.scripts = DEFAULT_SCRIPTS.map((s) => ({
          id: `scr_${crypto.randomBytes(6).toString('hex')}`,
          ...s,
          updated_at: now,
        }));
      }
      if (this.state.methods.length === 0) {
        this.state.methods = DEFAULT_METHODS.map((m) => ({
          id: m.identifier,
          ...m,
          updated_at: now,
        }));
      }
      this.state.seeded_v2 = true;
      this._persist();
    }
  }

  _persist() {
    const tmp = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2), 'utf8');
    fs.renameSync(tmp, this.filePath);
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
    const existed = Boolean(this.state.devices[deviceId]);
    delete this.state.devices[deviceId];
    delete this.state.device_configs[deviceId];
    this.state.device_actions = this.state.device_actions.filter((a) => a.device_id !== deviceId);
    if (existed) this._persist();
    return existed;
  }

  async getDeviceConfig(deviceId) {
    return mergeDeviceConfig(this.state.device_configs[deviceId], {}, this.state.device_configs[deviceId]?.updated_at || 0, false);
  }

  async setDeviceConfig(deviceId, patch) {
    const next = mergeDeviceConfig(this.state.device_configs[deviceId], patch, Date.now(), true);
    this.state.device_configs[deviceId] = next;
    this._persist();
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
      extractors: data.extractors,
      webhook_url: data.webhook_url || '',
      active: data.active !== false,
      updated_at: now,
    };
    const idx = this.state.methods.findIndex((m) => m.identifier === ident);
    if (idx >= 0) this.state.methods[idx] = doc;
    else this.state.methods.push(doc);
    this._persist();
    return formatMethodView(doc);
  }

  async deleteMethod(identifier) {
    const ident = String(identifier).toLowerCase();
    const before = this.state.methods.length;
    this.state.methods = this.state.methods.filter((m) => m.identifier !== ident);
    if (this.state.methods.length !== before) {
      this._persist();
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
    this._persist();
    return { script: formatScriptView(doc), created: !isUpdate };
  }

  async deleteScript(id) {
    const before = this.state.scripts.length;
    this.state.scripts = this.state.scripts.filter((s) => s.id !== id && s._id !== id);
    if (this.state.scripts.length !== before) {
      this._persist();
      return true;
    }
    return false;
  }

  async saveSmsIfNew(entry) {
    const ts = normalizeTimestampMs(entry.timestamp);
    const dedupKey = sha256(`${entry.device_id}|${entry.sender}|${entry.body}|${ts}`);
    if (this.state.sms_logs.some((s) => s.dedup_key === dedupKey)) {
      return { inserted: false };
    }
    const doc = {
      id: `sms_${crypto.randomBytes(6).toString('hex')}`,
      dedup_key: dedupKey,
      device_id: entry.device_id,
      sender: entry.sender,
      body: entry.body,
      timestamp: ts,
      is_payment: Boolean(entry.is_payment),
      payment_id: entry.payment_id || null,
    };
    this.state.sms_logs.unshift(doc);
    if (this.state.sms_logs.length > 500) this.state.sms_logs.length = 500;
    this._persist();
    return { inserted: true, sms: doc };
  }

  async listSms(limit = 100) {
    return this.state.sms_logs.slice(0, limit).map(({ dedup_key, ...rest }) => rest);
  }

  async savePaymentIfNew(payment) {
    if (this.state.payments.some((p) => p.dedup_key === payment.dedup_key)) {
      return null;
    }
    const doc = {
      id: payment.internal_id,
      ...payment,
      timestamp: normalizeTimestampMs(payment.timestamp),
    };
    this.state.payments.unshift(doc);
    if (this.state.payments.length > 2000) this.state.payments.length = 2000;
    this._persist();
    return formatPaymentView(doc);
  }

  async listPayments({ status = '', limit = 200 } = {}) {
    const now = Date.now();
    const filter = String(status || '').trim().toUpperCase();
    const out = [];
    for (const p of this.state.payments) {
      const view = formatPaymentView(p, now);
      if (filter && filter !== 'ALL' && view.status !== filter) continue;
      out.push(view);
      if (out.length >= limit) break;
    }
    return out;
  }

  async verifyAndClaimPayment({ trxId, senderSuffix, requiredMinor }) {
    const now = Date.now();
    const cutoff = now - PAYMENT_WINDOW_MS;
    const cleanTrx = trxId ? trxId.trim().toUpperCase() : '';
    const cleanSuffix = senderSuffix ? senderSuffix.trim().toLowerCase() : '';

    // Exact TrxID lookup first to give accurate ALREADY_CLAIMED / EXPIRED feedback
    if (cleanTrx) {
      const byTrx = this.state.payments.filter(
        (p) => String(p.trx_id || '').toUpperCase() === cleanTrx
      );
      if (byTrx.length > 0 && cleanSuffix) {
        const matchedSuffix = byTrx.filter((p) =>
          String(p.sender || '').toLowerCase().endsWith(cleanSuffix)
        );
        if (matchedSuffix.length === 0) {
          return { ok: false, status: 404, error: 'REJECT_NOT_FOUND', message: 'No matching payment found for TrxID and sender suffix.' };
        }
      }
      if (byTrx.length > 0) {
        const unusedFresh = byTrx.filter((p) => {
          const st = String(p.status || '').toUpperCase();
          return st === 'UNUSED' && normalizeTimestampMs(p.timestamp) >= cutoff;
        });
        if (unusedFresh.length === 0) {
          const alreadyClaimed = byTrx.some((p) => {
            const st = String(p.status || '').toUpperCase();
            return st === 'CLAIMED' || st === 'SUCCESS';
          });
          if (alreadyClaimed) {
            return { ok: false, status: 409, error: 'REJECT_ALREADY_CLAIMED', message: 'This payment was already claimed.' };
          }
          return { ok: false, status: 410, error: 'REJECT_EXPIRED', message: 'This payment is older than the 48-hour claim window.' };
        }
      }
    }

    const candidates = this.state.payments.filter((p) => {
      const st = String(p.status || '').toUpperCase();
      if (st !== 'UNUSED') return false;
      if (normalizeTimestampMs(p.timestamp) < cutoff) return false;
      if (cleanTrx && String(p.trx_id || '').toUpperCase() !== cleanTrx) return false;
      if (cleanSuffix && !String(p.sender || '').toLowerCase().endsWith(cleanSuffix)) return false;
      return true;
    });

    if (candidates.length === 0) {
      return { ok: false, status: 404, error: 'REJECT_NOT_FOUND', message: 'No unused matching payment found within the last 48 hours.' };
    }
    if (candidates.length > 1) {
      return { ok: false, status: 409, error: 'REJECT_AMBIGUOUS', message: 'Multiple unused payments match. Provide trx_id to uniquely verify.' };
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

    target.status = 'CLAIMED';
    target.claimed_at = now;
    this._persist();
    return { ok: true, payment: formatPaymentView(target, now) };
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

  async expireStaleCommands(deviceId = null) {
    const now = Date.now();
    let changed = false;
    for (const cmd of this.state.ussd_commands) {
      if (deviceId && cmd.device_id !== deviceId) continue;
      if (cmd.status === 'queued' && cmd.expires_at <= now) {
        cmd.status = 'timeout';
        cmd.updated_at = now;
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

  async findIdempotentCommand(key) {
    if (!key) return null;
    const now = Date.now();
    const rec = this.state.idempotency[key];
    if (!rec || rec.expires_at <= now) return null;
    return rec.response;
  }

  async saveIdempotencyKey(key, response, ttlMs = IDEMPOTENCY_TTL_MS) {
    if (!key) return;
    const now = Date.now();
    for (const [k, v] of Object.entries(this.state.idempotency)) {
      if (v.expires_at <= now) delete this.state.idempotency[k];
    }
    this.state.idempotency[key] = { response, expires_at: now + ttlMs };
    this._persist();
  }

  async enqueueCommand({ executionId, deviceId, payload, delivery, status }) {
    const now = Date.now();
    const expiresAt = now + COMMAND_TTL_MS;
    const enrichedPayload = { ...payload, expires_at: expiresAt };
    const doc = {
      execution_id: executionId,
      device_id: deviceId,
      payload: enrichedPayload,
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
    this._persist();
    return doc;
  }

  async claimPendingCommands(deviceId, limit = 5) {
    await this.expireStaleCommands(deviceId);
    const now = Date.now();
    const claimed = [];
    for (const cmd of this.state.ussd_commands) {
      if (cmd.device_id === deviceId && cmd.status === 'queued' && cmd.expires_at > now) {
        cmd.status = 'dispatched';
        cmd.updated_at = now;
        claimed.push(cmd.payload);
        if (claimed.length >= limit) break;
      }
    }
    if (claimed.length > 0) this._persist();
    return claimed;
  }

  async updateCommandStatus(executionId, status, response) {
    const cmd = this.state.ussd_commands.find((c) => c.execution_id === executionId);
    if (!cmd) return;
    cmd.status = status;
    cmd.updated_at = Date.now();
    if (['success', 'success_forced', 'failed', 'error', 'timeout', 'cancelled'].includes(status)) {
      cmd.final_response = response;
    }
    this._persist();
  }

  async cancelExecution(executionId) {
    await this.expireStaleCommands();
    const cmd = this.state.ussd_commands.find((c) => c.execution_id === executionId);
    if (!cmd) return { ok: false, status: 404, error: 'NOT_FOUND' };
    if (cmd.status !== 'queued') {
      return { ok: false, status: 409, error: 'NOT_CANCELLABLE', currentStatus: cmd.status };
    }
    const now = Date.now();
    cmd.status = 'cancelled';
    cmd.updated_at = now;
    cmd.final_response = 'Cancelled by operator before device claimed command.';
    this.state.ussd_logs.unshift({
      id: `ul_${crypto.randomBytes(6).toString('hex')}`,
      execution_id: cmd.execution_id,
      device_id: cmd.device_id,
      status: 'cancelled',
      response: cmd.final_response,
      timestamp: now,
    });
    this._persist();
    return { ok: true, execution_id: executionId, status: 'cancelled' };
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
    return {
      execution_id: executionId,
      device_id: cmd?.device_id || latest?.device_id || null,
      status: cmd?.status || latest?.status || 'unknown',
      delivery: cmd?.delivery || null,
      ussd_code: cmd?.payload?.ussd_code || null,
      steps: cmd?.payload?.steps || [],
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
CREATE TABLE IF NOT EXISTS epa_payment_methods (
  identifier TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  extractors JSONB NOT NULL DEFAULT '[]'::jsonb,
  webhook_url TEXT NOT NULL DEFAULT '',
  active BOOLEAN NOT NULL DEFAULT TRUE,
  updated_at BIGINT NOT NULL
);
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
  timestamp BIGINT NOT NULL,
  is_payment BOOLEAN NOT NULL DEFAULT FALSE,
  payment_id TEXT
);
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
  timestamp BIGINT NOT NULL,
  claimed_at BIGINT,
  fee TEXT,
  balance TEXT
);
CREATE INDEX IF NOT EXISTS idx_epa_payments_ts ON epa_payments (timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_epa_payments_trx ON epa_payments (UPPER(trx_id));
CREATE INDEX IF NOT EXISTS idx_epa_payments_status ON epa_payments (status, timestamp DESC);
CREATE TABLE IF NOT EXISTS epa_ussd_commands (
  execution_id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL,
  payload JSONB NOT NULL,
  delivery TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL,
  final_response TEXT
);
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
CREATE TABLE IF NOT EXISTS epa_idempotency (
  key TEXT PRIMARY KEY,
  response JSONB NOT NULL,
  expires_at BIGINT NOT NULL
);
`;

class PostgresStore {
  constructor(uri, { pool = null, isServerless = false } = {}) {
    this.kind = 'postgres';
    this.uri = uri;
    this.pool = pool;
    this.isServerless = isServerless;
  }

  async init() {
    if (!this.pool) {
      const { Pool } = require('pg');
      const needsSsl =
        /sslmode=(require|verify-ca|verify-full)/i.test(this.uri) ||
        /neon\.tech|supabase\.co|railway\.app|render\.com/i.test(this.uri);
      this.pool = new Pool({
        connectionString: this.uri,
        max: this.isServerless ? 3 : 10,
        idleTimeoutMillis: this.isServerless ? 10_000 : 30_000,
        connectionTimeoutMillis: 10_000,
        ssl: needsSsl ? { rejectUnauthorized: false } : undefined,
      });
    }
    await this.pool.query(POSTGRES_DDL);

    const meta = await this.pool.query("SELECT key FROM epa_meta WHERE key = 'seed_v2'");
    if (meta.rowCount === 0) {
      const now = Date.now();
      const sc = await this.pool.query('SELECT COUNT(*)::int AS c FROM epa_ussd_scripts');
      if (Number(sc.rows[0]?.c || 0) === 0) {
        for (const s of DEFAULT_SCRIPTS) {
          await this.pool.query(
            `INSERT INTO epa_ussd_scripts (id, name, ussd_code, steps, success_pattern, updated_at)
             VALUES ($1, $2, $3, $4::jsonb, $5, $6) ON CONFLICT (id) DO NOTHING`,
            [`scr_${crypto.randomBytes(6).toString('hex')}`, s.name, s.ussd_code, JSON.stringify(s.steps), s.success_pattern, now]
          );
        }
      }
      const mc = await this.pool.query('SELECT COUNT(*)::int AS c FROM epa_payment_methods');
      if (Number(mc.rows[0]?.c || 0) === 0) {
        for (const m of DEFAULT_METHODS) {
          await this.pool.query(
            `INSERT INTO epa_payment_methods (identifier, name, extractors, webhook_url, active, updated_at)
             VALUES ($1, $2, $3::jsonb, $4, $5, $6) ON CONFLICT (identifier) DO NOTHING`,
            [m.identifier, m.name, JSON.stringify(m.extractors), m.webhook_url, m.active, now]
          );
        }
      }
      await this.pool.query(
        `INSERT INTO epa_meta (key, value) VALUES ('seed_v2', $1::jsonb) ON CONFLICT (key) DO NOTHING`,
        [JSON.stringify({ seeded_at: now })]
      );
    }
  }

  async upsertDevice(deviceId, patch = {}) {
    const now = patch.last_seen ? normalizeTimestampMs(patch.last_seen) : Date.now();
    const clean = sanitizeDevicePatch(patch);
    const res = await this.pool.query(
      `INSERT INTO epa_devices (
        device_id, transport, last_seen, battery_level, is_charging, battery_temp_c,
        signal_level, is_screen_on, is_locked, is_device_secure, queue_size,
        config_version, model, app_version, sims
      ) VALUES (
        $1, COALESCE($2, 'http'), $3, $4, $5, $6,
        $7, $8, $9, $10, $11,
        $12, $13, $14, COALESCE($15::jsonb, '[]'::jsonb)
      )
      ON CONFLICT (device_id) DO UPDATE SET
        transport = COALESCE($2, epa_devices.transport),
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
        sims = COALESCE($15::jsonb, epa_devices.sims)
      RETURNING *`,
      [
        deviceId,
        clean.transport ?? null,
        now,
        clean.battery_level ?? null,
        clean.is_charging ?? null,
        clean.battery_temp_c ?? null,
        clean.signal_level ?? null,
        clean.is_screen_on ?? null,
        clean.is_locked ?? null,
        clean.is_device_secure ?? null,
        clean.queue_size ?? null,
        clean.config_version ?? null,
        clean.model ?? null,
        clean.app_version ?? null,
        clean.sims ? JSON.stringify(clean.sims) : null,
      ]
    );
    return res.rows[0];
  }

  async getDevice(deviceId, isWsConnected) {
    const res = await this.pool.query(
      `SELECT d.*, c.config AS cfg
       FROM epa_devices d
       LEFT JOIN epa_device_configs c ON c.device_id = d.device_id
       WHERE d.device_id = $1`,
      [deviceId]
    );
    if (res.rowCount === 0) return null;
    const row = res.rows[0];
    return formatDeviceView(row, isWsConnected, Date.now(), row.cfg ? mergeDeviceConfig(row.cfg, {}, row.cfg.updated_at || 0, false) : null);
  }

  async listDevices(isWsConnected) {
    const now = Date.now();
    const res = await this.pool.query(
      `SELECT d.*, c.config AS cfg
       FROM epa_devices d
       LEFT JOIN epa_device_configs c ON c.device_id = d.device_id
       ORDER BY d.last_seen DESC`
    );
    return res.rows
      .map((row) =>
        formatDeviceView(row, isWsConnected, now, row.cfg ? mergeDeviceConfig(row.cfg, {}, row.cfg.updated_at || 0, false) : null)
      )
      .sort((a, b) => {
        if ((b.status === 'online') !== (a.status === 'online')) return b.status === 'online' ? 1 : -1;
        return b.last_seen - a.last_seen;
      });
  }

  async deleteDevice(deviceId) {
    await this.pool.query('DELETE FROM epa_device_actions WHERE device_id = $1', [deviceId]);
    await this.pool.query('DELETE FROM epa_device_configs WHERE device_id = $1', [deviceId]);
    const res = await this.pool.query('DELETE FROM epa_devices WHERE device_id = $1', [deviceId]);
    return res.rowCount > 0;
  }

  async getDeviceConfig(deviceId) {
    const res = await this.pool.query('SELECT config FROM epa_device_configs WHERE device_id = $1', [deviceId]);
    const existing = res.rows[0]?.config || null;
    return mergeDeviceConfig(existing, {}, existing?.updated_at || 0, false);
  }

  async setDeviceConfig(deviceId, patch) {
    const current = await this.getDeviceConfig(deviceId);
    const next = mergeDeviceConfig(current, patch, Date.now(), true);
    await this.pool.query(
      `INSERT INTO epa_device_configs (device_id, config) VALUES ($1, $2::jsonb)
       ON CONFLICT (device_id) DO UPDATE SET config = $2::jsonb`,
      [deviceId, JSON.stringify(next)]
    );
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
    await this.pool.query(
      `INSERT INTO epa_device_actions (id, device_id, action, created_at, expires_at)
       VALUES ($1, $2, $3, $4, $5)`,
      [entry.id, deviceId, action, now, entry.expires_at]
    );
    return entry;
  }

  async drainDeviceActions(deviceId) {
    const now = Date.now();
    await this.pool.query('DELETE FROM epa_device_actions WHERE expires_at <= $1', [now]);
    const res = await this.pool.query(
      `DELETE FROM epa_device_actions
       WHERE device_id = $1 AND expires_at > $2
       RETURNING id, action, created_at`,
      [deviceId, now]
    );
    return res.rows.map((r) => ({ id: r.id, action: r.action, created_at: Number(r.created_at) }));
  }

  async listMethods() {
    const res = await this.pool.query('SELECT * FROM epa_payment_methods ORDER BY identifier ASC');
    return res.rows.map(formatMethodView);
  }

  async saveMethod(data) {
    const now = Date.now();
    const ident = String(data.identifier).toLowerCase();
    const res = await this.pool.query(
      `INSERT INTO epa_payment_methods (identifier, name, extractors, webhook_url, active, updated_at)
       VALUES ($1, $2, $3::jsonb, $4, $5, $6)
       ON CONFLICT (identifier) DO UPDATE SET
         name = EXCLUDED.name,
         extractors = EXCLUDED.extractors,
         webhook_url = EXCLUDED.webhook_url,
         active = EXCLUDED.active,
         updated_at = EXCLUDED.updated_at
       RETURNING *`,
      [ident, data.name, JSON.stringify(data.extractors), data.webhook_url || '', data.active !== false, now]
    );
    return formatMethodView(res.rows[0]);
  }

  async deleteMethod(identifier) {
    const res = await this.pool.query('DELETE FROM epa_payment_methods WHERE identifier = $1', [
      String(identifier).toLowerCase(),
    ]);
    return res.rowCount > 0;
  }

  async listScripts() {
    const res = await this.pool.query('SELECT * FROM epa_ussd_scripts ORDER BY updated_at DESC');
    return res.rows.map(formatScriptView);
  }

  async getScript(id) {
    const res = await this.pool.query('SELECT * FROM epa_ussd_scripts WHERE id = $1', [id]);
    return res.rowCount > 0 ? formatScriptView(res.rows[0]) : null;
  }

  async saveScript(data) {
    const now = Date.now();
    const existingId = String(data.id || data._id || '').trim();
    const existed = existingId
      ? (await this.pool.query('SELECT id FROM epa_ussd_scripts WHERE id = $1', [existingId])).rowCount > 0
      : false;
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
    return { script: formatScriptView(res.rows[0]), created: !existed };
  }

  async deleteScript(id) {
    const res = await this.pool.query('DELETE FROM epa_ussd_scripts WHERE id = $1', [id]);
    return res.rowCount > 0;
  }

  async saveSmsIfNew(entry) {
    const ts = normalizeTimestampMs(entry.timestamp);
    const dedupKey = sha256(`${entry.device_id}|${entry.sender}|${entry.body}|${ts}`);
    const id = `sms_${crypto.randomBytes(6).toString('hex')}`;
    const res = await this.pool.query(
      `INSERT INTO epa_sms_logs (id, dedup_key, device_id, sender, body, timestamp, is_payment, payment_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (dedup_key) DO NOTHING
       RETURNING id, device_id, sender, body, timestamp, is_payment, payment_id`,
      [id, dedupKey, entry.device_id, entry.sender, entry.body, ts, Boolean(entry.is_payment), entry.payment_id || null]
    );
    if (res.rowCount === 0) return { inserted: false };
    const r = res.rows[0];
    return { inserted: true, sms: { ...r, timestamp: Number(r.timestamp) } };
  }

  async listSms(limit = 100) {
    const res = await this.pool.query(
      `SELECT id, device_id, sender, body, timestamp, is_payment, payment_id
       FROM epa_sms_logs ORDER BY timestamp DESC LIMIT $1`,
      [limit]
    );
    return res.rows.map((r) => ({ ...r, timestamp: Number(r.timestamp) }));
  }

  async savePaymentIfNew(payment) {
    const ts = normalizeTimestampMs(payment.timestamp);
    const res = await this.pool.query(
      `INSERT INTO epa_payments (
        internal_id, dedup_key, trx_id, amount, amount_minor, sender, category,
        method, status, raw_log, device_id, timestamp, claimed_at, fee, balance
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'UNUSED',$9,$10,$11,NULL,$12,$13)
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
        payment.raw_log || '',
        payment.device_id || '',
        ts,
        payment.fee || null,
        payment.balance || null,
      ]
    );
    if (res.rowCount === 0) return null;
    const row = res.rows[0];
    return formatPaymentView({ ...row, amount_minor: Number(row.amount_minor), timestamp: Number(row.timestamp) });
  }

  async listPayments({ status = '', limit = 200 } = {}) {
    const now = Date.now();
    const filter = String(status || '').trim().toUpperCase();
    const res = await this.pool.query(
      'SELECT * FROM epa_payments ORDER BY timestamp DESC LIMIT $1',
      [limit * 2]
    );
    const out = [];
    for (const r of res.rows) {
      const view = formatPaymentView(
        {
          ...r,
          amount_minor: Number(r.amount_minor),
          timestamp: Number(r.timestamp),
          claimed_at: r.claimed_at ? Number(r.claimed_at) : null,
        },
        now
      );
      if (filter && filter !== 'ALL' && view.status !== filter) continue;
      out.push(view);
      if (out.length >= limit) break;
    }
    return out;
  }

  async verifyAndClaimPayment({ trxId, senderSuffix, requiredMinor }) {
    const now = Date.now();
    const cutoff = now - PAYMENT_WINDOW_MS;
    const cleanTrx = trxId ? trxId.trim().toUpperCase() : '';
    const cleanSuffix = senderSuffix ? senderSuffix.trim().toLowerCase() : '';

    if (cleanTrx) {
      const byTrxRes = await this.pool.query(
        'SELECT * FROM epa_payments WHERE UPPER(trx_id) = $1 LIMIT 5',
        [cleanTrx]
      );
      if (byTrxRes.rowCount > 0) {
        const rows = byTrxRes.rows;
        if (cleanSuffix && !rows.some((r) => String(r.sender || '').toLowerCase().endsWith(cleanSuffix))) {
          return { ok: false, status: 404, error: 'REJECT_NOT_FOUND', message: 'No matching payment found for TrxID and sender suffix.' };
        }
        const unusedFresh = rows.filter(
          (r) => String(r.status).toUpperCase() === 'UNUSED' && Number(r.timestamp) >= cutoff
        );
        if (unusedFresh.length === 0) {
          if (rows.some((r) => ['CLAIMED', 'SUCCESS'].includes(String(r.status).toUpperCase()))) {
            return { ok: false, status: 409, error: 'REJECT_ALREADY_CLAIMED', message: 'This payment was already claimed.' };
          }
          return { ok: false, status: 410, error: 'REJECT_EXPIRED', message: 'This payment is older than the 48-hour claim window.' };
        }
      }
    }

    const params = [cutoff];
    const conds = ["status = 'UNUSED'", 'timestamp >= $1'];
    if (cleanTrx) {
      params.push(cleanTrx);
      conds.push(`UPPER(trx_id) = $${params.length}`);
    }
    if (cleanSuffix) {
      // Escape SQL LIKE wildcards safely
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
      return { ok: false, status: 409, error: 'REJECT_AMBIGUOUS', message: 'Multiple unused payments match. Provide trx_id to uniquely verify.' };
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

    // Atomic single-winner claim
    const claimed = await this.pool.query(
      `UPDATE epa_payments
       SET status = 'CLAIMED', claimed_at = $1
       WHERE internal_id = $2 AND status = 'UNUSED'
       RETURNING *`,
      [now, target.internal_id]
    );
    if (claimed.rowCount === 0) {
      return { ok: false, status: 409, error: 'REJECT_ALREADY_CLAIMED', message: 'Payment was already claimed by another request.' };
    }
    const r = claimed.rows[0];
    return {
      ok: true,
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
    const res = await this.pool.query(
      'SELECT * FROM epa_ussd_logs ORDER BY timestamp DESC LIMIT $1',
      [limit]
    );
    return res.rows.map((r) => ({ ...r, timestamp: Number(r.timestamp) }));
  }

  async addDeviceLogs(deviceId, lines) {
    let count = 0;
    for (const item of lines) {
      const msg = String(item.message || '').slice(0, 2000);
      if (!msg) continue;
      await this.pool.query(
        'INSERT INTO epa_device_logs (id, device_id, message, timestamp) VALUES ($1, $2, $3, $4)',
        [`dl_${crypto.randomBytes(6).toString('hex')}`, deviceId, msg, normalizeTimestampMs(item.timestamp)]
      );
      count += 1;
    }
    return count;
  }

  async listDeviceLogs(limit = 200) {
    const res = await this.pool.query(
      'SELECT * FROM epa_device_logs ORDER BY timestamp DESC LIMIT $1',
      [limit]
    );
    return res.rows.map((r) => ({ ...r, timestamp: Number(r.timestamp) }));
  }

  async expireStaleCommands(deviceId = null) {
    const now = Date.now();
    const msg = 'Command expired in queue before device claimed it.';
    const res = deviceId
      ? await this.pool.query(
          `UPDATE epa_ussd_commands SET status = 'timeout', updated_at = $1, final_response = $2
           WHERE device_id = $3 AND status = 'queued' AND expires_at <= $1
           RETURNING execution_id, device_id`,
          [now, msg, deviceId]
        )
      : await this.pool.query(
          `UPDATE epa_ussd_commands SET status = 'timeout', updated_at = $1, final_response = $2
           WHERE status = 'queued' AND expires_at <= $1
           RETURNING execution_id, device_id`,
          [now, msg]
        );
    for (const row of res.rows) {
      await this.logUssdResponse({
        execution_id: row.execution_id,
        device_id: row.device_id,
        status: 'timeout',
        response: msg,
        timestamp: now,
      });
    }
  }

  async countQueuedCommands(deviceId) {
    await this.expireStaleCommands(deviceId);
    const res = await this.pool.query(
      "SELECT COUNT(*)::int AS c FROM epa_ussd_commands WHERE device_id = $1 AND status = 'queued'",
      [deviceId]
    );
    return Number(res.rows[0]?.c || 0);
  }

  async findIdempotentCommand(key) {
    if (!key) return null;
    const now = Date.now();
    const res = await this.pool.query(
      'SELECT response FROM epa_idempotency WHERE key = $1 AND expires_at > $2',
      [key, now]
    );
    return res.rows[0]?.response || null;
  }

  async saveIdempotencyKey(key, response, ttlMs = IDEMPOTENCY_TTL_MS) {
    if (!key) return;
    const now = Date.now();
    await this.pool.query(
      `INSERT INTO epa_idempotency (key, response, expires_at) VALUES ($1, $2::jsonb, $3)
       ON CONFLICT (key) DO UPDATE SET response = EXCLUDED.response, expires_at = EXCLUDED.expires_at`,
      [key, JSON.stringify(response), now + ttlMs]
    );
  }

  async enqueueCommand({ executionId, deviceId, payload, delivery, status }) {
    const now = Date.now();
    const expiresAt = now + COMMAND_TTL_MS;
    const enrichedPayload = { ...payload, expires_at: expiresAt };
    await this.pool.query(
      `INSERT INTO epa_ussd_commands (execution_id, device_id, payload, delivery, status, created_at, updated_at, expires_at)
       VALUES ($1, $2, $3::jsonb, $4, $5, $6, $6, $7)`,
      [executionId, deviceId, JSON.stringify(enrichedPayload), delivery, status, now, expiresAt]
    );
    return { execution_id: executionId, expires_at: expiresAt, payload: enrichedPayload };
  }

  async claimPendingCommands(deviceId, limit = 5) {
    await this.expireStaleCommands(deviceId);
    const now = Date.now();
    // Atomic FIFO claim with FOR UPDATE SKIP LOCKED (concurrent-safe under serverless scaling!)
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
       RETURNING c.payload`,
      [deviceId, now, limit]
    );
    return res.rows.map((r) => r.payload);
  }

  async updateCommandStatus(executionId, status, response) {
    const now = Date.now();
    const isTerminal = ['success', 'success_forced', 'failed', 'error', 'timeout', 'cancelled'].includes(status);
    if (isTerminal) {
      await this.pool.query(
        'UPDATE epa_ussd_commands SET status = $1, updated_at = $2, final_response = $3 WHERE execution_id = $4',
        [status, now, response, executionId]
      );
    } else {
      await this.pool.query(
        'UPDATE epa_ussd_commands SET status = $1, updated_at = $2 WHERE execution_id = $3',
        [status, now, executionId]
      );
    }
  }

  async cancelExecution(executionId) {
    await this.expireStaleCommands();
    const now = Date.now();
    const msg = 'Cancelled by operator before device claimed command.';
    const res = await this.pool.query(
      `UPDATE epa_ussd_commands SET status = 'cancelled', updated_at = $1, final_response = $2
       WHERE execution_id = $3 AND status = 'queued'
       RETURNING execution_id, device_id`,
      [now, msg, executionId]
    );
    if (res.rowCount > 0) {
      await this.logUssdResponse({
        execution_id: executionId,
        device_id: res.rows[0].device_id,
        status: 'cancelled',
        response: msg,
        timestamp: now,
      });
      return { ok: true, execution_id: executionId, status: 'cancelled' };
    }
    const existing = await this.pool.query(
      'SELECT status FROM epa_ussd_commands WHERE execution_id = $1',
      [executionId]
    );
    if (existing.rowCount === 0) return { ok: false, status: 404, error: 'NOT_FOUND' };
    return { ok: false, status: 409, error: 'NOT_CANCELLABLE', currentStatus: existing.rows[0].status };
  }

  async getExecution(executionId) {
    await this.expireStaleCommands();
    const cmdRes = await this.pool.query(
      'SELECT * FROM epa_ussd_commands WHERE execution_id = $1',
      [executionId]
    );
    const logsRes = await this.pool.query(
      'SELECT * FROM epa_ussd_logs WHERE execution_id = $1 ORDER BY timestamp ASC',
      [executionId]
    );
    const cmd = cmdRes.rows[0] || null;
    const logs = logsRes.rows.map((r) => ({ ...r, timestamp: Number(r.timestamp) }));
    if (!cmd && logs.length === 0) return null;
    const latest = logs[logs.length - 1] || null;
    return {
      execution_id: executionId,
      device_id: cmd?.device_id || latest?.device_id || null,
      status: cmd?.status || latest?.status || 'unknown',
      delivery: cmd?.delivery || null,
      ussd_code: cmd?.payload?.ussd_code || null,
      steps: cmd?.payload?.steps || [],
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
      this.db.collection('payments').createIndex({ dedup_key: 1 }, { unique: true, sparse: true }),
      this.db.collection('sms_logs').createIndex({ dedup_key: 1 }, { unique: true, sparse: true }),
      this.db.collection('ussd_commands').createIndex({ execution_id: 1 }, { unique: true }),
      this.db.collection('idempotency').createIndex({ key: 1 }, { unique: true }),
    ]);

    const meta = this.db.collection('_meta');
    const seeded = await meta.findOne({ _id: 'seed_v2' });
    if (!seeded) {
      const now = Date.now();
      if ((await this.db.collection('ussd_scripts').countDocuments()) === 0) {
        await this.db.collection('ussd_scripts').insertMany(
          DEFAULT_SCRIPTS.map((s) => ({ ...s, updated_at: now }))
        );
      }
      if ((await this.db.collection('payment_methods').countDocuments()) === 0) {
        await this.db.collection('payment_methods').insertMany(
          DEFAULT_METHODS.map((m) => ({ ...m, updated_at: now }))
        );
      }
      await meta.updateOne({ _id: 'seed_v2' }, { $set: { seeded_at: now } }, { upsert: true });
    }
  }

  _toObjectId(id) {
    const { ObjectId } = require('mongodb');
    if (typeof id === 'string' && ObjectId.isValid(id)) return new ObjectId(id);
    return null;
  }

  async upsertDevice(deviceId, patch = {}) {
    const now = patch.last_seen ? normalizeTimestampMs(patch.last_seen) : Date.now();
    const clean = sanitizeDevicePatch(patch);
    const update = { $set: { device_id: deviceId, last_seen: now, ...clean } };
    if (!clean.sims) update.$setOnInsert = { sims: [] };
    return this.db.collection('devices').findOneAndUpdate(
      { device_id: deviceId },
      update,
      { upsert: true, returnDocument: 'after' }
    );
  }

  async getDevice(deviceId, isWsConnected) {
    const doc = await this.db.collection('devices').findOne({ device_id: deviceId });
    if (!doc) return null;
    const cfgDoc = await this.db.collection('device_configs').findOne({ device_id: deviceId });
    return formatDeviceView(doc, isWsConnected, Date.now(), cfgDoc ? mergeDeviceConfig(cfgDoc.config, {}, cfgDoc.config?.updated_at || 0, false) : null);
  }

  async listDevices(isWsConnected) {
    const now = Date.now();
    const [docs, cfgs] = await Promise.all([
      this.db.collection('devices').find({}).sort({ last_seen: -1 }).toArray(),
      this.db.collection('device_configs').find({}).toArray(),
    ]);
    const cfgMap = new Map(cfgs.map((c) => [c.device_id, c.config]));
    return docs
      .map((d) => {
        const c = cfgMap.get(d.device_id);
        return formatDeviceView(d, isWsConnected, now, c ? mergeDeviceConfig(c, {}, c.updated_at || 0, false) : null);
      })
      .sort((a, b) => {
        if ((b.status === 'online') !== (a.status === 'online')) return b.status === 'online' ? 1 : -1;
        return b.last_seen - a.last_seen;
      });
  }

  async deleteDevice(deviceId) {
    await this.db.collection('device_actions').deleteMany({ device_id: deviceId });
    await this.db.collection('device_configs').deleteOne({ device_id: deviceId });
    const res = await this.db.collection('devices').deleteOne({ device_id: deviceId });
    return res.deletedCount > 0;
  }

  async getDeviceConfig(deviceId) {
    const doc = await this.db.collection('device_configs').findOne({ device_id: deviceId });
    return mergeDeviceConfig(doc?.config, {}, doc?.config?.updated_at || 0, false);
  }

  async setDeviceConfig(deviceId, patch) {
    const current = await this.getDeviceConfig(deviceId);
    const next = mergeDeviceConfig(current, patch, Date.now(), true);
    await this.db.collection('device_configs').updateOne(
      { device_id: deviceId },
      { $set: { device_id: deviceId, config: next } },
      { upsert: true }
    );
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
    await this.db.collection('device_actions').insertOne(entry);
    return entry;
  }

  async drainDeviceActions(deviceId) {
    const now = Date.now();
    await this.db.collection('device_actions').deleteMany({ expires_at: { $lte: now } });
    const list = [];
    for (let i = 0; i < 10; i++) {
      const hit = await this.db.collection('device_actions').findOneAndDelete({
        device_id: deviceId,
        expires_at: { $gt: now },
      });
      if (!hit) break;
      list.push({ id: hit.id, action: hit.action, created_at: hit.created_at });
    }
    return list;
  }

  async listMethods() {
    const docs = await this.db.collection('payment_methods').find({}).sort({ identifier: 1 }).toArray();
    return docs.map(formatMethodView);
  }

  async saveMethod(data) {
    const now = Date.now();
    const ident = String(data.identifier).toLowerCase();
    const doc = await this.db.collection('payment_methods').findOneAndUpdate(
      { identifier: ident },
      {
        $set: {
          name: data.name,
          identifier: ident,
          extractors: data.extractors,
          webhook_url: data.webhook_url || '',
          active: data.active !== false,
          updated_at: now,
        },
      },
      { upsert: true, returnDocument: 'after' }
    );
    return formatMethodView(doc);
  }

  async deleteMethod(identifier) {
    const res = await this.db.collection('payment_methods').deleteOne({ identifier: String(identifier).toLowerCase() });
    return res.deletedCount > 0;
  }

  async listScripts() {
    const docs = await this.db.collection('ussd_scripts').find({}).toArray();
    return docs.map(formatScriptView);
  }

  async getScript(id) {
    const oid = this._toObjectId(id);
    if (!oid) return null;
    const doc = await this.db.collection('ussd_scripts').findOne({ _id: oid });
    return doc ? formatScriptView(doc) : null;
  }

  async saveScript(data) {
    const now = Date.now();
    const rawId = data.id || (typeof data._id === 'object' ? data._id?.$oid : data._id) || '';
    const oid = this._toObjectId(rawId);
    const fields = {
      name: data.name,
      ussd_code: data.ussd_code,
      steps: data.steps,
      success_pattern: data.success_pattern || '',
      updated_at: now,
    };
    if (oid) {
      const updated = await this.db.collection('ussd_scripts').findOneAndUpdate(
        { _id: oid },
        { $set: fields },
        { upsert: true, returnDocument: 'after' }
      );
      return { script: formatScriptView(updated), created: false };
    }
    const ins = await this.db.collection('ussd_scripts').insertOne(fields);
    return { script: formatScriptView({ _id: ins.insertedId, ...fields }), created: true };
  }

  async deleteScript(id) {
    const oid = this._toObjectId(id);
    if (!oid) return false;
    const res = await this.db.collection('ussd_scripts').deleteOne({ _id: oid });
    return res.deletedCount > 0;
  }

  async saveSmsIfNew(entry) {
    const ts = normalizeTimestampMs(entry.timestamp);
    const dedupKey = sha256(`${entry.device_id}|${entry.sender}|${entry.body}|${ts}`);
    const doc = {
      dedup_key: dedupKey,
      device_id: entry.device_id,
      sender: entry.sender,
      body: entry.body,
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

  async listSms(limit = 100) {
    const docs = await this.db.collection('sms_logs').find({}).sort({ timestamp: -1, _id: -1 }).limit(limit).toArray();
    return docs.map((d) => ({
      id: String(d._id),
      device_id: d.device_id,
      sender: d.sender,
      body: d.body,
      timestamp: normalizeTimestampMs(d.timestamp),
      is_payment: Boolean(d.is_payment),
      payment_id: d.payment_id || null,
    }));
  }

  async savePaymentIfNew(payment) {
    const doc = { ...payment, timestamp: normalizeTimestampMs(payment.timestamp) };
    try {
      const ins = await this.db.collection('payments').insertOne(doc);
      return formatPaymentView({ _id: ins.insertedId, ...doc });
    } catch (err) {
      if (err?.code === 11000) return null;
      throw err;
    }
  }

  async listPayments({ status = '', limit = 200 } = {}) {
    const now = Date.now();
    const filter = String(status || '').trim().toUpperCase();
    const docs = await this.db.collection('payments').find({}).sort({ timestamp: -1, _id: -1 }).limit(limit * 2).toArray();
    const out = [];
    for (const d of docs) {
      const view = formatPaymentView(d, now);
      if (filter && filter !== 'ALL' && view.status !== filter) continue;
      out.push(view);
      if (out.length >= limit) break;
    }
    return out;
  }

  async verifyAndClaimPayment({ trxId, senderSuffix, requiredMinor }) {
    const now = Date.now();
    const cutoffMs = now - PAYMENT_WINDOW_MS;
    const cutoffSec = Math.floor(cutoffMs / 1000);
    const cleanTrx = trxId ? trxId.trim().toUpperCase() : '';
    const cleanSuffix = senderSuffix ? senderSuffix.trim() : '';
    const coll = this.db.collection('payments');

    if (cleanTrx) {
      const byTrx = await coll
        .find({ trx_id: { $regex: `^${escapeRegex(cleanTrx)}$`, $options: 'i' } })
        .limit(5)
        .toArray();
      if (byTrx.length > 0) {
        if (cleanSuffix && !byTrx.some((p) => String(p.sender || '').toLowerCase().endsWith(cleanSuffix.toLowerCase()))) {
          return { ok: false, status: 404, error: 'REJECT_NOT_FOUND', message: 'No matching payment found for TrxID and sender suffix.' };
        }
        const unusedFresh = byTrx.filter(
          (p) => String(p.status).toUpperCase() === 'UNUSED' && normalizeTimestampMs(p.timestamp) >= cutoffMs
        );
        if (unusedFresh.length === 0) {
          if (byTrx.some((p) => ['CLAIMED', 'SUCCESS'].includes(String(p.status).toUpperCase()))) {
            return { ok: false, status: 409, error: 'REJECT_ALREADY_CLAIMED', message: 'This payment was already claimed.' };
          }
          return { ok: false, status: 410, error: 'REJECT_EXPIRED', message: 'This payment is older than the 48-hour claim window.' };
        }
      }
    }

    const query = {
      status: 'UNUSED',
      $or: [
        { timestamp: { $gte: cutoffMs } },
        { timestamp: { $lt: 1_000_000_000_000, $gte: cutoffSec } },
      ],
    };
    if (cleanTrx) query.trx_id = { $regex: `^${escapeRegex(cleanTrx)}$`, $options: 'i' };
    if (cleanSuffix) query.sender = { $regex: `${escapeRegex(cleanSuffix)}$`, $options: 'i' };

    const candidates = await coll.find(query).limit(5).toArray();
    if (candidates.length === 0) {
      return { ok: false, status: 404, error: 'REJECT_NOT_FOUND', message: 'No unused matching payment found within the last 48 hours.' };
    }
    if (candidates.length > 1) {
      return { ok: false, status: 409, error: 'REJECT_AMBIGUOUS', message: 'Multiple unused payments match. Provide trx_id to uniquely verify.' };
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

    const claimed = await coll.findOneAndUpdate(
      { _id: target._id, status: 'UNUSED' },
      { $set: { status: 'CLAIMED', claimed_at: now } },
      { returnDocument: 'after' }
    );
    if (!claimed) {
      return { ok: false, status: 409, error: 'REJECT_ALREADY_CLAIMED', message: 'Payment was already claimed by another request.' };
    }
    return { ok: true, payment: formatPaymentView(claimed, now) };
  }

  async logUssdResponse(entry) {
    const doc = {
      execution_id: entry.execution_id,
      device_id: entry.device_id,
      status: String(entry.status || '').toLowerCase(),
      response: String(entry.response || ''),
      timestamp: normalizeTimestampMs(entry.timestamp),
    };
    const ins = await this.db.collection('ussd_logs').insertOne(doc);
    return { id: String(ins.insertedId), ...doc };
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
      .map((l) => ({
        device_id: deviceId,
        message: String(l.message || '').slice(0, 2000),
        timestamp: normalizeTimestampMs(l.timestamp),
      }))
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

  async expireStaleCommands(deviceId = null) {
    const now = Date.now();
    const filter = { status: 'queued', expires_at: { $lte: now } };
    if (deviceId) filter.device_id = deviceId;
    const coll = this.db.collection('ussd_commands');
    const stale = await coll.find(filter).limit(20).toArray();
    for (const cmd of stale) {
      const hit = await coll.findOneAndUpdate(
        { _id: cmd._id, status: 'queued' },
        { $set: { status: 'timeout', updated_at: now, final_response: 'Command expired in queue before device claimed it.' } }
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
  }

  async countQueuedCommands(deviceId) {
    await this.expireStaleCommands(deviceId);
    return this.db.collection('ussd_commands').countDocuments({ device_id: deviceId, status: 'queued' });
  }

  async findIdempotentCommand(key) {
    if (!key) return null;
    const hit = await this.db.collection('idempotency').findOne({ key, expires_at: { $gt: Date.now() } });
    return hit?.response || null;
  }

  async saveIdempotencyKey(key, response, ttlMs = IDEMPOTENCY_TTL_MS) {
    if (!key) return;
    await this.db.collection('idempotency').updateOne(
      { key },
      { $set: { key, response, expires_at: Date.now() + ttlMs } },
      { upsert: true }
    );
  }

  async enqueueCommand({ executionId, deviceId, payload, delivery, status }) {
    const now = Date.now();
    const expiresAt = now + COMMAND_TTL_MS;
    const enrichedPayload = { ...payload, expires_at: expiresAt };
    await this.db.collection('ussd_commands').insertOne({
      execution_id: executionId,
      device_id: deviceId,
      payload: enrichedPayload,
      delivery,
      status,
      created_at: now,
      updated_at: now,
      expires_at: expiresAt,
      final_response: null,
    });
    return { execution_id: executionId, expires_at: expiresAt, payload: enrichedPayload };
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
      claimed.push(doc.payload);
    }
    return claimed;
  }

  async updateCommandStatus(executionId, status, response) {
    const update = { status, updated_at: Date.now() };
    if (['success', 'success_forced', 'failed', 'error', 'timeout', 'cancelled'].includes(status)) {
      update.final_response = response;
    }
    await this.db.collection('ussd_commands').updateOne({ execution_id: executionId }, { $set: update });
  }

  async cancelExecution(executionId) {
    await this.expireStaleCommands();
    const now = Date.now();
    const msg = 'Cancelled by operator before device claimed command.';
    const hit = await this.db.collection('ussd_commands').findOneAndUpdate(
      { execution_id: executionId, status: 'queued' },
      { $set: { status: 'cancelled', updated_at: now, final_response: msg } }
    );
    if (hit) {
      await this.logUssdResponse({
        execution_id: executionId,
        device_id: hit.device_id,
        status: 'cancelled',
        response: msg,
        timestamp: now,
      });
      return { ok: true, execution_id: executionId, status: 'cancelled' };
    }
    const existing = await this.db.collection('ussd_commands').findOne({ execution_id: executionId });
    if (!existing) return { ok: false, status: 404, error: 'NOT_FOUND' };
    return { ok: false, status: 409, error: 'NOT_CANCELLABLE', currentStatus: existing.status };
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
    return {
      execution_id: executionId,
      device_id: cmd?.device_id || latest?.device_id || null,
      status: cmd?.status || latest?.status || 'unknown',
      delivery: cmd?.delivery || null,
      ussd_code: cmd?.payload?.ussd_code || null,
      steps: cmd?.payload?.steps || [],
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
  if (isServerless && choice.driver === 'none') {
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
  COMMAND_TTL_MS,
  PAYMENT_WINDOW_MS,
  MAX_PENDING_PER_DEVICE,
  POSTGRES_DDL,
  normalizeTimestampMs,
  resolveDatabaseChoice,
  getConfiguredStorageKind,
  FileStore,
  PostgresStore,
  MongoStore,
  StorageNotConfiguredError,
  getSharedStore,
};
