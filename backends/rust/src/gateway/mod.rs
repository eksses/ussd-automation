use crate::auth::{extract_bearer, resolve_device_id, verify_admin_jwt};
use crate::extractor;
use crate::models::{
    normalize_timestamp_ms, sanitize_sim_slot, DevicePatch, IncomingSms, PaymentView, SmsLogDoc,
    UssdResponseDoc,
};
use crate::ratelimit::RateLimiter;
use crate::storage::{CommandTransition, DbState};
use axum::{
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        Query, State,
    },
    http::{HeaderMap, StatusCode},
    response::IntoResponse,
};
use dashmap::DashMap;
use futures_util::{sink::SinkExt, stream::StreamExt};
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use tokio::sync::mpsc;

static NEXT_CONN_ID: AtomicU64 = AtomicU64::new(1);
const MAX_UI_CLIENTS: usize = 100;

#[derive(Clone)]
pub struct ConnectionEntry {
    pub conn_id: u64,
    pub tx: mpsc::UnboundedSender<Message>,
}

#[derive(Clone)]
pub struct IdempotencyRecord {
    pub request_hash: String,
    pub in_progress: bool,
    pub status_code: u16,
    pub body: Value,
    pub expires_at: i64,
}

pub type ConnectionMap = Arc<DashMap<String, ConnectionEntry>>;

pub struct GatewayState {
    pub devices: ConnectionMap,
    pub ui_connections: ConnectionMap,
    pub db: Arc<DbState>,
    pub limiter: Arc<RateLimiter>,
    pub idempotency: Arc<DashMap<String, IdempotencyRecord>>,
    pub bursts: Arc<DashMap<String, (i64, String)>>,
}

impl GatewayState {
    pub fn is_ws_online(&self, device_id: &str) -> bool {
        self.devices.contains_key(device_id)
    }

    pub fn dispatch_to_device(&self, device_id: &str, payload_json: String) -> bool {
        let tx = self.devices.get(device_id).map(|e| e.tx.clone());
        match tx {
            Some(sender) => sender.send(Message::Text(payload_json)).is_ok(),
            None => false,
        }
    }

    pub fn disconnect_device(&self, device_id: &str) {
        if let Some((_, entry)) = self.devices.remove(device_id) {
            let _ = entry.tx.send(Message::Close(None));
        }
    }

    pub fn broadcast_ui(&self, event: Value) {
        let text = match serde_json::to_string(&event) {
            Ok(s) => s,
            Err(_) => return,
        };
        let msg = Message::Text(text);
        let senders: Vec<mpsc::UnboundedSender<Message>> = self
            .ui_connections
            .iter()
            .map(|e| e.value().tx.clone())
            .collect();
        for tx in senders {
            let _ = tx.send(msg.clone());
        }
    }
}

#[derive(Deserialize, Default)]
pub struct WsQuery {
    pub token: Option<String>,
    pub device_id: Option<String>,
}

pub async fn device_handler(
    ws: WebSocketUpgrade,
    State(state): State<Arc<GatewayState>>,
    Query(query): Query<WsQuery>,
    headers: HeaderMap,
) -> impl IntoResponse {
    let device_id = match resolve_device_id(
        &headers,
        query.token.as_deref(),
        query.device_id.as_deref(),
    ) {
        Ok(id) => id,
        Err((status, msg)) => return (status, msg).into_response(),
    };

    tracing::info!("[+] Device connecting: {}", device_id);
    ws.max_message_size(1024 * 1024)
        .on_upgrade(move |socket| handle_device_socket(socket, state, device_id))
        .into_response()
}

pub async fn ui_handler(
    ws: WebSocketUpgrade,
    State(state): State<Arc<GatewayState>>,
    Query(query): Query<WsQuery>,
    headers: HeaderMap,
) -> impl IntoResponse {
    if state.ui_connections.len() >= MAX_UI_CLIENTS {
        return (StatusCode::SERVICE_UNAVAILABLE, "Too many dashboard connections").into_response();
    }
    let token = query
        .token
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .or_else(|| {
            headers
                .get("Authorization")
                .and_then(|h| h.to_str().ok())
                .map(extract_bearer)
        })
        .unwrap_or_default();

    // Only full admin JWT sessions may open live UI socket (blocks scoped merchant API keys)
    if verify_admin_jwt(&token).is_none() {
        return (StatusCode::UNAUTHORIZED, "Unauthorized").into_response();
    }

    let ui_id = format!("ui-{}", uuid::Uuid::new_v4());
    ws.on_upgrade(move |socket| handle_ui_socket(socket, state, ui_id))
        .into_response()
}

