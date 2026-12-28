//! Two-phase forwarding against vm2api's real `SchedulerEngine`.
//!
//! Guarantees:
//! - `acquire()` selects the best physical Mac mini node (L1/L2 sticky, tier rank,
//!   SWRR, idle_first, quota headroom, session gate, pool queue).
//! - On the FIRST visible output chunk (`delta` / `thinking` / `tool_use`), calls
//!   `engine.commit()` — cross-node failover/replay is strictly forbidden afterwards.
//! - Before commit, retryable faults (429, 529, kernel_busy, quota_exhausted,
//!   auth_error, server5xx, transport, timeout) trigger `engine.switch()` seamlessly.
//! - Caller disconnect drops the `LeaseGuard` / sends `turn.cancel` and releases
//!   the lease as `ReleaseOutcome::Aborted`.

use crate::hub::{NodeHub, now_ms};
use crate::pricing::PricingStore;
use crate::telemetry::{RequestLogEntry, TelemetryStore};
use compact_str::CompactString;
use scheduler_core::SchedulerEngine;
use scheduler_proto::{
    AcquireRequest, ApiKeyScope, CommitRequest, ErrorClass, FailureReport, LeaseId, ModelFamily,
    NodeKey, PoolBindingMode, QuotaHeaders, ReleaseOutcome, ReleaseRequest, SwitchRequest,
};
use serde_json::{Value, json};
use std::sync::Arc;
use tokio::sync::mpsc;
use uuid::Uuid;

#[derive(Clone, Debug)]
pub struct TurnRequest {
    pub session_id: String,
    pub machine_id: Option<String>,
    pub key_id: Option<String>,
    pub key_label: Option<String>,
    pub protocol: String,
    pub pool_id: String,
    pub allowed_pool_ids: Vec<String>,
    pub model: String,
    pub system: Option<String>,
    pub messages: Option<Value>,
    pub prompt: String,
    pub max_tokens: Option<u64>,
    pub stream: bool,
    pub enable_tools: Option<bool>,
    pub tool_mode: Option<String>,
    pub system_mode: Option<String>,
    pub tools: Option<Value>,
    pub allowed_tools: Option<Value>,
    pub permission_mode: Option<String>,
    pub tool_results: Option<Value>,
    pub is_resume_tools: bool,
}

#[derive(Clone, Debug)]
pub enum StreamOut {
    Meta(Value),
    Delta { text: String },
    Thinking { thinking: String },
    ToolUse { id: String, name: String, input: Value },
    ToolResult { tool_use_id: String, is_error: bool, content: String },
    Done {
        session_id: String,
        cli_session_uuid: Option<String>,
        node_key: String,
        stop_reason: String,
        usage: Value,
        ttft_ms: u64,
        attempts: u32,
        stood_in: bool,
    },
    Error {
        http_status: u16,
        code: String,
        message: String,
        committed: bool,
    },
}

fn parse_error_class(raw: &str) -> ErrorClass {
    match raw {
        "rate_limit_429" | "rate_limit429" => ErrorClass::RateLimit429,
        "overloaded_529" | "overloaded529" => ErrorClass::Overloaded529,
        "kernel_busy" => ErrorClass::KernelBusy,
        "quota_exhausted" => ErrorClass::QuotaExhausted,
        "auth_error" => ErrorClass::AuthError,
        "server_5xx" | "server5xx" => ErrorClass::Server5xx,
        "client_4xx" | "client4xx" => ErrorClass::Client4xx,
        "context_too_long" => ErrorClass::ContextTooLong,
        "request_protocol" => ErrorClass::RequestProtocol,
        "transport" => ErrorClass::Transport,
        "timeout" => ErrorClass::Timeout,
        _ => ErrorClass::Server5xx,
    }
}

