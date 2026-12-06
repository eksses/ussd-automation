use crate::auth::{sha256_hex, sign_webhook_body};
use crate::models::{Extractor, Payment, PaymentMethod, PaymentView};
use chrono::Utc;
use regex::Regex;
use serde_json::json;
use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr};
use std::time::Duration;
use uuid::Uuid;

pub const MAX_REGEX_LEN: usize = 500;
pub const MAX_TEST_TEXT_LEN: usize = 4000;

/// Parses currency string (e.g. "1,200.50", "500") into exact integer minor units (> 0).
/// Strictly accepts at most 2 decimal places (`M4`).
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
            if f.is_empty() || f.len() > 2 || !f.chars().all(|c| c.is_ascii_digit()) {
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

pub fn is_sensitive_var_name(name: &str) -> bool {
    let low = name.trim().to_lowercase();
    for token in low.split(|c: char| c == '_' || c == '-' || c.is_whitespace()) {
        if matches!(
            token,
            "pin"
                | "mpin"
                | "tpin"
                | "epin"
                | "pass"
                | "password"
                | "passwd"
                | "passcode"
                | "secret"
                | "otp"
                | "cvv"
                | "cvc"
                | "token"
        ) {
            return true;
        }
    }
    false
}

pub fn redact_steps(steps: &[String], sensitive_indices: &[usize]) -> Vec<String> {
    let mut out = steps.to_vec();
    for &idx in sensitive_indices {
        if let Some(slot) = out.get_mut(idx) {
            *slot = "••••".to_string();
        }
    }
    out
}

pub fn matches_allowed_sender(sms_sender: &str, allowed: &[String]) -> bool {
    let clean: Vec<&str> = allowed
        .iter()
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .collect();
    if clean.is_empty() {
        return true;
    }
    let actual = sms_sender.trim().to_lowercase();
    if actual.is_empty() {
        return false;
    }
    clean.iter().any(|entry| {
        let target = entry.to_lowercase();
        target == "*" || actual == target
    })
}

pub fn csv_escape_cell(val: &str) -> String {
    let needs_prefix = val
        .as_bytes()
        .first()
        .map(|b| matches!(b, b'=' | b'+' | b'-' | b'@' | b'\t' | b'\r'))
        .unwrap_or(false);
    let safe = if needs_prefix {
        format!("'{}", val)
    } else {
        val.to_string()
    };
    if safe.contains(['"', ',', '\n', '\r']) {
        format!("\"{}\"", safe.replace('"', "\"\""))
    } else {
        safe
    }
}

fn is_blocked_v4(v4: Ipv4Addr, allow_local: bool) -> bool {
    let [a, b, c, d] = v4.octets();
    // Cloud metadata IPs are always blocked, even when ALLOW_LOCAL_WEBHOOKS=1
    if a == 169 && b == 254 && ((c == 169 && d == 254) || (c == 170 && d == 2)) {
        return true;
    }
    if allow_local {
        return false;
    }
    v4.is_loopback()
        || v4.is_private()
        || v4.is_link_local()
        || v4.is_multicast()
        || v4.is_unspecified()
        || a == 0
        || (a == 100 && (64..=127).contains(&b))
}

pub fn is_blocked_ip(ip: IpAddr, allow_local: bool) -> bool {
    match ip {
        IpAddr::V4(v4) => is_blocked_v4(v4, allow_local),
        IpAddr::V6(v6) => {
            let s = v6.segments();
            // AWS EC2 IPv6 metadata endpoint fd00:ec2::254
            if s == [0xfd00, 0x0ec2, 0, 0, 0, 0, 0, 0x0254] {
                return true;
            }
            // IPv4-mapped (::ffff:a.b.c.d) and IPv4-compatible (::a.b.c.d)
            if s[0] == 0
                && s[1] == 0
                && s[2] == 0
                && s[3] == 0
                && s[4] == 0
                && (s[5] == 0xffff || (s[5] == 0 && (s[6] != 0 || s[7] > 1)))
            {
                let v4 = Ipv4Addr::new(
                    (s[6] >> 8) as u8,
                    (s[6] & 0xff) as u8,
                    (s[7] >> 8) as u8,
                    (s[7] & 0xff) as u8,
                );
                return is_blocked_v4(v4, allow_local);
            }
            if allow_local {
                return false;
            }
            let is_ula = (s[0] & 0xfe00) == 0xfc00;
            let is_link_local = (s[0] & 0xffc0) == 0xfe80;
            v6.is_loopback() || v6.is_multicast() || v6.is_unspecified() || is_ula || is_link_local
        }
    }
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
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return false;
    }
    let host = match parsed.host_str() {
        Some(h) if !h.is_empty() => h.trim_matches(|c| c == '[' || c == ']').to_lowercase(),
        _ => return false,
    };
    if matches!(
        host.as_str(),
        "169.254.169.254" | "metadata.google.internal" | "metadata" | "169.254.170.2" | "fd00:ec2::254"
    ) {
        return false;
    }
    let allow_local = std::env::var("ALLOW_LOCAL_WEBHOOKS").ok().as_deref() == Some("1");
    if let Ok(ip) = host.parse::<IpAddr>() {
        return !is_blocked_ip(ip, allow_local);
    }
    if allow_local {
        return true;
    }
    !(host == "localhost"
        || host.ends_with(".localhost")
        || host.ends_with(".local")
        || host.ends_with(".internal"))
}