async fn handle_device_socket(socket: WebSocket, state: Arc<GatewayState>, device_id: String) {
    let (mut sender, mut receiver) = socket.split();
    let (tx, mut rx) = mpsc::unbounded_channel::<Message>();
    let conn_id = NEXT_CONN_ID.fetch_add(1, Ordering::Relaxed);

    state
        .devices
        .insert(device_id.clone(), ConnectionEntry { conn_id, tx: tx.clone() });

    let now = chrono::Utc::now().timestamp_millis();
    if let Ok(doc) = state
        .db
        .upsert_device(
            &device_id,
            DevicePatch {
                transport: Some("websocket".to_string()),
                ..Default::default()
            },
        )
        .await
    {
        let view = doc.into_view(true, now);
        state.broadcast_ui(json!({
            "type": "DEVICE_STATUS",
            "device_id": device_id,
            "status": "online",
            "device": view,
            "timestamp": now,
        }));
    }

    // Sync remote device config and queued actions immediately on connect
    let init_cfg = state.db.get_device_config(&device_id).await;
    if let Ok(txt) = serde_json::to_string(&json!({ "type": "CONFIG_UPDATE", "config": init_cfg })) {
        let _ = tx.send(Message::Text(txt));
    }
    for act in state.db.drain_device_actions(&device_id).await {
        if let Ok(txt) = serde_json::to_string(&json!({
            "type": "DEVICE_ACTION",
            "action": act.action,
            "timestamp": act.created_at,
        })) {
            let _ = tx.send(Message::Text(txt));
        }
    }

    // Flush queued HTTP commands 1-by-1 with rollback on channel send failure
    if !init_cfg.paused {
        for _ in 0..5 {
            match state.db.claim_pending_commands(&device_id, 1).await {
                Ok(mut batch) if !batch.is_empty() => {
                    let req = batch.remove(0);
                    let ok = serde_json::to_string(&req)
                        .ok()
                        .map(|txt| tx.send(Message::Text(txt)).is_ok())
                        .unwrap_or(false);
                    if !ok {
                        let _ = state.db.requeue_command(&req.execution_id, &req.steps).await;
                        break;
                    }
                }
                _ => break,
            }
        }
    }

    let mut send_task = tokio::spawn(async move {
        let mut ping_interval = tokio::time::interval(std::time::Duration::from_secs(60));
        ping_interval.tick().await;
        loop {
            tokio::select! {
                maybe_msg = rx.recv() => {
                    match maybe_msg {
                        Some(msg) => {
                            let is_close = matches!(msg, Message::Close(_));
                            if sender.send(msg).await.is_err() || is_close {
                                break;
                            }
                        }
                        None => break,
                    }
                }
                _ = ping_interval.tick() => {
                    if sender.send(Message::Ping(vec![])).await.is_err() {
                        break;
                    }
                }
            }
        }
    });

    let recv_state = state.clone();
    let recv_id = device_id.clone();
    let mut recv_task = tokio::spawn(async move {
        while let Some(Ok(msg)) = receiver.next().await {
            if let Message::Text(text) = msg {
                process_device_message(&recv_state, &recv_id, &text).await;
            }
        }
    });

    tokio::select! {
        _ = (&mut send_task) => recv_task.abort(),
        _ = (&mut recv_task) => send_task.abort(),
    };

    // Guarded remove: never clobber a newer reconnected socket for the same device_id
    let removed = state
        .devices
        .remove_if(&device_id, |_, entry| entry.conn_id == conn_id)
        .is_some();

    if removed {
        // Do not resurrect explicitly deleted devices
        let exists = state
            .db
            .get_device(&device_id)
            .await
            .ok()
            .flatten()
            .is_some();
        if exists {
            let off_now = chrono::Utc::now().timestamp_millis();
            let dev_view = state
                .db
                .upsert_device(&device_id, DevicePatch::default())
                .await
                .ok()
                .map(|d| d.into_view(false, off_now));
            state.broadcast_ui(json!({
                "type": "DEVICE_STATUS",
                "device_id": device_id,
                "status": "offline",
                "device": dev_view,
                "timestamp": off_now,
            }));
        }
        tracing::info!("[-] Device disconnected: {}", device_id);
    }
}

