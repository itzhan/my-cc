//! HTTP + SSE + WebSocket + full Management API + SPA static asset router for `kin-macmini`.

use crate::db::{GeneralSettings, PgStore};
use crate::forwarder::{StreamOut, TurnRequest, execute_turn};
use crate::hub::{ClusterModelInfo, NodeHub, PoolDefinition, PoolPolicy};
use crate::openai_compat::{
    dispatch_openai_chat_completions, openai_to_anthropic_messages, openai_tools_to_anthropic,
};
use crate::pricing::{
    DEFAULT_SYNC_URL, ModelPrice, PricingStore, PricingSyncMeta, fetch_remote_litellm_pricing,
    parse_litellm_pricing_json,
};
use crate::risk_guard::{BanRecord, ConcurrencyGuard, RiskGuard, RiskPolicy};
use crate::telemetry::TelemetryStore;
use crate::tenants::{CreateKeyInput, PatchKeyInput, TenantKeyRecord, TenantStore};
use axum::Json;
use axum::Router;
use axum::body::{Body, Bytes};
use axum::extract::ws::WebSocketUpgrade;
use axum::extract::{ConnectInfo, DefaultBodyLimit, Path, Query, State};
use axum::http::{HeaderMap, HeaderValue, Request, StatusCode, Uri, header};
use axum::middleware::{self, Next};
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{Html, IntoResponse, Response};
use axum::routing::{delete, get, post};
use compact_str::CompactString;
use dashmap::DashMap;
use futures_util::stream::Stream;
use parking_lot::RwLock;
use scheduler_core::SchedulerEngine;
use scheduler_daemon::router::build_router as build_scheduler_ipc_router;
use scheduler_proto::{
    AcquireRequest, ApiKeyScope, ModelFamily, PoolBindingMode, StickyQuery, StickyScopeKind,
    UnrestRequest,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::convert::Infallible;
use std::net::{IpAddr, SocketAddr};
use std::path::PathBuf;
use std::sync::Arc;
use subtle::ConstantTimeEq;
use tokio::sync::mpsc;
use uuid::Uuid;

struct AuthFailEntry {
    count: u32,
    window_start_ms: u64,
    locked_until_ms: u64,
}

#[derive(Clone)]
pub struct AuthFailGuard {
    entries: Arc<DashMap<String, AuthFailEntry>>,
    max_fails: u32,
    window_ms: u64,
    lockout_ms: u64,
    trust_proxy: bool,
}

impl AuthFailGuard {
    pub fn new(max_fails: u32, window_secs: u64, lockout_secs: u64, trust_proxy: bool) -> Self {
        Self {
            entries: Arc::new(DashMap::new()),
            max_fails: max_fails.max(1),
            window_ms: window_secs.max(1) * 1000,
            lockout_ms: lockout_secs.max(1) * 1000,
            trust_proxy,
        }
    }

    pub fn retry_after_secs(&self, ip: &str) -> Option<u64> {
        let now = crate::hub::now_ms();
        let entry = self.entries.get(ip)?;
        if entry.locked_until_ms > now {
            Some((entry.locked_until_ms - now).div_ceil(1000).max(1))
        } else {
            None
        }
    }

    pub fn record_failure(&self, ip: &str) -> Option<u64> {
        let now = crate::hub::now_ms();
        if self.entries.len() > 50_000 {
            self.reap_expired();
            if self.entries.len() > 50_000 {
                return Some((self.lockout_ms / 1000).max(1));
            }
        }
        let mut entry = self.entries.entry(ip.to_owned()).or_insert(AuthFailEntry {
            count: 0,
            window_start_ms: now,
            locked_until_ms: 0,
        });
        if entry.locked_until_ms > now {
            return Some((entry.locked_until_ms - now).div_ceil(1000).max(1));
        }
        if now.saturating_sub(entry.window_start_ms) > self.window_ms {
            entry.count = 0;
            entry.window_start_ms = now;
            entry.locked_until_ms = 0;
        }
        entry.count = entry.count.saturating_add(1);
        if entry.count >= self.max_fails {
            entry.locked_until_ms = now.saturating_add(self.lockout_ms);
            Some((self.lockout_ms / 1000).max(1))
        } else {
            None
        }
    }

    pub fn record_success(&self, ip: &str) {
        let now = crate::hub::now_ms();
        let remove = self
            .entries
            .get(ip)
            .is_some_and(|e| e.locked_until_ms <= now);
        if remove {
            self.entries.remove(ip);
        }
    }

    pub fn reap_expired(&self) {
        let now = crate::hub::now_ms();
        self.entries.retain(|_, e| {
            e.locked_until_ms > now || now.saturating_sub(e.window_start_ms) <= self.window_ms
        });
    }

    fn client_ip(&self, req: &Request<Body>) -> String {
        if self.trust_proxy {
            if let Some(raw) = req.headers().get("x-real-ip").and_then(|v| v.to_str().ok())
                && let Ok(ip) = raw.trim().parse::<IpAddr>()
            {
                return ip.to_string();
            }
            if let Some(raw) = req
                .headers()
                .get("x-forwarded-for")
                .and_then(|v| v.to_str().ok())
                && let Some(first) = raw.split(',').next()
                && let Ok(ip) = first.trim().parse::<IpAddr>()
            {
                return ip.to_string();
            }
        }
        req.extensions()
            .get::<ConnectInfo<SocketAddr>>()
            .map(|c| c.0.ip().to_string())
            .unwrap_or_else(|| "unknown".to_owned())
    }
}

fn is_protected_path(path: &str) -> bool {
    path.starts_with("/api/")
        || path.starts_with("/internal/")
        || path.starts_with("/ws/")
        || path.starts_with("/v1/")
}

fn locked_out_response(retry_after_secs: u64) -> Response {
    let mut resp = (
        StatusCode::TOO_MANY_REQUESTS,
        Json(json!({
            "type": "error",
            "error": {
                "type": "rate_limit_error",
                "code": "auth_locked_out",
                "message": format!("认证失败次数过多，当前 IP 已临时锁定，请 {retry_after_secs} 秒后重试"),
            }
        })),
    )
        .into_response();
    if let Ok(hv) = retry_after_secs.to_string().parse() {
        resp.headers_mut().insert(header::RETRY_AFTER, hv);
    }
    resp
}

async fn auth_bruteforce_guard(
    State(state): State<AppState>,
    req: Request<Body>,
    next: Next,
) -> Response {
    let protected = is_protected_path(req.uri().path());
    let ip = if protected {
        let addr = state.auth_guard.client_ip(&req);
        if let Some(wait) = state.auth_guard.retry_after_secs(&addr) {
            let mut r = locked_out_response(wait);
            add_security_headers(r.headers_mut());
            return r;
        }
        Some(addr)
    } else {
        None
    };

    let mut resp = next.run(req).await;
    if let Some(ref addr) = ip {
        let st = resp.status();
        if st == StatusCode::UNAUTHORIZED {
            if let Some(wait) = state.auth_guard.record_failure(addr) {
                resp = locked_out_response(wait);
            }
        } else if st.is_success() || st == StatusCode::SWITCHING_PROTOCOLS {
            state.auth_guard.record_success(addr);
        }
    }
    add_security_headers(resp.headers_mut());
    resp
}

fn add_security_headers(headers: &mut HeaderMap) {
    headers
        .entry(header::X_CONTENT_TYPE_OPTIONS)
        .or_insert_with(|| HeaderValue::from_static("nosniff"));
    headers
        .entry(header::X_FRAME_OPTIONS)
        .or_insert_with(|| HeaderValue::from_static("DENY"));
    headers
        .entry(header::REFERRER_POLICY)
        .or_insert_with(|| HeaderValue::from_static("no-referrer"));
}

const FALLBACK_HTML: &str = include_str!("dashboard.html");

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct PersistedState {
    #[serde(default)]
    pub keys: Vec<TenantKeyRecord>,
    #[serde(default)]
    pub risk_policy: RiskPolicy,
    #[serde(default)]
    pub bans: Vec<BanRecord>,
    #[serde(default)]
    pub models: Vec<ClusterModelInfo>,
}

pub fn load_persisted_state(path: &std::path::Path) -> Option<PersistedState> {
    let raw = std::fs::read_to_string(path).ok()?;
    serde_json::from_str(&raw).ok()
}

pub fn save_persisted_state(tenants: &TenantStore, risk: &RiskGuard, models: &[ClusterModelInfo]) {
    let Some(path) = tenants.persist_path() else {
        return;
    };
    let _lock = tenants._persist_lock();
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let snapshot = PersistedState {
        keys: tenants.snapshot_records(),
        risk_policy: risk.policy(),
        bans: risk.list_bans(),
        models: models.to_vec(),
    };
    let Ok(bytes) = serde_json::to_vec_pretty(&snapshot) else {
        return;
    };
    let tmp = path.with_extension("json.tmp");
    if std::fs::write(&tmp, &bytes).is_ok() {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600));
        }
        let _ = std::fs::rename(&tmp, path);
    }
}

#[derive(Clone)]
pub struct AppState {
    pub engine: Arc<SchedulerEngine>,
    pub hub: NodeHub,
    pub telemetry: TelemetryStore,
    pub pricing: PricingStore,
    pub general_settings: Arc<RwLock<GeneralSettings>>,
    pub tenants: TenantStore,
    pub risk: RiskGuard,
    pub db: Option<PgStore>,
    pub auth_guard: AuthFailGuard,
    pub static_dir: Option<PathBuf>,
    pub controller_epoch: String,
    pub node_token: String,
    pub internal_token: String,
    pub max_switch_attempts: u32,
}

impl AppState {
    fn persist(&self) {
        if let Some(ref db) = self.db {
            if let Ok(val) = serde_json::to_value(self.risk.policy()) {
                db.enqueue_save_setting("risk_policy".to_owned(), val);
            }
            let models = self.hub.list_models();
            if !models.is_empty() {
                db.enqueue_replace_models(models);
            }
            return;
        }
        let models = self.hub.list_models();
        save_persisted_state(&self.tenants, &self.risk, &models);
    }
}

fn ct_eq(a: &str, b: &str) -> bool {
    if a.is_empty() || b.is_empty() || a.len() != b.len() {
        return false;
    }
    a.as_bytes().ct_eq(b.as_bytes()).into()
}

fn extract_api_key_raw(headers: &HeaderMap) -> Option<&str> {
    if let Some(val) = headers.get("x-api-key").and_then(|v| v.to_str().ok()) {
        let trimmed = val.trim();
        if !trimmed.is_empty() {
            return Some(trimmed);
        }
    }
    if let Some(auth) = headers.get("authorization").and_then(|v| v.to_str().ok())
        && let Some(tok) = auth.strip_prefix("Bearer ")
    {
        let trimmed = tok.trim();
        if !trimmed.is_empty() {
            return Some(trimmed);
        }
    }
    None
}

fn check_api_key(headers: &HeaderMap, expected: &str) -> bool {
    if expected.is_empty() {
        return true;
    }
    extract_api_key_raw(headers).is_some_and(|raw| ct_eq(raw, expected))
}

fn check_admin_token(headers: &HeaderMap, state: &AppState) -> bool {
    if state.internal_token.is_empty() {
        return true;
    }
    if let Some(tok) = headers
        .get("x-kin-internal-token")
        .and_then(|v| v.to_str().ok())
        && ct_eq(tok.trim(), &state.internal_token)
    {
        return true;
    }
    check_api_key(headers, &state.internal_token)
}

fn unauthorized() -> Response {
    (
        StatusCode::UNAUTHORIZED,
        Json(json!({"error": {"code": "unauthorized", "message": "无效的 INTERNAL_TOKEN"}})),
    )
        .into_response()
}

fn normalize_node_key(id: &str) -> CompactString {
    if id.contains(':') {
        CompactString::from(id)
    } else {
        CompactString::from(format!("claude_vm:{id}"))
    }
}

