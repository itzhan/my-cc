/**
 * Reverse WebSocket Node Hub for Mac mini `node-agent` connections.
 * Multiplexes concurrent `turn.start` / `turn.event` / `turn.cancel` streams
 * over a single persistent connection per Mac mini.
 */
import crypto from 'node:crypto'
import { ErrorClass, FrameType, normalizeNodeKey, parseFrame, TurnEventKind } from '../protocol/frames.mjs'
import { upgradeWebSocket } from '../protocol/ws.mjs'

function safeEqual(a, b) {
  const ba = Buffer.from(String(a || ''))
  const bb = Buffer.from(String(b || ''))
  if (ba.length !== bb.length || ba.length === 0) return false
  return crypto.timingSafeEqual(ba, bb)
}

export class NodeHub {
  constructor({ scheduler, nodeToken = '', defaultPoolId = 'default', heartbeatTimeoutMs = 30_000, logger = console } = {}) {
    this.scheduler = scheduler // Vm2ApiScheduler (for upsertNode / markNodeOffline) or null
    this.schedulerClient = null
    this.nodeToken = nodeToken
    this.defaultPoolId = defaultPoolId
    this.heartbeatTimeoutMs = heartbeatTimeoutMs
    this.logger = logger

    this.connections = new Map() // nodeKey -> { ws, nodeId, nodeKey, lastSeenMs, liveSessions, meta }
    this.knownNodes = new Map() // nodeKey -> BackendNodeConfig (synced into real Rust kin-scheduler)
    this.configVersion = 1
    this.epoch = ''
    this.inflight = new Map() // requestId -> { nodeKey, onEvent, closed, lastSeq }
    this._sweeper = setInterval(() => this._sweepStaleNodes(), Math.min(10_000, Math.max(1_000, heartbeatTimeoutMs / 3)))
    this._sweeper.unref?.()
  }

  setSchedulerClient(client, { epoch = '', configVersion = 1 } = {}) {
    this.schedulerClient = client
    if (epoch) this.epoch = epoch
    this.configVersion = configVersion
  }

  buildConfigSnapshot() {
    const nodes = [...this.knownNodes.values()]
    const poolsMap = new Map()
    poolsMap.set(this.defaultPoolId, {
      id: this.defaultPoolId,
      slug: this.defaultPoolId,
      name: this.defaultPoolId,
      enabled: true,
      provider_scope: 'anthropic',
      intra_tier_strategy: 'balanced',
      session_sticky_enabled: true,
      machine_sticky_enabled: true,
      members: [],
    })
    let idx = 0
    for (const node of nodes) {
      const pid = node._pool_id || this.defaultPoolId
      if (!poolsMap.has(pid)) {
        poolsMap.set(pid, {
          id: pid,
          slug: pid,
          name: pid,
          enabled: true,
          provider_scope: 'anthropic',
          intra_tier_strategy: 'balanced',
          session_sticky_enabled: true,
          machine_sticky_enabled: true,
          members: [],
        })
      }
      poolsMap.get(pid).members.push({
        node_key: node.node_key,
        node_type: node.node_type,
        node_id: node.node_id,
        enabled: node.enabled,
        member_role: 'active',
        member_order: idx++,
      })
    }
    return {
      config_version: this.configVersion,
      pools: [...poolsMap.values()],
      nodes: nodes.map(({ _pool_id, ...rest }) => rest),
    }
  }

  async _syncRemoteNodeConfig(nodeKey, authRequired, schedulable) {
    if (!this.schedulerClient) return
    this.configVersion++
    try {
      await this.schedulerClient.configSync({
        config_version: this.configVersion,
        config_snapshot: this.buildConfigSnapshot(),
      })
      await this.schedulerClient.ingestTelemetry({
        nodes: [{
          node_key: nodeKey,
          schedulable: authRequired ? false : schedulable,
          unschedulable_reason: authRequired ? 'auth_required' : schedulable ? null : 'node_disabled',
        }],
      })
    } catch (err) {
      this.logger.error?.(`[node-hub] failed to sync node ${nodeKey} to scheduler:`, err?.message || err)
    }
  }

  stop() {
    clearInterval(this._sweeper)
    for (const conn of this.connections.values()) {
      conn.ws.close(1001, 'gateway_shutdown')
    }
    this.connections.clear()
  }

