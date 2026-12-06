use axum::{
    async_trait,
    extract::FromRequestParts,
    http::{request::Parts, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use hmac::{Hmac, Mac};
use jsonwebtoken::{decode, encode, Algorithm, DecodingKey, EncodingKey, Header, Validation};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::sync::OnceLock;
use subtle::ConstantTimeEq;

#[derive(Debug, Clone)]
pub struct DeviceTokenEntry {
    pub bound_device_id: Option<String>,
    pub token: String,
}

#[derive(Debug, Clone)]
pub struct AuthConfig {
    pub configured: bool,
    pub admin_username: String,
    pub admin_password: String,
    pub jwt_secret: String,
    pub api_key: String,
    pub webhook_secret: String,
    pub device_tokens: Vec<DeviceTokenEntry>,
    pub allow_open_devices: bool,
    pub is_production: bool,
}

fn parse_device_tokens(raw: &str) -> Vec<DeviceTokenEntry> {
    let mut out = Vec::new();
    for part in raw.split(',') {
        let entry = part.trim();
        if entry.is_empty() {
            continue;
        }
        if let Some(idx) = entry.find(':') {
            if idx > 0 && idx + 1 < entry.len() {
                let dev = sanitize_device_id(&entry[..idx]);
                let tok = entry[idx + 1..].trim().to_string();
                if !dev.is_empty() && !tok.is_empty() {
                    out.push(DeviceTokenEntry {
                        bound_device_id: Some(dev),
                        token: tok,
                    });
                    continue;
                }
            }
        }
        out.push(DeviceTokenEntry {
            bound_device_id: None,
            token: entry.to_string(),
        });
    }
    out
}

fn load_auth_config() -> AuthConfig {
    let is_prod = std::env::var("EPA_ENV")
        .map(|v| v.eq_ignore_ascii_case("production"))
        .unwrap_or(false)
        || std::env::var("NODE_ENV")
            .map(|v| v.eq_ignore_ascii_case("production"))
            .unwrap_or(false)
        || std::env::var("VERCEL").ok().as_deref() == Some("1");

    let admin_username = std::env::var("ADMIN_USERNAME")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "admin".to_string());

    let raw_pass = std::env::var("ADMIN_PASSWORD").unwrap_or_default();
    let raw_jwt = std::env::var("JWT_SECRET")
        .unwrap_or_default()
        .trim()
        .to_string();

    let api_key = std::env::var("API_KEY")
        .unwrap_or_default()
        .trim()
        .to_string();
    let webhook_secret = std::env::var("WEBHOOK_SECRET")
        .unwrap_or_default()
        .trim()
        .to_string();

    let dev_raw = std::env::var("DEVICE_TOKENS")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| std::env::var("DEVICE_TOKEN").ok())
        .unwrap_or_default();
    let device_tokens = parse_device_tokens(&dev_raw);
    let allow_open_devices = std::env::var("ALLOW_OPEN_DEVICES").ok().as_deref() == Some("1");

    let mut configured = true;
    let mut using_dev_defaults = false;
    let admin_password;
    let jwt_secret;

    if is_prod {
        if raw_pass.is_empty() || raw_jwt.len() < 16 {
            configured = false;
        }
        admin_password = raw_pass;
        jwt_secret = raw_jwt;
    } else {
        if raw_pass.is_empty() {
            using_dev_defaults = true;
            admin_password = "admin123".to_string();
        } else {
            admin_password = raw_pass;
        }
        if raw_jwt.is_empty() {
            using_dev_defaults = true;
            jwt_secret = format!("{}{}", uuid::Uuid::new_v4(), uuid::Uuid::new_v4());
        } else {
            jwt_secret = raw_jwt;
        }
    }

    if using_dev_defaults {
        eprintln!("[WARN] Running with local dev defaults (ADMIN_PASSWORD/JWT_SECRET not set). Set explicit env vars in production.");
    }
    if is_prod && device_tokens.is_empty() && !allow_open_devices {
        eprintln!("[WARN] DEVICE_TOKEN/DEVICE_TOKENS not set in production — device endpoints will fail closed with 503.");
    }

    AuthConfig {
        configured,
        admin_username,
        admin_password,
        jwt_secret,
        api_key,
        webhook_secret,
        device_tokens,
        allow_open_devices,
        is_production: is_prod,
    }
}

pub fn get_auth_config() -> &'static AuthConfig {
    static CONFIG: OnceLock<AuthConfig> = OnceLock::new();
    CONFIG.get_or_init(load_auth_config)
}

pub fn sha256_hex(input: &str) -> String {
    hex::encode(Sha256::digest(input.as_bytes()))
}

pub fn safe_equal(a: &str, b: &str) -> bool {
    let ha = Sha256::digest(a.as_bytes());
    let hb = Sha256::digest(b.as_bytes());
    bool::from(ha.as_slice().ct_eq(hb.as_slice()))
}