fn extract_system_text(body: &Value) -> Option<String> {
    match body.get("system") {
        Some(Value::String(s)) if !s.is_empty() => Some(s.clone()),
        Some(Value::Array(blocks)) => {
            let text = blocks
                .iter()
                .filter_map(|b| {
                    if b.get("type").and_then(Value::as_str) == Some("text") {
                        b.get("text").and_then(Value::as_str)
                    } else {
                        None
                    }
                })
                .collect::<Vec<_>>()
                .join("\n\n");
            (!text.is_empty()).then_some(text)
        }
        _ => None,
    }
}

fn extract_trailing_tool_results(body: &Value) -> Vec<Value> {
    let Some(msgs) = body.get("messages").and_then(Value::as_array) else {
        return Vec::new();
    };
    // Claude Code v2.1.358+ can append trailing `role: "system"` updates
    // (e.g. `# Environment update` or slow-command notes) after `tool_result`.
    // Walk back through all trailing non-assistant messages so remote tool resume
    // never breaks and drops the warm SDK session.
    let mut batches: Vec<Vec<Value>> = Vec::new();
    for msg in msgs.iter().rev() {
        let role = msg.get("role").and_then(Value::as_str);
        if role == Some("assistant") {
            break;
        }
        if role != Some("user") {
            continue;
        }
        let Some(blocks) = msg.get("content").and_then(Value::as_array) else {
            continue;
        };
        let trs: Vec<Value> = blocks
            .iter()
            .filter(|b| {
                b.get("type").and_then(Value::as_str) == Some("tool_result")
                    && b.get("tool_use_id")
                        .and_then(Value::as_str)
                        .is_some_and(|s| !s.is_empty())
            })
            .map(|b| {
                json!({
                    "tool_use_id": b.get("tool_use_id").and_then(Value::as_str).unwrap_or(""),
                    "content": b.get("content").cloned().unwrap_or_else(|| json!("")),
                    "is_error": b.get("is_error").and_then(Value::as_bool).unwrap_or(false),
                })
            })
            .collect();
        if !trs.is_empty() {
            batches.push(trs);
        }
    }
    batches.reverse();
    batches.into_iter().flatten().collect()
}

fn session_isolation_fp(model_hint: Option<&str>, system_text: Option<&str>) -> String {
    let model_norm = model_hint.unwrap_or("").trim().to_ascii_lowercase();
    let sys_head: String = system_text.unwrap_or("").chars().take(512).collect();
    let mut fp = Sha256::new();
    fp.update(model_norm.as_bytes());
    fp.update(b"\0");
    fp.update(sys_head.as_bytes());
    hex::encode(fp.finalize())[..8].to_owned()
}

fn extract_session_from_metadata(
    body: &Value,
    model_hint: Option<&str>,
    system_text: Option<&str>,
) -> Option<String> {
    let raw = body.pointer("/metadata/user_id")?.as_str()?.trim();
    if raw.is_empty() {
        return None;
    }
    let fp8 = session_isolation_fp(model_hint, system_text);
    // Official Claude Code JSON string format: {"device_id":"...","session_id":"..."}
    // Append a short (model, system_prefix) fingerprint so auxiliary Haiku / classifier
    // calls sharing the same metadata session_id never collide with the main conversation.
    if raw.starts_with('{')
        && let Ok(parsed) = serde_json::from_str::<Value>(raw)
        && let Some(sid) = parsed
            .get("session_id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
    {
        return Some(format!("cli_{sid}_{fp8}"));
    }
    // Legacy Claude Code format: user_<hex>_account_<uuid>_session_<uuid>
    if let Some((_, tail)) = raw.rsplit_once("_session_") {
        let tid = tail.trim();
        if !tid.is_empty() {
            return Some(format!("cli_{tid}_{fp8}"));
        }
    }
    let mut h = Sha256::new();
    h.update(raw.as_bytes());
    h.update(b"\0");
    h.update(fp8.as_bytes());
    Some(hex::encode(h.finalize())[..24].to_owned())
}

fn extract_session_id(
    headers: &HeaderMap,
    body: &Value,
    trailing_tool_results: &[Value],
    hub: &NodeHub,
    model_hint: Option<&str>,
    system_text: Option<&str>,
) -> String {
    if let Some(s) = headers
        .get("x-session-id")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return s.to_owned();
    }
    if let Some(s) = body
        .get("session_id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return s.to_owned();
    }
    // Plan B: zero-header (or multi-tab shared user_id) clients returning `tool_result`
    // always route back to the exact paused node/session.
    for tr in trailing_tool_results {
        if let Some(tid) = tr.get("tool_use_id").and_then(Value::as_str)
            && let Some((sess_id, _node_key)) = hub.lookup_tool_use_owner(tid)
        {
            return sess_id;
        }
    }
    if let Some(s) = extract_session_from_metadata(body, model_hint, system_text) {
        return s;
    }
    if let Some(msgs) = body.get("messages").and_then(Value::as_array)
        && let Some(first_user) = msgs
            .iter()
            .find(|m| m.get("role").and_then(Value::as_str) == Some("user"))
    {
        let seed = json!({
            "model": model_hint.unwrap_or(""),
            "sys": body.get("system").unwrap_or(&Value::Null),
            "first": first_user.get("content").unwrap_or(&Value::Null),
        })
        .to_string();
        let mut h = Sha256::new();
        h.update(seed.as_bytes());
        return format!("auto_{}", &hex::encode(h.finalize())[..16]);
    }
    format!("sess_{}", &Uuid::new_v4().simple().to_string()[..16])
}

fn extract_message_text(msg: &Value) -> String {
    if let Some(s) = msg.get("content").and_then(Value::as_str) {
        return s.to_owned();
    }
    if let Some(blocks) = msg.get("content").and_then(Value::as_array) {
        return blocks
            .iter()
            .filter(|b| b.get("type").and_then(Value::as_str) == Some("text"))
            .filter_map(|b| b.get("text").and_then(Value::as_str))
            .collect::<Vec<_>>()
            .join("\n");
    }
    String::new()
}

fn extract_prompt(body: &Value) -> String {
    if let Some(p) = body.get("prompt").and_then(Value::as_str) {
        return p.to_owned();
    }
    if let Some(msgs) = body.get("messages").and_then(Value::as_array) {
        for msg in msgs.iter().rev() {
            let role = msg.get("role").and_then(Value::as_str);
            if role == Some("assistant") {
                break;
            }
            if role == Some("user") {
                let text = extract_message_text(msg);
                if !text.is_empty() {
                    return text;
                }
            }
        }
        if let Some(last) = msgs.last() {
            return extract_message_text(last);
        }
    }
    String::new()
}

fn mime_for_path(path: &str) -> &'static str {
    if path.ends_with(".html") {
        "text/html; charset=utf-8"
    } else if path.ends_with(".js") || path.ends_with(".mjs") {
        "application/javascript; charset=utf-8"
    } else if path.ends_with(".css") {
        "text/css; charset=utf-8"
    } else if path.ends_with(".json") {
        "application/json; charset=utf-8"
    } else if path.ends_with(".svg") {
        "image/svg+xml"
    } else if path.ends_with(".png") {
        "image/png"
    } else if path.ends_with(".woff2") {
        "font/woff2"
    } else if path.ends_with(".ico") {
        "image/x-icon"
    } else {
        "application/octet-stream"
    }
}

pub fn build_app(state: AppState) -> Router {
    let guard_state = state.clone();
    let ipc_router = build_scheduler_ipc_router(
        Arc::clone(&state.engine),
        Arc::new(state.internal_token.clone()),
    );

    Router::new()
        .route("/health", get(handle_health))
        .route("/ws/node", get(handle_ws_upgrade))
        .route("/api/live", get(handle_api_live))
        .route("/api/overview", get(handle_api_overview))
        .route("/api/logs", get(handle_api_logs))
        .route("/api/sticky", get(handle_api_sticky_list).delete(handle_api_sticky_delete))
        .route("/api/config", get(handle_api_config_get).post(handle_api_config_set))
        .route("/api/explain", post(handle_api_explain))
        .route("/api/chat/test", post(handle_api_chat_test))
        .route("/api/nodes/{id}/recover", post(handle_api_recover))
        .route("/api/nodes/{id}/toggle", post(handle_api_toggle))
        .route("/api/nodes/{id}/config", post(handle_api_node_config))
        .route("/api/nodes/{id}/usage", post(handle_api_node_usage))
        .route("/api/nodes/{id}/sessions/{session_id}/close", post(handle_api_close_session))
        .route("/api/keys", get(handle_api_keys_list).post(handle_api_keys_create))
        .route("/api/keys/{id}", post(handle_api_keys_patch).delete(handle_api_keys_delete))
        .route("/api/risk", get(handle_api_risk_get))
        .route("/api/risk/policy", post(handle_api_risk_policy_set))
        .route("/api/risk/bans", post(handle_api_risk_ban_add).delete(handle_api_risk_ban_delete))
        .route("/api/risk/test", post(handle_api_risk_test))
        .route("/api/pools", get(handle_api_pools_list).post(handle_api_pools_upsert))
        .route("/api/pools/{id}", delete(handle_api_pools_delete))
        .route("/api/usage", get(handle_api_usage))
        .route("/api/settings", get(handle_api_settings_get).post(handle_api_settings_set))
        .route("/api/settings/purge-logs", post(handle_api_settings_purge_logs))
        .route("/api/pricing/sync", post(handle_api_pricing_sync))
        .route("/api/pricing/preview", post(handle_api_pricing_preview))
        .route("/api/pricing/preview-import", post(handle_api_pricing_preview_import))
        .route("/api/pricing/apply", post(handle_api_pricing_apply))
        .route("/api/pricing/import", post(handle_api_pricing_import))
        .route("/api/models", get(handle_api_models_list).post(handle_api_models_upsert))
        .route("/api/models/refresh", post(handle_api_models_refresh))
        .route("/api/models/reset", post(handle_api_models_reset))
        .route("/api/models/{id}", delete(handle_api_models_delete))
        .route("/v1/models", get(handle_anthropic_models_list))
        .route("/v1/models/{model_id}", get(handle_anthropic_model_get))
        .route("/v1/messages", post(handle_anthropic_messages))
        .route("/v1/chat/completions", post(handle_openai_chat_completions))
        .route("/v1/chat/turns", post(handle_chat_turns))
        .fallback(handle_spa)
        .layer(DefaultBodyLimit::max(32 * 1024 * 1024))
        .with_state(state)
        .merge(ipc_router)
        .layer(middleware::from_fn_with_state(guard_state, auth_bruteforce_guard))
}

async fn handle_spa(State(state): State<AppState>, uri: Uri) -> Response {
    let req_path = uri.path();
    if req_path.starts_with("/api/") || req_path.starts_with("/v1/") {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({"error": {"message": "not_found"}})),
        )
            .into_response();
    }

    if let Some(ref dir) = state.static_dir {
        let rel = req_path.trim_start_matches('/');
        if !rel.is_empty() && !rel.contains("..") {
            let candidate = dir.join(rel);
            if candidate.is_file()
                && let Ok(bytes) = tokio::fs::read(&candidate).await
            {
                return (
                    StatusCode::OK,
                    [(header::CONTENT_TYPE, mime_for_path(rel))],
                    bytes,
                )
                    .into_response();
            }
        }
        let index = dir.join("index.html");
        if let Ok(bytes) = tokio::fs::read(&index).await {
            return (
                StatusCode::OK,
                [(header::CONTENT_TYPE, "text/html; charset=utf-8")],
                bytes,
            )
                .into_response();
        }
    }
    Html(FALLBACK_HTML).into_response()
}

async fn handle_health(State(state): State<AppState>) -> impl IntoResponse {
    let sched = state.engine.health();
    let (db_backend, db_ok) = match state.db {
        Some(ref pg) => ("postgres", pg.ping().await.is_ok()),
        None => ("json", true),
    };
    let ok = sched.ok && db_ok;
    let status = if ok {
        StatusCode::OK
    } else {
        StatusCode::SERVICE_UNAVAILABLE
    };
    (
        status,
        Json(json!({
            "ok": ok,
            "platform": "vm2api-macmini-trimmed",
            "db": { "backend": db_backend, "ok": db_ok },
            "online_nodes": state.hub.online_count(),
            "config_version": state.hub.current_config_version(),
            "scheduler": sched,
        })),
    )
}

