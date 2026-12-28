export interface PriceTier {
  above_tokens: number
  input_per_mtok: number
  output_per_mtok: number
  cache_read_per_mtok: number
  cache_create_5m_per_mtok: number
  cache_create_1h_per_mtok: number
}

export interface ModelPrice {
  input_per_mtok: number
  output_per_mtok: number
  cache_read_per_mtok: number
  cache_create_5m_per_mtok: number
  cache_create_1h_per_mtok: number
  tiers?: PriceTier[]
  fast_multiplier?: number | null
}

export interface PricingSyncMeta {
  sync_url: string
  proxy_url: string
  source_used: string
  last_synced_at_ms: number | null
  synced_count: number
}

export interface ConnectedNodeMeta {
  node_key: string
  node_id: string
  pool_id: string
  weight_tier: number
  sub_weight: number
  max_concurrency: number
  auth_mode: string
  auth_required: boolean
  manual_paused?: boolean
  supported_models?: string[]
  agent_version: string | null
  cli_version: string | null
  live_sessions: string[]
  connected_at_ms: number
  last_seen_ms: number
}

export interface LiveNodeSnapshot {
  node_key: string
  node_id: string
  node_type: string
  provider: string
  enabled: boolean
  schedulable: boolean
  unschedulable_reason: string | null
  weight_tier?: number
  sub_weight?: number
  in_flight: number
  max_concurrency?: number
  quota_util_5h_pct: number | null
  quota_util_7d_pct: number | null
  quota_reset_5h_at_ms?: number | null
  quota_reset_7d_at_ms?: number | null
  cooldown_until_ms?: number | null
  ttft_ewma_ms?: number | null
  error_rate_ewma?: number | null
}

export interface PoolPolicy {
  intra_tier_strategy: 'balanced' | 'fill' | 'cache_first' | 'ordered'
  session_sticky_enabled: boolean
  session_ttl_seconds: number
  machine_sticky_enabled: boolean
  machine_ttl_seconds: number
  queue_wait_ms: number
  session_queue_timeout_ms: number
  sticky_escape_enabled: boolean
  sticky_escape_ttft_ms: number
  unbound_idle_first_window_seconds: number
}

export interface PoolDefinition {
  id: string
  name: string
  description: string
  enabled: boolean
  policy: PoolPolicy
}

export interface RequestLogEntry {
  ts_ms: number
  request_id: string
  session_id: string
  cli_session_uuid?: string | null
  node_key: string
  model: string
  key_id?: string | null
  key_label?: string | null
  protocol?: string
  ok: boolean
  http_status: number
  committed: boolean
  stood_in: boolean
  attempts: number
  ttft_ms: number | null
  duration_ms: number
  input_tokens: number
  output_tokens: number
  cache_read_tokens: number
  cache_create_tokens?: number
  cache_create_1h_tokens?: number
  cost_usd?: number
  is_stream?: boolean
  sticky_hit?: boolean
  stop_reason: string | null
  error_code: string | null
  error_message: string | null
}

export interface MetricsPoint {
  ts_ms: number
  requests: number
  errors: number
  ttft_sum_ms: number
  ttft_count: number
  cost_usd?: number
}

export interface MetricsSummary {
  total_requests: number
  total_ok: number
  total_errors: number
  total_failovers: number
  avg_ttft_ms: number
  total_input_tokens: number
  total_output_tokens: number
  total_cache_read_tokens: number
  total_cache_create_tokens?: number
  total_cost_usd?: number
  series: MetricsPoint[]
}

export interface UsageGroupRow {
  key: string
  label: string
  requests: number
  errors: number
  input_tokens: number
  output_tokens: number
  cache_read_tokens: number
  cache_create_tokens: number
  cost_usd: number
  avg_ttft_ms: number
}

export interface ActiveSessionRow {
  session_id: string
  node_key: string
  model: string
  requests: number
  last_ts_ms: number
}

export interface UsageSeriesPoint {
  bucket: string
  requests: number
  errors: number
  cost_usd: number
  tokens: number
}

export interface FamilySlaRow {
  family: string
  requests: number
  errors: number
  ttft_avg_ms: number
  dur_avg_ms: number
}

export interface ErrorGroupRow {
  http_status: number
  error_code: string
  error_message: string
  count: number
  last_ts_ms: number
}

