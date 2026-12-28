//! `kin-macmini`: trimmed vm2api Rust trunk platform for physical Mac mini clusters.
//!
//! Keeps:
//! - vm2api's real Rust `scheduler_core::SchedulerEngine`
//! - vm2api's real `/internal/v1/*` scheduler IPC router
//! - Strict two-phase commit / switch forwarding (`/v1/messages`, `/v1/chat/turns`)
//! - Reverse WebSocket Hub (`/ws/node`) + lightweight physical-node management console (`/`)
//! - Multi-tenant API key quotas + defensive preflight content/rate/concurrency guard (`risk_guard.rs`)
//!
//! Trims out:
//! - Docker / KVM / SSH cluster management / CRAG closed-source kernel / Codex / Gemini / PG / Redis.

mod api;
mod db;
mod forwarder;
mod hub;
mod openai_compat;
mod pricing;
mod risk_guard;
mod telemetry;
mod tenants;

use api::{
    AppState, AuthFailGuard, PersistedState, build_app, load_persisted_state, save_persisted_state,
};
use compact_str::CompactString;
use db::{GeneralSettings, PgStore};
use hub::NodeHub;
use parking_lot::RwLock;
use pricing::PricingStore;
use risk_guard::{RiskGuard, RiskPolicy};
use scheduler_core::{EngineOptions, SchedulerEngine};
use scheduler_proto::{BootstrapRequest, Role};
use std::env;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;
use telemetry::TelemetryStore;
use tenants::TenantStore;
use tokio::net::TcpListener;
use tracing::{error, info};
use uuid::Uuid;

fn env_or(key: &str, default: &str) -> String {
    env::var(key)
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| default.to_owned())
}

fn env_u64(key: &str, default: u64) -> u64 {
    env::var(key)
        .ok()
        .and_then(|s| s.trim().parse::<u64>().ok())
        .filter(|v| *v > 0)
        .unwrap_or(default)
}

