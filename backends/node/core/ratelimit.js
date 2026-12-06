'use strict';

const dns = require('node:dns').promises;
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

/**
 * Only trusts proxy-supplied client IP headers (`X-Forwarded-For` / `X-Real-IP`)
 * when running behind Vercel (`VERCEL=1`) or explicit `TRUST_PROXY=1`.
 * On direct VPS installs this prevents spoofed-header rate-limit bypasses.
 */
function getClientIp(req) {
  const trustProxy = process.env.TRUST_PROXY === '1' || process.env.VERCEL === '1';
  if (trustProxy) {
    const fwd = req.headers['x-forwarded-for'];
    if (typeof fwd === 'string' && fwd.trim()) {
      return fwd.split(',')[0].trim().slice(0, 64);
    }
    const real = req.headers['x-real-ip'];
    if (typeof real === 'string' && real.trim()) {
      return real.trim().slice(0, 64);
    }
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

function isMetadataIp(ipStr) {
  const h = String(ipStr || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (
    h === '169.254.169.254' ||
    h === '169.254.170.2' ||
    h === 'fd00:ec2::254' ||
    h === '::ffff:169.254.169.254' ||
    h === '::ffff:a9fe:a9fe' ||
    h === '::ffff:169.254.170.2' ||
    h === '::ffff:a9fe:aa02'
  ) {
    return true;
  }
  return false;
}

function isPrivateIpv4(ip4) {
  const parts = ip4.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true; // link-local & cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
  if (a === 192 && b === 168) return true; // RFC1918
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT (RFC6598)
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmark
  if (a >= 224) return true; // multicast & reserved
  return false;
}

function extractMappedIpv4(ip6) {
  const lower = ip6.toLowerCase();
  const dotted = lower.match(/^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
  if (dotted) return dotted[1];
  const hex = lower.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (hex) {
    const hi = parseInt(hex[1], 16);
    const lo = parseInt(hex[2], 16);
    return `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
  }
  return null;
}

function isBlockedPrivateIp(ipStr) {
  const host = String(ipStr || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (isMetadataIp(host)) return true;

  const allowLocal =
    process.env.ALLOW_LOCAL_WEBHOOKS === '1' ||
    process.env.NODE_ENV === 'test';
  if (allowLocal) return false;

  const ipVer = net.isIP(host);
  if (ipVer === 4) return isPrivateIpv4(host);
  if (ipVer === 6) {
    const mapped = extractMappedIpv4(host);
    if (mapped) return isPrivateIpv4(mapped);
    if (
      host === '::1' ||
      host === '::' ||
      host.startsWith('fc') ||
      host.startsWith('fd') ||
      host.startsWith('fe8') ||
      host.startsWith('fe9') ||
      host.startsWith('fea') ||
      host.startsWith('feb') ||
      host.startsWith('ff')
    ) {
      return true;
    }
  }
  return false;
}

function isBlockedPrivateHost(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;

  // ALWAYS block cloud instance metadata endpoints (even when ALLOW_LOCAL_WEBHOOKS=1)
  if (
    isMetadataIp(host) ||
    host === 'metadata.google.internal' ||
    host === 'metadata.goog' ||
    host === 'metadata'
  ) {
    return true;
  }

  const allowLocal =
    process.env.ALLOW_LOCAL_WEBHOOKS === '1' ||
    process.env.NODE_ENV === 'test';
  if (allowLocal) return false;

  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return true;
  }

  if (net.isIP(host) !== 0) {
    return isBlockedPrivateIp(host);
  }
  return false;
}

/**
 * Resolves DNS right before outbound webhook delivery to block DNS rebinding
 * onto loopback, RFC1918, CGNAT, IPv6 ULA/link-local, or cloud metadata IPs.
 */
async function isSafeResolvedWebhookHost(hostname) {
  const clean = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (isBlockedPrivateHost(clean)) return false;
  if (net.isIP(clean) !== 0) return !isBlockedPrivateIp(clean);

  try {
    const records = await dns.lookup(clean, { all: true, verbatim: true });
    if (!Array.isArray(records) || records.length === 0) return false;
    for (const rec of records) {
      if (isBlockedPrivateIp(rec.address)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

module.exports = {
  SlidingWindowLimiter,
  getClientIp,
  createRateLimitMiddleware,
  isBlockedPrivateIp,
  isBlockedPrivateHost,
  isSafeResolvedWebhookHost,
};
