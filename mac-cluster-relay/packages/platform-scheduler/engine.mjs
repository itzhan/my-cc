/**
 * Distilled platform scheduler ported from vm2api `crates/scheduler/scheduler-core`:
 * - Admission checks (enabled, schedulable, offline, auth_required, cooldown, capacity, quota, model)
 * - L1 Session Sticky & L2 Machine Sticky (with stood_in spill & keep_session_pin)
 * - Tier partitioning (restricted_band -> member_role -> weight_tier DESC)
 * - Intra-tier strategies: balanced (load-normalized + clamped SWRR), fill, cache_first (O(1) idle_first), ordered
 * - Strict two-phase commit: acquire -> commit (no cross-node replay after commit) -> release / switch
 * - Per-session serial gate + bounded pool wait queue
 * - Passive quota/rate-limit window tracking & exponential cooldown ladder (429 sink_seq, auth park)
 *
 * Stripped of Docker/KVM/PG/Redis/CRAG/panel coupling; wire-compatible with `contracts/scheduler-ipc.json`.
 */
import crypto from 'node:crypto'
import { ErrorClass } from '../protocol/frames.mjs'

const DEFAULT_LEASE_TTL_MS = 120_000
const DEFAULT_QUOTA_SOFT_PCT = 95
const DEFAULT_RECENT_RING_MAX = 4
const COOLDOWN_LADDER_MS = [5_000, 15_000, 60_000, 300_000, 900_000]
const EWMA_ALPHA = 0.2

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v))
}

function defaultPool(pool) {
  return {
    id: pool.id,
    enabled: pool.enabled !== false,
    fallback_pool_id: pool.fallback_pool_id ?? null,
    intra_tier_strategy: pool.intra_tier_strategy || 'balanced',
    session_queue_max: pool.session_queue_max ?? 16,
    session_queue_timeout_ms: pool.session_queue_timeout_ms ?? 60_000,
    queue_wait_ms: pool.queue_wait_ms ?? 15_000,
    queue_max: pool.queue_max ?? 50,
    sticky_escape_enabled: pool.sticky_escape_enabled ?? true,
    sticky_escape_ttft_ms: pool.sticky_escape_ttft_ms ?? 15_000,
    sticky_escape_error_rate: pool.sticky_escape_error_rate ?? 0.5,
    sticky_escape_cooldown_ms: pool.sticky_escape_cooldown_ms ?? 180_000,
    machine_sticky_enabled: pool.machine_sticky_enabled !== false,
    machine_ttl_seconds: pool.machine_ttl_seconds ?? 604_800,
    session_sticky_enabled: pool.session_sticky_enabled !== false,
    session_ttl_seconds: pool.session_ttl_seconds ?? 86_400,
    session_overflow_policy: pool.session_overflow_policy || 'spill_immediately',
    unbound_idle_first_window_seconds: pool.unbound_idle_first_window_seconds ?? 300,
    allowed_models: Array.isArray(pool.allowed_models) ? pool.allowed_models : [],
    members: Array.isArray(pool.members) ? pool.members : [],
  }
}

function defaultNode(node) {
  return {
    node_key: node.node_key || `${node.node_type || 'claude_vm'}:${node.node_id}`,
    node_type: node.node_type || 'claude_vm',
    node_id: node.node_id,
    provider: node.provider || 'anthropic',
    weight_tier: clamp(node.weight_tier ?? 5, 1, 10),
    sub_weight: Math.max(1, node.sub_weight ?? 10),
    supported_models: Array.isArray(node.supported_models) ? node.supported_models : [],
    capacity: {
      max_concurrency: Math.max(1, node.capacity?.max_concurrency ?? 2),
      max_sessions: Math.max(1, node.capacity?.max_sessions ?? 4),
    },
    enabled: node.enabled !== false,
    quota_override: node.quota_override || null,
  }
}

function makeRuntime(nodeKey, nowMs) {
  return {
    node_key: nodeKey,
    inFlight: 0,
    activeSessions: new Map(), // scopedSessionKey -> count
    recentSessions: [], // bounded top-4 [{ key, machineId, lastMs }]
    lastRecentSessionMs: 0,
    schedulable: true,
    unschedulableReason: null,
    offline: false,
    authRequired: false,
    permanentBan: false,
    cooldownUntilMs: 0,
    ladderStep: 0,
    sinkSeq: 0,
    quotaUtil5hPct: null,
    quotaUtil7dPct: null,
    quotaReset5hAtMs: null,
    quotaReset7dAtMs: null,
    ttftEwmaMs: 0,
    errorRateEwma: 0,
    totalRequests: 0,
    totalErrors: 0,
    lastHeartbeatMs: nowMs,
    runtimeMaxConcurrency: null,
    kernelBusy: false,
    escapeCooldownUntilBySession: new Map(),
  }
}

export class SchedulerError extends Error {
  constructor(code, message, httpStatus = 503, retryAfterSec = null, details = null) {
    super(message || code)
    this.name = 'SchedulerError'
    this.code = code
    this.httpStatus = httpStatus
    this.retryAfterSec = retryAfterSec
    this.details = details
  }

  toEnvelope() {
    return {
      error: {
        code: this.code,
        message: this.message,
        ...(this.details ? { details: this.details } : {}),
      },
    }
  }
}

export class Vm2ApiScheduler {
  constructor({ leaseTtlMs = DEFAULT_LEASE_TTL_MS, clock = () => Date.now() } = {}) {
    this.leaseTtlMs = leaseTtlMs
    this.clock = clock
    this.startedAtMs = clock()
    this.bootstrapped = false
    this.epoch = ''
    this.configVersion = 0
    this.globalQuotaSoftPct = DEFAULT_QUOTA_SOFT_PCT
    this.sinkSeqCounter = 1

    this.pools = new Map() // poolId -> PoolConfig
    this.nodes = new Map() // nodeKey -> BackendNodeConfig
    this.runtime = new Map() // nodeKey -> RuntimeState
    this.sessionSticks = new Map() // scopedSessionKey -> SessionStick
    this.machineSticks = new Map() // scopedMachineKey -> MachineStick
    this.swrrStates = new Map() // tierBucketKey -> { currents: Map<nodeKey, number> }
    this.leases = new Map() // leaseId -> Lease
    this.sessionGates = new Map() // scopedSessionKey -> { holder: string|null, waiters: [] }
    this.poolWaiters = [] // [{ resolve, reject, poolId, req, timer, aborted }]
  }

