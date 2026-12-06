use crate::auth::{sha256_hex, sign_webhook_body};
use crate::models::{Extractor, Payment, PaymentMethod, PaymentView};
use chrono::Utc;
use regex::Regex;
use serde_json::json;
use std::collections::HashMap;
use std::time::Duration;
use uuid::Uuid;

pub const MAX_REGEX_LEN: usize = 500;

/// Parses currency string (e.g. "1,200.50", "500") into exact integer minor units (> 0).
pub fn parse_amount_to_minor(raw: &str) -> Option<i64> {
    let cleaned: String = raw.trim().replace(',', "");
    if cleaned.is_empty() {
        return None;
    }
    let mut parts = cleaned.split('.');
    let whole_str = parts.next()?;
    let frac_str = parts.next();
    if parts.next().is_some() {
        return None;
    }
    if whole_str.is_empty() || !whole_str.chars().all(|c| c.is_ascii_digit()) {
        return None;
    }
    let whole: i64 = whole_str.parse().ok()?;
    let frac: i64 = match frac_str {
        None => 0,
        Some(f) => {
            if f.is_empty() || f.len() > 4 || !f.chars().all(|c| c.is_ascii_digit()) {
                return None;
            }
            let padded = format!("{}00", f);
            padded[..2].parse().ok()?
        }
    };
    let minor = whole.checked_mul(100)?.checked_add(frac)?;
    if minor > 0 {
        Some(minor)
    } else {
        None
    }
}

pub fn format_minor(minor: i64) -> String {
    format!("{}.{:02}", minor / 100, (minor % 100).abs())
}

pub fn is_valid_webhook_url(raw: &str) -> bool {
    let trimmed = raw.trim();
    if !(trimmed.starts_with("http://") || trimmed.starts_with("https://")) {
        return false;
    }
    let parsed = match reqwest::Url::parse(trimmed) {
        Ok(u) => u,
        Err(_) => return false,
    };
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return false;
    }
    let host = match parsed.host_str() {
        Some(h) if !h.is_empty() => h.trim_matches(|c| c == '[' || c == ']').to_lowercase(),
        _ => return false,
    };
    if matches!(
        host.as_str(),
        "169.254.169.254" | "metadata.google.internal" | "169.254.170.2" | "fd00:ec2::254"
    ) {
        return false;
    }
    if std::env::var("ALLOW_LOCAL_WEBHOOKS").ok().as_deref() == Some("1") {
        return true;
    }
    if host == "localhost" || host.ends_with(".local") || host.ends_with(".internal") {
        return false;
    }
    if let Ok(ip) = host.parse::<std::net::IpAddr>() {
        return match ip {
            std::net::IpAddr::V4(v4) => {
                !(v4.is_loopback()
                    || v4.is_private()
                    || v4.is_link_local()
                    || v4.is_unspecified())
            }
            std::net::IpAddr::V6(v6) => !(v6.is_loopback() || v6.is_unspecified()),
        };
    }
    true
}

pub fn validate_extractors(extractors: &[Extractor]) -> Result<Vec<Extractor>, String> {
    let mut out = Vec::with_capacity(extractors.len());
    for (idx, ext) in extractors.iter().enumerate() {
        let field_name = ext.field_name.trim().to_string();
        let pattern = ext.regex.trim().to_string();
        if field_name.is_empty() {
            return Err(format!("Extractor #{} is missing field_name.", idx + 1));
        }
        if pattern.is_empty() {
            return Err(format!("Extractor \"{}\" is missing regex.", field_name));
        }
        if pattern.len() > MAX_REGEX_LEN {
            return Err(format!(
                "Extractor \"{}\" regex exceeds max length ({}).",
                field_name, MAX_REGEX_LEN
            ));
        }
        if ext.group_index < 0 || ext.group_index > 20 {
            return Err(format!(
                "Extractor \"{}\" group_index must be 0..20.",
                field_name
            ));
        }
        Regex::new(&pattern)
            .map_err(|e| format!("Invalid regex for \"{}\": {}", field_name, e))?;
        out.push(Extractor {
            field_name,
            regex: pattern,
            group_index: ext.group_index,
        });
    }
    Ok(out)
}

pub fn extract_success_report(raw_text: &str) -> (Option<String>, Option<String>, Option<String>) {
    let trx_id = Regex::new(r"(?i)(?:TrxID|TxnID|TXN\s*ID)[:\s]+([A-Z0-9]{4,32})")
        .ok()
        .and_then(|re| re.captures(raw_text))
        .and_then(|c| c.get(1))
        .map(|m| m.as_str().to_uppercase());

    let fee = Regex::new(r"(?i)Fee[:\s]+(?:Tk|BDT|৳)?\s*([\d,]+(?:\.\d{1,2})?)")
        .ok()
        .and_then(|re| re.captures(raw_text))
        .and_then(|c| c.get(1))
        .map(|m| m.as_str().replace(',', ""));

    let balance = Regex::new(r"(?i)Balance[:\s]+(?:Tk|BDT|৳)?\s*([\d,]+(?:\.\d{1,2})?)")
        .ok()
        .and_then(|re| re.captures(raw_text))
        .and_then(|c| c.get(1))
        .map(|m| m.as_str().replace(',', ""));

    (trx_id, fee, balance)
}