export interface Overview1hStats {
  requests: number
  ok: number
  errors: number
  success_rate_pct: number
  error_rate_pct: number
  err_429: number
  err_503: number
  err_529: number
  ttft_p50_ms: number | null
  ttft_p95_ms: number | null
  ttft_p99_ms: number | null
  ttft_max_ms: number | null
  ttft_avg_ms: number | null
  ttft_samples: number
  dur_p50_ms: number | null
  dur_p95_ms: number | null
  dur_avg_ms: number | null
  qps_avg: number
  qps_current: number
  qps_peak: number
  tps_total: number
  input_tokens: number
  output_tokens: number
  cache_read_tokens: number
  cache_create_tokens: number
  cache_hit_pct: number | null
  warm_requests: number
  warm_cache_hit_pct: number | null
  stream_count: number
  stream_ratio_pct: number | null
  sticky_hits: number
  sticky_ratio_pct: number | null
  families: FamilySlaRow[]
  error_groups: ErrorGroupRow[]
  active_sessions: ActiveSessionRow[]
}

export interface OverviewResponse {
  ok: boolean
  uptime_ms: number
  default_pool_id: string
  db_backend: string
  node_health: {
    healthy: number
    available: number
    warning: number
    limited: number
    auth_invalid: number
    unused: number
    online: number
    total: number
  }
  system: {
    cpu_pct: number
    mem_pct: number
    process_mb: number
  }
  quota: {
    valid_count: number
    total_count: number
    online_count: number
    in_flight: number
    max_concurrency: number
    util_5h_avg_pct: number | null
    util_5h_peak_pct: number | null
    reset_5h_at_ms: number | null
    util_7d_avg_pct: number | null
    util_7d_peak_pct: number | null
    reset_7d_at_ms: number | null
  }
  sla_1h: Overview1hStats
}

export interface UsageReport {
  range: string
  total_requests: number
  total_ok: number
  total_errors: number
  total_input_tokens: number
  total_output_tokens: number
  total_cache_read_tokens: number
  total_cache_create_tokens: number
  total_cache_create_1h_tokens: number
  warm_requests?: number
  warm_cache_hit_pct?: number | null
  total_cost_usd: number
  avg_duration_ms: number
  rpm_1m: number
  today_requests: number
  today_cost_usd: number
  yesterday_requests: number
  yesterday_cost_usd: number
  req_delta_pct: number
  cost_delta_pct: number
  active_sessions: ActiveSessionRow[]
  series: UsageSeriesPoint[]
  by_model: UsageGroupRow[]
  by_key: UsageGroupRow[]
  by_node: UsageGroupRow[]
}

export interface GeneralSettings {
  site_name: string
  default_model: string
  log_retention_days: number
  aux_haiku_pool_id?: string
}

export interface TenantKeyView {
  id: string
  label: string
  key_preview: string
  pool_id: string
  enabled: boolean
  max_rpm: number
  max_concurrency: number
  max_body_bytes: number
  risk_exempt: boolean
  builtin: boolean
  created_at_ms: number
  last_used_at_ms: number | null
  total_requests: number
  total_blocked: number
}

export interface AiEndpointConfig {
  name: string
  base_url: string
  model: string
  api_key?: string
  api_key_set?: boolean
  api_key_preview?: string
}

export interface AiModeratorConfig {
  enabled: boolean
  provider: 'jev_systemone' | 'jev_decision' | 'openai_moderation' | 'openai_compatible'
  base_url: string
  model: string
  threshold: number
  timeout_ms: number
  fail_open: boolean
  api_key?: string
  api_key_set?: boolean
  api_key_preview?: string
  endpoints?: AiEndpointConfig[]
  downgrade_pool_id?: string
  downgrade_model?: string
  system_prompt?: string
  scan_char_limit?: number
}

export interface AiCheckResult {
  checked: boolean
  blocked: boolean
  action?: 'allow' | 'block' | 'route'
  provider: string
  model: string
  endpoint_used?: string | null
  route_pool_id?: string | null
  route_model?: string | null
  latency_ms: number
  category: string | null
  message: string | null
  scores: Record<string, number>
  error: string | null
  cached: boolean
}