async fn handle_ws_upgrade(
    State(state): State<AppState>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> Response {
    if !state.node_token.is_empty() {
        let provided = headers
            .get("x-node-token")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        if !ct_eq(provided.trim(), &state.node_token) {
            return (StatusCode::UNAUTHORIZED, "unauthorized").into_response();
        }
    }
    let hub = state.hub.clone();
    ws.on_upgrade(move |socket| hub.handle_socket(socket))
}

async fn handle_api_live(State(state): State<AppState>, headers: HeaderMap) -> Response {
    if !check_admin_token(&headers, &state) {
        return unauthorized();
    }
    let snap = state.engine.live_snapshot();
    let sched_health = state.engine.health();
    let sticky = state.engine.query_sticky(&StickyQuery::default());
    let risk_summary = state.risk.summary();
    let risk_blocked_total: u64 = risk_summary.values().sum();
    Json(json!({
        "ok": true,
        "platform": "vm2api-macmini-trimmed",
        "uptime_ms": sched_health.uptime_ms,
        "scheduler": snap,
        "connected_nodes": state.hub.list_connected(),
        "pool_policy": state.hub.pool_policy(),
        "pools_total": state.hub.list_pools().len(),
        "sticky_total": sticky.total,
        "metrics": state.telemetry.summary(),
        "pricing": state.pricing.effective_table(),
        "recent_logs": state.telemetry.logs(20),
        "default_pool_id": state.hub.default_pool_id(),
        "db_backend": if state.db.is_some() { "postgres" } else { "json" },
        "keys_total": state.tenants.list().len(),
        "risk_blocked_total": risk_blocked_total,
        "risk_active_bans": state.risk.list_bans().len(),
        "risk_summary": risk_summary,
    }))
    .into_response()
}

#[derive(Clone, Debug, Serialize)]
struct SystemStats {
    cpu_pct: f64,
    mem_pct: f64,
    process_mb: f64,
}

fn sample_system_stats() -> SystemStats {
    use std::sync::{Mutex, OnceLock};
    static CACHE: OnceLock<Mutex<(u64, SystemStats)>> = OnceLock::new();
    let now = crate::hub::now_ms();
    let mutex = CACHE.get_or_init(|| {
        Mutex::new((
            0,
            SystemStats {
                cpu_pct: 0.0,
                mem_pct: 0.0,
                process_mb: 0.0,
            },
        ))
    });
    if let Ok(guard) = mutex.lock()
        && now.saturating_sub(guard.0) < 3_000
        && guard.0 > 0
    {
        return guard.1.clone();
    }

    let mut cpu_pct = 0.0_f64;
    let mut mem_pct = 0.0_f64;
    let mut process_mb = 0.0_f64;

    let ncpu = std::thread::available_parallelism()
        .map(|n| n.get() as f64)
        .unwrap_or(1.0)
        .max(1.0);

    // Process RSS (MB)
    if let Ok(out) = std::process::Command::new("ps")
        .args(["-o", "rss=", "-p", &std::process::id().to_string()])
        .output()
        && out.status.success()
        && let Ok(s) = String::from_utf8(out.stdout)
        && let Ok(kb) = s.trim().parse::<f64>()
    {
        process_mb = (kb / 1024.0 * 10.0).round() / 10.0;
    }

    #[cfg(target_os = "macos")]
    {
        if let Ok(out) = std::process::Command::new("sysctl")
            .args(["-n", "vm.loadavg"])
            .output()
            && out.status.success()
            && let Ok(s) = String::from_utf8(out.stdout)
            && let Some(first) = s
                .trim()
                .trim_matches(|c| c == '{' || c == '}')
                .split_whitespace()
                .next()
            && let Ok(load1) = first.parse::<f64>()
        {
            cpu_pct = ((load1 / ncpu) * 100.0).clamp(0.0, 100.0);
            cpu_pct = (cpu_pct * 10.0).round() / 10.0;
        }

        let total_bytes = std::process::Command::new("sysctl")
            .args(["-n", "hw.memsize"])
            .output()
            .ok()
            .filter(|o| o.status.success())
            .and_then(|o| String::from_utf8(o.stdout).ok())
            .and_then(|s| s.trim().parse::<f64>().ok())
            .unwrap_or(0.0);

        if total_bytes > 0.0
            && let Ok(out) = std::process::Command::new("vm_stat").output()
            && out.status.success()
            && let Ok(text) = String::from_utf8(out.stdout)
        {
            let mut page_size = 4096.0_f64;
            let mut active = 0.0_f64;
            let mut wired = 0.0_f64;
            let mut compressed = 0.0_f64;
            for line in text.lines() {
                if let Some(rest) = line.split("page size of ").nth(1)
                    && let Some(num) = rest.split_whitespace().next()
                    && let Ok(ps) = num.parse::<f64>()
                {
                    page_size = ps;
                } else if let Some((k, v)) = line.split_once(':') {
                    let num = v.trim().trim_end_matches('.').parse::<f64>().unwrap_or(0.0);
                    match k.trim() {
                        "Pages active" => active = num,
                        "Pages wired down" => wired = num,
                        "Pages occupied by compressor" => compressed = num,
                        _ => {}
                    }
                }
            }
            let used_bytes = (active + wired + compressed) * page_size;
            mem_pct = ((used_bytes / total_bytes) * 100.0).clamp(0.0, 100.0);
            mem_pct = (mem_pct * 10.0).round() / 10.0;
        }
    }

    #[cfg(not(target_os = "macos"))]
    {
        if let Ok(s) = std::fs::read_to_string("/proc/loadavg")
            && let Some(first) = s.split_whitespace().next()
            && let Ok(load1) = first.parse::<f64>()
        {
            cpu_pct = (((load1 / ncpu) * 100.0).clamp(0.0, 100.0) * 10.0).round() / 10.0;
        }
        if let Ok(s) = std::fs::read_to_string("/proc/meminfo") {
            let mut total = 0.0_f64;
            let mut avail = 0.0_f64;
            for line in s.lines() {
                if let Some(v) = line.strip_prefix("MemTotal:") {
                    total = v.split_whitespace().next().and_then(|x| x.parse().ok()).unwrap_or(0.0);
                } else if let Some(v) = line.strip_prefix("MemAvailable:") {
                    avail = v.split_whitespace().next().and_then(|x| x.parse().ok()).unwrap_or(0.0);
                }
            }
            if total > 0.0 {
                mem_pct = ((((total - avail) / total) * 100.0).clamp(0.0, 100.0) * 10.0).round() / 10.0;
            }
        }
    }

    let stats = SystemStats {
        cpu_pct,
        mem_pct,
        process_mb,
    };
    if let Ok(mut guard) = mutex.lock() {
        *guard = (now, stats.clone());
    }
    stats
}

async fn handle_api_overview(State(state): State<AppState>, headers: HeaderMap) -> Response {
    if !check_admin_token(&headers, &state) {
        return unauthorized();
    }
    let snap = state.engine.live_snapshot();
    let sched_health = state.engine.health();
    let connected = state.hub.list_connected();
    let conn_map: std::collections::HashMap<_, _> =
        connected.iter().map(|c| (c.node_key.as_str(), c)).collect();

    let mut healthy = 0u64;
    let mut available = 0u64;
    let mut warning = 0u64;
    let mut limited = 0u64;
    let mut auth_invalid = 0u64;
    let mut unused = 0u64;
    let mut online_count = 0u64;
    let mut valid_count = 0u64;
    let mut in_flight_sum = 0u64;
    let mut max_conc_sum = 0u64;
    let mut sum_5h = 0.0_f64;
    let mut peak_5h = 0.0_f64;
    let mut sum_7d = 0.0_f64;
    let mut peak_7d = 0.0_f64;
    let mut quota_samples = 0u64;
    let mut min_reset_5h: Option<u64> = None;
    let mut min_reset_7d: Option<u64> = None;

    for n in &snap.nodes {
        let conn = conn_map.get(n.node_key.as_str()).copied();
        let online = conn.is_some();
        let manual_paused = conn.is_some_and(|c| c.manual_paused);
        let max_c = conn.map(|c| c.max_concurrency).unwrap_or(n.max_concurrency) as u64;
        in_flight_sum += n.in_flight as u64;
        if online {
            online_count += 1;
            max_conc_sum += max_c;
        }
        let reason_lc = n
            .permanent_reason
            .as_deref()
            .or(n.unschedulable_reason.as_deref())
            .unwrap_or("")
            .to_lowercase();
        let is_auth_bad = n.permanent_unschedulable
            && (reason_lc.contains("auth")
                || reason_lc.contains("401")
                || reason_lc.contains("revoke")
                || reason_lc.contains("invalid")
                || reason_lc.contains("token")
                || reason_lc.contains("credential"));
        if !n.permanent_unschedulable && n.enabled {
            valid_count += 1;
            if let Some(r5) = n.quota_reset_5h_at_ms {
                min_reset_5h = Some(min_reset_5h.map_or(r5, |cur| cur.min(r5)));
            }
            if let Some(r7) = n.quota_reset_7d_at_ms {
                min_reset_7d = Some(min_reset_7d.map_or(r7, |cur| cur.min(r7)));
            }
        }
        if is_auth_bad || n.permanent_unschedulable {
            auth_invalid += 1;
        } else if !online || !n.enabled || manual_paused {
            unused += 1;
        } else if n.cooldown_left_ms > 0 || n.restricted || !n.schedulable {
            limited += 1;
        } else {
            let q5 = n.quota_util_5h_pct as f64;
            let q7 = n.quota_util_7d_pct as f64;
            if q5 >= 80.0 || q7 >= 85.0 {
                warning += 1;
            } else {
                healthy += 1;
            }
        }
        if online && n.enabled && n.schedulable && !manual_paused && !n.permanent_unschedulable {
            available += 1;
        }
        if online && !n.permanent_unschedulable && n.enabled {
            let q5 = n.quota_util_5h_pct as f64;
            let q7 = n.quota_util_7d_pct as f64;
            sum_5h += q5;
            sum_7d += q7;
            if q5 > peak_5h {
                peak_5h = q5;
            }
            if q7 > peak_7d {
                peak_7d = q7;
            }
            quota_samples += 1;
        }
    }

    let system = sample_system_stats();
    let sla_1h = if let Some(ref db) = state.db {
        match db.overview_1h_stats().await {
            Ok(s) => s,
            Err(e) => {
                return (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(json!({"error": {"message": e}})),
                )
                    .into_response();
            }
        }
    } else {
        let sum = state.telemetry.summary();
        let reqs = sum.total_requests;
        crate::db::Overview1hStats {
            requests: reqs,
            ok: sum.total_ok,
            errors: sum.total_errors,
            success_rate_pct: if reqs > 0 {
                (sum.total_ok as f64 / reqs as f64) * 100.0
            } else {
                100.0
            },
            error_rate_pct: if reqs > 0 {
                (sum.total_errors as f64 / reqs as f64) * 100.0
            } else {
                0.0
            },
            err_429: 0,
            err_503: 0,
            err_529: 0,
            ttft_p50_ms: (sum.avg_ttft_ms > 0).then_some(sum.avg_ttft_ms),
            ttft_p95_ms: None,
            ttft_p99_ms: None,
            ttft_max_ms: None,
            ttft_avg_ms: (sum.avg_ttft_ms > 0).then_some(sum.avg_ttft_ms),
            ttft_samples: u64::from(sum.avg_ttft_ms > 0),
            dur_p50_ms: None,
            dur_p95_ms: None,
            dur_avg_ms: None,
            qps_avg: (reqs as f64 / 3600.0 * 1000.0).round() / 1000.0,
            qps_current: 0.0,
            qps_peak: 0.0,
            tps_total: ((sum.total_input_tokens + sum.total_output_tokens) as f64 / 3600.0 * 10.0)
                .round()
                / 10.0,
            input_tokens: sum.total_input_tokens,
            output_tokens: sum.total_output_tokens,
            cache_read_tokens: sum.total_cache_read_tokens,
            cache_create_tokens: sum.total_cache_create_tokens,
            cache_hit_pct: {
                let tot = sum.total_input_tokens
                    + sum.total_cache_read_tokens
                    + sum.total_cache_create_tokens;
                (tot > 0).then(|| (sum.total_cache_read_tokens as f64 / tot as f64) * 100.0)
            },
            warm_requests: 0,
            warm_cache_hit_pct: None,
            stream_count: 0,
            stream_ratio_pct: None,
            sticky_hits: 0,
            sticky_ratio_pct: None,
            families: ["Opus", "Sonnet", "Haiku", "Fable"]
                .into_iter()
                .map(|f| crate::db::FamilySlaRow {
                    family: f.to_owned(),
                    requests: 0,
                    errors: 0,
                    ttft_avg_ms: 0,
                    dur_avg_ms: 0,
                })
                .collect(),
            error_groups: Vec::new(),
            active_sessions: Vec::new(),
        }
    };

    Json(json!({
        "ok": true,
        "uptime_ms": sched_health.uptime_ms,
        "default_pool_id": state.hub.default_pool_id(),
        "db_backend": if state.db.is_some() { "postgres" } else { "json" },
        "node_health": {
            "healthy": healthy,
            "available": available,
            "warning": warning,
            "limited": limited,
            "auth_invalid": auth_invalid,
            "unused": unused,
            "online": online_count,
            "total": snap.nodes.len(),
        },
        "system": system,
        "quota": {
            "valid_count": valid_count,
            "total_count": snap.nodes.len(),
            "online_count": online_count,
            "in_flight": in_flight_sum,
            "max_concurrency": max_conc_sum,
            "util_5h_avg_pct": (quota_samples > 0).then(|| ((sum_5h / quota_samples as f64) * 10.0).round() / 10.0),
            "util_5h_peak_pct": (quota_samples > 0).then(|| (peak_5h * 10.0).round() / 10.0),
            "reset_5h_at_ms": min_reset_5h,
            "util_7d_avg_pct": (quota_samples > 0).then(|| ((sum_7d / quota_samples as f64) * 10.0).round() / 10.0),
            "util_7d_peak_pct": (quota_samples > 0).then(|| (peak_7d * 10.0).round() / 10.0),
            "reset_7d_at_ms": min_reset_7d,
        },
        "sla_1h": sla_1h,
    }))
    .into_response()
}

#[derive(Deserialize)]
struct LogsQuery {
    kind: Option<String>,
    protocol: Option<String>,
    session: Option<String>,
    q: Option<String>,
    limit: Option<usize>,
}

async fn handle_api_logs(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<LogsQuery>,
) -> Response {
    if !check_admin_token(&headers, &state) {
        return unauthorized();
    }
    let kind = q.kind.as_deref().unwrap_or("all");
    let protocol = q.protocol.as_deref().unwrap_or("all");
    let session = q.session.as_deref().unwrap_or("");
    let search = q.q.as_deref().unwrap_or("");
    let limit = q.limit.unwrap_or(200).clamp(1, 2000);

    if let Some(ref db) = state.db {
        match db.query_logs(kind, protocol, session, search, limit).await {
            Ok(logs) => {
                let active_sessions = db.active_sessions_5m().await.unwrap_or_default();
                let total = logs.len();
                return Json(json!({
                    "ok": true,
                    "logs": logs,
                    "total": total,
                    "active_sessions": active_sessions,
                    "metrics": state.telemetry.summary(),
                }))
                .into_response();
            }
            Err(e) => {
                return (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(json!({"error": {"message": e}})),
                )
                    .into_response();
            }
        }
    }

    let kind_lc = kind.trim().to_lowercase();
    let proto_lc = protocol.trim().to_lowercase();
    let sess_trim = session.trim();
    let search_lc = search.trim().to_lowercase();
    let logs: Vec<_> = state
        .telemetry
        .logs(limit)
        .into_iter()
        .filter(|l| match kind_lc.as_str() {
            "ok" => l.ok,
            "error" => !l.ok,
            "429" => l.http_status == 429,
            "5xx" => l.http_status >= 500,
            _ => true,
        })
        .filter(|l| proto_lc.is_empty() || proto_lc == "all" || l.protocol.to_lowercase() == proto_lc)
        .filter(|l| sess_trim.is_empty() || l.session_id == sess_trim)
        .filter(|l| {
            search_lc.is_empty()
                || l.session_id.to_lowercase().contains(&search_lc)
                || l.request_id.to_lowercase().contains(&search_lc)
                || l.model.to_lowercase().contains(&search_lc)
                || l.node_key.to_lowercase().contains(&search_lc)
                || l.key_label.as_deref().unwrap_or("").to_lowercase().contains(&search_lc)
                || l.error_message.as_deref().unwrap_or("").to_lowercase().contains(&search_lc)
        })
        .collect();
    let total = logs.len();
    Json(json!({
        "ok": true,
        "logs": logs,
        "total": total,
        "active_sessions": [],
        "metrics": state.telemetry.summary(),
    }))
    .into_response()
}

#[derive(Deserialize)]
struct StickyListParams {
    scope_kind: Option<String>,
    session_id: Option<String>,
}

async fn handle_api_sticky_list(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<StickyListParams>,
) -> Response {
    if !check_admin_token(&headers, &state) {
        return unauthorized();
    }
    let scope_kind = match q.scope_kind.as_deref() {
        Some("session") => Some(StickyScopeKind::Session),
        Some("machine") => Some(StickyScopeKind::Machine),
        _ => None,
    };
    let res = state.engine.query_sticky(&StickyQuery {
        scope_kind,
        session_id: q.session_id.filter(|s| !s.is_empty()).map(CompactString::from),
        limit: Some(500),
        ..Default::default()
    });
    Json(res).into_response()
}

async fn handle_api_sticky_delete(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<StickyListParams>,
) -> Response {
    if !check_admin_token(&headers, &state) {
        return unauthorized();
    }
    let scope_kind = match q.scope_kind.as_deref() {
        Some("session") => Some(StickyScopeKind::Session),
        Some("machine") => Some(StickyScopeKind::Machine),
        _ => None,
    };
    let res = state.engine.delete_sticky(&StickyQuery {
        scope_kind,
        session_id: q.session_id.filter(|s| !s.is_empty()).map(CompactString::from),
        ..Default::default()
    });
    Json(res).into_response()
}

async fn handle_api_config_get(State(state): State<AppState>, headers: HeaderMap) -> Response {
    if !check_admin_token(&headers, &state) {
        return unauthorized();
    }
    Json(json!({
        "ok": true,
        "pool_policy": state.hub.pool_policy(),
        "config_version": state.hub.current_config_version(),
        "default_pool_id": state.hub.default_pool_id(),
    }))
    .into_response()
}

async fn handle_api_config_set(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(next): Json<PoolPolicy>,
) -> Response {
    if !check_admin_token(&headers, &state) {
        return unauthorized();
    }
    state.hub.update_pool_policy(next.clone());
    Json(json!({
        "ok": true,
        "pool_policy": next,
        "config_version": state.hub.current_config_version(),
    }))
    .into_response()
}

async fn handle_api_explain(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if !check_admin_token(&headers, &state) {
        return unauthorized();
    }
    let pool_id = body
        .get("pool_id")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .unwrap_or(state.hub.default_pool_id());
    let session_id = body
        .get("session_id")
        .and_then(Value::as_str)
        .unwrap_or("explain-probe");
    let default_model = state.hub.default_model();
    let model = body
        .get("model")
        .and_then(Value::as_str)
        .unwrap_or(&default_model);
    let req = AcquireRequest {
        request_id: CompactString::const_new("explain"),
        controller_epoch: CompactString::from(state.controller_epoch.as_str()),
        origin_pool_id: CompactString::from(pool_id),
        api_key_scope: ApiKeyScope {
            api_key_id: CompactString::const_new("macmini-explain"),
            pool_binding_mode: PoolBindingMode::StrictPool,
            default_pool_id: Some(CompactString::from(pool_id)),
            allowed_pool_ids: vec![CompactString::from(pool_id)],
            ..Default::default()
        },
        model: CompactString::from(model),
        model_family: ModelFamily::Claude,
        protocol: CompactString::const_new("anthropic"),
        session_id: CompactString::from(session_id),
        ..Default::default()
    };
    match state.engine.explain(req).await {
        Ok(res) => Json(res).into_response(),
        Err(e) => (
            StatusCode::from_u16(e.http_status_code()).unwrap_or(StatusCode::SERVICE_UNAVAILABLE),
            Json(e.to_envelope()),
        )
            .into_response(),
    }
}

async fn handle_api_recover(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Response {
    if !check_admin_token(&headers, &state) {
        return unauthorized();
    }
    let res = state.engine.unrest(UnrestRequest {
        node_key: normalize_node_key(&id),
        model_scope: None,
        permanent_only: false,
        clear_ban: true,
        credential_replaced: true,
    });
    Json(res).into_response()
}

#[derive(Deserialize)]
struct ToggleBody {
    schedulable: bool,
}

async fn handle_api_toggle(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(body): Json<ToggleBody>,
) -> Response {
    if !check_admin_token(&headers, &state) {
        return unauthorized();
    }
    let node_key = normalize_node_key(&id);
    state.hub.toggle_node_schedulable(&node_key, body.schedulable);
    Json(json!({"ok": true, "node_key": node_key, "schedulable": body.schedulable})).into_response()
}

#[derive(Deserialize)]
struct NodeConfigPatch {
    weight_tier: Option<u16>,
    sub_weight: Option<u32>,
    max_concurrency: Option<u32>,
    enabled: Option<bool>,
    pool_id: Option<String>,
}

async fn handle_api_node_config(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(body): Json<NodeConfigPatch>,
) -> Response {
    if !check_admin_token(&headers, &state) {
        return unauthorized();
    }
    let node_key = normalize_node_key(&id);
    let ok = state.hub.update_node_config(
        &node_key,
        body.weight_tier,
        body.sub_weight,
        body.max_concurrency,
        body.enabled,
        body.pool_id,
    );
    if !ok {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({"error": {"message": "节点不存在"}})),
        )
            .into_response();
    }
    Json(json!({"ok": true, "node_key": node_key, "config_version": state.hub.current_config_version()}))
        .into_response()
}