  handleUpgrade(req, socket, head) {
    const token = req.headers['x-node-token'] || ''
    if (this.nodeToken && !safeEqual(token, this.nodeToken)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')
      socket.destroy()
      return
    }
    const ws = upgradeWebSocket(req, socket, head)
    if (!ws) return

    let boundNodeKey = null

    ws.onMessage((raw) => {
      let frame
      try {
        frame = parseFrame(raw)
      } catch (err) {
        ws.sendJson({ type: FrameType.NODE_ERROR, error: err.message })
        return
      }

      if (frame.type === FrameType.REGISTER) {
        const nodeId = String(frame.node_id || '').trim()
        if (!nodeId) {
          ws.sendJson({ type: FrameType.NODE_ERROR, error: 'missing node_id' })
          ws.close(1008, 'missing_node_id')
          return
        }
        const nodeType = frame.node_type || 'claude_vm'
        const nodeKey = normalizeNodeKey(nodeId, nodeType)

        // Replace stale socket if the same node reconnects.
        const prev = this.connections.get(nodeKey)
        if (prev && prev.ws !== ws) {
          prev.ws.close(1000, 'replaced_by_reconnect')
        }

        boundNodeKey = nodeKey
        const record = {
          ws,
          nodeId,
          nodeKey,
          poolId: frame.pool_id || this.defaultPoolId,
          lastSeenMs: Date.now(),
          liveSessions: new Set(frame.live_sessions || []),
          meta: {
            cli_version: frame.cli_version || null,
            agent_version: frame.agent_version || null,
            auth_mode: frame.auth_mode || 'keychain_local',
            max_concurrency: Math.max(1, Number(frame.max_concurrency) || 2),
          },
        }
        this.connections.set(nodeKey, record)

        const nodeCfg = {
          node_key: nodeKey,
          node_type: nodeType,
          node_id: nodeId,
          provider: 'anthropic',
          weight_tier: frame.weight_tier ?? 5,
          sub_weight: frame.sub_weight ?? 10,
          supported_models: frame.supported_models || [],
          capacity: {
            max_concurrency: record.meta.max_concurrency,
            max_sessions: Math.max(record.meta.max_concurrency, Number(frame.max_sessions) || 4),
          },
          enabled: frame.enabled !== false,
          _pool_id: record.poolId,
        }
        this.knownNodes.set(nodeKey, nodeCfg)

        const isSched = frame.auth_required ? false : frame.schedulable !== false
        const finishRegister = () => {
          ws.sendJson({
            type: FrameType.REGISTERED,
            node_key: nodeKey,
            heartbeat_interval_ms: Math.floor(this.heartbeatTimeoutMs / 3),
          })
        }
        if (this.scheduler) {
          this.scheduler.upsertNode(
            {
              ...nodeCfg,
              schedulable: isSched,
              auth_required: Boolean(frame.auth_required),
            },
            record.poolId,
          )
          finishRegister()
        } else if (this.schedulerClient) {
          this._syncRemoteNodeConfig(nodeKey, Boolean(frame.auth_required), isSched).finally(finishRegister)
        } else {
          finishRegister()
        }
        return
      }

      if (!boundNodeKey) {
        ws.sendJson({ type: FrameType.NODE_ERROR, error: 'not_registered' })
        return
      }
      const conn = this.connections.get(boundNodeKey)
      if (conn) conn.lastSeenMs = Date.now()

      if (frame.type === FrameType.HEARTBEAT) {
        if (conn && Array.isArray(frame.live_sessions)) {
          conn.liveSessions = new Set(frame.live_sessions)
        }
        const update = {
          node_key: boundNodeKey,
          offline: false,
          schedulable: frame.auth_required ? false : frame.schedulable !== false,
          unschedulable_reason: frame.auth_required ? 'auth_required' : frame.schedulable === false ? 'node_disabled' : null,
          auth_required: Boolean(frame.auth_required),
          ...(frame.quota_util_5h_pct !== undefined ? { quota_util_5h_pct: frame.quota_util_5h_pct } : {}),
          ...(frame.quota_util_7d_pct !== undefined ? { quota_util_7d_pct: frame.quota_util_7d_pct } : {}),
          ...(frame.quota_reset_5h_at_ms !== undefined ? { quota_reset_5h_at_ms: frame.quota_reset_5h_at_ms } : {}),
          ...(frame.quota_reset_7d_at_ms !== undefined ? { quota_reset_7d_at_ms: frame.quota_reset_7d_at_ms } : {}),
        }
        if (this.scheduler) this.scheduler.ingestTelemetry({ nodes: [update] })
        else {
          const { offline: _o, auth_required: _a, ...rustUpdate } = update
          this.schedulerClient?.ingestTelemetry({ nodes: [rustUpdate] }).catch(() => {})
        }
        return
      }

      if (frame.type === FrameType.TURN_EVENT) {
        const reqId = frame.request_id
        const stream = this.inflight.get(reqId)
        if (!stream) return
        if (typeof frame.seq === 'number') {
          if (frame.seq <= stream.lastSeq) {
            // Duplicate event after reconnect replay — acknowledge and drop.
            ws.sendJson({ type: FrameType.ACK, request_id: reqId, seq: stream.lastSeq })
            return
          }
          stream.lastSeq = frame.seq
          ws.sendJson({ type: FrameType.ACK, request_id: reqId, seq: frame.seq })
        }
        stream.onEvent(frame)
        if (frame.kind === TurnEventKind.DONE || frame.kind === TurnEventKind.ERROR) {
          stream.closed = true
          this.inflight.delete(reqId)
        }
      }
    })

    ws.onClose(() => {
      if (!boundNodeKey) return
      const current = this.connections.get(boundNodeKey)
      if (current && current.ws === ws) {
        this._handleNodeDisconnect(boundNodeKey, 'ws_closed')
      }
    })

    ws.onError(() => {
      // onClose runs right after and handles cleanup.
    })
  }