  _now() {
    return this.clock()
  }

  _scopedSessionKey(poolId, modelFamily, sessionId) {
    return `${poolId}::${modelFamily || 'claude'}::${sessionId}`
  }

  _scopedMachineKey(poolId, modelFamily, machineId) {
    return `${poolId}::${modelFamily || 'claude'}::${machineId}`
  }

  _getOrCreateRuntime(nodeKey) {
    let rt = this.runtime.get(nodeKey)
    if (!rt) {
      rt = makeRuntime(nodeKey, this._now())
      this.runtime.set(nodeKey, rt)
    }
    return rt
  }

  _applyConfigSnapshot(snapshot = {}) {
    const pools = new Map()
    for (const rawPool of snapshot.pools || []) {
      const pool = defaultPool(rawPool)
      pools.set(pool.id, pool)
    }
    const nodes = new Map()
    for (const rawNode of snapshot.nodes || []) {
      const node = defaultNode(rawNode)
      nodes.set(node.node_key, node)
      this._getOrCreateRuntime(node.node_key)
    }
    // Auto-populate pool members from nodes if omitted.
    for (const pool of pools.values()) {
      if (pool.members.length === 0) {
        let idx = 0
        for (const node of nodes.values()) {
          pool.members.push({
            node_key: node.node_key,
            node_type: node.node_type,
            node_id: node.node_id,
            enabled: node.enabled,
            member_role: 'active',
            member_order: idx++,
          })
        }
      }
    }
    if (snapshot.anthropic_quota?.quota?.limit_5h) {
      this.globalQuotaSoftPct = clamp(snapshot.anthropic_quota.quota.limit_5h * 100, 1, 100)
    }
    this.pools = pools
    this.nodes = nodes
  }

  bootstrap(req = {}) {
    const now = this._now()
    this.epoch = req.controller_epoch || `epoch-${crypto.randomBytes(4).toString('hex')}`
    this.configVersion = req.config_version ?? req.config_snapshot?.config_version ?? 1
    this._applyConfigSnapshot(req.config_snapshot || {})

    let stickyLoaded = 0
    for (const s of req.active_sticky_bindings || []) {
      if (s.scope_kind === 'session') {
        const key = this._scopedSessionKey(s.pool_id, s.model_family, s.identity_id)
        this.sessionSticks.set(key, {
          pinned_node: s.node_key,
          node_type: s.node_type,
          node_id: s.node_id,
          machine_id: s.machine_id ?? null,
          stood_in: Boolean(s.stood_in),
          bound_at_ms: s.bound_at_ms ?? now,
          last_seen_ms: s.last_seen_ms ?? now,
          expires_at_ms: s.expires_at_ms ?? now + 86_400_000,
          hits: s.hits ?? 0,
          generation: Math.max(1, s.generation ?? 1),
        })
        stickyLoaded++
      } else if (s.scope_kind === 'machine') {
        const key = this._scopedMachineKey(s.pool_id, s.model_family, s.identity_id)
        this.machineSticks.set(key, {
          home_node: s.node_key,
          node_type: s.node_type,
          node_id: s.node_id,
          bound_at_ms: s.bound_at_ms ?? now,
          last_seen_ms: s.last_seen_ms ?? now,
          expires_at_ms: s.expires_at_ms ?? now + 604_800_000,
          hits: s.hits ?? 0,
          generation: Math.max(1, s.generation ?? 1),
        })
        stickyLoaded++
      }
    }

    let penaltiesLoaded = 0
    for (const p of req.active_penalties || []) {
      const rt = this._getOrCreateRuntime(p.node_key)
      if (p.permanent) rt.permanentBan = true
      if (p.cooldown_until_ms && p.cooldown_until_ms > now) {
        rt.cooldownUntilMs = Math.max(rt.cooldownUntilMs, p.cooldown_until_ms)
      }
      rt.ladderStep = Math.max(rt.ladderStep, p.ladder_step ?? 0)
      penaltiesLoaded++
    }

    const teleRes = this.ingestTelemetry({ nodes: req.initial_telemetry || [] })
    this.bootstrapped = true
    return {
      ok: true,
      bootstrapped: true,
      role: req.role || 'leader',
      epoch: this.epoch,
      config_version: this.configVersion,
      orphans_reaped: 0,
      sticky_loaded: stickyLoaded,
      penalties_loaded: penaltiesLoaded,
      telemetry_loaded: teleRes.updated,
    }
  }

  configSync(req = {}) {
    const version = req.config_version ?? this.configVersion + 1
    if (version < this.configVersion) {
      return { ok: true, applied: false, config_version: this.configVersion }
    }
    this._applyConfigSnapshot(req.config_snapshot || {})
    this.configVersion = version
    this._wakePoolWaiters()
    return { ok: true, applied: true, config_version: this.configVersion }
  }

  /** Register or update a dynamically connected Mac mini node into the default pool. */
  upsertNode(nodeCfg, poolId = 'default') {
    const node = defaultNode(nodeCfg)
    this.nodes.set(node.node_key, node)
    const rt = this._getOrCreateRuntime(node.node_key)
    rt.lastHeartbeatMs = this._now()
    rt.offline = false
    if (nodeCfg.schedulable !== undefined) rt.schedulable = Boolean(nodeCfg.schedulable)
    if (nodeCfg.auth_required !== undefined) rt.authRequired = Boolean(nodeCfg.auth_required)

    let pool = this.pools.get(poolId)
    if (!pool) {
      pool = defaultPool({ id: poolId, members: [] })
      this.pools.set(poolId, pool)
    }
    const existing = pool.members.find((m) => m.node_key === node.node_key)
    if (!existing) {
      pool.members.push({
        node_key: node.node_key,
        node_type: node.node_type,
        node_id: node.node_id,
        enabled: node.enabled,
        member_role: 'active',
        member_order: pool.members.length,
      })
    } else {
      existing.enabled = node.enabled
    }
    this.bootstrapped = true
    this._wakePoolWaiters()
    return node
  }

