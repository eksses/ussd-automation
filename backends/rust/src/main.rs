use axum::{
    http::{
        header::{
            HeaderName, AUTHORIZATION, CONNECTION, CONTENT_TYPE, SEC_WEBSOCKET_KEY,
            SEC_WEBSOCKET_VERSION, UPGRADE,
        },
        HeaderValue, Method,
    },
    routing::{delete, get, patch, post},
    Router,
};
use clap::Parser;
use dashmap::DashMap;
use std::net::SocketAddr;
use std::sync::Arc;
use tower_http::cors::{AllowOrigin, Any, CorsLayer};

mod api;
mod auth;
mod extractor;
mod gateway;
mod models;
mod ratelimit;
mod storage;

#[derive(Parser, Debug)]
#[command(author, version, about = "EPA Rust Engine v2.2.0", long_about = None)]
struct Config {
    /// MongoDB connection URI (supports DATABASE_URL or MONGODB_URI)
    #[arg(short, long, env = "DATABASE_URL")]
    database_url: Option<String>,

    /// Server port
    #[arg(short, long, env = "PORT", default_value_t = 3000)]
    port: u16,

    /// Log level (trace, debug, info, warn, error)
    #[arg(short, long, env = "LOG_LEVEL", default_value = "info")]
    log_level: String,
}

fn redact_uri(uri: &str) -> String {
    if let Some(scheme_end) = uri.find("://") {
        let rest = &uri[scheme_end + 3..];
        let auth_end = rest.find('/').unwrap_or(rest.len());
        let authority = &rest[..auth_end];
        if let Some(at_idx) = authority.rfind('@') {
            return format!(
                "{}://***:***@{}",
                &uri[..scheme_end],
                &rest[at_idx + 1..]
            );
        }
    }
    uri.to_string()
}

fn build_cors_layer() -> CorsLayer {
    let raw = std::env::var("CORS_ORIGINS").unwrap_or_default();
    let origins: Vec<HeaderValue> = raw
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "*")
        .filter_map(|s| HeaderValue::from_str(s).ok())
        .collect();

    let base = CorsLayer::new()
        .allow_methods([
            Method::GET,
            Method::POST,
            Method::PUT,
            Method::PATCH,
            Method::DELETE,
            Method::OPTIONS,
        ])
        .allow_headers([
            AUTHORIZATION,
            CONTENT_TYPE,
            HeaderName::from_static("x-api-key"),
            HeaderName::from_static("x-device-token"),
            HeaderName::from_static("x-device-id"),
            HeaderName::from_static("idempotency-key"),
            UPGRADE,
            CONNECTION,
            SEC_WEBSOCKET_KEY,
            SEC_WEBSOCKET_VERSION,
        ]);

    if origins.is_empty() {
        base.allow_origin(Any)
    } else {
        base.allow_origin(AllowOrigin::list(origins))
    }
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    dotenvy::dotenv().ok();
    let config = Config::parse();

    tracing_subscriber::fmt()
        .with_env_filter(&config.log_level)
        .init();

    // Initialize auth configuration early to surface startup warnings
    let _ = auth::get_auth_config();

    let db_uri = config
        .database_url
        .or_else(|| std::env::var("MONGODB_URI").ok())
        .or_else(|| std::env::var("MONGO_URL").ok())
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "mongodb://localhost:27017".to_string());

    let db_state = storage::DbState::new(&db_uri).await?;

    let gateway_state = Arc::new(gateway::GatewayState {
        devices: Arc::new(DashMap::new()),
        ui_connections: Arc::new(DashMap::new()),
        db: Arc::new(db_state),
        limiter: Arc::new(ratelimit::RateLimiter::new(5000)),
        idempotency: Arc::new(DashMap::new()),
        bursts: Arc::new(DashMap::new()),
    });

    tracing::info!(
        "EPA Gateway (Rust v{}) starting on 0.0.0.0:{} | DB: {}",
        api::ENGINE_VERSION,
        config.port,
        redact_uri(&db_uri)
    );

    let app = Router::new()
        // WebSocket Gateways
        .route("/ws", get(gateway::device_handler))
        .route("/ui", get(gateway::ui_handler))
        // Public routes
        .route("/api/health", get(api::health))
        .route("/api/login", post(api::login))
        // Device HTTP Protocol
        .route("/api/device/heartbeat", post(api::device_heartbeat))
        .route("/api/device/sms", post(api::submit_device_sms))
        .route(
            "/api/device/logs",
            get(api::list_device_logs).post(api::submit_device_logs),
        )
        .route("/api/ussd/pending", get(api::pending_tasks))
        .route("/api/ussd/response", post(api::submit_ussd_response))
        // Admin & Merchant REST API
        .route("/api/sync", get(api::sync_all))
        .route("/api/devices", get(api::list_devices))
        .route("/api/devices/:id", delete(api::delete_device))
        .route(
            "/api/devices/:id/config",
            get(api::get_device_config).put(api::update_device_config),
        )
        .route("/api/devices/:id/actions", post(api::send_device_action))
        .route("/api/sms", get(api::list_sms))
        .route("/api/payments", get(api::get_payments))
        .route("/api/payments/export.csv", get(api::export_payments_csv))
        .route("/api/payments/:id", patch(api::update_payment_status))
        .route("/api/verify", post(api::verify_payment))
        .route("/api/methods", get(api::get_methods).post(api::add_method))
        .route("/api/methods/test", post(api::test_method))
        .route("/api/methods/:identifier", delete(api::delete_method))
        .route("/api/scripts", get(api::list_scripts).post(api::save_script))
        .route("/api/scripts/:id", delete(api::delete_script))
        .route("/api/trigger", post(api::trigger_script))
        .route(
            "/api/executions/:id",
            get(api::get_execution).delete(api::cancel_execution),
        )
        .route("/api/executions/:id/cancel", post(api::cancel_execution))
        .route("/api/ussd/history", get(api::get_ussd_history))
        .route("/api/credentials", get(api::get_credentials))
        .layer(build_cors_layer())
        .with_state(gateway_state);

    let addr = SocketAddr::from(([0, 0, 0, 0], config.port));
    let listener = tokio::net::TcpListener::bind(addr).await?;
    tracing::info!("Listening on http://{}", addr);
    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .await?;

    Ok(())
}
