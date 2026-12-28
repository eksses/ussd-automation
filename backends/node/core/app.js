'use strict';

const crypto = require('node:crypto');
const express = require('express');
const {
  authenticateAdmin,
  authenticateAdminOrDevice,
  authenticateDevice,
  verifyDeviceSignatureMiddleware,
  authenticateMerchantOrAdmin,
  getAuthConfig,
  safeEqual,
  sanitizeDeviceId,
  signJwt,
  getDeviceTokenEntries,
} = require('./auth');
const { ALLOWED_DEVICE_ACTIONS, clampInt } = require('./config');
const BKASH_PIN_NAME = 'bkash_pin';
const { parseStatementList, pickStatementEntries, savePaymentFromDetail, bdDate } = require('./statement');

// Statement check: dial limits. A check never dials more than STATEMENT_MAX_DETAILS entries,
// and each dial is retried at most STATEMENT_MAX_ATTEMPTS times in total.
const STATEMENT_DIAL_CODE = '*247#';
const STATEMENT_MAX_ATTEMPTS = 3;
const STATEMENT_MAX_DETAILS = 3;
const STATEMENT_TIMEOUT_MS = 60_000;
// Verify-driven dials: at most this many dials per phone per minute, and one dial per order
// (idempotency key) for this long. A repeated verify inside the window returns PENDING, not a new dial.
const STATEMENT_DIAL_LIMIT_PER_MIN = 4;
const VERIFY_STATEMENT_KEY_TTL_MS = 5 * 60_000;
const TERMINAL_EXEC_STATUSES = new Set(['success', 'success_forced', 'failed', 'error', 'timeout', 'cancelled']);
const {
  MAX_TEST_TEXT_LENGTH,
  compileSafeRegex,
  csvEscapeCell,
  dispatchSignedJsonWebhook,
  dispatchWebhook,
  extractPayment,
  isSensitiveVarName,
  isValidWebhookUrl,
  normalizeAllowedSenders,
  parseAmountToMinor,
  redactSteps,
  testExtractors,
  validateExtractors,
} = require('./extractor');
const {
  SlidingWindowLimiter,
  createRateLimitMiddleware,
  getClientIp,
} = require('./ratelimit');
const {
  MAX_PENDING_PER_DEVICE,
  getConfiguredStorageKind,
  normalizeTimestampMs,
  sanitizeSimSlot,
  smsDedupKeyFor,
} = require('./store');

const ENGINE_VERSION = '2.2.0';
const BURST_WINDOW_MS = 3_000;
const ALERT_COOLDOWN_MS = 15 * 60_000;

const alertCooldowns = new Map();
const prevChargingState = new Map();

function maybeSendDeviceAlert(eventName, deviceId, details, { isServerless = false } = {}) {
  const alertUrl = (process.env.ALERT_WEBHOOK_URL || '').trim();
  if (!alertUrl || !isValidWebhookUrl(alertUrl)) return null;
  const key = `${eventName}:${deviceId}`;
  const now = Date.now();
  const prev = alertCooldowns.get(key) || 0;
  if (now - prev < ALERT_COOLDOWN_MS) return null;
  if (alertCooldowns.size > 1000) alertCooldowns.clear();
  alertCooldowns.set(key, now);
  return dispatchSignedJsonWebhook(
    alertUrl,
    eventName,
    { device_id: deviceId, timestamp: now, ...details },
    { isServerless }
  ).catch(() => null);
}

const STALE_HEARTBEAT_MS = 15 * 60 * 1000;
const STALE_HEARTBEAT_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * Alerts (via ALERT_WEBHOOK_URL, with cooldown) for devices whose heartbeat stopped.
 * Devices silent for more than 24h are treated as decommissioned and not alerted.
 */
function checkStaleDeviceHeartbeats(devices, opts = {}) {
  const now = Date.now();
  const tasks = [];
  for (const d of Array.isArray(devices) ? devices : []) {
    const last = normalizeTimestampMs(d?.last_seen);
    if (!last) continue;
    const age = now - last;
    if (age <= STALE_HEARTBEAT_MS || age >= STALE_HEARTBEAT_WINDOW_MS) continue;
    const t = maybeSendDeviceAlert(
      'device.heartbeat_stopped',
      d.device_id,
      { last_seen: last, minutes_silent: Math.round(age / 60000) },
      opts
    );
    if (t && typeof t.catch === 'function') tasks.push(t.catch(() => {}));
  }
  return tasks;
}

function evaluateTelemetryAlerts(deviceId, telemetry, opts) {
  const tasks = [];
  if (typeof telemetry?.battery_temp_c === 'number' && telemetry.battery_temp_c >= 45) {
    const t = maybeSendDeviceAlert(
      'device.overheat',
      deviceId,
      { battery_temp_c: telemetry.battery_temp_c, battery_level: telemetry.battery_level ?? null },
      opts
    );
    if (t) tasks.push(t);
  }
  if (typeof telemetry?.is_charging === 'boolean') {
    const wasCharging = prevChargingState.get(deviceId);
    prevChargingState.set(deviceId, telemetry.is_charging);
    if (wasCharging === true && telemetry.is_charging === false) {
      const t = maybeSendDeviceAlert(
        'device.unplugged',
        deviceId,
        { battery_level: telemetry.battery_level ?? null },
        opts
      );
      if (t) tasks.push(t);
    }
  }
  if (telemetry?.is_device_secure === true) {
    const t = maybeSendDeviceAlert(
      'device.lock_warning',
      deviceId,
      { message: 'Secure screen lock PIN/pattern detected; unattended multi-step USSD may be blocked.' },
      opts
    );
    if (t) tasks.push(t);
  }
  return tasks;
}

async function deliverAndRecordPaymentWebhook(store, webhookUrl, payment, { isServerless = false } = {}) {
  if (!webhookUrl) return { delivered: false, skipped: true };
  const outcome = await dispatchWebhook(webhookUrl, payment, { isServerless });
  if (!outcome.skipped && typeof store.recordPaymentWebhook === 'function') {
    await store.recordPaymentWebhook(payment.internal_id, outcome).catch(() => {});
  }
  return outcome;
}

async function processIncomingSms(
  store,
  deviceId,
  messages,
  broadcastToUi,
  { isServerless = false, backfill = false } = {}
) {
  const methods = await store.listMethods();
  let inserted = 0;
  let duplicates = 0;
  let paymentsExtracted = 0;
  const webhookTasks = [];
  const slice = messages.slice(0, 100);
  const quietBroadcast = backfill && slice.length > 5;
  const nowMs = Date.now();
  const BACKFILL_PAYMENT_WINDOW_MS = 24 * 60 * 60 * 1000;

  for (const raw of slice) {
    const body = String(raw?.body || '').trim().slice(0, 2000);
    if (!body) continue;
    const sender = String(raw?.sender || 'Unknown').trim().slice(0, 64) || 'Unknown';
    const simSlot = sanitizeSimSlot(raw?.sim_slot);
    const timestamp = normalizeTimestampMs(raw?.timestamp);

    let matchedPayment = null;
    let matchedWebhook = '';
    for (const m of methods) {
      const candidate = extractPayment(body, deviceId, m, {
        source: 'sms',
        smsSender: sender,
        simSlot,
      });
      if (candidate) {
        candidate.timestamp = timestamp > 0 ? Math.min(timestamp, nowMs) : nowMs;
        matchedPayment = candidate;
        matchedWebhook = m.webhook_url || '';
        break;
      }
    }

    const res = await store.saveSmsIfNew({
      device_id: deviceId,
      sender,
      body,
      sim_slot: simSlot,
      timestamp,
      is_payment: Boolean(matchedPayment),
      payment_id: matchedPayment ? matchedPayment.internal_id : null,
    });

    if (!res.inserted) {
      duplicates += 1;
      continue;
    }

    inserted += 1;
    if (!quietBroadcast) {
      broadcastToUi({
        type: 'DEVICE_SMS',
        id: res.sms?.id || undefined,
        device_id: deviceId,
        sender,
        body,
        sim_slot: simSlot,
        timestamp,
        is_payment: Boolean(matchedPayment),
      });
    }

    // During historical SMS backfill (>24h old), save the SMS to inbox with is_payment tag
    // without creating stale UNUSED payments or firing outbound webhook storms.
    const isOldBackfill = backfill && timestamp > 0 && nowMs - timestamp > BACKFILL_PAYMENT_WINDOW_MS;
    if (matchedPayment && !isOldBackfill) {
      const saved = await store.savePaymentIfNew(matchedPayment);
      if (saved) {
        paymentsExtracted += 1;
        broadcastToUi({
          type: 'PAYMENT_DETECTED',
          payment: saved,
          timestamp: Date.now(),
        });
        // Never fire payment.captured webhook for outgoing DEBIT records or historical backfills
        if (!backfill && matchedWebhook && saved.status === 'UNUSED' && saved.category !== 'DEBIT') {
          webhookTasks.push(
            deliverAndRecordPaymentWebhook(store, matchedWebhook, saved, { isServerless }).catch(() => {})
          );
        }
      }
    }
  }

  if (quietBroadcast && inserted > 0) {
    broadcastToUi({
      type: 'SMS_SYNCED',
      device_id: deviceId,
      inserted,
      duplicates,
      timestamp: Date.now(),
    });
  }

  if (webhookTasks.length > 0 && isServerless) {
    await Promise.allSettled(webhookTasks);
  }

  return { inserted, duplicates, paymentsExtracted };
}

/**
 * Queues one statement dial on the phone: *247# -> 9 -> 2 -> PIN [-> entry index].
 * The PIN comes from the server's stored bKash PIN. It is marked sensitive, so it is redacted
 * from stored and UI copies once the dial finishes.
 */
async function enqueueStatementDial(
  store,
  { deviceId, purpose, pin, attempt = 1, requiredMinor, entryIndex = null, dispatch = null, isWsOnline = false, match = null }
) {
  const executionId = `exec_${crypto.randomBytes(8).toString('hex')}`;
  const now = Date.now();
  const steps = ['9', '2', pin];
  if (entryIndex) steps.push(String(entryIndex));
  const payload = {
    execution_id: executionId,
    ussd_code: STATEMENT_DIAL_CODE,
    steps,
    timeout: STATEMENT_TIMEOUT_MS,
    expires_at: now + STATEMENT_TIMEOUT_MS + 20_000,
    sensitive_indices: [2],
    purpose,
    method_identifier: 'bkash',
    required_minor: requiredMinor,
    attempt,
    entry_index: entryIndex,
    match: match || null,
  };
  const { sensitive_indices, match: _match, ...wire } = payload;
  const wsOnline = Boolean(isWsOnline && typeof dispatch === 'function');
  await store.enqueueCommand({
    executionId,
    deviceId,
    payload,
    delivery: wsOnline ? 'websocket' : 'http_poll',
    status: wsOnline ? 'dispatched' : 'queued',
    successPattern: '',
    scrubImmediately: wsOnline,
  });
  if (wsOnline) {
    const sent = Boolean(dispatch(deviceId, JSON.stringify(wire)));
    if (!sent) await store.requeueCommand(executionId, payload);
  }
  await store.logUssdResponse({
    execution_id: executionId,
    device_id: deviceId,
    status: wsOnline ? 'dispatched' : 'queued',
    response: `Statement ${purpose} (attempt ${attempt})`,
    timestamp: now,
  });
  return executionId;
}

