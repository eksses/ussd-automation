use crate::auth::{
    create_jwt, extract_bearer, get_auth_config, resolve_device_id, safe_equal, sanitize_device_id,
    sha256_hex, verify_admin_jwt, AdminOnly, AuthUser, DeviceAuth,
};
use crate::extractor::{
    csv_escape_cell, extract_payment, is_sensitive_var_name, is_valid_webhook_url,
    matches_allowed_sender, redact_steps, validate_extractors, MAX_TEST_TEXT_LEN,
};
use crate::gateway::{
    ingest_sms_batch, ingest_ussd_response, GatewayState, IdempotencyRecord, UssdIngestOutcome,
};
use crate::models::{
    normalize_sender_list, normalize_timestamp_ms, DeviceConfigPatch, DevicePatch, Extractor,
    IncomingSms, PaymentMethod, TriggerRequest, UssdRequest, UssdResponseDoc, UssdScript,
    BURST_WINDOW_MS, COMMAND_TTL_MS, IDEMPOTENCY_TTL_MS, MAX_PENDING_PER_DEVICE,
};
use crate::ratelimit::client_ip;
use crate::storage::VerifyError;
use axum::{
    extract::{ConnectInfo, Path, Query, State},
    http::{header, HeaderMap, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use dashmap::mapref::entry::Entry;
use futures_util::stream::StreamExt;
use mongodb::bson::{doc, oid::ObjectId, to_bson};
use mongodb::options::ReturnDocument;
use regex::Regex;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::net::SocketAddr;
use std::sync::Arc;

pub const ENGINE_VERSION: &str = "2.2.0";

fn rate_limit_resp(retry_after: i64) -> Response {
    let mut resp = (
        StatusCode::TOO_MANY_REQUESTS,
        Json(json!({
            "error": "RATE_LIMITED",
            "message": format!("Too many requests. Retry after {}s.", retry_after),
            "retry_after": retry_after,
        })),
    )
        .into_response();
    if let Ok(val) = axum::http::HeaderValue::from_str(&retry_after.to_string()) {
        resp.headers_mut().insert("retry-after", val);
    }
    resp
}

fn err_resp(status: StatusCode, error: &str, message: impl Into<String>) -> Response {
    (
        status,
        Json(json!({ "error": error, "message": message.into() })),
    )
        .into_response()
}

fn credentials_json() -> Value {
    let cfg = get_auth_config();
    json!({
        "apiKey": if cfg.api_key.is_empty() { Value::Null } else { Value::String(cfg.api_key.clone()) },
        "apiKeyConfigured": !cfg.api_key.is_empty(),
        "webhookSigningConfigured": !cfg.webhook_secret.is_empty(),
        "deviceAuthConfigured": !cfg.device_tokens.is_empty(),
    })
}

pub async fn health() -> impl IntoResponse {
    let cfg = get_auth_config();
    Json(json!({
        "ok": cfg.configured,
        "engine": "rust",
        "version": ENGINE_VERSION,
        "realtime": "websocket",
        "storage": "mongodb",
        "auth_configured": cfg.configured,
        "device_auth_configured": !cfg.device_tokens.is_empty(),
        "timestamp": chrono::Utc::now().timestamp_millis(),
    }))
}

#[derive(Deserialize)]
pub struct LoginRequest {
    pub username: String,
    pub password: String,
}

pub async fn login(
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    State(state): State<Arc<GatewayState>>,
    headers: HeaderMap,
    Json(req): Json<LoginRequest>,
) -> Response {
    let (allowed, _, retry) = state
        .limiter
        .check(&format!("login:{}", client_ip(&headers, peer)), 15, 60_000);
    if !allowed {
        return rate_limit_resp(retry);
    }
    let cfg = get_auth_config();
    if !cfg.configured {
        return err_resp(
            StatusCode::SERVICE_UNAVAILABLE,
            "AUTH_NOT_CONFIGURED",
            "Server authentication environment variables are not configured.",
        );
    }

    let user = req.username.trim().to_lowercase();
    if !user.is_empty()
        && !req.password.is_empty()
        && safe_equal(&user, &cfg.admin_username.to_lowercase())
        && safe_equal(&req.password, &cfg.admin_password)
    {
        let ttl = 7 * 24 * 60 * 60;
        match create_jwt(&cfg.admin_username, ttl) {
            Ok(token) => (
                StatusCode::OK,
                Json(json!({
                    "token": token,
                    "username": cfg.admin_username,
                    "expires_in": ttl
                })),
            )
                .into_response(),
            Err(e) => err_resp(
                StatusCode::INTERNAL_SERVER_ERROR,
                "TOKEN_ERROR",
                e.to_string(),
            ),
        }
    } else {
        err_resp(
            StatusCode::UNAUTHORIZED,
            "INVALID_CREDENTIALS",
            "Invalid username or password.",
        )
    }
}

pub async fn sync_all(_auth: AdminOnly, State(state): State<Arc<GatewayState>>) -> Response {
    let _ = state.db.expire_stale_commands(None).await;
    let now = chrono::Utc::now().timestamp_millis();

    let raw_devs = match state.db.list_devices().await {
        Ok(d) => d,
        Err(e) => return err_resp(StatusCode::INTERNAL_SERVER_ERROR, "DB_ERROR", e.to_string()),
    };
    let mut devices = Vec::with_capacity(raw_devs.len());
    for d in raw_devs {
        let ws_on = state.is_ws_online(&d.device_id);
        let cfg = state.db.get_device_config(&d.device_id).await;
        let mut view = d.into_view(ws_on, now);
        view.config = Some(cfg);
        devices.push(view);
    }
    devices.sort_by(|a, b| {
        (b.status == "online")
            .cmp(&(a.status == "online"))
            .then_with(|| b.last_seen.cmp(&a.last_seen))
    });

    let payments = state
        .db
        .list_payments(None, None, None, 200, 0)
        .await
        .unwrap_or_default();
    let methods: Vec<_> = state
        .db
        .methods
        .read()
        .await
        .iter()
        .cloned()
        .map(|m| m.into_view())
        .collect();

    let mut scripts = Vec::new();
    if let Ok(mut cur) = state
        .db
        .db
        .collection::<UssdScript>("ussd_scripts")
        .find(doc! {})
        .await
    {
        while let Some(Ok(s)) = cur.next().await {
            scripts.push(s.into_view());
        }
    }

    let ussd_logs: Vec<_> = state
        .db
        .list_ussd_history(200)
        .await
        .unwrap_or_default()
        .into_iter()
        .map(|r| r.into_view())
        .collect();
    let sms_logs: Vec<_> = state
        .db
        .list_sms(100)
        .await
        .unwrap_or_default()
        .into_iter()
        .map(|s| s.into_view())
        .collect();
    let device_logs: Vec<_> = state
        .db
        .list_device_logs(200)
        .await
        .unwrap_or_default()
        .into_iter()
        .map(|l| l.into_view())
        .collect();

    Json(json!({
        "server_time": now,
        "engine": "rust",
        "version": ENGINE_VERSION,
        "realtime": "websocket",
        "storage": "mongodb",
        "devices": devices,
        "payments": payments,
        "scripts": scripts,
        "methods": methods,
        "ussd_logs": ussd_logs,
        "sms_logs": sms_logs,
        "device_logs": device_logs,
        "credentials": credentials_json(),
    }))
    .into_response()
}

pub async fn list_devices(_auth: AuthUser, State(state): State<Arc<GatewayState>>) -> Response {
    let now = chrono::Utc::now().timestamp_millis();
    let raw = match state.db.list_devices().await {
        Ok(d) => d,
        Err(e) => return err_resp(StatusCode::INTERNAL_SERVER_ERROR, "DB_ERROR", e.to_string()),
    };
    let mut devices = Vec::with_capacity(raw.len());
    for d in raw {
        let ws_on = state.is_ws_online(&d.device_id);
        let cfg = state.db.get_device_config(&d.device_id).await;
        let mut view = d.into_view(ws_on, now);
        view.config = Some(cfg);
        devices.push(view);
    }
    devices.sort_by(|a, b| {
        (b.status == "online")
            .cmp(&(a.status == "online"))
            .then_with(|| b.last_seen.cmp(&a.last_seen))
    });
    let mut sims = HashMap::new();
    for d in &devices {
        sims.insert(d.device_id.clone(), d.sims.clone());
    }
    Json(json!({ "devices": devices, "sims": sims })).into_response()
}

pub async fn delete_device(
    _auth: AdminOnly,
    Path(id): Path<String>,
    State(state): State<Arc<GatewayState>>,
) -> Response {
    let device_id = sanitize_device_id(&id);
    if device_id.is_empty() {
        return err_resp(StatusCode::BAD_REQUEST, "INVALID_DEVICE_ID", "Invalid device id.");
    }
    match state.db.delete_device(&device_id).await {
        Ok(true) => {
            state.disconnect_device(&device_id);
            state.broadcast_ui(json!({
                "type": "DEVICE_REMOVED",
                "device_id": device_id,
                "timestamp": chrono::Utc::now().timestamp_millis(),
            }));
            Json(json!({ "deleted": true, "device_id": device_id })).into_response()
        }
        Ok(false) => {
            state.disconnect_device(&device_id);
            err_resp(StatusCode::NOT_FOUND, "NOT_FOUND", "Device not found.")
        }
        Err(e) => err_resp(StatusCode::INTERNAL_SERVER_ERROR, "DB_ERROR", e.to_string()),
    }
}

pub async fn get_device_config(
    Path(id): Path<String>,
    headers: HeaderMap,
    State(state): State<Arc<GatewayState>>,
) -> Response {
    let device_id = sanitize_device_id(&id);
    if device_id.is_empty() {
        return err_resp(StatusCode::BAD_REQUEST, "INVALID_DEVICE_ID", "Invalid device id.");
    }
    let bearer = headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .map(extract_bearer)
        .unwrap_or_default();
    let is_admin = !bearer.is_empty() && verify_admin_jwt(&bearer).is_some();

    if !is_admin {
        match resolve_device_id(&headers, None, None) {
            Ok(caller_id) if caller_id == device_id => {}
            Ok(_) => {
                return err_resp(
                    StatusCode::FORBIDDEN,
                    "FORBIDDEN",
                    "Device may only read its own configuration.",
                )
            }
            Err((status, msg)) => return err_resp(status, msg, "Device authentication failed."),
        }
    }

    let config = state.db.get_device_config(&device_id).await;
    Json(json!({ "device_id": device_id, "config": config })).into_response()
}

pub async fn update_device_config(
    _auth: AdminOnly,
    Path(id): Path<String>,
    State(state): State<Arc<GatewayState>>,
    Json(patch): Json<DeviceConfigPatch>,
) -> Response {
    let device_id = sanitize_device_id(&id);
    if device_id.is_empty() {
        return err_resp(StatusCode::BAD_REQUEST, "INVALID_DEVICE_ID", "Invalid device id.");
    }
    match state.db.set_device_config(&device_id, patch).await {
        Ok(config) => {
            let push_msg = serde_json::to_string(&json!({
                "type": "CONFIG_UPDATE",
                "config": config,
            }))
            .unwrap_or_default();
            let pushed = !push_msg.is_empty()
                && state.is_ws_online(&device_id)
                && state.dispatch_to_device(&device_id, push_msg);
            let delivery = if pushed { "websocket" } else { "next_heartbeat" };
            state.broadcast_ui(json!({
                "type": "DEVICE_CONFIG_UPDATED",
                "device_id": device_id,
                "config": config,
                "pushed": pushed,
                "timestamp": chrono::Utc::now().timestamp_millis(),
            }));
            Json(json!({
                "ok": true,
                "device_id": device_id,
                "config": config,
                "delivery": delivery,
            }))
            .into_response()
        }
        Err(e) => err_resp(StatusCode::INTERNAL_SERVER_ERROR, "DB_ERROR", e.to_string()),
    }
}

#[derive(Deserialize)]
pub struct DeviceActionBody {
    pub action: String,
}

pub async fn send_device_action(
    _auth: AdminOnly,
    Path(id): Path<String>,
    State(state): State<Arc<GatewayState>>,
    Json(body): Json<DeviceActionBody>,
) -> Response {
    let device_id = sanitize_device_id(&id);
    if device_id.is_empty() {
        return err_resp(StatusCode::BAD_REQUEST, "INVALID_DEVICE_ID", "Invalid device id.");
    }
    let action = body.action.trim().to_lowercase();
    if !matches!(
        action.as_str(),
        "sync_sms" | "refresh_sims" | "wake_home" | "reconnect" | "ping"
    ) {
        return err_resp(
            StatusCode::BAD_REQUEST,
            "INVALID_ACTION",
            "Allowed actions: sync_sms, refresh_sims, wake_home, reconnect, ping",
        );
    }
    let now = chrono::Utc::now().timestamp_millis();
    let ws_payload = serde_json::to_string(&json!({
        "type": "DEVICE_ACTION",
        "action": action,
        "timestamp": now,
    }))
    .unwrap_or_default();
    if !ws_payload.is_empty()
        && state.is_ws_online(&device_id)
        && state.dispatch_to_device(&device_id, ws_payload)
    {
        return Json(json!({
            "ok": true,
            "device_id": device_id,
            "action": action,
            "delivery": "websocket",
        }))
        .into_response();
    }
    match state.db.enqueue_device_action(&device_id, &action).await {
        Ok(entry) => (
            StatusCode::ACCEPTED,
            Json(json!({
                "ok": true,
                "device_id": device_id,
                "action": action,
                "action_id": entry.id,
                "delivery": "next_heartbeat",
            })),
        )
            .into_response(),
        Err(e) => err_resp(StatusCode::INTERNAL_SERVER_ERROR, "DB_ERROR", e.to_string()),
    }
}

#[derive(Deserialize, Default)]
pub struct HeartbeatQuery {
    pub config_version: Option<i32>,
}

pub async fn device_heartbeat(
    DeviceAuth(device_id): DeviceAuth,
    Query(q): Query<HeartbeatQuery>,
    State(state): State<Arc<GatewayState>>,
    body: Result<Json<DevicePatch>, axum::extract::rejection::JsonRejection>,
) -> Response {
    let mut patch = body.ok().map(|b| b.0).unwrap_or_default();
    let client_ver = patch.config_version.or(q.config_version).unwrap_or(0);
    let ws_on = state.is_ws_online(&device_id);
    patch.transport = Some(if ws_on { "websocket" } else { "http" }.to_string());
    match state.db.upsert_device(&device_id, patch).await {
        Ok(doc) => {
            let now = chrono::Utc::now().timestamp_millis();
            let config = state.db.get_device_config(&device_id).await;
            let actions = state.db.drain_device_actions(&device_id).await;
            let mut view = doc.into_view(ws_on, now);
            view.config = Some(config.clone());
            state.broadcast_ui(json!({
                "type": "DEVICE_STATUS",
                "device_id": device_id,
                "status": view.status,
                "device": view,
                "timestamp": now,
            }));
            let mut payload = json!({
                "ok": true,
                "device_id": device_id,
                "server_time": now,
                "config_version": config.version,
                "actions": actions.into_iter().map(|a| json!({
                    "id": a.id,
                    "action": a.action,
                    "created_at": a.created_at,
                })).collect::<Vec<_>>(),
            });
            if client_ver < config.version {
                if let Some(obj) = payload.as_object_mut() {
                    if let Ok(cfg_val) = serde_json::to_value(&config) {
                        obj.insert("config".to_string(), cfg_val);
                    }
                }
            }
            Json(payload).into_response()
        }
        Err(e) => err_resp(StatusCode::INTERNAL_SERVER_ERROR, "DB_ERROR", e.to_string()),
    }
}

pub async fn pending_tasks(
    DeviceAuth(device_id): DeviceAuth,
    State(state): State<Arc<GatewayState>>,
) -> Response {
    let (allowed, _, retry) = state
        .limiter
        .check(&format!("dev:{}", device_id), 180, 60_000);
    if !allowed {
        return rate_limit_resp(retry);
    }
    let ws_on = state.is_ws_online(&device_id);
    let _ = state
        .db
        .upsert_device(
            &device_id,
            DevicePatch {
                transport: Some(if ws_on { "websocket" } else { "http" }.to_string()),
                ..Default::default()
            },
        )
        .await;
    if state.db.get_device_config(&device_id).await.paused {
        return Json(Vec::<UssdRequest>::new()).into_response();
    }
    match state.db.claim_pending_commands(&device_id, 5).await {
        Ok(tasks) => Json(tasks).into_response(),
        Err(e) => err_resp(StatusCode::INTERNAL_SERVER_ERROR, "DB_ERROR", e.to_string()),
    }
}

#[derive(Deserialize)]
pub struct SubmitUssdResponseBody {
    pub execution_id: String,
    pub status: String,
    #[serde(default)]
    pub response: String,
    #[serde(default)]
    pub timestamp: i64,
}

pub async fn submit_ussd_response(
    DeviceAuth(device_id): DeviceAuth,
    State(state): State<Arc<GatewayState>>,
    Json(body): Json<SubmitUssdResponseBody>,
) -> Response {
    if body.execution_id.trim().is_empty() || body.status.trim().is_empty() {
        return err_resp(
            StatusCode::BAD_REQUEST,
            "INVALID_PAYLOAD",
            "execution_id and status are required.",
        );
    }
    let _ = state
        .db
        .upsert_device(&device_id, DevicePatch::default())
        .await;
    match ingest_ussd_response(
        &state,
        &device_id,
        body.execution_id.trim().to_string(),
        body.status,
        body.response,
        body.timestamp,
    )
    .await
    {
        UssdIngestOutcome::Accepted(pay) => Json(json!({
            "success": true,
            "payment_extracted": pay.is_some(),
            "payment_id": pay.map(|p| p.internal_id),
        }))
        .into_response(),
        UssdIngestOutcome::IgnoredTerminal => Json(json!({
            "success": true,
            "ignored": true,
            "payment_extracted": false,
            "payment_id": Value::Null,
        }))
        .into_response(),
        UssdIngestOutcome::DeviceMismatch => err_resp(
            StatusCode::FORBIDDEN,
            "FORBIDDEN",
            "Execution belongs to a different device.",
        ),
        UssdIngestOutcome::NotFound => err_resp(
            StatusCode::NOT_FOUND,
            "NOT_FOUND",
            "Unknown execution_id.",
        ),
    }
}

pub async fn submit_device_sms(
    DeviceAuth(device_id): DeviceAuth,
    State(state): State<Arc<GatewayState>>,
    Json(body): Json<Value>,
) -> Response {
    let list: Vec<IncomingSms> = if let Some(arr) = body.get("messages").cloned() {
        match serde_json::from_value(arr) {
            Ok(v) => v,
            Err(_) => {
                return err_resp(
                    StatusCode::BAD_REQUEST,
                    "INVALID_PAYLOAD",
                    "messages must be an array of SMS objects.",
                )
            }
        }
    } else {
        match serde_json::from_value::<IncomingSms>(body) {
            Ok(single) => vec![single],
            Err(_) => {
                return err_resp(
                    StatusCode::BAD_REQUEST,
                    "INVALID_PAYLOAD",
                    "Invalid SMS payload.",
                )
            }
        }
    };
    if list.len() > 100 {
        return err_resp(
            StatusCode::BAD_REQUEST,
            "BATCH_TOO_LARGE",
            "Max 100 SMS per request.",
        );
    }
    let _ = state
        .db
        .upsert_device(&device_id, DevicePatch::default())
        .await;
    let (inserted, duplicates, payments_extracted) = ingest_sms_batch(&state, &device_id, list).await;
    Json(json!({
        "success": true,
        "inserted": inserted,
        "duplicates": duplicates,
        "payments_extracted": payments_extracted,
    }))
    .into_response()
}

pub async fn submit_device_logs(
    DeviceAuth(device_id): DeviceAuth,
    State(state): State<Arc<GatewayState>>,
    Json(body): Json<Value>,
) -> Response {
    let now = chrono::Utc::now().timestamp_millis();
    let mut lines: Vec<(String, i64)> = Vec::new();
    if let Some(arr) = body.get("messages").and_then(|v| v.as_array()) {
        if arr.len() > 100 {
            return err_resp(
                StatusCode::BAD_REQUEST,
                "BATCH_TOO_LARGE",
                "Max 100 log lines per request.",
            );
        }
        for item in arr {
            if let Some(s) = item.as_str() {
                lines.push((s.to_string(), now));
            } else if let Some(m) = item.get("message").and_then(|v| v.as_str()) {
                let ts = item.get("timestamp").and_then(|v| v.as_i64()).unwrap_or(now);
                lines.push((m.to_string(), ts));
            }
        }
    } else if let Some(m) = body.get("message").and_then(|v| v.as_str()) {
        let ts = body.get("timestamp").and_then(|v| v.as_i64()).unwrap_or(now);
        lines.push((m.to_string(), ts));
    }

    let count = lines.len();
    for (msg, ts) in &lines {
        state.broadcast_ui(json!({
            "type": "DEVICE_LOG",
            "device_id": device_id,
            "message": msg.chars().take(2000).collect::<String>(),
            "timestamp": normalize_timestamp_ms(*ts),
        }));
    }
    let _ = state.db.add_device_logs(&device_id, lines).await;
    Json(json!({ "success": true, "count": count })).into_response()
}

#[derive(Deserialize, Default)]
pub struct ListQuery {
    pub status: Option<String>,
    pub method: Option<String>,
    pub q: Option<String>,
    pub limit: Option<i64>,
    pub offset: Option<u64>,
}

pub async fn list_sms(
    _auth: AdminOnly,
    Query(q): Query<ListQuery>,
    State(state): State<Arc<GatewayState>>,
) -> Response {
    let limit = q.limit.unwrap_or(100).clamp(1, 250);
    match state.db.list_sms(limit).await {
        Ok(list) => Json(list.into_iter().map(|s| s.into_view()).collect::<Vec<_>>()).into_response(),
        Err(e) => err_resp(StatusCode::INTERNAL_SERVER_ERROR, "DB_ERROR", e.to_string()),
    }
}

pub async fn list_device_logs(
    _auth: AdminOnly,
    Query(q): Query<ListQuery>,
    State(state): State<Arc<GatewayState>>,
) -> Response {
    let limit = q.limit.unwrap_or(200).clamp(1, 500);
    match state.db.list_device_logs(limit).await {
        Ok(list) => Json(list.into_iter().map(|l| l.into_view()).collect::<Vec<_>>()).into_response(),
        Err(e) => err_resp(StatusCode::INTERNAL_SERVER_ERROR, "DB_ERROR", e.to_string()),
    }
}

pub async fn trigger_script(
    _auth: AuthUser,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    State(state): State<Arc<GatewayState>>,
    headers: HeaderMap,
    Json(req): Json<TriggerRequest>,
) -> Response {
    let (allowed, _, retry) = state
        .limiter
        .check(&format!("trigger:{}", client_ip(&headers, peer)), 40, 60_000);
    if !allowed {
        return rate_limit_resp(retry);
    }

    let idemp_key: String = headers
        .get("idempotency-key")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .or_else(|| {
            req.idempotency_key
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from)
        })
        .unwrap_or_default()
        .chars()
        .take(128)
        .collect();

    let device_id = sanitize_device_id(&req.device_id);
    if device_id.is_empty() {
        return err_resp(
            StatusCode::BAD_REQUEST,
            "MISSING_DEVICE_ID",
            "device_id is required.",
        );
    }

    let mut final_ussd = req.ussd_code.unwrap_or_default().trim().to_string();
    let mut raw_steps: Vec<String> = req
        .steps
        .unwrap_or_default()
        .into_iter()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    let mut success_pattern = req.success_pattern.unwrap_or_default().trim().to_string();

    if let Some(sid) = req.script_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let oid = match ObjectId::parse_str(sid) {
            Ok(o) => o,
            Err(_) => {
                return err_resp(
                    StatusCode::NOT_FOUND,
                    "SCRIPT_NOT_FOUND",
                    format!("Script \"{}\" not found.", sid),
                )
            }
        };
        let coll = state.db.db.collection::<UssdScript>("ussd_scripts");
        match coll.find_one(doc! { "_id": oid }).await {
            Ok(Some(s)) => {
                final_ussd = s.ussd_code.trim().to_string();
                raw_steps = s
                    .steps
                    .into_iter()
                    .map(|st| st.trim().to_string())
                    .filter(|st| !st.is_empty())
                    .collect();
                if success_pattern.is_empty() {
                    success_pattern = s.success_pattern.unwrap_or_default().trim().to_string();
                }
            }
            Ok(None) => {
                return err_resp(
                    StatusCode::NOT_FOUND,
                    "SCRIPT_NOT_FOUND",
                    format!("Script \"{}\" not found.", sid),
                )
            }
            Err(e) => return err_resp(StatusCode::INTERNAL_SERVER_ERROR, "DB_ERROR", e.to_string()),
        }
    }

    if raw_steps.len() > 15 {
        return err_resp(
            StatusCode::BAD_REQUEST,
            "TOO_MANY_STEPS",
            "Maximum 15 interactive steps allowed.",
        );
    }

    // Track sensitive variable positions ({{PIN}}, {{PASS}}, {{OTP}}, {{SECRET}}, etc.)
    let mut sens_set: HashSet<usize> = HashSet::new();
    if let Some(indices) = req.sensitive_indices {
        for i in indices {
            if i < raw_steps.len() {
                sens_set.insert(i);
            }
        }
    }
    if let Ok(tpl_re) = Regex::new(r"\{\{([^}]+)\}\}") {
        for (idx, st) in raw_steps.iter().enumerate() {
            for caps in tpl_re.captures_iter(st) {
                if let Some(m) = caps.get(1) {
                    if is_sensitive_var_name(m.as_str()) {
                        sens_set.insert(idx);
                    }
                }
            }
        }
    }

    let mut final_steps = raw_steps;
    if let Some(vars) = req.variables {
        for (k, v) in vars {
            let placeholder = format!("{{{{{}}}}}", k);
            let k_sens = is_sensitive_var_name(&k);
            final_ussd = final_ussd.replace(&placeholder, &v);
            for (idx, step) in final_steps.iter_mut().enumerate() {
                if k_sens && step.contains(&placeholder) {
                    sens_set.insert(idx);
                }
                *step = step.replace(&placeholder, &v);
            }
        }
    }
    let mut sens_indices: Vec<usize> = sens_set.into_iter().collect();
    sens_indices.sort_unstable();
    let masked_steps = redact_steps(&final_steps, &sens_indices);

    if let Ok(tpl_re) = Regex::new(r"\{\{([^}]+)\}\}") {
        let combined = format!("{} {}", final_ussd, final_steps.join(" "));
        let mut seen = HashSet::new();
        let mut missing = Vec::new();
        for caps in tpl_re.captures_iter(&combined) {
            if let Some(m) = caps.get(1) {
                let name = m.as_str().trim().to_string();
                if seen.insert(name.clone()) {
                    missing.push(name);
                }
            }
        }
        if !missing.is_empty() {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({
                    "success": false,
                    "error": "MISSING_VARIABLES",
                    "message": format!("Missing values for template variables: {}", missing.join(", ")),
                    "missing_variables": missing,
                })),
            )
                .into_response();
        }
    }

    let valid_code = Regex::new(r"^[*#0-9+]{2,48}$")
        .map(|r| r.is_match(&final_ussd))
        .unwrap_or(false);
    if !valid_code {
        return err_resp(
            StatusCode::BAD_REQUEST,
            "INVALID_USSD_CODE",
            "ussd_code must be a valid dialer code (digits, *, #, +).",
        );
    }

    let now = chrono::Utc::now().timestamp_millis();
    let burst_fp = sha256_hex(&format!(
        "{}|{}|{}|{}",
        device_id,
        final_ussd,
        final_steps.join("|"),
        req.sim_slot.map(|s| s.to_string()).unwrap_or_default()
    ));

    // Atomic Idempotency-Key reservation BEFORE dispatch prevents TOCTOU double-dial
    if !idemp_key.is_empty() {
        if state.idempotency.len() > 2000 {
            state.idempotency.retain(|_, v| v.expires_at > now);
        }
        match state.idempotency.entry(idemp_key.clone()) {
            Entry::Occupied(mut occ) => {
                let existing = occ.get().clone();
                if existing.expires_at > now {
                    drop(occ);
                    if !existing.request_hash.is_empty() && existing.request_hash != burst_fp {
                        return (
                            StatusCode::CONFLICT,
                            Json(json!({
                                "success": false,
                                "error": "IDEMPOTENCY_KEY_MISMATCH",
                                "message": "Idempotency-Key was already used with a different command payload."
                            })),
                        )
                            .into_response();
                    }
                    if existing.in_progress {
                        return (
                            StatusCode::CONFLICT,
                            Json(json!({
                                "success": false,
                                "error": "IDEMPOTENCY_IN_PROGRESS",
                                "message": "A request with this Idempotency-Key is currently being processed."
                            })),
                        )
                            .into_response();
                    }
                    let mut cached_body = existing.body;
                    if let Some(obj) = cached_body.as_object_mut() {
                        obj.insert("replayed".to_string(), Value::Bool(true));
                    }
                    let st = StatusCode::from_u16(existing.status_code).unwrap_or(StatusCode::OK);
                    let mut resp = (st, Json(cached_body)).into_response();
                    resp.headers_mut()
                        .insert("x-idempotent-replay", HeaderValue::from_static("true"));
                    return resp;
                }
                occ.insert(IdempotencyRecord {
                    request_hash: burst_fp.clone(),
                    in_progress: true,
                    status_code: 0,
                    body: Value::Null,
                    expires_at: now + 60_000,
                });
            }
            Entry::Vacant(vac) => {
                vac.insert(IdempotencyRecord {
                    request_hash: burst_fp.clone(),
                    in_progress: true,
                    status_code: 0,
                    body: Value::Null,
                    expires_at: now + 60_000,
                });
            }
        }
    }

    let release_idemp = |state: &GatewayState, key: &str| {
        if !key.is_empty() {
            state.idempotency.remove_if(key, |_, v| v.in_progress);
        }
    };

    if state.db.get_device_config(&device_id).await.paused {
        release_idemp(&state, &idemp_key);
        return (
            StatusCode::CONFLICT,
            Json(json!({
                "success": false,
                "error": "DEVICE_PAUSED",
                "message": format!("Device \"{}\" is paused via remote configuration.", device_id),
            })),
        )
            .into_response();
    }

    let ws_online = state.is_ws_online(&device_id);
    let http_online = if ws_online {
        false
    } else {
        state
            .db
            .get_device(&device_id)
            .await
            .ok()
            .flatten()
            .map(|d| d.into_view(false, now).status == "online")
            .unwrap_or(false)
    };

    if !ws_online && !http_online {
        release_idemp(&state, &idemp_key);
        return (
            StatusCode::NOT_FOUND,
            Json(json!({
                "success": false,
                "status": "ERROR",
                "error": "DEVICE_OFFLINE",
                "message": format!("Device \"{}\" is not online.", device_id),
            })),
        )
            .into_response();
    }

    if !ws_online {
        let queued_cnt = state.db.count_queued_commands(&device_id).await;
        if queued_cnt >= MAX_PENDING_PER_DEVICE {
            release_idemp(&state, &idemp_key);
            return (
                StatusCode::TOO_MANY_REQUESTS,
                Json(json!({
                    "success": false,
                    "error": "DEVICE_QUEUE_FULL",
                    "message": format!("Device already has {} queued commands (max {}).", queued_cnt, MAX_PENDING_PER_DEVICE),
                })),
            )
                .into_response();
        }
    }

    if idemp_key.is_empty() && !req.allow_duplicate {
        if let Some(prev) = state.bursts.get(&burst_fp) {
            if now - prev.0 < BURST_WINDOW_MS {
                return (
                    StatusCode::CONFLICT,
                    Json(json!({
                        "success": false,
                        "error": "DUPLICATE_BURST",
                        "message": "Identical command sent moments ago. Use Idempotency-Key for safe retries.",
                        "execution_id": prev.1,
                    })),
                )
                    .into_response();
            }
        }
        if state.bursts.len() > 2000 {
            state.bursts.clear();
        }
    }

    let short = &uuid::Uuid::new_v4().simple().to_string()[..6];
    let execution_id = format!("exec_{}_{}", now, short);
    let expires_at = now + COMMAND_TTL_MS;
    let exec_method = req
        .execution_method
        .as_deref()
        .map(|s| s.trim().to_uppercase())
        .filter(|s| matches!(s.as_str(), "AUTO" | "ACCESSIBILITY" | "TELEPHONY"));

    let wire_payload = UssdRequest {
        execution_id: execution_id.clone(),
        ussd_code: final_ussd.clone(),
        steps: final_steps.clone(),
        timeout: Some(req.timeout.unwrap_or(30_000).clamp(3_000, 120_000)),
        sim_slot: req.sim_slot.map(|s| s.clamp(0, 3)),
        grace_period_ms: req.grace_period_ms.map(|v| v.clamp(200, 15_000)),
        step_cooldown_ms: req.step_cooldown_ms.map(|v| v.clamp(200, 15_000)),
        step_input_delay_ms: req.step_input_delay_ms.map(|v| v.clamp(50, 5_000)),
        tier2_timeout_ms: req.tier2_timeout_ms.map(|v| v.clamp(5_000, 120_000)),
        settling_delay_ms: req.settling_delay_ms.map(|v| v.clamp(0, 5_000)),
        execution_method: exec_method,
        expires_at: Some(expires_at),
    };

    let serialized = match serde_json::to_string(&wire_payload) {
        Ok(s) => s,
        Err(e) => {
            release_idemp(&state, &idemp_key);
            return err_resp(StatusCode::INTERNAL_SERVER_ERROR, "SERIALIZE_ERROR", e.to_string());
        }
    };

    let mut stored_payload = wire_payload.clone();
    let (init_delivery, init_status) = if ws_online {
        stored_payload.steps = masked_steps.clone();
        ("websocket", "dispatched")
    } else {
        ("http_poll", "queued")
    };

    // Persist BEFORE dispatching over WebSocket so fast responses never race ahead of DB insert
    if let Err(e) = state
        .db
        .enqueue_command(
            &execution_id,
            &device_id,
            stored_payload,
            sens_indices,
            success_pattern,
            init_delivery,
            init_status,
        )
        .await
    {
        release_idemp(&state, &idemp_key);
        return err_resp(StatusCode::INTERNAL_SERVER_ERROR, "DB_ERROR", e.to_string());
    }

    let sent_ws = if ws_online {
        if state.dispatch_to_device(&device_id, serialized) {
            true
        } else {
            let _ = state.db.requeue_command(&execution_id, &final_steps).await;
            false
        }
    } else {
        false
    };

    let (delivery, cmd_status, resp_status, code, msg) = if sent_ws {
        (
            "websocket",
            "dispatched",
            "DISPATCHED",
            StatusCode::OK,
            format!("Dispatched {} via WebSocket", final_ussd),
        )
    } else {
        (
            "http_poll",
            "queued",
            "QUEUED",
            StatusCode::ACCEPTED,
            format!("Queued {} for device HTTP poll", final_ussd),
        )
    };

    let _ = state
        .db
        .log_ussd(UssdResponseDoc {
            id: None,
            execution_id: execution_id.clone(),
            device_id: device_id.clone(),
            status: cmd_status.to_string(),
            response: msg,
            timestamp: now,
        })
        .await;

    let mut safe_payload = wire_payload;
    safe_payload.steps = masked_steps.clone();

    state.broadcast_ui(json!({
        "type": "COMMAND_DISPATCHED",
        "device_id": device_id,
        "execution_id": execution_id,
        "ussd_code": final_ussd,
        "steps": masked_steps,
        "delivery": delivery,
        "timestamp": now,
    }));

    let body_json = json!({
        "success": true,
        "status": resp_status,
        "delivery": delivery,
        "execution_id": execution_id,
        "expires_at": expires_at,
        "payload": safe_payload,
    });
    if !idemp_key.is_empty() {
        state.idempotency.insert(
            idemp_key,
            IdempotencyRecord {
                request_hash: burst_fp,
                in_progress: false,
                status_code: code.as_u16(),
                body: body_json.clone(),
                expires_at: now + IDEMPOTENCY_TTL_MS,
            },
        );
    } else if !req.allow_duplicate {
        state.bursts.insert(burst_fp, (now, execution_id));
    }

    (code, Json(body_json)).into_response()
}