  markNodeOffline(nodeKey, reason = 'node_offline') {
    const rt = this._getOrCreateRuntime(nodeKey)
    rt.offline = true
    rt.unschedulableReason = reason
  }

  ingestTelemetry(req = {}) {
    const now = this._now()
    let updated = 0
    for (const u of req.nodes || []) {
      if (!u.node_key) continue
      const rt = this._getOrCreateRuntime(u.node_key)
      rt.lastHeartbeatMs = now
      if (u.offline !== undefined) rt.offline = Boolean(u.offline)
      else rt.offline = false

      if (u.schedulable !== undefined) rt.schedulable = Boolean(u.schedulable)
      if (u.unschedulable_reason !== undefined) {
        rt.unschedulableReason = u.unschedulable_reason ?? null
      }
      if (u.auth_required !== undefined) rt.authRequired = Boolean(u.auth_required)
      if (u.quota_util_5h_pct !== undefined && u.quota_util_5h_pct !== null) {
        rt.quotaUtil5hPct = Number(u.quota_util_5h_pct)
      }
      if (u.quota_util_7d_pct !== undefined && u.quota_util_7d_pct !== null) {
        rt.quotaUtil7dPct = Number(u.quota_util_7d_pct)
      }
      if (u.quota_reset_5h_at_ms !== undefined) {
        rt.quotaReset5hAtMs = u.quota_reset_5h_at_ms ?? null
      }
      if (u.quota_reset_7d_at_ms !== undefined) {
        rt.quotaReset7dAtMs = u.quota_reset_7d_at_ms ?? null
      }
      if (u.runtime_max_concurrency !== undefined) {
        rt.runtimeMaxConcurrency = u.runtime_max_concurrency ?? null
      }
      if (u.kernel_busy !== undefined) rt.kernelBusy = Boolean(u.kernel_busy)
      updated++
    }
    if (updated > 0) this._wakePoolWaiters()
    return { ok: true, updated }
  }

  /** Manual recovery (corresponds to vm2api `/internal/v1/admin/unrest`). */
  unrest({ node_key, clear_auth_required = true } = {}) {
    const targets = node_key ? [node_key] : [...this.runtime.keys()]
    let cleared = 0
    for (const k of targets) {
      const rt = this.runtime.get(k)
      if (!rt) continue
      rt.cooldownUntilMs = 0
      rt.permanentBan = false
      rt.ladderStep = 0
      rt.sinkSeq = 0
      rt.unschedulableReason = null
      rt.schedulable = true
      if (clear_auth_required) rt.authRequired = false
      cleared++
    }
    this._wakePoolWaiters()
    return { ok: true, cleared }
  }

  _effectiveMaxConcurrency(node, rt) {
    const base = node.capacity?.max_concurrency ?? 2
    if (rt.runtimeMaxConcurrency !== null && rt.runtimeMaxConcurrency > 0) {
      return Math.min(base, rt.runtimeMaxConcurrency)
    }
    return base
  }

  _quotaSoftThreshold(node) {
    return node.quota_override?.limit_5h
      ? clamp(node.quota_override.limit_5h * 100, 1, 100)
      : this.globalQuotaSoftPct
  }

  _quotaHeadroomBps(rt) {
    const used = Math.max(rt.quotaUtil5hPct ?? 0, rt.quotaUtil7dPct ?? 0)
    return Math.round(clamp(100 - used, 0, 100) * 100)
  }

  _admitCandidates(pool, req, now) {
    const excluded = new Set([...(req.exclude_nodes || []), ...(req.transient_tried_nodes || [])])
    const admitted = []
    const rejected = []

    for (const member of pool.members) {
      const nodeKey = member.node_key
      const node = this.nodes.get(nodeKey)
      if (!node || !member.enabled || !node.enabled) {
        rejected.push({ node_key: nodeKey, reason: 'disabled' })
        continue
      }
      if (req.pin_node_key && req.pin_node_key !== nodeKey) {
        rejected.push({ node_key: nodeKey, reason: 'not_pinned_node' })
        continue
      }
      if (excluded.has(nodeKey)) {
        rejected.push({ node_key: nodeKey, reason: 'excluded' })
        continue
      }
      if (
        node.supported_models.length > 0 &&
        req.model &&
        !node.supported_models.includes(req.model)
      ) {
        rejected.push({ node_key: nodeKey, reason: 'model_unsupported' })
        continue
      }

      const rt = this._getOrCreateRuntime(nodeKey)
      if (rt.offline) {
        rejected.push({ node_key: nodeKey, reason: 'node_offline' })
        continue
      }
      if (rt.authRequired) {
        rejected.push({ node_key: nodeKey, reason: 'auth_required' })
        continue
      }
      if (rt.permanentBan) {
        rejected.push({ node_key: nodeKey, reason: 'permanent_ban' })
        continue
      }
      if (!rt.schedulable) {
        rejected.push({ node_key: nodeKey, reason: rt.unschedulableReason || 'unschedulable' })
        continue
      }
      if (rt.cooldownUntilMs > now) {
        rejected.push({ node_key: nodeKey, reason: 'cooldown', until_ms: rt.cooldownUntilMs })
        continue
      }
      if (rt.kernelBusy) {
        rejected.push({ node_key: nodeKey, reason: 'kernel_busy' })
        continue
      }

      // Hard quota exhaustion gates (when reset time is still in the future).
      if (
        rt.quotaUtil5hPct !== null &&
        rt.quotaUtil5hPct >= 100 &&
        (!rt.quotaReset5hAtMs || rt.quotaReset5hAtMs > now)
      ) {
        rejected.push({ node_key: nodeKey, reason: 'quota_5h_exhausted' })
        continue
      }
      if (
        rt.quotaUtil7dPct !== null &&
        rt.quotaUtil7dPct >= 100 &&
        (!rt.quotaReset7dAtMs || rt.quotaReset7dAtMs > now)
      ) {
        rejected.push({ node_key: nodeKey, reason: 'quota_7d_exhausted' })
        continue
      }

      const maxConc = this._effectiveMaxConcurrency(node, rt)
      if (rt.inFlight >= maxConc) {
        rejected.push({ node_key: nodeKey, reason: 'slot_busy', in_flight: rt.inFlight, max: maxConc })
        continue
      }

      // Compute restricted_band matching vm2api `tier_rank.rs`:
      // 0 = unrestricted healthy, 1 = soft quota gate reached, 2 = recently 429 sunk.
      const softPct = this._quotaSoftThreshold(node)
      const softQuotaReached =
        (rt.quotaUtil5hPct !== null && rt.quotaUtil5hPct >= softPct) ||
        (rt.quotaUtil7dPct !== null && rt.quotaUtil7dPct >= softPct)
      const restrictedBand = rt.sinkSeq > 0 ? 2 : softQuotaReached ? 1 : 0

      admitted.push({
        node_key: nodeKey,
        node_type: node.node_type,
        node_id: node.node_id,
        member_role: member.member_role === 'standby' ? 1 : 0,
        weight_tier: clamp(member.weight_tier_override ?? node.weight_tier, 1, 10),
        sub_weight: Math.max(1, member.sub_weight_override ?? node.sub_weight),
        member_order: member.member_order ?? 0,
        restricted_band: restrictedBand,
        in_flight: rt.inFlight,
        max_concurrency: maxConc,
        sink_seq: rt.sinkSeq,
        quota_headroom_bps: this._quotaHeadroomBps(rt),
        soonest_reset_at_ms: Math.min(
          rt.quotaReset5hAtMs ?? Infinity,
          rt.quotaReset7dAtMs ?? Infinity,
        ),
        rt,
      })
    }

    return { admitted, rejected }
  }

