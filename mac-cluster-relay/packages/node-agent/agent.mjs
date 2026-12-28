/**
 * Mac mini `node-agent` daemon.
 * Connects OUTWARD to the Linux Gateway's `/ws/node` (NAT/home-broadband friendly),
 * registers node capacity, pushes passive heartbeats, and dispatches turns to `LocalSessionPool`.
 */
import { FrameType, parseFrame } from '../protocol/frames.mjs'
import { connectWebSocket } from '../protocol/ws.mjs'
import { probeSupportedModels, probeUsage } from './drivers/claude-agent-sdk.mjs'
import { LocalSessionPool } from './session-pool.mjs'

export class NodeAgent {
  constructor({
    nodeId,
    gatewayUrl,
    nodeToken = '',
    poolId = 'default',
    weightTier = 5,
    subWeight = 10,
    maxConcurrency = 2,
    idleTtlMs = 5 * 60_000,
    authMode = 'keychain_local',
    apiKey = '',
    driver = 'claude',
    driverOptions = {},
    heartbeatIntervalMs = 10_000,
    reconnectBaseMs = 500,
    reconnectMaxMs = 15_000,
  } = {}) {
    if (!nodeId) throw new Error('nodeId required')
    if (!gatewayUrl) throw new Error('gatewayUrl required')

    this.nodeId = nodeId
    this.gatewayUrl = gatewayUrl
    this.nodeToken = nodeToken
    this.poolId = poolId
    this.weightTier = weightTier
    this.subWeight = subWeight
    this.maxConcurrency = maxConcurrency
    this.authMode = authMode
    this.apiKey = apiKey
    this.driver = driver
    this.driverOptions = driverOptions
    this.heartbeatIntervalMs = heartbeatIntervalMs
    this.reconnectBaseMs = reconnectBaseMs
    this.reconnectMaxMs = reconnectMaxMs

    this.pool = new LocalSessionPool({
      nodeId,
      maxConcurrency,
      idleTtlMs,
      driver,
      driverOptions: { authMode, apiKey, ...driverOptions },
    })

    this.ws = null
    this._stopped = false
    this._hbTimer = null
    this._reconnectAttempt = 0
    this._reconnectTimer = null
    this._readyResolvers = []
    this._modelsProbe = null
    this._usageProbe = null
    this._lastUsageQueryMs = 0
    this.usageCooldownMs = Math.max(60_000, Number(process.env.USAGE_QUERY_COOLDOWN_MS || 10 * 60_000))
  }