pub async fn cancel_execution(
    _auth: AuthUser,
    Path(id): Path<String>,
    State(state): State<Arc<GatewayState>>,
) -> Response {
    match state.db.cancel_execution(id.trim()).await {
        Ok(()) => {
            state.broadcast_ui(json!({
                "type": "USSD_RESULT",
                "execution_id": id.trim(),
                "status": "cancelled",
                "response": "Cancelled by operator before device claimed command.",
                "timestamp": chrono::Utc::now().timestamp_millis(),
            }));
            Json(json!({ "ok": true, "execution_id": id.trim(), "status": "cancelled" }))
                .into_response()
        }
        Err((status, code, msg)) => err_resp(status, code, msg),
    }
}

pub async fn get_execution(
    _auth: AuthUser,
    Path(id): Path<String>,
    State(state): State<Arc<GatewayState>>,
) -> Response {
    match state.db.get_execution(&id).await {
        Ok(Some((cmd, logs))) => {
            let log_views: Vec<_> = logs.into_iter().map(|l| l.into_view()).collect();
            let latest = log_views.last();
            Json(json!({
                "execution_id": id,
                "device_id": cmd.as_ref().map(|c| c.device_id.clone()).or_else(|| latest.map(|l| l.device_id.clone())),
                "status": cmd.as_ref().map(|c| c.status.clone()).or_else(|| latest.map(|l| l.status.clone())).unwrap_or_else(|| "unknown".to_string()),
                "delivery": cmd.as_ref().map(|c| c.delivery.clone()),
                "ussd_code": cmd.as_ref().map(|c| c.payload.ussd_code.clone()),
                "steps": cmd.as_ref().map(|c| redact_steps(&c.payload.steps, &c.sensitive_indices)).unwrap_or_default(),
                "created_at": cmd.as_ref().map(|c| c.created_at),
                "updated_at": cmd.as_ref().map(|c| c.updated_at),
                "final_response": cmd.as_ref().and_then(|c| c.final_response.clone()).or_else(|| latest.map(|l| l.response.clone())),
                "logs": log_views,
            }))
            .into_response()
        }
        Ok(None) => err_resp(StatusCode::NOT_FOUND, "NOT_FOUND", "Execution not found."),
        Err(e) => err_resp(StatusCode::INTERNAL_SERVER_ERROR, "DB_ERROR", e.to_string()),
    }
}