  _isOccupiedByForeignSession(cand, scopedSessionKey, machineId, windowMs, now) {
    if (windowMs <= 0) return false
    const rt = cand.rt
    if (rt.kernelBusy) return true
    const recentWarm = rt.lastRecentSessionMs > 0 && now - rt.lastRecentSessionMs <= windowMs
    if (rt.inFlight === 0 && !recentWarm) return false
    if (rt.inFlight > 0) {
      let ownCount = 0
      for (const [k, c] of rt.activeSessions.entries()) {
        if (k === scopedSessionKey) ownCount += c
      }
      if (rt.inFlight > ownCount) return true
    }
    for (const r of rt.recentSessions) {
      if (now - r.lastMs > windowMs) continue
      if (r.key === scopedSessionKey) continue
      if (machineId && r.machineId === machineId) continue
      return true
    }
    return false
  }

  /** Pure ranking + SWRR pick matching vm2api `tier_rank.rs`. */
  _rankCandidates(pool, admitted, { machineHome, scopedSessionKey, machineId, now, mutateSwrr }) {
    if (admitted.length === 0) return []
    const strategy = pool.intra_tier_strategy || 'balanced'
    const idleWindowMs =
      Math.min(pool.unbound_idle_first_window_seconds, pool.session_ttl_seconds) * 1000

    const sorted = [...admitted].sort((a, b) => {
      if (a.restricted_band !== b.restricted_band) return a.restricted_band - b.restricted_band
      if (a.member_role !== b.member_role) return a.member_role - b.member_role
      if (a.weight_tier !== b.weight_tier) return b.weight_tier - a.weight_tier

      if (strategy === 'ordered') {
        if (a.member_order !== b.member_order) return a.member_order - b.member_order
        return a.node_key.localeCompare(b.node_key)
      }

      if (strategy === 'fill') {
        if (a.sub_weight !== b.sub_weight) return b.sub_weight - a.sub_weight
        const ra = a.in_flight / a.max_concurrency
        const rb = b.in_flight / b.max_concurrency
        if (ra !== rb) return rb - ra
      } else {
        if (strategy === 'cache_first') {
          const aHome = machineHome && a.node_key === machineHome ? 0 : 1
          const bHome = machineHome && b.node_key === machineHome ? 0 : 1
          if (aHome !== bHome) return aHome - bHome

          const aOcc = this._isOccupiedByForeignSession(a, scopedSessionKey, machineId, idleWindowMs, now) ? 1 : 0
          const bOcc = this._isOccupiedByForeignSession(b, scopedSessionKey, machineId, idleWindowMs, now) ? 1 : 0
          if (aOcc !== bOcc) return aOcc - bOcc
        }
        // balanced (weighted load-normalized)
        const la = a.in_flight / a.sub_weight
        const lb = b.in_flight / b.sub_weight
        if (Math.abs(la - lb) > 1e-9) return la - lb
      }

      if (a.sink_seq !== b.sink_seq) return a.sink_seq - b.sink_seq
      if (a.quota_headroom_bps !== b.quota_headroom_bps) {
        return b.quota_headroom_bps - a.quota_headroom_bps
      }
      if (a.member_order !== b.member_order) return a.member_order - b.member_order
      return a.node_key.localeCompare(b.node_key)
    })

    // Clamped Smooth Weighted Round Robin (SWRR) among exact top-tier equals for `balanced` / `cache_first`.
    if (!mutateSwrr || sorted.length <= 1 || strategy === 'ordered' || strategy === 'fill') {
      return sorted
    }
    const top = sorted[0]
    const topPeers = sorted.filter(
      (c) =>
        c.restricted_band === top.restricted_band &&
        c.member_role === top.member_role &&
        c.weight_tier === top.weight_tier &&
        Math.abs(c.in_flight / c.sub_weight - top.in_flight / top.sub_weight) <= 1e-9,
    )
    if (topPeers.length <= 1) return sorted

    const bucketKey = `${pool.id}:${top.member_role}:${top.weight_tier}`
    let round = this.swrrStates.get(bucketKey)
    if (!round) {
      round = { currents: new Map() }
      this.swrrStates.set(bucketKey, round)
    }

    let totalWeight = 0
    let best = null
    let bestCurrent = -Infinity
    for (const peer of topPeers) {
      totalWeight += peer.sub_weight
      const next = (round.currents.get(peer.node_key) ?? 0) + peer.sub_weight
      round.currents.set(peer.node_key, next)
      if (next > bestCurrent) {
        bestCurrent = next
        best = peer
      }
    }
    if (best) {
      round.currents.set(best.node_key, round.currents.get(best.node_key) - totalWeight)
      return [best, ...sorted.filter((c) => c.node_key !== best.node_key)]
    }
    return sorted
  }