async fn handle_api_node_usage(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Response {
    if !check_admin_token(&headers, &state) {
        return unauthorized();
    }
    let node_key = normalize_node_key(&id);
    match state.hub.request_node_usage(&node_key, 25_000).await {
        Ok(report) => Json(report).into_response(),
        Err((code, msg)) => (
            StatusCode::from_u16(code).unwrap_or(StatusCode::BAD_GATEWAY),
            Json(json!({"error": {"message": msg}})),
        )
            .into_response(),
    }
}

async fn handle_api_close_session(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((id, session_id)): Path<(String, String)>,
) -> Response {
    if !check_admin_token(&headers, &state) {
        return unauthorized();
    }
    let node_key = normalize_node_key(&id);
    let sent = state.hub.close_session(&node_key, &session_id);
    Json(json!({"ok": sent, "node_key": node_key, "session_id": session_id})).into_response()
}

async fn handle_api_keys_list(State(state): State<AppState>, headers: HeaderMap) -> Response {
    if !check_admin_token(&headers, &state) {
        return unauthorized();
    }
    Json(json!({"ok": true, "keys": state.tenants.list()})).into_response()
}

async fn handle_api_keys_create(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(input): Json<CreateKeyInput>,
) -> Response {
    if !check_admin_token(&headers, &state) {
        return unauthorized();
    }
    let (key, secret) = state.tenants.create(input);
    if let Some(ref db) = state.db
        && let Some(rec) = state.tenants.get_record(&key.id)
    {
        let _ = db.upsert_tenant_key(&rec).await;
    } else {
        state.persist();
    }
    Json(json!({"ok": true, "key": key, "secret": secret})).into_response()
}

async fn handle_api_keys_patch(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(patch): Json<PatchKeyInput>,
) -> Response {
    if !check_admin_token(&headers, &state) {
        return unauthorized();
    }
    match state.tenants.patch(&id, patch) {
        Some(key) => {
            if let Some(ref db) = state.db
                && let Some(rec) = state.tenants.get_record(&key.id)
            {
                let _ = db.upsert_tenant_key(&rec).await;
            } else {
                state.persist();
            }
            Json(json!({"ok": true, "key": key})).into_response()
        }
        None => (
            StatusCode::NOT_FOUND,
            Json(json!({"error": {"message": "API Key 不存在"}})),
        )
            .into_response(),
    }
}

async fn handle_api_keys_delete(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Response {
    if !check_admin_token(&headers, &state) {
        return unauthorized();
    }
    match state.tenants.delete(&id) {
        Ok(true) => {
            if let Some(ref db) = state.db {
                let _ = db.delete_tenant_key(&id).await;
            } else {
                state.persist();
            }
            Json(json!({"ok": true})).into_response()
        }
        Ok(false) => (
            StatusCode::NOT_FOUND,
            Json(json!({"error": {"message": "API Key 不存在"}})),
        )
            .into_response(),
        Err(msg) => (
            StatusCode::BAD_REQUEST,
            Json(json!({"error": {"message": msg}})),
        )
            .into_response(),
    }
}

async fn handle_api_risk_get(State(state): State<AppState>, headers: HeaderMap) -> Response {
    if !check_admin_token(&headers, &state) {
        return unauthorized();
    }
    Json(json!({
        "ok": true,
        "policy": state.risk.policy().to_view(),
        "bans": state.risk.list_bans(),
        "summary": state.risk.summary(),
        "blocked_logs": state.risk.blocked_logs(200),
    }))
    .into_response()
}

async fn handle_api_risk_policy_set(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(next): Json<RiskPolicy>,
) -> Response {
    if !check_admin_token(&headers, &state) {
        return unauthorized();
    }
    let saved = state.risk.update_policy(next);
    if let Some(ref db) = state.db
        && let Ok(val) = serde_json::to_value(&saved)
    {
        let _ = db.save_setting("risk_policy", &val).await;
    } else {
        state.persist();
    }
    Json(json!({"ok": true, "policy": saved.to_view()})).into_response()
}

#[derive(Deserialize)]
struct BanAddBody {
    target: String,
    reason: Option<String>,
    category: Option<String>,
    duration_minutes: Option<u64>,
}

async fn handle_api_risk_ban_add(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<BanAddBody>,
) -> Response {
    if !check_admin_token(&headers, &state) {
        return unauthorized();
    }
    let target = body.target.trim().to_owned();
    if target.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({"error": {"message": "target 不能为空（格式 key:<id> 或 session:<id>）"}})),
        )
            .into_response();
    }
    let rec = state.risk.add_ban(
        target,
        body.reason.unwrap_or_else(|| "管理员手动封禁".to_owned()),
        body.category.unwrap_or_else(|| "manual".to_owned()),
        body.duration_minutes.unwrap_or(60),
    );
    if let Some(ref db) = state.db {
        let _ = db.upsert_ban(&rec).await;
    } else {
        state.persist();
    }
    Json(json!({"ok": true, "ban": rec})).into_response()
}