  _sweepStaleNodes() {
    const now = Date.now()
    for (const [nodeKey, conn] of [...this.connections.entries()]) {
      if (now - conn.lastSeenMs > this.heartbeatTimeoutMs) {
        conn.ws.close(1001, 'heartbeat_timeout')
        this._handleNodeDisconnect(nodeKey, 'heartbeat_timeout')
      }
    }
  }

  _handleNodeDisconnect(nodeKey, reason) {
    this.connections.delete(nodeKey)
    if (this.scheduler) this.scheduler.markNodeOffline(nodeKey, reason)
    else {
      this.schedulerClient
        ?.ingestTelemetry({ nodes: [{ node_key: nodeKey, schedulable: false, unschedulable_reason: reason }] })
        .catch(() => {})
    }

    for (const [reqId, stream] of [...this.inflight.entries()]) {
      if (stream.nodeKey === nodeKey && !stream.closed) {
        stream.closed = true
        this.inflight.delete(reqId)
        stream.onEvent({
          type: FrameType.TURN_EVENT,
          request_id: reqId,
          kind: TurnEventKind.ERROR,
          payload: {
            error_class: ErrorClass.SERVER_5XX,
            code: 'node_disconnected',
            message: `node ${nodeKey} disconnected (${reason})`,
          },
        })
      }
    }
  }

  isOnline(nodeKey) {
    const conn = this.connections.get(nodeKey)
    return Boolean(conn && conn.ws.isOpen)
  }

  listNodes() {
    return [...this.connections.values()].map((c) => ({
      node_key: c.nodeKey,
      node_id: c.nodeId,
      pool_id: c.poolId,
      last_seen_ms: c.lastSeenMs,
      live_sessions: [...c.liveSessions],
      ...c.meta,
    }))
  }

  /**
   * Dispatch a turn to a connected Mac mini node.
   * Returns `{ cancel() }` handle; invokes `onEvent(frame)` until DONE or ERROR.
   */
  startTurn(nodeKey, payload, onEvent) {
    const conn = this.connections.get(nodeKey)
    if (!conn || !conn.ws.isOpen) {
      queueMicrotask(() => {
        onEvent({
          type: FrameType.TURN_EVENT,
          request_id: payload.request_id,
          kind: TurnEventKind.ERROR,
          payload: {
            error_class: ErrorClass.SERVER_5XX,
            code: 'node_offline',
            message: `node ${nodeKey} is offline`,
          },
        })
      })
      return { cancel: () => {} }
    }

    const stream = { nodeKey, onEvent, closed: false, lastSeq: 0 }
    this.inflight.set(payload.request_id, stream)

    const sent = conn.ws.sendJson({
      type: FrameType.TURN_START,
      ...payload,
    })
    if (!sent) {
      this.inflight.delete(payload.request_id)
      queueMicrotask(() => {
        onEvent({
          type: FrameType.TURN_EVENT,
          request_id: payload.request_id,
          kind: TurnEventKind.ERROR,
          payload: {
            error_class: ErrorClass.SERVER_5XX,
            code: 'send_failed',
            message: `failed to send frame to ${nodeKey}`,
          },
        })
      })
      return { cancel: () => {} }
    }

    return {
      cancel: (reason = 'client_abort') => {
        if (stream.closed) return
        stream.closed = true
        this.inflight.delete(payload.request_id)
        if (conn.ws.isOpen) {
          conn.ws.sendJson({
            type: FrameType.TURN_CANCEL,
            request_id: payload.request_id,
            reason,
          })
        }
      },
    }
  }

  closeSession(nodeKey, sessionId) {
    const conn = this.connections.get(nodeKey)
    if (!conn || !conn.ws.isOpen) return false
    return conn.ws.sendJson({
      type: FrameType.SESSION_CLOSE,
      session_id: sessionId,
    })
  }
}