async fn handle_ui_socket(socket: WebSocket, state: Arc<GatewayState>, ui_id: String) {
    let (mut sender, mut receiver) = socket.split();
    let (tx, mut rx) = mpsc::unbounded_channel::<Message>();
    let conn_id = NEXT_CONN_ID.fetch_add(1, Ordering::Relaxed);

    state
        .ui_connections
        .insert(ui_id.clone(), ConnectionEntry { conn_id, tx });

    let mut send_task = tokio::spawn(async move {
        let mut ping_interval = tokio::time::interval(std::time::Duration::from_secs(60));
        ping_interval.tick().await;
        loop {
            tokio::select! {
                maybe_msg = rx.recv() => {
                    match maybe_msg {
                        Some(msg) => {
                            if sender.send(msg).await.is_err() {
                                break;
                            }
                        }
                        None => break,
                    }
                }
                _ = ping_interval.tick() => {
                    if sender.send(Message::Ping(vec![])).await.is_err() {
                        break;
                    }
                }
            }
        }
    });

    let mut recv_task = tokio::spawn(async move {
        while let Some(Ok(_)) = receiver.next().await {}
    });

    tokio::select! {
        _ = (&mut send_task) => recv_task.abort(),
        _ = (&mut recv_task) => send_task.abort(),
    };

    state
        .ui_connections
        .remove_if(&ui_id, |_, entry| entry.conn_id == conn_id);
}

pub async fn ingest_sms_batch(
    state: &GatewayState,
    device_id: &str,
    messages: Vec<IncomingSms>,
) -> (usize, usize, usize) {
    let methods = state.db.methods.read().await.clone();
    let mut inserted = 0usize;
    let mut duplicates = 0usize;
    let mut payments = 0usize;

    for raw in messages.into_iter().take(100) {
        let body = raw.body.trim().to_string();
        if body.is_empty() {
            continue;
        }
        let sender = {
            let s = raw.sender.trim();
            if s.is_empty() {
                "Unknown".to_string()
            } else {
                s.chars().take(64).collect()
            }
        };
        let sim_slot = sanitize_sim_slot(raw.sim_slot);
        let ts = normalize_timestamp_ms(raw.timestamp);

        let mut matched_payment = None;
        let mut matched_webhook = None;
        for m in &methods {
            if let Some(mut p) =
                extractor::extract_payment(&body, device_id, m, "sms", &sender, sim_slot)
            {
                let now = chrono::Utc::now().timestamp_millis();
                if ts > 0 && ts < now {
                    p.timestamp = ts;
                }
                matched_payment = Some(p);
                matched_webhook = m.webhook_url.clone();
                break;
            }
        }

        let sms_doc = SmsLogDoc {
            id: None,
            dedup_key: String::new(),
            device_id: device_id.to_string(),
            sender: sender.clone(),
            body: body.clone(),
            sim_slot,
            timestamp: ts,
            is_payment: matched_payment.is_some(),
            payment_id: matched_payment.as_ref().map(|p| p.internal_id.clone()),
        };

        match state.db.save_sms_if_new(sms_doc).await {
            Ok(true) => {
                inserted += 1;
                state.broadcast_ui(json!({
                    "type": "DEVICE_SMS",
                    "device_id": device_id,
                    "sender": sender,
                    "body": body,
                    "sim_slot": sim_slot,
                    "timestamp": ts,
                    "is_payment": matched_payment.is_some(),
                }));

                if let Some(payment) = matched_payment {
                    if let Ok(Some(saved_view)) = state.db.save_payment_if_new(payment).await {
                        payments += 1;
                        state.broadcast_ui(json!({
                            "type": "PAYMENT_DETECTED",
                            "payment": saved_view,
                            "timestamp": chrono::Utc::now().timestamp_millis(),
                        }));
                        extractor::spawn_webhook(matched_webhook, saved_view);
                    }
                }
            }
            Ok(false) => {
                duplicates += 1;
            }
            Err(e) => {
                tracing::error!("SMS persist error: {}", e);
            }
        }
    }

    (inserted, duplicates, payments)
}

pub enum UssdIngestOutcome {
    Accepted(Option<PaymentView>),
    IgnoredTerminal,
    NotFound,
    DeviceMismatch,
}