#[derive(Deserialize)]
struct BanDeleteQuery {
    target: String,
}

async fn handle_api_risk_ban_delete(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<BanDeleteQuery>,
) -> Response {
    if !check_admin_token(&headers, &state) {
        return unauthorized();
    }
    let ok = state.risk.remove_ban(q.target.trim());
    if let Some(ref db) = state.db {
        let _ = db.delete_ban(q.target.trim()).await;
    } else {
        state.persist();
    }
    Json(json!({"ok": ok})).into_response()
}

#[derive(Deserialize)]
struct RiskTestBody {
    text: String,
    include_ai: Option<bool>,
}

async fn handle_api_risk_test(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<RiskTestBody>,
) -> Response {
    if !check_admin_token(&headers, &state) {
        return unauthorized();
    }
    let hit = state.risk.test_text(&body.text);
    let ai = if body.include_ai.unwrap_or(false) {
        Some(state.risk.check_ai_moderation(&body.text, true).await)
    } else {
        None
    };
    let ai_blocked = ai.as_ref().is_some_and(|a| a.blocked);
    Json(json!({
        "ok": true,
        "blocked": hit.is_some() || ai_blocked,
        "hit": hit,
        "ai": ai,
    }))
    .into_response()
}

fn risk_error_response(rej: crate::risk_guard::RiskRejection) -> Response {
    let status = StatusCode::from_u16(rej.http_status).unwrap_or(StatusCode::BAD_REQUEST);
    let mut resp = (
        status,
        Json(json!({
            "type": "error",
            "error": {
                "type": rej.code,
                "code": rej.code,
                "category": rej.category,
                "rule_id": rej.rule_id,
                "message": rej.message,
            }
        })),
    )
        .into_response();
    if rej.no_retry {
        resp.headers_mut()
            .insert("x-should-retry", "false".parse().unwrap());
    }
    if let Some(sec) = rej.retry_after_sec
        && let Ok(hv) = sec.to_string().parse()
    {
        resp.headers_mut().insert(header::RETRY_AFTER, hv);
    }
    resp
}

fn model_to_anthropic_json(m: &ClusterModelInfo, pricing: &PricingStore) -> Value {
    let p = pricing.price_for(&m.id);
    json!({
        "type": "model",
        "object": "model",
        "owned_by": "anthropic",
        "id": m.id,
        "display_name": m.display_name,
        "created_at": m.created_at,
        "description": m.description,
        "aliases": m.aliases,
        "supports_effort": m.supports_effort,
        "supported_effort_levels": m.supported_effort_levels,
        "supports_adaptive_thinking": m.supports_adaptive_thinking,
        "supports_fast_mode": m.supports_fast_mode,
        "supports_auto_mode": m.supports_auto_mode,
        "nodes": m.nodes,
        "pricing": p,
    })
}

#[derive(Deserialize)]
struct ModelsListQuery {
    after_id: Option<String>,
    before_id: Option<String>,
    limit: Option<usize>,
}

async fn handle_anthropic_models_list(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<ModelsListQuery>,
) -> Response {
    if state.tenants.authenticate(extract_api_key_raw(&headers)).is_none() {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({"type": "error", "error": {"type": "authentication_error", "message": "invalid or disabled api key"}})),
        )
            .into_response();
    }
    let all = state.hub.list_models();
    let limit = q.limit.unwrap_or(100).clamp(1, 1000);

    let mut slice: Vec<ClusterModelInfo> = all;
    if let Some(after) = q.after_id.as_deref().filter(|s| !s.is_empty())
        && let Some(pos) = slice.iter().position(|m| m.id == after)
    {
        slice = slice.into_iter().skip(pos + 1).collect();
    }
    if let Some(before) = q.before_id.as_deref().filter(|s| !s.is_empty())
        && let Some(pos) = slice.iter().position(|m| m.id == before)
    {
        slice.truncate(pos);
    }
    let has_more = slice.len() > limit;
    slice.truncate(limit);
    let first_id = slice.first().map(|m| m.id.clone());
    let last_id = slice.last().map(|m| m.id.clone());
    let data: Vec<Value> = slice
        .iter()
        .map(|m| model_to_anthropic_json(m, &state.pricing))
        .collect();

    Json(json!({
        "object": "list",
        "data": data,
        "has_more": has_more,
        "first_id": first_id,
        "last_id": last_id,
    }))
    .into_response()
}

async fn handle_anthropic_model_get(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(model_id): Path<String>,
) -> Response {
    if state.tenants.authenticate(extract_api_key_raw(&headers)).is_none() {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({"type": "error", "error": {"type": "authentication_error", "message": "invalid or disabled api key"}})),
        )
            .into_response();
    }
    match state.hub.find_model(&model_id) {
        Some(m) => Json(model_to_anthropic_json(&m, &state.pricing)).into_response(),
        None => (
            StatusCode::NOT_FOUND,
            Json(json!({"type": "error", "error": {"type": "not_found_error", "message": format!("model not found: {model_id}")}})),
        )
            .into_response(),
    }
}

async fn handle_api_models_list(State(state): State<AppState>, headers: HeaderMap) -> Response {
    if !check_admin_token(&headers, &state) {
        return unauthorized();
    }
    let models = state.hub.list_models();
    let enriched: Vec<Value> = models
        .iter()
        .map(|m| model_to_anthropic_json(m, &state.pricing))
        .collect();
    Json(json!({
        "ok": true,
        "models": enriched,
    }))
    .into_response()
}

async fn handle_api_models_upsert(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(info): Json<ClusterModelInfo>,
) -> Response {
    if !check_admin_token(&headers, &state) {
        return unauthorized();
    }
    if info.id.trim().is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({"error": {"message": "模型 ID 不能为空"}})),
        )
            .into_response();
    }
    let saved = state.hub.upsert_model(info);
    if let Some(ref db) = state.db {
        let _ = db.replace_models(&state.hub.list_models()).await;
    }
    Json(json!({
        "ok": true,
        "model": model_to_anthropic_json(&saved, &state.pricing),
    }))
    .into_response()
}

async fn handle_api_models_delete(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Response {
    if !check_admin_token(&headers, &state) {
        return unauthorized();
    }
    let ok = state.hub.delete_model(&id);
    if ok && let Some(ref db) = state.db {
        let _ = db.replace_models(&state.hub.list_models()).await;
    }
    Json(json!({"ok": ok})).into_response()
}

async fn handle_api_models_reset(State(state): State<AppState>, headers: HeaderMap) -> Response {
    if !check_admin_token(&headers, &state) {
        return unauthorized();
    }
    let models = state.hub.reset_models_to_default();
    if let Some(ref db) = state.db {
        let _ = db.replace_models(&models).await;
    }
    let enriched: Vec<Value> = models
        .iter()
        .map(|m| model_to_anthropic_json(m, &state.pricing))
        .collect();
    Json(json!({
        "ok": true,
        "models": enriched,
    }))
    .into_response()
}

async fn handle_api_pools_list(State(state): State<AppState>, headers: HeaderMap) -> Response {
    if !check_admin_token(&headers, &state) {
        return unauthorized();
    }
    Json(json!({
        "ok": true,
        "default_pool_id": state.hub.default_pool_id(),
        "pools": state.hub.list_pools(),
    }))
    .into_response()
}

async fn handle_api_pools_upsert(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(mut def): Json<PoolDefinition>,
) -> Response {
    if !check_admin_token(&headers, &state) {
        return unauthorized();
    }
    def.id = def.id.trim().to_owned();
    if def.id.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({"error": {"message": "号池 ID 不能为空"}})),
        )
            .into_response();
    }
    if def.name.trim().is_empty() {
        def.name = def.id.clone();
    }
    let saved = state.hub.upsert_pool(def);
    if let Some(ref db) = state.db {
        let _ = db.upsert_pool(&saved).await;
    }
    Json(json!({"ok": true, "pool": saved})).into_response()
}