pub async fn export_payments_csv(
    _auth: AdminOnly,
    Query(q): Query<ListQuery>,
    State(state): State<Arc<GatewayState>>,
) -> Response {
    let rows = match state
        .db
        .list_payments(q.status.as_deref(), q.method.as_deref(), q.q.as_deref(), 5000, 0)
        .await
    {
        Ok(r) => r,
        Err(e) => return err_resp(StatusCode::INTERNAL_SERVER_ERROR, "DB_ERROR", e.to_string()),
    };
    let mut csv = String::from(
        "timestamp,method,category,status,amount,trx_id,sender,sms_sender,sim_slot,device_id,order_id,webhook_status\n",
    );
    for p in rows {
        let ts_str = <chrono::Utc as chrono::TimeZone>::timestamp_millis_opt(&chrono::Utc, p.timestamp)
            .single()
            .map(|dt| dt.to_rfc3339())
            .unwrap_or_default();
        let sim_str = p
            .sim_slot
            .map(|s| format!("SIM {}", s + 1))
            .unwrap_or_default();
        let cells = [
            ts_str,
            p.method,
            p.category,
            p.status,
            p.amount,
            p.trx_id.unwrap_or_default(),
            p.sender,
            p.sms_sender.unwrap_or_default(),
            sim_str,
            p.device_id,
            p.claimed_reference.unwrap_or_default(),
            p.webhook_status.unwrap_or_default(),
        ];
        for (i, cell) in cells.iter().enumerate() {
            if i > 0 {
                csv.push(',');
            }
            csv.push_str(&csv_escape_cell(cell));
        }
        csv.push('\n');
    }
    let filename = format!(
        "attachment; filename=\"epa-payments-{}.csv\"",
        chrono::Utc::now().format("%Y-%m-%d")
    );
    let mut resp = (StatusCode::OK, csv).into_response();
    resp.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/csv; charset=utf-8"),
    );
    if let Ok(disp) = HeaderValue::from_str(&filename) {
        resp.headers_mut().insert(header::CONTENT_DISPOSITION, disp);
    }
    resp
}

