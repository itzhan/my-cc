//! PostgreSQL persistence layer for `kin-macmini` using `deadpool-postgres` + `tokio-postgres`.
//!
//! Stores:
//! - `platform_settings` (`risk_policy`, `pool_policy` as JSONB)
//! - `tenant_keys` (multi-tenant API keys, SHA-256 hashes, quotas, usage counters)
//! - `risk_bans` (active manual/automatic bans)
//! - `risk_blocked_logs` (redacted audit trail + category counts)
//! - `cluster_models` (live SDK-probed model catalog)
//! - `request_logs` (full durable forwarding logs & startup aggregate metrics)
//! - `node_configs` (per-node tier/weight/concurrency/enabled overrides)

use crate::hub::{ClusterModelInfo, PoolDefinition, PoolPolicy, now_ms};
use crate::pricing::ModelPrice;
use crate::risk_guard::{BanRecord, BlockedEvent, RiskPolicy};
use crate::telemetry::RequestLogEntry;
use crate::tenants::TenantKeyRecord;
use deadpool_postgres::{Manager, ManagerConfig, Pool, RecyclingMethod};
use serde::Serialize;
use serde_json::Value;
use std::collections::BTreeMap;
use tokio::sync::mpsc;
use tokio_postgres::NoTls;
use tracing::{info, warn};

