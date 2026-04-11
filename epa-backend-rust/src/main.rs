use std::sync::Arc;
use axum::{
    routing::{get, post},
    Router,
};
use tower_http::cors::CorsLayer;
use dashmap::DashMap;

mod models;
mod storage;
mod gateway;
mod api;
mod processor;

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    // 1. Setup logging
    tracing_subscriber::fmt::init();

    // 2. Load Config (Atlas URI from .env)
    dotenvy::dotenv().ok();
    let mongo_uri = std::env::var("DATABASE_URL")
        .unwrap_or_else(|_| "mongodb://localhost:27017".to_string());

    // 3. Initialize In-Memory & Persistence State
    let db_state = storage::DbState::new(&mongo_uri).await?;
    let gateway_state = Arc::new(gateway::GatewayState {
        devices: Arc::new(DashMap::new()),
        db: Arc::new(db_state),
    });

    println!("🚀 EPA Rust Engine starting on http://0.0.0.0:3000");

    // 4. Build Router
    let app = Router::new()
        // WebSocket Device Gateway
        .route("/ws", get(gateway::device_handler))
        
        // Admin & External REST API
        .route("/api/devices", get(api::list_devices))
        .route("/api/payments", get(api::get_payments))
        .route("/api/methods", post(api::add_method))
        .route("/api/scripts", get(api::list_scripts))
        .route("/api/trigger", post(api::trigger_ussd))
        
        // Middlewares
        .layer(CorsLayer::permissive())
        .with_state(gateway_state);

    // 5. Start Server
    let listener = tokio::net::TcpListener::bind("0.0.0.0:3000").await?;
    axum::serve(listener, app).await?;

    Ok(())
}