  _trySelect(req, { mutateSwrr = true } = {}) {
    const now = this._now()
    this.reapExpired()

    const poolId = req.origin_pool_id || 'default'
    let pool = this.pools.get(poolId)
    if (!pool || !pool.enabled) {
      throw new SchedulerError('pool_not_found', `pool '${poolId}' not found or disabled`, 404)
    }

    const modelFamily = req.model_family || 'claude'
    const sessionId = req.session_id || ''
    const machineId = req.machine_id || null
    const scopedSessionKey = sessionId ? this._scopedSessionKey(pool.id, modelFamily, sessionId) : null
    const scopedMachineKey = machineId ? this._scopedMachineKey(pool.id, modelFamily, machineId) : null

    // Read live L1 session stick & L2 machine stick.
    let sessionStick = null
    if (pool.session_sticky_enabled && scopedSessionKey) {
      const s = this.sessionSticks.get(scopedSessionKey)
      if (s && s.expires_at_ms >= now) sessionStick = s
      else if (s) this.sessionSticks.delete(scopedSessionKey)
    }
    let machineHome = null
    if (pool.machine_sticky_enabled && scopedMachineKey) {
      const m = this.machineSticks.get(scopedMachineKey)
      if (m && m.expires_at_ms >= now) machineHome = m.home_node
      else if (m) this.machineSticks.delete(scopedMachineKey)
    }

    // Evaluate pool (and fallback pool once if needed).
    const poolsToTry = [pool]
    if (pool.fallback_pool_id && this.pools.has(pool.fallback_pool_id)) {
      poolsToTry.push(this.pools.get(pool.fallback_pool_id))
    }

    let lastRejected = []
    for (const candidatePool of poolsToTry) {
      const { admitted, rejected } = this._admitCandidates(candidatePool, req, now)
      lastRejected = rejected

      // Sticky L1 hit check with R7 sticky-escape quality check.
      if (sessionStick && candidatePool.id === pool.id) {
        const homeCand = admitted.find((c) => c.node_key === sessionStick.pinned_node)
        if (homeCand) {
          const rt = homeCand.rt
          const escapeCooldown = rt.escapeCooldownUntilBySession.get(scopedSessionKey) ?? 0
          const badQuality =
            pool.sticky_escape_enabled &&
            now >= escapeCooldown &&
            ((rt.ttftEwmaMs > pool.sticky_escape_ttft_ms && rt.totalRequests >= 3) ||
              (rt.errorRateEwma > pool.sticky_escape_error_rate && rt.totalRequests >= 3))

          if (!badQuality) {
            return {
              pool: candidatePool,
              selected: homeCand,
              reason: 'sticky_l1_hit',
              stoodIn: false,
              keepSessionPin: true,
              priorNodeKey: sessionStick.pinned_node,
              priorGeneration: sessionStick.generation,
              rejected,
              ranked: [homeCand],
            }
          }
          // Quality escape: remember cooldown so we don't ping-pong.
          if (mutateSwrr) {
            rt.escapeCooldownUntilBySession.set(
              scopedSessionKey,
              now + pool.sticky_escape_cooldown_ms,
            )
          }
        }
      }

      const ranked = this._rankCandidates(candidatePool, admitted, {
        machineHome,
        scopedSessionKey,
        machineId,
        now,
        mutateSwrr,
      })

      if (ranked.length > 0) {
        const selected = ranked[0]
        const spilledFromBusyHome =
          Boolean(sessionStick) &&
          sessionStick.pinned_node !== selected.node_key &&
          rejected.some((r) => r.node_key === sessionStick.pinned_node && r.reason === 'slot_busy')

        return {
          pool: candidatePool,
          selected,
          reason: spilledFromBusyHome ? 'sticky_l1_busy_spill' : machineHome === selected.node_key ? 'sticky_l2_hit' : 'tier_rank',
          stoodIn: spilledFromBusyHome,
          keepSessionPin: spilledFromBusyHome ? true : req.session_affinity_first !== false,
          priorNodeKey: sessionStick?.pinned_node ?? null,
          priorGeneration: sessionStick?.generation ?? 0,
          rejected,
          ranked,
        }
      }
    }

    return {
      pool,
      selected: null,
      reason: 'no_available_node',
      rejected: lastRejected,
      ranked: [],
    }
  }