#[derive(Deserialize)]
pub struct UpdatePaymentStatusBody {
    pub status: String,
    pub note: Option<String>,
}

pub async fn update_payment_status(
    _auth: AdminOnly,
    Path(id): Path<String>,
    State(state): State<Arc<GatewayState>>,
    Json(body): Json<UpdatePaymentStatusBody>,
) -> Response {
    match state
        .db
        .update_payment_status(id.trim(), &body.status, body.note)
        .await
    {
        Ok(payment) => {
            state.broadcast_ui(json!({
                "type": "PAYMENT_DETECTED",
                "payment": payment,
                "timestamp": chrono::Utc::now().timestamp_millis(),
            }));
            Json(json!({ "ok": true, "payment": payment })).into_response()
        }
        Err((status, code, msg)) => err_resp(status, code, msg),
    }
}

pub async fn get_payments(
    auth: AuthUser,
    Query(q): Query<ListQuery>,
    State(state): State<Arc<GatewayState>>,
) -> Response {
    let limit = q.limit.unwrap_or(200).clamp(1, 500) as usize;
    let offset = q.offset.unwrap_or(0).min(100_000);
    match state
        .db
        .list_payments(
            q.status.as_deref(),
            q.method.as_deref(),
            q.q.as_deref(),
            limit,
            offset,
        )
        .await
    {
        Ok(mut payments) => {
            if auth.is_api_key {
                for p in &mut payments {
                    p.raw_log.clear();
                }
            }
            Json(payments).into_response()
        }
        Err(e) => err_resp(StatusCode::INTERNAL_SERVER_ERROR, "DB_ERROR", e.to_string()),
    }
}