pub fn sign_webhook_body(body: &str) -> Option<String> {
    let secret = &get_auth_config().webhook_secret;
    if secret.is_empty() {
        return None;
    }
    let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes()).ok()?;
    mac.update(body.as_bytes());
    Some(format!("sha256={}", hex::encode(mac.finalize().into_bytes())))
}

#[derive(Debug, Serialize, Deserialize)]
pub struct Claims {
    pub sub: String,
    #[serde(default)]
    pub jti: String,
    pub iat: usize,
    pub exp: usize,
}

pub fn create_jwt(uid: &str, ttl_secs: i64) -> Result<String, jsonwebtoken::errors::Error> {
    let cfg = get_auth_config();
    let now = chrono::Utc::now().timestamp();
    let claims = Claims {
        sub: uid.to_owned(),
        jti: uuid::Uuid::new_v4().simple().to_string(),
        iat: now as usize,
        exp: (now + ttl_secs) as usize,
    };
    encode(
        &Header::new(Algorithm::HS256),
        &claims,
        &EncodingKey::from_secret(cfg.jwt_secret.as_bytes()),
    )
}

/// Verifies a full admin HS256 JWT only (never accepts a scoped merchant API key).
pub fn verify_admin_jwt(token: &str) -> Option<String> {
    let cfg = get_auth_config();
    if !cfg.configured || token.is_empty() {
        return None;
    }
    let validation = Validation::new(Algorithm::HS256);
    decode::<Claims>(
        token,
        &DecodingKey::from_secret(cfg.jwt_secret.as_bytes()),
        &validation,
    )
    .ok()
    .map(|d| d.claims.sub)
}

pub fn extract_bearer(header_val: &str) -> String {
    let trimmed = header_val.trim();
    if trimmed.len() >= 7 && trimmed[..7].eq_ignore_ascii_case("Bearer ") {
        trimmed[7..].trim().to_string()
    } else {
        trimmed.to_string()
    }
}

pub fn sanitize_device_id(raw: &str) -> String {
    raw.trim()
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | ':' | '@' | '-') {
                c
            } else {
                '_'
            }
        })
        .take(64)
        .collect()
}

pub fn resolve_device_id(
    headers: &HeaderMap,
    query_token: Option<&str>,
    query_device_id: Option<&str>,
) -> Result<String, (StatusCode, &'static str)> {
    let cfg = get_auth_config();
    let token = headers
        .get("X-Device-Token")
        .and_then(|h| h.to_str().ok())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .or_else(|| {
            headers
                .get("Authorization")
                .and_then(|h| h.to_str().ok())
                .map(extract_bearer)
                .filter(|s| !s.is_empty())
        })
        .or_else(|| {
            query_token
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
        })
        .unwrap_or_default();

    let explicit_id = headers
        .get("X-Device-Id")
        .and_then(|h| h.to_str().ok())
        .map(sanitize_device_id)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            query_device_id
                .map(sanitize_device_id)
                .filter(|s| !s.is_empty())
        });

    if !cfg.device_tokens.is_empty() {
        if token.is_empty() {
            return Err((StatusCode::UNAUTHORIZED, "INVALID_DEVICE_TOKEN"));
        }
        let matched = cfg
            .device_tokens
            .iter()
            .find(|entry| safe_equal(&token, &entry.token));
        let entry = match matched {
            Some(e) => e,
            None => return Err((StatusCode::UNAUTHORIZED, "INVALID_DEVICE_TOKEN")),
        };
        if let Some(ref bound) = entry.bound_device_id {
            if let Some(ref req_id) = explicit_id {
                if req_id != bound {
                    return Err((StatusCode::FORBIDDEN, "DEVICE_ID_MISMATCH"));
                }
            }
            return Ok(bound.clone());
        }
        let id = explicit_id
            .unwrap_or_else(|| format!("device_{}", &sha256_hex(&token)[..8]));
        return Ok(id);
    }

    // Fail closed in production when DEVICE_TOKEN(S) is unset unless ALLOW_OPEN_DEVICES=1
    if cfg.is_production && !cfg.allow_open_devices {
        return Err((StatusCode::SERVICE_UNAVAILABLE, "DEVICE_AUTH_NOT_CONFIGURED"));
    }

    if let Some(id) = explicit_id {
        return Ok(id);
    }
    let clean_tok = sanitize_device_id(&token);
    if !clean_tok.is_empty() {
        return Ok(clean_tok);
    }
    let short = &uuid::Uuid::new_v4().simple().to_string()[..6];
    Ok(format!("device_{}", short))
}

/// Allows either a full admin JWT OR a scoped merchant `X-API-Key`.
pub struct AuthUser {
    pub is_api_key: bool,
}

