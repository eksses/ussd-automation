use serde::{Deserialize, Serialize};
use mongodb::bson::oid::ObjectId;
use std::collections::HashMap;

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct DeviceInfo {
    #[serde(rename = "_id", skip_serializing_if = "Option::is_none")]
    pub id: Option<ObjectId>,
    pub device_id: String,
    pub status: String,
    pub last_seen: i64,
    pub sims: Vec<SimInfo>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct SimInfo {
    pub slot: i32,
    pub carrier: String,
    pub number: String,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct UssdRequest {
    pub execution_id: String,
    pub ussd_code: String,
    pub steps: Vec<String>,
    pub timeout: Option<i64>,
    pub sim_slot: Option<i32>,
    pub grace_period_ms: Option<i64>,
    pub step_cooldown_ms: Option<i64>,
    pub step_input_delay_ms: Option<i64>,
    pub tier2_timeout_ms: Option<i64>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct UssdResponse {
    pub execution_id: String,
    pub status: String,
    pub response: String,
    pub device_id: String,
    pub timestamp: i64,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct SmsLog {
    #[serde(rename = "_id", skip_serializing_if = "Option::is_none")]
    pub id: Option<ObjectId>,
    pub device_id: String,
    pub sender: String,
    pub body: String,
    pub timestamp: i64,
    pub is_payment: bool,
    pub payment_id: Option<ObjectId>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct PaymentMethod {
    #[serde(rename = "_id", skip_serializing_if = "Option::is_none")]
    pub id: Option<ObjectId>,
    pub name: String,
    pub regex: String,
    pub icon: String,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct UssdScript {
    #[serde(rename = "_id", skip_serializing_if = "Option::is_none")]
    pub id: Option<ObjectId>,
    pub name: String,
    pub steps: Vec<String>, // Can contain placeholders like {amount}
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct Payment {
    #[serde(rename = "_id", skip_serializing_if = "Option::is_none")]
    pub id: Option<ObjectId>,
    pub txn_id: String,
    pub amount: String,
    pub sender: String,
    pub method: String,
    pub status: String,
    pub timestamp: i64,
    pub device_id: String,
}
