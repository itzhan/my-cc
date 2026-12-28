//! Bounded in-memory request log ring buffer and time-series metrics for the console.

use crate::db::{PgStore, RequestLogTotals};
use parking_lot::Mutex;
use serde::Serialize;
use std::collections::VecDeque;
use std::sync::Arc;

const MAX_LOGS: usize = 200;
const BUCKET_MS: u64 = 10_000;
const MAX_BUCKETS: usize = 36; // last 6 minutes

#[derive(Clone, Debug, Serialize)]
pub struct RequestLogEntry {
    pub ts_ms: u64,
    pub request_id: String,
    pub session_id: String,
    pub cli_session_uuid: Option<String>,
    pub node_key: String,
    pub model: String,
    #[serde(default)]
    pub key_id: Option<String>,
    #[serde(default)]
    pub key_label: Option<String>,
    #[serde(default = "default_proto")]
    pub protocol: String,
    pub ok: bool,
    pub http_status: u16,
    pub committed: bool,
    pub stood_in: bool,
    pub attempts: u32,
    pub ttft_ms: Option<u64>,
    pub duration_ms: u64,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_read_tokens: u64,
    #[serde(default)]
    pub cache_create_tokens: u64,
    #[serde(default)]
    pub cache_create_1h_tokens: u64,
    #[serde(default)]
    pub cost_usd: f64,
    #[serde(default)]
    pub is_stream: bool,
    #[serde(default)]
    pub sticky_hit: bool,
    pub stop_reason: Option<String>,
    pub error_code: Option<String>,
    pub error_message: Option<String>,
}

fn default_proto() -> String {
    "anthropic".to_owned()
}

#[derive(Clone, Debug, Serialize)]
pub struct MetricsPoint {
    pub ts_ms: u64,
    pub requests: u64,
    pub errors: u64,
    pub ttft_sum_ms: u64,
    pub ttft_count: u64,
    pub cost_usd: f64,
}

#[derive(Clone, Debug, Serialize)]
pub struct MetricsSummary {
    pub total_requests: u64,
    pub total_ok: u64,
    pub total_errors: u64,
    pub total_failovers: u64,
    pub avg_ttft_ms: u64,
    pub total_input_tokens: u64,
    pub total_output_tokens: u64,
    pub total_cache_read_tokens: u64,
    pub total_cache_create_tokens: u64,
    pub total_cost_usd: f64,
    pub series: Vec<MetricsPoint>,
}

struct Inner {
    logs: VecDeque<RequestLogEntry>,
    buckets: VecDeque<MetricsPoint>,
    total_requests: u64,
    total_ok: u64,
    total_errors: u64,
    total_failovers: u64,
    ttft_sum_ms: u64,
    ttft_count: u64,
    total_input_tokens: u64,
    total_output_tokens: u64,
    total_cache_read_tokens: u64,
    total_cache_create_tokens: u64,
    total_cost_usd: f64,
}

#[derive(Clone)]
pub struct TelemetryStore {
    inner: Arc<Mutex<Inner>>,
    db: Arc<Mutex<Option<PgStore>>>,
}

impl Default for TelemetryStore {
    fn default() -> Self {
        Self::new()
    }
}

impl TelemetryStore {
    pub fn new() -> Self {
        Self {
            inner: Arc::new(Mutex::new(Inner {
                logs: VecDeque::with_capacity(MAX_LOGS),
                buckets: VecDeque::with_capacity(MAX_BUCKETS),
                total_requests: 0,
                total_ok: 0,
                total_errors: 0,
                total_failovers: 0,
                ttft_sum_ms: 0,
                ttft_count: 0,
                total_input_tokens: 0,
                total_output_tokens: 0,
                total_cache_read_tokens: 0,
                total_cache_create_tokens: 0,
                total_cost_usd: 0.0,
            })),
            db: Arc::new(Mutex::new(None)),
        }
    }

    pub fn set_db(&self, db: PgStore) {
        *self.db.lock() = Some(db);
    }

