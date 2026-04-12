use axum::{
    async_trait,
    extract::FromRequestParts,
    http::{request::Parts, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use jsonwebtoken::{decode, encode, DecodingKey, EncodingKey, Header, Validation};
use serde::{Deserialize, Serialize};
use std::sync::Arc;
use crate::gateway::GatewayState;
use serde_json::json;
use once_cell::sync::Lazy;

static JWT_SECRET: Lazy<Vec<u8>> = Lazy::new(|| {
    std::env::var("JWT_SECRET")
        .unwrap_or_else(|_| {
            eprintln!("WARNING: JWT_SECRET environment variable not set, using fallback");
            "eksses_enterprise_secret_2026".to_string()
        })
        .into_bytes()
});

#[derive(Debug, Serialize, Deserialize)]
pub struct Claims {
    pub sub: String,
    pub exp: usize,
}

pub fn create_jwt(uid: &str) -> String {
    let expiration = chrono::Utc::now()
        .checked_add_signed(chrono::Duration::days(7))
        .expect("valid timestamp")
        .timestamp();

    let claims = Claims {
        sub: uid.to_owned(),
        exp: expiration as usize,
    };

    encode(&Header::default(), &claims, &EncodingKey::from_secret(&JWT_SECRET)).unwrap()
}

pub struct AuthUser(pub String);

#[async_trait]
impl<S> FromRequestParts<S> for AuthUser
where
    S: Send + Sync,
    Arc<GatewayState>: FromRequestParts<S>,
{
    type Rejection = Response;

    async fn from_request_parts(parts: &mut Parts, _state: &S) -> Result<Self, Self::Rejection> {
        // 1. Check for API Key (ek_live_...)
        if let Some(auth_header) = parts.headers.get("X-API-Key") {
            if let Ok(key) = auth_header.to_str() {
                if key.starts_with("ek_live_") {
                    // TODO: Implement proper API key verification:
                    // 1. Query database for API key record
                    // 2. Verify key is active and not expired
                    // 3. Extract merchant_id from the key record
                    // 4. Return AuthUser with merchant identity
                    // Example:
                    // if let Some(api_key_record) = verify_api_key(key, state).await {
                    //     if api_key_record.active {
                    //         return Ok(AuthUser(api_key_record.merchant_id));
                    //     }
                    // }
                    // For now, accepting any ek_live_ key as placeholder:
                    return Ok(AuthUser("merchant_api".to_string()));
                }
            }
        }

        // 2. Check for JWT (Bearer token)
        let auth_header = parts.headers.get("Authorization")
            .and_then(|h| h.to_str().ok())
            .filter(|h| h.starts_with("Bearer "));

        if let Some(token) = auth_header {
            let token = &token[7..];
            let validation = Validation::default();
            match decode::<Claims>(token, &DecodingKey::from_secret(&JWT_SECRET), &validation) {
                Ok(data) => return Ok(AuthUser(data.claims.sub)),
                Err(_) => (),
            }
        }

        Err((StatusCode::UNAUTHORIZED, Json(json!({ "error": "UNAUTHORIZED_SESSIONS" }))).into_response())
    }
}