#[async_trait]
impl<S> FromRequestParts<S> for AuthUser
where
    S: Send + Sync,
{
    type Rejection = Response;

    async fn from_request_parts(parts: &mut Parts, _state: &S) -> Result<Self, Self::Rejection> {
        let cfg = get_auth_config();
        if !cfg.configured {
            return Err((
                StatusCode::SERVICE_UNAVAILABLE,
                Json(json!({
                    "error": "AUTH_NOT_CONFIGURED",
                    "message": "Server authentication environment variables are not configured."
                })),
            )
                .into_response());
        }

        if let Some(key_hdr) = parts.headers.get("X-API-Key").and_then(|h| h.to_str().ok()) {
            let key = key_hdr.trim();
            if !key.is_empty() {
                if !cfg.api_key.is_empty() && safe_equal(key, &cfg.api_key) {
                    return Ok(AuthUser { is_api_key: true });
                }
                return Err((
                    StatusCode::UNAUTHORIZED,
                    Json(json!({ "error": "INVALID_API_KEY", "message": "Invalid X-API-Key header." })),
                )
                    .into_response());
            }
        }

        if let Some(auth_hdr) = parts
            .headers
            .get("Authorization")
            .and_then(|h| h.to_str().ok())
        {
            if auth_hdr.len() >= 7 && auth_hdr[..7].eq_ignore_ascii_case("Bearer ") {
                let token = auth_hdr[7..].trim();
                if verify_admin_jwt(token).is_some() {
                    return Ok(AuthUser { is_api_key: false });
                }
                if !cfg.api_key.is_empty() && safe_equal(token, &cfg.api_key) {
                    return Ok(AuthUser { is_api_key: true });
                }
            }
        }

        Err((
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "UNAUTHORIZED", "message": "Valid Bearer JWT or X-API-Key is required." })),
        )
            .into_response())
    }
}

/// Requires a full admin JWT session (explicitly rejects scoped merchant `X-API-Key` with 403).
pub struct AdminOnly;

#[async_trait]
impl<S> FromRequestParts<S> for AdminOnly
where
    S: Send + Sync,
{
    type Rejection = Response;

    async fn from_request_parts(parts: &mut Parts, _state: &S) -> Result<Self, Self::Rejection> {
        let cfg = get_auth_config();
        if !cfg.configured {
            return Err((
                StatusCode::SERVICE_UNAVAILABLE,
                Json(json!({
                    "error": "AUTH_NOT_CONFIGURED",
                    "message": "Server authentication environment variables are not configured."
                })),
            )
                .into_response());
        }

        if let Some(key_hdr) = parts.headers.get("X-API-Key").and_then(|h| h.to_str().ok()) {
            let key = key_hdr.trim();
            if !key.is_empty() {
                if !cfg.api_key.is_empty() && safe_equal(key, &cfg.api_key) {
                    return Err((
                        StatusCode::FORBIDDEN,
                        Json(json!({
                            "error": "ADMIN_ONLY",
                            "message": "This endpoint requires an admin JWT session; scoped merchant API keys are not permitted."
                        })),
                    )
                        .into_response());
                }
                return Err((
                    StatusCode::UNAUTHORIZED,
                    Json(json!({ "error": "INVALID_API_KEY", "message": "Invalid X-API-Key header." })),
                )
                    .into_response());
            }
        }

        if let Some(auth_hdr) = parts
            .headers
            .get("Authorization")
            .and_then(|h| h.to_str().ok())
        {
            if auth_hdr.len() >= 7 && auth_hdr[..7].eq_ignore_ascii_case("Bearer ") {
                let token = auth_hdr[7..].trim();
                if verify_admin_jwt(token).is_some() {
                    return Ok(AdminOnly);
                }
                if !cfg.api_key.is_empty() && safe_equal(token, &cfg.api_key) {
                    return Err((
                        StatusCode::FORBIDDEN,
                        Json(json!({
                            "error": "ADMIN_ONLY",
                            "message": "This endpoint requires an admin JWT session; scoped merchant API keys are not permitted."
                        })),
                    )
                        .into_response());
                }
            }
        }

        Err((
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "UNAUTHORIZED", "message": "Valid admin Bearer JWT is required." })),
        )
            .into_response())
    }
}

pub struct DeviceAuth(pub String);

#[async_trait]
impl<S> FromRequestParts<S> for DeviceAuth
where
    S: Send + Sync,
{
    type Rejection = Response;

    async fn from_request_parts(parts: &mut Parts, _state: &S) -> Result<Self, Self::Rejection> {
        match resolve_device_id(&parts.headers, None, None) {
            Ok(id) => Ok(DeviceAuth(id)),
            Err((status, code)) => Err((
                status,
                Json(json!({ "error": code, "message": "Device authentication failed." })),
            )
                .into_response()),
        }
    }
}
