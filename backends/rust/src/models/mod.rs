use mongodb::bson::oid::ObjectId;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

pub const ONLINE_TTL_MS: i64 = 45_000;
pub const COMMAND_TTL_MS: i64 = 120_000;
pub const DISPATCHED_TIMEOUT_MS: i64 = 180_000;
pub const ACTION_TTL_MS: i64 = 120_000;
pub const IDEMPOTENCY_TTL_MS: i64 = 10 * 60_000;
pub const BURST_WINDOW_MS: i64 = 3_000;
pub const MAX_PENDING_PER_DEVICE: u64 = 10;
pub const PAYMENT_WINDOW_MS: i64 = 48 * 60 * 60 * 1000;

pub fn normalize_sender_list(raw: Vec<String>) -> Vec<String> {
    let mut out = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for item in raw {
        let trimmed: String = item.trim().chars().take(48).collect();
        if trimmed.is_empty() {
            continue;
        }
        let key = trimmed.to_lowercase();
        if seen.insert(key) {
            out.push(trimmed);
            if out.len() >= 32 {
                break;
            }
        }
    }
    out
}

pub fn sanitize_sim_slot(slot: Option<i32>) -> Option<i32> {
    slot.filter(|s| (0..=3).contains(s))
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct DeviceConfig {
    pub version: i32,
    pub updated_at: i64,
    pub transport_mode: String,
    pub execution_method: String,
    pub default_sim_slot: i32,
    pub sms_forward_enabled: bool,
    #[serde(default)]
    pub sms_sender_allowlist: Vec<String>,
    pub remote_debug_logs: bool,
    pub auto_wake_and_home: bool,
    pub dismiss_after_ussd: bool,
    pub keep_awake_on_charge: bool,
    pub paused: bool,
    pub inter_command_delay_ms: i64,
    pub poll_active_ms: i64,
    pub poll_idle_ms: i64,
    pub poll_deep_ms: i64,
    pub grace_period_ms: i64,
    pub step_cooldown_ms: i64,
    pub step_input_delay_ms: i64,
    pub tier2_timeout_ms: i64,
    pub settling_delay_ms: i64,
}

impl Default for DeviceConfig {
    fn default() -> Self {
        Self {
            version: 1,
            updated_at: 0,
            transport_mode: "AUTO".to_string(),
            execution_method: "AUTO".to_string(),
            default_sim_slot: -1,
            sms_forward_enabled: true,
            sms_sender_allowlist: Vec::new(),
            remote_debug_logs: false,
            auto_wake_and_home: true,
            dismiss_after_ussd: true,
            keep_awake_on_charge: false,
            paused: false,
            inter_command_delay_ms: 1500,
            poll_active_ms: 4000,
            poll_idle_ms: 12000,
            poll_deep_ms: 25000,
            grace_period_ms: 2000,
            step_cooldown_ms: 2000,
            step_input_delay_ms: 350,
            tier2_timeout_ms: 35000,
            settling_delay_ms: 600,
        }
    }
}

#[derive(Debug, Deserialize, Default, Clone)]
pub struct DeviceConfigPatch {
    pub transport_mode: Option<String>,
    pub execution_method: Option<String>,
    pub default_sim_slot: Option<i32>,
    pub sms_forward_enabled: Option<bool>,
    pub sms_sender_allowlist: Option<Vec<String>>,
    pub remote_debug_logs: Option<bool>,
    pub auto_wake_and_home: Option<bool>,
    pub dismiss_after_ussd: Option<bool>,
    pub keep_awake_on_charge: Option<bool>,
    pub paused: Option<bool>,
    pub inter_command_delay_ms: Option<i64>,
    pub poll_active_ms: Option<i64>,
    pub poll_idle_ms: Option<i64>,
    pub poll_deep_ms: Option<i64>,
    pub grace_period_ms: Option<i64>,
    pub step_cooldown_ms: Option<i64>,
    pub step_input_delay_ms: Option<i64>,
    pub tier2_timeout_ms: Option<i64>,
    pub settling_delay_ms: Option<i64>,
}

impl DeviceConfig {
    pub fn apply_patch(mut self, patch: DeviceConfigPatch, now_ms: i64) -> Self {
        if let Some(t) = patch.transport_mode {
            let u = t.trim().to_uppercase();
            if matches!(u.as_str(), "AUTO" | "WEBSOCKET" | "HTTP_POLL") {
                self.transport_mode = u;
            }
        }
        if let Some(m) = patch.execution_method {
            let u = m.trim().to_uppercase();
            if matches!(u.as_str(), "AUTO" | "ACCESSIBILITY" | "TELEPHONY") {
                self.execution_method = u;
            }
        }
        if let Some(s) = patch.default_sim_slot {
            self.default_sim_slot = s.clamp(-1, 3);
        }
        if let Some(v) = patch.sms_forward_enabled {
            self.sms_forward_enabled = v;
        }
        if let Some(list) = patch.sms_sender_allowlist {
            self.sms_sender_allowlist = normalize_sender_list(list);
        }
        if let Some(v) = patch.remote_debug_logs {
            self.remote_debug_logs = v;
        }
        if let Some(v) = patch.auto_wake_and_home {
            self.auto_wake_and_home = v;
        }
        if let Some(v) = patch.dismiss_after_ussd {
            self.dismiss_after_ussd = v;
        }
        if let Some(v) = patch.keep_awake_on_charge {
            self.keep_awake_on_charge = v;
        }
        if let Some(v) = patch.paused {
            self.paused = v;
        }
        if let Some(v) = patch.inter_command_delay_ms {
            self.inter_command_delay_ms = v.clamp(250, 15_000);
        }
        if let Some(v) = patch.poll_active_ms {
            self.poll_active_ms = v.clamp(2_000, 15_000);
        }
        if let Some(v) = patch.poll_idle_ms {
            self.poll_idle_ms = v.clamp(4_000, 30_000);
        }
        if let Some(v) = patch.poll_deep_ms {
            self.poll_deep_ms = v.clamp(8_000, 38_000);
        }
        if let Some(v) = patch.grace_period_ms {
            self.grace_period_ms = v.clamp(300, 15_000);
        }
        if let Some(v) = patch.step_cooldown_ms {
            self.step_cooldown_ms = v.clamp(300, 15_000);
        }
        if let Some(v) = patch.step_input_delay_ms {
            self.step_input_delay_ms = v.clamp(50, 5_000);
        }
        if let Some(v) = patch.tier2_timeout_ms {
            self.tier2_timeout_ms = v.clamp(5_000, 120_000);
        }
        if let Some(v) = patch.settling_delay_ms {
            self.settling_delay_ms = v.clamp(0, 5_000);
        }
        if self.poll_idle_ms < self.poll_active_ms {
            self.poll_idle_ms = self.poll_active_ms;
        }
        if self.poll_deep_ms < self.poll_idle_ms {
            self.poll_deep_ms = self.poll_idle_ms;
        }
        self.version = self.version.max(0) + 1;
        self.updated_at = now_ms;
        self
    }
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct DeviceConfigDoc {
    pub device_id: String,
    pub config: DeviceConfig,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct DeviceActionDoc {
    pub id: String,
    pub device_id: String,
    pub action: String,
    pub created_at: i64,
    pub expires_at: i64,
}

pub fn normalize_timestamp_ms(ts: i64) -> i64 {
    if ts <= 0 {
        return chrono::Utc::now().timestamp_millis();
    }
    if ts < 1_000_000_000_000 {
        ts.saturating_mul(1000)
    } else {
        ts
    }
}

fn default_true() -> bool {
    true
}

fn default_group_index() -> i32 {
    1
}

#[derive(Debug, Serialize, Deserialize, Clone, Default)]
pub struct SimInfo {
    #[serde(default)]
    pub slot: i32,
    #[serde(default)]
    pub carrier: String,
    #[serde(default)]
    pub number: String,
}

#[derive(Debug, Serialize, Deserialize, Clone, Default)]
pub struct DevicePatch {
    pub sims: Option<Vec<SimInfo>>,
    pub battery_level: Option<i32>,
    pub is_charging: Option<bool>,
    pub battery_temp_c: Option<f64>,
    pub signal_level: Option<i32>,
    pub is_screen_on: Option<bool>,
    pub is_locked: Option<bool>,
    pub is_device_secure: Option<bool>,
    pub queue_size: Option<i32>,
    pub config_version: Option<i32>,
    pub model: Option<String>,
    pub app_version: Option<String>,
    pub transport: Option<String>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct DeviceDoc {
    #[serde(rename = "_id", skip_serializing_if = "Option::is_none")]
    pub id: Option<ObjectId>,
    #[serde(default)]
    pub device_id: String,
    #[serde(default)]
    pub transport: String,
    #[serde(default)]
    pub last_seen: i64,
    #[serde(default)]
    pub battery_level: Option<i32>,
    #[serde(default)]
    pub is_charging: Option<bool>,
    #[serde(default)]
    pub battery_temp_c: Option<f64>,
    #[serde(default)]
    pub signal_level: Option<i32>,
    #[serde(default)]
    pub is_screen_on: Option<bool>,
    #[serde(default)]
    pub is_locked: Option<bool>,
    #[serde(default)]
    pub is_device_secure: Option<bool>,
    #[serde(default)]
    pub queue_size: Option<i32>,
    #[serde(default)]
    pub config_version: Option<i32>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub app_version: Option<String>,
    #[serde(default)]
    pub sims: Vec<SimInfo>,
}

#[derive(Debug, Serialize, Clone)]
pub struct DeviceView {
    pub device_id: String,
    pub status: String,
    pub transport: String,
    pub last_seen: i64,
    pub battery_level: Option<i32>,
    pub is_charging: Option<bool>,
    pub battery_temp_c: Option<f64>,
    pub signal_level: Option<i32>,
    pub is_screen_on: Option<bool>,
    pub is_locked: Option<bool>,
    pub is_device_secure: Option<bool>,
    pub queue_size: Option<i32>,
    pub config_version: Option<i32>,
    pub model: Option<String>,
    pub app_version: Option<String>,
    pub sims: Vec<SimInfo>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub config: Option<DeviceConfig>,
}

impl DeviceDoc {
    pub fn into_view(self, ws_online: bool, now_ms: i64) -> DeviceView {
        let last_seen = normalize_timestamp_ms(self.last_seen);
        let http_online = self.transport == "http" && (now_ms - last_seen) <= ONLINE_TTL_MS;
        let online = ws_online || http_online;
        let transport = if ws_online {
            "websocket".to_string()
        } else if self.transport.is_empty() {
            "http".to_string()
        } else {
            self.transport
        };
        DeviceView {
            device_id: self.device_id,
            status: if online { "online" } else { "offline" }.to_string(),
            transport,
            last_seen,
            battery_level: self.battery_level,
            is_charging: self.is_charging,
            battery_temp_c: self.battery_temp_c,
            signal_level: self.signal_level,
            is_screen_on: self.is_screen_on,
            is_locked: self.is_locked,
            is_device_secure: self.is_device_secure,
            queue_size: self.queue_size,
            config_version: self.config_version,
            model: self.model,
            app_version: self.app_version,
            sims: self.sims,
            config: None,
        }
    }
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct UssdRequest {
    pub execution_id: String,
    pub ussd_code: String,
    #[serde(default)]
    pub steps: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub timeout: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sim_slot: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub grace_period_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub step_cooldown_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub step_input_delay_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tier2_timeout_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub settling_delay_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub execution_method: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<i64>,
}

#[derive(Debug, Deserialize, Clone)]
pub struct TriggerRequest {
    #[serde(default, alias = "device")]
    pub device_id: String,
    pub script_id: Option<String>,
    pub ussd_code: Option<String>,
    pub steps: Option<Vec<String>>,
    pub sensitive_indices: Option<Vec<usize>>,
    pub success_pattern: Option<String>,
    pub variables: Option<HashMap<String, String>>,
    pub timeout: Option<i64>,
    pub sim_slot: Option<i32>,
    pub grace_period_ms: Option<i64>,
    pub step_cooldown_ms: Option<i64>,
    pub step_input_delay_ms: Option<i64>,
    pub tier2_timeout_ms: Option<i64>,
    pub settling_delay_ms: Option<i64>,
    pub execution_method: Option<String>,
    pub idempotency_key: Option<String>,
    #[serde(default)]
    pub allow_duplicate: bool,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct UssdCommandDoc {
    #[serde(rename = "_id", skip_serializing_if = "Option::is_none")]
    pub id: Option<ObjectId>,
    pub execution_id: String,
    pub device_id: String,
    pub payload: UssdRequest,
    #[serde(default)]
    pub sensitive_indices: Vec<usize>,
    #[serde(default)]
    pub success_pattern: String,
    pub delivery: String,
    pub status: String,
    pub created_at: i64,
    pub updated_at: i64,
    pub expires_at: i64,
    #[serde(default)]
    pub final_response: Option<String>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct UssdResponseDoc {
    #[serde(rename = "_id", skip_serializing_if = "Option::is_none")]
    pub id: Option<ObjectId>,
    pub execution_id: String,
    pub status: String,
    #[serde(default)]
    pub response: String,
    #[serde(default)]
    pub device_id: String,
    #[serde(default)]
    pub timestamp: i64,
}

#[derive(Debug, Serialize, Clone)]
pub struct UssdLogView {
    pub id: String,
    pub execution_id: String,
    pub device_id: String,
    pub status: String,
    pub response: String,
    pub timestamp: i64,
}

impl UssdResponseDoc {
    pub fn into_view(self) -> UssdLogView {
        UssdLogView {
            id: self.id.map(|o| o.to_hex()).unwrap_or_default(),
            execution_id: self.execution_id,
            device_id: self.device_id,
            status: self.status,
            response: self.response,
            timestamp: normalize_timestamp_ms(self.timestamp),
        }
    }
}

#[derive(Debug, Deserialize, Clone)]
pub struct IncomingSms {
    #[serde(default)]
    pub sender: String,
    #[serde(default)]
    pub body: String,
    #[serde(default)]
    pub sim_slot: Option<i32>,
    #[serde(default)]
    pub timestamp: i64,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct SmsLogDoc {
    #[serde(rename = "_id", skip_serializing_if = "Option::is_none")]
    pub id: Option<ObjectId>,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub dedup_key: String,
    #[serde(default)]
    pub device_id: String,
    #[serde(default)]
    pub sender: String,
    #[serde(default)]
    pub body: String,
    #[serde(default)]
    pub sim_slot: Option<i32>,
    #[serde(default)]
    pub timestamp: i64,
    #[serde(default)]
    pub is_payment: bool,
    #[serde(default)]
    pub payment_id: Option<String>,
}

#[derive(Debug, Serialize, Clone)]
pub struct SmsLogView {
    pub id: String,
    pub device_id: String,
    pub sender: String,
    pub body: String,
    pub sim_slot: Option<i32>,
    pub timestamp: i64,
    pub is_payment: bool,
    pub payment_id: Option<String>,
}

impl SmsLogDoc {
    pub fn into_view(self) -> SmsLogView {
        SmsLogView {
            id: self.id.map(|o| o.to_hex()).unwrap_or_default(),
            device_id: self.device_id,
            sender: self.sender,
            body: self.body,
            sim_slot: self.sim_slot,
            timestamp: normalize_timestamp_ms(self.timestamp),
            is_payment: self.is_payment,
            payment_id: self.payment_id,
        }
    }
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct DeviceLogDoc {
    #[serde(rename = "_id", skip_serializing_if = "Option::is_none")]
    pub id: Option<ObjectId>,
    pub device_id: String,
    pub message: String,
    pub timestamp: i64,
}

#[derive(Debug, Serialize, Clone)]
pub struct DeviceLogView {
    pub id: String,
    pub device_id: String,
    pub message: String,
    pub timestamp: i64,
}

impl DeviceLogDoc {
    pub fn into_view(self) -> DeviceLogView {
        DeviceLogView {
            id: self.id.map(|o| o.to_hex()).unwrap_or_default(),
            device_id: self.device_id,
            message: self.message,
            timestamp: normalize_timestamp_ms(self.timestamp),
        }
    }
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct Extractor {
    pub field_name: String,
    pub regex: String,
    #[serde(default = "default_group_index")]
    pub group_index: i32,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct PaymentMethod {
    #[serde(rename = "_id", skip_serializing_if = "Option::is_none")]
    pub id: Option<ObjectId>,
    pub name: String,
    pub identifier: String,
    #[serde(default)]
    pub allowed_senders: Vec<String>,
    #[serde(default)]
    pub extractors: Vec<Extractor>,
    #[serde(default)]
    pub webhook_url: Option<String>,
    #[serde(default = "default_true")]
    pub active: bool,
    #[serde(default)]
    pub updated_at: i64,
}

#[derive(Debug, Serialize, Clone)]
pub struct PaymentMethodView {
    pub id: String,
    pub name: String,
    pub identifier: String,
    pub allowed_senders: Vec<String>,
    pub extractors: Vec<Extractor>,
    pub webhook_url: String,
    pub active: bool,
    pub updated_at: i64,
}

impl PaymentMethod {
    pub fn into_view(self) -> PaymentMethodView {
        let ident = self.identifier.to_lowercase();
        PaymentMethodView {
            id: self.id.map(|o| o.to_hex()).unwrap_or_else(|| ident.clone()),
            name: self.name,
            identifier: ident,
            allowed_senders: self.allowed_senders,
            extractors: self.extractors,
            webhook_url: self.webhook_url.unwrap_or_default(),
            active: self.active,
            updated_at: normalize_timestamp_ms(self.updated_at),
        }
    }
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct UssdScript {
    #[serde(rename = "_id", skip_serializing_if = "Option::is_none")]
    pub id: Option<ObjectId>,
    pub name: String,
    pub ussd_code: String,
    #[serde(default)]
    pub steps: Vec<String>,
    #[serde(default)]
    pub success_pattern: Option<String>,
    #[serde(default)]
    pub updated_at: i64,
}

#[derive(Debug, Serialize, Clone)]
pub struct UssdScriptView {
    pub id: String,
    #[serde(rename = "_id")]
    pub mongo_id: String,
    pub name: String,
    pub ussd_code: String,
    pub steps: Vec<String>,
    pub success_pattern: String,
    pub updated_at: i64,
}

impl UssdScript {
    pub fn into_view(self) -> UssdScriptView {
        let id = self.id.map(|o| o.to_hex()).unwrap_or_default();
        UssdScriptView {
            mongo_id: id.clone(),
            id,
            name: self.name,
            ussd_code: self.ussd_code,
            steps: self.steps,
            success_pattern: self.success_pattern.unwrap_or_default(),
            updated_at: normalize_timestamp_ms(self.updated_at),
        }
    }
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct Payment {
    #[serde(rename = "_id", skip_serializing_if = "Option::is_none")]
    pub id: Option<ObjectId>,
    #[serde(default)]
    pub dedup_key: String,
    pub internal_id: String,
    #[serde(default)]
    pub trx_id: Option<String>,
    pub amount: String,
    #[serde(default)]
    pub amount_minor: i64,
    #[serde(default)]
    pub sender: String,
    #[serde(default)]
    pub sms_sender: Option<String>,
    #[serde(default)]
    pub sim_slot: Option<i32>,
    #[serde(default)]
    pub category: String,
    pub method: String,
    pub status: String,
    #[serde(default)]
    pub raw_log: String,
    #[serde(default)]
    pub device_id: String,
    pub timestamp: i64,
    #[serde(default)]
    pub claimed_at: Option<i64>,
    #[serde(default)]
    pub claimed_reference: Option<String>,
    #[serde(default)]
    pub note: Option<String>,
    #[serde(default)]
    pub webhook_status: Option<String>,
    #[serde(default)]
    pub fee: Option<String>,
    #[serde(default)]
    pub balance: Option<String>,
}

#[derive(Debug, Serialize, Clone)]
pub struct PaymentView {
    pub id: String,
    pub internal_id: String,
    pub trx_id: Option<String>,
    pub amount: String,
    pub amount_minor: i64,
    pub sender: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sms_sender: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sim_slot: Option<i32>,
    pub category: String,
    pub method: String,
    pub status: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub raw_log: String,
    pub device_id: String,
    pub timestamp: i64,
    pub claimed_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub claimed_reference: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub webhook_status: Option<String>,
    pub fee: Option<String>,
    pub balance: Option<String>,
}

impl Payment {
    pub fn into_view(self, now_ms: i64) -> PaymentView {
        let ts = normalize_timestamp_ms(self.timestamp);
        let raw_st = self.status.to_uppercase();
        let mut status = if raw_st == "SUCCESS" {
            "CLAIMED".to_string()
        } else {
            raw_st
        };
        if status == "UNUSED" && (now_ms - ts) > PAYMENT_WINDOW_MS {
            status = "EXPIRED".to_string();
        }
        let minor = if self.amount_minor > 0 {
            self.amount_minor
        } else {
            crate::extractor::parse_amount_to_minor(&self.amount).unwrap_or(0)
        };
        let amount = if minor > 0 {
            crate::extractor::format_minor(minor)
        } else {
            self.amount
        };
        PaymentView {
            id: self
                .id
                .map(|o| o.to_hex())
                .unwrap_or_else(|| self.internal_id.clone()),
            internal_id: self.internal_id,
            trx_id: self.trx_id,
            amount,
            amount_minor: minor,
            sender: if self.sender.is_empty() {
                "UNKNOWN".to_string()
            } else {
                self.sender
            },
            sms_sender: self.sms_sender,
            sim_slot: self.sim_slot,
            category: if self.category.is_empty() {
                "UNKNOWN".to_string()
            } else {
                self.category
            },
            method: self.method,
            status,
            raw_log: self.raw_log,
            device_id: self.device_id,
            timestamp: ts,
            claimed_at: self.claimed_at.map(normalize_timestamp_ms),
            claimed_reference: self.claimed_reference,
            note: self.note,
            webhook_status: self.webhook_status,
            fee: self.fee,
            balance: self.balance,
        }
    }
}
