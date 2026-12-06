'use strict';

const crypto = require('node:crypto');
const express = require('express');
const {
  authenticateAdmin,
  authenticateAdminOrDevice,
  authenticateDevice,
  getAuthConfig,
  safeEqual,
  sanitizeDeviceId,
  signJwt,
} = require('./auth');
const { ALLOWED_DEVICE_ACTIONS, clampInt } = require('./config');
const {
  dispatchWebhook,
  extractPayment,
  isValidWebhookUrl,
  parseAmountToMinor,
  testExtractors,
  validateExtractors,
} = require('./extractor');
const { SlidingWindowLimiter, createRateLimitMiddleware } = require('./ratelimit');
const {
  MAX_PENDING_PER_DEVICE,
  getConfiguredStorageKind,
  normalizeTimestampMs,
} = require('./store');

const ENGINE_VERSION = '2.1.0';
const BURST_WINDOW_MS = 3_000;

async function processIncomingSms(
  store,
  deviceId,
  messages,
  broadcastToUi,
  { isServerless = false } = {}
) {
  const methods = await store.listMethods();
  let inserted = 0;
  let duplicates = 0;
  let paymentsExtracted = 0;
  const webhookTasks = [];

  for (const raw of messages.slice(0, 100)) {
    const body = String(raw?.body || '').trim().slice(0, 2000);
    if (!body) continue;
    const sender = String(raw?.sender || 'Unknown').trim().slice(0, 64) || 'Unknown';
    const timestamp = normalizeTimestampMs(raw?.timestamp);

    let matchedPayment = null;
    let matchedWebhook = '';
    for (const m of methods) {
      const candidate = extractPayment(body, deviceId, m);
      if (candidate) {
        const now = Date.now();
        candidate.timestamp = timestamp > 0 ? Math.min(timestamp, now) : now;
        matchedPayment = candidate;
        matchedWebhook = m.webhook_url || '';
        break;
      }
    }

    const res = await store.saveSmsIfNew({
      device_id: deviceId,
      sender,
      body,
      timestamp,
      is_payment: Boolean(matchedPayment),
      payment_id: matchedPayment ? matchedPayment.internal_id : null,
    });

    if (!res.inserted) {
      duplicates += 1;
      continue;
    }

    inserted += 1;
    broadcastToUi({
      type: 'DEVICE_SMS',
      device_id: deviceId,
      sender,
      body,
      timestamp,
      is_payment: Boolean(matchedPayment),
    });

    if (matchedPayment) {
      const saved = await store.savePaymentIfNew(matchedPayment);
      if (saved) {
        paymentsExtracted += 1;
        broadcastToUi({
          type: 'PAYMENT_DETECTED',
          payment: saved,
          timestamp: Date.now(),
        });
        if (matchedWebhook) {
          webhookTasks.push(
            dispatchWebhook(matchedWebhook, saved, { isServerless }).catch(() => {})
          );
        }
      }
    }
  }

  // On Vercel serverless, wait up to short timeout so outbound webhooks aren't frozen mid-flight
  if (webhookTasks.length > 0 && isServerless) {
    await Promise.allSettled(webhookTasks);
  }

  return { inserted, duplicates, paymentsExtracted };
}

async function processIncomingUssdResponse(
  store,
  deviceId,
  payload,
  broadcastToUi,
  { isServerless = false } = {}
) {
  const executionId = String(payload?.execution_id || '').trim().slice(0, 96);
  const status = String(payload?.status || '').trim().toLowerCase().slice(0, 32);
  const response = String(payload?.response || '').slice(0, 4000);
  const timestamp = normalizeTimestampMs(payload?.timestamp);

  if (!executionId || !status) return null;
  if (status === 'heartbeat') {
    await store.upsertDevice(deviceId, {});
    return null;
  }

  await store.logUssdResponse({ execution_id: executionId, device_id: deviceId, status, response, timestamp });
  await store.updateCommandStatus(executionId, status, response);

  broadcastToUi({
    type: 'USSD_RESULT',
    device_id: deviceId,
    execution_id: executionId,
    status,
    response,
    timestamp,
  });

  if (status === 'success' || status === 'success_forced') {
    const methods = await store.listMethods();
    for (const m of methods) {
      const candidate = extractPayment(response, deviceId, m);
      if (candidate) {
        const saved = await store.savePaymentIfNew(candidate);
        if (saved) {
          broadcastToUi({
            type: 'PAYMENT_DETECTED',
            payment: saved,
            timestamp: Date.now(),
          });
          if (m.webhook_url) {
            const p = dispatchWebhook(m.webhook_url, saved, { isServerless }).catch(() => {});
            if (isServerless) await p;
          }
          return saved;
        }
        break;
      }
    }
  }
  return null;
}