async fn handle_api_pools_delete(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Response {
    if !check_admin_token(&headers, &state) {
        return unauthorized();
    }
    match state.hub.delete_pool(&id) {
        Ok(true) => {
            if let Some(ref db) = state.db {
                let _ = db.delete_pool(&id).await;
            }
            Json(json!({"ok": true})).into_response()
        }
        Ok(false) => (
            StatusCode::NOT_FOUND,
            Json(json!({"error": {"message": "号池不存在"}})),
        )
            .into_response(),
        Err(msg) => (
            StatusCode::BAD_REQUEST,
            Json(json!({"error": {"message": msg}})),
        )
            .into_response(),
    }
}

#[derive(Deserialize)]
struct UsageQuery {
    range: Option<String>,
}

async fn handle_api_usage(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<UsageQuery>,
) -> Response {
    if !check_admin_token(&headers, &state) {
        return unauthorized();
    }
    let range = q.range.as_deref().unwrap_or("today");
    if let Some(ref db) = state.db {
        match db.usage_report_range(range).await {
            Ok(report) => return Json(json!({"ok": true, "usage": report})).into_response(),
            Err(e) => {
                return (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(json!({"error": {"message": e}})),
                )
                    .into_response();
            }
        }
    }
    let sum = state.telemetry.summary();
    Json(json!({
        "ok": true,
        "usage": {
            "range": range,
            "total_requests": sum.total_requests,
            "total_ok": sum.total_ok,
            "total_errors": sum.total_errors,
            "total_input_tokens": sum.total_input_tokens,
            "total_output_tokens": sum.total_output_tokens,
            "total_cache_read_tokens": sum.total_cache_read_tokens,
            "total_cache_create_tokens": sum.total_cache_create_tokens,
            "total_cache_create_1h_tokens": 0,
            "total_cost_usd": sum.total_cost_usd,
            "avg_duration_ms": 0,
            "rpm_1m": 0,
            "today_requests": sum.total_requests,
            "today_cost_usd": sum.total_cost_usd,
            "yesterday_requests": 0,
            "yesterday_cost_usd": 0.0,
            "req_delta_pct": 0.0,
            "cost_delta_pct": 0.0,
            "active_sessions": [],
            "series": [],
            "by_model": [],
            "by_key": [],
            "by_node": [],
        }
    }))
    .into_response()
}

async fn handle_api_settings_get(State(state): State<AppState>, headers: HeaderMap) -> Response {
    if !check_admin_token(&headers, &state) {
        return unauthorized();
    }
    Json(json!({
        "ok": true,
        "general": state.general_settings.read().clone(),
        "pricing": state.pricing.effective_table(),
        "pricing_overrides": state.pricing.overrides(),
        "pricing_synced": state.pricing.synced(),
        "pricing_sync_meta": state.pricing.sync_meta(),
        "default_sync_url": DEFAULT_SYNC_URL,
        "db_backend": if state.db.is_some() { "postgres" } else { "json" },
        "default_pool_id": state.hub.default_pool_id(),
    }))
    .into_response()
}

#[derive(Deserialize)]
struct SettingsPatchBody {
    general: Option<GeneralSettingsPatch>,
    pricing_overrides: Option<BTreeMap<String, ModelPrice>>,
}

#[derive(Deserialize)]
struct GeneralSettingsPatch {
    site_name: Option<String>,
    default_model: Option<String>,
    log_retention_days: Option<u32>,
    aux_haiku_pool_id: Option<String>,
}

async fn handle_api_settings_set(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<SettingsPatchBody>,
) -> Response {
    if !check_admin_token(&headers, &state) {
        return unauthorized();
    }
    if let Some(g) = body.general {
        let updated = {
            let mut cur = state.general_settings.write();
            if let Some(name) = g.site_name.map(|s| s.trim().to_owned()).filter(|s| !s.is_empty()) {
                cur.site_name = name;
            }
            if let Some(dm) = g.default_model.map(|s| s.trim().to_owned()).filter(|s| !s.is_empty()) {
                cur.default_model = dm;
            }
            if let Some(days) = g.log_retention_days {
                cur.log_retention_days = days.clamp(1, 365);
            }
            if let Some(aux_pool) = g.aux_haiku_pool_id {
                cur.aux_haiku_pool_id = aux_pool.trim().to_owned();
            }
            cur.clone()
        };
        if let Some(ref db) = state.db
            && let Ok(val) = serde_json::to_value(&updated)
        {
            let _ = db.save_setting("general_settings", &val).await;
        }
    }
    if let Some(ov) = body.pricing_overrides {
        let cleaned: BTreeMap<String, ModelPrice> = ov
            .into_iter()
            .filter_map(|(k, v)| {
                let kk = k.trim().to_lowercase();
                (!kk.is_empty()).then_some((kk, v))
            })
            .collect();
        state.pricing.set_overrides(cleaned.clone());
        if let Some(ref db) = state.db
            && let Ok(val) = serde_json::to_value(&cleaned)
        {
            let _ = db.save_setting("model_pricing", &val).await;
        }
    }
    handle_api_settings_get(State(state), headers).await
}

async fn handle_api_settings_purge_logs(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Response {
    if !check_admin_token(&headers, &state) {
        return unauthorized();
    }
    let days = state.general_settings.read().log_retention_days;
    if let Some(ref db) = state.db {
        match db.purge_old_logs(days).await {
            Ok(deleted) => return Json(json!({"ok": true, "deleted": deleted, "retention_days": days})).into_response(),
            Err(e) => {
                return (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(json!({"error": {"message": e}})),
                )
                    .into_response();
            }
        }
    }
    Json(json!({"ok": true, "deleted": 0, "retention_days": days})).into_response()
}

#[derive(Deserialize)]
struct PricingSyncBody {
    url: Option<String>,
    proxy_url: Option<String>,
}

async fn handle_api_pricing_preview(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<PricingSyncBody>,
) -> Response {
    if !check_admin_token(&headers, &state) {
        return unauthorized();
    }
    let prev_meta = state.pricing.sync_meta();
    let pref_url = body.url.as_deref().map(str::trim).filter(|s| !s.is_empty());
    let proxy = body
        .proxy_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| (!prev_meta.proxy_url.is_empty()).then_some(prev_meta.proxy_url.as_str()));

    match fetch_remote_litellm_pricing(pref_url, proxy).await {
        Ok((parsed, used_url)) => {
            let preview = state.pricing.preview_diff(&parsed, used_url);
            Json(json!({ "ok": true, "preview": preview })).into_response()
        }
        Err(msg) => (
            StatusCode::BAD_GATEWAY,
            Json(json!({"error": {"message": format!("远端拉取失败：{msg}")}})),
        )
            .into_response(),
    }
}

async fn handle_api_pricing_preview_import(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<PricingImportBody>,
) -> Response {
    if !check_admin_token(&headers, &state) {
        return unauthorized();
    }
    let parsed = parse_litellm_pricing_json(&body.json);
    if parsed.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({"error": {"message": "未从导入 JSON 中解析到 claude-* 计费条目"}})),
        )
            .into_response();
    }
    let src = body.source.unwrap_or_else(|| "manual-json-import".to_owned());
    let preview = state.pricing.preview_diff(&parsed, src);
    Json(json!({ "ok": true, "preview": preview })).into_response()
}

#[derive(Deserialize)]
struct PricingApplyBody {
    entries: BTreeMap<String, ModelPrice>,
    source_used: Option<String>,
    sync_url: Option<String>,
    proxy_url: Option<String>,
    clear_matching_overrides: Option<bool>,
}

async fn handle_api_pricing_apply(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<PricingApplyBody>,
) -> Response {
    if !check_admin_token(&headers, &state) {
        return unauthorized();
    }
    if body.entries.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({"error": {"message": "未选择任何需要应用的模型单价"}})),
        )
            .into_response();
    }
    let applied_count = body.entries.len();
    let prev = state.pricing.sync_meta();
    let meta = PricingSyncMeta {
        sync_url: body
            .sync_url
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| {
                if prev.sync_url.is_empty() {
                    DEFAULT_SYNC_URL.to_owned()
                } else {
                    prev.sync_url.clone()
                }
            }),
        proxy_url: body
            .proxy_url
            .map(|s| s.trim().to_owned())
            .unwrap_or_else(|| prev.proxy_url.clone()),
        source_used: body
            .source_used
            .unwrap_or_else(|| "selected-sync".to_owned()),
        last_synced_at_ms: Some(crate::hub::now_ms()),
        synced_count: prev.synced_count.max(applied_count),
    };
    let (synced_snap, overrides_snap) = state.pricing.merge_synced(
        body.entries,
        meta.clone(),
        body.clear_matching_overrides.unwrap_or(false),
    );
    let final_meta = PricingSyncMeta {
        synced_count: synced_snap.len(),
        ..meta
    };
    state.pricing.set_synced(synced_snap.clone(), final_meta.clone());
    if let Some(ref db) = state.db {
        if let Ok(v) = serde_json::to_value(&synced_snap) {
            let _ = db.save_setting("pricing_synced", &v).await;
        }
        if let Ok(v) = serde_json::to_value(&final_meta) {
            let _ = db.save_setting("pricing_sync_meta", &v).await;
        }
        if body.clear_matching_overrides.unwrap_or(false)
            && let Ok(v) = serde_json::to_value(&overrides_snap)
        {
            let _ = db.save_setting("model_pricing", &v).await;
        }
    }
    Json(json!({
        "ok": true,
        "applied_count": applied_count,
        "meta": final_meta,
        "pricing": state.pricing.effective_table(),
    }))
    .into_response()
}

async fn handle_api_pricing_sync(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<PricingSyncBody>,
) -> Response {
    if !check_admin_token(&headers, &state) {
        return unauthorized();
    }
    let prev_meta = state.pricing.sync_meta();
    let pref_url = body
        .url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let proxy = body
        .proxy_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| (!prev_meta.proxy_url.is_empty()).then_some(prev_meta.proxy_url.as_str()));

    match fetch_remote_litellm_pricing(pref_url, proxy).await {
        Ok((parsed, used_url)) => {
            let count = parsed.len();
            let meta = PricingSyncMeta {
                sync_url: pref_url.unwrap_or(DEFAULT_SYNC_URL).to_owned(),
                proxy_url: proxy.unwrap_or("").to_owned(),
                source_used: used_url.clone(),
                last_synced_at_ms: Some(crate::hub::now_ms()),
                synced_count: count,
            };
            state.pricing.set_synced(parsed.clone(), meta.clone());
            if let Some(ref db) = state.db {
                if let Ok(v) = serde_json::to_value(&parsed) {
                    let _ = db.save_setting("pricing_synced", &v).await;
                }
                if let Ok(v) = serde_json::to_value(&meta) {
                    let _ = db.save_setting("pricing_sync_meta", &v).await;
                }
            }
            Json(json!({
                "ok": true,
                "synced_count": count,
                "source_used": used_url,
                "meta": meta,
                "pricing": state.pricing.effective_table(),
            }))
            .into_response()
        }
        Err(msg) => (
            StatusCode::BAD_GATEWAY,
            Json(json!({"error": {"message": format!("远端同步失败：{msg}")}})),
        )
            .into_response(),
    }
}

#[derive(Deserialize)]
struct PricingImportBody {
    json: Value,
    source: Option<String>,
}

async fn handle_api_pricing_import(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<PricingImportBody>,
) -> Response {
    if !check_admin_token(&headers, &state) {
        return unauthorized();
    }
    let parsed = parse_litellm_pricing_json(&body.json);
    if parsed.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({"error": {"message": "未从导入 JSON 中解析到 claude-* 计费条目"}})),
        )
            .into_response();
    }
    let count = parsed.len();
    let prev = state.pricing.sync_meta();
    let meta = PricingSyncMeta {
        sync_url: if prev.sync_url.is_empty() { DEFAULT_SYNC_URL.to_owned() } else { prev.sync_url },
        proxy_url: prev.proxy_url,
        source_used: body.source.unwrap_or_else(|| "manual-json-import".to_owned()),
        last_synced_at_ms: Some(crate::hub::now_ms()),
        synced_count: count,
    };
    state.pricing.set_synced(parsed.clone(), meta.clone());
    if let Some(ref db) = state.db {
        if let Ok(v) = serde_json::to_value(&parsed) {
            let _ = db.save_setting("pricing_synced", &v).await;
        }
        if let Ok(v) = serde_json::to_value(&meta) {
            let _ = db.save_setting("pricing_sync_meta", &v).await;
        }
    }
    Json(json!({
        "ok": true,
        "synced_count": count,
        "meta": meta,
        "pricing": state.pricing.effective_table(),
    }))
    .into_response()
}