fn detect_category(text: &str) -> &'static str {
    let lower = text.to_lowercase();
    if ["received", "cash in", "credited", "deposit", "payment received"]
        .iter()
        .any(|k| lower.contains(k))
    {
        "CREDIT"
    } else if ["sent", "cash out", "debited", "paid", "send money", "withdraw"]
        .iter()
        .any(|k| lower.contains(k))
    {
        "DEBIT"
    } else {
        "UNKNOWN"
    }
}

/// Pure extraction function — does NOT fire webhooks (callers deduplicate & persist first,
/// then call `spawn_webhook` exactly once).
pub fn extract_payment(raw_text: &str, device_id: &str, method: &PaymentMethod) -> Option<Payment> {
    if !method.active || method.extractors.is_empty() {
        return None;
    }

    let mut extracted_fields: HashMap<String, String> = HashMap::new();
    let mut matched_count = 0usize;

    for ext in &method.extractors {
        if ext.regex.is_empty() || ext.regex.len() > MAX_REGEX_LEN || ext.group_index < 0 {
            continue;
        }
        if let Ok(re) = Regex::new(&ext.regex) {
            if let Some(caps) = re.captures(raw_text) {
                if let Some(mat) = caps.get(ext.group_index as usize) {
                    let v = mat.as_str().trim();
                    if !v.is_empty() {
                        extracted_fields.insert(ext.field_name.clone(), v.to_string());
                        matched_count += 1;
                    }
                }
            }
        }
    }

    if matched_count == 0 {
        return None;
    }

    let amount_minor = extracted_fields
        .get("amount")
        .and_then(|a| parse_amount_to_minor(a))?;

    if method.extractors.len() > 1 && matched_count < 2 {
        return None;
    }

    let (rep_trx, rep_fee, rep_bal) = extract_success_report(raw_text);
    let trx_id = extracted_fields
        .get("trx_id")
        .map(|s| s.to_uppercase())
        .or(rep_trx);
    let sender = extracted_fields
        .get("sender")
        .cloned()
        .unwrap_or_else(|| "UNKNOWN".to_string());
    let category = extracted_fields
        .get("category")
        .map(|s| s.to_uppercase())
        .unwrap_or_else(|| detect_category(raw_text).to_string());
    let fee = extracted_fields
        .get("fee")
        .map(|s| s.replace(',', ""))
        .or(rep_fee);
    let balance = extracted_fields
        .get("balance")
        .map(|s| s.replace(',', ""))
        .or(rep_bal);

    let ident = method.identifier.to_lowercase();
    let dedup_key = match &trx_id {
        Some(tid) if !tid.is_empty() => format!("trx:{}:{}", ident, tid),
        _ => format!("raw:{}:{}", device_id, sha256_hex(raw_text)),
    };

    let short_id = &Uuid::new_v4().simple().to_string()[..16];
    Some(Payment {
        id: None,
        dedup_key,
        internal_id: format!("pay_{}", short_id),
        trx_id,
        amount: format_minor(amount_minor),
        amount_minor,
        sender,
        category,
        method: ident,
        status: "UNUSED".to_string(),
        raw_log: raw_text.to_string(),
        device_id: device_id.to_string(),
        timestamp: Utc::now().timestamp_millis(),
        claimed_at: None,
        fee,
        balance,
    })
}

pub fn spawn_webhook(webhook_url: Option<String>, payment: PaymentView) {
    let url = match webhook_url {
        Some(u) if is_valid_webhook_url(&u) => u.trim().to_string(),
        _ => return,
    };

    tokio::spawn(async move {
        let client = match reqwest::Client::builder()
            .timeout(Duration::from_secs(8))
            .build()
        {
            Ok(c) => c,
            Err(_) => return,
        };
        let payload = json!({
            "event": "payment.captured",
            "internal_id": payment.internal_id,
            "trx_id": payment.trx_id,
            "amount": payment.amount,
            "sender": payment.sender,
            "category": payment.category,
            "method": payment.method,
            "status": payment.status,
            "fee": payment.fee,
            "balance": payment.balance,
            "device_id": payment.device_id,
            "timestamp": payment.timestamp,
        });
        let body = match serde_json::to_string(&payload) {
            Ok(b) => b,
            Err(_) => return,
        };
        let mut req = client
            .post(&url)
            .header("Content-Type", "application/json")
            .header("X-Gateway-Event", "payment.captured");
        if let Some(sig) = sign_webhook_body(&body) {
            req = req.header("X-Gateway-Signature", sig);
        }
        let _ = req.body(body).send().await;
    });
}
