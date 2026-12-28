/**
 * Single-node session executor pool (Mac mini local scheduler).
 * Implements the Orca kept-agent 3-state model:
 *   warm   -> live resident stream-json process (zero cold-start, hot prompt cache)
 *   parked -> exited after idleTtlMs, retains cliSessionUuid for `--resume`
 *   cold   -> brand new isolated workspace directory (0700)
 *
 * Also keeps a bounded per-request event ring buffer + `seq` cursor for ack/reattach.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ErrorClass, FrameType, TurnEventKind } from '../protocol/frames.mjs'
import { ClaudeAgentSdkSession } from './drivers/claude-agent-sdk.mjs'
import { ClaudeStreamJsonSession } from './drivers/claude-stream-json.mjs'
import { MockSession } from './drivers/mock.mjs'

export class LocalSessionPool {
  constructor({
    nodeId,
    maxConcurrency = 2,
    idleTtlMs = 5 * 60_000,
    pausedToolTimeoutMs = Number(process.env.REMOTE_TOOL_TIMEOUT_MS || 10 * 60_000),
    maxPausedSessions = Number(process.env.MAX_PAUSED_SESSIONS || 24),
    workspaceRoot = path.join(os.homedir(), '.mac-relay', 'workspaces'),
    driver = 'claude', // 'agent-sdk' | 'claude' | 'mock'
    driverOptions = {},
    ringBufferSize = 128,
  } = {}) {
    this.nodeId = nodeId
    this.maxConcurrency = Math.max(1, maxConcurrency)
    this.idleTtlMs = idleTtlMs
    this.pausedToolTimeoutMs = Math.max(10_000, pausedToolTimeoutMs)
    this.maxPausedSessions = Math.max(1, maxPausedSessions)
    this.workspaceRoot = workspaceRoot
    this.driver = driver
    this.driverOptions = driverOptions
    this.ringBufferSize = ringBufferSize

    this.sessions = new Map() // sessionId -> { sessionId, cliSessionUuid, state, toolMode, driver, activeRequestId, lastActiveMs, cwd }
    this.activeTurns = new Map() // requestId -> { sessionId, seq, ackedSeq, ring: [] }
    this.inFlight = 0
    this.authRequired = false
    this.lastQuota = {}

    this._sweeper = setInterval(() => this.parkIdleSessions(), Math.min(30_000, Math.max(100, Math.min(idleTtlMs, pausedToolTimeoutMs) / 2)))
    this._sweeper.unref?.()
  }

  _ensureWorkspace(sessionId) {
    const safe = sessionId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64)
    const dir = path.join(this.workspaceRoot, safe)
    if (this.driver === 'claude' || this.driver === 'agent-sdk') {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    }
    return dir
  }

  _resolveToolMode(payload) {
    if (payload.tool_mode === 'remote') return 'remote'
    if (payload.tool_mode === 'local') return 'local'
    if (Array.isArray(payload.tools) && payload.tools.some((t) => t && typeof t === 'object')) {
      return 'remote'
    }
    return 'local'
  }

  _createDriver(record, payload, toolMode) {
    if (this.driver === 'mock') {
      return new MockSession({
        sessionId: record.sessionId,
        cliSessionUuid: record.cliSessionUuid,
        nodeId: this.nodeId,
        behavior: this.driverOptions.mockBehavior,
      })
    }
    if (this.driver === 'agent-sdk') {
      return new ClaudeAgentSdkSession({
        sessionId: record.sessionId,
        cliSessionUuid: record.cliSessionUuid,
        cwd: record.cwd,
        model: payload.model,
        system: payload.system,
        toolMode,
        ...this.driverOptions,
      })
    }
    return new ClaudeStreamJsonSession({
      sessionId: record.sessionId,
      cliSessionUuid: record.cliSessionUuid,
      cwd: record.cwd,
      model: payload.model,
      system: payload.system,
      ...this.driverOptions,
    })
  }

  liveSessionIds() {
    const out = []
    for (const s of this.sessions.values()) {
      if (s.state === 'warm' || s.state === 'paused_tool' || s.activeRequestId) out.push(s.sessionId)
    }
    return out
  }

  pausedSessionCount() {
    let n = 0
    for (const s of this.sessions.values()) {
      if (s.state === 'paused_tool') n++
    }
    return n
  }

  async _evictOverflowPaused() {
    const paused = [...this.sessions.values()]
      .filter((s) => s.state === 'paused_tool' && !s.activeRequestId)
      .sort((a, b) => a.lastActiveMs - b.lastActiveMs)
    while (paused.length > this.maxPausedSessions) {
      const oldest = paused.shift()
      await oldest.driver?.close()
      oldest.driver = null
      oldest.state = 'parked'
    }
  }

  ack(requestId, seq) {
    const turn = this.activeTurns.get(requestId)
    if (!turn) return
    if (seq > turn.ackedSeq) {
      turn.ackedSeq = seq
      turn.ring = turn.ring.filter((e) => e.seq > seq)
    }
  }

  async runTurn(payload, sendFrame) {
    const { request_id: requestId, session_id: sessionId } = payload

    const emitDirect = (seq, kind, body) => {
      const frame = {
        type: FrameType.TURN_EVENT,
        request_id: requestId,
        seq,
        kind,
        payload: body,
      }
      sendFrame(frame)
    }

    if (this.authRequired) {
      emitDirect(1, TurnEventKind.ERROR, {
        error_class: ErrorClass.AUTH_ERROR,
        http_status: 401,
        code: 'auth_required',
        message: `node ${this.nodeId} requires local re-login`,
      })
      return
    }

    if (this.inFlight >= this.maxConcurrency) {
      emitDirect(1, TurnEventKind.ERROR, {
        error_class: ErrorClass.KERNEL_BUSY,
        http_status: 503,
        code: 'slot_busy',
        message: `node ${this.nodeId} reached max_concurrency=${this.maxConcurrency}`,
      })
      return
    }

    const requestedToolMode = this._resolveToolMode(payload)
    let record = this.sessions.get(sessionId)
    if (record?.activeRequestId) {
      emitDirect(1, TurnEventKind.ERROR, {
        error_class: ErrorClass.KERNEL_BUSY,
        http_status: 409,
        code: 'session_busy',
        message: `session ${sessionId} already has an active turn`,
      })
      return
    }

    if (!record) {
      record = {
        sessionId,
        cliSessionUuid: null,
        state: 'cold',
        toolMode: requestedToolMode,
        driver: null,
        activeRequestId: null,
        lastActiveMs: Date.now(),
        cwd: this._ensureWorkspace(sessionId),
      }
      this.sessions.set(sessionId, record)
    }

    // If tool mode changed or a previous remote turn was abandoned mid-tool_use, restart cleanly.
    if (record.driver && (record.toolMode !== requestedToolMode || record.state === 'paused_tool')) {
      console.warn(
        `[session-pool] resetting session sid=${sessionId} reason=${record.state === 'paused_tool' ? 'runTurn_on_paused_tool' : 'tool_mode_changed'} prevMode=${record.toolMode} nextMode=${requestedToolMode}`,
      )
      await record.driver.close()
      record.driver = null
      record.toolMode = requestedToolMode
      if (record.state === 'paused_tool') {
        record.cliSessionUuid = null
      }
    }

    if (!record.driver || !record.driver.alive) {
      record.toolMode = requestedToolMode
      record.driver = this._createDriver(record, payload, requestedToolMode)
    }

    record.state = 'warm'
    record.activeRequestId = requestId
    record.lastActiveMs = Date.now()
    this.inFlight++

    const turnState = { sessionId, seq: 0, ackedSeq: 0, ring: [] }
    this.activeTurns.set(requestId, turnState)

    const emit = (ev) => {
      turnState.seq++
      const frame = {
        type: FrameType.TURN_EVENT,
        request_id: requestId,
        seq: turnState.seq,
        kind: ev.kind,
        payload: ev.payload,
      }
      turnState.ring.push(frame)
      if (turnState.ring.length > this.ringBufferSize) {
        turnState.ring.shift()
      }

      if (ev.kind === TurnEventKind.RATE_LIMIT && ev.payload) {
        this.lastQuota = { ...this.lastQuota, ...ev.payload }
      }
      if (ev.kind === TurnEventKind.ERROR && ev.payload?.error_class === ErrorClass.AUTH_ERROR) {
        this.authRequired = true
      }
      if (ev.payload?.cli_session_uuid) {
        record.cliSessionUuid = ev.payload.cli_session_uuid
      }
      sendFrame(frame)
    }

    try {
      await record.driver.runTurn(payload, emit)
    } finally {
      record.activeRequestId = null
      record.lastActiveMs = Date.now()
      record.state = record.driver?.pausedTool ? 'paused_tool' : 'warm'
      this.inFlight = Math.max(0, this.inFlight - 1)
      this.activeTurns.delete(requestId)
      if (record.state === 'paused_tool') {
        void this._evictOverflowPaused()
      }
    }
  }

  async resumeTools(payload, sendFrame) {
    const { request_id: requestId, session_id: sessionId } = payload
    const emitDirect = (seq, kind, body) => {
      sendFrame({
        type: FrameType.TURN_EVENT,
        request_id: requestId,
        seq,
        kind,
        payload: body,
      })
    }

    if (this.authRequired) {
      emitDirect(1, TurnEventKind.ERROR, {
        error_class: ErrorClass.AUTH_ERROR,
        http_status: 401,
        code: 'auth_required',
        message: `node ${this.nodeId} requires local re-login`,
      })
      return
    }

    if (this.inFlight >= this.maxConcurrency) {
      emitDirect(1, TurnEventKind.ERROR, {
        error_class: ErrorClass.KERNEL_BUSY,
        http_status: 503,
        code: 'slot_busy',
        message: `node ${this.nodeId} reached max_concurrency=${this.maxConcurrency}`,
      })
      return
    }

    const record = this.sessions.get(sessionId)
    if (!record || !record.driver?.alive || record.state !== 'paused_tool' || typeof record.driver.resumeTools !== 'function') {
      console.warn(
        `[session-pool] resumeTools fallback_cold sid=${sessionId} hasRecord=${Boolean(record)} alive=${Boolean(record?.driver?.alive)} state=${record?.state || 'none'}`,
      )
      if (Array.isArray(payload.messages) && payload.messages.length > 0) {
        return this.runTurn({ ...payload, tool_mode: this._resolveToolMode(payload) }, sendFrame)
      }
      emitDirect(1, TurnEventKind.ERROR, {
        error_class: ErrorClass.TRANSPORT,
        http_status: 410,
        code: 'session_parked_expired',
        message: `session ${sessionId} is no longer paused on a tool call`,
      })
      return
    }

    if (record.activeRequestId) {
      emitDirect(1, TurnEventKind.ERROR, {
        error_class: ErrorClass.KERNEL_BUSY,
        http_status: 409,
        code: 'session_busy',
        message: `session ${sessionId} already has an active turn`,
      })
      return
    }

    record.state = 'warm'
    record.activeRequestId = requestId
    record.lastActiveMs = Date.now()
    this.inFlight++

    const turnState = { sessionId, seq: 0, ackedSeq: 0, ring: [] }
    this.activeTurns.set(requestId, turnState)

    const emit = (ev) => {
      turnState.seq++
      const frame = {
        type: FrameType.TURN_EVENT,
        request_id: requestId,
        seq: turnState.seq,
        kind: ev.kind,
        payload: ev.payload,
      }
      turnState.ring.push(frame)
      if (turnState.ring.length > this.ringBufferSize) {
        turnState.ring.shift()
      }
      if (ev.kind === TurnEventKind.RATE_LIMIT && ev.payload) {
        this.lastQuota = { ...this.lastQuota, ...ev.payload }
      }
      if (ev.kind === TurnEventKind.ERROR && ev.payload?.error_class === ErrorClass.AUTH_ERROR) {
        this.authRequired = true
      }
      if (ev.payload?.cli_session_uuid) {
        record.cliSessionUuid = ev.payload.cli_session_uuid
      }
      sendFrame(frame)
    }

    let resumed = false
    try {
      resumed = await record.driver.resumeTools(payload, emit)
    } finally {
      record.activeRequestId = null
      record.lastActiveMs = Date.now()
      record.state = record.driver?.pausedTool ? 'paused_tool' : 'warm'
      this.inFlight = Math.max(0, this.inFlight - 1)
      this.activeTurns.delete(requestId)
      if (record.state === 'paused_tool') {
        void this._evictOverflowPaused()
      }
    }

    // If tool_use_id didn't match the paused batch, fall back cleanly to cold replay if full history is present.
    if (!resumed) {
      console.warn(
        `[session-pool] resumeTools unmatched sid=${sessionId} hasMessages=${Array.isArray(payload.messages) && payload.messages.length > 0}`,
      )
      if (Array.isArray(payload.messages) && payload.messages.length > 0) {
        await record.driver?.close()
        record.driver = null
        record.cliSessionUuid = null
        record.state = 'cold'
        return this.runTurn({ ...payload, tool_mode: this._resolveToolMode(payload) }, sendFrame)
      }
      emitDirect(1, TurnEventKind.ERROR, {
        error_class: ErrorClass.TRANSPORT,
        http_status: 410,
        code: 'session_parked_expired',
        message: `tool_result did not match paused tool calls for session ${sessionId}`,
      })
    }
  }

  async cancelTurn(requestId) {
    const turn = this.activeTurns.get(requestId)
    if (!turn) return false
    const record = this.sessions.get(turn.sessionId)
    if (!record?.driver) return false
    await record.driver.interrupt()
    return true
  }

  async closeSession(sessionId) {
    const record = this.sessions.get(sessionId)
    if (!record) return false
    await record.driver?.close()
    record.driver = null
    this.sessions.delete(sessionId)
    return true
  }

  async parkIdleSessions() {
    const now = Date.now()
    for (const record of this.sessions.values()) {
      if (record.activeRequestId) continue
      if (record.state === 'warm' && now - record.lastActiveMs > this.idleTtlMs) {
        await record.driver?.close()
        record.driver = null
        record.state = 'parked'
      } else if (record.state === 'paused_tool' && now - record.lastActiveMs > this.pausedToolTimeoutMs) {
        await record.driver?.close()
        record.driver = null
        record.state = 'parked'
      }
    }
  }

  async shutdown() {
    clearInterval(this._sweeper)
    for (const record of this.sessions.values()) {
      await record.driver?.close()
    }
    this.sessions.clear()
    this.activeTurns.clear()
  }
}
