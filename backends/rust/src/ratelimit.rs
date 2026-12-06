use axum::http::HeaderMap;
use dashmap::DashMap;
use std::net::SocketAddr;

/// Lock-free bounded sliding-window rate limiter built on DashMap.
pub struct RateLimiter {
    max_keys: usize,
    buckets: DashMap<String, Vec<i64>>,
}

impl RateLimiter {
    pub fn new(max_keys: usize) -> Self {
        Self {
            max_keys,
            buckets: DashMap::new(),
        }
    }

    /// Returns `(allowed, remaining, retry_after_sec)`.
    pub fn check(&self, key: &str, limit: usize, window_ms: i64) -> (bool, usize, i64) {
        if std::env::var("DISABLE_RATE_LIMIT").ok().as_deref() == Some("1") {
            return (true, limit, 0);
        }
        let now = chrono::Utc::now().timestamp_millis();
        let cutoff = now - window_ms;

        if self.buckets.len() >= self.max_keys && !self.buckets.contains_key(key) {
            self.buckets
                .retain(|_, v| v.last().copied().unwrap_or(0) > cutoff);
            if self.buckets.len() >= self.max_keys {
                if let Some(first_key) = self.buckets.iter().next().map(|e| e.key().clone()) {
                    self.buckets.remove(&first_key);
                }
            }
        }

        let mut entry = self.buckets.entry(key.to_string()).or_default();
        entry.retain(|ts| *ts > cutoff);
        if entry.len() >= limit {
            let oldest = entry.first().copied().unwrap_or(now);
            let wait_ms = (oldest + window_ms - now).max(1);
            let retry_sec = (wait_ms + 999) / 1000;
            return (false, 0, retry_sec.max(1));
        }
        entry.push(now);
        (true, limit.saturating_sub(entry.len()), 0)
    }
}

/// Resolves client IP safely. Proxy forwarding headers (`X-Forwarded-For` / `X-Real-IP`)
/// are only trusted when `TRUST_PROXY=1` or `VERCEL=1` is explicitly set.
pub fn client_ip(headers: &HeaderMap, peer: SocketAddr) -> String {
    let trust_proxy = std::env::var("TRUST_PROXY").ok().as_deref() == Some("1")
        || std::env::var("VERCEL").ok().as_deref() == Some("1");
    if trust_proxy {
        if let Some(fwd) = headers
            .get("x-forwarded-for")
            .and_then(|v| v.to_str().ok())
        {
            if let Some(first) = fwd.split(',').next().map(str::trim).filter(|s| !s.is_empty()) {
                return first.chars().take(64).collect();
            }
        }
        if let Some(real) = headers.get("x-real-ip").and_then(|v| v.to_str().ok()) {
            let trimmed = real.trim();
            if !trimmed.is_empty() {
                return trimmed.chars().take(64).collect();
            }
        }
    }
    peer.ip().to_string()
}