pub async fn is_safe_resolved_webhook(url: &str) -> bool {
    if !is_valid_webhook_url(url) {
        return false;
    }
    let parsed = match reqwest::Url::parse(url.trim()) {
        Ok(u) => u,
        Err(_) => return false,
    };
    let host = match parsed.host_str() {
        Some(h) if !h.is_empty() => h.trim_matches(|c| c == '[' || c == ']').to_string(),
        _ => return false,
    };
    if host.parse::<IpAddr>().is_ok() {
        return true;
    }
    let port = parsed.port_or_known_default().unwrap_or(443);
    let allow_local = std::env::var("ALLOW_LOCAL_WEBHOOKS").ok().as_deref() == Some("1");
    match tokio::net::lookup_host((host, port)).await {
        Ok(addrs) => {
            let mut count = 0usize;
            for sa in addrs {
                count += 1;
                if is_blocked_ip(sa.ip(), allow_local) {
                    return false;
                }
            }
            count > 0
        }
        Err(_) => false,
    }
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
/// then call `spawn_webhook` exactly once for incoming `UNUSED` payments).
pub fn extract_payment(
    raw_text: &str,
    device_id: &str,
    method: &PaymentMethod,
    source: &str,
    sms_sender: &str,
    sim_slot: Option<i32>,
) -> Option<Payment> {
    if !method.active || method.extractors.is_empty() {
        return None;
    }
    if source == "sms" && !matches_allowed_sender(sms_sender, &method.allowed_senders) {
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
    let status = if category == "DEBIT" {
        "RECORDED".to_string()
    } else {
        "UNUSED".to_string()
    };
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

    let clean_sms_sender = if source == "sms" && !sms_sender.trim().is_empty() {
        Some(sms_sender.trim().to_string())
    } else {
        None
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
        sms_sender: clean_sms_sender,
        sim_slot,
        category,
        method: ident,
        status,
        raw_log: raw_text.to_string(),
        device_id: device_id.to_string(),
        timestamp: Utc::now().timestamp_millis(),
        claimed_at: None,
        claimed_reference: None,
        note: None,
        webhook_status: None,
        fee,
        balance,
    })
}

pub fn spawn_webhook(webhook_url: Option<String>, payment: PaymentView) {
    if payment.status != "UNUSED" || payment.category == "DEBIT" {
        return;
    }
    let url = match webhook_url {
        Some(u) if is_valid_webhook_url(&u) => u.trim().to_string(),
        _ => return,
    };

    tokio::spawn(async move {
        if !is_safe_resolved_webhook(&url).await {
            tracing::warn!("[Webhook] Blocked DNS target for {}", payment.internal_id);
            return;
        }
        let client = match reqwest::Client::builder()
            .timeout(Duration::from_secs(8))
            .redirect(reqwest::redirect::Policy::none())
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
            "sms_sender": payment.sms_sender,
            "sim_slot": payment.sim_slot,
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
        let delivery_id = format!("wh_{}", &Uuid::new_v4().simple().to_string()[..16]);
        for attempt in 0..2 {
            if attempt > 0 {
                tokio::time::sleep(Duration::from_millis(1500)).await;
            }
            let mut req = client
                .post(&url)
                .header("Content-Type", "application/json")
                .header("X-Gateway-Event", "payment.captured")
                .header("X-Gateway-Delivery-Id", &delivery_id);
            if let Some(sig) = sign_webhook_body(&body) {
                req = req.header("X-Gateway-Signature", sig);
            }
            match req.body(body.clone()).send().await {
                Ok(resp) if resp.status().is_success() => return,
                Ok(resp) if resp.status().as_u16() < 500 => return,
                _ => continue,
            }
        }
    });
}