/**
 * Handles the phone's reply for a statement dial.
 *  - list page: opens up to STATEMENT_MAX_DETAILS matching entries (one dial each)
 *  - detail page: saves the payment (dedup on TrxID)
 * Unexpected replies and failed dials are retried up to STATEMENT_MAX_ATTEMPTS.
 */
async function handleStatementResult(store, { purpose, payload, status, response, deviceId, now, dispatch, isWsOnline, broadcastToUi }) {
  const ok = status === 'success' || status === 'success_forced';
  const attempt = Number.isInteger(payload.attempt) ? payload.attempt : 1;
  const requiredMinor = Number.isInteger(payload.required_minor) ? payload.required_minor : null;
  const method = { identifier: payload.method_identifier || 'bkash' };
  const match = payload.match && typeof payload.match === 'object' ? payload.match : null;
  const pinRow = await store.getSecret(BKASH_PIN_NAME);
  const pin = pinRow && pinRow.blob ? pinRow.blob : null;

  // Records the outcome of this dial so GET /api/statement/result/:id can report it.
  const recordResult = (fields) =>
    store.logUssdResponse({
      execution_id: payload.execution_id || '',
      device_id: deviceId,
      status: fields.state === 'ok' ? 'success' : 'failed',
      response: `STATEMENT_RESULT ${Object.entries({ purpose, attempt, ...fields })
        .filter(([, v]) => v !== undefined && v !== null)
        .map(([k, v]) => `${k}=${String(v).replace(/\s+/g, '_').slice(0, 120)}`)
        .join(' ')}`,
      timestamp: now,
    });

  // Retries the same dial. Returns the new execution id, or null when no retry is allowed.
  const retry = async (entryIndex = payload.entry_index || null) => {
    if (!pin || attempt >= STATEMENT_MAX_ATTEMPTS) return null;
    return enqueueStatementDial(store, {
      deviceId, purpose, pin, attempt: attempt + 1, requiredMinor, entryIndex, dispatch, isWsOnline, match,
    });
  };

  if (purpose === 'statement_test') {
    // Manual USSD health check: reach the statement list and read it. Opens nothing, saves nothing.
    if (!ok) {
      await recordResult({ state: 'failed', reason: `DIAL_${String(status).toUpperCase()}` });
      return null;
    }
    const { entries } = parseStatementList(response);
    if (entries.length === 0) {
      await recordResult({ state: 'failed', reason: 'NO_ENTRIES_PARSED' });
      return null;
    }
    await recordResult({
      state: 'ok',
      entries: entries.length,
      incoming: entries.filter((e) => e.incoming).length,
    });
    return null;
  }

  if (purpose === 'statement_list') {
    if (!ok || !parseStatementList(response).entries.length) {
      const reason = !ok ? `DIAL_${String(status).toUpperCase()}` : 'NO_ENTRIES_PARSED';
      const nextId = await retry(null);
      await recordResult({ state: nextId ? 'retrying' : 'failed', reason, next_execution_id: nextId });
      return null;
    }
    const { entries } = parseStatementList(response);
    const allMatches = pickStatementEntries(entries, requiredMinor, now);
    const matches = allMatches.slice(0, STATEMENT_MAX_DETAILS);
    for (const entry of matches) {
      if (!pin) break;
      await enqueueStatementDial(store, {
        deviceId, purpose: 'statement_detail', pin, attempt: 1, requiredMinor, entryIndex: entry.index, dispatch, isWsOnline, match,
      });
    }
    await store.logUssdResponse({
      execution_id: payload.execution_id || '',
      device_id: deviceId,
      status: 'success',
      response: `Statement list: ${entries.length} entries, ${matches.length} to open`,
      timestamp: now,
    });
    await recordResult({
      state: 'ok',
      entries: entries.length,
      incoming: entries.filter((e) => e.incoming).length,
      matched: allMatches.length,
      opened: matches.length,
    });
    return null;
  }

  if (purpose === 'statement_detail') {
    if (!ok) {
      const nextId = await retry();
      await recordResult({ state: nextId ? 'retrying' : 'failed', reason: `DIAL_${String(status).toUpperCase()}`, next_execution_id: nextId });
      return null;
    }
    const { view, reason } = await savePaymentFromDetail(store, {
      text: response, requiredMinor, method, deviceId, now, match,
    });
    if (reason === 'BAD_DETAIL') {
      const nextId = await retry();
      await recordResult({ state: nextId ? 'retrying' : 'failed', reason, next_execution_id: nextId });
      return null;
    }
    if (view) {
      broadcastToUi({ type: 'PAYMENT_DETECTED', payment: view, timestamp: Date.now() });
      await recordResult({ state: 'ok', saved: 1 });
    } else {
      await recordResult({ state: reason === 'ALREADY_RECORDED' ? 'ok' : 'failed', saved: 0, reason });
    }
    return view || null;
  }
  return null;
}

async function processIncomingUssdResponse(
  store,
  deviceId,
  payload,
  broadcastToUi,
  { isServerless = false, dispatch = null, isWsOnline = () => false } = {}
) {
  const executionId = String(payload?.execution_id || '').trim().slice(0, 96);
  let status = String(payload?.status || '').trim().toLowerCase().slice(0, 32);
  const response = String(payload?.response || '').slice(0, 4000);
  const timestamp = normalizeTimestampMs(payload?.timestamp);

  if (!executionId || !status) return { ok: false, reason: 'INVALID_PAYLOAD', payment: null };
  if (status === 'heartbeat') {
    await store.upsertDevice(deviceId, {});
    return { ok: true, payment: null };
  }

  // Enforce execution existence, device ownership, and non-terminal transition guard
  const transition = await store.updateCommandStatus(executionId, deviceId, status, response);
  if (!transition.ok) {
    return { ok: false, reason: transition.reason, payment: null };
  }

  // Evaluate script success_pattern if specified on success responses
  if (
    (status === 'success' || status === 'success_forced') &&
    transition.successPattern &&
    response
  ) {
    let matched = false;
    try {
      matched = compileSafeRegex(transition.successPattern).test(response);
    } catch {
      matched = response.toLowerCase().includes(transition.successPattern.toLowerCase());
    }
    if (!matched) {
      status = 'failed';
      // Update final stored status directly if store allows reading logs accurately
      if (store.kind === 'file') {
        const hit = store.state.ussd_commands.find((c) => c.execution_id === executionId);
        if (hit) hit.status = 'failed';
        store._persist(true);
      } else if (store.kind === 'postgres') {
        await store.pool.query('UPDATE epa_ussd_commands SET status = $1 WHERE execution_id = $2', ['failed', executionId]);
      } else if (store.kind === 'mongodb') {
        await store.db.collection('ussd_commands').updateOne({ execution_id: executionId }, { $set: { status: 'failed' } });
      }
    }
  }

  await store.logUssdResponse({ execution_id: executionId, device_id: deviceId, status, response, timestamp });

  broadcastToUi({
    type: 'USSD_RESULT',
    device_id: deviceId,
    execution_id: executionId,
    status,
    response,
    timestamp,
  });

  // Statement dials are handled here, not by the generic SMS-style extractor.
  const purpose = transition.payload && transition.payload.purpose;
  if (purpose) {
    const view = await handleStatementResult(store, {
      purpose,
      payload: transition.payload,
      status,
      response,
      deviceId,
      now: timestamp,
      dispatch,
      isWsOnline: Boolean(isWsOnline(deviceId)),
      broadcastToUi,
    });
    return { ok: true, payment: view };
  }

  if (status === 'success' || status === 'success_forced') {
    const methods = await store.listMethods();
    for (const m of methods) {
      const candidate = extractPayment(response, deviceId, m, { source: 'ussd' });
      if (candidate) {
        const saved = await store.savePaymentIfNew(candidate);
        if (saved) {
          broadcastToUi({
            type: 'PAYMENT_DETECTED',
            payment: saved,
            timestamp: Date.now(),
          });
          if (m.webhook_url && saved.status === 'UNUSED' && saved.category !== 'DEBIT') {
            const p = deliverAndRecordPaymentWebhook(store, m.webhook_url, saved, { isServerless }).catch(() => {});
            if (isServerless) await p;
          }
          return { ok: true, payment: saved };
        }
        break;
      }
    }
  }
  return { ok: true, payment: null };
}