fn extract_user_review_text(body: &Value, fallback_prompt: &str) -> String {
    let mut parts: Vec<String> = Vec::new();
    if let Some(msgs) = body.get("messages").and_then(Value::as_array) {
        for m in msgs {
            if m.get("role").and_then(Value::as_str) != Some("user") {
                continue;
            }
            match m.get("content") {
                Some(Value::String(s)) if !s.trim().is_empty() => parts.push(s.clone()),
                Some(Value::Array(blocks)) => {
                    for b in blocks {
                        if b.get("type").and_then(Value::as_str) == Some("text")
                            && let Some(t) = b.get("text").and_then(Value::as_str)
                            && !t.trim().is_empty()
                        {
                            parts.push(t.to_owned());
                        }
                    }
                }
                _ => {}
            }
        }
    }
    if parts.is_empty() {
        fallback_prompt.to_owned()
    } else {
        parts.join("\n")
    }
}

async fn handle_openai_chat_completions(
    State(state): State<AppState>,
    headers: HeaderMap,
    raw: Bytes,
) -> Response {
    let Some(tenant) = state.tenants.authenticate(extract_api_key_raw(&headers)) else {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({"error": {"message": "invalid or disabled api key", "type": "authentication_error"}})),
        )
            .into_response();
    };
    let body_bytes = raw.len();
    let Ok(body) = serde_json::from_slice::<Value>(&raw) else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({"error": {"message": "invalid json body", "type": "invalid_request_error"}})),
        )
            .into_response();
    };

    let (system_text, messages, prompt) = openai_to_anthropic_messages(&body);
    if messages.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({"error": {"message": "messages required", "type": "invalid_request_error"}})),
        )
            .into_response();
    }
    let converted_tools = openai_tools_to_anthropic(&body);
    let has_tools = converted_tools.is_some();
    let pseudo_body = json!({ "messages": messages });
    let trailing_tool_results = extract_trailing_tool_results(&pseudo_body);
    let is_resume_tools = !trailing_tool_results.is_empty();
    let model_hint = body.get("model").and_then(Value::as_str);
    let session_id = extract_session_id(
        &headers,
        &body,
        &trailing_tool_results,
        &state.hub,
        model_hint,
        system_text.as_deref(),
    );
    let review_text = extract_user_review_text(&pseudo_body, &prompt);

    let conc_guard = match state.risk.preflight(&tenant, &session_id, &review_text, body_bytes) {
        Ok(g) => g,
        Err(rej) => {
            state.tenants.record_blocked(&tenant.id);
            return risk_error_response(rej);
        }
    };
    let route = match state.risk.run_ai_gate_on_turn(&tenant, &session_id, &review_text).await {
        Ok(r) => r,
        Err(rej) => {
            drop(conc_guard);
            state.tenants.record_blocked(&tenant.id);
            return risk_error_response(rej);
        }
    };

    let mut pool_id = tenant.pool_id.clone();
    let mut allowed_pool_ids = vec![tenant.pool_id.clone()];
    if let Some(ref rp) = route.pool_id
        && !rp.is_empty()
    {
        pool_id = rp.clone();
        allowed_pool_ids = vec![rp.clone()];
    }
    let default_model = state.general_settings.read().default_model.clone();
    let model = route
        .model
        .or_else(|| body.get("model").and_then(Value::as_str).filter(|s| !s.trim().is_empty()).map(str::to_owned))
        .unwrap_or(default_model);
    let stream = body.get("stream").and_then(Value::as_bool).unwrap_or(false);
    let system_mode = system_text.as_ref().map(|_| "custom".to_owned());

    let turn_req = TurnRequest {
        session_id,
        machine_id: headers.get("x-machine-id").and_then(|v| v.to_str().ok()).map(str::to_owned),
        key_id: Some(tenant.id.clone()),
        key_label: Some(tenant.label.clone()),
        protocol: "openai".to_owned(),
        pool_id,
        allowed_pool_ids,
        model,
        system: system_text,
        messages: Some(Value::Array(messages)),
        prompt,
        max_tokens: body.get("max_tokens").or_else(|| body.get("max_completion_tokens")).and_then(Value::as_u64),
        stream,
        enable_tools: Some(has_tools || is_resume_tools),
        tool_mode: (has_tools || is_resume_tools).then(|| "remote".to_owned()),
        system_mode,
        tools: converted_tools,
        allowed_tools: None,
        permission_mode: None,
        tool_results: is_resume_tools.then(|| Value::Array(trailing_tool_results)),
        is_resume_tools,
    };

    dispatch_openai_chat_completions(state, turn_req, stream, conc_guard).await
}

async fn handle_api_models_refresh(State(state): State<AppState>, headers: HeaderMap) -> Response {
    if !check_admin_token(&headers, &state) {
        return unauthorized();
    }
    // Custom catalog mode: return our enriched catalog immediately (with pricing!).
    let models = state.hub.list_models();
    let enriched: Vec<Value> = models
        .iter()
        .map(|m| model_to_anthropic_json(m, &state.pricing))
        .collect();
    Json(json!({
        "ok": true,
        "requested_nodes": state.hub.online_count(),
        "models": enriched,
    }))
    .into_response()
}

async fn handle_api_chat_test(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if !check_admin_token(&headers, &state) {
        return unauthorized();
    }
    handle_turn_dispatch(state, headers, body, false, None, 0).await
}

async fn handle_anthropic_messages(
    State(state): State<AppState>,
    headers: HeaderMap,
    raw: Bytes,
) -> Response {
    let Some(tenant) = state.tenants.authenticate(extract_api_key_raw(&headers)) else {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({"type": "error", "error": {"type": "authentication_error", "message": "invalid or disabled api key"}})),
        )
            .into_response();
    };
    let body_bytes = raw.len();
    let Ok(body) = serde_json::from_slice::<Value>(&raw) else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({"type": "error", "error": {"type": "invalid_request_error", "message": "invalid json body"}})),
        )
            .into_response();
    };
    handle_turn_dispatch(state, headers, body, true, Some(tenant), body_bytes).await
}

async fn handle_chat_turns(
    State(state): State<AppState>,
    headers: HeaderMap,
    raw: Bytes,
) -> Response {
    let Some(tenant) = state.tenants.authenticate(extract_api_key_raw(&headers)) else {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({"type": "error", "error": {"type": "authentication_error", "message": "invalid or disabled api key"}})),
        )
            .into_response();
    };
    let body_bytes = raw.len();
    let Ok(body) = serde_json::from_slice::<Value>(&raw) else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({"type": "error", "error": {"type": "invalid_request_error", "message": "invalid json body"}})),
        )
            .into_response();
    };
    handle_turn_dispatch(state, headers, body, false, Some(tenant), body_bytes).await
}

async fn handle_turn_dispatch(
    state: AppState,
    headers: HeaderMap,
    body: Value,
    anthropic_fmt: bool,
    tenant: Option<TenantKeyRecord>,
    body_bytes: usize,
) -> Response {
    let prompt = extract_prompt(&body);
    let has_messages = body
        .get("messages")
        .and_then(Value::as_array)
        .is_some_and(|a| !a.is_empty());
    if prompt.is_empty() && !has_messages {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({"type": "error", "error": {"type": "invalid_request_error", "message": "prompt or messages required"}})),
        )
            .into_response();
    }

    let trailing_tool_results = extract_trailing_tool_results(&body);
    let is_resume_tools = !trailing_tool_results.is_empty();
    let has_remote_tool_schemas = body
        .get("tools")
        .and_then(Value::as_array)
        .is_some_and(|arr| arr.iter().any(Value::is_object));
    let explicit_tool_mode = body
        .get("tool_mode")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let tool_mode = explicit_tool_mode.or_else(|| {
        if has_remote_tool_schemas || is_resume_tools {
            Some("remote".to_owned())
        } else {
            None
        }
    });

    let system_text = extract_system_text(&body);
    let model_hint = body.get("model").and_then(Value::as_str);
    let session_id = extract_session_id(
        &headers,
        &body,
        &trailing_tool_results,
        &state.hub,
        model_hint,
        system_text.as_deref(),
    );

    // Defensive preflight gate: bans, content safety, duplicate flood, RPM limit, and RAII concurrency guard.
    let review_text = extract_user_review_text(&body, &prompt);
    let mut conc_guard: Option<ConcurrencyGuard> = None;
    let mut ai_route = crate::risk_guard::AiRouteDecision::default();
    if let Some(ref t) = tenant {
        match state.risk.preflight(t, &session_id, &review_text, body_bytes) {
            Ok(g) => {
                conc_guard = g;
            }
            Err(rej) => {
                state.tenants.record_blocked(&t.id);
                if rej.category == "banned" || matches!(rej.http_status, 400) {
                    state.persist();
                }
                return risk_error_response(rej);
            }
        }
        // Tier-3 JEV / AI decision model review (pure user messages only, never system prompt).
        match state.risk.run_ai_gate_on_turn(t, &session_id, &review_text).await {
            Ok(r) => ai_route = r,
            Err(rej) => {
                drop(conc_guard);
                state.tenants.record_blocked(&t.id);
                if matches!(rej.http_status, 400) {
                    state.persist();
                }
                return risk_error_response(rej);
            }
        }
    }

    let machine_id = body
        .get("machine_id")
        .and_then(Value::as_str)
        .or_else(|| headers.get("x-machine-id").and_then(|v| v.to_str().ok()))
        .map(str::to_owned);
    let mut pool_id = body
        .get("pool_id")
        .and_then(Value::as_str)
        .or_else(|| tenant.as_ref().map(|t| t.pool_id.as_str()))
        .unwrap_or(state.hub.default_pool_id())
        .to_owned();
    let mut allowed_pool_ids = vec![pool_id.clone()];
    if let Some(ref rp) = ai_route.pool_id
        && !rp.is_empty()
    {
        pool_id = rp.clone();
        allowed_pool_ids = vec![rp.clone()];
    }
    let configured_default = state.general_settings.read().default_model.clone();
    let fallback_default = if configured_default.is_empty() {
        state.hub.default_model()
    } else {
        configured_default
    };
    let model = ai_route
        .model
        .or_else(|| {
            body.get("model")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .map(str::to_owned)
        })
        .unwrap_or(fallback_default);
    // Optional split for high-frequency `haiku` background calls.
    // Disabled (no-op) when `aux_haiku_pool_id` is empty.
    let aux_haiku_pool = state
        .general_settings
        .read()
        .aux_haiku_pool_id
        .trim()
        .to_owned();
    if !aux_haiku_pool.is_empty()
        && ai_route.pool_id.is_none()
        && model.to_ascii_lowercase().contains("haiku")
    {
        pool_id = aux_haiku_pool.clone();
        allowed_pool_ids = vec![aux_haiku_pool];
    }
    let stream = body.get("stream").and_then(Value::as_bool).unwrap_or(false);

    let system_mode = body
        .get("system_mode")
        .and_then(Value::as_str)
        .map(str::to_owned)
        .or_else(|| {
            if anthropic_fmt && system_text.is_some() {
                Some("custom".to_owned())
            } else {
                None
            }
        });

    let turn_req = TurnRequest {
        session_id: session_id.clone(),
        machine_id,
        key_id: tenant.as_ref().map(|t| t.id.clone()),
        key_label: tenant.as_ref().map(|t| t.label.clone()),
        protocol: if tenant.is_none() {
            "playground".to_owned()
        } else {
            "anthropic".to_owned()
        },
        pool_id,
        allowed_pool_ids,
        model: model.clone(),
        system: system_text,
        messages: body.get("messages").cloned(),
        prompt,
        max_tokens: body.get("max_tokens").and_then(Value::as_u64),
        stream,
        enable_tools: body.get("enable_tools").and_then(Value::as_bool),
        tool_mode,
        system_mode,
        tools: body.get("tools").cloned(),
        allowed_tools: body.get("allowed_tools").cloned(),
        permission_mode: body
            .get("permission_mode")
            .and_then(Value::as_str)
            .map(str::to_owned),
        tool_results: is_resume_tools.then(|| Value::Array(trailing_tool_results)),
        is_resume_tools,
    };

    let (tx, mut rx) = mpsc::unbounded_channel();
    tokio::spawn(execute_turn(
        Arc::clone(&state.engine),
        state.hub.clone(),
        state.telemetry.clone(),
        state.pricing.clone(),
        state.controller_epoch.clone(),
        state.max_switch_attempts,
        turn_req,
        tx,
    ));

    let msg_id = format!("msg_{}", &Uuid::new_v4().simple().to_string()[..24]);

    if !stream {
        let _hold_conc = conc_guard;
        let mut text = String::new();
        let mut tool_uses: Vec<Value> = Vec::new();
        let mut tool_results: Vec<Value> = Vec::new();
        while let Some(ev) = rx.recv().await {
            match ev {
                StreamOut::Delta { text: chunk } => text.push_str(&chunk),
                StreamOut::ToolUse { id, name, input } => {
                    tool_uses.push(json!({"type": "tool_use", "id": id, "name": name, "input": input}));
                }
                StreamOut::ToolResult { tool_use_id, is_error, content } => {
                    tool_results.push(json!({"tool_use_id": tool_use_id, "is_error": is_error, "content": content}));
                }
                StreamOut::Done {
                    session_id,
                    cli_session_uuid,
                    node_key,
                    stop_reason,
                    usage,
                    ttft_ms,
                    attempts,
                    stood_in,
                } => {
                    if anthropic_fmt {
                        let mut content: Vec<Value> = Vec::new();
                        if !text.is_empty() || tool_uses.is_empty() {
                            content.push(json!({"type": "text", "text": text}));
                        }
                        for tu in tool_uses {
                            content.push(tu);
                        }
                        let mut resp = Json(json!({
                            "id": msg_id,
                            "type": "message",
                            "role": "assistant",
                            "model": model,
                            "content": content,
                            "stop_reason": stop_reason,
                            "stop_sequence": null,
                            "usage": usage,
                        }))
                        .into_response();
                        if let Some(u) = cli_session_uuid
                            && let Ok(hv) = u.parse()
                        {
                            resp.headers_mut().insert("x-cli-session-uuid", hv);
                        }
                        return resp;
                    }
                    return Json(json!({
                        "session_id": session_id,
                        "cli_session_uuid": cli_session_uuid,
                        "node_key": node_key,
                        "text": text,
                        "tool_uses": tool_uses,
                        "tool_results": tool_results,
                        "stop_reason": stop_reason,
                        "usage": usage,
                        "ttft_ms": ttft_ms,
                        "attempts": attempts,
                        "stood_in": stood_in,
                    }))
                    .into_response();
                }
                StreamOut::Error {
                    http_status,
                    code,
                    message,
                    ..
                } => {
                    let st = StatusCode::from_u16(http_status).unwrap_or(StatusCode::BAD_GATEWAY);
                    return (
                        st,
                        Json(json!({"type": "error", "error": {"type": code, "message": message}})),
                    )
                        .into_response();
                }
                StreamOut::Meta(_) | StreamOut::Thinking { .. } => {}
            }
        }
        return (
            StatusCode::BAD_GATEWAY,
            Json(json!({"type": "error", "error": {"type": "stream_closed", "message": "upstream closed"}})),
        )
            .into_response();
    }

    let first = rx.recv().await;
    let first_err = match &first {
        Some(StreamOut::Error {
            http_status,
            code,
            message,
            committed: false,
        }) => Some((*http_status, code.clone(), message.clone())),
        None => Some((502, "stream_closed".to_owned(), "upstream closed".to_owned())),
        _ => None,
    };
    if let Some((st, code, msg)) = first_err {
        return (
            StatusCode::from_u16(st).unwrap_or(StatusCode::BAD_GATEWAY),
            Json(json!({"type": "error", "error": {"type": code, "message": msg}})),
        )
            .into_response();
    }

    let sse_stream = build_sse_stream(first, rx, anthropic_fmt, msg_id, model, session_id, conc_guard);
    Sse::new(sse_stream)
        .keep_alive(KeepAlive::default())
        .into_response()
}

