/**
 * Deterministic mock session driver for local E2E testing without burning real account tokens.
 * Supports streaming chunks, multi-turn history, interrupt, and programmable faults.
 */
import crypto from 'node:crypto'
import { ErrorClass, TurnEventKind } from '../../protocol/frames.mjs'

export class MockSession {
  constructor({ sessionId, cliSessionUuid = null, nodeId = 'mock-node', behavior = null }) {
    this.sessionId = sessionId
    this.cliSessionUuid = cliSessionUuid || `mock_${crypto.randomBytes(6).toString('hex')}`
    this.nodeId = nodeId
    this.behavior = behavior || {}
    this.history = []
    this.alive = true
    this._cancel = null
    this.turnCount = 0
  }

  async runTurn(payload, emit) {
    this.turnCount++
    const prompt = String(payload.prompt || '')
    this.history.push(prompt)

    const custom = typeof this.behavior.onTurn === 'function' ? this.behavior.onTurn(this, payload, emit) : null
    if (custom) {
      await custom
      return
    }

    const delayMs = this.behavior.chunkDelayMs ?? 15
    emit({ kind: TurnEventKind.META, payload: { cli_session_uuid: this.cliSessionUuid, node_id: this.nodeId } })

    if (this.behavior.emitRateLimitPct !== undefined) {
      emit({
        kind: TurnEventKind.RATE_LIMIT,
        payload: { quota_util_5h_pct: this.behavior.emitRateLimitPct },
      })
    }

    const reply = `[${this.nodeId}|turn=${this.turnCount}|ctx=${this.history.length}] echo: ${prompt}`
    const words = reply.split(' ')
    let cancelled = false
    this._cancel = () => { cancelled = true }

    for (let i = 0; i < words.length; i++) {
      if (cancelled) {
        emit({
          kind: TurnEventKind.ERROR,
          payload: { error_class: ErrorClass.CLIENT_4XX, code: 'interrupted', message: 'turn interrupted' },
        })
        this._cancel = null
        return
      }
      if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs))
      emit({ kind: TurnEventKind.DELTA, payload: { text: (i === 0 ? '' : ' ') + words[i] } })
    }

    this._cancel = null
    emit({
      kind: TurnEventKind.DONE,
      payload: {
        cli_session_uuid: this.cliSessionUuid,
        stop_reason: 'end_turn',
        usage: {
          input_tokens: prompt.length + this.history.length * 10,
          output_tokens: reply.length,
          cache_read_input_tokens: this.turnCount > 1 ? this.history.length * 8 : 0,
        },
      },
    })
  }

  async interrupt() {
    this._cancel?.()
  }

  async close() {
    this.alive = false
    this._cancel?.()
  }
}