export interface RiskPolicy {
  enabled: boolean
  nsfw_enabled: boolean
  violence_enabled: boolean
  malware_enabled: boolean
  jailbreak_enabled: boolean
  system_rewrite_enabled: boolean
  distill_enabled: boolean
  duplicate_enabled: boolean
  duplicate_window_sec: number
  duplicate_max_repeats: number
  rate_limit_enabled: boolean
  auto_ban_enabled: boolean
  ban_ladder_minutes: number[]
  custom_block_patterns: string[]
  max_body_bytes: number
  ai: AiModeratorConfig
}

export interface BanRecord {
  target: string
  reason: string
  category: string
  hits: number
  created_at_ms: number
  expires_at_ms: number | null
}

export interface BlockedEvent {
  ts_ms: number
  key_id: string
  key_label: string
  session_id: string
  stage: string
  category: string
  rule_id: string
  http_status: number
  preview: string
}

export interface RiskResponse {
  ok: boolean
  policy: RiskPolicy
  bans: BanRecord[]
  summary: Record<string, number>
  blocked_logs: BlockedEvent[]
}

export interface LiveResponse {
  ok: boolean
  platform: string
  db_backend?: string
  uptime_ms: number
  default_pool_id: string
  pools_total?: number
  sticky_total: number
  keys_total?: number
  risk_blocked_total?: number
  risk_active_bans?: number
  risk_summary?: Record<string, number>
  pool_policy: PoolPolicy
  connected_nodes: ConnectedNodeMeta[]
  metrics: MetricsSummary
  recent_logs: RequestLogEntry[]
  scheduler: {
    config_version: number
    active_leases: number
    active_session_gates: number
    global_queue_depth: number
    queue_max: number
    nodes: LiveNodeSnapshot[]
  }
}

export interface ClusterModelInfo {
  id: string
  display_name: string
  description: string
  aliases: string[]
  created_at: string
  supports_effort: boolean
  supported_effort_levels: string[]
  supports_adaptive_thinking: boolean
  supports_fast_mode: boolean
  supports_auto_mode: boolean
  nodes: string[]
  pricing?: ModelPrice
}

export interface StickyBinding {
  scope_kind: 'session' | 'machine'
  pool_id: string
  model_family: string
  identity_id: string
  node_key: string
  node_id: string
  bound_at_ms: number
  last_seen_ms: number
  expires_at_ms: number
  hits: number
  generation: number
  stood_in?: boolean
}

const TOKEN_KEY = 'vm2_macmini_internal_token'

export function getToken(): string {
  return localStorage.getItem(TOKEN_KEY) || ''
}

export function setToken(tok: string): void {
  if (tok) localStorage.setItem(TOKEN_KEY, tok.trim())
  else localStorage.removeItem(TOKEN_KEY)
}

export async function apiFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
  const token = getToken()
  const res = await fetch(path, {
    ...init,
    headers: {
      'content-type': 'application/json',
      ...(token ? { 'x-kin-internal-token': token } : {}),
      ...(init.headers || {}),
    },
  })
  const text = await res.text()
  const data = text ? JSON.parse(text) : {}
  if (!res.ok) {
    const msg = data?.error?.message || `HTTP ${res.status}`
    throw Object.assign(new Error(msg), { status: res.status, data })
  }
  return data as T
}

export function formatTime(ms: number): string {
  if (!ms) return '-'
  return new Date(ms).toLocaleTimeString('zh-CN', { hour12: false })
}

export function formatDuration(ms: number): string {
  if (!ms || ms <= 0) return '0s'
  const s = Math.floor(ms / 1000)
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const r = s % 60
  if (h > 0) return `${h}h ${m}m`
  if (m > 0) return `${m}m ${r}s`
  return `${r}s`
}

export function formatRelative(targetMs: number): string {
  const diff = Math.round((targetMs - Date.now()) / 1000)
  if (diff <= 0) return '已过期'
  if (diff < 60) return `${diff}s`
  if (diff < 3600) return `${Math.floor(diff / 60)}m`
  if (diff < 86400) return `${Math.floor(diff / 3600)}h`
  return `${Math.floor(diff / 86400)}d`
}

export function formatUsd(v: number | undefined): string {
  const n = Number(v || 0)
  if (n === 0) return '$0.00'
  if (n < 0.01) return `$${n.toFixed(5)}`
  if (n < 1) return `$${n.toFixed(4)}`
  return `$${n.toFixed(2)}`
}