fn build_sse_stream(
    first: Option<StreamOut>,
    mut rx: mpsc::UnboundedReceiver<StreamOut>,
    anthropic_fmt: bool,
    msg_id: String,
    model: String,
    session_id: String,
    conc_guard: Option<ConcurrencyGuard>,
) -> impl Stream<Item = Result<Event, Infallible>> {
    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<Event>();
    tokio::spawn(async move {
        let _hold_conc = conc_guard;
        let mut block_open = false;
        if anthropic_fmt {
            let _ = out_tx.send(
                Event::default().event("message_start").data(
                    json!({
                        "type": "message_start",
                        "message": {
                            "id": msg_id,
                            "type": "message",
                            "role": "assistant",
                            "model": model,
                            "content": [],
                            "stop_reason": null,
                            "stop_sequence": null,
                            "usage": {"input_tokens": 0, "output_tokens": 0},
                        }
                    })
                    .to_string(),
                ),
            );
        }

        let mut next = first;
        let mut next_block_idx: usize = 0;
        let mut open_text_idx: Option<usize> = None;
        loop {
            let Some(ev) = next.take() else { break };
            let closed = match ev {
                StreamOut::Meta(payload) => {
                    if anthropic_fmt {
                        false
                    } else {
                        let mut data = payload;
                        if let Some(obj) = data.as_object_mut() {
                            obj.entry("session_id".to_owned())
                                .or_insert_with(|| json!(session_id));
                        }
                        out_tx
                            .send(Event::default().event("meta").data(data.to_string()))
                            .is_err()
                    }
                }
                StreamOut::Thinking { thinking } => {
                    if anthropic_fmt {
                        false
                    } else {
                        out_tx
                            .send(
                                Event::default()
                                    .event("thinking")
                                    .data(json!({"thinking": thinking, "session_id": session_id}).to_string()),
                            )
                            .is_err()
                    }
                }
                StreamOut::ToolUse { id, name, input } => {
                    if anthropic_fmt {
                        if let Some(ti) = open_text_idx.take() {
                            let _ = out_tx.send(
                                Event::default().event("content_block_stop").data(
                                    json!({"type": "content_block_stop", "index": ti}).to_string(),
                                ),
                            );
                        }
                        let idx = next_block_idx;
                        next_block_idx += 1;
                        let _ = out_tx.send(
                            Event::default().event("content_block_start").data(
                                json!({"type": "content_block_start", "index": idx, "content_block": {"type": "tool_use", "id": id, "name": name, "input": {}}})
                                    .to_string(),
                            ),
                        );
                        let _ = out_tx.send(
                            Event::default().event("content_block_delta").data(
                                json!({"type": "content_block_delta", "index": idx, "delta": {"type": "input_json_delta", "partial_json": input.to_string()}})
                                    .to_string(),
                            ),
                        );
                        out_tx
                            .send(
                                Event::default().event("content_block_stop").data(
                                    json!({"type": "content_block_stop", "index": idx}).to_string(),
                                ),
                            )
                            .is_err()
                    } else {
                        out_tx
                            .send(
                                Event::default()
                                    .event("tool_use")
                                    .data(json!({"id": id, "name": name, "input": input, "session_id": session_id}).to_string()),
                            )
                            .is_err()
                    }
                }
                StreamOut::ToolResult { tool_use_id, is_error, content } => {
                    if anthropic_fmt {
                        false
                    } else {
                        out_tx
                            .send(
                                Event::default()
                                    .event("tool_result")
                                    .data(json!({"tool_use_id": tool_use_id, "is_error": is_error, "content": content, "session_id": session_id}).to_string()),
                            )
                            .is_err()
                    }
                }
                StreamOut::Delta { text } => {
                    if anthropic_fmt {
                        let idx = match open_text_idx {
                            Some(i) => i,
                            None => {
                                let i = next_block_idx;
                                next_block_idx += 1;
                                open_text_idx = Some(i);
                                block_open = true;
                                let _ = out_tx.send(
                                    Event::default().event("content_block_start").data(
                                        json!({"type": "content_block_start", "index": i, "content_block": {"type": "text", "text": ""}})
                                            .to_string(),
                                    ),
                                );
                                i
                            }
                        };
                        out_tx
                            .send(
                                Event::default().event("content_block_delta").data(
                                    json!({"type": "content_block_delta", "index": idx, "delta": {"type": "text_delta", "text": text}})
                                        .to_string(),
                                ),
                            )
                            .is_err()
                    } else {
                        out_tx
                            .send(
                                Event::default()
                                    .event("delta")
                                    .data(json!({"text": text, "session_id": session_id}).to_string()),
                            )
                            .is_err()
                    }
                }
                StreamOut::Done {
                    session_id,
                    cli_session_uuid,
                    node_key,
                    stop_reason,
                    usage,
                    ttft_ms,
                    attempts,
                    stood_in,
                } => {
                    if anthropic_fmt {
                        if let Some(ti) = open_text_idx.take() {
                            let _ = out_tx.send(
                                Event::default().event("content_block_stop").data(
                                    json!({"type": "content_block_stop", "index": ti}).to_string(),
                                ),
                            );
                        }
                        let _ = block_open;
                        let _ = out_tx.send(
                            Event::default().event("message_delta").data(
                                json!({"type": "message_delta", "delta": {"stop_reason": stop_reason, "stop_sequence": null}, "usage": usage})
                                    .to_string(),
                            ),
                        );
                        let _ = out_tx.send(
                            Event::default()
                                .event("message_stop")
                                .data(json!({"type": "message_stop"}).to_string()),
                        );
                    } else {
                        let _ = out_tx.send(
                            Event::default().event("done").data(
                                json!({
                                    "session_id": session_id,
                                    "cli_session_uuid": cli_session_uuid,
                                    "node_key": node_key,
                                    "stop_reason": stop_reason,
                                    "usage": usage,
                                    "ttft_ms": ttft_ms,
                                    "attempts": attempts,
                                    "stood_in": stood_in,
                                })
                                .to_string(),
                            ),
                        );
                    }
                    true
                }
                StreamOut::Error {
                    code, message, ..
                } => {
                    let _ = out_tx.send(
                        Event::default()
                            .event("error")
                            .data(json!({"type": "error", "error": {"type": code, "message": message}}).to_string()),
                    );
                    true
                }
            };
            if closed {
                break;
            }
            next = rx.recv().await;
        }
    });

    futures_util::stream::poll_fn(move |cx| out_rx.poll_recv(cx).map(|opt| opt.map(Ok)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extract_trailing_tool_results_skips_trailing_system_updates() {
        let body = json!({
            "messages": [
                {"role": "user", "content": "start"},
                {"role": "assistant", "content": [{"type": "tool_use", "id": "toolu_1", "name": "Bash", "input": {}}]},
                {"role": "user", "content": [
                    {"type": "tool_result", "tool_use_id": "toolu_1", "content": "ok"},
                    {"type": "tool_result", "tool_use_id": "toolu_2", "content": "err", "is_error": true}
                ]},
                {"role": "system", "content": [{"type": "text", "text": "# Environment update\n - Primary working directory: /a/b"}]}
            ]
        });
        let trs = extract_trailing_tool_results(&body);
        assert_eq!(trs.len(), 2);
        assert_eq!(trs[0]["tool_use_id"], "toolu_1");
        assert_eq!(trs[0]["is_error"], false);
        assert_eq!(trs[1]["tool_use_id"], "toolu_2");
        assert_eq!(trs[1]["is_error"], true);
    }

    #[test]
    fn extract_trailing_tool_results_stops_at_assistant() {
        let body = json!({
            "messages": [
                {"role": "assistant", "content": [{"type": "tool_use", "id": "toolu_old", "name": "Bash", "input": {}}]},
                {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "toolu_old", "content": "old"}]},
                {"role": "assistant", "content": [{"type": "text", "text": "done"}]},
                {"role": "user", "content": [{"type": "text", "text": "next task"}]},
                {"role": "system", "content": [{"type": "text", "text": "# Environment update"}]}
            ]
        });
        assert!(extract_trailing_tool_results(&body).is_empty());
        assert_eq!(extract_prompt(&body), "next task");
    }
}