#[derive(Deserialize)]
pub struct VerifyRequest {
    pub trx_id: Option<String>,
    pub sender_suffix: Option<String>,
    pub method: Option<String>,
    #[serde(alias = "reference")]
    pub order_id: Option<String>,
    #[serde(default)]
    pub exact_amount: bool,
    pub amount: Value,
}

pub async fn verify_payment(
    auth: AuthUser,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    State(state): State<Arc<GatewayState>>,
    headers: HeaderMap,
    Json(req): Json<VerifyRequest>,
) -> Response {
    let (allowed, _, retry) = state
        .limiter
        .check(&format!("verify:{}", client_ip(&headers, peer)), 60, 60_000);
    if !allowed {
        return rate_limit_resp(retry);
    }
    let amount_str = match req.amount {
        Value::String(s) => s,
        Value::Number(n) => n.to_string(),
        _ => String::new(),
    };
    match state
        .db
        .verify_and_claim_payment(
            req.trx_id,
            req.sender_suffix,
            req.method,
            req.order_id,
            req.exact_amount,
            &amount_str,
        )
        .await
    {
        Ok((payment, replayed, overpaid_minor)) => {
            if !replayed {
                state.broadcast_ui(json!({
                    "type": "PAYMENT_DETECTED",
                    "payment": payment,
                    "timestamp": chrono::Utc::now().timestamp_millis(),
                }));
            }
            let mut out_pay = payment;
            if auth.is_api_key {
                out_pay.raw_log.clear();
            }
            let mut resp = (
                StatusCode::OK,
                Json(json!({
                    "status": "SUCCESS",
                    "replayed": replayed,
                    "overpaid_minor": overpaid_minor,
                    "payment": out_pay,
                })),
            )
                .into_response();
            if replayed {
                resp.headers_mut()
                    .insert("x-idempotent-replay", HeaderValue::from_static("true"));
            }
            resp
        }
        Err(VerifyError::NotFound(msg)) => (
            StatusCode::NOT_FOUND,
            Json(json!({ "status": "FAILED", "error": "REJECT_NOT_FOUND", "message": msg })),
        )
            .into_response(),
        Err(VerifyError::BadRequest(code, msg)) => (
            StatusCode::BAD_REQUEST,
            Json(json!({ "status": "FAILED", "error": code, "message": msg })),
        )
            .into_response(),
        Err(VerifyError::Conflict(code, msg)) => (
            StatusCode::CONFLICT,
            Json(json!({ "status": "FAILED", "error": code, "message": msg })),
        )
            .into_response(),
        Err(VerifyError::Gone(msg)) => (
            StatusCode::GONE,
            Json(json!({ "status": "FAILED", "error": "REJECT_EXPIRED", "message": msg })),
        )
            .into_response(),
        Err(VerifyError::Internal(msg)) => err_resp(
            StatusCode::INTERNAL_SERVER_ERROR,
            "INTERNAL_ERROR",
            msg,
        ),
    }
}

