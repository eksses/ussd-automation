use crate::auth::sha256_hex;
use crate::extractor::{format_minor, parse_amount_to_minor};
use crate::models::{
    normalize_timestamp_ms, DeviceActionDoc, DeviceConfig, DeviceConfigDoc, DeviceConfigPatch,
    DeviceDoc, DeviceLogDoc, DevicePatch, Extractor, Payment, PaymentMethod, PaymentView,
    SmsLogDoc, UssdCommandDoc, UssdRequest, UssdResponseDoc, UssdScript, ACTION_TTL_MS,
    COMMAND_TTL_MS, PAYMENT_WINDOW_MS,
};
use futures_util::stream::StreamExt;
use mongodb::bson::{doc, oid::ObjectId, to_bson, Document};
use mongodb::error::ErrorKind;
use mongodb::options::{IndexOptions, ReturnDocument};
use mongodb::{Client, Collection, Database, IndexModel};
use std::sync::Arc;
use tokio::sync::RwLock;

pub enum VerifyError {
    BadRequest(&'static str, String),
    NotFound(String),
    Conflict(&'static str, String),
    Gone(String),
    Internal(String),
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
                    extractors: vec![
                        Extractor {
                            field_name: "amount".to_string(),
                            regex: r"(?i)(?:received|cash in|payment|sent)\s+Tk\s+([\d,]+(?:\.\d{1,2})?)".to_string(),
                            group_index: 1,
                        },
                        Extractor {
                            field_name: "trx_id".to_string(),
                            regex: r"(?i)TrxID\s+([A-Z0-9]+)".to_string(),
                            group_index: 1,
                        },
                        Extractor {
                            field_name: "sender".to_string(),
                            regex: r"(?i)(?:from|to)\s+(0?1[0-9]{9}|\+?[0-9]{7,15})".to_string(),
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
        limit: usize,
    ) -> mongodb::error::Result<Vec<PaymentView>> {
        let now = chrono::Utc::now().timestamp_millis();
        let mut cursor = self
            .db
            .collection::<Payment>("payments")
            .find(doc! {})
            .sort(doc! { "timestamp": -1, "_id": -1 })
            .limit((limit * 2) as i64)
            .await?;
        let mut out = Vec::new();
        while let Some(res) = cursor.next().await {
            if let Ok(p) = res {
                let view = p.into_view(now);
                if let Some(st) = status_filter {
                    if !st.is_empty() && st != "ALL" && view.status != st {
                        continue;
                    }
                }
                out.push(view);
                if out.len() >= limit {
                    break;
                }
            }
        }
        Ok(out)
    }

    pub async fn verify_and_claim_payment(
        &self,
        trx_id: Option<String>,
        sender_suffix: Option<String>,
        required_amount: &str,
    ) -> Result<PaymentView, VerifyError> {
        let clean_trx = trx_id
            .map(|s| s.trim().to_uppercase())
            .filter(|s| !s.is_empty());
        let clean_suffix = sender_suffix
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());

        if clean_trx.is_none() && clean_suffix.is_none() {
            return Err(VerifyError::BadRequest(
                "REJECT_AMBIGUOUS",
                "Provide trx_id or sender_suffix to verify a payment.".to_string(),
            ));
        }

        let required_minor = parse_amount_to_minor(required_amount).ok_or_else(|| {
            VerifyError::BadRequest(
                "INVALID_AMOUNT",
                "Amount must be a positive number (e.g. \"500.00\").".to_string(),
            )
        })?;

        let now = chrono::Utc::now().timestamp_millis();
        let cutoff_ms = now - PAYMENT_WINDOW_MS;
        let cutoff_sec = cutoff_ms / 1000;

        let coll: Collection<Payment> = self.db.collection("payments");

        if let Some(ref tid) = clean_trx {
            let mut by_trx_cur = coll
                .find(doc! {
                    "trx_id": { "$regex": format!("^{}$", regex::escape(tid)), "$options": "i" }
                })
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
                    if !by_trx.iter().any(|p| p.sender.to_lowercase().ends_with(&suf_low)) {
                        return Err(VerifyError::NotFound(
                            "No matching payment found for TrxID and sender suffix.".to_string(),
                        ));
                    }
                }
                let has_fresh_unused = by_trx.iter().any(|p| {
                    p.status.to_uppercase() == "UNUSED"
                        && normalize_timestamp_ms(p.timestamp) >= cutoff_ms
                });
                if !has_fresh_unused {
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
            "$or": [
                { "timestamp": { "$gte": cutoff_ms } },
                { "timestamp": { "$lt": 1_000_000_000_000i64, "$gte": cutoff_sec } },
            ],
        };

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

        let target_oid = target
            .id
            .ok_or_else(|| VerifyError::Internal("Payment document missing _id.".to_string()))?;

        let claimed = coll
            .find_one_and_update(
                doc! { "_id": target_oid, "status": "UNUSED" },
                doc! { "$set": { "status": "CLAIMED", "claimed_at": now } },
            )
            .return_document(ReturnDocument::After)
            .await
            .map_err(|e| VerifyError::Internal(e.to_string()))?;

        match claimed {
            Some(p) => Ok(p.into_view(now)),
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
        delivery: &str,
        status: &str,
    ) -> mongodb::error::Result<()> {
        let now = chrono::Utc::now().timestamp_millis();
        let doc_val = UssdCommandDoc {
            id: None,
            execution_id: execution_id.to_string(),
            device_id: device_id.to_string(),
            payload,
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

    pub async fn claim_pending_commands(
        &self,
        device_id: &str,
        limit: usize,
    ) -> mongodb::error::Result<Vec<UssdRequest>> {
        let now = chrono::Utc::now().timestamp_millis();
        let coll: Collection<UssdCommandDoc> = self.db.collection("ussd_commands");

        // Expire stale queued commands cleanly
        let mut stale_cur = coll
            .find(doc! {
                "device_id": device_id,
                "status": "queued",
                "expires_at": { "$lte": now }
            })
            .limit(20)
            .await?;

        while let Some(Ok(stale)) = stale_cur.next().await {
            if let Some(oid) = stale.id {
                let updated = coll
                    .find_one_and_update(
                        doc! { "_id": oid, "status": "queued" },
                        doc! {
                            "$set": {
                                "status": "timeout",
                                "updated_at": now,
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
                Some(cmd) => claimed.push(cmd.payload),
                None => break,
            }
        }
        Ok(claimed)
    }

    pub async fn update_command_status(
        &self,
        execution_id: &str,
        status: &str,
        response: &str,
    ) -> mongodb::error::Result<()> {
        let mut set_doc = doc! {
            "status": status,
            "updated_at": chrono::Utc::now().timestamp_millis(),
        };
        if matches!(
            status,
            "success" | "success_forced" | "failed" | "error" | "timeout"
        ) {
            set_doc.insert("final_response", response);
        }
        self.db
            .collection::<UssdCommandDoc>("ussd_commands")
            .update_one(doc! { "execution_id": execution_id }, doc! { "$set": set_doc })
            .await?;
        Ok(())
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
