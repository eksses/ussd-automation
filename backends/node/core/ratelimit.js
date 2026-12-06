'use strict';

const net = require('node:net');

/**
 * Memory-bounded sliding-window rate limiter (zero dependencies).
 * Protects against login brute-force, verify guessing, USSD trigger spam,
 * and unbounded memory growth under random-IP floods.
 */
class SlidingWindowLimiter {
  constructor({ maxBuckets = 5000 } = {}) {
    this.maxBuckets = maxBuckets;
    this.buckets = new Map();
  }

  check(key, limit, windowMs, nowMs = Date.now()) {
    if (process.env.DISABLE_RATE_LIMIT === '1') {
      return { allowed: true, remaining: limit, retryAfterSec: 0 };
    }
    const cutoff = nowMs - windowMs;
    let stamps = this.buckets.get(key);
    if (!stamps) {
      if (this.buckets.size >= this.maxBuckets) {
        this._prune(nowMs, windowMs);
        if (this.buckets.size >= this.maxBuckets) {
          const oldestKey = this.buckets.keys().next().value;
          if (oldestKey !== undefined) this.buckets.delete(oldestKey);
        }
      }
      stamps = [];
      this.buckets.set(key, stamps);
    }

    while (stamps.length > 0 && stamps[0] <= cutoff) {
      stamps.shift();
    }

    if (stamps.length >= limit) {
      const oldest = stamps[0];
      const retryAfterSec = Math.max(1, Math.ceil((oldest + windowMs - nowMs) / 1000));
      return { allowed: false, remaining: 0, retryAfterSec };
    }

    stamps.push(nowMs);
    return { allowed: true, remaining: Math.max(0, limit - stamps.length), retryAfterSec: 0 };
  }

  _prune(nowMs, maxAgeMs) {
    const cutoff = nowMs - maxAgeMs;
    for (const [k, stamps] of this.buckets.entries()) {
      if (stamps.length === 0 || stamps[stamps.length - 1] <= cutoff) {
        this.buckets.delete(k);
      }
    }
  }
}

function getClientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.trim()) {
    return fwd.split(',')[0].trim().slice(0, 64);
  }
  const real = req.headers['x-real-ip'];
  if (typeof real === 'string' && real.trim()) {
    return real.trim().slice(0, 64);
  }
  return String(req.socket?.remoteAddress || 'unknown').slice(0, 64);
}

function createRateLimitMiddleware(limiter, { scope, limit, windowMs, keyFn }) {
  return (req, res, next) => {
    const identity = keyFn ? keyFn(req) : getClientIp(req);
    const key = `${scope}:${identity}`;
    const result = limiter.check(key, limit, windowMs);
    res.setHeader('X-RateLimit-Limit', String(limit));
    res.setHeader('X-RateLimit-Remaining', String(result.remaining));
    if (!result.allowed) {
      res.setHeader('Retry-After', String(result.retryAfterSec));
      return res.status(429).json({
        error: 'RATE_LIMITED',
        message: `Too many requests. Retry after ${result.retryAfterSec}s.`,
        retry_after: result.retryAfterSec,
      });
    }
    return next();
  };
}

function isBlockedPrivateHost(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;

  // ALWAYS block cloud instance metadata endpoints (AWS/GCP/Azure/DO SSRF)
  if (
    host === '169.254.169.254' ||
    host === 'metadata.google.internal' ||
    host === '169.254.170.2' ||
    host === 'fd00:ec2::254'
  ) {
    return true;
  }

  const allowLocal =
    process.env.ALLOW_LOCAL_WEBHOOKS === '1' ||
    process.env.NODE_ENV === 'test';
  if (allowLocal) return false;

  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
    return true;
  }

  const ipVer = net.isIP(host);
  if (ipVer === 4) {
    const parts = host.split('.').map(Number);
    const [a, b] = parts;
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  } else if (ipVer === 6) {
    if (host === '::1' || host === '::' || host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe80')) {
      return true;
    }
  }
  return false;
}

module.exports = {
  SlidingWindowLimiter,
  getClientIp,
  createRateLimitMiddleware,
  isBlockedPrivateHost,
};
