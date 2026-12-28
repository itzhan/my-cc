/**
 * Forwarding orchestrator implementing vm2api's strict two-phase commit + transparent failover:
 * 1. acquire() lease from scheduler (Sticky L1/L2, tier ranking, session gate, pool queue)
 * 2. Dispatch turn over NodeHub to selected Mac mini
 * 3. On first visible event (delta/thinking/tool_use): commit() lease (forbids cross-node replay!)
 * 4. Before commit + retryable fault: switch() seamlessly to another healthy Mac mini node
 * 5. On caller abort: immediately send turn.cancel + release('aborted')
 * 6. On done: release('ok', ttft_ms, tokens_used, quota_headers)
 */
import crypto from 'node:crypto'
import { ErrorClass, isRetryableBeforeCommit, TurnEventKind } from '../protocol/frames.mjs'

export class GatewayForwarder {
  constructor({ schedulerClient, nodeHub, maxSwitchAttempts = 3, defaultPoolId = 'default', controllerEpoch = '' } = {}) {
    this.schedulerClient = schedulerClient
    this.nodeHub = nodeHub
    this.maxSwitchAttempts = maxSwitchAttempts
    this.defaultPoolId = defaultPoolId
    this.controllerEpoch = controllerEpoch
  }

  /**
   * Execute one user turn with transparent scheduling and failover.
   * Calls `onEvent(event)` for normalized stream events (`meta`, `thinking`, `delta`, `tool_use`, `done`, `error`).
   * Resolves with final summary `{ ok, node_key, session_id, usage, text, stop_reason, error, attempts }`.
   */
  async executeTurn(req, { onEvent = () => {}, signal = null } = {}) {
    const startMs = Date.now()
    const baseReqId = req.request_id || `req_${crypto.randomBytes(8).toString('hex')}`
    const sessionId = req.session_id || `sess_${crypto.randomBytes(8).toString('hex')}`
    const acquireBase = {
      request_id: baseReqId,
      ...(this.controllerEpoch ? { controller_epoch: this.controllerEpoch } : {}),
      origin_pool_id: req.pool_id || this.defaultPoolId,
      model: req.model || 'claude-sonnet-4-5',
      model_family: 'claude',
      protocol: 'anthropic',
      session_id: sessionId,
      machine_id: req.machine_id || null,
      max_wait_ms: req.max_wait_ms,
      no_queue: Boolean(req.no_queue),
    }

    let leaseRes = null
    let attempts = 0
    let pendingSwitchFrom = null
    let pendingFailure = null
    const triedNodes = []
    let latestQuotaHeaders = null
    let aborted = false

    const isAborted = () => aborted || Boolean(signal?.aborted)

    while (attempts < this.maxSwitchAttempts) {
      if (isAborted()) {
        if (leaseRes) {
          await this.schedulerClient.release({ lease_id: leaseRes.lease_id, outcome: 'aborted' }).catch(() => {})
        }
        const err = { code: 'client_aborted', message: 'request aborted by caller', error_class: ErrorClass.CLIENT_4XX }
        onEvent({ kind: TurnEventKind.ERROR, payload: err })
        return { ok: false, session_id: sessionId, attempts, error: err }
      }

      attempts++
      const attemptReqId = `${baseReqId}_a${attempts}`

      try {
        if (pendingSwitchFrom) {
          leaseRes = await this.schedulerClient.switch({
            release_lease_id: pendingSwitchFrom,
            failure: pendingFailure,
            next_attempt: {
              ...acquireBase,
              request_id: attemptReqId,
              attempt_no: attempts,
              transient_tried_nodes: triedNodes,
            },
          })
          pendingSwitchFrom = null
          pendingFailure = null
        } else {
          leaseRes = await this.schedulerClient.acquire({
            ...acquireBase,
            request_id: attemptReqId,
            attempt_no: attempts,
            transient_tried_nodes: triedNodes,
          })
        }
      } catch (schedErr) {
        const err = {
          code: schedErr.code || 'scheduler_error',
          message: schedErr.message || 'failed to schedule request',
          http_status: schedErr.httpStatus || 503,
          error_class: ErrorClass.SERVER_5XX,
        }
        onEvent({ kind: TurnEventKind.ERROR, payload: err })
        return { ok: false, session_id: sessionId, attempts, error: err }
      }

      const leaseId = leaseRes.lease_id
      const nodeKey = leaseRes.selected_node.node_key
      triedNodes.push(nodeKey)

      let committed = false
      let ttftMs = null
      let fullText = ''
      let finalUsage = null
      let stopReason = 'end_turn'
      let turnErr = null
      let activeHandle = null
      let finishTurn = null

      const onAbort = () => {
        aborted = true
        activeHandle?.cancel('caller_aborted')
        finishTurn?.({ ok: false, aborted: true })
      }
      signal?.addEventListener('abort', onAbort, { once: true })

      try {
        const turnResult = await new Promise((resolve) => {
          let settled = false
          const finish = (val) => {
            if (settled) return
            settled = true
            resolve(val)
          }
          finishTurn = finish

          if (isAborted()) {
            finish({ ok: false, aborted: true })
            return
          }

          activeHandle = this.nodeHub.startTurn(
            nodeKey,
            {
              request_id: attemptReqId,
              session_id: sessionId,
              model: acquireBase.model,
              system: req.system || undefined,
              messages: req.messages || [],
              prompt: req.prompt,
              max_tokens: req.max_tokens,
              stream: req.stream !== false,
              stood_in: leaseRes.stood_in,
            },
            async (frame) => {
              if (settled) return
              const kind = frame.kind
              const payload = frame.payload || {}

              if (kind === TurnEventKind.RATE_LIMIT) {
                latestQuotaHeaders = { ...(latestQuotaHeaders || {}), ...payload }
                this.schedulerClient
                  .ingestTelemetry({
                    nodes: [{
                      node_key: nodeKey,
                      ...(payload.quota_util_5h_pct !== undefined ? { quota_util_5h_pct: payload.quota_util_5h_pct } : {}),
                      ...(payload.quota_util_7d_pct !== undefined ? { quota_util_7d_pct: payload.quota_util_7d_pct } : {}),
                      ...(payload.reset_5h_at_ms !== undefined ? { quota_reset_5h_at_ms: payload.reset_5h_at_ms } : {}),
                      ...(payload.reset_7d_at_ms !== undefined ? { quota_reset_7d_at_ms: payload.reset_7d_at_ms } : {}),
                    }],
                  })
                  .catch(() => {})
                return
              }

              if (kind === TurnEventKind.META) {
                onEvent({ kind: TurnEventKind.META, payload: { ...payload, session_id: sessionId, node_key: nodeKey } })
                return
              }

              if (
                kind === TurnEventKind.DELTA ||
                kind === TurnEventKind.THINKING ||
                kind === TurnEventKind.TOOL_USE
              ) {
                if (!committed) {
                  committed = true
                  ttftMs = Date.now() - startMs
                  await this.schedulerClient.commit({ lease_id: leaseId }).catch(() => {})
                }
                if (kind === TurnEventKind.DELTA && typeof payload.text === 'string') {
                  fullText += payload.text
                }
                onEvent({ kind, payload })
                return
              }

              if (kind === TurnEventKind.DONE) {
                if (!committed) {
                  committed = true
                  ttftMs = ttftMs ?? Date.now() - startMs
                  await this.schedulerClient.commit({ lease_id: leaseId }).catch(() => {})
                }
                finalUsage = payload.usage || null
                stopReason = payload.stop_reason || 'end_turn'
                if (payload.quota_headers) {
                  latestQuotaHeaders = { ...(latestQuotaHeaders || {}), ...payload.quota_headers }
                }
                finish({ ok: true })
                return
              }

              if (kind === TurnEventKind.ERROR) {
                turnErr = {
                  error_class: payload.error_class || ErrorClass.SERVER_5XX,
                  http_status: payload.http_status || 502,
                  code: payload.code || 'node_error',
                  message: payload.message || 'node execution failed',
                  retry_after_sec: payload.retry_after_sec ?? null,
                  quota_headers: payload.quota_headers ?? latestQuotaHeaders,
                }
                finish({ ok: false })
              }
            },
          )
        })

        if (isAborted()) {
          await this.schedulerClient.release({ lease_id: leaseId, outcome: 'aborted' }).catch(() => {})
          const err = { code: 'client_aborted', message: 'request aborted by caller', error_class: ErrorClass.CLIENT_4XX }
          onEvent({ kind: TurnEventKind.ERROR, payload: err })
          return { ok: false, session_id: sessionId, node_key: nodeKey, attempts, error: err }
        }

        if (turnResult.ok) {
          const tokensUsed = finalUsage
            ? (finalUsage.input_tokens ?? 0) + (finalUsage.output_tokens ?? 0)
            : undefined
          await this.schedulerClient
            .release({
              lease_id: leaseId,
              outcome: 'ok',
              ttft_ms: ttftMs,
              tokens_used: tokensUsed,
              quota_headers: latestQuotaHeaders,
            })
            .catch(() => {})

          const donePayload = {
            session_id: sessionId,
            node_key: nodeKey,
            stop_reason: stopReason,
            usage: finalUsage,
            ttft_ms: ttftMs,
            attempts,
            stood_in: leaseRes.stood_in,
          }
          onEvent({ kind: TurnEventKind.DONE, payload: donePayload })
          return { ok: true, text: fullText, ...donePayload }
        }

        // Turn failed: check strict two-phase rule!
        if (!committed && isRetryableBeforeCommit(turnErr.error_class) && attempts < this.maxSwitchAttempts) {
          pendingSwitchFrom = leaseId
          pendingFailure = turnErr
          leaseRes = null
          continue
        }

        await this.schedulerClient
          .release({
            lease_id: leaseId,
            outcome: 'error',
            error_class: turnErr.error_class,
            http_status: turnErr.http_status,
            error_message: turnErr.message,
            retry_after_sec: turnErr.retry_after_sec,
            quota_headers: turnErr.quota_headers,
          })
          .catch(() => {})

        onEvent({ kind: TurnEventKind.ERROR, payload: turnErr })
        return {
          ok: false,
          session_id: sessionId,
          node_key: nodeKey,
          committed,
          attempts,
          error: turnErr,
        }
      } finally {
        signal?.removeEventListener('abort', onAbort)
      }
    }

    const err = { code: 'max_attempts_exceeded', message: 'all retry attempts exhausted', error_class: ErrorClass.SERVER_5XX }
    onEvent({ kind: TurnEventKind.ERROR, payload: err })
    return { ok: false, session_id: sessionId, attempts, error: err }
  }
}