function createApp({
  engine = 'node',
  realtime = 'websocket',
  isServerless = false,
  getStore,
  isWsDeviceConnected = () => false,
  dispatchToWsDevice = () => false,
  disconnectWsDevice = () => {},
  broadcastToUi = () => {},
  mountFallbackNotFound = true,
}) {
  const app = express();
  app.disable('x-powered-by');

  const limiter = new SlidingWindowLimiter({ maxBuckets: 5000 });
  const recentTriggerFingerprints = new Map();

  // Security headers (preserve iframe embeddability for live previews)
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
    if (req.path.startsWith('/api/')) {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    } else {
      res.setHeader(
        'Content-Security-Policy',
        "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self' ws: wss: http: https:; font-src 'self' data:; object-src 'none'; base-uri 'self'"
      );
    }
    next();
  });

  // CORS
  app.use((req, res, next) => {
    const allowList = (process.env.CORS_ORIGINS || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const origin = req.headers.origin;
    if (allowList.length === 0) {
      res.setHeader('Access-Control-Allow-Origin', origin || '*');
      if (origin) res.setHeader('Vary', 'Origin');
    } else if (origin && allowList.includes(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
    }
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    res.setHeader(
      'Access-Control-Allow-Headers',
      'Content-Type, Authorization, X-API-Key, X-Device-Token, X-Device-Id, Idempotency-Key'
    );
    if (req.method === 'OPTIONS') return res.status(204).end();
    next();
  });

  app.use(
    express.json({
      limit: '256kb',
      // Keep the exact bytes for HMAC verification of signed device requests.
      verify: (req, _res, buf) => {
        req.rawBody = buf;
      },
    })
  );

  const lastThrottledHit = new Map();
  const SKIP_OK_PATHS = new Set([
    '/api/sync',
    '/api/audit',
    '/api/hits',
    '/api/logs',
    '/api/devices',
    '/api/payments',
    '/api/scripts',
    '/api/methods',
    '/api/credentials',
    '/api/ussd/history',
    '/api/executions',
    '/api/sms',
  ]);

  function shouldRecordHttpHit(fullPath, req, status, body) {
    if (req.method === 'OPTIONS') return false;
    if (fullPath !== '/api' && !fullPath.startsWith('/api/')) return false;
    if (status >= 400) return true;
    if (req.method === 'GET' && SKIP_OK_PATHS.has(fullPath)) return false;
    const now = Date.now();
    if (lastThrottledHit.size > 1000) lastThrottledHit.clear();
    if (req.method === 'GET' && fullPath === '/api/ussd/pending') {
      if (Array.isArray(body) && body.length > 0) return true;
      const key = `poll:${req.deviceId || getClientIp(req)}`;
      if (now - (lastThrottledHit.get(key) || 0) < 60_000) return false;
      lastThrottledHit.set(key, now);
      return true;
    }
    if (req.method === 'GET' && fullPath === '/api/health') {
      const key = `health:${getClientIp(req)}`;
      if (now - (lastThrottledHit.get(key) || 0) < 60_000) return false;
      lastThrottledHit.set(key, now);
      return true;
    }
    return true;
  }

  // Persistent API & device request hit logger (works across serverless cold starts)
  app.use((req, res, next) => {
    const fullPath = req.path || '';
    if (fullPath !== '/api' && !fullPath.startsWith('/api/')) return next();
    const startedAt = Date.now();
    const origJson = res.json.bind(res);
    let logged = false;

    const persistHit = async (status, body) => {
      const durationMs = Math.max(0, Date.now() - startedAt);
      const isDevicePath =
        fullPath.startsWith('/api/device/') ||
        fullPath === '/api/ussd/pending' ||
        fullPath === '/api/ussd/response';
      const headerDevId = sanitizeDeviceId(req.headers['x-device-id'] || '');
      const actor = req.deviceId || req.user?.sub || headerDevId || 'anon';
      const role = req.user?.role || (req.deviceId || isDevicePath ? 'device' : 'public');
      const errCode =
        status >= 400 && body && typeof body === 'object' && typeof body.error === 'string'
          ? body.error
          : '';
      const extra =
        fullPath === '/api/ussd/pending' && Array.isArray(body) && body.length > 0
          ? `${body.length} cmd${body.length === 1 ? '' : 's'}`
          : fullPath === '/api/device/sms' && body && typeof body.inserted === 'number'
          ? `+${body.inserted} sms`
          : '';
      const detail = [`${status}`, `${durationMs}ms`, errCode, extra].filter(Boolean).join(' · ');
      const target = `${req.method} ${fullPath}`;
      const ip = getClientIp(req);

      if (process.env.NODE_ENV !== 'test') {
        const line = `[EPA HTTP] ${target} ${detail} actor=${actor}`;
        if (status >= 500) console.error(line);
        else if (status >= 400) console.warn(line);
        else if (process.env.VERCEL_ENV || process.env.EPA_LOG_HTTP === '1') console.info(line);
      }

      if (getConfiguredStorageKind({ isServerless }) === 'unconfigured') return;
      try {
        const store = await getStore();
        if (!store || typeof store.addAuditLog !== 'function') return;
        const entry = await store.addAuditLog({
          actor,
          role,
          action: status >= 400 ? 'http.error' : 'http.hit',
          target,
          detail,
          ip,
        });
        broadcastToUi({ type: 'API_HIT', hit: entry, timestamp: entry.timestamp });
      } catch {
        // Never fail API response due to hit logging
      }
    };

    res.json = (body) => {
      if (logged) return origJson(body);
      logged = true;
      const status = res.statusCode || 200;
      if (!shouldRecordHttpHit(fullPath, req, status, body)) {
        return origJson(body);
      }
      if (isServerless && getConfiguredStorageKind({ isServerless }) !== 'unconfigured') {
        let timer;
        const guard = new Promise((resolve) => {
          timer = setTimeout(resolve, 400);
          if (typeof timer.unref === 'function') timer.unref();
        });
        Promise.race([persistHit(status, body), guard]).finally(() => {
          clearTimeout(timer);
          if (!res.headersSent) origJson(body);
        });
        return res;
      }
      persistHit(status, body).catch(() => {});
      return origJson(body);
    };
    next();
  });

  const loginLimit = createRateLimitMiddleware(limiter, { scope: 'login', limit: 15, windowMs: 60_000 });
  const verifyLimit = createRateLimitMiddleware(limiter, { scope: 'verify', limit: 60, windowMs: 60_000 });
  const triggerLimit = createRateLimitMiddleware(limiter, { scope: 'trigger', limit: 40, windowMs: 60_000 });
  const deviceLimit = createRateLimitMiddleware(limiter, {
    scope: 'device',
    limit: 180,
    windowMs: 60_000,
    keyFn: (req) => req.deviceId || getClientIp(req),
  });

  const withStore = (handler) => async (req, res, next) => {
    try {
      const store = await getStore();
      await handler(req, res, store);
    } catch (err) {
      if (err && err.code === 'STORAGE_NOT_CONFIGURED') {
        return res.status(503).json({
          error: 'STORAGE_NOT_CONFIGURED',
          message: err.message,
        });
      }
      next(err);
    }
  };

  function audit(store, req, action, target = '', detail = '') {
    if (!store || typeof store.addAuditLog !== 'function') return;
    store
      .addAuditLog({
        actor: req.user?.sub || req.deviceId || 'anon',
        role: req.user?.role || (req.deviceId ? 'device' : 'public'),
        action,
        target,
        detail,
        ip: getClientIp(req),
      })
      .catch(() => {});
  }

  function credentialsSnapshot() {
    const cfg = getAuthConfig();
    return {
      apiKey: cfg.apiKey || null,
      apiKeyConfigured: Boolean(cfg.apiKey),
      webhookSigningConfigured: Boolean(cfg.webhookSecret),
      deviceAuthConfigured: cfg.deviceAuthConfigured,
      alertWebhookConfigured: Boolean((process.env.ALERT_WEBHOOK_URL || '').trim()),
    };
  }

  // ---- Public (minimal metadata — never advertises default passwords or raw env gaps) ----
  app.get('/api/health', (req, res) => {
    const cfg = getAuthConfig();
    const storageKind = getConfiguredStorageKind({ isServerless });
    const ok = cfg.configured && storageKind !== 'unconfigured';
    res.json({
      ok,
      engine,
      version: ENGINE_VERSION,
      realtime,
      storage: storageKind,
      auth_configured: cfg.configured,
      device_auth_configured: cfg.deviceAuthConfigured,
      timestamp: Date.now(),
    });
  });

  app.post('/api/login', loginLimit, (req, res) => {
    const cfg = getAuthConfig();
    if (!cfg.configured) {
      return res.status(503).json({
        error: 'AUTH_NOT_CONFIGURED',
        message: 'Server authentication environment variables are not configured.',
      });
    }
    const username = String(req.body?.username || '').trim().toLowerCase();
    const password = String(req.body?.password || '');
    if (
      username &&
      password &&
      safeEqual(username, cfg.adminUsername.toLowerCase()) &&
      safeEqual(password, cfg.adminPassword)
    ) {
      const ttl = 7 * 24 * 60 * 60;
      const token = signJwt({ sub: cfg.adminUsername }, cfg.jwtSecret, ttl);
      getStore()
        .then((store) =>
          store.addAuditLog({
            actor: cfg.adminUsername,
            role: 'admin',
            action: 'admin.login',
            target: cfg.adminUsername,
            ip: getClientIp(req),
          })
        )
        .catch(() => {});
      return res.json({ token, username: cfg.adminUsername, expires_in: ttl });
    }
    return res.status(401).json({
      error: 'INVALID_CREDENTIALS',
      message: 'Invalid username or password.',
    });
  });

  // ---- Device HTTP Protocol (Vercel serverless + fallback) ----
  app.get(
    '/api/device/ping',
    authenticateDevice,
    deviceLimit,
    withStore(async (req, res, store) => {
      res.json({
        ok: true,
        device_id: req.deviceId,
        engine,
        version: ENGINE_VERSION,
        realtime,
        storage: store.kind,
        server_time: Date.now(),
      });
    })
  );

  app.post(
    '/api/device/heartbeat',
    authenticateDevice,
    deviceLimit,
    withStore(async (req, res, store) => {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const wsOn = Boolean(isWsDeviceConnected(req.deviceId));
      await store.upsertDevice(req.deviceId, {
        ...body,
        transport: wsOn ? 'websocket' : 'http',
      });
      const [device, config, actions] = await Promise.all([
        store.getDevice(req.deviceId, isWsDeviceConnected),
        store.getDeviceConfig(req.deviceId),
        store.drainDeviceActions(req.deviceId),
      ]);
      const now = Date.now();
      broadcastToUi({
        type: 'DEVICE_STATUS',
        device_id: req.deviceId,
        status: device.status,
        device,
        timestamp: now,
      });

      const alertTasks = evaluateTelemetryAlerts(req.deviceId, device, { isServerless });
      if (alertTasks.length > 0 && isServerless) {
        await Promise.allSettled(alertTasks);
      }

      const clientCfgVer = Number(body.config_version ?? req.query.config_version ?? 0);
      const needsConfig = !Number.isFinite(clientCfgVer) || clientCfgVer < config.version;

      res.json({
        ok: true,
        device_id: req.deviceId,
        server_time: now,
        config_version: config.version,
        config: needsConfig ? config : undefined,
        actions,
      });
    })
  );

  app.get(
    '/api/ussd/pending',
    authenticateDevice,
    deviceLimit,
    withStore(async (req, res, store) => {
      const wsOn = Boolean(isWsDeviceConnected(req.deviceId));
      await store.upsertDevice(req.deviceId, { transport: wsOn ? 'websocket' : 'http' });
      if (typeof store.drainCancelActions === 'function') {
        const urgent = await store.drainCancelActions(req.deviceId);
        if (urgent.length > 0) {
          const actionsHeader = Array.from(new Set(urgent.map((a) => a.action))).join(',');
          res.setHeader('X-EPA-Action', actionsHeader);
        }
      }
      const config = await store.getDeviceConfig(req.deviceId);
      if (config.paused) {
        return res.json([]);
      }
      const tasks = await store.claimPendingCommands(req.deviceId, 5);
      res.json(tasks);
    })
  );

  app.post(
    '/api/ussd/response',
    authenticateDevice,
    deviceLimit,
    withStore(async (req, res, store) => {
      const executionId = String(req.body?.execution_id || '').trim();
      const status = String(req.body?.status || '').trim();
      if (!executionId || !status) {
        return res.status(400).json({
          error: 'INVALID_PAYLOAD',
          message: 'execution_id and status are required.',
        });
      }
      await store.upsertDevice(req.deviceId, {});
      const out = await processIncomingUssdResponse(
        store,
        req.deviceId,
        req.body,
        broadcastToUi,
        { isServerless, dispatch: dispatchToWsDevice, isWsOnline: isWsDeviceConnected }
      );
      if (!out.ok) {
        if (out.reason === 'DEVICE_MISMATCH') {
          return res.status(403).json({
            error: 'FORBIDDEN',
            message: 'Execution belongs to a different device.',
          });
        }
        if (out.reason === 'NOT_FOUND') {
          return res.status(404).json({
            error: 'NOT_FOUND',
            message: 'Unknown execution_id.',
          });
        }
        if (out.reason === 'ALREADY_TERMINAL') {
          return res.json({ success: true, ignored: true, reason: 'already_terminal', payment_extracted: false, payment_id: null });
        }
      }
      res.json({
        success: true,
        payment_extracted: Boolean(out.payment),
        payment_id: out.payment ? out.payment.internal_id : null,
      });
    })
  );

  app.post(
    '/api/device/sms',
    authenticateDevice,
    verifyDeviceSignatureMiddleware,
    deviceLimit,
    withStore(async (req, res, store) => {
      const list = Array.isArray(req.body?.messages) ? req.body.messages : [req.body];
      if (list.length > 100) {
        return res.status(400).json({ error: 'BATCH_TOO_LARGE', message: 'Max 100 SMS per request.' });
      }
      await store.upsertDevice(req.deviceId, {});
      const backfill = Boolean(req.body?.backfill);
      const stats = await processIncomingSms(store, req.deviceId, list, broadcastToUi, {
        isServerless,
        backfill,
      });
      res.json({
        success: true,
        inserted: stats.inserted,
        duplicates: stats.duplicates,
        payments_extracted: stats.paymentsExtracted,
      });
    })
  );

  // Reconcile: which of these SMS does the server NOT have? The device re-queues those.
  app.post(
    '/api/device/sms/reconcile',
    authenticateDevice,
    verifyDeviceSignatureMiddleware,
    deviceLimit,
    withStore(async (req, res, store) => {
      const list = Array.isArray(req.body?.messages) ? req.body.messages : [];
      if (list.length > 200) {
        return res.status(400).json({ error: 'BATCH_TOO_LARGE', message: 'Max 200 SMS per reconcile.' });
      }
      const missing = [];
      for (let i = 0; i < list.length; i += 1) {
        const raw = list[i];
        const body = String(raw?.body || '').trim().slice(0, 2000);
        if (!body) continue; // empty messages are never stored, so never reported missing
        const sender = String(raw?.sender || 'Unknown').trim().slice(0, 64) || 'Unknown';
        const key = smsDedupKeyFor(req.deviceId, sender, body, normalizeTimestampMs(raw?.timestamp));
        if (!(await store.hasSmsDedupKey(key))) missing.push(i);
      }
      res.json({ success: true, checked: list.length, missing });
    })
  );

  app.post(
    '/api/device/logs',
    authenticateDevice,
    deviceLimit,
    withStore(async (req, res, store) => {
      const now = Date.now();
      const raw = Array.isArray(req.body?.messages)
        ? req.body.messages
        : req.body?.message
        ? [{ message: req.body.message, timestamp: req.body.timestamp || now }]
        : [];
      if (raw.length > 100) {
        return res.status(400).json({ error: 'BATCH_TOO_LARGE', message: 'Max 100 log lines per request.' });
      }
      const lines = raw
        .map((item) =>
          typeof item === 'string'
            ? { message: item.slice(0, 2000), timestamp: now }
            : { message: String(item?.message || '').slice(0, 2000), timestamp: item?.timestamp || now }
        )
        .filter((l) => l.message);
      for (const l of lines) {
        broadcastToUi({
          type: 'DEVICE_LOG',
          device_id: req.deviceId,
          message: l.message,
          timestamp: normalizeTimestampMs(l.timestamp),
        });
      }
      const count = await store.addDeviceLogs(req.deviceId, lines);
      res.json({ success: true, count });
    })
  );

  // ---- Admin-Only Snapshot, Inbox & Audit ----
  app.get(
    '/api/sync',
    authenticateAdmin,
    withStore(async (req, res, store) => {
      await store.expireStaleCommands();
      const [
        devices,
        payments,
        scripts,
        methods,
        ussdLogs,
        smsLogs,
        smsTotal,
        deviceLogs,
        auditLogs,
        activeCommands,
      ] = await Promise.all([
        store.listDevices(isWsDeviceConnected),
        store.listPayments({ limit: 200 }),
        store.listScripts(),
        store.listMethods(),
        store.listUssdHistory(200),
        store.listSms(200),
        typeof store.countSms === 'function' ? store.countSms({}) : Promise.resolve(null),
        store.listDeviceLogs(200),
        typeof store.listAuditLogs === 'function' ? store.listAuditLogs(120) : Promise.resolve([]),
        typeof store.listActiveCommands === 'function'
          ? store.listActiveCommands(null, 50)
          : Promise.resolve([]),
      ]);
      checkStaleDeviceHeartbeats(devices, { isServerless });
      res.json({
        server_time: Date.now(),
        engine,
        version: ENGINE_VERSION,
        node_version: process.version,
        realtime,
        storage: store.kind,
        devices,
        payments,
        scripts,
        methods,
        ussd_logs: ussdLogs,
        active_commands: activeCommands,
        sms_logs: smsLogs,
        sms_total: smsTotal != null ? smsTotal : smsLogs.length,
        device_logs: deviceLogs,
        audit_logs: auditLogs,
        credentials: credentialsSnapshot(),
      });
    })
  );

  app.get(
    '/api/devices',
    authenticateMerchantOrAdmin,
    withStore(async (req, res, store) => {
      const devices = await store.listDevices(isWsDeviceConnected);
      const sims = {};
      for (const d of devices) sims[d.device_id] = d.sims;
      res.json({ devices, sims });
    })
  );

  app.delete(
    '/api/devices/:id',
    authenticateAdmin,
    withStore(async (req, res, store) => {
      const deviceId = sanitizeDeviceId(req.params.id);
      if (!deviceId) return res.status(400).json({ error: 'INVALID_DEVICE_ID' });
      const deleted = await store.deleteDevice(deviceId);
      // Close any live WebSocket so removed device does not immediately re-appear
      disconnectWsDevice(deviceId);
      if (!deleted) return res.status(404).json({ error: 'NOT_FOUND', message: 'Device not found.' });
      audit(store, req, 'device.delete', deviceId);
      broadcastToUi({ type: 'DEVICE_REMOVED', device_id: deviceId, timestamp: Date.now() });
      res.json({ deleted: true, device_id: deviceId });
    })
  );

  // ---- Remote Device Configuration & Remote Actions ----
  app.get(
    '/api/devices/:id/config',
    authenticateAdminOrDevice,
    withStore(async (req, res, store) => {
      const deviceId = sanitizeDeviceId(req.params.id);
      if (!deviceId) return res.status(400).json({ error: 'INVALID_DEVICE_ID' });
      const config = await store.getDeviceConfig(deviceId);
      res.json({ device_id: deviceId, config });
    })
  );

  app.put(
    '/api/devices/:id/config',
    authenticateAdmin,
    withStore(async (req, res, store) => {
      const deviceId = sanitizeDeviceId(req.params.id);
      if (!deviceId) return res.status(400).json({ error: 'INVALID_DEVICE_ID' });
      const patch = req.body && typeof req.body === 'object' ? req.body : {};
      const config = await store.setDeviceConfig(deviceId, patch);
      audit(store, req, 'device.config', deviceId, `v${config.version} paused=${config.paused}`);
      const pushed = Boolean(
        isWsDeviceConnected(deviceId) &&
          dispatchToWsDevice(deviceId, JSON.stringify({ type: 'CONFIG_UPDATE', config }))
      );
      broadcastToUi({
        type: 'DEVICE_CONFIG_UPDATED',
        device_id: deviceId,
        config,
        pushed,
        timestamp: Date.now(),
      });
      res.json({
        ok: true,
        device_id: deviceId,
        config,
        delivery: pushed ? 'websocket' : 'next_heartbeat',
      });
    })
  );

  app.post(
    '/api/devices/:id/actions',
    authenticateAdmin,
    withStore(async (req, res, store) => {
      const deviceId = sanitizeDeviceId(req.params.id);
      const action = String(req.body?.action || '').trim().toLowerCase();
      if (!deviceId) return res.status(400).json({ error: 'INVALID_DEVICE_ID' });
      if (!ALLOWED_DEVICE_ACTIONS.has(action)) {
        return res.status(400).json({
          error: 'INVALID_ACTION',
          message: `Allowed actions: ${Array.from(ALLOWED_DEVICE_ACTIONS).join(', ')}`,
        });
      }
      audit(store, req, 'device.action', deviceId, action);
      const pushed = Boolean(
        isWsDeviceConnected(deviceId) &&
          dispatchToWsDevice(
            deviceId,
            JSON.stringify({ type: 'DEVICE_ACTION', action, timestamp: Date.now() })
          )
      );
      if (pushed) {
        return res.json({ ok: true, device_id: deviceId, action, delivery: 'websocket' });
      }
      const queued = await store.enqueueDeviceAction(deviceId, action);
      return res.status(202).json({
        ok: true,
        device_id: deviceId,
        action,
        action_id: queued.id,
        delivery: 'next_heartbeat',
      });
    })
  );

  app.get(
    '/api/sms',
    authenticateAdmin,
    withStore(async (req, res, store) => {
      const limit = clampInt(req.query.limit, 100, 1, 500);
      const offset = clampInt(req.query.offset, 0, 0, 100_000);
      const deviceId = String(req.query.device_id || '').trim().slice(0, 80);
      const sender = String(req.query.sender || '').trim().slice(0, 64);
      const q = String(req.query.q || '').trim().slice(0, 120);
      const payParam = String(req.query.payment || '').trim().toLowerCase();
      const isPayment =
        payParam === '1' || payParam === 'true'
          ? true
          : payParam === '0' || payParam === 'false'
          ? false
          : null;
      const filterOpts = { limit, offset, deviceId, sender, q, isPayment };
      const paged = req.query.paged === '1' || req.query.paged === 'true';
      if (paged) {
        const [items, total] = await Promise.all([
          store.listSms(filterOpts),
          typeof store.countSms === 'function' ? store.countSms(filterOpts) : Promise.resolve(0),
        ]);
        return res.json({ items, total, limit, offset });
      }
      res.json(await store.listSms(filterOpts));
    })
  );

  app.delete(
    '/api/sms/:id',
    authenticateAdmin,
    withStore(async (req, res, store) => {
      const id = String(req.params.id || '').trim().slice(0, 96);
      if (!id) return res.status(400).json({ error: 'INVALID_ID', message: 'SMS id required.' });
      const ok = await store.deleteSms(id);
      if (!ok) return res.status(404).json({ error: 'NOT_FOUND', message: 'SMS not found.' });
      broadcastToUi({ type: 'SMS_DELETED', id, timestamp: Date.now() });
      res.json({ success: true, deleted: true, id });
    })
  );

  app.get(
    '/api/device/logs',
    authenticateAdmin,
    withStore(async (req, res, store) => {
      const limit = clampInt(req.query.limit, 200, 1, 500);
      res.json(await store.listDeviceLogs(limit));
    })
  );

  app.get(
    '/api/audit',
    authenticateAdmin,
    withStore(async (req, res, store) => {
      const limit = clampInt(req.query.limit, 100, 1, 500);
      res.json(await store.listAuditLogs(limit));
    })
  );

  app.get(
    '/api/hits',
    authenticateAdmin,
    withStore(async (req, res, store) => {
      const limit = clampInt(req.query.limit, 120, 1, 500);
      const scope = String(req.query.scope || 'all').toLowerCase();
      const rows = await store.listAuditLogs(Math.min(500, limit * 2));
      const filtered = rows.filter((r) => {
        if (r.action !== 'http.hit' && r.action !== 'http.error') return false;
        if (scope === 'errors') return r.action === 'http.error';
        if (scope === 'device') {
          return (
            r.role === 'device' ||
            String(r.target || '').includes('/api/device/') ||
            String(r.target || '').includes('/api/ussd/pending') ||
            String(r.target || '').includes('/api/ussd/response')
          );
        }
        return true;
      });
      res.json(filtered.slice(0, limit));
    })
  );

  // ---- Payments (Server-Side Search/Pagination, Formula-Safe CSV, Manual Override, Webhook Retry) ----
  app.get(
    '/api/payments/export.csv',
    authenticateAdmin,
    withStore(async (req, res, store) => {
      const rows = await store.listPayments({
        status: req.query.status || '',
        method: req.query.method || '',
        q: req.query.q || '',
        limit: 5000,
        offset: 0,
      });
      const header = [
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
      const lines = [header.join(',')];
      for (const p of rows) {
        lines.push(
          [
            p.timestamp ? new Date(p.timestamp).toISOString() : '',
            p.method,
            p.category,
            p.status,
            p.amount,
            p.trx_id || '',
            p.sender || '',
            p.sms_sender || '',
            p.sim_slot !== null && p.sim_slot !== undefined ? `SIM ${p.sim_slot + 1}` : '',
            p.device_id || '',
            p.claimed_reference || '',
            p.webhook_status || '',
          ]
            .map(csvEscapeCell)
            .join(',')
        );
      }
      const dateStr = new Date().toISOString().slice(0, 10);
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="epa-payments-${dateStr}.csv"`);
      res.send(lines.join('\n'));
    })
  );

  app.get(
    '/api/payments',
    authenticateMerchantOrAdmin,
    withStore(async (req, res, store) => {
      const limit = clampInt(req.query.limit, 200, 1, 500);
      const offset = clampInt(req.query.offset, 0, 0, 100_000);
      const rows = await store.listPayments({
        status: req.query.status || '',
        method: req.query.method || '',
        q: req.query.q || '',
        limit,
        offset,
      });
      if (req.user?.role === 'api') {
        return res.json(rows.map(({ raw_log, ...safe }) => safe));
      }
      return res.json(rows);
    })
  );

  app.patch(
    '/api/payments/:id',
    authenticateAdmin,
    withStore(async (req, res, store) => {
      const result = await store.updatePaymentStatus(req.params.id, {
        status: req.body?.status,
        note: req.body?.note,
      });
      if (!result.ok) {
        return res.status(result.status).json({
          error: result.error,
          message:
            result.error === 'NOT_FOUND'
              ? 'Payment not found.'
              : 'Allowed statuses: UNUSED, CLAIMED, VOID, REFUNDED.',
        });
      }
      audit(store, req, 'payment.status', req.params.id, `${result.payment.status} ${result.payment.note || ''}`.trim());
      broadcastToUi({ type: 'PAYMENT_DETECTED', payment: result.payment, timestamp: Date.now() });
      res.json({ ok: true, payment: result.payment });
    })
  );

  app.post(
    '/api/payments/:id/retry-webhook',
    authenticateAdmin,
    withStore(async (req, res, store) => {
      const payment = await store.getPaymentById(req.params.id);
      if (!payment) return res.status(404).json({ error: 'NOT_FOUND', message: 'Payment not found.' });
      const methods = await store.listMethods();
      const method = methods.find((m) => m.identifier === payment.method);
      if (!method || !method.webhook_url) {
        return res.status(400).json({ error: 'NO_WEBHOOK', message: 'No webhook URL configured for this method.' });
      }
      const outcome = await deliverAndRecordPaymentWebhook(store, method.webhook_url, payment, { isServerless });
      const updated = (await store.getPaymentById(payment.internal_id)) || payment;
      audit(store, req, 'payment.retry_webhook', payment.internal_id, outcome.delivered ? 'delivered' : outcome.error || 'failed');
      broadcastToUi({ type: 'PAYMENT_DETECTED', payment: updated, timestamp: Date.now() });
      res.status(outcome.delivered ? 200 : 502).json({
        ok: outcome.delivered,
        ...outcome,
        payment: updated,
      });
    })
  );

  // Returns { status, body } when the statement dial was started or refused, or null when the
  // fallback does not apply. Only a device that is online, unpaused and has the PIN saved can dial.
  async function startVerifyStatementFallback(store, req, { deviceId, trxId, senderSuffix, requiredMinor, orderId }) {
    if (!deviceId) return null;
    const pinRow = await store.getSecret(BKASH_PIN_NAME);
    if (!pinRow || !pinRow.blob) {
      return { status: 412, body: { status: 'FAILED', error: 'PIN_NOT_SET', message: 'Save the bKash PIN in Setup > API > Secrets first.' } };
    }
    const devCfg = await store.getDeviceConfig(deviceId);
    if (devCfg.paused) {
      return { status: 409, body: { status: 'FAILED', error: 'DEVICE_PAUSED', message: `Device "${deviceId}" is paused.` } };
    }
    const wsOnline = Boolean(isWsDeviceConnected(deviceId));
    const devView = await store.getDevice(deviceId, isWsDeviceConnected);
    if (!wsOnline && devView?.status !== 'online') {
      return { status: 503, body: { status: 'FAILED', error: 'DEVICE_OFFLINE', message: `Device "${deviceId}" is offline.` } };
    }

    // Per-order idempotency: one statement dial per order/payment per window.
    const idemKey = `verify-statement:${deviceId}:${trxId || '-'}:${senderSuffix || '-'}:${requiredMinor}:${orderId || '-'}`;
    const fp = crypto.createHash('sha256').update(idemKey).digest('hex');
    const reservation = await store.reserveIdempotencyKey(idemKey, fp, VERIFY_STATEMENT_KEY_TTL_MS);
    if (reservation.state === 'replay' && reservation.response) {
      return { status: 202, body: reservation.response };
    }
    if (reservation.state !== 'acquired') {
      return { status: 202, body: { status: 'PENDING', message: 'A statement check for this payment is already running.', retry_after_sec: 20 } };
    }

    // Per-phone rate limit, checked only after the order key is reserved.
    const rate = limiter.check(`statement-dial:${deviceId}`, STATEMENT_DIAL_LIMIT_PER_MIN, 60_000);
    if (!rate.allowed) {
      await store.releaseIdempotencyKey(idemKey);
      return { status: 429, body: { status: 'FAILED', error: 'RATE_LIMITED', message: 'Too many statement checks for this phone.', retry_after_sec: rate.retryAfterSec } };
    }

    let executionId;
    try {
      executionId = await enqueueStatementDial(store, {
        deviceId,
        purpose: 'statement_list',
        pin: pinRow.blob,
        attempt: 1,
        requiredMinor,
        dispatch: dispatchToWsDevice,
        isWsOnline: wsOnline,
        match: { trx_id: trxId || null, sender_suffix: senderSuffix || null, order_id: orderId || null },
      });
    } catch (err) {
      await store.releaseIdempotencyKey(idemKey);
      throw err;
    }
    const body = {
      status: 'PENDING',
      message: 'No SMS payment found. Checking the phone statement. Call verify again in about 20 seconds.',
      execution_id: executionId,
      result_url: `/api/statement/result/${executionId}`,
      retry_after_sec: 20,
    };
    await store.completeIdempotencyKey(idemKey, fp, body, VERIFY_STATEMENT_KEY_TTL_MS);
    audit(store, req, 'payment.verify_statement', deviceId, `${(requiredMinor / 100).toFixed(2)} ref=${orderId || '-'} [${executionId}]`);
    return { status: 202, body };
  }

  app.post(
    '/api/verify',
    authenticateMerchantOrAdmin,
    verifyLimit,
    withStore(async (req, res, store) => {
      const trxId = String(req.body?.trx_id || '').trim();
      const senderSuffix = String(req.body?.sender_suffix || '').trim();
      const method = String(req.body?.method || '').trim().toLowerCase();
      const orderId = String(req.body?.order_id || req.body?.reference || '').trim().slice(0, 128);
      const exactAmount = req.body?.exact_amount === true;

      if (!trxId && !senderSuffix) {
        return res.status(400).json({
          status: 'FAILED',
          error: 'REJECT_AMBIGUOUS',
          message: 'Provide trx_id or sender_suffix to verify a payment.',
        });
      }
      if (!trxId && senderSuffix.length < 4) {
        return res.status(400).json({
          status: 'FAILED',
          error: 'INVALID_SENDER_SUFFIX',
          message: 'sender_suffix must be at least 4 characters when trx_id is omitted.',
        });
      }
      const requiredMinor = parseAmountToMinor(req.body?.amount);
      if (requiredMinor === null) {
        return res.status(400).json({
          status: 'FAILED',
          error: 'INVALID_AMOUNT',
          message: 'Amount must be a positive number with up to 2 decimal places (e.g. "500.00").',
        });
      }
      const result = await store.verifyAndClaimPayment({
        trxId,
        senderSuffix,
        method,
        orderId,
        exactAmount,
        requiredMinor,
      });
      if (!result.ok && result.error === 'REJECT_NOT_FOUND' && method === 'bkash' && req.body?.device_id) {
        // No SMS-based payment matched. Ask the named phone to check its bKash statement.
        const fallback = await startVerifyStatementFallback(store, req, {
          deviceId: sanitizeDeviceId(String(req.body.device_id)),
          trxId,
          senderSuffix,
          requiredMinor,
          orderId,
        });
        if (fallback) {
          return res.status(fallback.status).json(fallback.body);
        }
      }
      if (!result.ok) {
        return res.status(result.status).json({
          status: 'FAILED',
          error: result.error,
          message: result.message,
        });
      }
      if (!result.replayed) {
        audit(store, req, 'payment.verify', result.payment.internal_id, `${result.payment.amount} ref=${orderId || '-'}`);
        broadcastToUi({
          type: 'PAYMENT_DETECTED',
          payment: result.payment,
          timestamp: Date.now(),
        });
      } else {
        res.setHeader('X-Idempotent-Replay', 'true');
      }
      const paymentOut =
        req.user?.role === 'api'
          ? (({ raw_log, ...safe }) => safe)(result.payment)
          : result.payment;
      return res.json({
        status: 'SUCCESS',
        replayed: Boolean(result.replayed),
        overpaid_minor: result.overpaidMinor || 0,
        payment: paymentOut,
      });
    })
  );

  // ---- Payment Methods / Extraction Rules (Admin JWT only) ----
  app.get(
    '/api/methods',
    authenticateAdmin,
    withStore(async (req, res, store) => {
      res.json(await store.listMethods());
    })
  );

  app.post('/api/methods/test', authenticateAdmin, (req, res) => {
    const rawText = String(req.body?.raw_text || '').slice(0, MAX_TEST_TEXT_LENGTH);
    const extractors = Array.isArray(req.body?.extractors) ? req.body.extractors : [];
    const smsSender = String(req.body?.sms_sender || '').trim().slice(0, 64);
    const allowedSenders = normalizeAllowedSenders(req.body?.allowed_senders);
    res.json(testExtractors(rawText, extractors, { smsSender, allowedSenders }));
  });

  app.post(
    '/api/methods',
    authenticateAdmin,
    withStore(async (req, res, store) => {
      const name = String(req.body?.name || '').trim().slice(0, 64);
      const identifier = String(req.body?.identifier || '').trim().toLowerCase();
      const webhookUrl = String(req.body?.webhook_url || '').trim();
      const allowedSenders = normalizeAllowedSenders(req.body?.allowed_senders);
      const active = req.body?.active !== false;

      if (!name) return res.status(400).json({ error: 'INVALID_NAME', message: 'Method name is required.' });
      if (!/^[a-z0-9][a-z0-9_-]{0,47}$/.test(identifier)) {
        return res.status(400).json({
          error: 'INVALID_IDENTIFIER',
          message: 'identifier must be lowercase alphanumeric with _ or -.',
        });
      }
      if (webhookUrl && !isValidWebhookUrl(webhookUrl)) {
        return res.status(400).json({
          error: 'INVALID_WEBHOOK_URL',
          message: 'webhook_url must be a public http:// or https:// URL without embedded credentials.',
        });
      }
      const checked = validateExtractors(req.body?.extractors);
      if (!checked.ok) {
        return res.status(400).json({ error: 'INVALID_EXTRACTORS', message: checked.error });
      }
      const saved = await store.saveMethod({
        name,
        identifier,
        allowed_senders: allowedSenders,
        webhook_url: webhookUrl,
        active,
        extractors: checked.extractors,
      });
      audit(store, req, 'method.save', identifier, `senders=${allowedSenders.join(',') || '*'}`);
      res.json(saved);
    })
  );

  app.delete(
    '/api/methods/:identifier',
    authenticateAdmin,
    withStore(async (req, res, store) => {
      const ident = String(req.params.identifier || '').trim().toLowerCase();
      const ok = await store.deleteMethod(ident);
      if (!ok) return res.status(404).json({ error: 'NOT_FOUND', message: 'Payment method not found.' });
      audit(store, req, 'method.delete', ident);
      res.json({ deleted: true, identifier: ident });
    })
  );

  // ---- Scripts ----
  app.get(
    '/api/scripts',
    authenticateMerchantOrAdmin,
    withStore(async (req, res, store) => {
      res.json(await store.listScripts());
    })
  );

  app.post(
    '/api/scripts',
    authenticateAdmin,
    withStore(async (req, res, store) => {
      const name = String(req.body?.name || '').trim().slice(0, 80);
      const ussdCode = String(req.body?.ussd_code || '').trim().slice(0, 48);
      const rawSteps = Array.isArray(req.body?.steps) ? req.body.steps : [];
      if (rawSteps.length > 15) {
        return res.status(400).json({ error: 'TOO_MANY_STEPS', message: 'Max 15 interactive steps per script.' });
      }
      const steps = rawSteps.map((s) => String(s ?? '').trim().slice(0, 128)).filter(Boolean);
      const successPattern = String(req.body?.success_pattern || '').trim().slice(0, 128);
      if (successPattern) {
        try {
          compileSafeRegex(successPattern);
        } catch (err) {
          return res.status(400).json({ error: 'INVALID_SUCCESS_PATTERN', message: err.message });
        }
      }
      if (!name || !ussdCode) {
        return res.status(400).json({ error: 'INVALID_SCRIPT', message: 'name and ussd_code are required.' });
      }
      const { script, created } = await store.saveScript({
        id: req.body?.id,
        _id: req.body?._id,
        name,
        ussd_code: ussdCode,
        steps,
        success_pattern: successPattern,
      });
      audit(store, req, created ? 'script.create' : 'script.update', script.id, name);
      res.status(created ? 201 : 200).json(script);
    })
  );

  app.delete(
    '/api/scripts/:id',
    authenticateAdmin,
    withStore(async (req, res, store) => {
      const ok = await store.deleteScript(String(req.params.id || '').trim());
      if (!ok) return res.status(404).json({ error: 'NOT_FOUND', message: 'Script not found.' });
      audit(store, req, 'script.delete', req.params.id);
      res.json({ deleted: true, id: req.params.id });
    })
  );

  // ---- Trigger USSD (Atomic Idempotency-Key reservation, PIN redaction, DB-before-WS) ----
  app.post(
    '/api/trigger',
    authenticateMerchantOrAdmin,
    triggerLimit,
    withStore(async (req, res, store) => {
      const idempKey = String(
        req.headers['idempotency-key'] || req.body?.idempotency_key || ''
      )
        .trim()
        .slice(0, 128);

      const deviceId = sanitizeDeviceId(req.body?.device_id || req.body?.device || '');
      if (!deviceId) {
        return res.status(400).json({ error: 'MISSING_DEVICE_ID', message: 'device_id is required.' });
      }

      let finalCode = String(req.body?.ussd_code || '').trim();
      let rawSteps = Array.isArray(req.body?.steps)
        ? req.body.steps.map((s) => String(s ?? '').trim()).filter(Boolean)
        : [];
      let successPattern = String(req.body?.success_pattern || '').trim().slice(0, 128);

      const scriptId = String(req.body?.script_id || '').trim();
      if (scriptId) {
        const script = await store.getScript(scriptId);
        if (!script) {
          return res.status(404).json({ error: 'SCRIPT_NOT_FOUND', message: `Script "${scriptId}" not found.` });
        }
        finalCode = script.ussd_code;
        rawSteps = script.steps.slice();
        if (!successPattern && script.success_pattern) successPattern = script.success_pattern;
      }

      if (rawSteps.length > 15) {
        return res.status(400).json({ error: 'TOO_MANY_STEPS', message: 'Maximum 15 interactive steps allowed.' });
      }

      // Detect sensitive step indices (e.g. {{PIN}}, {{OTP}}, {{PASSWORD}}) before substitution
      const sensitiveSet = new Set();
      if (Array.isArray(req.body?.sensitive_indices)) {
        for (const i of req.body.sensitive_indices) {
          const n = Number(i);
          if (Number.isInteger(n) && n >= 0 && n < rawSteps.length) sensitiveSet.add(n);
        }
      }
      rawSteps.forEach((st, idx) => {
        for (const m of st.matchAll(/\{\{([^}]+)\}\}/g)) {
          if (isSensitiveVarName(m[1])) sensitiveSet.add(idx);
        }
      });

      let finalSteps = rawSteps.slice();
      let maskedCode = finalCode;
      const vars = req.body?.variables;
      if (vars && typeof vars === 'object') {
        for (const [k, v] of Object.entries(vars)) {
          const placeholder = `{{${k}}}`;
          const val = String(v ?? '').trim();
          const sensitive = isSensitiveVarName(k);
          finalCode = finalCode.split(placeholder).join(val);
          maskedCode = maskedCode.split(placeholder).join(sensitive ? '••••' : val);
          finalSteps = finalSteps.map((st, idx) => {
            if (st.includes(placeholder) && sensitive) sensitiveSet.add(idx);
            return st.split(placeholder).join(val);
          });
        }
      }

      const missing = [];
      const seen = new Set();
      const combined = `${finalCode} ${finalSteps.join(' ')}`;
      for (const m of combined.matchAll(/\{\{([^}]+)\}\}/g)) {
        const key = m[1].trim();
        if (key && !seen.has(key)) {
          seen.add(key);
          missing.push(key);
        }
      }
      if (missing.length > 0) {
        return res.status(400).json({
          success: false,
          error: 'MISSING_VARIABLES',
          message: `Missing values for: ${missing.join(', ')}`,
          missing_variables: missing,
        });
      }

      if (!/^[*#0-9+]{2,48}$/.test(finalCode)) {
        return res.status(400).json({
          error: 'INVALID_USSD_CODE',
          message: 'ussd_code must contain only digits, *, #, or + (2–48 chars).',
        });
      }

      const simSlot =
        req.body?.sim_slot !== undefined && req.body?.sim_slot !== null && req.body?.sim_slot !== ''
          ? clampInt(req.body.sim_slot, 0, 0, 3)
          : undefined;
      const sensitiveIndices = Array.from(sensitiveSet).sort((a, b) => a - b);
      const maskedSteps = redactSteps(finalSteps.map((s) => s.slice(0, 128)), sensitiveIndices);

      const fp = crypto
        .createHash('sha256')
        .update(`${deviceId}|${finalCode}|${finalSteps.join('|')}|${simSlot ?? ''}`)
        .digest('hex');

      // Atomic Idempotency-Key reservation BEFORE dispatch prevents concurrent TOCTOU double-dial
      if (idempKey) {
        const reservation = await store.reserveIdempotencyKey(idempKey, fp);
        if (reservation.state === 'mismatch') {
          return res.status(409).json({
            success: false,
            error: 'IDEMPOTENCY_KEY_MISMATCH',
            message: 'Idempotency-Key was already used with a different command payload.',
          });
        }
        if (reservation.state === 'in_progress') {
          return res.status(409).json({
            success: false,
            error: 'IDEMPOTENCY_IN_PROGRESS',
            message: 'A request with this Idempotency-Key is currently being processed.',
          });
        }
        if (reservation.state === 'replay' && reservation.response) {
          res.setHeader('X-Idempotent-Replay', 'true');
          return res
            .status(reservation.response.httpStatus || 200)
            .json({ ...reservation.response.body, replayed: true });
        }
      }

      let commandCommitted = false;
      try {
        const devCfg = await store.getDeviceConfig(deviceId);
        if (devCfg.paused) {
          await store.releaseIdempotencyKey(idempKey);
          return res.status(409).json({
            success: false,
            error: 'DEVICE_PAUSED',
            message: `Device "${deviceId}" is currently paused via remote configuration.`,
          });
        }

        const wsOnline = Boolean(isWsDeviceConnected(deviceId));
        const devView = await store.getDevice(deviceId, isWsDeviceConnected);
        const httpOnline = !wsOnline && devView?.status === 'online';
        if (!wsOnline && !httpOnline) {
          await store.releaseIdempotencyKey(idempKey);
          return res.status(404).json({
            success: false,
            status: 'ERROR',
            error: 'DEVICE_OFFLINE',
            message: `Device "${deviceId}" is offline.`,
          });
        }

        const now = Date.now();
        if (!idempKey && req.body?.allow_duplicate !== true) {
          const prev = recentTriggerFingerprints.get(fp);
          if (prev && now - prev.at < BURST_WINDOW_MS) {
            return res.status(409).json({
              success: false,
              error: 'DUPLICATE_BURST',
              message: 'Identical command sent moments ago. Use Idempotency-Key for safe retries.',
              execution_id: prev.executionId,
            });
          }
        }

        if (!wsOnline) {
          const pendingCount = await store.countQueuedCommands(deviceId);
          if (pendingCount >= MAX_PENDING_PER_DEVICE) {
            await store.releaseIdempotencyKey(idempKey);
            return res.status(429).json({
              success: false,
              error: 'DEVICE_QUEUE_FULL',
              message: `Device already has ${pendingCount} queued commands (max ${MAX_PENDING_PER_DEVICE}). Wait or cancel pending runs.`,
            });
          }
        }

        const executionId = `exec_${now}_${crypto.randomBytes(3).toString('hex')}`;
        const rawMethod = String(req.body?.execution_method || '').trim().toUpperCase();
        const executionMethod = ['AUTO', 'ACCESSIBILITY', 'TELEPHONY'].includes(rawMethod)
          ? rawMethod
          : undefined;
        const cmdTimeout = clampInt(req.body?.timeout, 30_000, 3_000, 120_000);
        const expiresAt = now + Math.max(60_000, cmdTimeout + 20_000);

        const wirePayload = {
          execution_id: executionId,
          ussd_code: finalCode,
          steps: finalSteps.map((s) => s.slice(0, 128)),
          timeout: cmdTimeout,
          expires_at: expiresAt,
        };
        if (simSlot !== undefined) wirePayload.sim_slot = simSlot;
        if (req.body?.grace_period_ms !== undefined) wirePayload.grace_period_ms = clampInt(req.body.grace_period_ms, 2000, 300, 15000);
        if (req.body?.step_cooldown_ms !== undefined) wirePayload.step_cooldown_ms = clampInt(req.body.step_cooldown_ms, 2000, 300, 15000);
        if (req.body?.step_input_delay_ms !== undefined) wirePayload.step_input_delay_ms = clampInt(req.body.step_input_delay_ms, 350, 50, 5000);
        if (req.body?.tier2_timeout_ms !== undefined) wirePayload.tier2_timeout_ms = clampInt(req.body.tier2_timeout_ms, 35000, 5000, 120000);
        if (req.body?.settling_delay_ms !== undefined) wirePayload.settling_delay_ms = clampInt(req.body.settling_delay_ms, 600, 0, 5000);
        if (executionMethod) wirePayload.execution_method = executionMethod;
        if (successPattern) wirePayload.success_pattern = successPattern;

        const dbPayload =
          sensitiveIndices.length > 0 || maskedCode !== finalCode
            ? {
                ...wirePayload,
                ...(sensitiveIndices.length > 0 ? { sensitive_indices: sensitiveIndices } : {}),
                ...(maskedCode !== finalCode ? { masked_ussd_code: maskedCode } : {}),
              }
            : wirePayload;

        // Persist command BEFORE sending over WebSocket so fast responses never race ahead of DB insert.
        // For live WS dispatches, scrub PIN/secret steps immediately in persisted storage.
        await store.enqueueCommand({
          executionId,
          deviceId,
          payload: dbPayload,
          delivery: wsOnline ? 'websocket' : 'http_poll',
          status: wsOnline ? 'dispatched' : 'queued',
          successPattern,
          scrubImmediately: wsOnline,
        });
        commandCommitted = true;

        let delivery = 'http_poll';
        let cmdStatus = 'queued';
        if (wsOnline) {
          const sentWs = Boolean(dispatchToWsDevice(deviceId, JSON.stringify(wirePayload)));
          if (sentWs) {
            delivery = 'websocket';
            cmdStatus = 'dispatched';
          } else {
            // Socket dropped between check and write — safely roll back to HTTP queue
            await store.requeueCommand(executionId, dbPayload);
          }
        }

        if (recentTriggerFingerprints.size > 2000) recentTriggerFingerprints.clear();
        recentTriggerFingerprints.set(fp, { at: now, executionId });

        const respStatus = delivery === 'websocket' ? 'DISPATCHED' : 'QUEUED';
        const httpStatus = delivery === 'websocket' ? 200 : 202;

        await store.logUssdResponse({
          execution_id: executionId,
          device_id: deviceId,
          status: cmdStatus,
          response:
            delivery === 'websocket'
              ? `Dispatched ${maskedCode} via WebSocket`
              : `Queued ${maskedCode} for device HTTP poll`,
          timestamp: now,
        });

        audit(store, req, 'ussd.trigger', deviceId, `${maskedCode} (${finalSteps.length} steps) [${executionId}]`);

        // Always redact PINs/secrets from WebSocket UI broadcasts and HTTP trigger responses
        const safePayload = { ...wirePayload, ussd_code: maskedCode, steps: maskedSteps };
        broadcastToUi({
          type: 'COMMAND_DISPATCHED',
          device_id: deviceId,
          execution_id: executionId,
          ussd_code: maskedCode,
          steps: maskedSteps,
          delivery,
          timestamp: now,
        });

        const responseBody = {
          success: true,
          status: respStatus,
          delivery,
          execution_id: executionId,
          expires_at: expiresAt,
          payload: safePayload,
        };

        if (idempKey) {
          await store.completeIdempotencyKey(idempKey, fp, { httpStatus, body: responseBody });
        }

        return res.status(httpStatus).json(responseBody);
      } catch (err) {
        if (!commandCommitted) {
          await store.releaseIdempotencyKey(idempKey).catch(() => {});
        }
        throw err;
      }
    })
  );

  const signalDeviceCancel = async (store, deviceId, action = 'cancel_ussd') => {
    if (!deviceId) return;
    const sent =
      isWsDeviceConnected(deviceId) &&
      Boolean(
        dispatchToWsDevice(
          deviceId,
          JSON.stringify({ type: 'REMOTE_ACTION', action, timestamp: Date.now() })
        )
      );
    if (!sent && typeof store.enqueueDeviceAction === 'function') {
      await store.enqueueDeviceAction(deviceId, action).catch(() => {});
    }
  };

  app.get(
    '/api/executions',
    authenticateAdmin,
    withStore(async (req, res, store) => {
      const devId = req.query.device_id ? sanitizeDeviceId(req.query.device_id) : null;
      const limit = clampInt(req.query.limit, 50, 1, 200);
      res.json(await store.listActiveCommands(devId || null, limit));
    })
  );

  app.post(
    '/api/executions/clear',
    authenticateAdmin,
    withStore(async (req, res, store) => {
      const devId = req.body?.device_id ? sanitizeDeviceId(req.body.device_id) : null;
      const purge = req.body?.purge === true || req.query.purge === '1';
      const result = await store.clearActiveCommands(devId || null, { purge });
      const notifyDevices = devId ? [devId] : result.device_ids;
      await Promise.all(notifyDevices.map((d) => signalDeviceCancel(store, d, 'clear_queue')));
      audit(
        store,
        req,
        purge ? 'ussd.purge_queue' : 'ussd.clear_queue',
        devId || 'all',
        `cleared=${result.cleared}`
      );
      broadcastToUi({
        type: 'QUEUE_CLEARED',
        device_id: devId || null,
        execution_ids: result.execution_ids,
        purge,
        timestamp: Date.now(),
      });
      res.json({ ok: true, ...result, purge });
    })
  );

  app.get(
    '/api/executions/:id',
    authenticateMerchantOrAdmin,
    withStore(async (req, res, store) => {
      const exec = await store.getExecution(String(req.params.id || '').trim());
      if (!exec) return res.status(404).json({ error: 'NOT_FOUND', message: 'Execution not found.' });
      res.json(exec);
    })
  );

  const handleCancel = withStore(async (req, res, store) => {
    const id = String(req.params.id || '').trim();
    const force =
      req.body?.force === true ||
      req.query.force === '1' ||
      req.query.force === 'true';
    if (force && req.user?.role !== 'admin') {
      return res.status(403).json({
        error: 'FORBIDDEN',
        message: 'Admin session required to force-close an active execution.',
      });
    }
    const result = await store.cancelExecution(id, { force });
    if (!result.ok) {
      return res.status(result.status).json({
        error: result.error,
        message:
          result.error === 'NOT_FOUND'
            ? 'Execution not found.'
            : `Cannot cancel execution in status "${result.currentStatus}". Pass force=true to force-close an active run.`,
      });
    }
    if (result.previous_status && result.previous_status !== 'queued' && result.device_id) {
      await signalDeviceCancel(store, result.device_id, 'cancel_ussd');
    }
    const msg = result.message || 'Cancelled by operator.';
    audit(store, req, force ? 'ussd.force_close' : 'ussd.cancel', id, result.previous_status || '');
    broadcastToUi({
      type: 'USSD_RESULT',
      execution_id: id,
      device_id: result.device_id || '',
      status: 'cancelled',
      response: msg,
      timestamp: Date.now(),
    });
    res.json({
      ok: true,
      execution_id: id,
      status: 'cancelled',
      previous_status: result.previous_status,
      signaled_device: Boolean(result.previous_status && result.previous_status !== 'queued'),
    });
  });

  app.post('/api/executions/:id/cancel', authenticateMerchantOrAdmin, handleCancel);
  app.post(
    '/api/executions/:id/force-close',
    authenticateAdmin,
    (req, res, next) => {
      req.body = { ...(req.body || {}), force: true };
      next();
    },
    handleCancel
  );
  app.delete(
    '/api/executions/:id',
    authenticateMerchantOrAdmin,
    withStore(async (req, res, store) => {
      const id = String(req.params.id || '').trim();
      const purge =
        req.query.purge === '1' ||
        req.query.purge === 'true' ||
        req.body?.purge === true;
      if (!purge) {
        const force = req.query.force === '1' || req.query.force === 'true' || req.body?.force === true;
        if (force && req.user?.role !== 'admin') {
          return res.status(403).json({
            error: 'FORBIDDEN',
            message: 'Admin session required to force-close an active execution.',
          });
        }
        const result = await store.cancelExecution(id, { force });
        if (!result.ok) {
          return res.status(result.status).json({
            error: result.error,
            message:
              result.error === 'NOT_FOUND'
                ? 'Execution not found.'
                : `Cannot cancel execution in status "${result.currentStatus}".`,
          });
        }
        if (result.previous_status && result.previous_status !== 'queued' && result.device_id) {
          await signalDeviceCancel(store, result.device_id, 'cancel_ussd');
        }
        audit(store, req, 'ussd.cancel', id, result.previous_status || '');
        broadcastToUi({
          type: 'USSD_RESULT',
          execution_id: id,
          device_id: result.device_id || '',
          status: 'cancelled',
          response: result.message || 'Cancelled by operator.',
          timestamp: Date.now(),
        });
        return res.json({ ok: true, execution_id: id, status: 'cancelled' });
      }
      if (req.user?.role !== 'admin') {
        return res.status(403).json({ error: 'FORBIDDEN', message: 'Admin session required to delete records.' });
      }
      const del = await store.deleteExecution(id);
      if (!del.ok) {
        return res.status(404).json({ error: 'NOT_FOUND', message: 'Execution not found.' });
      }
      if (del.was_active && del.device_id) {
        await signalDeviceCancel(store, del.device_id, 'cancel_ussd');
      }
      audit(store, req, 'ussd.delete', id, del.was_active ? 'active' : 'history');
      broadcastToUi({
        type: 'EXECUTION_DELETED',
        execution_id: id,
        device_id: del.device_id || '',
        timestamp: Date.now(),
      });
      return res.json({ ok: true, deleted: true, execution_id: id, was_active: del.was_active });
    })
  );

  app.get(
    '/api/ussd/history',
    authenticateAdmin,
    withStore(async (req, res, store) => {
      const limit = clampInt(req.query.limit, 200, 1, 500);
      res.json(await store.listUssdHistory(limit));
    })
  );

  app.get('/api/credentials', authenticateAdmin, (req, res) => {
    res.json(credentialsSnapshot());
  });

  // ---- Secrets (admin only). Values are masked in the list. The full value is returned only by
  // an explicit reveal request, which is written to the audit log before the response is sent. ----
  function maskSecret(value) {
    const v = String(value || '');
    if (!v) return null;
    return v.length <= 4 ? '••••' : `••••${v.slice(-4)}`;
  }

  app.get('/api/secrets', authenticateAdmin, (req, res) => {
    const cfg = getAuthConfig();
    res.set('Cache-Control', 'no-store');
    res.json({
      webhook_secret: {
        configured: Boolean(cfg.webhookSecret),
        masked: maskSecret(cfg.webhookSecret),
      },
      device_tokens: getDeviceTokenEntries().map((entry, index) => ({
        index,
        device_id: entry.boundDeviceId || null,
        masked: maskSecret(entry.token),
      })),
    });
  });

  app.post(
    '/api/secrets/reveal',
    authenticateAdmin,
    withStore(async (req, res, store) => {
      res.set('Cache-Control', 'no-store');
      const kind = String(req.body?.kind || '');
      let value = null;
      let target = '';
      let index = null;
      if (kind === 'webhook') {
        value = getAuthConfig().webhookSecret || null;
        target = 'webhook_secret';
      } else if (kind === 'device') {
        index = Number(req.body?.index);
        const entry = Number.isInteger(index) ? getDeviceTokenEntries()[index] : undefined;
        value = entry?.token || null;
        target = `device_token:${index}`;
      } else {
        return res.status(400).json({ error: 'INVALID_KIND', message: 'kind must be "webhook" or "device".' });
      }
      if (!value) {
        return res.status(404).json({ error: 'SECRET_NOT_FOUND', message: 'That secret is not configured.' });
      }
      // Await the audit write so a reveal is never returned without a record.
      await store.addAuditLog({
        actor: req.user?.sub || 'anon',
        role: req.user?.role || 'admin',
        action: 'secret.reveal',
        target,
        detail: '',
        ip: getClientIp(req),
      });
      return res.json({ kind, index, value });
    })
  );

  // ---- Manual statement check (admin). Dials the phone's statement for a given amount. ----
  app.post(
    '/api/statement/check',
    authenticateAdmin,
    withStore(async (req, res, store) => {
      const deviceId = sanitizeDeviceId(req.body?.device_id || '');
      if (!deviceId) {
        return res.status(400).json({ error: 'MISSING_DEVICE_ID', message: 'device_id is required.' });
      }
      const amountMinor = parseAmountToMinor(String(req.body?.amount ?? ''));
      if (!amountMinor) {
        return res.status(400).json({ error: 'INVALID_AMOUNT', message: 'amount must be a positive number like "10.00".' });
      }
      const pinRow = await store.getSecret(BKASH_PIN_NAME);
      if (!pinRow || !pinRow.blob) {
        return res.status(412).json({ error: 'PIN_NOT_SET', message: 'Save the bKash PIN in Setup > API > Secrets first.' });
      }
      const devCfg = await store.getDeviceConfig(deviceId);
      if (devCfg.paused) {
        return res.status(409).json({ error: 'DEVICE_PAUSED', message: `Device "${deviceId}" is paused.` });
      }
      const wsOnline = Boolean(isWsDeviceConnected(deviceId));
      const devView = await store.getDevice(deviceId, isWsDeviceConnected);
      if (!wsOnline && devView?.status !== 'online') {
        return res.status(404).json({ error: 'DEVICE_OFFLINE', message: `Device "${deviceId}" is offline.` });
      }
      const rate = limiter.check(`statement-dial:${deviceId}`, STATEMENT_DIAL_LIMIT_PER_MIN, 60_000);
      if (!rate.allowed) {
        return res.status(429).json({ error: 'RATE_LIMITED', message: 'Too many statement checks for this phone.', retry_after_sec: rate.retryAfterSec });
      }
      const executionId = await enqueueStatementDial(store, {
        deviceId,
        purpose: 'statement_list',
        pin: pinRow.blob,
        attempt: 1,
        requiredMinor: amountMinor,
        dispatch: dispatchToWsDevice,
        isWsOnline: wsOnline,
      });
      audit(store, req, 'statement.check', deviceId, `${(amountMinor / 100).toFixed(2)} [${executionId}]`);
      return res.status(202).json({ success: true, status: 'QUEUED', execution_id: executionId });
    })
  );

  // ---- Manual USSD health test (admin). Dials the statement list only: opens nothing, saves nothing. ----
  app.post(
    '/api/statement/test',
    authenticateAdmin,
    withStore(async (req, res, store) => {
      const deviceId = sanitizeDeviceId(req.body?.device_id || '');
      if (!deviceId) {
        return res.status(400).json({ error: 'MISSING_DEVICE_ID', message: 'device_id is required.' });
      }
      const pinRow = await store.getSecret(BKASH_PIN_NAME);
      if (!pinRow || !pinRow.blob) {
        return res.status(412).json({ error: 'PIN_NOT_SET', message: 'Save the bKash PIN in Setup > API > Secrets first.' });
      }
      const devCfg = await store.getDeviceConfig(deviceId);
      if (devCfg.paused) {
        return res.status(409).json({ error: 'DEVICE_PAUSED', message: `Device "${deviceId}" is paused.` });
      }
      const wsOnline = Boolean(isWsDeviceConnected(deviceId));
      const devView = await store.getDevice(deviceId, isWsDeviceConnected);
      if (!wsOnline && devView?.status !== 'online') {
        return res.status(404).json({ error: 'DEVICE_OFFLINE', message: `Device "${deviceId}" is offline.` });
      }
      const rate = limiter.check(`statement-dial:${deviceId}`, STATEMENT_DIAL_LIMIT_PER_MIN, 60_000);
      if (!rate.allowed) {
        return res.status(429).json({ error: 'RATE_LIMITED', message: 'Too many statement checks for this phone.', retry_after_sec: rate.retryAfterSec });
      }
      const executionId = await enqueueStatementDial(store, {
        deviceId,
        purpose: 'statement_test',
        pin: pinRow.blob,
        attempt: 1,
        requiredMinor: null,
        dispatch: dispatchToWsDevice,
        isWsOnline: wsOnline,
      });
      audit(store, req, 'statement.test', deviceId, `[${executionId}]`);
      return res.status(202).json({
        success: true,
        status: 'QUEUED',
        execution_id: executionId,
        result_url: `/api/statement/result/${executionId}`,
      });
    })
  );

  // ---- Result of a statement dial (merchant or admin). Reports the last recorded outcome. ----
  app.get(
    '/api/statement/result/:executionId',
    authenticateMerchantOrAdmin,
    withStore(async (req, res, store) => {
      res.set('Cache-Control', 'no-store');
      const executionId = String(req.params.executionId || '').slice(0, 96);
      const exec = await store.getExecution(executionId);
      if (!exec) {
        return res.status(404).json({ error: 'NOT_FOUND', message: 'Unknown execution.' });
      }
      const results = (exec.logs || [])
        .filter((l) => String(l.response || '').startsWith('STATEMENT_RESULT '))
        .sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
      if (results.length === 0) {
        const terminal = TERMINAL_EXEC_STATUSES.has(exec.status);
        return res.json({
          execution_id: executionId,
          state: terminal ? 'failed' : 'pending',
          reason: terminal ? `NO_REPLY_${String(exec.status).toUpperCase()}` : null,
        });
      }
      const fields = {};
      for (const tok of String(results[0].response).split(' ').slice(1)) {
        const i = tok.indexOf('=');
        if (i > 0) fields[tok.slice(0, i)] = tok.slice(i + 1);
      }
      const num = (v) => (v === undefined ? undefined : Number(v));
      return res.json({
        execution_id: executionId,
        purpose: fields.purpose || null,
        state: fields.state || 'pending',
        reason: fields.reason || null,
        attempt: num(fields.attempt),
        entries: num(fields.entries),
        incoming: num(fields.incoming),
        matched: num(fields.matched),
        opened: num(fields.opened),
        saved: num(fields.saved),
        next_execution_id: fields.next_execution_id || null,
        checked_at: results[0].timestamp || null,
      });
    })
  );

  // ---- bKash PIN (admin only). Stored as entered; no route ever returns the PIN itself. ----
  app.get(
    '/api/secrets/pin',
    authenticateAdmin,
    withStore(async (req, res, store) => {
      res.set('Cache-Control', 'no-store');
      const row = await store.getSecret(BKASH_PIN_NAME);
      res.json({
        configured: Boolean(row),
        updated_at: row ? row.updated_at : null,
      });
    })
  );

  app.put(
    '/api/secrets/pin',
    authenticateAdmin,
    withStore(async (req, res, store) => {
      res.set('Cache-Control', 'no-store');
      const pin = String(req.body?.pin ?? '').trim();
      if (!/^\d{4,8}$/.test(pin)) {
        return res.status(400).json({ error: 'INVALID_PIN', message: 'PIN must be 4 to 8 digits.' });
      }
      const updatedAt = Date.now();
      await store.putSecret(BKASH_PIN_NAME, { blob: pin, updated_at: updatedAt });
      // Audit records the fact of the change only, never the value.
      await store.addAuditLog({
        actor: req.user?.sub || 'anon',
        role: req.user?.role || 'admin',
        action: 'pin.set',
        target: BKASH_PIN_NAME,
        detail: '',
        ip: getClientIp(req),
      });
      return res.json({ configured: true, updated_at: updatedAt });
    })
  );

  app.delete(
    '/api/secrets/pin',
    authenticateAdmin,
    withStore(async (req, res, store) => {
      res.set('Cache-Control', 'no-store');
      const removed = await store.deleteSecret(BKASH_PIN_NAME);
      if (removed) {
        await store.addAuditLog({
          actor: req.user?.sub || 'anon',
          role: req.user?.role || 'admin',
          action: 'pin.clear',
          target: BKASH_PIN_NAME,
          detail: '',
          ip: getClientIp(req),
        });
      }
      return res.json({ configured: false, updated_at: null });
    })
  );

  // Malformed JSON & internal error handlers
  app.use((err, req, res, next) => {
    if (err && err.type === 'entity.parse.failed') {
      return res.status(400).json({ error: 'INVALID_JSON', message: 'Request body must be valid JSON.' });
    }
    if (err && err.type === 'entity.too.large') {
      return res.status(413).json({ error: 'PAYLOAD_TOO_LARGE', message: 'Request body exceeds 256 KB limit.' });
    }
    if (process.env.NODE_ENV !== 'test') {
      console.error('[API ERROR]', err?.message || err);
    }
    res.status(500).json({ error: 'INTERNAL_ERROR', message: 'Unexpected server error.' });
  });

  if (mountFallbackNotFound) {
    app.use('/api', (req, res) => {
      res.status(404).json({ error: 'NOT_FOUND', message: `Unknown route: ${req.method} ${req.originalUrl}` });
    });
  }

  return app;
}

module.exports = {
  ENGINE_VERSION,
  createApp,
  checkStaleDeviceHeartbeats,
  evaluateTelemetryAlerts,
  maybeSendDeviceAlert,
  processIncomingSms,
  processIncomingUssdResponse,
};