fn is_retryable_before_commit(c: ErrorClass) -> bool {
    matches!(
        c,
        ErrorClass::RateLimit429
            | ErrorClass::Overloaded529
            | ErrorClass::KernelBusy
            | ErrorClass::QuotaExhausted
            | ErrorClass::AuthError
            | ErrorClass::Server5xx
            | ErrorClass::Transport
            | ErrorClass::Timeout
    )
}

/// Ensures an abandoned SSE response / dropped future immediately cancels the
/// node turn and releases the vm2api scheduler lease.
struct ActiveTurnGuard {
    engine: Arc<SchedulerEngine>,
    hub: NodeHub,
    lease_id: LeaseId,
    node_key: NodeKey,
    request_id: String,
    released: bool,
}

impl ActiveTurnGuard {
    fn disarm(&mut self) {
        self.released = true;
    }
}

impl Drop for ActiveTurnGuard {
    fn drop(&mut self) {
        if !self.released {
            self.hub
                .cancel_turn(&self.node_key, &self.request_id, "client_disconnected");
            self.engine.release(ReleaseRequest {
                lease_id: self.lease_id.clone(),
                outcome: ReleaseOutcome::Aborted,
                ..Default::default()
            });
        }
    }
}

pub async fn execute_turn(
    engine: Arc<SchedulerEngine>,
    hub: NodeHub,
    telemetry: TelemetryStore,
    pricing: PricingStore,
    controller_epoch: String,
    max_attempts: u32,
    req: TurnRequest,
    out_tx: mpsc::UnboundedSender<StreamOut>,
) {
    let started_ms = now_ms();
    let base_req_id = format!("req_{}", Uuid::new_v4().simple());
    let mut attempts: u32 = 0;
    let mut tried_nodes: Vec<NodeKey> = Vec::new();
    let mut pending_switch: Option<(LeaseId, FailureReport)> = None;

    while attempts < max_attempts.max(1) {
        attempts += 1;
        let attempt_req_id = format!("{base_req_id}_a{attempts}");

        let effective_pools: Vec<CompactString> = if req.allowed_pool_ids.is_empty() {
            vec![CompactString::from(req.pool_id.as_str())]
        } else {
            req.allowed_pool_ids
                .iter()
                .map(|s| CompactString::from(s.as_str()))
                .collect()
        };
        let acquire_req = AcquireRequest {
            request_id: CompactString::from(attempt_req_id.as_str()),
            attempt_no: attempts,
            controller_epoch: CompactString::from(controller_epoch.as_str()),
            origin_pool_id: CompactString::from(req.pool_id.as_str()),
            api_key_scope: ApiKeyScope {
                api_key_id: CompactString::from(
                    req.key_id.as_deref().unwrap_or("macmini-gateway"),
                ),
                pool_binding_mode: PoolBindingMode::StrictPool,
                default_pool_id: Some(CompactString::from(req.pool_id.as_str())),
                allowed_pool_ids: effective_pools,
                ..Default::default()
            },
            model: CompactString::from(req.model.as_str()),
            model_family: ModelFamily::Claude,
            protocol: CompactString::const_new("anthropic"),
            machine_id: req.machine_id.as_deref().map(CompactString::from),
            session_id: CompactString::from(req.session_id.as_str()),
            transient_tried_nodes: tried_nodes.clone(),
            ..Default::default()
        };

        let lease_res = match pending_switch.take() {
            Some((old_lease, failure)) => {
                engine
                    .switch(SwitchRequest {
                        release_lease_id: old_lease,
                        failure,
                        next_attempt: acquire_req,
                    })
                    .await
            }
            None => engine.acquire(acquire_req).await,
        };

        let lease = match lease_res {
            Ok(l) => l,
            Err(err) => {
                let code = format!("{:?}", err.code()).to_lowercase();
                telemetry.record(RequestLogEntry {
                    ts_ms: now_ms(),
                    request_id: attempt_req_id,
                    session_id: req.session_id.clone(),
                    cli_session_uuid: None,
                    node_key: String::new(),
                    model: req.model.clone(),
                    key_id: req.key_id.clone(),
                    key_label: req.key_label.clone(),
                    protocol: req.protocol.clone(),
                    ok: false,
                    http_status: err.http_status_code(),
                    committed: false,
                    stood_in: false,
                    attempts,
                    ttft_ms: None,
                    duration_ms: now_ms().saturating_sub(started_ms),
                    input_tokens: 0,
                    output_tokens: 0,
                    cache_read_tokens: 0,
                    cache_create_tokens: 0,
                    cache_create_1h_tokens: 0,
                        cost_usd: 0.0,
                        is_stream: req.stream,
                        sticky_hit: false,
                        stop_reason: None,
                    error_code: Some(code.clone()),
                    error_message: Some(err.to_string()),
                });
                let _ = out_tx.send(StreamOut::Error {
                    http_status: err.http_status_code(),
                    code,
                    message: err.to_string(),
                    committed: false,
                });
                return;
            }
        };

        let lease_id = lease.lease_id.clone();
        let node_key = lease.selected_node.node_key.clone();
        tried_nodes.push(node_key.clone());

        let mut turn_payload = json!({
            "session_id": req.session_id,
            "model": req.model,
            "system": req.system,
            "messages": req.messages.clone().unwrap_or_else(|| json!([])),
            "prompt": req.prompt,
            "max_tokens": req.max_tokens,
            "stream": req.stream,
            "stood_in": lease.stood_in,
        });
        if let Some(obj) = turn_payload.as_object_mut() {
            if let Some(en) = req.enable_tools {
                obj.insert("enable_tools".to_owned(), json!(en));
            }
            if let Some(ref tm) = req.tool_mode {
                obj.insert("tool_mode".to_owned(), json!(tm));
            }
            if let Some(ref sm) = req.system_mode {
                obj.insert("system_mode".to_owned(), json!(sm));
            }
            if let Some(ref t) = req.tools {
                obj.insert("tools".to_owned(), t.clone());
            }
            if let Some(ref at) = req.allowed_tools {
                obj.insert("allowed_tools".to_owned(), at.clone());
            }
            if let Some(ref pm) = req.permission_mode {
                obj.insert("permission_mode".to_owned(), json!(pm));
            }
            if let Some(ref tr) = req.tool_results {
                obj.insert("tool_results".to_owned(), tr.clone());
            }
        }

        let start_res = if req.is_resume_tools {
            hub.resume_tools(&node_key, attempt_req_id.clone(), turn_payload)
        } else {
            hub.start_turn(&node_key, attempt_req_id.clone(), turn_payload)
        };
        let mut rx = match start_res {
            Ok(r) => r,
            Err(msg) => {
                let failure = FailureReport {
                    http_status: 502,
                    error_class: ErrorClass::Transport,
                    error_message: Some(msg.clone()),
                    ..Default::default()
                };
                if attempts < max_attempts {
                    pending_switch = Some((lease_id, failure));
                    continue;
                }
                engine.release(ReleaseRequest {
                    lease_id,
                    outcome: ReleaseOutcome::Error,
                    http_status: Some(502),
                    error_class: Some(ErrorClass::Transport),
                    error_message: Some(msg.clone()),
                    ..Default::default()
                });
                let _ = out_tx.send(StreamOut::Error {
                    http_status: 502,
                    code: "node_offline".to_owned(),
                    message: msg,
                    committed: false,
                });
                return;
            }
        };

        let mut guard = ActiveTurnGuard {
            engine: Arc::clone(&engine),
            hub: hub.clone(),
            lease_id: lease_id.clone(),
            node_key: node_key.clone(),
            request_id: attempt_req_id.clone(),
            released: false,
        };

        let mut committed = false;
        let mut ttft_ms: Option<u64> = None;
        let mut cli_session_uuid: Option<String> = None;
        let mut latest_quota = QuotaHeaders::default();
        let mut has_quota = false;
        let mut switch_next: Option<FailureReport> = None;

        loop {
            // If the HTTP caller hung up even while upstream is silent, drop out
            // immediately so ActiveTurnGuard cancels the node turn & releases the lease.
            let frame = tokio::select! {
                _ = out_tx.closed() => return,
                maybe = rx.recv() => match maybe {
                    Some(f) => f,
                    None => break,
                }
            };

            match frame.kind.as_str() {
                "rate_limit" => {
                    let q5 = frame
                        .payload
                        .get("quota_util_5h_pct")
                        .and_then(Value::as_f64)
                        .map(|v| v as f32);
                    let q7 = frame
                        .payload
                        .get("quota_util_7d_pct")
                        .and_then(Value::as_f64)
                        .map(|v| v as f32);
                    let r5 = frame.payload.get("reset_5h_at_ms").and_then(Value::as_u64);
                    let r7 = frame.payload.get("reset_7d_at_ms").and_then(Value::as_u64);
                    if let Some(v) = q5 {
                        latest_quota.quota_util_5h_pct = Some(v);
                        has_quota = true;
                    }
                    if let Some(v) = q7 {
                        latest_quota.quota_util_7d_pct = Some(v);
                        has_quota = true;
                    }
                    if let Some(v) = r5 {
                        latest_quota.reset_5h_at_ms = Some(v);
                        has_quota = true;
                    }
                    if let Some(v) = r7 {
                        latest_quota.reset_7d_at_ms = Some(v);
                        has_quota = true;
                    }
                    hub.push_passive_quota(&node_key, q5, q7, r5, r7);
                }
                "meta" => {
                    if let Some(u) = frame
                        .payload
                        .get("cli_session_uuid")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                    {
                        cli_session_uuid = Some(u.to_owned());
                    }
                    let _ = out_tx.send(StreamOut::Meta(frame.payload));
                }
                "delta" => {
                    if !committed {
                        committed = true;
                        ttft_ms = Some(now_ms().saturating_sub(started_ms));
                        engine.commit(CommitRequest {
                            lease_id: lease_id.clone(),
                        });
                    }
                    let text = frame
                        .payload
                        .get("text")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_owned();
                    if out_tx.send(StreamOut::Delta { text }).is_err() {
                        return;
                    }
                }
                "thinking" => {
                    if !committed {
                        committed = true;
                        ttft_ms = Some(now_ms().saturating_sub(started_ms));
                        engine.commit(CommitRequest {
                            lease_id: lease_id.clone(),
                        });
                    }
                    let thinking = frame
                        .payload
                        .get("thinking")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_owned();
                    if out_tx.send(StreamOut::Thinking { thinking }).is_err() {
                        return;
                    }
                }
                "tool_use" => {
                    if !committed {
                        committed = true;
                        ttft_ms = Some(now_ms().saturating_sub(started_ms));
                        engine.commit(CommitRequest {
                            lease_id: lease_id.clone(),
                        });
                    }
                    let id = frame
                        .payload
                        .get("id")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_owned();
                    let name = frame
                        .payload
                        .get("name")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_owned();
                    let input = frame
                        .payload
                        .get("input")
                        .cloned()
                        .unwrap_or_else(|| json!({}));
                    if !id.is_empty() {
                        hub.record_tool_use(&id, &req.session_id, &node_key);
                    }
                    if out_tx.send(StreamOut::ToolUse { id, name, input }).is_err() {
                        return;
                    }
                }
                "tool_result" => {
                    let tool_use_id = frame
                        .payload
                        .get("tool_use_id")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_owned();
                    let is_error = frame
                        .payload
                        .get("is_error")
                        .and_then(Value::as_bool)
                        .unwrap_or(false);
                    let content = frame
                        .payload
                        .get("content")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_owned();
                    if out_tx
                        .send(StreamOut::ToolResult {
                            tool_use_id,
                            is_error,
                            content,
                        })
                        .is_err()
                    {
                        return;
                    }
                }
                "done" => {
                    if !committed {
                        ttft_ms = Some(now_ms().saturating_sub(started_ms));
                        engine.commit(CommitRequest {
                            lease_id: lease_id.clone(),
                        });
                    }
                    if let Some(u) = frame
                        .payload
                        .get("cli_session_uuid")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                    {
                        cli_session_uuid = Some(u.to_owned());
                    }
                    let usage = frame
                        .payload
                        .get("usage")
                        .cloned()
                        .unwrap_or_else(|| json!({"input_tokens": 0, "output_tokens": 0}));
                    let tokens_used = usage
                        .get("input_tokens")
                        .and_then(Value::as_u64)
                        .unwrap_or(0)
                        + usage
                            .get("output_tokens")
                            .and_then(Value::as_u64)
                            .unwrap_or(0);
                    let stop_reason = frame
                        .payload
                        .get("stop_reason")
                        .and_then(Value::as_str)
                        .unwrap_or("end_turn")
                        .to_owned();

                    guard.disarm();
                    let input_tokens = usage.get("input_tokens").and_then(Value::as_u64).unwrap_or(0);
                    let output_tokens = usage.get("output_tokens").and_then(Value::as_u64).unwrap_or(0);
                    let cache_read_tokens = usage
                        .get("cache_read_input_tokens")
                        .and_then(Value::as_u64)
                        .unwrap_or(0);
                    let cache_create_tokens = usage
                        .get("cache_creation_input_tokens")
                        .and_then(Value::as_u64)
                        .unwrap_or(0);
                    let cache_create_1h_tokens = usage
                        .pointer("/cache_creation/ephemeral_1h_input_tokens")
                        .and_then(Value::as_u64)
                        .unwrap_or(0);
                    let cache_create_5m_explicit = usage
                        .pointer("/cache_creation/ephemeral_5m_input_tokens")
                        .and_then(Value::as_u64);
                    let cost_usd = pricing.compute_cost_usd(
                        &req.model,
                        input_tokens,
                        output_tokens,
                        cache_read_tokens,
                        cache_create_tokens,
                        cache_create_1h_tokens,
                        cache_create_5m_explicit,
                    );
                    telemetry.record(RequestLogEntry {
                        ts_ms: now_ms(),
                        request_id: attempt_req_id.clone(),
                        session_id: req.session_id.clone(),
                        cli_session_uuid: cli_session_uuid.clone(),
                        node_key: node_key.to_string(),
                        model: req.model.clone(),
                        key_id: req.key_id.clone(),
                        key_label: req.key_label.clone(),
                        protocol: req.protocol.clone(),
                        ok: true,
                        http_status: 200,
                        committed: true,
                        stood_in: lease.stood_in,
                        attempts,
                        ttft_ms,
                        duration_ms: now_ms().saturating_sub(started_ms),
                        input_tokens,
                        output_tokens,
                        cache_read_tokens,
                        cache_create_tokens,
                        cache_create_1h_tokens,
                        cost_usd,
                        is_stream: req.stream,
                        sticky_hit: !lease.stood_in && req.session_id.len() > 0 && attempts == 1,
                        stop_reason: Some(stop_reason.clone()),
                        error_code: None,
                        error_message: None,
                    });
                    engine.release(ReleaseRequest {
                        lease_id: lease_id.clone(),
                        outcome: ReleaseOutcome::Ok,
                        ttft_ms,
                        tokens_used: Some(tokens_used),
                        quota_headers: has_quota.then_some(latest_quota.clone()),
                        ..Default::default()
                    });
                    let _ = out_tx.send(StreamOut::Done {
                        session_id: req.session_id.clone(),
                        cli_session_uuid: cli_session_uuid.clone(),
                        node_key: node_key.to_string(),
                        stop_reason,
                        usage,
                        ttft_ms: ttft_ms.unwrap_or(0),
                        attempts,
                        stood_in: lease.stood_in,
                    });
                    return;
                }
                "error" => {
                    let err_class = parse_error_class(
                        frame
                            .payload
                            .get("error_class")
                            .and_then(Value::as_str)
                            .unwrap_or("server5xx"),
                    );
                    let http_status = frame
                        .payload
                        .get("http_status")
                        .and_then(Value::as_u64)
                        .unwrap_or(502) as u16;
                    let code = frame
                        .payload
                        .get("code")
                        .and_then(Value::as_str)
                        .unwrap_or("node_error")
                        .to_owned();
                    let message = frame
                        .payload
                        .get("message")
                        .and_then(Value::as_str)
                        .unwrap_or("node execution error")
                        .to_owned();
                    let retry_after_sec = frame
                        .payload
                        .get("retry_after_sec")
                        .and_then(Value::as_u64);

                    if !committed && is_retryable_before_commit(err_class) && attempts < max_attempts
                    {
                        switch_next = Some(FailureReport {
                            http_status,
                            error_class: err_class,
                            error_message: Some(message),
                            retry_after_sec,
                            quota_headers: has_quota.then_some(latest_quota.clone()),
                            ..Default::default()
                        });
                        break;
                    }

                    guard.disarm();
                    telemetry.record(RequestLogEntry {
                        ts_ms: now_ms(),
                        request_id: attempt_req_id.clone(),
                        session_id: req.session_id.clone(),
                        cli_session_uuid: cli_session_uuid.clone(),
                        node_key: node_key.to_string(),
                        model: req.model.clone(),
                        key_id: req.key_id.clone(),
                        key_label: req.key_label.clone(),
                        protocol: req.protocol.clone(),
                        ok: false,
                        http_status,
                        committed,
                        stood_in: lease.stood_in,
                        attempts,
                        ttft_ms,
                        duration_ms: now_ms().saturating_sub(started_ms),
                        input_tokens: 0,
                        output_tokens: 0,
                        cache_read_tokens: 0,
                        cache_create_tokens: 0,
                        cache_create_1h_tokens: 0,
                        cost_usd: 0.0,
                        is_stream: req.stream,
                        sticky_hit: false,
                        stop_reason: None,
                        error_code: Some(code.clone()),
                        error_message: Some(message.clone()),
                    });
                    engine.release(ReleaseRequest {
                        lease_id: lease_id.clone(),
                        outcome: ReleaseOutcome::Error,
                        http_status: Some(http_status),
                        error_class: Some(err_class),
                        error_message: Some(message.clone()),
                        retry_after_sec,
                        quota_headers: has_quota.then_some(latest_quota.clone()),
                        ..Default::default()
                    });
                    let _ = out_tx.send(StreamOut::Error {
                        http_status,
                        code,
                        message,
                        committed,
                    });
                    return;
                }
                _ => {}
            }
        }

        if let Some(failure) = switch_next {
            guard.disarm();
            pending_switch = Some((lease_id, failure));
            continue;
        }

        // Channel closed unexpectedly without done/error.
        guard.disarm();
        engine.release(ReleaseRequest {
            lease_id,
            outcome: ReleaseOutcome::Error,
            http_status: Some(502),
            error_class: Some(ErrorClass::Server5xx),
            error_message: Some("node stream closed unexpectedly".to_owned()),
            ..Default::default()
        });
        let _ = out_tx.send(StreamOut::Error {
            http_status: 502,
            code: "stream_closed".to_owned(),
            message: "node stream closed unexpectedly".to_owned(),
            committed,
        });
        return;
    }

    let _ = out_tx.send(StreamOut::Error {
        http_status: 503,
        code: "max_attempts_exceeded".to_owned(),
        message: "all failover attempts exhausted".to_owned(),
        committed: false,
    });
}