  _acquireSessionGate(scopedSessionKey, timeoutMs, maxQueue) {
    if (!scopedSessionKey) return Promise.resolve({ waitMs: 0, release: () => {} })
    const start = this._now()
    let gate = this.sessionGates.get(scopedSessionKey)
    if (!gate) {
      gate = { holder: false, waiters: [] }
      this.sessionGates.set(scopedSessionKey, gate)
    }

    const makeRelease = () => {
      let done = false
      return () => {
        if (done) return
        done = true
        const next = gate.waiters.shift()
        if (next) {
          clearTimeout(next.timer)
          next.resolve({ waitMs: this._now() - next.enqueuedAt, release: makeRelease() })
        } else {
          gate.holder = false
          this.sessionGates.delete(scopedSessionKey)
        }
      }
    }

    if (!gate.holder) {
      gate.holder = true
      return Promise.resolve({ waitMs: 0, release: makeRelease() })
    }

    if (gate.waiters.length >= maxQueue) {
      return Promise.reject(new SchedulerError('session_queue_full', 'same session queue is full', 429, 2))
    }

    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject, enqueuedAt: start, timer: null }
      waiter.timer = setTimeout(() => {
        const idx = gate.waiters.indexOf(waiter)
        if (idx >= 0) gate.waiters.splice(idx, 1)
        reject(new SchedulerError('session_queue_timeout', 'timed out waiting for session turn', 504, 2))
      }, timeoutMs)
      gate.waiters.push(waiter)
    })
  }

  async acquire(req = {}) {
    const poolId = req.origin_pool_id || 'default'
    const pool = this.pools.get(poolId)
    if (!pool || !pool.enabled) {
      throw new SchedulerError('pool_not_found', `pool '${poolId}' not found or disabled`, 404)
    }

    const modelFamily = req.model_family || 'claude'
    const sessionId = req.session_id || ''
    const scopedSessionKey =
      sessionId && !req.skip_session_gate
        ? this._scopedSessionKey(pool.id, modelFamily, sessionId)
        : null

    const gateTimeout = Math.min(pool.session_queue_timeout_ms, req.max_wait_ms ?? pool.session_queue_timeout_ms)
    const gateHandle = await this._acquireSessionGate(scopedSessionKey, gateTimeout, pool.session_queue_max)

    try {
      const first = this._trySelect(req, { mutateSwrr: true })
      if (first.selected) {
        return this._issueLease(req, first, gateHandle)
      }

      const onlyBusy =
        first.rejected.length > 0 && first.rejected.every((r) => r.reason === 'slot_busy' || r.reason === 'kernel_busy')
      const waitBudget = Math.min(pool.queue_wait_ms, req.max_wait_ms ?? pool.queue_wait_ms)

      if (req.no_queue || !onlyBusy || waitBudget <= 0) {
        gateHandle.release()
        const code = onlyBusy ? 'slot_busy' : 'no_available_node'
        throw new SchedulerError(code, `no available node in pool '${pool.id}'`, onlyBusy ? 503 : 503, 2, {
          rejected: first.rejected,
        })
      }

      if (this.poolWaiters.length >= pool.queue_max) {
        gateHandle.release()
        throw new SchedulerError('pool_queue_full', 'scheduler pool queue full', 503, 3)
      }

      const selectedResult = await new Promise((resolve, reject) => {
        const waiter = {
          poolId: pool.id,
          req,
          resolve: (res) => resolve(res),
          reject,
          timer: null,
        }
        waiter.timer = setTimeout(() => {
          const idx = this.poolWaiters.indexOf(waiter)
          if (idx >= 0) this.poolWaiters.splice(idx, 1)
          reject(new SchedulerError('queue_timeout', 'timed out waiting for free slot', 503, 2))
        }, waitBudget)
        this.poolWaiters.push(waiter)
      })

      return this._issueLease(req, selectedResult, gateHandle)
    } catch (err) {
      gateHandle.release()
      throw err
    }
  }

  _issueLease(req, result, gateHandle) {
    const now = this._now()
    const cand = result.selected
    const rt = cand.rt
    const modelFamily = req.model_family || 'claude'
    const scopedSessionKey = req.session_id
      ? this._scopedSessionKey(result.pool.id, modelFamily, req.session_id)
      : null

    rt.inFlight++
    if (scopedSessionKey) {
      rt.activeSessions.set(scopedSessionKey, (rt.activeSessions.get(scopedSessionKey) ?? 0) + 1)
    }

    const leaseId = `lease_${crypto.randomBytes(12).toString('hex')}`
    const lease = {
      lease_id: leaseId,
      request_id: req.request_id || `req_${crypto.randomBytes(6).toString('hex')}`,
      attempt_no: req.attempt_no ?? 1,
      pool_id: result.pool.id,
      model_family: modelFamily,
      session_id: req.session_id || '',
      scoped_session_key: scopedSessionKey,
      machine_id: req.machine_id || null,
      node_key: cand.node_key,
      node_type: cand.node_type,
      node_id: cand.node_id,
      created_at_ms: now,
      expires_at_ms: now + this.leaseTtlMs,
      committed: false,
      stood_in: result.stoodIn,
      keep_session_pin: result.keepSessionPin,
      prior_node_key: result.priorNodeKey,
      prior_generation: result.priorGeneration,
      gateRelease: gateHandle.release,
    }
    this.leases.set(leaseId, lease)

    return {
      lease_id: leaseId,
      lease_ttl_ms: this.leaseTtlMs,
      selected_node: {
        node_key: cand.node_key,
        node_type: cand.node_type,
        node_id: cand.node_id,
      },
      resolved_pool_id: result.pool.id,
      stood_in: result.stoodIn,
      keep_session_pin: result.keepSessionPin,
      session_gate_wait_ms: gateHandle.waitMs,
      prior_node_key: result.priorNodeKey,
      prior_generation: result.priorGeneration,
      explain: {
        reason: result.reason,
        rejected_count: result.rejected.length,
        rejected: result.rejected,
        ranked_order: result.ranked.map((c) => ({
          node_key: c.node_key,
          restricted_band: c.restricted_band,
          weight_tier: c.weight_tier,
          in_flight: c.in_flight,
        })),
      },
    }
  }

  heartbeat(req = {}) {
    const now = this._now()
    let renewed = 0
    const missing = []
    for (const id of req.lease_ids || []) {
      const lease = this.leases.get(id)
      if (!lease) missing.push(id)
      else {
        lease.expires_at_ms = now + this.leaseTtlMs
        renewed++
      }
    }
    return { ok: true, renewed, missing }
  }

  /** Strict two-phase commit: once committed, cross-node switch/replay is forbidden. */
  commit(req = {}) {
    const now = this._now()
    const lease = this.leases.get(req.lease_id)
    if (!lease) {
      return { ok: true, committed: false, already_committed: false, lease_found: false }
    }
    if (lease.committed) {
      return { ok: true, committed: true, already_committed: true, lease_found: true }
    }
    lease.committed = true
    lease.expires_at_ms = now + this.leaseTtlMs

    const pool = this.pools.get(lease.pool_id)
    const rt = this._getOrCreateRuntime(lease.node_key)
    if (pool && lease.scoped_session_key && pool.session_sticky_enabled) {
      // If stood_in (spilled from busy home), preserve the home pin so future turns return home.
      if (!(lease.stood_in && lease.keep_session_pin && lease.prior_node_key)) {
        const prev = this.sessionSticks.get(lease.scoped_session_key)
        this.sessionSticks.set(lease.scoped_session_key, {
          pinned_node: lease.node_key,
          node_type: lease.node_type,
          node_id: lease.node_id,
          machine_id: lease.machine_id,
          stood_in: false,
          bound_at_ms: prev?.pinned_node === lease.node_key ? prev.bound_at_ms : now,
          last_seen_ms: now,
          expires_at_ms: now + pool.session_ttl_seconds * 1000,
          hits: prev?.pinned_node === lease.node_key ? prev.hits + 1 : 1,
          generation: prev ? prev.generation + 1 : 1,
        })
      }
      // Update bounded top-4 recent sessions ring for O(1) idle_first.
      rt.recentSessions = [
        { key: lease.scoped_session_key, machineId: lease.machine_id, lastMs: now },
        ...rt.recentSessions.filter((r) => r.key !== lease.scoped_session_key),
      ].slice(0, DEFAULT_RECENT_RING_MAX)
      rt.lastRecentSessionMs = now
    }

    if (pool && lease.machine_id && pool.machine_sticky_enabled) {
      const mKey = this._scopedMachineKey(lease.pool_id, lease.model_family, lease.machine_id)
      const prev = this.machineSticks.get(mKey)
      this.machineSticks.set(mKey, {
        home_node: lease.node_key,
        node_type: lease.node_type,
        node_id: lease.node_id,
        bound_at_ms: prev?.home_node === lease.node_key ? prev.bound_at_ms : now,
        last_seen_ms: now,
        expires_at_ms: now + pool.machine_ttl_seconds * 1000,
        hits: prev?.home_node === lease.node_key ? prev.hits + 1 : 1,
        generation: prev ? prev.generation + 1 : 1,
      })
    }

    return { ok: true, committed: true, already_committed: false, lease_found: true }
  }

  _recordOutcome(lease, report = {}) {
    const now = this._now()
    const rt = this._getOrCreateRuntime(lease.node_key)
    const outcome = report.outcome || (report.error_class ? 'error' : 'ok')

    // Passive quota headers update (zero active polling).
    const qh = report.quota_headers
    if (qh) {
      if (qh.quota_util_5h_pct !== undefined && qh.quota_util_5h_pct !== null) {
        rt.quotaUtil5hPct = Number(qh.quota_util_5h_pct)
      }
      if (qh.quota_util_7d_pct !== undefined && qh.quota_util_7d_pct !== null) {
        rt.quotaUtil7dPct = Number(qh.quota_util_7d_pct)
      }
      if (qh.reset_5h_at_ms ?? qh.resets_at_ms) {
        rt.quotaReset5hAtMs = qh.reset_5h_at_ms ?? qh.resets_at_ms
      }
      if (qh.reset_7d_at_ms) rt.quotaReset7dAtMs = qh.reset_7d_at_ms
      if (qh.rejected_5h) rt.quotaUtil5hPct = 100
      if (qh.rejected_7d) rt.quotaUtil7dPct = 100
    }

    rt.totalRequests++
    if (typeof report.ttft_ms === 'number' && report.ttft_ms > 0) {
      rt.ttftEwmaMs = rt.ttftEwmaMs === 0 ? report.ttft_ms : rt.ttftEwmaMs * (1 - EWMA_ALPHA) + report.ttft_ms * EWMA_ALPHA
    }

    if (outcome === 'ok') {
      rt.errorRateEwma = rt.errorRateEwma * (1 - EWMA_ALPHA)
      rt.ladderStep = 0
      rt.sinkSeq = 0
      return
    }

    const errClass = report.error_class
    // Protocol/client bugs or caller aborts do NOT penalize node health.
    if (
      outcome === 'aborted' ||
      errClass === ErrorClass.CLIENT_4XX ||
      errClass === ErrorClass.REQUEST_PROTOCOL ||
      errClass === ErrorClass.CONTEXT_TOO_LONG
    ) {
      return
    }

    rt.totalErrors++
    rt.errorRateEwma = rt.errorRateEwma * (1 - EWMA_ALPHA) + EWMA_ALPHA

    if (errClass === ErrorClass.AUTH_ERROR) {
      rt.authRequired = true
      rt.unschedulableReason = 'auth_required'
      return
    }

    if (errClass === ErrorClass.QUOTA_EXHAUSTED) {
      const resetMs = qh?.reset_5h_at_ms ?? qh?.resets_at_ms ?? now + 300_000
      rt.cooldownUntilMs = Math.max(rt.cooldownUntilMs, resetMs)
      return
    }

    if (errClass === ErrorClass.RATE_LIMIT_429) {
      rt.sinkSeq = this.sinkSeqCounter++
      const retryMs = report.retry_after_sec ? report.retry_after_sec * 1000 : COOLDOWN_LADDER_MS[Math.min(rt.ladderStep, COOLDOWN_LADDER_MS.length - 1)]
      rt.cooldownUntilMs = Math.max(rt.cooldownUntilMs, now + retryMs)
      rt.ladderStep = Math.min(rt.ladderStep + 1, COOLDOWN_LADDER_MS.length - 1)
      return
    }

    if (
      errClass === ErrorClass.OVERLOADED_529 ||
      errClass === ErrorClass.SERVER_5XX ||
      errClass === ErrorClass.TIMEOUT ||
      outcome === 'timeout'
    ) {
      const retryMs = report.retry_after_sec ? report.retry_after_sec * 1000 : COOLDOWN_LADDER_MS[Math.min(rt.ladderStep, 2)]
      rt.cooldownUntilMs = Math.max(rt.cooldownUntilMs, now + retryMs)
      rt.ladderStep = Math.min(rt.ladderStep + 1, COOLDOWN_LADDER_MS.length - 1)
    }
  }

  _freeLease(lease) {
    this.leases.delete(lease.lease_id)
    const rt = this.runtime.get(lease.node_key)
    if (rt) {
      rt.inFlight = Math.max(0, rt.inFlight - 1)
      if (lease.scoped_session_key) {
        const cur = rt.activeSessions.get(lease.scoped_session_key) ?? 0
        if (cur <= 1) rt.activeSessions.delete(lease.scoped_session_key)
        else rt.activeSessions.set(lease.scoped_session_key, cur - 1)
      }
    }
    lease.gateRelease?.()
    this._wakePoolWaiters()
  }

  release(req = {}) {
    const lease = this.leases.get(req.lease_id)
    if (!lease) return { ok: true, released: false }
    this._recordOutcome(lease, req)
    this._freeLease(lease)
    return { ok: true, released: true }
  }

  async switch(req = {}) {
    const oldLease = this.leases.get(req.release_lease_id)
    if (!oldLease) {
      throw new SchedulerError('lease_not_found', `lease '${req.release_lease_id}' not found`, 404)
    }
    if (oldLease.committed) {
      throw new SchedulerError(
        'lease_already_committed',
        'cross-node switch is forbidden after first visible byte is committed',
        409,
      )
    }

    const failedNode = oldLease.node_key
    this._recordOutcome(oldLease, { ...(req.failure || {}), outcome: 'error' })
    this._freeLease(oldLease)

    const nextReq = {
      ...(req.next_attempt || {}),
      attempt_no: (req.next_attempt?.attempt_no ?? oldLease.attempt_no + 1),
      transient_tried_nodes: [
        ...(req.next_attempt?.transient_tried_nodes || []),
        failedNode,
      ],
    }
    return this.acquire(nextReq)
  }

  _wakePoolWaiters() {
    if (this.poolWaiters.length === 0) return
    let i = 0
    while (i < this.poolWaiters.length) {
      const waiter = this.poolWaiters[i]
      let res
      try {
        res = this._trySelect(waiter.req, { mutateSwrr: true })
      } catch (err) {
        clearTimeout(waiter.timer)
        this.poolWaiters.splice(i, 1)
        waiter.reject(err)
        continue
      }
      if (res.selected) {
        clearTimeout(waiter.timer)
        this.poolWaiters.splice(i, 1)
        waiter.resolve(res)
      } else {
        i++
      }
    }
  }

  reapExpired() {
    const now = this._now()
    let reaped = 0
    for (const lease of [...this.leases.values()]) {
      if (now >= lease.expires_at_ms) {
        this._freeLease(lease)
        reaped++
      }
    }
    for (const [k, s] of this.sessionSticks.entries()) {
      if (now > s.expires_at_ms) this.sessionSticks.delete(k)
    }
    for (const [k, m] of this.machineSticks.entries()) {
      if (now > m.expires_at_ms) this.machineSticks.delete(k)
    }
    for (const rt of this.runtime.values()) {
      if (rt.cooldownUntilMs > 0 && now >= rt.cooldownUntilMs) {
        rt.cooldownUntilMs = 0
      }
    }
    return reaped
  }

  explain(req = {}) {
    const res = this._trySelect(req, { mutateSwrr: false })
    return {
      ok: true,
      selected_node: res.selected ? res.selected.node_key : null,
      reason: res.reason,
      rejected: res.rejected,
      ranked_order: res.ranked.map((c) => ({
        node_key: c.node_key,
        restricted_band: c.restricted_band,
        weight_tier: c.weight_tier,
        sub_weight: c.sub_weight,
        in_flight: c.in_flight,
        max_concurrency: c.max_concurrency,
        quota_headroom_bps: c.quota_headroom_bps,
      })),
    }
  }

  health() {
    return {
      ok: true,
      bootstrapped: this.bootstrapped,
      role: 'leader',
      config_version: this.configVersion,
      epoch: this.epoch,
      active_leases: this.leases.size,
      active_session_gates: this.sessionGates.size,
      dirty_deltas: 0,
      uptime_ms: this._now() - this.startedAtMs,
    }
  }

  listSticky({ pool_id, scope_kind } = {}) {
    const bindings = []
    if (!scope_kind || scope_kind === 'session') {
      for (const [key, s] of this.sessionSticks.entries()) {
        const [p, family, id] = key.split('::')
        if (pool_id && p !== pool_id) continue
        bindings.push({ scope_kind: 'session', pool_id: p, model_family: family, identity_id: id, ...s })
      }
    }
    if (!scope_kind || scope_kind === 'machine') {
      for (const [key, m] of this.machineSticks.entries()) {
        const [p, family, id] = key.split('::')
        if (pool_id && p !== pool_id) continue
        bindings.push({ scope_kind: 'machine', pool_id: p, model_family: family, identity_id: id, ...m })
      }
    }
    return { ok: true, bindings }
  }

  deleteSticky({ pool_id, scope_kind, session_id } = {}) {
    let deleted = 0
    if (!scope_kind || scope_kind === 'session') {
      for (const k of [...this.sessionSticks.keys()]) {
        const [p, , id] = k.split('::')
        if (pool_id && p !== pool_id) continue
        if (session_id && id !== session_id) continue
        this.sessionSticks.delete(k)
        deleted++
      }
    }
    return { ok: true, deleted }
  }

  live() {
    const now = this._now()
    const nodes = []
    for (const [nodeKey, cfg] of this.nodes.entries()) {
      const rt = this._getOrCreateRuntime(nodeKey)
      nodes.push({
        node_key: nodeKey,
        node_id: cfg.node_id,
        enabled: cfg.enabled,
        offline: rt.offline,
        auth_required: rt.authRequired,
        schedulable: rt.schedulable,
        unschedulable_reason: rt.unschedulableReason,
        in_flight: rt.inFlight,
        max_concurrency: this._effectiveMaxConcurrency(cfg, rt),
        cooldown_remaining_ms: Math.max(0, rt.cooldownUntilMs - now),
        quota_util_5h_pct: rt.quotaUtil5hPct,
        quota_util_7d_pct: rt.quotaUtil7dPct,
        ttft_ewma_ms: Math.round(rt.ttftEwmaMs),
        error_rate_ewma: Number(rt.errorRateEwma.toFixed(3)),
        total_requests: rt.totalRequests,
        total_errors: rt.totalErrors,
      })
    }
    return {
      ok: true,
      config_version: this.configVersion,
      active_leases: this.leases.size,
      pool_waiters: this.poolWaiters.length,
      sticky_sessions: this.sessionSticks.size,
      sticky_machines: this.machineSticks.size,
      nodes,
    }
  }
}
