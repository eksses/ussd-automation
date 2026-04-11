use axum::{
    extract::{ws::{Message, WebSocket, WebSocketUpgrade}, State},
    response::IntoResponse,
};
use futures_util::{sink::SinkExt, stream::StreamExt};
use std::sync::Arc;
use dashmap::DashMap;
use tokio::sync::mpsc;
use crate::models::{DeviceInfo, SmsLog, UssdResponse};
use crate::storage::DbState;
use crate::processor::PaymentProcessor;

pub type ConnectionMap = Arc<DashMap<String, mpsc::UnboundedSender<Message>>>;

pub struct GatewayState {
    pub devices: ConnectionMap,
    pub ui_connections: ConnectionMap,
    pub db: Arc<DbState>,
}

pub async fn device_handler(
    ws: WebSocketUpgrade,
    State(state): State<Arc<GatewayState>>,
    headers: axum::http::HeaderMap,
) -> impl IntoResponse {
    let device_id = headers.get("Authorization")
        .and_then(|h| h.to_str().ok())
        .map(|s| s.replace("Bearer ", ""))
        .unwrap_or_else(|| format!("unknown-{}", uuid::Uuid::new_v4()));

    println!("[+] Device connecting: {}", device_id);
    ws.on_upgrade(move |socket| handle_device_socket(socket, state, device_id))
}

pub async fn ui_handler(
    ws: WebSocketUpgrade,
    State(state): State<Arc<GatewayState>>,
) -> impl IntoResponse {
    let ui_id = format!("ui-{}", uuid::Uuid::new_v4());
    println!("[+] UI Dashboard connecting: {}", ui_id);
    ws.on_upgrade(move |socket| handle_ui_socket(socket, state, ui_id))
}

async fn handle_device_socket(socket: WebSocket, state: Arc<GatewayState>, device_id: String) {
    let (mut sender, mut receiver) = socket.split();
    let (tx, mut rx) = mpsc::unbounded_channel::<Message>();

    state.devices.insert(device_id.clone(), tx);

    // Task to forward messages from internal channel to WebSocket
    let mut send_task = tokio::spawn(async move {
        while let Some(msg) = rx.recv().await {
            if sender.send(msg).await.is_err() {
                break;
            }
        }
    });

    // Task to process incoming messages from device
    let cloned_state = state.clone();
    let cloned_id = device_id.clone();
    let mut recv_task = tokio::spawn(async move {
        while let Some(Ok(msg)) = receiver.next().await {
            if let Message::Text(text) = msg {
                process_device_message(&cloned_state, &cloned_id, &text).await;
            }
        }
    });

    // Wait for either task to finish
    tokio::select! {
        _ = (&mut send_task) => recv_task.abort(),
        _ = (&mut recv_task) => send_task.abort(),
    };

    state.devices.remove(&device_id);
    println!("[-] Device disconnected: {}", device_id);
}

async fn handle_ui_socket(socket: WebSocket, state: Arc<GatewayState>, ui_id: String) {
    let (mut sender, mut receiver) = socket.split();
    let (tx, mut rx) = mpsc::unbounded_channel::<Message>();

    state.ui_connections.insert(ui_id.clone(), tx);

    let mut send_task = tokio::spawn(async move {
        while let Some(msg) = rx.recv().await {
            if sender.send(msg).await.is_err() {
                break;
            }
        }
    });

    let mut recv_task = tokio::spawn(async move {
        while let Some(Ok(_)) = receiver.next().await {
            // UI doesn't send much yet, just keep alive
        }
    });

    tokio::select! {
        _ = (&mut send_task) => recv_task.abort(),
        _ = (&mut recv_task) => send_task.abort(),
    };

    state.ui_connections.remove(&ui_id);
    println!("[-] UI Dashboard disconnected: {}", ui_id);
}

async fn process_device_message(state: &GatewayState, device_id: &str, text: &str) {
    let json: serde_json::Value = match serde_json::from_str(text) {
        Ok(v) => v,
        Err(_) => return,
    };

    match json["type"].as_str() {
        Some("DEVICE_INFO") => {
            if let Ok(info) = serde_json::from_value::<DeviceInfo>(json) {
                let mut info = info;
                info.device_id = device_id.to_string();
                info.last_seen = chrono::Utc::now().timestamp_millis();
                let _ = state.db.save_device_info(info).await;
            }
        }
        Some("DEVICE_SMS") => {
            if let Ok(mut log) = serde_json::from_value::<SmsLog>(json) {
                log.device_id = device_id.to_string();
                
                // Dynamic Regex Check
                let methods = state.db.methods.read().await;
                for (method, re) in methods.iter() {
                    if let Some(payment) = PaymentProcessor::try_parse(&log.body, method, re, device_id) {
                        log.is_payment = true;
                        let _ = state.db.save_payment(payment).await;
                        break;
                    }
                }
                let _ = state.db.log_sms(log).await;
            }
        }
        _ => {
            // USSD Responses
            if let Ok(resp) = serde_json::from_value::<UssdResponse>(json) {
                let mut resp = resp;
                resp.device_id = device_id.to_string();
                let _ = state.db.log_ussd(resp).await;
            }
        }
    }

    // Broadcast event to all connected UI dashboards
    let broadcast_msg = Message::Text(text.to_string());
    for ui in state.ui_connections.iter() {
        let _ = ui.value().send(broadcast_msg.clone());
    }
}