  waitUntilRegistered(timeoutMs = 5_000) {
    if (this.ws?.isOpen && this._registered) return Promise.resolve()
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('node_register_timeout')), timeoutMs)
      this._readyResolvers.push(() => { clearTimeout(timer); resolve() })
    })
  }

  async start() {
    this._stopped = false
    this._connect()
  }

  async stop() {
    this._stopped = true
    clearInterval(this._hbTimer)
    clearTimeout(this._reconnectTimer)
    this.ws?.close(1000, 'node_agent_shutdown')
    this.ws = null
    await this.pool.shutdown()
  }

  _send(frame) {
    if (this.ws?.isOpen) {
      return this.ws.sendJson(frame)
    }
    return false
  }

  async _connect() {
    if (this._stopped) return
    this._registered = false
    try {
      const ws = await connectWebSocket(this.gatewayUrl, {
        headers: {
          'x-node-id': this.nodeId,
          ...(this.nodeToken ? { 'x-node-token': this.nodeToken } : {}),
        },
      })
      if (this._stopped) {
        ws.close(1000, 'stopped')
        return
      }
      this.ws = ws
      this._reconnectAttempt = 0

      ws.onMessage((raw) => this._handleMessage(raw))
      ws.onClose(() => {
        clearInterval(this._hbTimer)
        this._registered = false
        if (this.ws === ws) this.ws = null
        if (!this._stopped) this._scheduleReconnect()
      })
      ws.onError(() => {})

      this._send({
        type: FrameType.REGISTER,
        node_id: this.nodeId,
        node_type: 'claude_vm',
        pool_id: this.poolId,
        weight_tier: this.weightTier,
        sub_weight: this.subWeight,
        max_concurrency: this.maxConcurrency,
        auth_mode: this.authMode,
        auth_required: this.pool.authRequired,
        live_sessions: this.pool.liveSessionIds(),
        agent_version: '0.1.0',
      })
    } catch {
      if (!this._stopped) this._scheduleReconnect()
    }
  }

  _scheduleReconnect() {
    const delay = Math.min(this.reconnectMaxMs, this.reconnectBaseMs * Math.pow(2, this._reconnectAttempt++))
    this._reconnectTimer = setTimeout(() => this._connect(), delay)
    this._reconnectTimer.unref?.()
  }

  _handleMessage(raw) {
    let frame
    try {
      frame = parseFrame(raw)
    } catch {
      return
    }

    if (frame.type === FrameType.REGISTERED) {
      this._registered = true
      const hbMs = Math.min(this.heartbeatIntervalMs, frame.heartbeat_interval_ms || this.heartbeatIntervalMs)
      clearInterval(this._hbTimer)
      this._hbTimer = setInterval(() => this._sendHeartbeat(), Math.max(500, hbMs))
      this._hbTimer.unref?.()
      const resolvers = this._readyResolvers.splice(0)
      for (const r of resolvers) r()
      void this.refreshModels()
      return
    }

    if (frame.type === FrameType.MODELS_REQUEST) {
      void this.refreshModels()
      return
    }

    if (frame.type === FrameType.USAGE_REQUEST) {
      void this.queryUsageOnDemand(frame.request_id || '')
      return
    }

    if (frame.type === FrameType.TURN_START) {
      void this.pool.runTurn(frame, (outFrame) => this._send(outFrame))
      return
    }

    if (frame.type === FrameType.TURN_RESUME_TOOLS) {
      void this.pool.resumeTools(frame, (outFrame) => this._send(outFrame))
      return
    }

    if (frame.type === FrameType.TURN_CANCEL) {
      void this.pool.cancelTurn(frame.request_id)
      return
    }

    if (frame.type === FrameType.SESSION_CLOSE) {
      void this.pool.closeSession(frame.session_id)
      return
    }

    if (frame.type === FrameType.ACK) {
      this.pool.ack(frame.request_id, frame.seq)
    }
  }

  async refreshModels() {
    if (this.driver !== 'agent-sdk' || this._stopped) return
    if (this._modelsProbe) return this._modelsProbe
    this._modelsProbe = (async () => {
      try {
        const models = await probeSupportedModels({
          claudeBin: this.driverOptions.claudeBin || '',
          remoteClaudeBin: this.driverOptions.remoteClaudeBin || '',
          authMode: this.authMode,
          apiKey: this.apiKey,
          cwd: this.pool.workspaceRoot,
        })
        if (models.length > 0) {
          this._send({
            type: FrameType.MODELS_REPORT,
            node_id: this.nodeId,
            models,
            fetched_at_ms: Date.now(),
          })
        }
      } catch (err) {
        console.warn(`[node-agent] ${this.nodeId} failed to probe supportedModels: ${err?.message || err}`)
      } finally {
        this._modelsProbe = null
      }
    })()
    return this._modelsProbe
  }

  async queryUsageOnDemand(requestId) {
    // Strictly manual on-demand trigger; never runs automatically on a timer or heartbeat.
    if (this.driver !== 'agent-sdk' || this._stopped) {
      this._send({
        type: FrameType.USAGE_REPORT,
        request_id: requestId,
        node_id: this.nodeId,
        ok: false,
        error: 'usage_requires_agent_sdk_driver',
        fetched_at_ms: Date.now(),
      })
      return
    }
    const now = Date.now()
    const elapsed = now - this._lastUsageQueryMs
    if (this._lastUsageQueryMs > 0 && elapsed < this.usageCooldownMs) {
      const retryAfterSec = Math.ceil((this.usageCooldownMs - elapsed) / 1000)
      this._send({
        type: FrameType.USAGE_REPORT,
        request_id: requestId,
        node_id: this.nodeId,
        ok: false,
        code: 'cooldown',
        retry_after_sec: retryAfterSec,
        error: `节点查额度冷却中，请 ${retryAfterSec} 秒后再试`,
        fetched_at_ms: now,
      })
      return
    }
    if (this._usageProbe) return this._usageProbe
    this._lastUsageQueryMs = now
    this._usageProbe = (async () => {
      try {
        const usage = await probeUsage({
          claudeBin: this.driverOptions.claudeBin || '',
          remoteClaudeBin: this.driverOptions.remoteClaudeBin || '',
          authMode: this.authMode,
          apiKey: this.apiKey,
          cwd: this.pool.workspaceRoot,
        })
        if (usage.five_hour?.utilization_pct != null) {
          this.pool.lastQuota.quota_util_5h_pct = usage.five_hour.utilization_pct
        }
        if (usage.five_hour?.resets_at_ms != null) {
          this.pool.lastQuota.reset_5h_at_ms = usage.five_hour.resets_at_ms
        }
        if (usage.seven_day?.utilization_pct != null) {
          this.pool.lastQuota.quota_util_7d_pct = usage.seven_day.utilization_pct
        }
        if (usage.seven_day?.resets_at_ms != null) {
          this.pool.lastQuota.reset_7d_at_ms = usage.seven_day.resets_at_ms
        }
        this._send({
          type: FrameType.USAGE_REPORT,
          request_id: requestId,
          node_id: this.nodeId,
          ok: true,
          usage,
          fetched_at_ms: usage.fetched_at_ms,
        })
      } catch (err) {
        // Release cooldown on local failure so admin can retry after fixing the issue.
        this._lastUsageQueryMs = 0
        this._send({
          type: FrameType.USAGE_REPORT,
          request_id: requestId,
          node_id: this.nodeId,
          ok: false,
          error: err?.message || String(err),
          fetched_at_ms: Date.now(),
        })
      } finally {
        this._usageProbe = null
      }
    })()
    return this._usageProbe
  }

  _sendHeartbeat() {
    // Purely local + passive observations. Never calls /api/oauth/usage or Keychain.
    this._send({
      type: FrameType.HEARTBEAT,
      node_id: this.nodeId,
      schedulable: !this.pool.authRequired,
      auth_required: this.pool.authRequired,
      in_flight: this.pool.inFlight,
      live_sessions: this.pool.liveSessionIds(),
      ...(this.pool.lastQuota.quota_util_5h_pct !== undefined
        ? { quota_util_5h_pct: this.pool.lastQuota.quota_util_5h_pct }
        : {}),
      ...(this.pool.lastQuota.reset_5h_at_ms !== undefined
        ? { quota_reset_5h_at_ms: this.pool.lastQuota.reset_5h_at_ms }
        : {}),
      ...(this.pool.lastQuota.quota_util_7d_pct !== undefined
        ? { quota_util_7d_pct: this.pool.lastQuota.quota_util_7d_pct }
        : {}),
      ...(this.pool.lastQuota.reset_7d_at_ms !== undefined
        ? { quota_reset_7d_at_ms: this.pool.lastQuota.reset_7d_at_ms }
        : {}),
    })
  }
}