#[derive(Deserialize)]
pub struct TestMethodRequest {
    #[serde(default)]
    pub raw_text: String,
    #[serde(default)]
    pub sms_sender: String,
    #[serde(default)]
    pub allowed_senders: Vec<String>,
    #[serde(default)]
    pub extractors: Vec<Extractor>,
}

pub async fn test_method(_auth: AdminOnly, Json(req): Json<TestMethodRequest>) -> Response {
    let raw_text: String = req.raw_text.chars().take(MAX_TEST_TEXT_LEN).collect();
    let allowed = normalize_sender_list(req.allowed_senders);
    let sender_trimmed = req.sms_sender.trim();
    let sender_allowed = if sender_trimmed.is_empty() {
        true
    } else {
        matches_allowed_sender(sender_trimmed, &allowed)
    };
    let mut fields = serde_json::Map::new();
    let mut errors = serde_json::Map::new();
    let mut matched_count = 0usize;

    for ext in &req.extractors {
        let key = {
            let t = ext.field_name.trim();
            if t.is_empty() { "unnamed" } else { t }.to_string()
        };
        match Regex::new(&ext.regex) {
            Ok(re) => {
                let hit = if ext.group_index >= 0 {
                    re.captures(&raw_text)
                        .and_then(|c| c.get(ext.group_index as usize))
                        .map(|m| m.as_str().trim().to_string())
                        .filter(|s| !s.is_empty())
                } else {
                    None
                };
                if let Some(val) = hit {
                    fields.insert(key, Value::String(val));
                    matched_count += 1;
                } else {
                    fields.insert(key, Value::Null);
                }
            }
            Err(e) => {
                fields.insert(key.clone(), Value::Null);
                errors.insert(key, Value::String(e.to_string()));
            }
        }
    }

    let source = if sender_trimmed.is_empty() { "ussd" } else { "sms" };
    let preview = extract_payment(
        &raw_text,
        "sandbox",
        &PaymentMethod {
            id: None,
            name: "sandbox".to_string(),
            identifier: "sandbox".to_string(),
            allowed_senders: allowed,
            extractors: req.extractors,
            webhook_url: None,
            active: true,
            updated_at: 0,
        },
        source,
        sender_trimmed,
        None,
    );

    Json(json!({
        "fields": fields,
        "errors": errors,
        "matched_count": matched_count,
        "sender_allowed": sender_allowed,
        "would_capture_payment": preview.is_some(),
        "preview": preview.map(|p| json!({
            "amount": p.amount,
            "trx_id": p.trx_id,
            "sender": p.sender,
            "category": p.category,
            "status": p.status,
            "fee": p.fee,
            "balance": p.balance,
        })),
    }))
    .into_response()
}

