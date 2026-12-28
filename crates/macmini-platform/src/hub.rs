//! Reverse WebSocket Node Hub for physical Mac mini `node-agent` nodes.
//!
//! Replaces vm2api's Docker/KVM/SSH/CRAG slot layer with a single multiplexed
//! outbound WebSocket from each physical Mac mini back to this platform.
//! Every node registration, heartbeat, passive rate-limit signal, and disconnect
//! feeds directly into vm2api's real `scheduler_core::SchedulerEngine`.

use crate::db::{NodeConfigRow, PgStore};
use axum::extract::ws::{Message, WebSocket};
use compact_str::CompactString;
use dashmap::DashMap;
use futures_util::{SinkExt, StreamExt};
use parking_lot::Mutex;
use scheduler_core::SchedulerEngine;
use scheduler_proto::{
    AnthropicQuotaPolicy, BackendNodeConfig, ConfigSnapshot, ConfigSyncRequest, ErrorClass,
    IntraTierStrategy, MainPoolKind, MemberRole, NodeCapacityConfig, NodeKey, NodeTelemetryUpdate,
    NodeType, PoolConfig, PoolMemberConfig, Provider, ProviderScope, TelemetryBatchRequest,
    TelemetrySource, WeightTierMode,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::sync::mpsc;
use tracing::{info, warn};

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ClusterModelInfo {
    pub id: String,
    pub display_name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub aliases: Vec<String>,
    pub created_at: String,
    #[serde(default)]
    pub supports_effort: bool,
    #[serde(default)]
    pub supported_effort_levels: Vec<String>,
    #[serde(default)]
    pub supports_adaptive_thinking: bool,
    #[serde(default)]
    pub supports_fast_mode: bool,
    #[serde(default)]
    pub supports_auto_mode: bool,
    #[serde(default)]
    pub nodes: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct PoolDefinition {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub policy: PoolPolicy,
}

fn default_true() -> bool {
    true
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ConnectedNodeMeta {
    pub node_key: NodeKey,
    pub node_id: String,
    pub pool_id: String,
    pub weight_tier: u16,
    pub sub_weight: u32,
    pub max_concurrency: u32,
    pub auth_mode: String,
    pub auth_required: bool,
    #[serde(default)]
    pub manual_paused: bool,
    #[serde(default)]
    pub supported_models: Vec<String>,
    pub agent_version: Option<String>,
    pub cli_version: Option<String>,
    pub live_sessions: Vec<String>,
    pub connected_at_ms: u64,
    pub last_seen_ms: u64,
}

#[derive(Clone, Debug)]
pub struct TurnFrame {
    pub kind: String,
    pub payload: Value,
}

struct InflightStream {
    node_key: NodeKey,
    tx: mpsc::UnboundedSender<TurnFrame>,
    last_seq: u64,
}

struct ActiveConn {
    conn_id: u64,
    tx: mpsc::UnboundedSender<String>,
    meta: Mutex<ConnectedNodeMeta>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct PoolPolicy {
    pub intra_tier_strategy: IntraTierStrategy,
    pub session_sticky_enabled: bool,
    pub session_ttl_seconds: u64,
    pub machine_sticky_enabled: bool,
    pub machine_ttl_seconds: u64,
    pub queue_wait_ms: u64,
    pub session_queue_timeout_ms: u64,
    pub sticky_escape_enabled: bool,
    pub sticky_escape_ttft_ms: u64,
    pub unbound_idle_first_window_seconds: u64,
}

impl Default for PoolPolicy {
    fn default() -> Self {
        Self {
            intra_tier_strategy: IntraTierStrategy::Balanced,
            session_sticky_enabled: true,
            session_ttl_seconds: 86_400,
            machine_sticky_enabled: true,
            machine_ttl_seconds: 604_800,
            queue_wait_ms: 15_000,
            session_queue_timeout_ms: 60_000,
            sticky_escape_enabled: true,
            sticky_escape_ttft_ms: 15_000,
            unbound_idle_first_window_seconds: 300,
        }
    }
}

#[derive(Clone)]
pub struct NodeHub {
    engine: Arc<SchedulerEngine>,
    default_pool_id: String,
    heartbeat_timeout_ms: u64,
    conn_seq: Arc<AtomicU64>,
    config_version: Arc<AtomicU64>,
    config_lock: Arc<Mutex<()>>,
    pool_policy: Arc<Mutex<PoolPolicy>>,
    known_nodes: Arc<DashMap<NodeKey, (BackendNodeConfig, String)>>,
    connections: Arc<DashMap<NodeKey, Arc<ActiveConn>>>,
    inflight: Arc<DashMap<String, InflightStream>>,
    /// Reverse routing index for stateless `/v1/messages` clients (Plan B):
    /// `tool_use_id -> (session_id, node_key, recorded_at_ms)`.
    tool_use_index: Arc<DashMap<String, (String, NodeKey, u64)>>,
    /// Live models reported by each connected node via Agent SDK `supportedModels()`.
    node_models: Arc<DashMap<NodeKey, Vec<Value>>>,
    /// Merged cluster model catalog (retained across brief node reconnects).
    merged_models: Arc<Mutex<Vec<ClusterModelInfo>>>,
    models_notify: Arc<tokio::sync::Notify>,
    /// On-demand manual `/usage` queries (`request_id -> oneshot responder`) and per-node cooldown.
    usage_inflight: Arc<DashMap<String, tokio::sync::oneshot::Sender<Value>>>,
    last_manual_usage_ms: Arc<DashMap<NodeKey, u64>>,
    saved_node_configs: Arc<DashMap<NodeKey, NodeConfigRow>>,
    pools: Arc<DashMap<String, PoolDefinition>>,
    pricing: Arc<Mutex<Option<crate::pricing::PricingStore>>>,
    db: Arc<Mutex<Option<PgStore>>>,
}

/// Compact active Claude catalog (matches the live models actively served on `macmini-02`
/// and `vm2api`'s current lineup, excluding retired older 4.x/5.0/mythos models).
pub fn default_claude_catalog() -> Vec<ClusterModelInfo> {
    let effort_all = || vec!["low", "medium", "high", "xhigh", "max"].into_iter().map(str::to_owned).collect::<Vec<_>>();
    let mk = |id: &str, display: &str, desc: &str, aliases: &[&str], fast: bool, adaptive: bool, effort: bool| ClusterModelInfo {
        id: id.to_owned(),
        display_name: display.to_owned(),
        description: desc.to_owned(),
        aliases: aliases.iter().map(|s| (*s).to_owned()).collect(),
        created_at: "2026-10-14T00:00:00Z".to_owned(),
        supports_effort: effort,
        supported_effort_levels: if effort { effort_all() } else { Vec::new() },
        supports_adaptive_thinking: adaptive,
        supports_fast_mode: fast,
        supports_auto_mode: adaptive,
        nodes: Vec::new(),
    };
    vec![
        mk("claude-opus-5-6", "Claude Opus 5.6", "Opus 5.6 · 复杂推理与主力开发", &["default", "opus"], true, true, true),
        mk("claude-opus-5-5", "Claude Opus 5.5", "Opus 5.5 · 高强度代码与分析", &[], true, true, true),
        mk("claude-fable-5-2", "Claude Fable 5.2", "Fable 5.2 · 超高难度挑战与长链路任务", &["fable"], true, true, true),
        mk("claude-sonnet-5-6", "Claude Sonnet 5.6", "Sonnet 5.6 · 均衡高效主力", &["sonnet"], false, true, true),
        mk("claude-sonnet-5-5", "Claude Sonnet 5.5", "Sonnet 5.5 · 日常开发与工具调用", &[], false, true, true),
        mk("claude-haiku-5-5", "Claude Haiku 5.5", "Haiku 5.5 · 极速轻量响应（>100k 阶梯计费）", &["haiku"], false, true, true),
    ]
}

impl NodeHub {
    pub fn new(
        engine: Arc<SchedulerEngine>,
        default_pool_id: String,
        heartbeat_timeout_ms: u64,
        initial_config_version: u64,
    ) -> Self {
        let pools = DashMap::new();
        pools.insert(
            default_pool_id.clone(),
            PoolDefinition {
                id: default_pool_id.clone(),
                name: "默认物理号池".to_owned(),
                description: "所有新接入 Mac mini 节点的默认调度池".to_owned(),
                enabled: true,
                policy: PoolPolicy::default(),
            },
        );
        Self {
            engine,
            default_pool_id,
            heartbeat_timeout_ms,
            conn_seq: Arc::new(AtomicU64::new(1)),
            config_version: Arc::new(AtomicU64::new(initial_config_version.max(1))),
            config_lock: Arc::new(Mutex::new(())),
            pool_policy: Arc::new(Mutex::new(PoolPolicy::default())),
            known_nodes: Arc::new(DashMap::new()),
            connections: Arc::new(DashMap::new()),
            inflight: Arc::new(DashMap::new()),
            tool_use_index: Arc::new(DashMap::new()),
            node_models: Arc::new(DashMap::new()),
            merged_models: Arc::new(Mutex::new(Vec::new())),
            models_notify: Arc::new(tokio::sync::Notify::new()),
            usage_inflight: Arc::new(DashMap::new()),
            last_manual_usage_ms: Arc::new(DashMap::new()),
            saved_node_configs: Arc::new(DashMap::new()),
            pools: Arc::new(pools),
            pricing: Arc::new(Mutex::new(None)),
            db: Arc::new(Mutex::new(None)),
        }
    }

    pub fn set_pricing(&self, pricing: crate::pricing::PricingStore) {
        *self.pricing.lock() = Some(pricing);
    }

    pub fn seed_pools(&self, defs: Vec<PoolDefinition>) {
        for d in defs {
            self.pools.insert(d.id.clone(), d);
        }
        if !self.pools.contains_key(&self.default_pool_id) {
            self.pools.insert(
                self.default_pool_id.clone(),
                PoolDefinition {
                    id: self.default_pool_id.clone(),
                    name: "默认物理号池".to_owned(),
                    description: "默认调度池".to_owned(),
                    enabled: true,
                    policy: self.pool_policy(),
                },
            );
        }
        self.sync_all_pools();
    }

    pub fn list_pools(&self) -> Vec<PoolDefinition> {
        let mut out: Vec<PoolDefinition> = self.pools.iter().map(|e| e.value().clone()).collect();
        out.sort_by(|a, b| {
            (a.id != self.default_pool_id)
                .cmp(&(b.id != self.default_pool_id))
                .then_with(|| a.id.cmp(&b.id))
        });
        out
    }

    pub fn upsert_pool(&self, def: PoolDefinition) -> PoolDefinition {
        self.pools.insert(def.id.clone(), def.clone());
        if def.id == self.default_pool_id {
            *self.pool_policy.lock() = def.policy.clone();
        }
        self.sync_all_pools();
        def
    }

    pub fn delete_pool(&self, id: &str) -> Result<bool, &'static str> {
        if id == self.default_pool_id {
            return Err("默认号池不可删除");
        }
        let removed = self.pools.remove(id).is_some();
        if removed {
            // Reassign any nodes from deleted pool back to default.
            for mut entry in self.known_nodes.iter_mut() {
                if entry.1 == id {
                    entry.1 = self.default_pool_id.clone();
                }
            }
            self.sync_all_pools();
        }
        Ok(removed)
    }

    pub fn set_db(&self, db: PgStore) {
        *self.db.lock() = Some(db);
    }

    pub fn seed_node_configs(&self, rows: Vec<NodeConfigRow>) {
        for r in rows {
            self.saved_node_configs
                .insert(CompactString::from(r.node_key.as_str()), r);
        }
    }

    pub fn set_pool_policy_silent(&self, policy: PoolPolicy) {
        *self.pool_policy.lock() = policy;
        self.sync_all_pools();
    }

    pub fn seed_models(&self, models: Vec<ClusterModelInfo>) {
        if !models.is_empty() {
            *self.merged_models.lock() = models;
        } else {
            *self.merged_models.lock() = default_claude_catalog();
        }
    }

    pub fn list_models(&self) -> Vec<ClusterModelInfo> {
        let online_nodes: Vec<String> = self
            .connections
            .iter()
            .map(|e| e.key().to_string())
            .collect();
        let mut list = self.merged_models.lock().clone();
        if list.is_empty() {
            list = default_claude_catalog();
        }
        // Custom catalog models are served by every online physical Mac mini node.
        for m in &mut list {
            m.nodes = online_nodes.clone();
        }
        list
    }

    pub fn upsert_model(&self, mut info: ClusterModelInfo) -> ClusterModelInfo {
        info.id = info.id.trim().to_owned();
        if info.display_name.trim().is_empty() {
            info.display_name = info.id.clone();
        }
        if info.created_at.trim().is_empty() {
            info.created_at = "2026-10-14T00:00:00Z".to_owned();
        }
        let mut list = self.merged_models.lock();
        if let Some(pos) = list.iter().position(|m| m.id == info.id) {
            list[pos] = info.clone();
        } else {
            list.push(info.clone());
        }
        let snapshot = list.clone();
        drop(list);
        if let Some(ref db) = *self.db.lock() {
            db.enqueue_replace_models(snapshot);
        }
        info
    }

    pub fn delete_model(&self, id: &str) -> bool {
        let target = id.trim();
        let mut list = self.merged_models.lock();
        let before = list.len();
        list.retain(|m| m.id != target);
        let removed = list.len() != before;
        let snapshot = list.clone();
        drop(list);
        if removed
            && let Some(ref db) = *self.db.lock()
        {
            db.enqueue_replace_models(snapshot);
        }
        removed
    }

    pub fn reset_models_to_default(&self) -> Vec<ClusterModelInfo> {
        let defaults = default_claude_catalog();
        *self.merged_models.lock() = defaults.clone();
        if let Some(ref db) = *self.db.lock() {
            db.enqueue_replace_models(defaults.clone());
        }
        self.list_models()
    }

    pub fn find_model(&self, id_or_alias: &str) -> Option<ClusterModelInfo> {
        let target = id_or_alias.trim();
        let list = self.merged_models.lock();
        list.iter()
            .find(|m| m.id == target)
            .or_else(|| list.iter().find(|m| m.aliases.iter().any(|a| a == target)))
            .cloned()
    }

    pub fn default_model(&self) -> String {
        let list = self.merged_models.lock();
        list.iter()
            .find(|m| m.aliases.iter().any(|a| a == "default"))
            .or_else(|| list.first())
            .map(|m| m.id.clone())
            .unwrap_or_else(|| "claude-sonnet-5-6".to_owned())
    }

    pub fn request_models_refresh(&self) -> usize {
        let frame = json!({ "type": "models.request" }).to_string();
        let mut sent = 0usize;
        for entry in self.connections.iter() {
            if entry.value().tx.send(frame.clone()).is_ok() {
                sent += 1;
            }
        }
        sent
    }

    pub async fn ensure_models(&self, timeout_ms: u64, force_refresh: bool) -> Vec<ClusterModelInfo> {
        if !force_refresh {
            let cur = self.list_models();
            if !cur.is_empty() {
                return cur;
            }
        }
        let sent = self.request_models_refresh();
        if sent == 0 {
            return self.list_models();
        }
        let notified = self.models_notify.notified();
        let _ = tokio::time::timeout(Duration::from_millis(timeout_ms), notified).await;
        self.list_models()
    }

    fn rebuild_merged_models(&self) {
        let mut ordered_ids: Vec<String> = Vec::new();
        let mut map: std::collections::HashMap<String, ClusterModelInfo> =
            std::collections::HashMap::new();

        let mut node_keys: Vec<NodeKey> = self.node_models.iter().map(|e| e.key().clone()).collect();
        node_keys.sort();

        for nk in node_keys {
            let Some(rows) = self.node_models.get(&nk) else {
                continue;
            };
            let node_label = nk.to_string();
            for row in rows.iter() {
                let raw_val = row
                    .get("value")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .unwrap_or("");
                let resolved = row
                    .get("resolvedModel")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                let canonical = match resolved {
                    Some(r) => r.to_owned(),
                    None if !raw_val.is_empty() => raw_val.to_owned(),
                    None => continue,
                };
                let display = row
                    .get("displayName")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or(&canonical)
                    .to_owned();
                let desc = row
                    .get("description")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned();
                let supports_effort = row
                    .get("supportsEffort")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let effort_levels: Vec<String> = row
                    .get("supportedEffortLevels")
                    .and_then(Value::as_array)
                    .map(|a| {
                        a.iter()
                            .filter_map(Value::as_str)
                            .map(str::to_owned)
                            .collect()
                    })
                    .unwrap_or_default();
                let adaptive = row
                    .get("supportsAdaptiveThinking")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let fast = row
                    .get("supportsFastMode")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let auto_mode = row
                    .get("supportsAutoMode")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);

                let entry = map.entry(canonical.clone()).or_insert_with(|| {
                    ordered_ids.push(canonical.clone());
                    ClusterModelInfo {
                        id: canonical.clone(),
                        display_name: display.clone(),
                        description: desc.clone(),
                        aliases: Vec::new(),
                        created_at: "2026-01-01T00:00:00Z".to_owned(),
                        supports_effort,
                        supported_effort_levels: effort_levels.clone(),
                        supports_adaptive_thinking: adaptive,
                        supports_fast_mode: fast,
                        supports_auto_mode: auto_mode,
                        nodes: Vec::new(),
                    }
                });

                if !raw_val.is_empty() && raw_val != canonical && !entry.aliases.iter().any(|a| a == raw_val) {
                    entry.aliases.push(raw_val.to_owned());
                }
                // Prefer a specific alias row (e.g. "Opus") over generic "Default (recommended)".
                if raw_val != "default"
                    && (entry.display_name.starts_with("Default") || entry.display_name == entry.id)
                {
                    entry.display_name = display;
                    if !desc.is_empty() {
                        entry.description = desc;
                    }
                } else if entry.description.is_empty() && !desc.is_empty() {
                    entry.description = desc;
                }
                entry.supports_effort |= supports_effort;
                if entry.supported_effort_levels.is_empty() && !effort_levels.is_empty() {
                    entry.supported_effort_levels = effort_levels;
                }
                entry.supports_adaptive_thinking |= adaptive;
                entry.supports_fast_mode |= fast;
                entry.supports_auto_mode |= auto_mode;
                if !entry.nodes.iter().any(|n| n == &node_label) {
                    entry.nodes.push(node_label.clone());
                }
            }
        }

        if !ordered_ids.is_empty() {
            let merged: Vec<ClusterModelInfo> = ordered_ids
                .into_iter()
                .filter_map(|id| map.remove(&id))
                .collect();
            if let Some(ref ps) = *self.pricing.lock() {
                for m in &merged {
                    ps.update_from_description(&m.id, &m.description);
                }
            }
            *self.merged_models.lock() = merged.clone();
            if let Some(ref db) = *self.db.lock() {
                db.enqueue_replace_models(merged);
            }
            self.models_notify.notify_waiters();
        }
    }

    pub fn record_tool_use(&self, tool_use_id: &str, session_id: &str, node_key: &NodeKey) {
        if tool_use_id.is_empty() || session_id.is_empty() {
            return;
        }
        self.tool_use_index.insert(
            tool_use_id.to_owned(),
            (session_id.to_owned(), node_key.clone(), now_ms()),
        );
    }

    pub fn lookup_tool_use_owner(&self, tool_use_id: &str) -> Option<(String, NodeKey)> {
        self.tool_use_index
            .get(tool_use_id)
            .map(|e| (e.value().0.clone(), e.value().1.clone()))
    }

    pub fn pool_policy(&self) -> PoolPolicy {
        self.pool_policy.lock().clone()
    }

    pub fn update_pool_policy(&self, next: PoolPolicy) {
        *self.pool_policy.lock() = next.clone();
        if let Some(ref db) = *self.db.lock()
            && let Ok(val) = serde_json::to_value(&next)
        {
            db.enqueue_save_setting("pool_policy".to_owned(), val);
        }
        self.sync_all_pools();
    }

    pub fn update_node_config(
        &self,
        node_key: &NodeKey,
        weight_tier: Option<u16>,
        sub_weight: Option<u32>,
        max_concurrency: Option<u32>,
        enabled: Option<bool>,
        pool_id: Option<String>,
    ) -> bool {
        let Some(mut entry) = self.known_nodes.get_mut(node_key) else {
            return false;
        };
        if let Some(wt) = weight_tier {
            entry.0.weight_tier = wt.clamp(1, 10);
        }
        if let Some(sw) = sub_weight {
            entry.0.sub_weight = sw.max(1);
        }
        if let Some(mc) = max_concurrency {
            entry.0.capacity.max_concurrency = mc.max(1);
            entry.0.capacity.max_sessions = entry.0.capacity.max_sessions.max(mc.max(1));
        }
        if let Some(en) = enabled {
            entry.0.enabled = en;
        }
        if let Some(pid) = pool_id.map(|s| s.trim().to_owned()).filter(|s| !s.is_empty()) {
            entry.1 = pid;
        }
        let cfg = entry.0.clone();
        let pid = entry.1.clone();
        drop(entry);

        let manual_paused = self
            .saved_node_configs
            .get(node_key)
            .is_some_and(|r| r.manual_paused);
        let saved_row = NodeConfigRow {
            node_key: node_key.to_string(),
            node_id: cfg.node_id.to_string(),
            pool_id: pid.clone(),
            weight_tier: cfg.weight_tier,
            sub_weight: cfg.sub_weight,
            max_concurrency: cfg.capacity.max_concurrency,
            enabled: cfg.enabled,
            manual_paused,
        };
        self.saved_node_configs
            .insert(node_key.clone(), saved_row.clone());
        if let Some(ref db) = *self.db.lock() {
            db.enqueue_node_config(saved_row);
        }

        if let Some(conn) = self.connections.get(node_key) {
            let mut m = conn.meta.lock();
            m.weight_tier = cfg.weight_tier;
            m.sub_weight = cfg.sub_weight;
            m.max_concurrency = cfg.capacity.max_concurrency;
            m.pool_id = pid;
        }
        self.sync_all_pools();
        true
    }

    pub fn toggle_node_schedulable(&self, node_key: &NodeKey, schedulable: bool) {
        let manual_paused = !schedulable;
        if let Some(conn) = self.connections.get(node_key) {
            conn.meta.lock().manual_paused = manual_paused;
        }
        if let Some(entry) = self.known_nodes.get(node_key) {
            let cfg = entry.0.clone();
            let pid = entry.1.clone();
            drop(entry);
            let row = NodeConfigRow {
                node_key: node_key.to_string(),
                node_id: cfg.node_id.to_string(),
                pool_id: pid,
                weight_tier: cfg.weight_tier,
                sub_weight: cfg.sub_weight,
                max_concurrency: cfg.capacity.max_concurrency,
                enabled: cfg.enabled,
                manual_paused,
            };
            self.saved_node_configs.insert(node_key.clone(), row.clone());
            if let Some(ref db) = *self.db.lock() {
                db.enqueue_node_config(row);
            }
        }
        self.engine.update_telemetry(TelemetryBatchRequest {
            source: TelemetrySource::ControlPlane,
            nodes: vec![NodeTelemetryUpdate {
                node_key: node_key.clone(),
                schedulable: Some(schedulable),
                unschedulable_reason: Some(if schedulable {
                    None
                } else {
                    Some(CompactString::const_new("manual_pause"))
                }),
                ..Default::default()
            }],
        });
    }

    pub fn close_session(&self, node_key: &NodeKey, session_id: &str) -> bool {
        if let Some(conn) = self.connections.get(node_key) {
            let frame = json!({
                "type": "session.close",
                "session_id": session_id,
            });
            return conn.tx.send(frame.to_string()).is_ok();
        }
        false
    }

    /// Manually query a single node's `/usage` via official Agent SDK (strictly on-demand,
    /// NEVER called by background timers). Enforces a 10-minute per-node cooldown.
    pub async fn request_node_usage(
        &self,
        node_key: &NodeKey,
        timeout_ms: u64,
    ) -> Result<Value, (u16, String)> {
        const MANUAL_USAGE_COOLDOWN_MS: u64 = 10 * 60_000;
        let conn = self
            .connections
            .get(node_key)
            .ok_or_else(|| (404, "节点当前不在线".to_owned()))?
            .clone();
        let now = now_ms();
        if let Some(last) = self.last_manual_usage_ms.get(node_key) {
            let elapsed = now.saturating_sub(*last);
            if elapsed < MANUAL_USAGE_COOLDOWN_MS {
                let left_sec = ((MANUAL_USAGE_COOLDOWN_MS - elapsed) + 999) / 1000;
                return Err((
                    429,
                    format!("查额度冷却中（每节点 10 分钟限 1 次），请 {left_sec} 秒后再试"),
                ));
            }
        }
        self.last_manual_usage_ms.insert(node_key.clone(), now);

        let req_id = format!("usage_{}", uuid::Uuid::new_v4().simple());
        let (tx, rx) = tokio::sync::oneshot::channel();
        self.usage_inflight.insert(req_id.clone(), tx);

        let frame = json!({
            "type": "usage.request",
            "request_id": req_id,
        });
        if conn.tx.send(frame.to_string()).is_err() {
            self.usage_inflight.remove(&req_id);
            self.last_manual_usage_ms.remove(node_key);
            return Err((502, "节点连接已断开".to_owned()));
        }

        match tokio::time::timeout(Duration::from_millis(timeout_ms), rx).await {
            Ok(Ok(report)) => {
                if report.get("ok").and_then(Value::as_bool) == Some(true) {
                    Ok(report)
                } else {
                    let is_cooldown = report.get("code").and_then(Value::as_str) == Some("cooldown");
                    if !is_cooldown {
                        self.last_manual_usage_ms.remove(node_key);
                    }
                    let msg = report
                        .get("error")
                        .and_then(Value::as_str)
                        .unwrap_or("节点返回查额度失败")
                        .to_owned();
                    Err((if is_cooldown { 429 } else { 502 }, msg))
                }
            }
            Ok(Err(_)) => {
                self.usage_inflight.remove(&req_id);
                self.last_manual_usage_ms.remove(node_key);
                Err((502, "查额度响应通道已关闭".to_owned()))
            }
            Err(_) => {
                self.usage_inflight.remove(&req_id);
                self.last_manual_usage_ms.remove(node_key);
                Err((504, "节点查额度超时".to_owned()))
            }
        }
    }

    pub fn default_pool_id(&self) -> &str {
        &self.default_pool_id
    }

    pub fn current_config_version(&self) -> u64 {
        self.config_version.load(Ordering::Relaxed)
    }

    pub fn online_count(&self) -> usize {
        self.connections.len()
    }

    pub fn list_connected(&self) -> Vec<ConnectedNodeMeta> {
        let mut out: Vec<ConnectedNodeMeta> = self
            .connections
            .iter()
            .map(|e| e.value().meta.lock().clone())
            .collect();
        out.sort_by(|a, b| a.node_id.cmp(&b.node_id));
        out
    }

    pub fn build_base_snapshot(default_pool_id: &str, version: u64) -> ConfigSnapshot {
        ConfigSnapshot {
            config_version: version,
            pools: vec![PoolConfig {
                id: CompactString::from(default_pool_id),
                slug: CompactString::from(default_pool_id),
                name: CompactString::from("Mac mini 物理集群"),
                enabled: true,
                provider_scope: ProviderScope::Anthropic,
                main_pool: Some(MainPoolKind::Anthropic),
                session_sticky_enabled: true,
                machine_sticky_enabled: true,
                members: Vec::new(),
                ..Default::default()
            }],
            nodes: Vec::new(),
            anthropic_quota: Some(AnthropicQuotaPolicy::default()),
            ..Default::default()
        }
    }

    fn sync_all_pools(&self) {
        let _guard = self.config_lock.lock();
        let ver = self.config_version.fetch_add(1, Ordering::AcqRel) + 1;
        let policy = self.pool_policy.lock().clone();

        let mut nodes = Vec::new();
        let mut pool_members: std::collections::BTreeMap<String, Vec<PoolMemberConfig>> =
            std::collections::BTreeMap::new();
        pool_members.entry(self.default_pool_id.clone()).or_default();
        for p in self.pools.iter() {
            pool_members.entry(p.key().clone()).or_default();
        }

        let mut entries: Vec<(NodeKey, BackendNodeConfig, String)> = self
            .known_nodes
            .iter()
            .map(|e| (e.key().clone(), e.value().0.clone(), e.value().1.clone()))
            .collect();
        entries.sort_by(|a, b| a.0.cmp(&b.0));

        for (idx, (_key, cfg, pool_id)) in entries.into_iter().enumerate() {
            pool_members
                .entry(pool_id)
                .or_default()
                .push(PoolMemberConfig {
                    node_key: cfg.node_key.clone(),
                    node_type: cfg.node_type,
                    node_id: cfg.node_id.clone(),
                    enabled: cfg.enabled,
                    member_role: MemberRole::Active,
                    weight_tier_override: None,
                    sub_weight_override: None,
                    prompt_mask_override: None,
                    member_order: idx as i32,
                });
            nodes.push(cfg);
        }

        let pools: Vec<PoolConfig> = pool_members
            .into_iter()
            .map(|(pid, members)| {
                let def = self.pools.get(&pid).map(|r| r.value().clone());
                let p = def.as_ref().map(|d| &d.policy).unwrap_or(&policy);
                PoolConfig {
                    id: CompactString::from(pid.as_str()),
                    slug: CompactString::from(pid.as_str()),
                    name: CompactString::from(def.as_ref().map(|d| d.name.as_str()).unwrap_or(&pid)),
                    enabled: def.as_ref().map(|d| d.enabled).unwrap_or(true),
                    provider_scope: ProviderScope::Anthropic,
                    main_pool: Some(MainPoolKind::Anthropic),
                    intra_tier_strategy: p.intra_tier_strategy,
                    session_sticky_enabled: p.session_sticky_enabled,
                    session_ttl_seconds: p.session_ttl_seconds,
                    machine_sticky_enabled: p.machine_sticky_enabled,
                    machine_ttl_seconds: p.machine_ttl_seconds,
                    queue_wait_ms: p.queue_wait_ms,
                    session_queue_timeout_ms: p.session_queue_timeout_ms,
                    sticky_escape_enabled: p.sticky_escape_enabled,
                    sticky_escape_ttft_ms: p.sticky_escape_ttft_ms,
                    unbound_idle_first_window_seconds: p.unbound_idle_first_window_seconds,
                    members,
                    ..Default::default()
                }
            })
            .collect();

        let snap = ConfigSnapshot {
            config_version: ver,
            pools,
            nodes,
            anthropic_quota: Some(AnthropicQuotaPolicy::default()),
            ..Default::default()
        };

        let _ = self.engine.sync_config(ConfigSyncRequest {
            config_version: ver,
            config_snapshot: snap,
        });
    }

    fn sync_topology(&self, target_node_key: &NodeKey, auth_required: bool, schedulable: bool) {
        self.sync_all_pools();

        let reason = if auth_required {
            Some(Some(CompactString::const_new("auth_required")))
        } else if !schedulable {
            Some(Some(CompactString::const_new("node_disabled")))
        } else {
            Some(None)
        };
        self.engine.update_telemetry(TelemetryBatchRequest {
            source: TelemetrySource::ControlPlane,
            nodes: vec![NodeTelemetryUpdate {
                node_key: target_node_key.clone(),
                schedulable: Some(!auth_required && schedulable),
                unschedulable_reason: reason,
                proxy_ready: Some(true),
                crag_license_ok: Some(true),
                ..Default::default()
            }],
        });
    }

    pub fn push_passive_quota(
        &self,
        node_key: &str,
        quota_util_5h_pct: Option<f32>,
        quota_util_7d_pct: Option<f32>,
        reset_5h_at_ms: Option<u64>,
        reset_7d_at_ms: Option<u64>,
    ) {
        self.engine.update_telemetry(TelemetryBatchRequest {
            source: TelemetrySource::DataPlane,
            nodes: vec![NodeTelemetryUpdate {
                node_key: CompactString::from(node_key),
                quota_util_5h_pct,
                quota_util_7d_pct,
                quota_reset_5h_at_ms: reset_5h_at_ms.map(Some),
                quota_reset_7d_at_ms: reset_7d_at_ms.map(Some),
                ..Default::default()
            }],
        });
    }

    pub fn spawn_sweeper(&self) -> tokio::task::JoinHandle<()> {
        let hub = self.clone();
        let interval_ms = (self.heartbeat_timeout_ms / 3).clamp(1_000, 10_000);
        tokio::spawn(async move {
            let mut ticker = tokio::time::interval(Duration::from_millis(interval_ms));
            loop {
                ticker.tick().await;
                let now = now_ms();
                let stale: Vec<NodeKey> = hub
                    .connections
                    .iter()
                    .filter(|e| {
                        now.saturating_sub(e.value().meta.lock().last_seen_ms)
                            > hub.heartbeat_timeout_ms
                    })
                    .map(|e| e.key().clone())
                    .collect();
                for node_key in stale {
                    warn!(node = %node_key, "macmini node heartbeat timed out, marking offline");
                    hub.mark_disconnected(&node_key, None, "heartbeat_timeout");
                }
                // Evict tool_use_id reverse index entries older than 30 minutes.
                hub.tool_use_index
                    .retain(|_, (_, _, ts)| now.saturating_sub(*ts) < 1_800_000);
            }
        })
    }

    fn mark_disconnected(&self, node_key: &NodeKey, conn_id: Option<u64>, reason: &str) {
        let should_remove = match (self.connections.get(node_key), conn_id) {
            (Some(cur), Some(expected)) => cur.conn_id == expected,
            (Some(_), None) => true,
            (None, _) => false,
        };
        if !should_remove {
            return;
        }
        self.connections.remove(node_key);
        self.node_models.remove(node_key);
        self.rebuild_merged_models();
        self.engine.update_telemetry(TelemetryBatchRequest {
            source: TelemetrySource::ControlPlane,
            nodes: vec![NodeTelemetryUpdate {
                node_key: node_key.clone(),
                schedulable: Some(false),
                unschedulable_reason: Some(Some(CompactString::from(reason))),
                ..Default::default()
            }],
        });

        // Fail any inflight turns bound to this node so uncommitted ones can switch immediately.
        let victims: Vec<String> = self
            .inflight
            .iter()
            .filter(|e| &e.value().node_key == node_key)
            .map(|e| e.key().clone())
            .collect();
        for req_id in victims {
            if let Some((_, stream)) = self.inflight.remove(&req_id) {
                let _ = stream.tx.send(TurnFrame {
                    kind: "error".to_owned(),
                    payload: json!({
                        "error_class": ErrorClass::Server5xx,
                        "http_status": 502,
                        "code": "node_disconnected",
                        "message": format!("node {node_key} disconnected ({reason})"),
                    }),
                });
            }
        }
    }

    pub fn start_turn(
        &self,
        node_key: &NodeKey,
        request_id: String,
        payload: Value,
    ) -> Result<mpsc::UnboundedReceiver<TurnFrame>, String> {
        self.dispatch_turn_frame(node_key, request_id, "turn.start", payload)
    }

    pub fn resume_tools(
        &self,
        node_key: &NodeKey,
        request_id: String,
        payload: Value,
    ) -> Result<mpsc::UnboundedReceiver<TurnFrame>, String> {
        self.dispatch_turn_frame(node_key, request_id, "turn.resume_tools", payload)
    }

    fn dispatch_turn_frame(
        &self,
        node_key: &NodeKey,
        request_id: String,
        frame_type: &str,
        payload: Value,
    ) -> Result<mpsc::UnboundedReceiver<TurnFrame>, String> {
        let conn = self
            .connections
            .get(node_key)
            .map(|e| Arc::clone(e.value()))
            .ok_or_else(|| format!("node {node_key} is offline"))?;

        let (tx, rx) = mpsc::unbounded_channel();
        self.inflight.insert(
            request_id.clone(),
            InflightStream {
                node_key: node_key.clone(),
                tx,
                last_seq: 0,
            },
        );

        let mut msg = payload;
        if let Some(obj) = msg.as_object_mut() {
            obj.insert("type".to_owned(), json!(frame_type));
            obj.insert("request_id".to_owned(), json!(request_id));
        }

        if conn.tx.send(msg.to_string()).is_err() {
            self.inflight.remove(&request_id);
            return Err(format!("failed to send turn to node {node_key}"));
        }
        Ok(rx)
    }

    pub fn cancel_turn(&self, node_key: &NodeKey, request_id: &str, reason: &str) {
        self.inflight.remove(request_id);
        if let Some(conn) = self.connections.get(node_key) {
            let frame = json!({
                "type": "turn.cancel",
                "request_id": request_id,
                "reason": reason,
            });
            let _ = conn.tx.send(frame.to_string());
        }
    }

    pub async fn handle_socket(self, socket: WebSocket) {
        let (mut ws_tx, mut ws_rx) = socket.split();
        let (out_tx, mut out_rx) = mpsc::unbounded_channel::<String>();

        let writer = tokio::spawn(async move {
            while let Some(text) = out_rx.recv().await {
                if ws_tx.send(Message::Text(text.into())).await.is_err() {
                    break;
                }
            }
        });

        let conn_id = self.conn_seq.fetch_add(1, Ordering::Relaxed);
        let mut bound_node_key: Option<NodeKey> = None;

        while let Some(Ok(msg)) = ws_rx.next().await {
            let text = match msg {
                Message::Text(t) => t,
                Message::Close(_) => break,
                Message::Ping(_) | Message::Pong(_) | Message::Binary(_) => continue,
            };

            let frame: Value = match serde_json::from_str(&text) {
                Ok(v) => v,
                Err(e) => {
                    let _ = out_tx.send(json!({"type": "node.error", "error": e.to_string()}).to_string());
                    continue;
                }
            };

            let ftype = frame.get("type").and_then(Value::as_str).unwrap_or("");
            match ftype {
                "register" => {
                    let node_id = frame
                        .get("node_id")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .unwrap_or("")
                        .to_owned();
                    if node_id.is_empty() {
                        let _ = out_tx.send(
                            json!({"type": "node.error", "error": "missing node_id"}).to_string(),
                        );
                        break;
                    }
                    let pool_id = frame
                        .get("pool_id")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                        .unwrap_or(&self.default_pool_id)
                        .to_owned();
                    let weight_tier = frame
                        .get("weight_tier")
                        .and_then(Value::as_u64)
                        .map(|v| v.clamp(1, 10) as u16)
                        .unwrap_or(5);
                    let sub_weight = frame
                        .get("sub_weight")
                        .and_then(Value::as_u64)
                        .map(|v| v.max(1) as u32)
                        .unwrap_or(10);
                    let max_concurrency = frame
                        .get("max_concurrency")
                        .and_then(Value::as_u64)
                        .map(|v| v.max(1) as u32)
                        .unwrap_or(2);
                    let max_sessions = frame
                        .get("max_sessions")
                        .and_then(Value::as_u64)
                        .map(|v| v.max(max_concurrency as u64) as u32)
                        .unwrap_or(max_concurrency.max(4));
                    let auth_required = frame
                        .get("auth_required")
                        .and_then(Value::as_bool)
                        .unwrap_or(false);
                    let schedulable = frame
                        .get("schedulable")
                        .and_then(Value::as_bool)
                        .unwrap_or(true);
                    let supported_models: Vec<CompactString> = frame
                        .get("supported_models")
                        .and_then(Value::as_array)
                        .map(|arr| {
                            arr.iter()
                                .filter_map(Value::as_str)
                                .map(CompactString::from)
                                .collect()
                        })
                        .unwrap_or_default();
                    let live_sessions: Vec<String> = frame
                        .get("live_sessions")
                        .and_then(Value::as_array)
                        .map(|arr| {
                            arr.iter()
                                .filter_map(Value::as_str)
                                .map(str::to_owned)
                                .collect()
                        })
                        .unwrap_or_default();

                    let node_key = CompactString::from(format!("claude_vm:{node_id}"));
                    let saved = self.saved_node_configs.get(&node_key).map(|r| r.value().clone());
                    let pool_id = saved
                        .as_ref()
                        .map(|s| s.pool_id.clone())
                        .filter(|s| !s.is_empty())
                        .unwrap_or(pool_id);
                    let weight_tier = saved.as_ref().map(|s| s.weight_tier).unwrap_or(weight_tier);
                    let sub_weight = saved.as_ref().map(|s| s.sub_weight).unwrap_or(sub_weight);
                    let max_concurrency = saved.as_ref().map(|s| s.max_concurrency).unwrap_or(max_concurrency);
                    let max_sessions = max_sessions.max(max_concurrency);
                    let enabled = saved.as_ref().map(|s| s.enabled).unwrap_or(
                        frame
                            .get("enabled")
                            .and_then(Value::as_bool)
                            .unwrap_or(true),
                    );
                    let manual_paused = saved.as_ref().is_some_and(|s| s.manual_paused);
                    let schedulable = schedulable && !manual_paused;
                    let node_cfg = BackendNodeConfig {
                        node_key: node_key.clone(),
                        node_type: NodeType::ClaudeVm,
                        node_id: CompactString::from(node_id.as_str()),
                        provider: Provider::Anthropic,
                        protocol: Some(CompactString::const_new("anthropic")),
                        owner_id: None,
                        plan_tier: Some(CompactString::const_new("macmini")),
                        weight_tier_mode: WeightTierMode::Manual,
                        weight_tier,
                        auto_weight_tier: None,
                        sub_weight,
                        supported_models,
                        capacity: NodeCapacityConfig {
                            max_concurrency,
                            max_sessions,
                            max_primary_sessions: None,
                            max_subagents_per_session: None,
                            max_rpm: None,
                        },
                        enabled,
                        temp_unschedulable_until_ms: None,
                        temp_unschedulable_reason: None,
                        quota_override: None,
                        model_allowlist: Vec::new(),
                        active_hours_window: None,
                        account_session_key: None,
                        has_spendable_credits: None,
                        codex_credits_expires_at_ms: None,
                        codex_credits_balance: None,
                    };

                    let now = now_ms();
                    let meta = ConnectedNodeMeta {
                        node_key: node_key.clone(),
                        node_id: node_id.clone(),
                        pool_id: pool_id.clone(),
                        weight_tier,
                        sub_weight,
                        max_concurrency,
                        auth_mode: frame
                            .get("auth_mode")
                            .and_then(Value::as_str)
                            .unwrap_or("keychain_local")
                            .to_owned(),
                        auth_required,
                        manual_paused,
                        supported_models: Vec::new(),
                        agent_version: frame
                            .get("agent_version")
                            .and_then(Value::as_str)
                            .map(str::to_owned),
                        cli_version: frame
                            .get("cli_version")
                            .and_then(Value::as_str)
                            .map(str::to_owned),
                        live_sessions,
                        connected_at_ms: now,
                        last_seen_ms: now,
                    };

                    self.known_nodes
                        .insert(node_key.clone(), (node_cfg, pool_id.clone()));
                    self.connections.insert(
                        node_key.clone(),
                        Arc::new(ActiveConn {
                            conn_id,
                            tx: out_tx.clone(),
                            meta: Mutex::new(meta),
                        }),
                    );
                    bound_node_key = Some(node_key.clone());

                    self.sync_topology(&node_key, auth_required, schedulable);
                    info!(node = %node_key, pool = %pool_id, max_concurrency, "macmini physical node registered into vm2api SchedulerEngine");

                    let _ = out_tx.send(
                        json!({
                            "type": "registered",
                            "node_key": node_key,
                            "heartbeat_interval_ms": (self.heartbeat_timeout_ms / 3).max(1_000),
                        })
                        .to_string(),
                    );
                }
                "heartbeat" => {
                    let Some(ref node_key) = bound_node_key else {
                        continue;
                    };
                    let now = now_ms();
                    let auth_required = frame
                        .get("auth_required")
                        .and_then(Value::as_bool)
                        .unwrap_or(false);
                    let schedulable = frame
                        .get("schedulable")
                        .and_then(Value::as_bool)
                        .unwrap_or(true);
                    let manual_paused = self
                        .saved_node_configs
                        .get(node_key)
                        .is_some_and(|r| r.manual_paused);
                    if let Some(conn) = self.connections.get(node_key) {
                        let mut m = conn.meta.lock();
                        m.last_seen_ms = now;
                        m.auth_required = auth_required;
                        if let Some(arr) = frame.get("live_sessions").and_then(Value::as_array) {
                            m.live_sessions = arr
                                .iter()
                                .filter_map(Value::as_str)
                                .map(str::to_owned)
                                .collect();
                        }
                    }

                    let q5 = frame
                        .get("quota_util_5h_pct")
                        .and_then(Value::as_f64)
                        .map(|v| v as f32);
                    let q7 = frame
                        .get("quota_util_7d_pct")
                        .and_then(Value::as_f64)
                        .map(|v| v as f32);
                    let r5 = frame.get("quota_reset_5h_at_ms").and_then(Value::as_u64);
                    let r7 = frame.get("quota_reset_7d_at_ms").and_then(Value::as_u64);

                    let reason = if auth_required {
                        Some(Some(CompactString::const_new("auth_required")))
                    } else if manual_paused {
                        Some(Some(CompactString::const_new("manual_pause")))
                    } else if !schedulable {
                        Some(Some(CompactString::const_new("node_disabled")))
                    } else {
                        Some(None)
                    };
                    self.engine.update_telemetry(TelemetryBatchRequest {
                        source: TelemetrySource::ControlPlane,
                        nodes: vec![NodeTelemetryUpdate {
                            node_key: node_key.clone(),
                            schedulable: Some(!auth_required && schedulable && !manual_paused),
                            unschedulable_reason: reason,
                            quota_util_5h_pct: q5,
                            quota_util_7d_pct: q7,
                            quota_reset_5h_at_ms: r5.map(Some),
                            quota_reset_7d_at_ms: r7.map(Some),
                            ..Default::default()
                        }],
                    });
                }
                "turn.event" => {
                    let Some(req_id) = frame.get("request_id").and_then(Value::as_str) else {
                        continue;
                    };
                    let seq = frame.get("seq").and_then(Value::as_u64);
                    let kind = frame
                        .get("kind")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_owned();
                    let payload = frame.get("payload").cloned().unwrap_or(Value::Null);

                    let mut should_remove = false;
                    let mut duplicate = false;
                    if let Some(mut entry) = self.inflight.get_mut(req_id) {
                        if let Some(s) = seq {
                            if s <= entry.last_seq {
                                duplicate = true;
                            } else {
                                entry.last_seq = s;
                            }
                            let _ = out_tx.send(
                                json!({"type": "ack", "request_id": req_id, "seq": entry.last_seq})
                                    .to_string(),
                            );
                        }
                        if !duplicate {
                            let _ = entry.tx.send(TurnFrame {
                                kind: kind.clone(),
                                payload,
                            });
                            if kind == "done" || kind == "error" {
                                should_remove = true;
                            }
                        }
                    }
                    if should_remove {
                        self.inflight.remove(req_id);
                    }
                }
                "models.report" => {
                    let Some(ref node_key) = bound_node_key else {
                        continue;
                    };
                    if let Some(arr) = frame.get("models").and_then(Value::as_array) {
                        let rows: Vec<Value> = arr.iter().filter(|v| v.is_object()).cloned().collect();
                        let count = rows.len();
                        let mut node_model_ids: Vec<String> = Vec::new();
                        for r in &rows {
                            if let Some(res) = r.get("resolvedModel").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty())
                                && !node_model_ids.iter().any(|x| x == res)
                            {
                                node_model_ids.push(res.to_owned());
                            }
                            if let Some(val) = r.get("value").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty())
                                && !node_model_ids.iter().any(|x| x == val)
                            {
                                node_model_ids.push(val.to_owned());
                            }
                        }
                        if let Some(conn) = self.connections.get(node_key) {
                            conn.meta.lock().supported_models = node_model_ids;
                        }
                        self.node_models.insert(node_key.clone(), rows);
                        // Keep `models.report` strictly informational on node metadata.
                        // Do NOT overwrite our custom full Claude catalog or lock scheduler
                        // `supported_models` to only the CLI `/model` switcher's 4 slots.
                        info!(node = %node_key, raw_models = count, "recorded informational node models without overriding custom catalog");
                    }
                }
                "usage.report" => {
                    let Some(ref node_key) = bound_node_key else {
                        continue;
                    };
                    if frame.get("ok").and_then(Value::as_bool) == Some(true)
                        && let Some(usage) = frame.get("usage")
                    {
                        let q5 = usage
                            .pointer("/five_hour/utilization_pct")
                            .and_then(Value::as_f64)
                            .map(|v| v as f32);
                        let r5 = usage
                            .pointer("/five_hour/resets_at_ms")
                            .and_then(Value::as_u64);
                        let q7 = usage
                            .pointer("/seven_day/utilization_pct")
                            .and_then(Value::as_f64)
                            .map(|v| v as f32);
                        let r7 = usage
                            .pointer("/seven_day/resets_at_ms")
                            .and_then(Value::as_u64);
                        if q5.is_some() || q7.is_some() || r5.is_some() || r7.is_some() {
                            self.push_passive_quota(node_key, q5, q7, r5, r7);
                        }
                    }
                    if let Some(req_id) = frame.get("request_id").and_then(Value::as_str)
                        && let Some((_, tx)) = self.usage_inflight.remove(req_id)
                    {
                        let _ = tx.send(frame.clone());
                    }
                }
                _ => {}
            }
        }

        if let Some(node_key) = bound_node_key {
            info!(node = %node_key, "macmini node websocket closed");
            self.mark_disconnected(&node_key, Some(conn_id), "node_offline");
        }
        writer.abort();
    }
}