    pub fn seed(&self, recent_desc: Vec<RequestLogEntry>, totals: RequestLogTotals) {
        let mut inner = self.inner.lock();
        inner.total_requests = totals.total_requests;
        inner.total_ok = totals.total_ok;
        inner.total_errors = totals.total_errors;
        inner.total_failovers = totals.total_failovers;
        inner.ttft_sum_ms = totals.ttft_sum_ms;
        inner.ttft_count = totals.ttft_count;
        inner.total_input_tokens = totals.total_input_tokens;
        inner.total_output_tokens = totals.total_output_tokens;
        inner.total_cache_read_tokens = totals.total_cache_read_tokens;
        inner.total_cache_create_tokens = totals.total_cache_create_tokens;
        inner.total_cost_usd = totals.total_cost_usd;
        inner.logs.clear();
        for e in recent_desc.into_iter().take(MAX_LOGS) {
            inner.logs.push_back(e);
        }
    }

    pub fn record(&self, entry: RequestLogEntry) {
        if let Some(ref db) = *self.db.lock() {
            db.enqueue_request_log(entry.clone());
        }
        let mut inner = self.inner.lock();
        inner.total_requests += 1;
        if entry.ok {
            inner.total_ok += 1;
        } else {
            inner.total_errors += 1;
        }
        if entry.attempts > 1 && entry.ok {
            inner.total_failovers += 1;
        }
        if let Some(ttft) = entry.ttft_ms {
            inner.ttft_sum_ms += ttft;
            inner.ttft_count += 1;
        }
        inner.total_input_tokens += entry.input_tokens;
        inner.total_output_tokens += entry.output_tokens;
        inner.total_cache_read_tokens += entry.cache_read_tokens;
        inner.total_cache_create_tokens += entry.cache_create_tokens;
        inner.total_cost_usd += entry.cost_usd;

        let bucket_ts = (entry.ts_ms / BUCKET_MS) * BUCKET_MS;
        if let Some(last) = inner.buckets.back_mut()
            && last.ts_ms == bucket_ts
        {
            last.requests += 1;
            if !entry.ok {
                last.errors += 1;
            }
            if let Some(ttft) = entry.ttft_ms {
                last.ttft_sum_ms += ttft;
                last.ttft_count += 1;
            }
            last.cost_usd += entry.cost_usd;
        } else {
            inner.buckets.push_back(MetricsPoint {
                ts_ms: bucket_ts,
                requests: 1,
                errors: u64::from(!entry.ok),
                ttft_sum_ms: entry.ttft_ms.unwrap_or(0),
                ttft_count: u64::from(entry.ttft_ms.is_some()),
                cost_usd: entry.cost_usd,
            });
            while inner.buckets.len() > MAX_BUCKETS {
                inner.buckets.pop_front();
            }
        }

        inner.logs.push_front(entry);
        while inner.logs.len() > MAX_LOGS {
            inner.logs.pop_back();
        }
    }

    pub fn logs(&self, limit: usize) -> Vec<RequestLogEntry> {
        let inner = self.inner.lock();
        inner.logs.iter().take(limit.clamp(1, MAX_LOGS)).cloned().collect()
    }

    pub fn summary(&self) -> MetricsSummary {
        let inner = self.inner.lock();
        MetricsSummary {
            total_requests: inner.total_requests,
            total_ok: inner.total_ok,
            total_errors: inner.total_errors,
            total_failovers: inner.total_failovers,
            avg_ttft_ms: if inner.ttft_count > 0 {
                inner.ttft_sum_ms / inner.ttft_count
            } else {
                0
            },
            total_input_tokens: inner.total_input_tokens,
            total_output_tokens: inner.total_output_tokens,
            total_cache_read_tokens: inner.total_cache_read_tokens,
            total_cache_create_tokens: inner.total_cache_create_tokens,
            total_cost_usd: (inner.total_cost_usd * 1_000_000.0).round() / 1_000_000.0,
            series: inner.buckets.iter().cloned().collect(),
        }
    }
}