#[derive(Deserialize)]
pub struct SaveMethodRequest {
    pub name: String,
    pub identifier: String,
    #[serde(default)]
    pub allowed_senders: Vec<String>,
    #[serde(default)]
    pub extractors: Vec<Extractor>,
    #[serde(default)]
    pub webhook_url: Option<String>,
    #[serde(default = "default_active")]
    pub active: bool,
}

fn default_active() -> bool {
    true
}

pub async fn add_method(
    _auth: AdminOnly,
    State(state): State<Arc<GatewayState>>,
    Json(req): Json<SaveMethodRequest>,
) -> Response {
    let name = req.name.trim().to_string();
    let identifier = req.identifier.trim().to_lowercase();
    let allowed_senders = normalize_sender_list(req.allowed_senders);
    let webhook_url = req.webhook_url.unwrap_or_default().trim().to_string();

    if name.is_empty() {
        return err_resp(StatusCode::BAD_REQUEST, "INVALID_NAME", "Method name is required.");
    }
    let valid_ident = Regex::new(r"^[a-z0-9][a-z0-9_-]{0,47}$")
        .map(|r| r.is_match(&identifier))
        .unwrap_or(false);
    if !valid_ident {
        return err_resp(
            StatusCode::BAD_REQUEST,
            "INVALID_IDENTIFIER",
            "identifier must be lowercase alphanumeric with _ or -.",
        );
    }
    if !webhook_url.is_empty() && !is_valid_webhook_url(&webhook_url) {
        return err_resp(
            StatusCode::BAD_REQUEST,
            "INVALID_WEBHOOK_URL",
            "webhook_url must be a public http:// or https:// URL without embedded credentials.",
        );
    }

    let clean_ext = match validate_extractors(&req.extractors) {
        Ok(v) => v,
        Err(msg) => return err_resp(StatusCode::BAD_REQUEST, "INVALID_EXTRACTORS", msg),
    };

    let now = chrono::Utc::now().timestamp_millis();
    let ext_bson = match to_bson(&clean_ext) {
        Ok(b) => b,
        Err(e) => return err_resp(StatusCode::INTERNAL_SERVER_ERROR, "SERIALIZE_ERROR", e.to_string()),
    };

    let coll = state.db.db.collection::<PaymentMethod>("payment_methods");
    let saved = match coll
        .find_one_and_update(
            doc! { "identifier": &identifier },
            doc! {
                "$set": {
                    "name": &name,
                    "identifier": &identifier,
                    "allowed_senders": allowed_senders.clone(),
                    "extractors": ext_bson,
                    "webhook_url": &webhook_url,
                    "active": req.active,
                    "updated_at": now,
                }
            },
        )
        .upsert(true)
        .return_document(ReturnDocument::After)
        .await
    {
        Ok(Some(m)) => m,
        Ok(None) => PaymentMethod {
            id: None,
            name,
            identifier,
            allowed_senders,
            extractors: clean_ext,
            webhook_url: Some(webhook_url),
            active: req.active,
            updated_at: now,
        },
        Err(e) => return err_resp(StatusCode::INTERNAL_SERVER_ERROR, "DB_ERROR", e.to_string()),
    };

    let _ = state.db.refresh_methods().await;
    (StatusCode::OK, Json(saved.into_view())).into_response()
}

