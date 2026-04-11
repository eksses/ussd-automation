use mongodb::{Client, Database, Collection};
use mongodb::bson::{doc};
use crate::models::{DeviceInfo, SmsLog, UssdRequest, UssdResponse, PaymentMethod, Payment};
use std::sync::Arc;
use tokio::sync::RwLock;
use regex::Regex;

pub struct DbState {
    pub db: Database,
    pub methods: Arc<RwLock<Vec<(PaymentMethod, Regex)>>>,
}

impl DbState {
    pub async fn new(uri: &str) -> mongodb::error::Result<Self> {
        let client = Client::with_uri_str(uri).await?;
        let db = client.database("epa");
        
        let state = Self {
            db,
            methods: Arc::new(RwLock::new(Vec::new())),
        };
        
        state.refresh_methods().await?;
        Ok(state)
    }

    pub async fn refresh_methods(&self) -> mongodb::error::Result<()> {
        let coll: Collection<PaymentMethod> = self.db.collection("payment_methods");
        let mut cursor = coll.find(None, None).await?;
        let mut new_methods = Vec::new();
        
        while let Some(method) = futures_util::stream::StreamExt::next(&mut cursor).await {
            let method = method?;
            if let Ok(re) = Regex::new(&method.regex) {
                new_methods.push((method, re));
            }
        }
        
        let mut lock = self.methods.write().await;
        *lock = new_methods;
        Ok(())
    }

    pub async fn save_device_info(&self, info: DeviceInfo) -> mongodb::error::Result<()> {
        let coll: Collection<DeviceInfo> = self.db.collection("devices");
        let filter = doc! { "device_id": &info.device_id };
        let update = doc! { "$set": mongodb::bson::to_bson(&info)? };
        coll.update_one(filter, update, mongodb::options::UpdateOptions::builder().upsert(true).build()).await?;
        Ok(())
    }

    pub async fn log_sms(&self, log: SmsLog) -> mongodb::error::Result<()> {
        let coll = self.db.collection("sms_logs");
        coll.insert_one(log, None).await?;
        Ok(())
    }

    pub async fn log_ussd(&self, resp: UssdResponse) -> mongodb::error::Result<()> {
        let coll = self.db.collection("ussd_logs");
        coll.insert_one(resp, None).await?;
        Ok(())
    }

    pub async fn save_payment(&self, payment: Payment) -> mongodb::error::Result<()> {
        let coll = self.db.collection("payments");
        coll.insert_one(payment, None).await?;
        Ok(())
    }
}
