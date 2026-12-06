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
pub struct AuthConfig {
    pub configured: bool,
    pub missing: Vec<String>,
    pub using_dev_defaults: bool,
    pub admin_username: String,
    pub admin_password: String,
    pub jwt_secret: String,
    pub api_key: String,
    pub webhook_secret: String,
    pub device_tokens: Vec<String>,
    pub is_production: bool,
}

fn load_auth_config() -> AuthConfig {
    let is_prod = std::env::var("EPA_ENV")
        .map(|v| v.eq_ignore_ascii_case("production"))
        .unwrap_or(false)
        || std::env::var("NODE_ENV")
            .map(|v| v.eq_ignore_ascii_case("production"))
            .unwrap_or(false);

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
    let device_tokens: Vec<String> = dev_raw
        .split(',')
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();

    let mut missing = Vec::new();
    let mut using_dev_defaults = false;
    let admin_password;
    let jwt_secret;

    if is_prod {
        if raw_pass.is_empty() {
            missing.push("ADMIN_PASSWORD".to_string());
        }
        if raw_jwt.is_empty() {
            missing.push("JWT_SECRET".to_string());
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

    AuthConfig {
        configured: missing.is_empty(),
        missing,
        using_dev_defaults,
        admin_username,
        admin_password,
        jwt_secret,
        api_key,
        webhook_secret,
        device_tokens,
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
    pub iat: usize,
    pub exp: usize,
}

pub fn create_jwt(uid: &str, ttl_secs: i64) -> Result<String, jsonwebtoken::errors::Error> {
    let cfg = get_auth_config();
    let now = chrono::Utc::now().timestamp();
    let claims = Claims {
        sub: uid.to_owned(),
        iat: now as usize,
        exp: (now + ttl_secs) as usize,
    };
    encode(
        &Header::new(Algorithm::HS256),
        &claims,
        &EncodingKey::from_secret(cfg.jwt_secret.as_bytes()),
    )
}

pub fn verify_admin_token(token: &str) -> Option<String> {
    let cfg = get_auth_config();
    if !cfg.configured || token.is_empty() {
        return None;
    }
    if !cfg.api_key.is_empty() && safe_equal(token, &cfg.api_key) {
        return Some("api_key".to_string());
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
        .get("Authorization")
        .and_then(|h| h.to_str().ok())
        .map(extract_bearer)
        .filter(|s| !s.is_empty())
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
        let matched = !token.is_empty()
            && cfg
                .device_tokens
                .iter()
                .any(|allowed| safe_equal(&token, allowed));
        if !matched {
            return Err((StatusCode::UNAUTHORIZED, "INVALID_DEVICE_TOKEN"));
        }
        let id = explicit_id
            .unwrap_or_else(|| format!("device_{}", &sha256_hex(&token)[..8]));
        return Ok(id);
    }

    if let Some(id) = explicit_id {
        return Ok(id);
    }
    let clean_tok = sanitize_device_id(&token);
    if !clean_tok.is_empty() {
        return Ok(clean_tok);
    }
    if cfg.is_production {
        return Err((StatusCode::UNAUTHORIZED, "MISSING_DEVICE_ID"));
    }
    let short = &uuid::Uuid::new_v4().simple().to_string()[..6];
    Ok(format!("device_{}", short))
}

pub struct AuthUser(pub String);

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
                    "message": format!("Missing required env vars: {}", cfg.missing.join(", "))
                })),
            )
                .into_response());
        }

        if let Some(key_hdr) = parts.headers.get("X-API-Key").and_then(|h| h.to_str().ok()) {
            let key = key_hdr.trim();
            if !key.is_empty() {
                if !cfg.api_key.is_empty() && safe_equal(key, &cfg.api_key) {
                    return Ok(AuthUser("api_key".to_string()));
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
                if let Some(sub) = verify_admin_token(token) {
                    return Ok(AuthUser(sub));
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