pub async fn get_methods(_auth: AdminOnly, State(state): State<Arc<GatewayState>>) -> Response {
    let coll = state.db.db.collection::<PaymentMethod>("payment_methods");
    let mut cursor = match coll.find(doc! {}).sort(doc! { "identifier": 1 }).await {
        Ok(c) => c,
        Err(e) => return err_resp(StatusCode::INTERNAL_SERVER_ERROR, "DB_ERROR", e.to_string()),
    };
    let mut methods = Vec::new();
    while let Some(res) = cursor.next().await {
        match res {
            Ok(m) => methods.push(m.into_view()),
            Err(e) => return err_resp(StatusCode::INTERNAL_SERVER_ERROR, "DB_ERROR", e.to_string()),
        }
    }
    Json(methods).into_response()
}

pub async fn delete_method(
    _auth: AdminOnly,
    Path(identifier): Path<String>,
    State(state): State<Arc<GatewayState>>,
) -> Response {
    let key = identifier.trim().to_lowercase();
    let coll = state.db.db.collection::<PaymentMethod>("payment_methods");
    match coll.delete_one(doc! { "identifier": &key }).await {
        Ok(res) if res.deleted_count > 0 => {
            let _ = state.db.refresh_methods().await;
            Json(json!({ "deleted": true, "identifier": key })).into_response()
        }
        Ok(_) => err_resp(StatusCode::NOT_FOUND, "NOT_FOUND", "Payment method not found."),
        Err(e) => err_resp(StatusCode::INTERNAL_SERVER_ERROR, "DB_ERROR", e.to_string()),
    }
}

#[derive(Deserialize)]
pub struct SaveScriptRequest {
    pub id: Option<String>,
    #[serde(rename = "_id")]
    pub mongo_id: Option<Value>,
    pub name: String,
    pub ussd_code: String,
    #[serde(default)]
    pub steps: Vec<String>,
    #[serde(default)]
    pub success_pattern: Option<String>,
}

fn extract_script_oid(id: &Option<String>, mongo_id: &Option<Value>) -> Option<ObjectId> {
    if let Some(s) = id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        if let Ok(oid) = ObjectId::parse_str(s) {
            return Some(oid);
        }
    }
    if let Some(val) = mongo_id {
        if let Some(s) = val.as_str() {
            if let Ok(oid) = ObjectId::parse_str(s.trim()) {
                return Some(oid);
            }
        }
        if let Some(s) = val.get("$oid").and_then(|v| v.as_str()) {
            if let Ok(oid) = ObjectId::parse_str(s.trim()) {
                return Some(oid);
            }
        }
    }
    None
}

pub async fn save_script(
    _auth: AdminOnly,
    State(state): State<Arc<GatewayState>>,
    Json(req): Json<SaveScriptRequest>,
) -> Response {
    let name = req.name.trim().to_string();
    let ussd_code = req.ussd_code.trim().to_string();
    if name.is_empty() || ussd_code.is_empty() {
        return err_resp(
            StatusCode::BAD_REQUEST,
            "INVALID_SCRIPT",
            "name and ussd_code are required.",
        );
    }
    let steps: Vec<String> = req.steps.into_iter().map(|s| s.trim().to_string()).collect();
    let success_pattern = req.success_pattern.unwrap_or_default().trim().to_string();
    let now = chrono::Utc::now().timestamp_millis();

    let coll = state.db.db.collection::<UssdScript>("ussd_scripts");
    if let Some(oid) = extract_script_oid(&req.id, &req.mongo_id) {
        let doc_val = UssdScript {
            id: Some(oid),
            name,
            ussd_code,
            steps,
            success_pattern: Some(success_pattern),
            updated_at: now,
        };
        match coll
            .replace_one(doc! { "_id": oid }, &doc_val)
            .upsert(true)
            .await
        {
            Ok(_) => (StatusCode::OK, Json(doc_val.into_view())).into_response(),
            Err(e) => err_resp(StatusCode::INTERNAL_SERVER_ERROR, "DB_ERROR", e.to_string()),
        }
    } else {
        let oid = ObjectId::new();
        let doc_val = UssdScript {
            id: Some(oid),
            name,
            ussd_code,
            steps,
            success_pattern: Some(success_pattern),
            updated_at: now,
        };
        match coll.insert_one(&doc_val).await {
            Ok(_) => (StatusCode::CREATED, Json(doc_val.into_view())).into_response(),
            Err(e) => err_resp(StatusCode::INTERNAL_SERVER_ERROR, "DB_ERROR", e.to_string()),
        }
    }
}

pub async fn list_scripts(_auth: AuthUser, State(state): State<Arc<GatewayState>>) -> Response {
    let coll = state.db.db.collection::<UssdScript>("ussd_scripts");
    let mut cursor = match coll.find(doc! {}).await {
        Ok(c) => c,
        Err(e) => return err_resp(StatusCode::INTERNAL_SERVER_ERROR, "DB_ERROR", e.to_string()),
    };
    let mut scripts = Vec::new();
    while let Some(res) = cursor.next().await {
        match res {
            Ok(s) => scripts.push(s.into_view()),
            Err(e) => return err_resp(StatusCode::INTERNAL_SERVER_ERROR, "DB_ERROR", e.to_string()),
        }
    }
    Json(scripts).into_response()
}

pub async fn delete_script(
    _auth: AdminOnly,
    Path(id): Path<String>,
    State(state): State<Arc<GatewayState>>,
) -> Response {
    let oid = match ObjectId::parse_str(id.trim()) {
        Ok(o) => o,
        Err(_) => return err_resp(StatusCode::NOT_FOUND, "NOT_FOUND", "Script not found."),
    };
    let coll = state.db.db.collection::<UssdScript>("ussd_scripts");
    match coll.delete_one(doc! { "_id": oid }).await {
        Ok(res) if res.deleted_count > 0 => {
            Json(json!({ "deleted": true, "id": id })).into_response()
        }
        Ok(_) => err_resp(StatusCode::NOT_FOUND, "NOT_FOUND", "Script not found."),
        Err(e) => err_resp(StatusCode::INTERNAL_SERVER_ERROR, "DB_ERROR", e.to_string()),
    }
}

pub async fn get_ussd_history(
    _auth: AdminOnly,
    Query(q): Query<ListQuery>,
    State(state): State<Arc<GatewayState>>,
) -> Response {
    let limit = q.limit.unwrap_or(200).clamp(1, 500);
    match state.db.list_ussd_history(limit).await {
        Ok(list) => Json(list.into_iter().map(|r| r.into_view()).collect::<Vec<_>>()).into_response(),
        Err(e) => err_resp(StatusCode::INTERNAL_SERVER_ERROR, "DB_ERROR", e.to_string()),
    }
}

pub async fn get_credentials(_auth: AdminOnly) -> impl IntoResponse {
    Json(credentials_json())
}
