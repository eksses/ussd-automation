'use strict';

const crypto = require('node:crypto');

// Ephemeral fallback JWT secret for local development only (never used on Vercel/prod).
const EPHEMERAL_DEV_SECRET = crypto.randomBytes(32).toString('hex');
let warnedDevDefaults = false;
let warnedWeakJwt = false;
let warnedOpenDevices = false;

function isProductionRuntime() {
  return process.env.VERCEL === '1' || process.env.NODE_ENV === 'production';
}

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const hashA = crypto.createHash('sha256').update(a).digest();
  const hashB = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

/**
 * Parses `DEVICE_TOKENS` / `DEVICE_TOKEN`.
 * Supports both shared tokens (`secret1,secret2`) and per-device bound tokens
 * (`phone-1:secret1,phone-2:secret2`).
 */
function parseDeviceTokens(raw) {
  const entries = [];
  for (const part of String(raw || '').split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const colon = trimmed.indexOf(':');
    if (colon > 0 && colon < trimmed.length - 1) {
      const boundId = sanitizeDeviceId(trimmed.slice(0, colon));
      const token = trimmed.slice(colon + 1).trim();
      if (boundId && token) {
        entries.push({ token, boundDeviceId: boundId });
        continue;
      }
    }
    entries.push({ token: trimmed, boundDeviceId: null });
  }
  return entries;
}

/** Parsed device token entries from the environment (token + optional bound device id). */
function getDeviceTokenEntries() {
  return parseDeviceTokens(process.env.DEVICE_TOKENS || process.env.DEVICE_TOKEN || '');
}

function getAuthConfig() {
  const prod = isProductionRuntime();
  const rawUser = (process.env.ADMIN_USERNAME || '').trim();
  const rawPass = process.env.ADMIN_PASSWORD || '';
  const rawJwt = (process.env.JWT_SECRET || '').trim();
  const apiKey = (process.env.API_KEY || '').trim();
  const webhookSecret = (process.env.WEBHOOK_SECRET || '').trim();
  const allowOpenDevices = process.env.ALLOW_OPEN_DEVICES === '1';

  const deviceTokensRaw = process.env.DEVICE_TOKENS || process.env.DEVICE_TOKEN || '';
  const deviceTokenEntries = parseDeviceTokens(deviceTokensRaw);
  const deviceTokens = deviceTokenEntries.map((e) => e.token);

  if (prod) {
    const missing = [];
    if (!rawPass) missing.push('ADMIN_PASSWORD');
    if (!rawJwt) missing.push('JWT_SECRET');
    else if (rawJwt.length < 16) missing.push('JWT_SECRET (min 16 chars)');
    if (deviceTokenEntries.length === 0 && !allowOpenDevices && !warnedOpenDevices && process.env.NODE_ENV !== 'test') {
      warnedOpenDevices = true;
      console.warn(
        '[WARN] DEVICE_TOKEN is unset in production. Device endpoints fail closed (503) until DEVICE_TOKEN is configured.'
      );
    }
    return {
      configured: missing.length === 0,
      missing,
      usingDevDefaults: false,
      deviceAuthConfigured: deviceTokenEntries.length > 0,
      deviceAuthRequired: !allowOpenDevices,
      allowOpenDevices,
      adminUsername: rawUser || 'admin',
      adminPassword: rawPass,
      jwtSecret: rawJwt,
      apiKey,
      webhookSecret,
      deviceTokens,
      deviceTokenEntries,
    };
  }

  const usingDevDefaults = !rawPass || !rawJwt;
  if (usingDevDefaults && !warnedDevDefaults && process.env.NODE_ENV !== 'test') {
    warnedDevDefaults = true;
    console.warn(
      '[WARN] Running with local dev defaults (ADMIN_USERNAME/ADMIN_PASSWORD/JWT_SECRET not fully set). ' +
        'Set explicit values in .env before exposing this server to a network.'
    );
  }
  if (rawJwt && rawJwt.length < 32 && !warnedWeakJwt && process.env.NODE_ENV !== 'test') {
    warnedWeakJwt = true;
    console.warn('[WARN] JWT_SECRET is shorter than 32 characters; use a long random secret.');
  }

  return {
    configured: true,
    missing: [],
    usingDevDefaults,
    deviceAuthConfigured: deviceTokenEntries.length > 0,
    deviceAuthRequired: false,
    allowOpenDevices,
    adminUsername: rawUser || 'admin',
    adminPassword: rawPass || 'admin123',
    jwtSecret: rawJwt || EPHEMERAL_DEV_SECRET,
    apiKey,
    webhookSecret,
    deviceTokens,
    deviceTokenEntries,
  };
}

