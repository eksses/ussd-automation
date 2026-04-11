use axum::{
    extract::{State},
    Json, response::IntoResponse,
    http::StatusCode,
};
use serde_json::{json, Value};
use crate::gateway::{GatewayState};
use crate::models::{UssdRequest, PaymentMethod, UssdScript};
use std::sync::Arc;
use mongodb::bson::doc;

pub async fn list_devices(State(state): State<Arc<GatewayState>>) -> impl IntoResponse {
    let mut devs = Vec::new();
    for dev in state.devices.iter() {
        devs.push(dev.key().clone());
    }
    Json(json!({ "devices": devs }))
}

pub async fn trigger_ussd(
    State(_state): State<Arc<GatewayState>>,
    Json(_req): Json<UssdRequest>,
) -> impl IntoResponse {
    // let device_id = _req.execution_id.split('_').last().unwrap_or("unknown"); 
    StatusCode::OK
}


pub async fn get_payments(State(state): State<Arc<GatewayState>>) -> impl IntoResponse {
    let coll = state.db.db.collection::<Value>("payments");
    let mut cursor = coll.find(doc! {}).await.unwrap();
    let mut payments = Vec::new();
    while let Some(p) = futures_util::stream::StreamExt::next(&mut cursor).await {
        payments.push(p.unwrap());
    }
    Json(payments)
}

pub async fn add_method(
    State(state): State<Arc<GatewayState>>,
    Json(method): Json<PaymentMethod>,
) -> impl IntoResponse {
    let coll = state.db.db.collection::<PaymentMethod>("payment_methods");
    coll.insert_one(method).await.unwrap();
    let _ = state.db.refresh_methods().await;
    StatusCode::CREATED
}

pub async fn list_scripts(State(state): State<Arc<GatewayState>>) -> impl IntoResponse {
    let coll = state.db.db.collection::<UssdScript>("ussd_scripts");
    let mut cursor = coll.find(doc! {}).await.unwrap();
    let mut scripts = Vec::new();
    while let Some(s) = futures_util::stream::StreamExt::next(&mut cursor).await {
        scripts.push(s.unwrap());
    }
    Json(scripts)
}