function createApp({
  engine = 'node',
  realtime = 'websocket',
  isServerless = false,
  getStore,
  isWsDeviceConnected = () => false,
  dispatchToWsDevice = () => false,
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
    if (req.path.startsWith('/api/')) {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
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
    } else if (origin && allowList.includes(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
    }
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
    res.setHeader(
      'Access-Control-Allow-Headers',
      'Content-Type, Authorization, X-API-Key, X-Device-Id, Idempotency-Key'
    );
    if (req.method === 'OPTIONS') return res.status(204).end();
    next();
  });

  app.use(express.json({ limit: '256kb' }));

  const loginLimit = createRateLimitMiddleware(limiter, { scope: 'login', limit: 15, windowMs: 60_000 });
  const verifyLimit = createRateLimitMiddleware(limiter, { scope: 'verify', limit: 60, windowMs: 60_000 });
  const triggerLimit = createRateLimitMiddleware(limiter, { scope: 'trigger', limit: 40, windowMs: 60_000 });
  const deviceLimit = createRateLimitMiddleware(limiter, {
    scope: 'device',
    limit: 180,
    windowMs: 60_000,
    keyFn: (req) => req.deviceId || 'anon',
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

  function credentialsSnapshot() {
    const cfg = getAuthConfig();
    return {
      apiKey: cfg.apiKey || null,
      apiKeyConfigured: Boolean(cfg.apiKey),
      webhookSigningConfigured: Boolean(cfg.webhookSecret),
      deviceAuthConfigured: cfg.deviceTokens.length > 0,
    };
  }

  // ---- Public ----
  app.get('/api/health', (req, res) => {
    const cfg = getAuthConfig();
    const storageKind = getConfiguredStorageKind({ isServerless });
    const ok = cfg.configured && storageKind !== 'unconfigured';
    res.json({
      ok,
      engine,
      version: ENGINE_VERSION,
      node_version: process.version,
      realtime,
      storage: storageKind,
      auth_configured: cfg.configured,
      missing_env: cfg.missing,
      using_dev_defaults: cfg.usingDevDefaults,
      timestamp: Date.now(),
    });
  });

  app.post('/api/login', loginLimit, (req, res) => {
    const cfg = getAuthConfig();
    if (!cfg.configured) {
      return res.status(503).json({
        error: 'AUTH_NOT_CONFIGURED',
        message: `Configure ${cfg.missing.join(', ')} in environment variables.`,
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
      return res.json({ token, username: cfg.adminUsername, expires_in: ttl });
    }
    return res.status(401).json({
      error: 'INVALID_CREDENTIALS',
      message: 'Invalid username or password.',
    });
  });

  // ---- Device HTTP Protocol (Vercel serverless + fallback) ----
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
      const config = await store.getDeviceConfig(req.deviceId);
      // Respect remote pause switch so paused handsets do not claim queued commands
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
      const pay = await processIncomingUssdResponse(
        store,
        req.deviceId,
        req.body,
        broadcastToUi,
        { isServerless }
      );
      res.json({
        success: true,
        payment_extracted: Boolean(pay),
        payment_id: pay ? pay.internal_id : null,
      });
    })
  );

  app.post(
    '/api/device/sms',
    authenticateDevice,
    deviceLimit,
    withStore(async (req, res, store) => {
      const list = Array.isArray(req.body?.messages) ? req.body.messages : [req.body];
      if (list.length > 100) {
        return res.status(400).json({ error: 'BATCH_TOO_LARGE', message: 'Max 100 SMS per request.' });
      }
      await store.upsertDevice(req.deviceId, {});
      const stats = await processIncomingSms(store, req.deviceId, list, broadcastToUi, { isServerless });
      res.json({
        success: true,
        inserted: stats.inserted,
        duplicates: stats.duplicates,
        payments_extracted: stats.paymentsExtracted,
      });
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

  // ---- Admin & Merchant REST API ----
  app.get(
    '/api/sync',
    authenticateAdmin,
    withStore(async (req, res, store) => {
      await store.expireStaleCommands();
      const [devices, payments, scripts, methods, ussdLogs, smsLogs, deviceLogs] =
        await Promise.all([
          store.listDevices(isWsDeviceConnected),
          store.listPayments({ limit: 200 }),
          store.listScripts(),
          store.listMethods(),
          store.listUssdHistory(200),
          store.listSms(100),
          store.listDeviceLogs(200),
        ]);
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
        sms_logs: smsLogs,
        device_logs: deviceLogs,
        credentials: credentialsSnapshot(),
      });
    })
  );

  app.get(
    '/api/devices',
    authenticateAdmin,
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
      if (!deleted) return res.status(404).json({ error: 'NOT_FOUND', message: 'Device not found.' });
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
      const limit = clampInt(req.query.limit, 100, 1, 250);
      res.json(await store.listSms(limit));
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
    '/api/payments',
    authenticateAdmin,
    withStore(async (req, res, store) => {
      const limit = clampInt(req.query.limit, 200, 1, 500);
      res.json(await store.listPayments({ status: req.query.status || '', limit }));
    })
  );

  app.post(
    '/api/verify',
    authenticateAdmin,
    verifyLimit,
    withStore(async (req, res, store) => {
      const trxId = String(req.body?.trx_id || '').trim();
      const senderSuffix = String(req.body?.sender_suffix || '').trim();
      if (!trxId && !senderSuffix) {
        return res.status(400).json({
          status: 'FAILED',
          error: 'REJECT_AMBIGUOUS',
          message: 'Provide trx_id or sender_suffix to verify a payment.',
        });
      }
      const requiredMinor = parseAmountToMinor(req.body?.amount);
      if (requiredMinor === null) {
        return res.status(400).json({
          status: 'FAILED',
          error: 'INVALID_AMOUNT',
          message: 'Amount must be a positive number (e.g. "500.00").',
        });
      }
      const result = await store.verifyAndClaimPayment({ trxId, senderSuffix, requiredMinor });
      if (!result.ok) {
        return res.status(result.status).json({
          status: 'FAILED',
          error: result.error,
          message: result.message,
        });
      }
      broadcastToUi({
        type: 'PAYMENT_DETECTED',
        payment: result.payment,
        timestamp: Date.now(),
      });
      return res.json({ status: 'SUCCESS', payment: result.payment });
    })
  );

  app.get(
    '/api/methods',
    authenticateAdmin,
    withStore(async (req, res, store) => {
      res.json(await store.listMethods());
    })
  );

  app.post('/api/methods/test', authenticateAdmin, (req, res) => {
    const rawText = String(req.body?.raw_text || '');
    const extractors = Array.isArray(req.body?.extractors) ? req.body.extractors : [];
    res.json(testExtractors(rawText, extractors));
  });

  app.post(
    '/api/methods',
    authenticateAdmin,
    withStore(async (req, res, store) => {
      const name = String(req.body?.name || '').trim().slice(0, 64);
      const identifier = String(req.body?.identifier || '').trim().toLowerCase();
      const webhookUrl = String(req.body?.webhook_url || '').trim();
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
          message: 'webhook_url must be a public http:// or https:// URL.',
        });
      }
      const checked = validateExtractors(req.body?.extractors);
      if (!checked.ok) {
        return res.status(400).json({ error: 'INVALID_EXTRACTORS', message: checked.error });
      }
      const saved = await store.saveMethod({
        name,
        identifier,
        webhook_url: webhookUrl,
        active,
        extractors: checked.extractors,
      });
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
      res.json({ deleted: true, identifier: ident });
    })
  );

  app.get(
    '/api/scripts',
    authenticateAdmin,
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
      res.status(created ? 201 : 200).json(script);
    })
  );

  app.delete(
    '/api/scripts/:id',
    authenticateAdmin,
    withStore(async (req, res, store) => {
      const ok = await store.deleteScript(String(req.params.id || '').trim());
      if (!ok) return res.status(404).json({ error: 'NOT_FOUND', message: 'Script not found.' });
      res.json({ deleted: true, id: req.params.id });
    })
  );

  // ---- Trigger USSD (with Idempotency-Key, 3s duplicate burst guard, & queue cap) ----
  app.post(
    '/api/trigger',
    authenticateAdmin,
    triggerLimit,
    withStore(async (req, res, store) => {
      const idempKey = String(
        req.headers['idempotency-key'] || req.body?.idempotency_key || ''
      )
        .trim()
        .slice(0, 128);

      if (idempKey) {
        const cached = await store.findIdempotentCommand(idempKey);
        if (cached) {
          res.setHeader('X-Idempotent-Replay', 'true');
          return res.status(cached.httpStatus || 200).json({ ...cached.body, replayed: true });
        }
      }

      const deviceId = sanitizeDeviceId(req.body?.device_id || req.body?.device || '');
      if (!deviceId) {
        return res.status(400).json({ error: 'MISSING_DEVICE_ID', message: 'device_id is required.' });
      }

      let finalCode = String(req.body?.ussd_code || '').trim();
      let finalSteps = Array.isArray(req.body?.steps)
        ? req.body.steps.map((s) => String(s ?? '').trim()).filter(Boolean)
        : [];

      const scriptId = String(req.body?.script_id || '').trim();
      if (scriptId) {
        const script = await store.getScript(scriptId);
        if (!script) {
          return res.status(404).json({ error: 'SCRIPT_NOT_FOUND', message: `Script "${scriptId}" not found.` });
        }
        finalCode = script.ussd_code;
        finalSteps = script.steps.slice();
      }

      if (finalSteps.length > 15) {
        return res.status(400).json({ error: 'TOO_MANY_STEPS', message: 'Maximum 15 interactive steps allowed.' });
      }

      const vars = req.body?.variables;
      if (vars && typeof vars === 'object') {
        for (const [k, v] of Object.entries(vars)) {
          const placeholder = `{{${k}}}`;
          const val = String(v ?? '').trim();
          finalCode = finalCode.split(placeholder).join(val);
          finalSteps = finalSteps.map((st) => st.split(placeholder).join(val));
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

      // Check device remote pause switch
      const devCfg = await store.getDeviceConfig(deviceId);
      if (devCfg.paused) {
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
        return res.status(404).json({
          success: false,
          status: 'ERROR',
          error: 'DEVICE_OFFLINE',
          message: `Device "${deviceId}" is offline.`,
        });
      }

      // Burst double-tap duplicate guard (when caller omits Idempotency-Key)
      const now = Date.now();
      const simSlot =
        req.body?.sim_slot !== undefined && req.body?.sim_slot !== null && req.body?.sim_slot !== ''
          ? clampInt(req.body.sim_slot, 0, 0, 3)
          : undefined;
      const fp = crypto
        .createHash('sha256')
        .update(`${deviceId}|${finalCode}|${finalSteps.join('|')}|${simSlot ?? ''}`)
        .digest('hex');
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

      // Enforce per-device pending queue cap to prevent spam pile-up
      if (!wsOnline) {
        const pendingCount = await store.countQueuedCommands(deviceId);
        if (pendingCount >= MAX_PENDING_PER_DEVICE) {
          return res.status(429).json({
            success: false,
            error: 'DEVICE_QUEUE_FULL',
            message: `Device already has ${pendingCount} queued commands (max ${MAX_PENDING_PER_DEVICE}). Wait or cancel pending runs.`,
          });
        }
      }

      const executionId = `exec_${now}_${crypto.randomBytes(3).toString('hex')}`;
      if (recentTriggerFingerprints.size > 2000) recentTriggerFingerprints.clear();
      recentTriggerFingerprints.set(fp, { at: now, executionId });
      const rawMethod = String(req.body?.execution_method || '').trim().toUpperCase();
      const executionMethod = ['AUTO', 'ACCESSIBILITY', 'TELEPHONY'].includes(rawMethod)
        ? rawMethod
        : undefined;

      const payload = {
        execution_id: executionId,
        ussd_code: finalCode,
        steps: finalSteps.map((s) => s.slice(0, 128)),
        timeout: clampInt(req.body?.timeout, 30_000, 3_000, 120_000),
      };
      if (simSlot !== undefined) payload.sim_slot = simSlot;
      if (req.body?.grace_period_ms !== undefined) payload.grace_period_ms = clampInt(req.body.grace_period_ms, 2000, 300, 15000);
      if (req.body?.step_cooldown_ms !== undefined) payload.step_cooldown_ms = clampInt(req.body.step_cooldown_ms, 2000, 300, 15000);
      if (req.body?.step_input_delay_ms !== undefined) payload.step_input_delay_ms = clampInt(req.body.step_input_delay_ms, 350, 50, 5000);
      if (req.body?.tier2_timeout_ms !== undefined) payload.tier2_timeout_ms = clampInt(req.body.tier2_timeout_ms, 35000, 5000, 120000);
      if (req.body?.settling_delay_ms !== undefined) payload.settling_delay_ms = clampInt(req.body.settling_delay_ms, 600, 0, 5000);
      if (executionMethod) payload.execution_method = executionMethod;

      const expiresAt = now + 120_000;
      const wirePayload = { ...payload, expires_at: expiresAt };

      const sentWs = wsOnline && Boolean(dispatchToWsDevice(deviceId, JSON.stringify(wirePayload)));
      const delivery = sentWs ? 'websocket' : 'http_poll';
      const cmdStatus = sentWs ? 'dispatched' : 'queued';
      const respStatus = sentWs ? 'DISPATCHED' : 'QUEUED';
      const httpStatus = sentWs ? 200 : 202;

      await store.enqueueCommand({ executionId, deviceId, payload, delivery, status: cmdStatus });
      await store.logUssdResponse({
        execution_id: executionId,
        device_id: deviceId,
        status: cmdStatus,
        response: sentWs
          ? `Dispatched ${finalCode} via WebSocket`
          : `Queued ${finalCode} for device HTTP poll`,
        timestamp: now,
      });

      broadcastToUi({
        type: 'COMMAND_DISPATCHED',
        device_id: deviceId,
        execution_id: executionId,
        ussd_code: finalCode,
        steps: finalSteps,
        delivery,
        timestamp: now,
      });

      const responseBody = {
        success: true,
        status: respStatus,
        delivery,
        execution_id: executionId,
        expires_at: expiresAt,
        payload: wirePayload,
      };

      if (idempKey) {
        await store.saveIdempotencyKey(idempKey, { httpStatus, body: responseBody });
      } else if (req.body?.allow_duplicate !== true) {
        const fp = crypto
          .createHash('sha256')
          .update(`${deviceId}|${finalCode}|${finalSteps.join('|')}|${simSlot ?? ''}`)
          .digest('hex');
        recentTriggerFingerprints.set(fp, { at: now, executionId });
      }

      res.status(httpStatus).json(responseBody);
    })
  );

  app.get(
    '/api/executions/:id',
    authenticateAdmin,
    withStore(async (req, res, store) => {
      const exec = await store.getExecution(String(req.params.id || '').trim());
      if (!exec) return res.status(404).json({ error: 'NOT_FOUND', message: 'Execution not found.' });
      res.json(exec);
    })
  );

  const handleCancel = withStore(async (req, res, store) => {
    const id = String(req.params.id || '').trim();
    const result = await store.cancelExecution(id);
    if (!result.ok) {
      return res.status(result.status).json({
        error: result.error,
        message:
          result.error === 'NOT_FOUND'
            ? 'Execution not found.'
            : `Cannot cancel execution in status "${result.currentStatus}".`,
      });
    }
    broadcastToUi({
      type: 'USSD_RESULT',
      execution_id: id,
      status: 'cancelled',
      response: 'Cancelled by operator before device claimed command.',
      timestamp: Date.now(),
    });
    res.json({ ok: true, execution_id: id, status: 'cancelled' });
  });

  app.post('/api/executions/:id/cancel', authenticateAdmin, handleCancel);
  app.delete('/api/executions/:id', authenticateAdmin, handleCancel);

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
  processIncomingSms,
  processIncomingUssdResponse,
};
