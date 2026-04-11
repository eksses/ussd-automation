use std::sync::Arc;
use axum::{
    routing::{get, post},
    Router,
};
use tower_http::cors::CorsLayer;
use dashmap::DashMap;
use clap::Parser;

mod models;
mod storage;
mod gateway;
mod api;
mod processor;

#[derive(Parser, Debug)]
#[command(author, version, about, long_about = None)]
struct Config {
    /// MongoDB connection URI
    #[arg(short, long, env = "DATABASE_URL", default_value = "mongodb://localhost:27017")]
    database_url: String,

    /// Server port
    #[arg(short, long, env = "PORT", default_value_t = 3000)]
    port: u16,

    /// Log level (trace, debug, info, warn, error)
    #[arg(short, long, env = "LOG_LEVEL", default_value = "info")]
    log_level: String,
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    // 1. Load .env file if it exists
    dotenvy::dotenv().ok();

    // 2. Parse configuration (CLI args override environment variables)
    let config = Config::parse();

    // 3. Setup logging with dynamic level
    tracing_subscriber::fmt()
        .with_env_filter(&config.log_level)
        .init();

    // 4. Initialize In-Memory & Persistence State
    let db_state = storage::DbState::new(&config.database_url).await?;
    let gateway_state = Arc::new(gateway::GatewayState {
        devices: Arc::new(DashMap::new()),
        ui_connections: Arc::new(DashMap::new()),
        db: Arc::new(db_state),
    });

    println!("--------------------------------------------------");
    println!("🚀 EPA Rust Engine v1.1 Starting...");
    println!("📡 Bind Address: 0.0.0.0:{}", config.port);
    println!("📦 Database: {}", config.database_url);
    println!("🛠  Log Level: {}", config.log_level);
    println!("--------------------------------------------------");

    // 5. Build Router
    let app = Router::new()
        // WebSocket Device Gateway
        .route("/ws", get(gateway::device_handler))
        // WebSocket UI/Dashboard Gateway
        .route("/ui", get(gateway::ui_handler))
        
        // Admin & External REST API
        .route("/api/devices", get(api::list_devices))
        .route("/api/payments", get(api::get_payments))
        .route("/api/methods", post(api::add_method))
        .route("/api/scripts", get(api::list_scripts))
        .route("/api/trigger", post(api::trigger_ussd))
        
        // Middlewares
        .layer(CorsLayer::permissive())
        .with_state(gateway_state);

    // 6. Start Server with Auto-Restart Loop
    let addr = std::net::SocketAddr::from(([0, 0, 0, 0], config.port));
    
    loop {
        println!("[*] Starting Axum server gateway on all interfaces...");
        let listener = match tokio::net::TcpListener::bind(addr).await {
            Ok(l) => l,
            Err(e) => {
                eprintln!("[!] Failed to bind to port {}: {}. Retrying in 5s...", config.port, e);
                tokio::time::sleep(std::time::Duration::from_secs(5)).await;
                continue;
            }
        };

        println!("[+] API & WebSocket Gates are now OPEN.");
        if let Err(e) = axum::serve(listener, app.clone()).await {
            eprintln!("[!] Server crashed or stopped: {}. Auto-restarting in 2s...", e);
            tokio::time::sleep(std::time::Duration::from_secs(2)).await;
        } else {
            // If it returns Ok, it was a clean shutdown (e.g. CTRL+C or signal)
            println!("[!] Server shut down cleanly. Terminating.");
            break;
        }
    }

    Ok(())
}


