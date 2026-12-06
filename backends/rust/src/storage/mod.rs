use crate::auth::sha256_hex;
use crate::extractor::{format_minor, parse_amount_to_minor, redact_steps};
use crate::models::{
    normalize_timestamp_ms, DeviceActionDoc, DeviceConfig, DeviceConfigDoc, DeviceConfigPatch,
    DeviceDoc, DeviceLogDoc, DevicePatch, Extractor, Payment, PaymentMethod, PaymentView,
    SmsLogDoc, UssdCommandDoc, UssdRequest, UssdResponseDoc, UssdScript, ACTION_TTL_MS,
    COMMAND_TTL_MS, DISPATCHED_TIMEOUT_MS, PAYMENT_WINDOW_MS,
};
use futures_util::stream::StreamExt;
use mongodb::bson::{doc, oid::ObjectId, to_bson, Document};
use mongodb::error::ErrorKind;
use mongodb::options::{IndexOptions, ReturnDocument};
use mongodb::{Client, Collection, Database, IndexModel};
use regex::Regex;
use std::sync::Arc;
use tokio::sync::RwLock;

pub enum VerifyError {
    BadRequest(&'static str, String),
    NotFound(String),
    Conflict(&'static str, String),
    Gone(String),
    Internal(String),
}

pub enum CommandTransition {
    Updated(String),
    AlreadyTerminal,
    NotFound,
    DeviceMismatch,
}

fn is_terminal_ussd_status(st: &str) -> bool {
    matches!(
        st,
        "success" | "success_forced" | "failed" | "error" | "timeout" | "cancelled"
    )
}

pub struct DbState {
    pub db: Database,
    pub methods: Arc<RwLock<Vec<PaymentMethod>>>,
}

fn is_duplicate_key_err(err: &mongodb::error::Error) -> bool {
    match err.kind.as_ref() {
        ErrorKind::Write(mongodb::error::WriteFailure::WriteError(we)) => we.code == 11000,
        _ => false,
    }
}

impl DbState {
    pub async fn new(uri: &str) -> mongodb::error::Result<Self> {
        let client = Client::with_uri_str(uri).await?;
        let db_name = std::env::var("MONGODB_DB")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| "epa".to_string());
        let db = client.database(&db_name);

        let state = Self {
            db,
            methods: Arc::new(RwLock::new(Vec::new())),
        };

        state.ensure_indexes().await;
        state.seed_defaults().await?;
        state.refresh_methods().await?;
        Ok(state)
    }

    async fn ensure_indexes(&self) {
        let unique = IndexOptions::builder().unique(true).build();
        let unique_sparse = IndexOptions::builder().unique(true).sparse(true).build();

        let _ = self
            .db
            .collection::<Document>("devices")
            .create_index(
                IndexModel::builder()
                    .keys(doc! { "device_id": 1 })
                    .options(unique.clone())
                    .build(),
            )
            .await;

        let _ = self
            .db
            .collection::<Document>("payment_methods")
            .create_index(
                IndexModel::builder()
                    .keys(doc! { "identifier": 1 })
                    .options(unique.clone())
                    .build(),
            )
            .await;

        let _ = self
            .db
            .collection::<Document>("payments")
            .create_index(
                IndexModel::builder()
                    .keys(doc! { "dedup_key": 1 })
                    .options(unique_sparse.clone())
                    .build(),
            )
            .await;

        let _ = self
            .db
            .collection::<Document>("sms_logs")
            .create_index(
                IndexModel::builder()
                    .keys(doc! { "dedup_key": 1 })
                    .options(unique_sparse)
                    .build(),
            )
            .await;

        let _ = self
            .db
            .collection::<Document>("ussd_commands")
            .create_index(
                IndexModel::builder()
                    .keys(doc! { "execution_id": 1 })
                    .options(unique)
                    .build(),
            )
            .await;
    }

    pub async fn refresh_methods(&self) -> mongodb::error::Result<()> {
        let coll: Collection<PaymentMethod> = self.db.collection("payment_methods");
        let mut cursor = coll.find(doc! {}).sort(doc! { "identifier": 1 }).await?;
        let mut new_methods = Vec::new();
        while let Some(res) = cursor.next().await {
            if let Ok(m) = res {
                new_methods.push(m);
            }
        }
        let mut lock = self.methods.write().await;
        *lock = new_methods;
        Ok(())
    }

    pub async fn seed_defaults(&self) -> mongodb::error::Result<()> {
        let meta = self.db.collection::<Document>("_meta");
        if meta.find_one(doc! { "_id": "seed_v2" }).await?.is_some() {
            return Ok(());
        }
        let now = chrono::Utc::now().timestamp_millis();

        let script_coll: Collection<UssdScript> = self.db.collection("ussd_scripts");
        if script_coll.count_documents(doc! {}).await? == 0 {
            let defaults = vec![
                UssdScript {
                    id: Some(ObjectId::new()),
                    name: "bKash Send Money".to_string(),
                    ussd_code: "*247#".to_string(),
                    steps: vec![
                        "1".to_string(),
                        "{{RECIPIENT}}".to_string(),
                        "{{AMOUNT}}".to_string(),
                        "{{REFERENCE}}".to_string(),
                        "{{PIN}}".to_string(),
                    ],
                    success_pattern: Some("successful".to_string()),
                    updated_at: now,
                },
                UssdScript {
                    id: Some(ObjectId::new()),
                    name: "Balance Check".to_string(),
                    ussd_code: "*121#".to_string(),
                    steps: vec![],
                    success_pattern: Some(String::new()),
                    updated_at: now,
                },
            ];
            let _ = script_coll.insert_many(defaults).await;
        }

        let method_coll: Collection<PaymentMethod> = self.db.collection("payment_methods");
        if method_coll.count_documents(doc! {}).await? == 0 {
            let defaults = vec![
                PaymentMethod {
                    id: Some(ObjectId::new()),
                    name: "bKash".to_string(),
                    identifier: "bkash".to_string(),
                    allowed_senders: vec!["bKash".to_string()],
                    extractors: vec![
                        Extractor {
                            field_name: "amount".to_string(),
                            regex: r"(?i)(?:received|cash in|payment received)\s+Tk\s+([\d,]+(?:\.\d{1,2})?)".to_string(),
                            group_index: 1,
                        },
                        Extractor {
                            field_name: "trx_id".to_string(),
                            regex: r"(?i)TrxID\s+([A-Z0-9]+)".to_string(),
                            group_index: 1,
                        },
                        Extractor {
                            field_name: "sender".to_string(),
                            regex: r"(?i)from\s+(0?1[0-9]{9}|\+?[0-9]{7,15})".to_string(),
                            group_index: 1,
                        },
                    ],
                    webhook_url: Some(String::new()),
                    active: true,
                    updated_at: now,
                },
                PaymentMethod {
                    id: Some(ObjectId::new()),
                    name: "Nagad".to_string(),
                    identifier: "nagad".to_string(),
                    allowed_senders: vec!["NAGAD".to_string(), "Nagad".to_string()],
                    extractors: vec![
                        Extractor {
                            field_name: "amount".to_string(),
                            regex: r"(?i)Amount:\s*Tk\s*([\d,]+(?:\.\d{1,2})?)".to_string(),
                            group_index: 1,
                        },
                        Extractor {
                            field_name: "trx_id".to_string(),
                            regex: r"(?i)TxnID:\s*([A-Z0-9]+)".to_string(),
                            group_index: 1,
                        },
                        Extractor {
                            field_name: "sender".to_string(),
                            regex: r"(?i)Sender:\s*(\+?[0-9]{7,15})".to_string(),
                            group_index: 1,
                        },
                    ],
                    webhook_url: Some(String::new()),
                    active: true,
                    updated_at: now,
                },
            ];
            let _ = method_coll.insert_many(defaults).await;
        }

        let _ = meta
            .update_one(
                doc! { "_id": "seed_v2" },
                doc! { "$set": { "seeded_at": now } },
            )
            .upsert(true)
            .await;

        Ok(())
    }

    pub async fn upsert_device(
        &self,
        device_id: &str,
        patch: DevicePatch,
    ) -> mongodb::error::Result<DeviceDoc> {
        let now = chrono::Utc::now().timestamp_millis();
        let mut set_doc = doc! {
            "device_id": device_id,
            "last_seen": now,
        };
        let has_sims = patch.sims.is_some();
        if let Some(sims) = patch.sims {
            if let Ok(b) = to_bson(&sims) {
                set_doc.insert("sims", b);
            }
        }
        if let Some(bat) = patch.battery_level {
            set_doc.insert("battery_level", bat.clamp(0, 100));
        }
        if let Some(chg) = patch.is_charging {
            set_doc.insert("is_charging", chg);
        }
        if let Some(temp) = patch.battery_temp_c {
            set_doc.insert("battery_temp_c", temp.clamp(-20.0, 100.0));
        }
        if let Some(sig) = patch.signal_level {
            set_doc.insert("signal_level", sig.clamp(0, 4));
        }
        if let Some(scr) = patch.is_screen_on {
            set_doc.insert("is_screen_on", scr);
        }
        if let Some(lck) = patch.is_locked {
            set_doc.insert("is_locked", lck);
        }
        if let Some(sec) = patch.is_device_secure {
            set_doc.insert("is_device_secure", sec);
        }
        if let Some(q) = patch.queue_size {
            set_doc.insert("queue_size", q.max(0));
        }
        if let Some(cv) = patch.config_version {
            set_doc.insert("config_version", cv.max(0));
        }
        if let Some(m) = patch.model {
            let trimmed = m.trim().to_string();
            if !trimmed.is_empty() {
                set_doc.insert("model", trimmed);
            }
        }
        if let Some(v) = patch.app_version {
            let trimmed = v.trim().to_string();
            if !trimmed.is_empty() {
                set_doc.insert("app_version", trimmed);
            }
        }
        if let Some(t) = patch.transport {
            if t == "websocket" || t == "http" {
                set_doc.insert("transport", t);
            }
        }

        let mut update = doc! { "$set": set_doc };
        if !has_sims {
            update.insert("$setOnInsert", doc! { "sims": [] });
        }

        let coll: Collection<DeviceDoc> = self.db.collection("devices");
        let updated = coll
            .find_one_and_update(doc! { "device_id": device_id }, update)
            .upsert(true)
            .return_document(ReturnDocument::After)
            .await?;

        Ok(updated.unwrap_or(DeviceDoc {
            id: None,
            device_id: device_id.to_string(),
            transport: "http".to_string(),
            last_seen: now,
            battery_level: None,
            is_charging: None,
            battery_temp_c: None,
            signal_level: None,
            is_screen_on: None,
            is_locked: None,
            is_device_secure: None,
            queue_size: None,
            config_version: None,
            model: None,
            app_version: None,
            sims: vec![],
        }))
    }

    pub async fn get_device(&self, device_id: &str) -> mongodb::error::Result<Option<DeviceDoc>> {
        self.db
            .collection::<DeviceDoc>("devices")
            .find_one(doc! { "device_id": device_id })
            .await
    }

    pub async fn list_devices(&self) -> mongodb::error::Result<Vec<DeviceDoc>> {
        let mut cursor = self
            .db
            .collection::<DeviceDoc>("devices")
            .find(doc! {})
            .sort(doc! { "last_seen": -1 })
            .await?;
        let mut out = Vec::new();
        while let Some(res) = cursor.next().await {
            if let Ok(d) = res {
                out.push(d);
            }
        }
        Ok(out)
    }

    pub async fn save_sms_if_new(&self, mut entry: SmsLogDoc) -> mongodb::error::Result<bool> {
        let ts = normalize_timestamp_ms(entry.timestamp);
        entry.timestamp = ts;
        entry.dedup_key = sha256_hex(&format!(
            "{}|{}|{}|{}",
            entry.device_id, entry.sender, entry.body, ts
        ));
        match self
            .db
            .collection::<SmsLogDoc>("sms_logs")
            .insert_one(entry)
            .await
        {
            Ok(_) => Ok(true),
            Err(e) if is_duplicate_key_err(&e) => Ok(false),
            Err(e) => Err(e),
        }
    }

    pub async fn list_sms(&self, limit: i64) -> mongodb::error::Result<Vec<SmsLogDoc>> {
        let mut cursor = self
            .db
            .collection::<SmsLogDoc>("sms_logs")
            .find(doc! {})
            .sort(doc! { "timestamp": -1, "_id": -1 })
            .limit(limit)
            .await?;
        let mut out = Vec::new();
        while let Some(res) = cursor.next().await {
            if let Ok(s) = res {
                out.push(s);
            }
        }
        Ok(out)
    }

    pub async fn log_ussd(&self, resp: UssdResponseDoc) -> mongodb::error::Result<()> {
        self.db
            .collection::<UssdResponseDoc>("ussd_logs")
            .insert_one(resp)
            .await?;
        Ok(())
    }

    pub async fn list_ussd_history(
        &self,
        limit: i64,
    ) -> mongodb::error::Result<Vec<UssdResponseDoc>> {
        let mut cursor = self
            .db
            .collection::<UssdResponseDoc>("ussd_logs")
            .find(doc! {})
            .sort(doc! { "timestamp": -1, "_id": -1 })
            .limit(limit)
            .await?;
        let mut out = Vec::new();
        while let Some(res) = cursor.next().await {
            if let Ok(r) = res {
                out.push(r);
            }
        }
        Ok(out)
    }

    pub async fn add_device_logs(
        &self,
        device_id: &str,
        lines: Vec<(String, i64)>,
    ) -> mongodb::error::Result<()> {
        let docs: Vec<DeviceLogDoc> = lines
            .into_iter()
            .filter(|(m, _)| !m.is_empty())
            .map(|(m, ts)| DeviceLogDoc {
                id: None,
                device_id: device_id.to_string(),
                message: m.chars().take(2000).collect(),
                timestamp: normalize_timestamp_ms(ts),
            })
            .collect();
        if !docs.is_empty() {
            self.db
                .collection::<DeviceLogDoc>("device_logs")
                .insert_many(docs)
                .await?;
        }
        Ok(())
    }

    pub async fn list_device_logs(&self, limit: i64) -> mongodb::error::Result<Vec<DeviceLogDoc>> {
        let mut cursor = self
            .db
            .collection::<DeviceLogDoc>("device_logs")
            .find(doc! {})
            .sort(doc! { "timestamp": -1, "_id": -1 })
            .limit(limit)
            .await?;
        let mut out = Vec::new();
        while let Some(res) = cursor.next().await {
            if let Ok(l) = res {
                out.push(l);
            }
        }
        Ok(out)
    }

    pub async fn save_payment_if_new(
        &self,
        mut payment: Payment,
    ) -> mongodb::error::Result<Option<PaymentView>> {
        let now = chrono::Utc::now().timestamp_millis();
        payment.timestamp = normalize_timestamp_ms(payment.timestamp);
        match self
            .db
            .collection::<Payment>("payments")
            .insert_one(payment.clone())
            .await
        {
            Ok(ins) => {
                payment.id = ins.inserted_id.as_object_id();
                Ok(Some(payment.into_view(now)))
            }
            Err(e) if is_duplicate_key_err(&e) => Ok(None),
            Err(e) => Err(e),
        }
    }

    pub async fn list_payments(
        &self,
        status_filter: Option<&str>,
        method_filter: Option<&str>,
        search_q: Option<&str>,
        limit: usize,
        offset: u64,
    ) -> mongodb::error::Result<Vec<PaymentView>> {
        let now = chrono::Utc::now().timestamp_millis();
        let cutoff = now - PAYMENT_WINDOW_MS;
        let mut filter = doc! {};

        if let Some(m) = method_filter.map(|s| s.trim().to_lowercase()) {
            if !m.is_empty() && m != "all" {
                filter.insert("method", m);
            }
        }
        if let Some(st) = status_filter.map(|s| s.trim().to_uppercase()) {
            match st.as_str() {
                "" | "ALL" => {}
                "UNUSED" => {
                    filter.insert("status", "UNUSED");
                    filter.insert("timestamp", doc! { "$gte": cutoff });
                }
                "EXPIRED" => {
                    filter.insert("status", "UNUSED");
                    filter.insert("timestamp", doc! { "$lt": cutoff });
                }
                "CLAIMED" => {
                    filter.insert("status", doc! { "$in": ["CLAIMED", "SUCCESS"] });
                }
                other => {
                    filter.insert("status", other);
                }
            }
        }
        if let Some(q) = search_q.map(str::trim).filter(|s| !s.is_empty()) {
            let rx = regex::escape(q);
            filter.insert(
                "$or",
                vec![
                    doc! { "trx_id": { "$regex": rx.clone(), "$options": "i" } },
                    doc! { "sender": { "$regex": rx.clone(), "$options": "i" } },
                    doc! { "amount": { "$regex": rx.clone(), "$options": "i" } },
                    doc! { "device_id": { "$regex": rx.clone(), "$options": "i" } },
                    doc! { "claimed_reference": { "$regex": rx, "$options": "i" } },
                ],
            );
        }

        let mut cursor = self
            .db
            .collection::<Payment>("payments")
            .find(filter)
            .sort(doc! { "timestamp": -1, "_id": -1 })
            .skip(offset)
            .limit(limit as i64)
            .await?;
        let mut out = Vec::new();
        while let Some(res) = cursor.next().await {
            if let Ok(p) = res {
                out.push(p.into_view(now));
            }
        }
        Ok(out)
    }

    pub async fn update_payment_status(
        &self,
        id: &str,
        next_status: &str,
        note: Option<String>,
    ) -> Result<PaymentView, (axum::http::StatusCode, &'static str, String)> {
        let st = next_status.trim().to_uppercase();
        if !matches!(st.as_str(), "UNUSED" | "CLAIMED" | "VOID" | "REFUNDED") {
            return Err((
                axum::http::StatusCode::BAD_REQUEST,
                "INVALID_STATUS",
                "Allowed statuses: UNUSED, CLAIMED, VOID, REFUNDED.".to_string(),
            ));
        }
        let now = chrono::Utc::now().timestamp_millis();
        let mut set_doc = doc! { "status": &st };
        if st == "CLAIMED" {
            set_doc.insert("claimed_at", now);
        } else if st == "UNUSED" {
            set_doc.insert("claimed_at", mongodb::bson::Bson::Null);
            set_doc.insert("claimed_reference", mongodb::bson::Bson::Null);
        }
        if let Some(n) = note {
            let trimmed: String = n.trim().chars().take(256).collect();
            if trimmed.is_empty() {
                set_doc.insert("note", mongodb::bson::Bson::Null);
            } else {
                set_doc.insert("note", trimmed);
            }
        }
        let filter = if let Ok(oid) = ObjectId::parse_str(id) {
            doc! { "$or": [{ "internal_id": id }, { "_id": oid }] }
        } else {
            doc! { "internal_id": id }
        };
        let coll = self.db.collection::<Payment>("payments");
        match coll
            .find_one_and_update(filter, doc! { "$set": set_doc })
            .return_document(ReturnDocument::After)
            .await
        {
            Ok(Some(p)) => Ok(p.into_view(now)),
            Ok(None) => Err((
                axum::http::StatusCode::NOT_FOUND,
                "NOT_FOUND",
                "Payment not found.".to_string(),
            )),
            Err(e) => Err((
                axum::http::StatusCode::INTERNAL_SERVER_ERROR,
                "DB_ERROR",
                e.to_string(),
            )),
        }
    }

    pub async fn verify_and_claim_payment(
        &self,
        trx_id: Option<String>,
        sender_suffix: Option<String>,
        method: Option<String>,
        order_id: Option<String>,
        exact_amount: bool,
        required_amount: &str,
    ) -> Result<(PaymentView, bool, i64), VerifyError> {
        let clean_trx = trx_id
            .map(|s| s.trim().to_uppercase())
            .filter(|s| !s.is_empty());
        let clean_suffix = sender_suffix
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let clean_method = method
            .map(|s| s.trim().to_lowercase())
            .filter(|s| !s.is_empty());
        let clean_order: Option<String> = order_id
            .map(|s| s.trim().chars().take(128).collect::<String>())
            .filter(|s| !s.is_empty());

        if clean_trx.is_none() && clean_suffix.is_none() {
            return Err(VerifyError::BadRequest(
                "REJECT_AMBIGUOUS",
                "Provide trx_id or sender_suffix to verify a payment.".to_string(),
            ));
        }
        if clean_trx.is_none() {
            if let Some(ref suf) = clean_suffix {
                if suf.len() < 4 {
                    return Err(VerifyError::BadRequest(
                        "INVALID_SENDER_SUFFIX",
                        "sender_suffix must be at least 4 characters when trx_id is omitted."
                            .to_string(),
                    ));
                }
            }
        }

        let required_minor = parse_amount_to_minor(required_amount).ok_or_else(|| {
            VerifyError::BadRequest(
                "INVALID_AMOUNT",
                "Amount must be a positive number with up to 2 decimal places (e.g. \"500.00\")."
                    .to_string(),
            )
        })?;

        let now = chrono::Utc::now().timestamp_millis();
        let cutoff_ms = now - PAYMENT_WINDOW_MS;
        let cutoff_sec = cutoff_ms / 1000;

        let coll: Collection<Payment> = self.db.collection("payments");

        // Idempotent replay by merchant order_id
        if let Some(ref oid_ref) = clean_order {
            if let Ok(Some(existing)) = coll
                .find_one(doc! {
                    "claimed_reference": oid_ref,
                    "status": { "$in": ["CLAIMED", "SUCCESS"] }
                })
                .await
            {
                let view = existing.into_view(now);
                let over = (view.amount_minor - required_minor).max(0);
                return Ok((view, true, over));
            }
        }

        if let Some(ref tid) = clean_trx {
            let mut by_trx_filter = doc! {
                "trx_id": { "$regex": format!("^{}$", regex::escape(tid)), "$options": "i" }
            };
            if let Some(ref m) = clean_method {
                by_trx_filter.insert("method", m.as_str());
            }
            let mut by_trx_cur = coll
                .find(by_trx_filter)
                .limit(5)
                .await
                .map_err(|e| VerifyError::Internal(e.to_string()))?;
            let mut by_trx = Vec::new();
            while let Some(res) = by_trx_cur.next().await {
                if let Ok(p) = res {
                    by_trx.push(p);
                }
            }
            if !by_trx.is_empty() {
                if let Some(ref suf) = clean_suffix {
                    let suf_low = suf.to_lowercase();
                    if !by_trx
                        .iter()
                        .any(|p| p.sender.to_lowercase().ends_with(&suf_low))
                    {
                        return Err(VerifyError::NotFound(
                            "No matching payment found for TrxID and sender suffix.".to_string(),
                        ));
                    }
                }
                let has_fresh_unused = by_trx.iter().any(|p| {
                    p.status.to_uppercase() == "UNUSED"
                        && p.category.to_uppercase() != "DEBIT"
                        && normalize_timestamp_ms(p.timestamp) >= cutoff_ms
                });
                if !has_fresh_unused {
                    if by_trx.iter().any(|p| {
                        p.category.to_uppercase() == "DEBIT"
                            || p.status.to_uppercase() == "RECORDED"
                    }) {
                        return Err(VerifyError::BadRequest(
                            "REJECT_DEBIT",
                            "Outgoing/debit transactions cannot be claimed as incoming payments."
                                .to_string(),
                        ));
                    }
                    if by_trx
                        .iter()
                        .any(|p| matches!(p.status.to_uppercase().as_str(), "VOID" | "REFUNDED"))
                    {
                        return Err(VerifyError::Conflict(
                            "REJECT_VOIDED",
                            "This payment was voided or refunded.".to_string(),
                        ));
                    }
                    let claimed_any = by_trx.iter().any(|p| {
                        let st = p.status.to_uppercase();
                        st == "CLAIMED" || st == "SUCCESS"
                    });
                    if claimed_any {
                        return Err(VerifyError::Conflict(
                            "REJECT_ALREADY_CLAIMED",
                            "This payment was already claimed.".to_string(),
                        ));
                    }
                    return Err(VerifyError::Gone(
                        "This payment is older than the 48-hour claim window.".to_string(),
                    ));
                }
            }
        }

        let mut filter = doc! {
            "status": "UNUSED",
            "category": { "$ne": "DEBIT" },
            "$or": [
                { "timestamp": { "$gte": cutoff_ms } },
                { "timestamp": { "$lt": 1_000_000_000_000i64, "$gte": cutoff_sec } },
            ],
        };

        if let Some(m) = clean_method {
            filter.insert("method", m);
        }
        if let Some(tid) = clean_trx {
            filter.insert(
                "trx_id",
                doc! { "$regex": format!("^{}$", regex::escape(&tid)), "$options": "i" },
            );
        }
        if let Some(suffix) = clean_suffix {
            filter.insert(
                "sender",
                doc! { "$regex": format!("{}$", regex::escape(&suffix)), "$options": "i" },
            );
        }

        let mut cursor = coll
            .find(filter)
            .limit(5)
            .await
            .map_err(|e| VerifyError::Internal(e.to_string()))?;

        let mut candidates = Vec::new();
        while let Some(res) = cursor.next().await {
            let p = res.map_err(|e| VerifyError::Internal(e.to_string()))?;
            candidates.push(p);
        }

        if candidates.is_empty() {
            return Err(VerifyError::NotFound(
                "No unused matching payment found within the last 48 hours.".to_string(),
            ));
        }
        if candidates.len() > 1 {
            return Err(VerifyError::Conflict(
                "REJECT_AMBIGUOUS",
                "Multiple unused payments match. Provide trx_id to uniquely verify.".to_string(),
            ));
        }

        let target = &candidates[0];
        let actual_minor = if target.amount_minor > 0 {
            target.amount_minor
        } else {
            parse_amount_to_minor(&target.amount).unwrap_or(0)
        };

        if actual_minor < required_minor {
            return Err(VerifyError::BadRequest(
                "REJECT_UNDERPAID",
                format!(
                    "Received {} but required {}.",
                    format_minor(actual_minor),
                    format_minor(required_minor)
                ),
            ));
        }
        if exact_amount && actual_minor != required_minor {
            return Err(VerifyError::BadRequest(
                "REJECT_OVERPAID",
                format!(
                    "Received {}; exact amount {} required.",
                    format_minor(actual_minor),
                    format_minor(required_minor)
                ),
            ));
        }

        let target_oid = target
            .id
            .ok_or_else(|| VerifyError::Internal("Payment document missing _id.".to_string()))?;

        let mut claim_set = doc! { "status": "CLAIMED", "claimed_at": now };
        if let Some(ref oid_ref) = clean_order {
            claim_set.insert("claimed_reference", oid_ref.as_str());
        }

        let claimed = coll
            .find_one_and_update(
                doc! { "_id": target_oid, "status": "UNUSED" },
                doc! { "$set": claim_set },
            )
            .return_document(ReturnDocument::After)
            .await
            .map_err(|e| VerifyError::Internal(e.to_string()))?;

        match claimed {
            Some(p) => Ok((p.into_view(now), false, actual_minor - required_minor)),
            None => Err(VerifyError::Conflict(
                "REJECT_ALREADY_CLAIMED",
                "Payment was already claimed by another request.".to_string(),
            )),
        }
    }

    pub async fn enqueue_command(
        &self,
        execution_id: &str,
        device_id: &str,
        payload: UssdRequest,
        sensitive_indices: Vec<usize>,
        success_pattern: String,
        delivery: &str,
        status: &str,
    ) -> mongodb::error::Result<()> {
        let now = chrono::Utc::now().timestamp_millis();
        let doc_val = UssdCommandDoc {
            id: None,
            execution_id: execution_id.to_string(),
            device_id: device_id.to_string(),
            payload,
            sensitive_indices,
            success_pattern,
            delivery: delivery.to_string(),
            status: status.to_string(),
            created_at: now,
            updated_at: now,
            expires_at: now + COMMAND_TTL_MS,
            final_response: None,
        };
        self.db
            .collection::<UssdCommandDoc>("ussd_commands")
            .insert_one(doc_val)
            .await?;
        Ok(())
    }

    pub async fn requeue_command(
        &self,
        execution_id: &str,
        orig_steps: &[String],
    ) -> mongodb::error::Result<()> {
        let now = chrono::Utc::now().timestamp_millis();
        let steps_vec: Vec<String> = orig_steps.to_vec();
        self.db
            .collection::<UssdCommandDoc>("ussd_commands")
            .update_one(
                doc! { "execution_id": execution_id, "status": "dispatched" },
                doc! {
                    "$set": {
                        "status": "queued",
                        "delivery": "http_poll",
                        "updated_at": now,
                        "payload.steps": steps_vec,
                    }
                },
            )
            .await?;
        Ok(())
    }

    pub async fn expire_stale_commands(&self, device_id: Option<&str>) -> mongodb::error::Result<()> {
        let now = chrono::Utc::now().timestamp_millis();
        let disp_cutoff = now - DISPATCHED_TIMEOUT_MS;
        let coll: Collection<UssdCommandDoc> = self.db.collection("ussd_commands");

        let mut q_filter = doc! { "status": "queued", "expires_at": { "$lte": now } };
        if let Some(dev) = device_id {
            q_filter.insert("device_id", dev);
        }
        let mut stale_cur = coll.find(q_filter).limit(20).await?;
        while let Some(Ok(stale)) = stale_cur.next().await {
            if let Some(oid) = stale.id {
                let scrubbed = redact_steps(&stale.payload.steps, &stale.sensitive_indices);
                let updated = coll
                    .find_one_and_update(
                        doc! { "_id": oid, "status": "queued" },
                        doc! {
                            "$set": {
                                "status": "timeout",
                                "updated_at": now,
                                "payload.steps": scrubbed,
                                "final_response": "Command expired in queue before device polled."
                            }
                        },
                    )
                    .await?;
                if updated.is_some() {
                    let _ = self
                        .log_ussd(UssdResponseDoc {
                            id: None,
                            execution_id: stale.execution_id,
                            device_id: stale.device_id,
                            status: "timeout".to_string(),
                            response: "Command expired in queue before device polled.".to_string(),
                            timestamp: now,
                        })
                        .await;
                }
            }
        }

        let mut d_filter = doc! {
            "status": { "$in": ["dispatched", "running"] },
            "updated_at": { "$lte": disp_cutoff }
        };
        if let Some(dev) = device_id {
            d_filter.insert("device_id", dev);
        }
        let mut disp_cur = coll.find(d_filter).limit(20).await?;
        while let Some(Ok(stale)) = disp_cur.next().await {
            if let Some(oid) = stale.id {
                let scrubbed = redact_steps(&stale.payload.steps, &stale.sensitive_indices);
                let updated = coll
                    .find_one_and_update(
                        doc! { "_id": oid, "status": { "$in": ["dispatched", "running"] } },
                        doc! {
                            "$set": {
                                "status": "timeout",
                                "updated_at": now,
                                "payload.steps": scrubbed,
                                "final_response": "Execution timed out with no final response from device."
                            }
                        },
                    )
                    .await?;
                if updated.is_some() {
                    let _ = self
                        .log_ussd(UssdResponseDoc {
                            id: None,
                            execution_id: stale.execution_id,
                            device_id: stale.device_id,
                            status: "timeout".to_string(),
                            response: "Execution timed out with no final response from device."
                                .to_string(),
                            timestamp: now,
                        })
                        .await;
                }
            }
        }
        Ok(())
    }

    pub async fn claim_pending_commands(
        &self,
        device_id: &str,
        limit: usize,
    ) -> mongodb::error::Result<Vec<UssdRequest>> {
        let now = chrono::Utc::now().timestamp_millis();
        let _ = self.expire_stale_commands(Some(device_id)).await;
        let coll: Collection<UssdCommandDoc> = self.db.collection("ussd_commands");

        let mut claimed = Vec::new();
        for _ in 0..limit {
            let next_doc = coll
                .find_one_and_update(
                    doc! {
                        "device_id": device_id,
                        "status": "queued",
                        "expires_at": { "$gt": now }
                    },
                    doc! { "$set": { "status": "dispatched", "updated_at": now } },
                )
                .sort(doc! { "created_at": 1 })
                .return_document(ReturnDocument::After)
                .await?;

            match next_doc {
                Some(cmd) => {
                    if !cmd.sensitive_indices.is_empty() {
                        let scrubbed = redact_steps(&cmd.payload.steps, &cmd.sensitive_indices);
                        let _ = coll
                            .update_one(
                                doc! { "execution_id": &cmd.execution_id },
                                doc! { "$set": { "payload.steps": scrubbed } },
                            )
                            .await;
                    }
                    claimed.push(cmd.payload);
                }
                None => break,
            }
        }
        Ok(claimed)
    }

    pub async fn update_command_status(
        &self,
        execution_id: &str,
        device_id: &str,
        status: &str,
        response: &str,
    ) -> mongodb::error::Result<CommandTransition> {
        let coll = self.db.collection::<UssdCommandDoc>("ussd_commands");
        let existing = match coll.find_one(doc! { "execution_id": execution_id }).await? {
            Some(c) => c,
            None => return Ok(CommandTransition::NotFound),
        };
        if existing.device_id != device_id {
            return Ok(CommandTransition::DeviceMismatch);
        }
        if is_terminal_ussd_status(&existing.status) {
            return Ok(CommandTransition::AlreadyTerminal);
        }

        let mut resolved = status.to_string();
        if (resolved == "success" || resolved == "success_forced")
            && !existing.success_pattern.is_empty()
            && !response.is_empty()
        {
            let matched = match Regex::new(&format!("(?i){}", existing.success_pattern)) {
                Ok(re) => re.is_match(response),
                Err(_) => response
                    .to_lowercase()
                    .contains(&existing.success_pattern.to_lowercase()),
            };
            if !matched {
                resolved = "failed".to_string();
            }
        }

        let now = chrono::Utc::now().timestamp_millis();
        let mut set_doc = doc! {
            "status": &resolved,
            "updated_at": now,
        };
        if is_terminal_ussd_status(&resolved) {
            set_doc.insert("final_response", response);
            if !existing.sensitive_indices.is_empty() {
                let scrubbed = redact_steps(&existing.payload.steps, &existing.sensitive_indices);
                set_doc.insert("payload.steps", scrubbed);
            }
        }
        coll.update_one(
            doc! {
                "execution_id": execution_id,
                "device_id": device_id,
                "status": { "$nin": ["success", "success_forced", "failed", "error", "timeout", "cancelled"] }
            },
            doc! { "$set": set_doc },
        )
        .await?;
        Ok(CommandTransition::Updated(resolved))
    }

    pub async fn get_execution(
        &self,
        execution_id: &str,
    ) -> mongodb::error::Result<Option<(Option<UssdCommandDoc>, Vec<UssdResponseDoc>)>> {
        let cmd = self
            .db
            .collection::<UssdCommandDoc>("ussd_commands")
            .find_one(doc! { "execution_id": execution_id })
            .await?;

        let mut cur = self
            .db
            .collection::<UssdResponseDoc>("ussd_logs")
            .find(doc! { "execution_id": execution_id })
            .sort(doc! { "timestamp": 1, "_id": 1 })
            .await?;
        let mut logs = Vec::new();
        while let Some(res) = cur.next().await {
            if let Ok(r) = res {
                logs.push(r);
            }
        }

        if cmd.is_none() && logs.is_empty() {
            Ok(None)
        } else {
            Ok(Some((cmd, logs)))
        }
    }

    pub async fn delete_device(&self, device_id: &str) -> mongodb::error::Result<bool> {
        let _ = self
            .db
            .collection::<Document>("device_actions")
            .delete_many(doc! { "device_id": device_id })
            .await;
        let _ = self
            .db
            .collection::<Document>("device_configs")
            .delete_one(doc! { "device_id": device_id })
            .await;
        let res = self
            .db
            .collection::<Document>("devices")
            .delete_one(doc! { "device_id": device_id })
            .await?;
        Ok(res.deleted_count > 0)
    }

    pub async fn get_device_config(&self, device_id: &str) -> DeviceConfig {
        match self
            .db
            .collection::<DeviceConfigDoc>("device_configs")
            .find_one(doc! { "device_id": device_id })
            .await
        {
            Ok(Some(doc)) => doc.config,
            _ => DeviceConfig::default(),
        }
    }

    pub async fn set_device_config(
        &self,
        device_id: &str,
        patch: DeviceConfigPatch,
    ) -> mongodb::error::Result<DeviceConfig> {
        let now = chrono::Utc::now().timestamp_millis();
        let next = self.get_device_config(device_id).await.apply_patch(patch, now);
        if let Ok(cfg_bson) = to_bson(&next) {
            self.db
                .collection::<Document>("device_configs")
                .update_one(
                    doc! { "device_id": device_id },
                    doc! { "$set": { "device_id": device_id, "config": cfg_bson } },
                )
                .upsert(true)
                .await?;
        }
        Ok(next)
    }

    pub async fn enqueue_device_action(
        &self,
        device_id: &str,
        action: &str,
    ) -> mongodb::error::Result<DeviceActionDoc> {
        let now = chrono::Utc::now().timestamp_millis();
        let short = &uuid::Uuid::new_v4().simple().to_string()[..12];
        let entry = DeviceActionDoc {
            id: format!("act_{}", short),
            device_id: device_id.to_string(),
            action: action.to_string(),
            created_at: now,
            expires_at: now + ACTION_TTL_MS,
        };
        self.db
            .collection::<DeviceActionDoc>("device_actions")
            .insert_one(entry.clone())
            .await?;
        Ok(entry)
    }

    pub async fn drain_device_actions(&self, device_id: &str) -> Vec<DeviceActionDoc> {
        let now = chrono::Utc::now().timestamp_millis();
        let coll = self.db.collection::<DeviceActionDoc>("device_actions");
        let _ = coll.delete_many(doc! { "expires_at": { "$lte": now } }).await;
        let mut out = Vec::new();
        for _ in 0..10 {
            match coll
                .find_one_and_delete(doc! { "device_id": device_id, "expires_at": { "$gt": now } })
                .await
            {
                Ok(Some(a)) => out.push(a),
                _ => break,
            }
        }
        out
    }

    pub async fn count_queued_commands(&self, device_id: &str) -> u64 {
        let now = chrono::Utc::now().timestamp_millis();
        self.db
            .collection::<Document>("ussd_commands")
            .count_documents(doc! {
                "device_id": device_id,
                "status": "queued",
                "expires_at": { "$gt": now }
            })
            .await
            .unwrap_or(0)
    }

    pub async fn cancel_execution(
        &self,
        execution_id: &str,
    ) -> Result<(), (axum::http::StatusCode, &'static str, String)> {
        let now = chrono::Utc::now().timestamp_millis();
        let msg = "Cancelled by operator before device claimed command.";
        let coll = self.db.collection::<UssdCommandDoc>("ussd_commands");
        match coll
            .find_one_and_update(
                doc! { "execution_id": execution_id, "status": "queued" },
                doc! { "$set": { "status": "cancelled", "updated_at": now, "final_response": msg } },
            )
            .await
        {
            Ok(Some(hit)) => {
                if !hit.sensitive_indices.is_empty() {
                    let scrubbed = redact_steps(&hit.payload.steps, &hit.sensitive_indices);
                    let _ = coll
                        .update_one(
                            doc! { "execution_id": execution_id },
                            doc! { "$set": { "payload.steps": scrubbed } },
                        )
                        .await;
                }
                let _ = self
                    .log_ussd(UssdResponseDoc {
                        id: None,
                        execution_id: execution_id.to_string(),
                        device_id: hit.device_id,
                        status: "cancelled".to_string(),
                        response: msg.to_string(),
                        timestamp: now,
                    })
                    .await;
                Ok(())
            }
            Ok(None) => match coll.find_one(doc! { "execution_id": execution_id }).await {
                Ok(Some(existing)) => Err((
                    axum::http::StatusCode::CONFLICT,
                    "NOT_CANCELLABLE",
                    format!("Cannot cancel execution in status \"{}\".", existing.status),
                )),
                _ => Err((
                    axum::http::StatusCode::NOT_FOUND,
                    "NOT_FOUND",
                    "Execution not found.".to_string(),
                )),
            },
            Err(e) => Err((
                axum::http::StatusCode::INTERNAL_SERVER_ERROR,
                "DB_ERROR",
                e.to_string(),
            )),
        }
    }
}