#[tokio::main]
async fn main() {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info")),
        )
        .with_target(false)
        .init();

    let listen_addr = env_or("LISTEN_ADDR", "0.0.0.0:18787");
    let default_pool_id = env_or("DEFAULT_POOL_ID", "default");
    let node_token = env_or("NODE_TOKEN", "");
    let internal_token = env_or("INTERNAL_TOKEN", "");
    let api_key = env_or("GATEWAY_API_KEY", "");
    let require_auth = matches!(
        env_or("REQUIRE_AUTH", "0").to_ascii_lowercase().as_str(),
        "1" | "true" | "yes" | "on"
    );
    if require_auth {
        for (name, val) in [
            ("INTERNAL_TOKEN", &internal_token),
            ("NODE_TOKEN", &node_token),
            ("GATEWAY_API_KEY", &api_key),
        ] {
            if val.len() < 20 {
                error!(
                    var = name,
                    len = val.len(),
                    "REQUIRE_AUTH=1 requires strong secret (>= 20 chars); refusing to start"
                );
                std::process::exit(2);
            }
        }
    }
    let trust_proxy = matches!(
        env_or("TRUST_PROXY", "0").to_ascii_lowercase().as_str(),
        "1" | "true" | "yes" | "on"
    );
    let auth_guard = AuthFailGuard::new(
        env_u64("AUTH_MAX_FAILS", 5) as u32,
        env_u64("AUTH_WINDOW_SECS", 60),
        env_u64("AUTH_LOCKOUT_SECS", 900),
        trust_proxy,
    );
    let lease_ttl_ms = env_u64("LEASE_TTL_MS", 120_000);
    let heartbeat_timeout_ms = env_u64("HEARTBEAT_TIMEOUT_MS", 30_000);
    let max_switch_attempts = env_u64("MAX_SWITCH_ATTEMPTS", 3) as u32;
    let state_path = PathBuf::from(env_or("STATE_FILE", ".runtime-macmini/platform-state.json"));
    let database_url = env_or("DATABASE_URL", "");

    let pg = if !database_url.is_empty() {
        match PgStore::connect(&database_url).await {
            Ok(store) => Some(store),
            Err(err) => {
                error!(error = %err, "failed to initialize PostgreSQL backend");
                std::process::exit(1);
            }
        }
    } else {
        None
    };

    let (
        initial_keys,
        initial_risk_policy,
        initial_bans,
        mut initial_models,
        initial_pool_policy,
        initial_pools,
        initial_pricing,
        initial_pricing_synced,
        initial_pricing_meta,
        custom_catalog_seeded,
        initial_general,
        initial_blocked_logs,
        initial_cat_counts,
        initial_req_logs,
        initial_req_totals,
        initial_node_cfgs,
    ) =
        if let Some(ref store) = pg {
            let mut loaded = match store.load_all().await {
                Ok(l) => l,
                Err(err) => {
                    error!(error = %err, "failed to load state from PostgreSQL");
                    std::process::exit(1);
                }
            };
            // One-time import from legacy JSON file when PostgreSQL is brand new.
            if loaded.keys.is_empty()
                && loaded.risk_policy.is_none()
                && loaded.models.is_empty()
                && let Some(legacy) = load_persisted_state(&state_path)
            {
                info!("importing legacy JSON state into PostgreSQL");
                for k in &legacy.keys {
                    let _ = store.upsert_tenant_key(k).await;
                }
                if let Ok(val) = serde_json::to_value(&legacy.risk_policy) {
                    let _ = store.save_setting("risk_policy", &val).await;
                }
                for b in &legacy.bans {
                    let _ = store.upsert_ban(b).await;
                }
                if !legacy.models.is_empty() {
                    let _ = store.replace_models(&legacy.models).await;
                }
                loaded.keys = legacy.keys;
                loaded.risk_policy = Some(legacy.risk_policy);
                loaded.bans = legacy.bans;
                loaded.models = legacy.models;
            }
            let parsed_general = loaded
                .general_settings
                .and_then(|v| {
                    Some(GeneralSettings {
                        site_name: v
                            .get("site_name")
                            .and_then(serde_json::Value::as_str)
                            .unwrap_or("Mac mini 集群控制台")
                            .to_owned(),
                        default_model: v
                            .get("default_model")
                            .and_then(serde_json::Value::as_str)
                            .unwrap_or("claude-sonnet-5-6")
                            .to_owned(),
                        log_retention_days: v
                            .get("log_retention_days")
                            .and_then(serde_json::Value::as_u64)
                            .unwrap_or(30) as u32,
                        aux_haiku_pool_id: v
                            .get("aux_haiku_pool_id")
                            .and_then(serde_json::Value::as_str)
                            .unwrap_or("")
                            .trim()
                            .to_owned(),
                    })
                })
                .unwrap_or_default();
            (
                loaded.keys,
                loaded.risk_policy.unwrap_or_default(),
                loaded.bans,
                loaded.models,
                loaded.pool_policy,
                loaded.pools,
                loaded.model_pricing,
                loaded.pricing_synced,
                loaded.pricing_sync_meta,
                loaded.custom_catalog_seeded,
                parsed_general,
                loaded.blocked_logs,
                loaded.category_counts,
                loaded.request_logs,
                loaded.request_totals,
                loaded.node_configs,
            )
        } else {
            let persisted = load_persisted_state(&state_path).unwrap_or_else(|| PersistedState {
                keys: Vec::new(),
                risk_policy: RiskPolicy::default(),
                bans: Vec::new(),
                models: Vec::new(),
            });
            (
                persisted.keys,
                persisted.risk_policy,
                persisted.bans,
                persisted.models,
                None,
                Vec::new(),
                Default::default(),
                Default::default(),
                None,
                false,
                GeneralSettings::default(),
                Vec::new(),
                Default::default(),
                Vec::new(),
                Default::default(),
                Vec::new(),
            )
        };

    let tenants = TenantStore::new(
        &api_key,
        default_pool_id.clone(),
        pg.is_none().then_some(state_path.clone()),
        initial_keys,
    );
    let risk = RiskGuard::new(initial_risk_policy, initial_bans);
    if let Some(ref store) = pg {
        tenants.set_db(store.clone());
        // Ensure built-in .env key exists in PostgreSQL immediately.
        for rec in tenants.snapshot_records() {
            if rec.builtin {
                let _ = store.upsert_tenant_key(&rec).await;
            }
        }
        risk.set_db(store.clone());
        risk.seed_blocked_logs(initial_blocked_logs, initial_cat_counts);
    }

    let controller_epoch = format!("epoch-{}", &Uuid::new_v4().simple().to_string()[..8]);

    let engine = Arc::new(SchedulerEngine::new(EngineOptions {
        lease_ttl_ms,
        ..Default::default()
    }));

    let boot = engine.bootstrap(BootstrapRequest {
        controller_epoch: CompactString::from(controller_epoch.as_str()),
        role: Role::Leader,
        config_version: Some(1),
        config_snapshot: NodeHub::build_base_snapshot(&default_pool_id, 1),
        ..Default::default()
    });
    info!(
        epoch = %boot.epoch,
        pool = %default_pool_id,
        keys = tenants.list().len(),
        "bootstrapped real vm2api SchedulerEngine"
    );

    let pricing = PricingStore::new(initial_pricing);
    if !initial_pricing_synced.is_empty() || initial_pricing_meta.is_some() {
        pricing.set_synced(
            initial_pricing_synced,
            initial_pricing_meta.unwrap_or_default(),
        );
    }
    let general_settings = Arc::new(RwLock::new(initial_general));

    // One-time migration to the compact active Claude model catalog (no retired models).
    if !custom_catalog_seeded {
        initial_models = hub::default_claude_catalog();
        if let Some(ref store) = pg {
            let _ = store.replace_models(&initial_models).await;
            let _ = store
                .save_setting("active_catalog_v2", &serde_json::json!(true))
                .await;
        }
    }

    let hub = NodeHub::new(
        Arc::clone(&engine),
        default_pool_id,
        heartbeat_timeout_ms,
        boot.config_version,
    );
    hub.set_pricing(pricing.clone());
    hub.seed_models(initial_models);
    if !initial_pools.is_empty() {
        hub.seed_pools(initial_pools);
    }
    if !initial_node_cfgs.is_empty() {
        hub.seed_node_configs(initial_node_cfgs);
    }
    if let Some(pp) = initial_pool_policy {
        hub.set_pool_policy_silent(pp);
    }
    if let Some(ref store) = pg {
        hub.set_db(store.clone());
        for p in hub.list_pools() {
            let _ = store.upsert_pool(&p).await;
        }
    }

    // Background reaper for expired leases, stickies, cooldowns, RPM/dup windows, bans, and auth lockouts.
    let reaper_engine = Arc::clone(&engine);
    let reaper_risk = risk.clone();
    let reaper_auth = auth_guard.clone();
    let reaper_handle = tokio::spawn(async move {
        let mut tick = tokio::time::interval(Duration::from_secs(5));
        loop {
            tick.tick().await;
            reaper_engine.reap_expired();
            reaper_risk.reap_expired();
            reaper_auth.reap_expired();
        }
    });
    let sweeper_handle = hub.spawn_sweeper();

    let static_dir = env::var("STATIC_DIR")
        .ok()
        .map(|s| PathBuf::from(s.trim()))
        .filter(|p| p.is_dir())
        .or_else(|| {
            let p = PathBuf::from("web-macmini/dist");
            p.is_dir().then_some(p)
        });

    let telemetry = TelemetryStore::new();
    if let Some(ref store) = pg {
        telemetry.set_db(store.clone());
        telemetry.seed(initial_req_logs, initial_req_totals);
    }
    let shutdown_hub = hub.clone();
    let shutdown_pg = pg.clone();
    let state = AppState {
        engine,
        hub,
        telemetry,
        pricing,
        general_settings,
        tenants: tenants.clone(),
        risk: risk.clone(),
        db: pg,
        auth_guard,
        static_dir,
        controller_epoch,
        node_token,
        internal_token,
        max_switch_attempts,
    };

    let app = build_app(state);
    let addr: SocketAddr = match listen_addr.parse() {
        Ok(a) => a,
        Err(e) => {
            error!(addr = %listen_addr, error = %e, "invalid LISTEN_ADDR");
            std::process::exit(2);
        }
    };

    let listener = match TcpListener::bind(addr).await {
        Ok(l) => l,
        Err(e) => {
            error!(addr = %addr, error = %e, "failed to bind");
            std::process::exit(1);
        }
    };

    info!(
        addr = %addr,
        "kin-macmini listening (UI: /, WS Hub: /ws/node, API: /v1/messages & /v1/chat/turns, IPC: /internal/v1/*)"
    );

    let res = axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(shutdown_signal())
    .await;

    reaper_handle.abort();
    sweeper_handle.abort();
    if let Some(ref store) = shutdown_pg {
        let models = shutdown_hub.list_models();
        if !models.is_empty() {
            let _ = store.replace_models(&models).await;
        }
        if let Ok(val) = serde_json::to_value(risk.policy()) {
            let _ = store.save_setting("risk_policy", &val).await;
        }
    } else {
        let models = shutdown_hub.list_models();
        save_persisted_state(&tenants, &risk, &models);
    }

    if let Err(e) = res {
        error!(error = %e, "server exited with error");
        std::process::exit(1);
    }
    info!("kin-macmini stopped cleanly");
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let term = async {
        if let Ok(mut sig) = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            sig.recv().await;
        } else {
            std::future::pending::<()>().await;
        }
    };
    #[cfg(not(unix))]
    let term = std::future::pending::<()>();

    tokio::select! {
        _ = ctrl_c => {}
        _ = term => {}
    }
}