const SCHEMA_SQL: &str = r#"
CREATE TABLE IF NOT EXISTS platform_settings (
    key TEXT PRIMARY KEY,
    value JSONB NOT NULL,
    updated_at_ms BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS tenant_keys (
    id TEXT PRIMARY KEY,
    label TEXT NOT NULL,
    key_preview TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    pool_id TEXT NOT NULL,
    enabled BOOLEAN NOT NULL DEFAULT TRUE,
    max_rpm INT NOT NULL DEFAULT 60,
    max_concurrency INT NOT NULL DEFAULT 4,
    max_body_bytes BIGINT NOT NULL DEFAULT 8388608,
    risk_exempt BOOLEAN NOT NULL DEFAULT FALSE,
    builtin BOOLEAN NOT NULL DEFAULT FALSE,
    created_at_ms BIGINT NOT NULL,
    last_used_at_ms BIGINT,
    total_requests BIGINT NOT NULL DEFAULT 0,
    total_blocked BIGINT NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS risk_bans (
    target TEXT PRIMARY KEY,
    reason TEXT NOT NULL,
    category TEXT NOT NULL,
    hits INT NOT NULL DEFAULT 1,
    created_at_ms BIGINT NOT NULL,
    expires_at_ms BIGINT
);

CREATE TABLE IF NOT EXISTS risk_blocked_logs (
    id BIGSERIAL PRIMARY KEY,
    ts_ms BIGINT NOT NULL,
    key_id TEXT NOT NULL,
    key_label TEXT NOT NULL,
    session_id TEXT NOT NULL,
    stage TEXT NOT NULL,
    category TEXT NOT NULL,
    rule_id TEXT NOT NULL,
    http_status INT NOT NULL,
    preview TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_risk_blocked_logs_ts ON risk_blocked_logs (ts_ms DESC);
CREATE INDEX IF NOT EXISTS idx_risk_blocked_logs_cat ON risk_blocked_logs (category);

CREATE TABLE IF NOT EXISTS cluster_models (
    id TEXT PRIMARY KEY,
    display_name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    aliases JSONB NOT NULL DEFAULT '[]'::jsonb,
    created_at TEXT NOT NULL,
    supports_effort BOOLEAN NOT NULL DEFAULT FALSE,
    supported_effort_levels JSONB NOT NULL DEFAULT '[]'::jsonb,
    supports_adaptive_thinking BOOLEAN NOT NULL DEFAULT FALSE,
    supports_fast_mode BOOLEAN NOT NULL DEFAULT FALSE,
    supports_auto_mode BOOLEAN NOT NULL DEFAULT FALSE,
    nodes JSONB NOT NULL DEFAULT '[]'::jsonb,
    sort_order INT NOT NULL DEFAULT 0,
    updated_at_ms BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS request_logs (
    id BIGSERIAL PRIMARY KEY,
    ts_ms BIGINT NOT NULL,
    request_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    cli_session_uuid TEXT,
    node_key TEXT NOT NULL,
    model TEXT NOT NULL,
    ok BOOLEAN NOT NULL,
    http_status INT NOT NULL,
    committed BOOLEAN NOT NULL,
    stood_in BOOLEAN NOT NULL,
    attempts INT NOT NULL,
    ttft_ms BIGINT,
    duration_ms BIGINT NOT NULL,
    input_tokens BIGINT NOT NULL DEFAULT 0,
    output_tokens BIGINT NOT NULL DEFAULT 0,
    cache_read_tokens BIGINT NOT NULL DEFAULT 0,
    stop_reason TEXT,
    error_code TEXT,
    error_message TEXT
);
CREATE INDEX IF NOT EXISTS idx_request_logs_ts ON request_logs (ts_ms DESC);
CREATE INDEX IF NOT EXISTS idx_request_logs_session ON request_logs (session_id);

CREATE TABLE IF NOT EXISTS node_configs (
    node_key TEXT PRIMARY KEY,
    node_id TEXT NOT NULL,
    pool_id TEXT NOT NULL,
    weight_tier INT NOT NULL DEFAULT 5,
    sub_weight INT NOT NULL DEFAULT 10,
    max_concurrency INT NOT NULL DEFAULT 2,
    enabled BOOLEAN NOT NULL DEFAULT TRUE,
    manual_paused BOOLEAN NOT NULL DEFAULT FALSE,
    updated_at_ms BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS pools (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    enabled BOOLEAN NOT NULL DEFAULT TRUE,
    policy JSONB NOT NULL,
    updated_at_ms BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS sticky_snapshots (
    binding_key TEXT PRIMARY KEY,
    scope_kind TEXT NOT NULL,
    pool_id TEXT NOT NULL,
    identity_id TEXT NOT NULL,
    node_key TEXT NOT NULL,
    node_id TEXT NOT NULL,
    hits BIGINT NOT NULL DEFAULT 0,
    last_seen_ms BIGINT NOT NULL,
    expires_at_ms BIGINT NOT NULL
);

ALTER TABLE request_logs ADD COLUMN IF NOT EXISTS key_id TEXT;
ALTER TABLE request_logs ADD COLUMN IF NOT EXISTS key_label TEXT;
ALTER TABLE request_logs ADD COLUMN IF NOT EXISTS protocol TEXT NOT NULL DEFAULT 'anthropic';
ALTER TABLE request_logs ADD COLUMN IF NOT EXISTS cache_create_tokens BIGINT NOT NULL DEFAULT 0;
ALTER TABLE request_logs ADD COLUMN IF NOT EXISTS cache_create_1h_tokens BIGINT NOT NULL DEFAULT 0;
ALTER TABLE request_logs ADD COLUMN IF NOT EXISTS cost_usd DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE request_logs ADD COLUMN IF NOT EXISTS is_stream BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE request_logs ADD COLUMN IF NOT EXISTS sticky_hit BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE node_configs ADD COLUMN IF NOT EXISTS manual_paused BOOLEAN NOT NULL DEFAULT FALSE;
"#;

#[derive(Clone, Debug, Serialize)]
pub struct GeneralSettings {
    pub site_name: String,
    pub default_model: String,
    pub log_retention_days: u32,
    /// Optional auxiliary pool ID for high-frequency `haiku` background calls.
    /// Empty string disables splitting and keeps calls on the caller's pool.
    #[serde(default)]
    pub aux_haiku_pool_id: String,
}

impl Default for GeneralSettings {
    fn default() -> Self {
        Self {
            site_name: "Mac mini 集群控制台".to_owned(),
            default_model: "claude-sonnet-5-6".to_owned(),
            log_retention_days: 30,
            aux_haiku_pool_id: String::new(),
        }
    }
}

#[derive(Clone, Debug, Serialize)]
pub struct UsageGroupRow {
    pub key: String,
    pub label: String,
    pub requests: u64,
    pub errors: u64,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_read_tokens: u64,
    pub cache_create_tokens: u64,
    pub cost_usd: f64,
    pub avg_ttft_ms: u64,
}

#[derive(Clone, Debug, Serialize)]
pub struct ActiveSessionRow {
    pub session_id: String,
    pub node_key: String,
    pub model: String,
    pub requests: u64,
    pub last_ts_ms: u64,
}

#[derive(Clone, Debug, Serialize)]
pub struct UsageSeriesPoint {
    pub bucket: String,
    pub requests: u64,
    pub errors: u64,
    pub cost_usd: f64,
    pub tokens: u64,
}

#[derive(Clone, Debug, Serialize)]
pub struct FamilySlaRow {
    pub family: String,
    pub requests: u64,
    pub errors: u64,
    pub ttft_avg_ms: u64,
    pub dur_avg_ms: u64,
}

#[derive(Clone, Debug, Serialize)]
pub struct ErrorGroupRow {
    pub http_status: u16,
    pub error_code: String,
    pub error_message: String,
    pub count: u64,
    pub last_ts_ms: u64,
}

#[derive(Clone, Debug, Serialize)]
pub struct Overview1hStats {
    pub requests: u64,
    pub ok: u64,
    pub errors: u64,
    pub success_rate_pct: f64,
    pub error_rate_pct: f64,
    pub err_429: u64,
    pub err_503: u64,
    pub err_529: u64,
    pub ttft_p50_ms: Option<u64>,
    pub ttft_p95_ms: Option<u64>,
    pub ttft_p99_ms: Option<u64>,
    pub ttft_max_ms: Option<u64>,
    pub ttft_avg_ms: Option<u64>,
    pub ttft_samples: u64,
    pub dur_p50_ms: Option<u64>,
    pub dur_p95_ms: Option<u64>,
    pub dur_avg_ms: Option<u64>,
    pub qps_avg: f64,
    pub qps_current: f64,
    pub qps_peak: f64,
    pub tps_total: f64,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_read_tokens: u64,
    pub cache_create_tokens: u64,
    pub cache_hit_pct: Option<f64>,
    pub warm_requests: u64,
    pub warm_cache_hit_pct: Option<f64>,
    pub stream_count: u64,
    pub stream_ratio_pct: Option<f64>,
    pub sticky_hits: u64,
    pub sticky_ratio_pct: Option<f64>,
    pub families: Vec<FamilySlaRow>,
    pub error_groups: Vec<ErrorGroupRow>,
    pub active_sessions: Vec<ActiveSessionRow>,
}

#[derive(Clone, Debug, Serialize)]
pub struct UsageReport {
    pub range: String,
    pub total_requests: u64,
    pub total_ok: u64,
    pub total_errors: u64,
    pub total_input_tokens: u64,
    pub total_output_tokens: u64,
    pub total_cache_read_tokens: u64,
    pub total_cache_create_tokens: u64,
    pub total_cache_create_1h_tokens: u64,
    pub warm_requests: u64,
    pub warm_cache_hit_pct: Option<f64>,
    pub total_cost_usd: f64,
    pub avg_duration_ms: u64,
    pub rpm_1m: u64,
    pub today_requests: u64,
    pub today_cost_usd: f64,
    pub yesterday_requests: u64,
    pub yesterday_cost_usd: f64,
    pub req_delta_pct: f64,
    pub cost_delta_pct: f64,
    pub active_sessions: Vec<ActiveSessionRow>,
    pub series: Vec<UsageSeriesPoint>,
    pub by_model: Vec<UsageGroupRow>,
    pub by_key: Vec<UsageGroupRow>,
    pub by_node: Vec<UsageGroupRow>,
}

#[derive(Clone, Debug)]
pub struct NodeConfigRow {
    pub node_key: String,
    pub node_id: String,
    pub pool_id: String,
    pub weight_tier: u16,
    pub sub_weight: u32,
    pub max_concurrency: u32,
    pub enabled: bool,
    pub manual_paused: bool,
}

#[derive(Clone, Debug, Default)]
pub struct RequestLogTotals {
    pub total_requests: u64,
    pub total_ok: u64,
    pub total_errors: u64,
    pub total_failovers: u64,
    pub ttft_sum_ms: u64,
    pub ttft_count: u64,
    pub total_input_tokens: u64,
    pub total_output_tokens: u64,
    pub total_cache_read_tokens: u64,
    pub total_cache_create_tokens: u64,
    pub total_cost_usd: f64,
}

pub struct LoadedPgState {
    pub keys: Vec<TenantKeyRecord>,
    pub risk_policy: Option<RiskPolicy>,
    pub pool_policy: Option<PoolPolicy>,
    pub pools: Vec<PoolDefinition>,
    pub model_pricing: BTreeMap<String, ModelPrice>,
    pub pricing_synced: BTreeMap<String, ModelPrice>,
    pub pricing_sync_meta: Option<crate::pricing::PricingSyncMeta>,
    pub custom_catalog_seeded: bool,
    pub general_settings: Option<Value>,
    pub bans: Vec<BanRecord>,
    pub blocked_logs: Vec<BlockedEvent>,
    pub category_counts: BTreeMap<String, u64>,
    pub models: Vec<ClusterModelInfo>,
    pub request_logs: Vec<RequestLogEntry>,
    pub request_totals: RequestLogTotals,
    pub node_configs: Vec<NodeConfigRow>,
}

enum BgWrite {
    RequestLog(RequestLogEntry),
    BlockedEvent(BlockedEvent),
    UpsertBan(BanRecord),
    DeleteBan(String),
    TouchKeyStats {
        id: String,
        last_used_at_ms: Option<u64>,
        total_requests: u64,
        total_blocked: u64,
    },
    UpsertNodeConfig(NodeConfigRow),
    ReplaceModels(Vec<ClusterModelInfo>),
    SaveSetting {
        key: String,
        value: Value,
    },
}

#[derive(Clone)]
pub struct PgStore {
    pool: Pool,
    tx: mpsc::UnboundedSender<BgWrite>,
}

impl PgStore {
    pub async fn connect(database_url: &str) -> Result<Self, String> {
        let cfg: tokio_postgres::Config = database_url
            .parse()
            .map_err(|e| format!("invalid DATABASE_URL: {e}"))?;
        let mgr = Manager::from_config(
            cfg,
            NoTls,
            ManagerConfig {
                recycling_method: RecyclingMethod::Fast,
            },
        );
        let pool = Pool::builder(mgr)
            .max_size(8)
            .build()
            .map_err(|e| format!("failed to build postgres pool: {e}"))?;

        let client = pool
            .get()
            .await
            .map_err(|e| format!("failed to connect to postgres: {e}"))?;
        client
            .batch_execute(SCHEMA_SQL)
            .await
            .map_err(|e| format!("failed to run postgres schema migration: {e}"))?;
        drop(client);

        let (tx, mut rx) = mpsc::unbounded_channel::<BgWrite>();
        let writer_pool = pool.clone();
        tokio::spawn(async move {
            while let Some(op) = rx.recv().await {
                if let Err(err) = execute_bg_write(&writer_pool, op).await {
                    warn!(error = %err, "postgres background write failed");
                }
            }
        });

        info!("connected to PostgreSQL and verified schema migrations");
        Ok(Self { pool, tx })
    }

    pub async fn ping(&self) -> Result<(), String> {
        let client = self
            .pool
            .get()
            .await
            .map_err(|e| format!("pg pool error: {e}"))?;
        client
            .query_one("SELECT 1", &[])
            .await
            .map_err(|e| format!("pg ping error: {e}"))?;
        Ok(())
    }

    pub async fn load_all(&self) -> Result<LoadedPgState, String> {
        let client = self
            .pool
            .get()
            .await
            .map_err(|e| format!("pg get error: {e}"))?;

        // Settings
        let mut risk_policy = None;
        let mut pool_policy = None;
        let mut model_pricing = BTreeMap::new();
        let mut pricing_synced = BTreeMap::new();
        let mut pricing_sync_meta = None;
        let mut custom_catalog_seeded = false;
        let mut general_settings = None;
        let setting_rows = client
            .query("SELECT key, value FROM platform_settings", &[])
            .await
            .map_err(|e| format!("load platform_settings: {e}"))?;
        for row in setting_rows {
            let key: String = row.get(0);
            let value: Value = row.get(1);
            match key.as_str() {
                "risk_policy" => risk_policy = serde_json::from_value(value).ok(),
                "pool_policy" => pool_policy = serde_json::from_value(value).ok(),
                "model_pricing" => {
                    model_pricing = serde_json::from_value(value).unwrap_or_default();
                }
                "pricing_synced" => {
                    pricing_synced = serde_json::from_value(value).unwrap_or_default();
                }
                "pricing_sync_meta" => {
                    pricing_sync_meta = serde_json::from_value(value).ok();
                }
                "active_catalog_v2" => {
                    custom_catalog_seeded = value.as_bool().unwrap_or(false);
                }
                "general_settings" => general_settings = Some(value),
                _ => {}
            }
        }

        // Pools
        let pool_rows = client
            .query(
                "SELECT id, name, description, enabled, policy FROM pools ORDER BY id ASC",
                &[],
            )
            .await
            .map_err(|e| format!("load pools: {e}"))?;
        let pools = pool_rows
            .into_iter()
            .filter_map(|r| {
                let policy: PoolPolicy = serde_json::from_value(r.get(4)).ok()?;
                Some(PoolDefinition {
                    id: r.get(0),
                    name: r.get(1),
                    description: r.get(2),
                    enabled: r.get(3),
                    policy,
                })
            })
            .collect();

        // Tenant keys
        let key_rows = client
            .query(
                "SELECT id, label, key_preview, token_hash, pool_id, enabled, max_rpm, max_concurrency,
                        max_body_bytes, risk_exempt, builtin, created_at_ms, last_used_at_ms,
                        total_requests, total_blocked
                 FROM tenant_keys
                 ORDER BY builtin DESC, created_at_ms ASC",
                &[],
            )
            .await
            .map_err(|e| format!("load tenant_keys: {e}"))?;
        let keys = key_rows
            .into_iter()
            .map(|r| TenantKeyRecord {
                id: r.get(0),
                label: r.get(1),
                key_preview: r.get(2),
                token_hash: r.get(3),
                pool_id: r.get(4),
                enabled: r.get(5),
                max_rpm: (r.get::<_, i32>(6)).max(1) as usize,
                max_concurrency: (r.get::<_, i32>(7)).max(1) as usize,
                max_body_bytes: (r.get::<_, i64>(8)).max(1024) as usize,
                risk_exempt: r.get(9),
                builtin: r.get(10),
                created_at_ms: (r.get::<_, i64>(11)).max(0) as u64,
                last_used_at_ms: r.get::<_, Option<i64>>(12).map(|v| v.max(0) as u64),
                total_requests: (r.get::<_, i64>(13)).max(0) as u64,
                total_blocked: (r.get::<_, i64>(14)).max(0) as u64,
            })
            .collect();

        // Active bans
        let now = now_ms() as i64;
        let ban_rows = client
            .query(
                "SELECT target, reason, category, hits, created_at_ms, expires_at_ms
                 FROM risk_bans
                 WHERE expires_at_ms IS NULL OR expires_at_ms > $1
                 ORDER BY created_at_ms DESC",
                &[&now],
            )
            .await
            .map_err(|e| format!("load risk_bans: {e}"))?;
        let bans = ban_rows
            .into_iter()
            .map(|r| BanRecord {
                target: r.get(0),
                reason: r.get(1),
                category: r.get(2),
                hits: (r.get::<_, i32>(3)).max(0) as u32,
                created_at_ms: (r.get::<_, i64>(4)).max(0) as u64,
                expires_at_ms: r.get::<_, Option<i64>>(5).map(|v| v.max(0) as u64),
            })
            .collect();

        // Blocked logs (latest 200) + category counts
        let blocked_rows = client
            .query(
                "SELECT ts_ms, key_id, key_label, session_id, stage, category, rule_id, http_status, preview
                 FROM risk_blocked_logs
                 ORDER BY ts_ms DESC, id DESC
                 LIMIT 200",
                &[],
            )
            .await
            .map_err(|e| format!("load risk_blocked_logs: {e}"))?;
        let blocked_logs = blocked_rows
            .into_iter()
            .map(|r| BlockedEvent {
                ts_ms: (r.get::<_, i64>(0)).max(0) as u64,
                key_id: r.get(1),
                key_label: r.get(2),
                session_id: r.get(3),
                stage: r.get(4),
                category: r.get(5),
                rule_id: r.get(6),
                http_status: (r.get::<_, i32>(7)).max(0) as u16,
                preview: r.get(8),
            })
            .collect();

        let cat_rows = client
            .query(
                "SELECT category, COUNT(*)::BIGINT FROM risk_blocked_logs GROUP BY category",
                &[],
            )
            .await
            .map_err(|e| format!("load risk_blocked_logs counts: {e}"))?;
        let mut category_counts = BTreeMap::new();
        for r in cat_rows {
            category_counts.insert(r.get::<_, String>(0), (r.get::<_, i64>(1)).max(0) as u64);
        }

        // Cluster models
        let model_rows = client
            .query(
                "SELECT id, display_name, description, aliases, created_at, supports_effort,
                        supported_effort_levels, supports_adaptive_thinking, supports_fast_mode,
                        supports_auto_mode, nodes
                 FROM cluster_models
                 ORDER BY sort_order ASC, id ASC",
                &[],
            )
            .await
            .map_err(|e| format!("load cluster_models: {e}"))?;
        let models = model_rows
            .into_iter()
            .map(|r| ClusterModelInfo {
                id: r.get(0),
                display_name: r.get(1),
                description: r.get(2),
                aliases: serde_json::from_value(r.get(3)).unwrap_or_default(),
                created_at: r.get(4),
                supports_effort: r.get(5),
                supported_effort_levels: serde_json::from_value(r.get(6)).unwrap_or_default(),
                supports_adaptive_thinking: r.get(7),
                supports_fast_mode: r.get(8),
                supports_auto_mode: r.get(9),
                nodes: serde_json::from_value(r.get(10)).unwrap_or_default(),
            })
            .collect();

        // Request logs (latest 200) + aggregate metrics
        let log_rows = client
            .query(
                "SELECT ts_ms, request_id, session_id, cli_session_uuid, node_key, model, ok,
                        http_status, committed, stood_in, attempts, ttft_ms, duration_ms,
                        input_tokens, output_tokens, cache_read_tokens, stop_reason, error_code, error_message,
                        key_id, key_label, protocol, cache_create_tokens, cache_create_1h_tokens, cost_usd,
                        is_stream, sticky_hit
                 FROM request_logs
                 ORDER BY ts_ms DESC, id DESC
                 LIMIT 200",
                &[],
            )
            .await
            .map_err(|e| format!("load request_logs: {e}"))?;
        let request_logs = log_rows
            .into_iter()
            .map(|r| RequestLogEntry {
                ts_ms: (r.get::<_, i64>(0)).max(0) as u64,
                request_id: r.get(1),
                session_id: r.get(2),
                cli_session_uuid: r.get(3),
                node_key: r.get(4),
                model: r.get(5),
                ok: r.get(6),
                http_status: (r.get::<_, i32>(7)).max(0) as u16,
                committed: r.get(8),
                stood_in: r.get(9),
                attempts: (r.get::<_, i32>(10)).max(0) as u32,
                ttft_ms: r.get::<_, Option<i64>>(11).map(|v| v.max(0) as u64),
                duration_ms: (r.get::<_, i64>(12)).max(0) as u64,
                input_tokens: (r.get::<_, i64>(13)).max(0) as u64,
                output_tokens: (r.get::<_, i64>(14)).max(0) as u64,
                cache_read_tokens: (r.get::<_, i64>(15)).max(0) as u64,
                stop_reason: r.get(16),
                error_code: r.get(17),
                error_message: r.get(18),
                key_id: r.get(19),
                key_label: r.get(20),
                protocol: r.get::<_, Option<String>>(21).unwrap_or_else(|| "anthropic".to_owned()),
                cache_create_tokens: (r.get::<_, i64>(22)).max(0) as u64,
                cache_create_1h_tokens: (r.get::<_, i64>(23)).max(0) as u64,
                cost_usd: r.get::<_, f64>(24),
                is_stream: r.get::<_, bool>(25),
                sticky_hit: r.get::<_, bool>(26),
            })
            .collect();

        let agg = client
            .query_one(
                "SELECT
                    COUNT(*)::BIGINT,
                    COUNT(*) FILTER (WHERE ok)::BIGINT,
                    COUNT(*) FILTER (WHERE NOT ok)::BIGINT,
                    COUNT(*) FILTER (WHERE ok AND attempts > 1)::BIGINT,
                    COALESCE(SUM(ttft_ms), 0)::BIGINT,
                    COUNT(ttft_ms)::BIGINT,
                    COALESCE(SUM(input_tokens), 0)::BIGINT,
                    COALESCE(SUM(output_tokens), 0)::BIGINT,
                    COALESCE(SUM(cache_read_tokens), 0)::BIGINT,
                    COALESCE(SUM(cache_create_tokens), 0)::BIGINT,
                    COALESCE(SUM(cost_usd), 0)::DOUBLE PRECISION
                 FROM request_logs",
                &[],
            )
            .await
            .map_err(|e| format!("aggregate request_logs: {e}"))?;
        let request_totals = RequestLogTotals {
            total_requests: (agg.get::<_, i64>(0)).max(0) as u64,
            total_ok: (agg.get::<_, i64>(1)).max(0) as u64,
            total_errors: (agg.get::<_, i64>(2)).max(0) as u64,
            total_failovers: (agg.get::<_, i64>(3)).max(0) as u64,
            ttft_sum_ms: (agg.get::<_, i64>(4)).max(0) as u64,
            ttft_count: (agg.get::<_, i64>(5)).max(0) as u64,
            total_input_tokens: (agg.get::<_, i64>(6)).max(0) as u64,
            total_output_tokens: (agg.get::<_, i64>(7)).max(0) as u64,
            total_cache_read_tokens: (agg.get::<_, i64>(8)).max(0) as u64,
            total_cache_create_tokens: (agg.get::<_, i64>(9)).max(0) as u64,
            total_cost_usd: agg.get::<_, f64>(10),
        };

        // Node configs
        let node_rows = client
            .query(
                "SELECT node_key, node_id, pool_id, weight_tier, sub_weight, max_concurrency, enabled, manual_paused
                 FROM node_configs",
                &[],
            )
            .await
            .map_err(|e| format!("load node_configs: {e}"))?;
        let node_configs = node_rows
            .into_iter()
            .map(|r| NodeConfigRow {
                node_key: r.get(0),
                node_id: r.get(1),
                pool_id: r.get(2),
                weight_tier: (r.get::<_, i32>(3)).clamp(1, 10) as u16,
                sub_weight: (r.get::<_, i32>(4)).max(1) as u32,
                max_concurrency: (r.get::<_, i32>(5)).max(1) as u32,
                enabled: r.get(6),
                manual_paused: r.get(7),
            })
            .collect();

        Ok(LoadedPgState {
            keys,
            risk_policy,
            pool_policy,
            pools,
            model_pricing,
            pricing_synced,
            pricing_sync_meta,
            custom_catalog_seeded,
            general_settings,
            bans,
            blocked_logs,
            category_counts,
            models,
            request_logs,
            request_totals,
            node_configs,
        })
    }

    // Immediate awaited mutations (read-after-write durability for admin API calls)
    pub async fn save_setting(&self, key: &str, value: &Value) -> Result<(), String> {
        let client = self.pool.get().await.map_err(|e| e.to_string())?;
        save_setting_exec(&client, key, value).await
    }

    pub async fn upsert_tenant_key(&self, rec: &TenantKeyRecord) -> Result<(), String> {
        let client = self.pool.get().await.map_err(|e| e.to_string())?;
        upsert_tenant_key_exec(&client, rec).await
    }

    pub async fn delete_tenant_key(&self, id: &str) -> Result<(), String> {
        let client = self.pool.get().await.map_err(|e| e.to_string())?;
        client
            .execute("DELETE FROM tenant_keys WHERE id = $1", &[&id])
            .await
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub async fn upsert_ban(&self, rec: &BanRecord) -> Result<(), String> {
        let client = self.pool.get().await.map_err(|e| e.to_string())?;
        upsert_ban_exec(&client, rec).await
    }

    pub async fn delete_ban(&self, target: &str) -> Result<(), String> {
        let client = self.pool.get().await.map_err(|e| e.to_string())?;
        client
            .execute("DELETE FROM risk_bans WHERE target = $1", &[&target])
            .await
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub async fn replace_models(&self, models: &[ClusterModelInfo]) -> Result<(), String> {
        let client = self.pool.get().await.map_err(|e| e.to_string())?;
        replace_models_exec(&client, models).await
    }

    pub async fn upsert_pool(&self, p: &PoolDefinition) -> Result<(), String> {
        let client = self.pool.get().await.map_err(|e| e.to_string())?;
        let val = serde_json::to_value(&p.policy).map_err(|e| e.to_string())?;
        client
            .execute(
                "INSERT INTO pools (id, name, description, enabled, policy, updated_at_ms)
                 VALUES ($1, $2, $3, $4, $5, $6)
                 ON CONFLICT (id) DO UPDATE SET
                   name = EXCLUDED.name,
                   description = EXCLUDED.description,
                   enabled = EXCLUDED.enabled,
                   policy = EXCLUDED.policy,
                   updated_at_ms = EXCLUDED.updated_at_ms",
                &[&p.id, &p.name, &p.description, &p.enabled, &val, &(now_ms() as i64)],
            )
            .await
            .map_err(|e| format!("upsert pools: {e}"))?;
        Ok(())
    }

    pub async fn delete_pool(&self, id: &str) -> Result<(), String> {
        let client = self.pool.get().await.map_err(|e| e.to_string())?;
        client
            .execute("DELETE FROM pools WHERE id = $1", &[&id])
            .await
            .map_err(|e| format!("delete pools: {e}"))?;
        Ok(())
    }

    pub async fn active_sessions_5m(&self) -> Result<Vec<ActiveSessionRow>, String> {
        let client = self.pool.get().await.map_err(|e| e.to_string())?;
        let since = now_ms().saturating_sub(300_000) as i64;
        let rows = client
            .query(
                "SELECT session_id,
                        COALESCE(NULLIF(MAX(node_key), ''), '-'),
                        COALESCE(NULLIF(MAX(model), ''), '-'),
                        COUNT(*)::BIGINT,
                        MAX(ts_ms)::BIGINT
                 FROM request_logs
                 WHERE ts_ms >= $1
                 GROUP BY session_id
                 ORDER BY MAX(ts_ms) DESC
                 LIMIT 20",
                &[&since],
            )
            .await
            .map_err(|e| e.to_string())?;
        Ok(rows
            .into_iter()
            .map(|r| ActiveSessionRow {
                session_id: r.get(0),
                node_key: r.get(1),
                model: r.get(2),
                requests: (r.get::<_, i64>(3)).max(0) as u64,
                last_ts_ms: (r.get::<_, i64>(4)).max(0) as u64,
            })
            .collect())
    }

    pub async fn overview_1h_stats(&self) -> Result<Overview1hStats, String> {
        let client = self.pool.get().await.map_err(|e| e.to_string())?;
        let now = now_ms();
        let since_1h = now.saturating_sub(3_600_000) as i64;
        let since_60s = now.saturating_sub(60_000) as i64;

        let agg = client
            .query_one(
                "SELECT
                    COUNT(*)::BIGINT,
                    COUNT(*) FILTER (WHERE ok)::BIGINT,
                    COUNT(*) FILTER (WHERE NOT ok)::BIGINT,
                    COUNT(*) FILTER (WHERE http_status = 429)::BIGINT,
                    COUNT(*) FILTER (WHERE http_status = 503)::BIGINT,
                    COUNT(*) FILTER (WHERE http_status = 529)::BIGINT,
                    percentile_cont(0.50) WITHIN GROUP (ORDER BY ttft_ms)::DOUBLE PRECISION,
                    percentile_cont(0.95) WITHIN GROUP (ORDER BY ttft_ms)::DOUBLE PRECISION,
                    percentile_cont(0.99) WITHIN GROUP (ORDER BY ttft_ms)::DOUBLE PRECISION,
                    MAX(ttft_ms)::BIGINT,
                    AVG(ttft_ms)::DOUBLE PRECISION,
                    COUNT(ttft_ms)::BIGINT,
                    percentile_cont(0.50) WITHIN GROUP (ORDER BY duration_ms)::DOUBLE PRECISION,
                    percentile_cont(0.95) WITHIN GROUP (ORDER BY duration_ms)::DOUBLE PRECISION,
                    AVG(duration_ms)::DOUBLE PRECISION,
                    COUNT(*) FILTER (WHERE ts_ms >= $2)::BIGINT,
                    COALESCE(SUM(input_tokens), 0)::BIGINT,
                    COALESCE(SUM(output_tokens), 0)::BIGINT,
                    COALESCE(SUM(cache_read_tokens), 0)::BIGINT,
                    COALESCE(SUM(cache_create_tokens), 0)::BIGINT,
                    COUNT(*) FILTER (WHERE is_stream)::BIGINT,
                    COUNT(*) FILTER (WHERE sticky_hit)::BIGINT,
                    COUNT(*) FILTER (WHERE cache_read_tokens > 0)::BIGINT,
                    COALESCE(SUM(cache_read_tokens) FILTER (WHERE cache_read_tokens > 0), 0)::BIGINT,
                    COALESCE(SUM(input_tokens + cache_read_tokens + cache_create_tokens) FILTER (WHERE cache_read_tokens > 0), 0)::BIGINT
                 FROM request_logs
                 WHERE ts_ms >= $1",
                &[&since_1h, &since_60s],
            )
            .await
            .map_err(|e| format!("overview_1h agg: {e}"))?;

        let peak_row = client
            .query_one(
                "SELECT COALESCE(MAX(c), 0)::BIGINT FROM (
                    SELECT COUNT(*) AS c FROM request_logs WHERE ts_ms >= $1 GROUP BY (ts_ms / 10000)
                 ) t",
                &[&since_1h],
            )
            .await
            .map_err(|e| format!("overview peak: {e}"))?;

        let requests = (agg.get::<_, i64>(0)).max(0) as u64;
        let ok = (agg.get::<_, i64>(1)).max(0) as u64;
        let errors = (agg.get::<_, i64>(2)).max(0) as u64;
        let last_60s = (agg.get::<_, i64>(15)).max(0) as u64;
        let peak_10s = (peak_row.get::<_, i64>(0)).max(0) as u64;
        let input_tokens = (agg.get::<_, i64>(16)).max(0) as u64;
        let output_tokens = (agg.get::<_, i64>(17)).max(0) as u64;
        let cache_read_tokens = (agg.get::<_, i64>(18)).max(0) as u64;
        let cache_create_tokens = (agg.get::<_, i64>(19)).max(0) as u64;
        let stream_count = (agg.get::<_, i64>(20)).max(0) as u64;
        let sticky_hits = (agg.get::<_, i64>(21)).max(0) as u64;
        let warm_requests = (agg.get::<_, i64>(22)).max(0) as u64;
        let warm_cache_read = (agg.get::<_, i64>(23)).max(0) as u64;
        let warm_total_in = (agg.get::<_, i64>(24)).max(0) as u64;
        let total_in_all = input_tokens + cache_read_tokens + cache_create_tokens;

        // Model family breakdown
        let fam_rows = client
            .query(
                "SELECT
                    CASE
                        WHEN LOWER(model) LIKE '%opus%' THEN 'Opus'
                        WHEN LOWER(model) LIKE '%sonnet%' THEN 'Sonnet'
                        WHEN LOWER(model) LIKE '%haiku%' THEN 'Haiku'
                        WHEN LOWER(model) LIKE '%fable%' THEN 'Fable'
                        ELSE 'Other'
                    END AS fam,
                    COUNT(*)::BIGINT,
                    COUNT(*) FILTER (WHERE NOT ok)::BIGINT,
                    COALESCE(AVG(ttft_ms), 0)::BIGINT,
                    COALESCE(AVG(duration_ms), 0)::BIGINT
                 FROM request_logs
                 WHERE ts_ms >= $1
                 GROUP BY 1",
                &[&since_1h],
            )
            .await
            .map_err(|e| format!("overview families: {e}"))?;
        let mut fam_map = std::collections::HashMap::new();
        for r in fam_rows {
            fam_map.insert(
                r.get::<_, String>(0),
                FamilySlaRow {
                    family: r.get(0),
                    requests: (r.get::<_, i64>(1)).max(0) as u64,
                    errors: (r.get::<_, i64>(2)).max(0) as u64,
                    ttft_avg_ms: (r.get::<_, i64>(3)).max(0) as u64,
                    dur_avg_ms: (r.get::<_, i64>(4)).max(0) as u64,
                },
            );
        }
        let mut families = Vec::new();
        for name in ["Opus", "Sonnet", "Haiku", "Fable"] {
            families.push(fam_map.remove(name).unwrap_or_else(|| FamilySlaRow {
                family: name.to_owned(),
                requests: 0,
                errors: 0,
                ttft_avg_ms: 0,
                dur_avg_ms: 0,
            }));
        }
        if let Some(other) = fam_map.remove("Other") {
            families.push(other);
        }

        // Grouped errors (last 1h)
        let err_rows = client
            .query(
                "SELECT http_status,
                        COALESCE(NULLIF(error_code, ''), 'error'),
                        COALESCE(NULLIF(MAX(error_message), ''), ''),
                        COUNT(*)::BIGINT,
                        MAX(ts_ms)::BIGINT
                 FROM request_logs
                 WHERE ts_ms >= $1 AND NOT ok
                 GROUP BY http_status, COALESCE(NULLIF(error_code, ''), 'error')
                 ORDER BY COUNT(*) DESC, MAX(ts_ms) DESC
                 LIMIT 10",
                &[&since_1h],
            )
            .await
            .map_err(|e| format!("overview errors: {e}"))?;
        let error_groups = err_rows
            .into_iter()
            .map(|r| ErrorGroupRow {
                http_status: (r.get::<_, i32>(0)).max(0) as u16,
                error_code: r.get(1),
                error_message: r.get(2),
                count: (r.get::<_, i64>(3)).max(0) as u64,
                last_ts_ms: (r.get::<_, i64>(4)).max(0) as u64,
            })
            .collect();

        let active_sessions = self.active_sessions_5m().await.unwrap_or_default();

        Ok(Overview1hStats {
            requests,
            ok,
            errors,
            success_rate_pct: if requests > 0 { (ok as f64 / requests as f64) * 100.0 } else { 100.0 },
            error_rate_pct: if requests > 0 { (errors as f64 / requests as f64) * 100.0 } else { 0.0 },
            err_429: (agg.get::<_, i64>(3)).max(0) as u64,
            err_503: (agg.get::<_, i64>(4)).max(0) as u64,
            err_529: (agg.get::<_, i64>(5)).max(0) as u64,
            ttft_p50_ms: agg.get::<_, Option<f64>>(6).map(|v| v.max(0.0).round() as u64),
            ttft_p95_ms: agg.get::<_, Option<f64>>(7).map(|v| v.max(0.0).round() as u64),
            ttft_p99_ms: agg.get::<_, Option<f64>>(8).map(|v| v.max(0.0).round() as u64),
            ttft_max_ms: agg.get::<_, Option<i64>>(9).map(|v| v.max(0) as u64),
            ttft_avg_ms: agg.get::<_, Option<f64>>(10).map(|v| v.max(0.0).round() as u64),
            ttft_samples: (agg.get::<_, i64>(11)).max(0) as u64,
            dur_p50_ms: agg.get::<_, Option<f64>>(12).map(|v| v.max(0.0).round() as u64),
            dur_p95_ms: agg.get::<_, Option<f64>>(13).map(|v| v.max(0.0).round() as u64),
            dur_avg_ms: agg.get::<_, Option<f64>>(14).map(|v| v.max(0.0).round() as u64),
            qps_avg: (requests as f64 / 3600.0 * 1000.0).round() / 1000.0,
            qps_current: (last_60s as f64 / 60.0 * 1000.0).round() / 1000.0,
            qps_peak: (peak_10s as f64 / 10.0 * 1000.0).round() / 1000.0,
            tps_total: ((input_tokens + output_tokens) as f64 / 3600.0 * 10.0).round() / 10.0,
            input_tokens,
            output_tokens,
            cache_read_tokens,
            cache_create_tokens,
            cache_hit_pct: (total_in_all > 0).then(|| (cache_read_tokens as f64 / total_in_all as f64) * 100.0),
            warm_requests,
            warm_cache_hit_pct: (warm_total_in > 0).then(|| (warm_cache_read as f64 / warm_total_in as f64) * 100.0),
            stream_count,
            stream_ratio_pct: (requests > 0).then(|| (stream_count as f64 / requests as f64) * 100.0),
            sticky_hits,
            sticky_ratio_pct: (requests > 0).then(|| (sticky_hits as f64 / requests as f64) * 100.0),
            families,
            error_groups,
            active_sessions,
        })
    }

    pub async fn usage_report_range(&self, range: &str) -> Result<UsageReport, String> {
        let client = self.pool.get().await.map_err(|e| e.to_string())?;
        let now = now_ms();
        let offset = 8 * 3600 * 1000u64;
        let shifted = now + offset;
        let today_start = ((shifted / 86_400_000) * 86_400_000 - offset) as i64;
        let elapsed_today = (now as i64 - today_start).max(0);
        let yday_start = today_start - 86_400_000;
        let yday_same = yday_start + elapsed_today;
        let since_1m = now.saturating_sub(60_000) as i64;

        let (norm_range, range_start, bucket_ms): (&str, i64, i64) = match range {
            "7d" => ("7d", today_start - 6 * 86_400_000, 86_400_000),
            "30d" => ("30d", today_start - 29 * 86_400_000, 86_400_000),
            "month" => ("month", today_start - 29 * 86_400_000, 86_400_000),
            _ => ("today", today_start, 3_600_000),
        };

        let agg = client
            .query_one(
                "SELECT
                    COUNT(*) FILTER (WHERE ts_ms >= $1)::BIGINT,
                    COUNT(*) FILTER (WHERE ts_ms >= $1 AND ok)::BIGINT,
                    COUNT(*) FILTER (WHERE ts_ms >= $1 AND NOT ok)::BIGINT,
                    COALESCE(SUM(input_tokens) FILTER (WHERE ts_ms >= $1), 0)::BIGINT,
                    COALESCE(SUM(output_tokens) FILTER (WHERE ts_ms >= $1), 0)::BIGINT,
                    COALESCE(SUM(cache_read_tokens) FILTER (WHERE ts_ms >= $1), 0)::BIGINT,
                    COALESCE(SUM(cache_create_tokens) FILTER (WHERE ts_ms >= $1), 0)::BIGINT,
                    COALESCE(SUM(cache_create_1h_tokens) FILTER (WHERE ts_ms >= $1), 0)::BIGINT,
                    COALESCE(SUM(cost_usd) FILTER (WHERE ts_ms >= $1), 0)::DOUBLE PRECISION,
                    COALESCE(AVG(duration_ms) FILTER (WHERE ts_ms >= $1), 0)::BIGINT,
                    COUNT(*) FILTER (WHERE ts_ms >= $2)::BIGINT,
                    COUNT(*) FILTER (WHERE ts_ms >= $3)::BIGINT,
                    COALESCE(SUM(cost_usd) FILTER (WHERE ts_ms >= $3), 0)::DOUBLE PRECISION,
                    COUNT(*) FILTER (WHERE ts_ms >= $4 AND ts_ms <= $5)::BIGINT,
                    COALESCE(SUM(cost_usd) FILTER (WHERE ts_ms >= $4 AND ts_ms <= $5), 0)::DOUBLE PRECISION,
                    COUNT(*) FILTER (WHERE ts_ms >= $1 AND cache_read_tokens > 0)::BIGINT,
                    COALESCE(SUM(cache_read_tokens) FILTER (WHERE ts_ms >= $1 AND cache_read_tokens > 0), 0)::BIGINT,
                    COALESCE(SUM(input_tokens + cache_read_tokens + cache_create_tokens) FILTER (WHERE ts_ms >= $1 AND cache_read_tokens > 0), 0)::BIGINT
                 FROM request_logs",
                &[&range_start, &since_1m, &today_start, &yday_start, &yday_same],
            )
            .await
            .map_err(|e| format!("usage totals: {e}"))?;

        let query_group = |sql: &'static str| {
            let client_ref = &client;
            async move {
                let rows = client_ref
                    .query(sql, &[&range_start])
                    .await
                    .map_err(|e| e.to_string())?;
                Ok::<Vec<UsageGroupRow>, String>(
                    rows.into_iter()
                        .map(|r| UsageGroupRow {
                            key: r.get(0),
                            label: r.get(1),
                            requests: (r.get::<_, i64>(2)).max(0) as u64,
                            errors: (r.get::<_, i64>(3)).max(0) as u64,
                            input_tokens: (r.get::<_, i64>(4)).max(0) as u64,
                            output_tokens: (r.get::<_, i64>(5)).max(0) as u64,
                            cache_read_tokens: (r.get::<_, i64>(6)).max(0) as u64,
                            cache_create_tokens: (r.get::<_, i64>(7)).max(0) as u64,
                            cost_usd: r.get::<_, f64>(8),
                            avg_ttft_ms: (r.get::<_, i64>(9)).max(0) as u64,
                        })
                        .collect(),
                )
            }
        };

        let by_model = query_group(
            "SELECT model, model, COUNT(*)::BIGINT, COUNT(*) FILTER (WHERE NOT ok)::BIGINT,
                    COALESCE(SUM(input_tokens),0)::BIGINT, COALESCE(SUM(output_tokens),0)::BIGINT,
                    COALESCE(SUM(cache_read_tokens),0)::BIGINT, COALESCE(SUM(cache_create_tokens),0)::BIGINT,
                    COALESCE(SUM(cost_usd),0)::DOUBLE PRECISION,
                    COALESCE(AVG(ttft_ms),0)::BIGINT
             FROM request_logs
             WHERE ts_ms >= $1
             GROUP BY model
             ORDER BY SUM(cost_usd) DESC, COUNT(*) DESC",
        )
        .await?;

        let by_key = query_group(
            "SELECT COALESCE(key_id, 'unknown'), COALESCE(NULLIF(MAX(key_label), ''), MAX(key_id), '未知'),
                    COUNT(*)::BIGINT, COUNT(*) FILTER (WHERE NOT ok)::BIGINT,
                    COALESCE(SUM(input_tokens),0)::BIGINT, COALESCE(SUM(output_tokens),0)::BIGINT,
                    COALESCE(SUM(cache_read_tokens),0)::BIGINT, COALESCE(SUM(cache_create_tokens),0)::BIGINT,
                    COALESCE(SUM(cost_usd),0)::DOUBLE PRECISION,
                    COALESCE(AVG(ttft_ms),0)::BIGINT
             FROM request_logs
             WHERE ts_ms >= $1
             GROUP BY COALESCE(key_id, 'unknown')
             ORDER BY SUM(cost_usd) DESC, COUNT(*) DESC",
        )
        .await?;

        let by_node = query_group(
            "SELECT COALESCE(NULLIF(node_key, ''), 'unassigned'), COALESCE(NULLIF(MAX(node_key), ''), '未分配'),
                    COUNT(*)::BIGINT, COUNT(*) FILTER (WHERE NOT ok)::BIGINT,
                    COALESCE(SUM(input_tokens),0)::BIGINT, COALESCE(SUM(output_tokens),0)::BIGINT,
                    COALESCE(SUM(cache_read_tokens),0)::BIGINT, COALESCE(SUM(cache_create_tokens),0)::BIGINT,
                    COALESCE(SUM(cost_usd),0)::DOUBLE PRECISION,
                    COALESCE(AVG(ttft_ms),0)::BIGINT
             FROM request_logs
             WHERE ts_ms >= $1
             GROUP BY COALESCE(NULLIF(node_key, ''), 'unassigned')
             ORDER BY COUNT(*) DESC",
        )
        .await?;

        let series_rows = client
            .query(
                "SELECT ((ts_ms + $2) / $3) * $3 AS b,
                        COUNT(*)::BIGINT,
                        COUNT(*) FILTER (WHERE NOT ok)::BIGINT,
                        COALESCE(SUM(cost_usd), 0)::DOUBLE PRECISION,
                        COALESCE(SUM(input_tokens + output_tokens + cache_read_tokens + cache_create_tokens), 0)::BIGINT
                 FROM request_logs
                 WHERE ts_ms >= $1
                 GROUP BY 1
                 ORDER BY 1 ASC",
                &[&range_start, &(offset as i64), &bucket_ms],
            )
            .await
            .map_err(|e| format!("usage series: {e}"))?;
        let series = series_rows
            .into_iter()
            .map(|r| {
                let shifted_b = r.get::<_, i64>(0);
                let label = if norm_range == "today" {
                    let hour = ((shifted_b / 3_600_000) % 24).max(0);
                    format!("{hour:02}:00")
                } else {
                    let day_idx = shifted_b / 86_400_000;
                    // Quick epoch-day -> MM-DD (UTC+8)
                    let z = day_idx + 719468;
                    let era = if z >= 0 { z } else { z - 146096 } / 146097;
                    let doe = (z - era * 146097) as u64;
                    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
                    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
                    let mp = (5 * doy + 2) / 153;
                    let d = doy - (153 * mp + 2) / 5 + 1;
                    let m = if mp < 10 { mp + 3 } else { mp - 9 };
                    format!("{m:02}-{d:02}")
                };
                UsageSeriesPoint {
                    bucket: label,
                    requests: (r.get::<_, i64>(1)).max(0) as u64,
                    errors: (r.get::<_, i64>(2)).max(0) as u64,
                    cost_usd: r.get::<_, f64>(3),
                    tokens: (r.get::<_, i64>(4)).max(0) as u64,
                }
            })
            .collect();

        let today_requests = (agg.get::<_, i64>(11)).max(0) as u64;
        let today_cost_usd = agg.get::<_, f64>(12);
        let yesterday_requests = (agg.get::<_, i64>(13)).max(0) as u64;
        let yesterday_cost_usd = agg.get::<_, f64>(14);
        let warm_requests = (agg.get::<_, i64>(15)).max(0) as u64;
        let warm_cache_read = (agg.get::<_, i64>(16)).max(0) as u64;
        let warm_total_in = (agg.get::<_, i64>(17)).max(0) as u64;
        let pct_delta = |cur: f64, prev: f64| -> f64 {
            if prev <= 0.0 {
                if cur > 0.0 { 100.0 } else { 0.0 }
            } else {
                ((cur - prev) / prev * 1000.0).round() / 10.0
            }
        };
        let active_sessions = self.active_sessions_5m().await.unwrap_or_default();

        Ok(UsageReport {
            range: norm_range.to_owned(),
            total_requests: (agg.get::<_, i64>(0)).max(0) as u64,
            total_ok: (agg.get::<_, i64>(1)).max(0) as u64,
            total_errors: (agg.get::<_, i64>(2)).max(0) as u64,
            total_input_tokens: (agg.get::<_, i64>(3)).max(0) as u64,
            total_output_tokens: (agg.get::<_, i64>(4)).max(0) as u64,
            total_cache_read_tokens: (agg.get::<_, i64>(5)).max(0) as u64,
            total_cache_create_tokens: (agg.get::<_, i64>(6)).max(0) as u64,
            total_cache_create_1h_tokens: (agg.get::<_, i64>(7)).max(0) as u64,
            warm_requests,
            warm_cache_hit_pct: (warm_total_in > 0).then(|| (warm_cache_read as f64 / warm_total_in as f64) * 100.0),
            total_cost_usd: agg.get::<_, f64>(8),
            avg_duration_ms: (agg.get::<_, i64>(9)).max(0) as u64,
            rpm_1m: (agg.get::<_, i64>(10)).max(0) as u64,
            today_requests,
            today_cost_usd,
            yesterday_requests,
            yesterday_cost_usd,
            req_delta_pct: pct_delta(today_requests as f64, yesterday_requests as f64),
            cost_delta_pct: pct_delta(today_cost_usd, yesterday_cost_usd),
            active_sessions,
            series,
            by_model,
            by_key,
            by_node,
        })
    }

    pub async fn query_logs(
        &self,
        kind: &str,
        protocol: &str,
        session: &str,
        search: &str,
        limit: usize,
    ) -> Result<Vec<RequestLogEntry>, String> {
        let client = self.pool.get().await.map_err(|e| e.to_string())?;
        let lim = (limit.clamp(1, 2000)) as i64;
        let kind_norm = kind.trim().to_lowercase();
        let proto_norm = protocol.trim().to_lowercase();
        let sess_norm = session.trim().to_owned();
        let q_like = if search.trim().is_empty() {
            String::new()
        } else {
            format!("%{}%", search.trim().to_lowercase())
        };

        let rows = client
            .query(
                "SELECT ts_ms, request_id, session_id, cli_session_uuid, node_key, model, ok,
                        http_status, committed, stood_in, attempts, ttft_ms, duration_ms,
                        input_tokens, output_tokens, cache_read_tokens, stop_reason, error_code, error_message,
                        key_id, key_label, protocol, cache_create_tokens, cache_create_1h_tokens, cost_usd,
                        is_stream, sticky_hit
                 FROM request_logs
                 WHERE ($1 = '' OR $1 = 'all'
                        OR ($1 = 'ok' AND ok)
                        OR ($1 = 'error' AND NOT ok)
                        OR ($1 = '429' AND http_status = 429)
                        OR ($1 = '5xx' AND http_status >= 500))
                   AND ($2 = '' OR $2 = 'all' OR LOWER(protocol) = $2)
                   AND ($3 = '' OR session_id = $3)
                   AND ($4 = '' OR LOWER(session_id) LIKE $4
                        OR LOWER(request_id) LIKE $4
                        OR LOWER(model) LIKE $4
                        OR LOWER(node_key) LIKE $4
                        OR LOWER(COALESCE(key_label, '')) LIKE $4
                        OR LOWER(COALESCE(error_message, '')) LIKE $4)
                 ORDER BY ts_ms DESC, id DESC
                 LIMIT $5",
                &[&kind_norm, &proto_norm, &sess_norm, &q_like, &lim],
            )
            .await
            .map_err(|e| format!("query_logs: {e}"))?;

        Ok(rows
            .into_iter()
            .map(|r| RequestLogEntry {
                ts_ms: (r.get::<_, i64>(0)).max(0) as u64,
                request_id: r.get(1),
                session_id: r.get(2),
                cli_session_uuid: r.get(3),
                node_key: r.get(4),
                model: r.get(5),
                ok: r.get(6),
                http_status: (r.get::<_, i32>(7)).max(0) as u16,
                committed: r.get(8),
                stood_in: r.get(9),
                attempts: (r.get::<_, i32>(10)).max(0) as u32,
                ttft_ms: r.get::<_, Option<i64>>(11).map(|v| v.max(0) as u64),
                duration_ms: (r.get::<_, i64>(12)).max(0) as u64,
                input_tokens: (r.get::<_, i64>(13)).max(0) as u64,
                output_tokens: (r.get::<_, i64>(14)).max(0) as u64,
                cache_read_tokens: (r.get::<_, i64>(15)).max(0) as u64,
                stop_reason: r.get(16),
                error_code: r.get(17),
                error_message: r.get(18),
                key_id: r.get(19),
                key_label: r.get(20),
                protocol: r.get::<_, Option<String>>(21).unwrap_or_else(|| "anthropic".to_owned()),
                cache_create_tokens: (r.get::<_, i64>(22)).max(0) as u64,
                cache_create_1h_tokens: (r.get::<_, i64>(23)).max(0) as u64,
                cost_usd: r.get::<_, f64>(24),
                is_stream: r.get::<_, bool>(25),
                sticky_hit: r.get::<_, bool>(26),
            })
            .collect())
    }

    pub async fn purge_old_logs(&self, retention_days: u32) -> Result<u64, String> {
        let client = self.pool.get().await.map_err(|e| e.to_string())?;
        let cutoff = now_ms().saturating_sub(retention_days as u64 * 86_400_000) as i64;
        let a = client
            .execute("DELETE FROM request_logs WHERE ts_ms < $1", &[&cutoff])
            .await
            .map_err(|e| e.to_string())?;
        let b = client
            .execute("DELETE FROM risk_blocked_logs WHERE ts_ms < $1", &[&cutoff])
            .await
            .map_err(|e| e.to_string())?;
        Ok(a + b)
    }

    pub async fn upsert_node_config(&self, row: &NodeConfigRow) -> Result<(), String> {
        let client = self.pool.get().await.map_err(|e| e.to_string())?;
        upsert_node_config_exec(&client, row).await
    }

    // Non-blocking fire-and-forget enqueue helpers (zero hot-path latency)
    pub fn enqueue_request_log(&self, entry: RequestLogEntry) {
        let _ = self.tx.send(BgWrite::RequestLog(entry));
    }

    pub fn enqueue_blocked_event(&self, ev: BlockedEvent) {
        let _ = self.tx.send(BgWrite::BlockedEvent(ev));
    }

    pub fn enqueue_ban_upsert(&self, rec: BanRecord) {
        let _ = self.tx.send(BgWrite::UpsertBan(rec));
    }

    pub fn enqueue_ban_delete(&self, target: String) {
        let _ = self.tx.send(BgWrite::DeleteBan(target));
    }

    pub fn enqueue_key_stats(&self, id: String, last_used_at_ms: Option<u64>, total_requests: u64, total_blocked: u64) {
        let _ = self.tx.send(BgWrite::TouchKeyStats {
            id,
            last_used_at_ms,
            total_requests,
            total_blocked,
        });
    }

    pub fn enqueue_node_config(&self, row: NodeConfigRow) {
        let _ = self.tx.send(BgWrite::UpsertNodeConfig(row));
    }

    pub fn enqueue_replace_models(&self, models: Vec<ClusterModelInfo>) {
        let _ = self.tx.send(BgWrite::ReplaceModels(models));
    }

    pub fn enqueue_save_setting(&self, key: String, value: Value) {
        let _ = self.tx.send(BgWrite::SaveSetting { key, value });
    }
}

async fn execute_bg_write(pool: &Pool, op: BgWrite) -> Result<(), String> {
    let client = pool.get().await.map_err(|e| e.to_string())?;
    match op {
        BgWrite::RequestLog(e) => {
            client
                .execute(
                    "INSERT INTO request_logs
                     (ts_ms, request_id, session_id, cli_session_uuid, node_key, model, ok,
                      http_status, committed, stood_in, attempts, ttft_ms, duration_ms,
                      input_tokens, output_tokens, cache_read_tokens, stop_reason, error_code, error_message,
                      key_id, key_label, protocol, cache_create_tokens, cache_create_1h_tokens, cost_usd,
                      is_stream, sticky_hit)
                     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27)",
                    &[
                        &(e.ts_ms as i64),
                        &e.request_id,
                        &e.session_id,
                        &e.cli_session_uuid,
                        &e.node_key,
                        &e.model,
                        &e.ok,
                        &(e.http_status as i32),
                        &e.committed,
                        &e.stood_in,
                        &(e.attempts as i32),
                        &e.ttft_ms.map(|v| v as i64),
                        &(e.duration_ms as i64),
                        &(e.input_tokens as i64),
                        &(e.output_tokens as i64),
                        &(e.cache_read_tokens as i64),
                        &e.stop_reason,
                        &e.error_code,
                        &e.error_message,
                        &e.key_id,
                        &e.key_label,
                        &e.protocol,
                        &(e.cache_create_tokens as i64),
                        &(e.cache_create_1h_tokens as i64),
                        &e.cost_usd,
                        &e.is_stream,
                        &e.sticky_hit,
                    ],
                )
                .await
                .map_err(|err| format!("insert request_logs: {err}"))?;
        }
        BgWrite::BlockedEvent(ev) => {
            client
                .execute(
                    "INSERT INTO risk_blocked_logs
                     (ts_ms, key_id, key_label, session_id, stage, category, rule_id, http_status, preview)
                     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)",
                    &[
                        &(ev.ts_ms as i64),
                        &ev.key_id,
                        &ev.key_label,
                        &ev.session_id,
                        &ev.stage,
                        &ev.category,
                        &ev.rule_id,
                        &(ev.http_status as i32),
                        &ev.preview,
                    ],
                )
                .await
                .map_err(|err| format!("insert risk_blocked_logs: {err}"))?;
        }
        BgWrite::UpsertBan(rec) => upsert_ban_exec(&client, &rec).await?,
        BgWrite::DeleteBan(target) => {
            client
                .execute("DELETE FROM risk_bans WHERE target = $1", &[&target])
                .await
                .map_err(|err| format!("delete risk_bans: {err}"))?;
        }
        BgWrite::TouchKeyStats {
            id,
            last_used_at_ms,
            total_requests,
            total_blocked,
        } => {
            client
                .execute(
                    "UPDATE tenant_keys
                     SET last_used_at_ms = COALESCE($2, last_used_at_ms),
                         total_requests = GREATEST(total_requests, $3),
                         total_blocked = GREATEST(total_blocked, $4)
                     WHERE id = $1",
                    &[
                        &id,
                        &last_used_at_ms.map(|v| v as i64),
                        &(total_requests as i64),
                        &(total_blocked as i64),
                    ],
                )
                .await
                .map_err(|err| format!("update tenant_keys stats: {err}"))?;
        }
        BgWrite::UpsertNodeConfig(row) => upsert_node_config_exec(&client, &row).await?,
        BgWrite::ReplaceModels(models) => replace_models_exec(&client, &models).await?,
        BgWrite::SaveSetting { key, value } => save_setting_exec(&client, &key, &value).await?,
    }
    Ok(())
}

async fn save_setting_exec(
    client: &deadpool_postgres::Object,
    key: &str,
    value: &Value,
) -> Result<(), String> {
    client
        .execute(
            "INSERT INTO platform_settings (key, value, updated_at_ms)
             VALUES ($1, $2, $3)
             ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at_ms = EXCLUDED.updated_at_ms",
            &[&key, value, &(now_ms() as i64)],
        )
        .await
        .map_err(|e| format!("save platform_settings({key}): {e}"))?;
    Ok(())
}

async fn upsert_tenant_key_exec(
    client: &deadpool_postgres::Object,
    r: &TenantKeyRecord,
) -> Result<(), String> {
    client
        .execute(
            "INSERT INTO tenant_keys
             (id, label, key_preview, token_hash, pool_id, enabled, max_rpm, max_concurrency,
              max_body_bytes, risk_exempt, builtin, created_at_ms, last_used_at_ms, total_requests, total_blocked)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
             ON CONFLICT (id) DO UPDATE SET
               label = EXCLUDED.label,
               key_preview = EXCLUDED.key_preview,
               token_hash = EXCLUDED.token_hash,
               pool_id = EXCLUDED.pool_id,
               enabled = EXCLUDED.enabled,
               max_rpm = EXCLUDED.max_rpm,
               max_concurrency = EXCLUDED.max_concurrency,
               max_body_bytes = EXCLUDED.max_body_bytes,
               risk_exempt = EXCLUDED.risk_exempt,
               builtin = EXCLUDED.builtin,
               last_used_at_ms = EXCLUDED.last_used_at_ms,
               total_requests = EXCLUDED.total_requests,
               total_blocked = EXCLUDED.total_blocked",
            &[
                &r.id,
                &r.label,
                &r.key_preview,
                &r.token_hash,
                &r.pool_id,
                &r.enabled,
                &(r.max_rpm as i32),
                &(r.max_concurrency as i32),
                &(r.max_body_bytes as i64),
                &r.risk_exempt,
                &r.builtin,
                &(r.created_at_ms as i64),
                &r.last_used_at_ms.map(|v| v as i64),
                &(r.total_requests as i64),
                &(r.total_blocked as i64),
            ],
        )
        .await
        .map_err(|e| format!("upsert tenant_keys: {e}"))?;
    Ok(())
}

async fn upsert_ban_exec(
    client: &deadpool_postgres::Object,
    b: &BanRecord,
) -> Result<(), String> {
    client
        .execute(
            "INSERT INTO risk_bans (target, reason, category, hits, created_at_ms, expires_at_ms)
             VALUES ($1,$2,$3,$4,$5,$6)
             ON CONFLICT (target) DO UPDATE SET
               reason = EXCLUDED.reason,
               category = EXCLUDED.category,
               hits = EXCLUDED.hits,
               created_at_ms = EXCLUDED.created_at_ms,
               expires_at_ms = EXCLUDED.expires_at_ms",
            &[
                &b.target,
                &b.reason,
                &b.category,
                &(b.hits as i32),
                &(b.created_at_ms as i64),
                &b.expires_at_ms.map(|v| v as i64),
            ],
        )
        .await
        .map_err(|e| format!("upsert risk_bans: {e}"))?;
    Ok(())
}

async fn upsert_node_config_exec(
    client: &deadpool_postgres::Object,
    row: &NodeConfigRow,
) -> Result<(), String> {
    client
        .execute(
            "INSERT INTO node_configs
             (node_key, node_id, pool_id, weight_tier, sub_weight, max_concurrency, enabled, manual_paused, updated_at_ms)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
             ON CONFLICT (node_key) DO UPDATE SET
               node_id = EXCLUDED.node_id,
               pool_id = EXCLUDED.pool_id,
               weight_tier = EXCLUDED.weight_tier,
               sub_weight = EXCLUDED.sub_weight,
               max_concurrency = EXCLUDED.max_concurrency,
               enabled = EXCLUDED.enabled,
               manual_paused = EXCLUDED.manual_paused,
               updated_at_ms = EXCLUDED.updated_at_ms",
            &[
                &row.node_key,
                &row.node_id,
                &row.pool_id,
                &(row.weight_tier as i32),
                &(row.sub_weight as i32),
                &(row.max_concurrency as i32),
                &row.enabled,
                &row.manual_paused,
                &(now_ms() as i64),
            ],
        )
        .await
        .map_err(|e| format!("upsert node_configs: {e}"))?;
    Ok(())
}

async fn replace_models_exec(
    client: &deadpool_postgres::Object,
    models: &[ClusterModelInfo],
) -> Result<(), String> {
    let now = now_ms() as i64;
    for (idx, m) in models.iter().enumerate() {
        let aliases = serde_json::to_value(&m.aliases).unwrap_or_else(|_| Value::Array(vec![]));
        let levels =
            serde_json::to_value(&m.supported_effort_levels).unwrap_or_else(|_| Value::Array(vec![]));
        let nodes = serde_json::to_value(&m.nodes).unwrap_or_else(|_| Value::Array(vec![]));
        client
            .execute(
                "INSERT INTO cluster_models
                 (id, display_name, description, aliases, created_at, supports_effort,
                  supported_effort_levels, supports_adaptive_thinking, supports_fast_mode,
                  supports_auto_mode, nodes, sort_order, updated_at_ms)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
                 ON CONFLICT (id) DO UPDATE SET
                   display_name = EXCLUDED.display_name,
                   description = EXCLUDED.description,
                   aliases = EXCLUDED.aliases,
                   created_at = EXCLUDED.created_at,
                   supports_effort = EXCLUDED.supports_effort,
                   supported_effort_levels = EXCLUDED.supported_effort_levels,
                   supports_adaptive_thinking = EXCLUDED.supports_adaptive_thinking,
                   supports_fast_mode = EXCLUDED.supports_fast_mode,
                   supports_auto_mode = EXCLUDED.supports_auto_mode,
                   nodes = EXCLUDED.nodes,
                   sort_order = EXCLUDED.sort_order,
                   updated_at_ms = EXCLUDED.updated_at_ms",
                &[
                    &m.id,
                    &m.display_name,
                    &m.description,
                    &aliases,
                    &m.created_at,
                    &m.supports_effort,
                    &levels,
                    &m.supports_adaptive_thinking,
                    &m.supports_fast_mode,
                    &m.supports_auto_mode,
                    &nodes,
                    &(idx as i32),
                    &now,
                ],
            )
            .await
            .map_err(|e| format!("upsert cluster_models: {e}"))?;
    }
    let keep_ids: Vec<&str> = models.iter().map(|m| m.id.as_str()).collect();
    if !keep_ids.is_empty() {
        client
            .execute(
                "DELETE FROM cluster_models WHERE NOT (id = ANY($1))",
                &[&keep_ids],
            )
            .await
            .map_err(|e| format!("prune cluster_models: {e}"))?;
    }
    Ok(())
}
