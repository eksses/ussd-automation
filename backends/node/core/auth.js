'use strict';

const crypto = require('crypto');

// Ephemeral fallback JWT secret for local development only (never used on Vercel/prod).
const EPHEMERAL_DEV_SECRET = crypto.randomBytes(32).toString('hex');
let warnedDevDefaults = false;

function isProductionRuntime() {
  return process.env.VERCEL === '1' || process.env.NODE_ENV === 'production';
}

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const hashA = crypto.createHash('sha256').update(a).digest();
  const hashB = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

function getAuthConfig() {
  const prod = isProductionRuntime();
  const rawUser = (process.env.ADMIN_USERNAME || '').trim();
  const rawPass = process.env.ADMIN_PASSWORD || '';
  const rawJwt = (process.env.JWT_SECRET || '').trim();
  const apiKey = (process.env.API_KEY || '').trim();
  const webhookSecret = (process.env.WEBHOOK_SECRET || '').trim();

  const deviceTokensRaw = process.env.DEVICE_TOKENS || process.env.DEVICE_TOKEN || '';
  const deviceTokens = deviceTokensRaw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  if (prod) {
    const missing = [];
    if (!rawPass) missing.push('ADMIN_PASSWORD');
    if (!rawJwt) missing.push('JWT_SECRET');
    return {
      configured: missing.length === 0,
      missing,
      usingDevDefaults: false,
      adminUsername: rawUser || 'admin',
      adminPassword: rawPass,
      jwtSecret: rawJwt,
      apiKey,
      webhookSecret,
      deviceTokens,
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

  return {
    configured: true,
    missing: [],
    usingDevDefaults,
    adminUsername: rawUser || 'admin',
    adminPassword: rawPass || 'admin123',
    jwtSecret: rawJwt || EPHEMERAL_DEV_SECRET,
    apiKey,
    webhookSecret,
    deviceTokens,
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
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9._:@-]/g, '_').slice(0, 64);
  return cleaned;
}

function verifyAdminToken(token) {
  const cfg = getAuthConfig();
  if (!cfg.configured || !token) return null;

  if (cfg.apiKey && safeEqual(token, cfg.apiKey)) {
    return { sub: 'api_key', role: 'api' };
  }

  const claims = verifyJwt(token, cfg.jwtSecret);
  if (claims && claims.sub) {
    return { sub: String(claims.sub), role: 'admin' };
  }

  return null;
}

function authenticateAdmin(req, res, next) {
  const cfg = getAuthConfig();
  if (!cfg.configured) {
    return res.status(503).json({
      error: 'AUTH_NOT_CONFIGURED',
      message: `Missing required environment variables: ${cfg.missing.join(', ')}`,
    });
  }

  const xApiKey = typeof req.headers['x-api-key'] === 'string' ? req.headers['x-api-key'].trim() : '';
  if (xApiKey) {
    if (cfg.apiKey && safeEqual(xApiKey, cfg.apiKey)) {
      req.user = { sub: 'api_key', role: 'api' };
      return next();
    }
    return res.status(401).json({ error: 'INVALID_API_KEY', message: 'Invalid X-API-Key header.' });
  }

  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string' && /^Bearer\s+/i.test(authHeader)) {
    const token = extractBearer(authHeader);
    const identity = verifyAdminToken(token);
    if (identity) {
      req.user = identity;
      return next();
    }
  }

  return res.status(401).json({
    error: 'UNAUTHORIZED',
    message: 'Valid Bearer JWT or X-API-Key is required.',
  });
}

function authenticateAdminOrDevice(req, res, next) {
  const cfg = getAuthConfig();
  const xApiKey = typeof req.headers['x-api-key'] === 'string' ? req.headers['x-api-key'].trim() : '';
  if (cfg.configured && xApiKey && cfg.apiKey && safeEqual(xApiKey, cfg.apiKey)) {
    req.user = { sub: 'api_key', role: 'api' };
    return next();
  }
  const authHeader = req.headers.authorization;
  if (cfg.configured && typeof authHeader === 'string' && /^Bearer\s+/i.test(authHeader)) {
    const token = extractBearer(authHeader);
    const identity = verifyAdminToken(token);
    if (identity) {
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
  return res.status(401).json({
    error: 'UNAUTHORIZED',
    message: 'Valid admin JWT, X-API-Key, or matching device token is required.',
  });
}

function resolveDeviceIdentity(headers, queryToken = '', queryDeviceId = '') {
  const cfg = getAuthConfig();
  const authHeader = headers.authorization || '';
  const token = authHeader ? extractBearer(authHeader) : String(queryToken || '').trim();
  const explicitId = sanitizeDeviceId(headers['x-device-id'] || queryDeviceId || '');

  if (cfg.deviceTokens.length > 0) {
    const matched = token && cfg.deviceTokens.some((allowed) => safeEqual(token, allowed));
    if (!matched) {
      return { ok: false, status: 401, error: 'INVALID_DEVICE_TOKEN', message: 'Device token rejected.' };
    }
    const derivedId =
      explicitId ||
      `device_${crypto.createHash('sha256').update(token).digest('hex').slice(0, 8)}`;
    return { ok: true, deviceId: derivedId };
  }

  // No shared DEVICE_TOKEN configured.
  const id = explicitId || sanitizeDeviceId(token);
  if (!id) {
    if (isProductionRuntime()) {
      return {
        ok: false,
        status: 401,
        error: 'MISSING_DEVICE_ID',
        message: 'Provide Authorization: Bearer <token> or X-Device-Id header.',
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

function signWebhookPayload(bodyStr) {
  const cfg = getAuthConfig();
  if (!cfg.webhookSecret) return null;
  const sig = crypto.createHmac('sha256', cfg.webhookSecret).update(bodyStr).digest('hex');
  return `sha256=${sig}`;
}

module.exports = {
  safeEqual,
  getAuthConfig,
  signJwt,
  verifyJwt,
  verifyAdminToken,
  authenticateAdmin,
  authenticateAdminOrDevice,
  authenticateDevice,
  resolveDeviceIdentity,
  sanitizeDeviceId,
  signWebhookPayload,
  isProductionRuntime,
};