function b64urlEncode(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8');
  return buf.toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function b64urlDecode(str) {
  if (typeof str !== 'string' || !/^[A-Za-z0-9_-]+$/.test(str)) return null;
  const pad = str.length % 4 === 0 ? '' : '='.repeat(4 - (str.length % 4));
  return Buffer.from(str.replace(/-/g, '+').replace(/_/g, '/') + pad, 'base64').toString('utf8');
}

function signJwt(payload, secret, ttlSeconds = 7 * 24 * 60 * 60) {
  const header = b64urlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const nowSec = Math.floor(Date.now() / 1000);
  const body = b64urlEncode(
    JSON.stringify({
      ...payload,
      jti: crypto.randomBytes(8).toString('hex'),
      iat: nowSec,
      exp: nowSec + ttlSeconds,
    })
  );
  const sig = crypto
    .createHmac('sha256', secret)
    .update(`${header}.${body}`)
    .digest();
  return `${header}.${body}.${b64urlEncode(sig)}`;
}

function verifyJwt(token, secret) {
  if (!token || !secret || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [headerB64, bodyB64, sigB64] = parts;

  const expectedSig = b64urlEncode(
    crypto.createHmac('sha256', secret).update(`${headerB64}.${bodyB64}`).digest()
  );
  if (!safeEqual(sigB64, expectedSig)) return null;

  try {
    const header = JSON.parse(b64urlDecode(headerB64) || '');
    if (header.alg !== 'HS256') return null;
    const claims = JSON.parse(b64urlDecode(bodyB64) || '');
    if (typeof claims.exp !== 'number' || claims.exp <= Math.floor(Date.now() / 1000)) {
      return null;
    }
    return claims;
  } catch {
    return null;
  }
}

function extractBearer(authHeader) {
  if (typeof authHeader !== 'string') return '';
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : authHeader.trim();
}

function sanitizeDeviceId(raw) {
  if (typeof raw !== 'string') return '';
  return raw.trim().replace(/[^a-zA-Z0-9._:@-]/g, '_').slice(0, 64);
}

function verifyAdminToken(token, { allowApiKey = true } = {}) {
  const cfg = getAuthConfig();
  if (!cfg.configured || !token) return null;

  if (allowApiKey && cfg.apiKey && safeEqual(token, cfg.apiKey)) {
    return { sub: 'api_key', role: 'api' };
  }

  const claims = verifyJwt(token, cfg.jwtSecret);
  if (claims && claims.sub) {
    return { sub: String(claims.sub), role: 'admin', jti: claims.jti || null };
  }

  return null;
}

function resolveCallerIdentity(req) {
  const cfg = getAuthConfig();
  if (!cfg.configured) {
    return { ok: false, status: 503, error: 'AUTH_NOT_CONFIGURED', message: 'Server authentication is not configured.' };
  }

  const xApiKey = typeof req.headers['x-api-key'] === 'string' ? req.headers['x-api-key'].trim() : '';
  if (xApiKey) {
    if (cfg.apiKey && safeEqual(xApiKey, cfg.apiKey)) {
      return { ok: true, user: { sub: 'api_key', role: 'api' } };
    }
    return { ok: false, status: 401, error: 'INVALID_API_KEY', message: 'Invalid X-API-Key header.' };
  }

  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string' && /^Bearer\s+/i.test(authHeader)) {
    const token = extractBearer(authHeader);
    const identity = verifyAdminToken(token, { allowApiKey: true });
    if (identity) {
      return { ok: true, user: identity };
    }
  }

  return { ok: false, status: 401, error: 'UNAUTHORIZED', message: 'Valid Bearer JWT or X-API-Key is required.' };
}

/**
 * Allows either an admin operator JWT OR a merchant `X-API-Key` (for scoped merchant endpoints:
 * `/api/verify`, `/api/trigger`, `/api/executions/*`, read-only `/api/payments`, `/api/scripts`, `/api/devices`).
 */
function authenticateMerchantOrAdmin(req, res, next) {
  const resolved = resolveCallerIdentity(req);
  if (!resolved.ok) {
    return res.status(resolved.status).json({ error: resolved.error, message: resolved.message });
  }
  req.user = resolved.user;
  return next();
}

/**
 * Requires a full admin operator JWT (blocks scoped merchant `X-API-Key` with 403 ADMIN_ONLY).
 * Prevents a leaked store API key from redirecting webhooks, reading raw SMS OTPs, or editing device configs.
 */
function authenticateAdmin(req, res, next) {
  const resolved = resolveCallerIdentity(req);
  if (!resolved.ok) {
    return res.status(resolved.status).json({ error: resolved.error, message: resolved.message });
  }
  if (resolved.user.role !== 'admin') {
    return res.status(403).json({
      error: 'ADMIN_ONLY',
      message: 'This endpoint requires an admin JWT session. Merchant API keys are scoped to verify, trigger, and read-only status routes.',
    });
  }
  req.user = resolved.user;
  return next();
}

function authenticateAdminOrDevice(req, res, next) {
  const cfg = getAuthConfig();
  const authHeader = req.headers.authorization;
  if (cfg.configured && typeof authHeader === 'string' && /^Bearer\s+/i.test(authHeader)) {
    const token = extractBearer(authHeader);
    const identity = verifyAdminToken(token, { allowApiKey: false });
    if (identity && identity.role === 'admin') {
      req.user = identity;
      return next();
    }
  }
  const devRes = resolveDeviceIdentity(req.headers);
  if (devRes.ok) {
    const targetId = sanitizeDeviceId(req.params.id || '');
    if (!targetId || devRes.deviceId === targetId) {
      req.deviceId = devRes.deviceId;
      return next();
    }
    return res.status(403).json({
      error: 'FORBIDDEN',
      message: 'Device may only access its own configuration.',
    });
  }
  if (devRes.status === 503 || devRes.status === 403) {
    return res.status(devRes.status).json({ error: devRes.error, message: devRes.message });
  }
  return res.status(401).json({
    error: 'UNAUTHORIZED',
    message: 'Valid admin JWT or matching device token is required.',
  });
}

function resolveDeviceIdentity(headers, queryToken = '', queryDeviceId = '') {
  const cfg = getAuthConfig();
  const xDevToken = typeof headers['x-device-token'] === 'string' ? headers['x-device-token'].trim() : '';
  const authHeader = headers.authorization || '';
  const token = xDevToken || (authHeader ? extractBearer(authHeader) : String(queryToken || '').trim());
  const explicitId = sanitizeDeviceId(headers['x-device-id'] || queryDeviceId || '');

  if (cfg.deviceTokenEntries.length > 0) {
    const match = token
      ? cfg.deviceTokenEntries.find((entry) => safeEqual(token, entry.token))
      : null;
    if (!match) {
      return { ok: false, status: 401, error: 'INVALID_DEVICE_TOKEN', message: 'Device token rejected.' };
    }
    if (match.boundDeviceId) {
      if (explicitId && explicitId !== match.boundDeviceId) {
        return {
          ok: false,
          status: 403,
          error: 'DEVICE_ID_MISMATCH',
          message: 'Device token is bound to a different device_id.',
        };
      }
      return { ok: true, deviceId: match.boundDeviceId };
    }
    const derivedId =
      explicitId ||
      `device_${crypto.createHash('sha256').update(token).digest('hex').slice(0, 8)}`;
    return { ok: true, deviceId: derivedId };
  }

  // Fail closed in production unless operator explicitly set ALLOW_OPEN_DEVICES=1
  if (isProductionRuntime() && !cfg.allowOpenDevices) {
    return {
      ok: false,
      status: 503,
      error: 'DEVICE_AUTH_NOT_CONFIGURED',
      message: 'Configure DEVICE_TOKEN (or DEVICE_TOKENS) on the server before connecting phones.',
    };
  }

  // Local dev (or explicit ALLOW_OPEN_DEVICES=1)
  const id = explicitId || sanitizeDeviceId(token);
  if (!id) {
    if (isProductionRuntime()) {
      return {
        ok: false,
        status: 401,
        error: 'MISSING_DEVICE_ID',
        message: 'Provide Authorization: Bearer <token>, X-Device-Token, or X-Device-Id header.',
      };
    }
    return {
      ok: true,
      deviceId: `device_${crypto.randomBytes(3).toString('hex')}`,
    };
  }

  return { ok: true, deviceId: id };
}

function authenticateDevice(req, res, next) {
  const result = resolveDeviceIdentity(req.headers);
  if (!result.ok) {
    return res.status(result.status).json({ error: result.error, message: result.message });
  }
  req.deviceId = result.deviceId;
  return next();
}

/** Max age of a signed device request (anti-replay window). */
const DEVICE_SIGNATURE_WINDOW_MS = 5 * 60 * 1000;

/**
 * Verifies `X-EPA-Signature` = HMAC-SHA256(deviceToken, `${X-EPA-Timestamp}.${rawBody}`).
 * Unsigned requests are accepted unless DEVICE_REQUIRE_SIGNATURE=1, so older phones keep
 * working until every device runs a signing build. Signed requests are always verified.
 */
function verifyDeviceSignatureMiddleware(req, res, next) {
  const tsHeader = req.headers['x-epa-timestamp'];
  const sigHeader = req.headers['x-epa-signature'];
  const required = process.env.DEVICE_REQUIRE_SIGNATURE === '1';
  if (!tsHeader && !sigHeader) {
    if (required) {
      return res.status(401).json({ error: 'SIGNATURE_REQUIRED', message: 'Signed device request required.' });
    }
    return next();
  }
  const ts = Number(tsHeader);
  if (!Number.isFinite(ts) || !sigHeader) {
    return res.status(401).json({ error: 'INVALID_SIGNATURE', message: 'Signature headers are malformed.' });
  }
  if (Math.abs(Date.now() - ts) > DEVICE_SIGNATURE_WINDOW_MS) {
    return res.status(401).json({ error: 'SIGNATURE_EXPIRED', message: 'Signed request timestamp is outside the allowed window.' });
  }
  const xDevToken = typeof req.headers['x-device-token'] === 'string' ? req.headers['x-device-token'].trim() : '';
  const authHeader = req.headers.authorization || '';
  const token = xDevToken || (authHeader ? extractBearer(authHeader) : '');
  if (!token) {
    return res.status(401).json({ error: 'INVALID_SIGNATURE', message: 'Device token is required to verify signature.' });
  }
  const body = req.rawBody ? req.rawBody.toString('utf8') : '';
  const expected = crypto.createHmac('sha256', token).update(`${String(tsHeader)}.${body}`).digest('hex');
  if (!safeEqual(String(sigHeader), expected)) {
    return res.status(401).json({ error: 'INVALID_SIGNATURE', message: 'Request signature mismatch.' });
  }
  return next();
}

function signWebhookPayload(bodyStr) {
  const cfg = getAuthConfig();
  if (!cfg.webhookSecret) return null;
  const sig = crypto.createHmac('sha256', cfg.webhookSecret).update(bodyStr).digest('hex');
  return `sha256=${sig}`;
}

module.exports = {
  safeEqual,
  verifyDeviceSignatureMiddleware,
  getAuthConfig,
  getDeviceTokenEntries,
  signJwt,
  verifyJwt,
  verifyAdminToken,
  authenticateAdmin,
  authenticateMerchantOrAdmin,
  authenticateAdminOrDevice,
  authenticateDevice,
  resolveDeviceIdentity,
  sanitizeDeviceId,
  signWebhookPayload,
  isProductionRuntime,
};