pub async fn ingest_ussd_response(
    state: &GatewayState,
    device_id: &str,
    execution_id: String,
    status: String,
    response: String,
    timestamp: i64,
) -> UssdIngestOutcome {
    let status_lower = status.trim().to_lowercase();
    let ts = normalize_timestamp_ms(timestamp);

    if status_lower == "heartbeat" {
        let _ = state
            .db
            .upsert_device(device_id, DevicePatch::default())
            .await;
        return UssdIngestOutcome::Accepted(None);
    }

    let final_status = match state
        .db
        .update_command_status(&execution_id, device_id, &status_lower, &response)
        .await
    {
        Ok(CommandTransition::Updated(st)) => st,
        Ok(CommandTransition::AlreadyTerminal) => return UssdIngestOutcome::IgnoredTerminal,
        Ok(CommandTransition::NotFound) => return UssdIngestOutcome::NotFound,
        Ok(CommandTransition::DeviceMismatch) => return UssdIngestOutcome::DeviceMismatch,
        Err(e) => {
            tracing::error!("update_command_status error: {}", e);
            return UssdIngestOutcome::NotFound;
        }
    };

    let doc = UssdResponseDoc {
        id: None,
        execution_id: execution_id.clone(),
        status: final_status.clone(),
        response: response.clone(),
        device_id: device_id.to_string(),
        timestamp: ts,
    };
    let _ = state.db.log_ussd(doc).await;

    state.broadcast_ui(json!({
        "type": "USSD_RESULT",
        "device_id": device_id,
        "execution_id": execution_id,
        "status": final_status,
        "response": response,
        "timestamp": ts,
    }));

    if final_status == "success" || final_status == "success_forced" {
        let methods = state.db.methods.read().await.clone();
        for m in &methods {
            if let Some(payment) =
                extractor::extract_payment(&response, device_id, m, "ussd", "", None)
            {
                if let Ok(Some(saved_view)) = state.db.save_payment_if_new(payment).await {
                    state.broadcast_ui(json!({
                        "type": "PAYMENT_DETECTED",
                        "payment": saved_view,
                        "timestamp": chrono::Utc::now().timestamp_millis(),
                    }));
                    extractor::spawn_webhook(m.webhook_url.clone(), saved_view.clone());
                    return UssdIngestOutcome::Accepted(Some(saved_view));
                }
                break;
            }
        }
    }

    UssdIngestOutcome::Accepted(None)
}

async fn process_device_message(state: &GatewayState, device_id: &str, text: &str) {
    let json_val: Value = match serde_json::from_str(text) {
        Ok(v) => v,
        Err(_) => return,
    };

    let msg_type = json_val
        .get("type")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_uppercase())
        .unwrap_or_default();

    let is_resp = msg_type == "USSD_RESPONSE"
        || (json_val.get("execution_id").is_some() && json_val.get("status").is_some());
    let (allowed, _, _) = if is_resp {
        state
            .limiter
            .check(&format!("ws_resp:{}", device_id), 120, 10_000)
    } else {
        state
            .limiter
            .check(&format!("ws:{}", device_id), 80, 10_000)
    };
    if !allowed {
        return;
    }

    match msg_type.as_str() {
        "DEVICE_INFO" | "HEARTBEAT" => {
            if let Ok(mut patch) = serde_json::from_value::<DevicePatch>(json_val) {
                let has_sims = patch.sims.is_some();
                patch.transport = Some("websocket".to_string());
                if let Ok(doc) = state.db.upsert_device(device_id, patch).await {
                    let now = chrono::Utc::now().timestamp_millis();
                    let view = doc.into_view(true, now);
                    if has_sims {
                        state.broadcast_ui(json!({
                            "type": "DEVICE_SIMS",
                            "device_id": device_id,
                            "sims": view.sims,
                            "timestamp": now,
                        }));
                    }
                    state.broadcast_ui(json!({
                        "type": "DEVICE_STATUS",
                        "device_id": device_id,
                        "status": "online",
                        "device": view,
                        "timestamp": now,
                    }));
                }
            }
        }
        "DEVICE_SMS" => {
            if let Ok(sms) = serde_json::from_value::<IncomingSms>(json_val) {
                ingest_sms_batch(state, device_id, vec![sms]).await;
            }
        }
        "DEVICE_SMS_BATCH" => {
            if let Some(arr) = json_val.get("messages").cloned() {
                if let Ok(list) = serde_json::from_value::<Vec<IncomingSms>>(arr) {
                    ingest_sms_batch(state, device_id, list).await;
                }
            }
        }
        "DEVICE_LOG" => {
            if let Some(msg) = json_val.get("message").and_then(|v| v.as_str()) {
                let ts = json_val
                    .get("timestamp")
                    .and_then(|v| v.as_i64())
                    .unwrap_or_else(|| chrono::Utc::now().timestamp_millis());
                let clean: String = msg.chars().take(2000).collect();
                let _ = state
                    .db
                    .add_device_logs(device_id, vec![(clean.clone(), ts)])
                    .await;
                state.broadcast_ui(json!({
                    "type": "DEVICE_LOG",
                    "device_id": device_id,
                    "message": clean,
                    "timestamp": normalize_timestamp_ms(ts),
                }));
            }
        }
        _ => {
            let exec_id = json_val
                .get("execution_id")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let status = json_val
                .get("status")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty());

            if let (Some(eid), Some(st)) = (exec_id, status) {
                let response = json_val
                    .get("response")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let ts = json_val
                    .get("timestamp")
                    .and_then(|v| v.as_i64())
                    .unwrap_or(0);
                let _ = ingest_ussd_response(
                    state,
                    device_id,
                    eid.to_string(),
                    st.to_string(),
                    response,
                    ts,
                )
                .await;
            }
        }
    }
}
