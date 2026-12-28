/**
 * Gateway HTTP server combining:
 * - External user-facing endpoints:
 *   - POST /v1/chat/turns       (native stateful session API, SSE or JSON)
 *   - POST /v1/messages         (Anthropic-compatible Messages API, SSE or JSON)
 *   - GET  /health
 * - Admin / inspection endpoints:
 *   - GET  /admin/live
 *   - POST /admin/explain
 *   - POST /admin/nodes/recover
 * - Internal vm2api scheduler IPC endpoints (`/internal/v1/*`)
 * - Reverse WebSocket Hub (`/ws/node`)
 */
import crypto from 'node:crypto'
import http from 'node:http'
import { TurnEventKind } from '../protocol/frames.mjs'
import { InProcessSchedulerClient, RemoteSchedulerClient } from '../platform-scheduler/client.mjs'
import { Vm2ApiScheduler } from '../platform-scheduler/engine.mjs'
import { handleSchedulerIpc, readJsonBody } from '../platform-scheduler/http-router.mjs'
import { GatewayForwarder } from './forwarder.mjs'
import { NodeHub } from './node-hub.mjs'

function sendJson(res, status, obj) {
  const data = JSON.stringify(obj)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(data),
  })
  res.end(data)
}

function writeSse(res, event, data) {
  if (res.writableEnded || res.destroyed) return
  if (event) res.write(`event: ${event}\n`)
  res.write(`data: ${JSON.stringify(data)}\n\n`)
}

function extractSessionId(req, body) {
  const hdr = req.headers['x-session-id']
  if (typeof hdr === 'string' && hdr.trim()) return hdr.trim()
  if (typeof body.session_id === 'string' && body.session_id.trim()) return body.session_id.trim()
  if (typeof body.metadata?.user_id === 'string' && body.metadata.user_id.trim()) {
    return crypto.createHash('sha256').update(body.metadata.user_id.trim()).digest('hex').slice(0, 24)
  }
  // Stateless `/v1/messages` fallback: hash system + first user message to keep sticky affinity.
  const firstUser = Array.isArray(body.messages) ? body.messages.find((m) => m.role === 'user') : null
  if (firstUser) {
    const seed = JSON.stringify({ sys: body.system || '', first: firstUser.content || '' })
    return `auto_${crypto.createHash('sha256').update(seed).digest('hex').slice(0, 16)}`
  }
  return `sess_${crypto.randomBytes(8).toString('hex')}`
}

function latestUserPrompt(body) {
  if (typeof body.prompt === 'string') return body.prompt
  if (!Array.isArray(body.messages) || body.messages.length === 0) return ''
  const last = body.messages[body.messages.length - 1]
  if (typeof last.content === 'string') return last.content
  if (Array.isArray(last.content)) {
    return last.content
      .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text)
      .join('\n')
  }
  return ''
}

function safeCheckBearer(req, expected) {
  if (!expected) return true
  const auth = String(req.headers.authorization || '')
  const xApiKey = String(req.headers['x-api-key'] || '')
  const provided = auth.startsWith('Bearer ') ? auth.slice(7).trim() : xApiKey.trim()
  const a = Buffer.from(provided)
  const b = Buffer.from(expected)
  if (a.length !== b.length || a.length === 0) return false
  return crypto.timingSafeEqual(a, b)
}

export function createGatewayServer({
  nodeToken = '',
  internalToken = '',
  apiKey = '',
  remoteSchedulerUrl = '',
  defaultPoolId = 'default',
  heartbeatTimeoutMs = 30_000,
  maxSwitchAttempts = 3,
  initialConfig = null,
} = {}) {
  const embeddedScheduler = remoteSchedulerUrl ? null : new Vm2ApiScheduler()
  const controllerEpoch = `epoch-${crypto.randomBytes(4).toString('hex')}`
  const bootSnapshot = initialConfig || {
    config_version: 1,
    pools: [{
      id: defaultPoolId,
      slug: defaultPoolId,
      name: defaultPoolId,
      enabled: true,
      provider_scope: 'anthropic',
      intra_tier_strategy: 'balanced',
      session_sticky_enabled: true,
      machine_sticky_enabled: true,
      members: [],
    }],
    nodes: [],
  }
  if (embeddedScheduler) {
    embeddedScheduler.bootstrap({
      controller_epoch: controllerEpoch,
      config_snapshot: bootSnapshot,
    })
  }

  const schedulerClient = remoteSchedulerUrl
    ? new RemoteSchedulerClient({ baseUrl: remoteSchedulerUrl, internalToken })
    : new InProcessSchedulerClient(embeddedScheduler)

  const nodeHub = new NodeHub({
    scheduler: embeddedScheduler,
    nodeToken,
    defaultPoolId,
    heartbeatTimeoutMs,
  })
  nodeHub.setSchedulerClient(schedulerClient, { epoch: controllerEpoch, configVersion: 1 })

  const ready = remoteSchedulerUrl
    ? schedulerClient.bootstrap({
        controller_epoch: controllerEpoch,
        role: 'leader',
        config_version: 1,
        config_snapshot: bootSnapshot,
      })
    : Promise.resolve({ ok: true, bootstrapped: true, epoch: controllerEpoch })

  const forwarder = new GatewayForwarder({
    schedulerClient,
    nodeHub,
    maxSwitchAttempts,
    defaultPoolId,
    controllerEpoch,
  })

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`)

    // 1. Internal vm2api scheduler IPC routes
    if (embeddedScheduler && (await handleSchedulerIpc(req, res, url, embeddedScheduler, internalToken))) {
      return
    }

    // 2. Public health check
    if (req.method === 'GET' && url.pathname === '/health') {
      const schedHealth = await schedulerClient.health().catch((e) => ({ ok: false, error: e.message }))
      sendJson(res, schedHealth.ok ? 200 : 503, {
        ok: Boolean(schedHealth.ok),
        online_nodes: nodeHub.listNodes().length,
        scheduler: schedHealth,
      })
      return
    }

    // 3. Admin inspection endpoints
    if (url.pathname.startsWith('/admin/')) {
      if (internalToken && !safeCheckBearer(req, internalToken) && req.headers['x-kin-internal-token'] !== internalToken) {
        sendJson(res, 401, { error: { type: 'authentication_error', message: 'unauthorized' } })
        return
      }
      if (req.method === 'GET' && url.pathname === '/admin/live') {
        const live = await schedulerClient.live()
        sendJson(res, 200, { ...live, connected_nodes: nodeHub.listNodes() })
        return
      }
      if (req.method === 'POST' && url.pathname === '/admin/explain') {
        const body = await readJsonBody(req)
        sendJson(res, 200, await schedulerClient.explain(body))
        return
      }
      if (req.method === 'POST' && url.pathname === '/admin/nodes/recover') {
        const body = await readJsonBody(req)
        sendJson(res, 200, await schedulerClient.unrest(body))
        return
      }
      sendJson(res, 404, { error: { message: 'not_found' } })
      return
    }

    // 4. External user API endpoints
    if (req.method === 'POST' && (url.pathname === '/v1/messages' || url.pathname === '/v1/chat/turns')) {
      if (!safeCheckBearer(req, apiKey)) {
        sendJson(res, 401, { error: { type: 'authentication_error', message: 'invalid api key' } })
        return
      }

      let body
      try {
        body = await readJsonBody(req)
      } catch (err) {
        sendJson(res, err.httpStatus || 400, { error: { type: 'invalid_request_error', message: err.message } })
        return
      }

      const isAnthropicPath = url.pathname === '/v1/messages'
      const stream = Boolean(body.stream)
      const sessionId = extractSessionId(req, body)
      const prompt = latestUserPrompt(body)
      if (!prompt && (!Array.isArray(body.messages) || body.messages.length === 0)) {
        sendJson(res, 400, { error: { type: 'invalid_request_error', message: 'prompt or messages required' } })
        return
      }

      const abortController = new AbortController()
      res.on('close', () => {
        if (!res.writableEnded) abortController.abort()
      })

      const messageId = `msg_${crypto.randomBytes(12).toString('hex')}`
      const model = body.model || 'claude-sonnet-4-5'
      let sseStarted = false
      let textBlockOpen = false

      const ensureSseHeaders = () => {
        if (sseStarted || !stream) return
        sseStarted = true
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
          connection: 'keep-alive',
          'x-session-id': sessionId,
        })
        if (isAnthropicPath) {
          writeSse(res, 'message_start', {
            type: 'message_start',
            message: {
              id: messageId,
              type: 'message',
              role: 'assistant',
              model,
              content: [],
              stop_reason: null,
              stop_sequence: null,
              usage: { input_tokens: 0, output_tokens: 0 },
            },
          })
        }
      }

      const result = await forwarder.executeTurn(
        {
          session_id: sessionId,
          machine_id: body.machine_id || req.headers['x-machine-id'] || null,
          pool_id: body.pool_id || defaultPoolId,
          model,
          system: body.system,
          messages: body.messages,
          prompt,
          max_tokens: body.max_tokens,
          stream,
        },
        {
          signal: abortController.signal,
          onEvent: (ev) => {
            if (!stream) return
            if (ev.kind === TurnEventKind.DELTA) {
              ensureSseHeaders()
              if (isAnthropicPath) {
                if (!textBlockOpen) {
                  textBlockOpen = true
                  writeSse(res, 'content_block_start', {
                    type: 'content_block_start',
                    index: 0,
                    content_block: { type: 'text', text: '' },
                  })
                }
                writeSse(res, 'content_block_delta', {
                  type: 'content_block_delta',
                  index: 0,
                  delta: { type: 'text_delta', text: ev.payload?.text || '' },
                })
              } else {
                writeSse(res, 'delta', { text: ev.payload?.text || '', session_id: sessionId })
              }
            } else if (ev.kind === TurnEventKind.DONE) {
              ensureSseHeaders()
              if (isAnthropicPath) {
                if (textBlockOpen) {
                  writeSse(res, 'content_block_stop', { type: 'content_block_stop', index: 0 })
                }
                writeSse(res, 'message_delta', {
                  type: 'message_delta',
                  delta: { stop_reason: ev.payload?.stop_reason || 'end_turn', stop_sequence: null },
                  usage: ev.payload?.usage || { output_tokens: 0 },
                })
                writeSse(res, 'message_stop', { type: 'message_stop' })
              } else {
                writeSse(res, 'done', ev.payload)
              }
              res.end()
            } else if (ev.kind === TurnEventKind.ERROR) {
              if (!sseStarted) {
                const status = ev.payload?.http_status || 502
                sendJson(res, status, {
                  type: 'error',
                  error: {
                    type: ev.payload?.code || 'api_error',
                    message: ev.payload?.message || 'upstream error',
                  },
                })
              } else {
                writeSse(res, 'error', { type: 'error', error: ev.payload })
                res.end()
              }
            }
          },
        },
      )

      if (!stream && !res.writableEnded) {
        if (result.ok) {
          if (isAnthropicPath) {
            sendJson(res, 200, {
              id: messageId,
              type: 'message',
              role: 'assistant',
              model,
              content: [{ type: 'text', text: result.text || '' }],
              stop_reason: result.stop_reason || 'end_turn',
              stop_sequence: null,
              usage: result.usage || { input_tokens: 0, output_tokens: 0 },
            })
          } else {
            sendJson(res, 200, {
              session_id: result.session_id,
              text: result.text || '',
              stop_reason: result.stop_reason || 'end_turn',
              usage: result.usage || null,
            })
          }
        } else {
          sendJson(res, result.error?.http_status || 502, {
            type: 'error',
            error: {
              type: result.error?.code || 'api_error',
              message: result.error?.message || 'request failed',
            },
          })
        }
      }
      return
    }

    sendJson(res, 404, { error: { type: 'not_found_error', message: `unknown route ${req.method} ${url.pathname}` } })
  })

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`)
    if (url.pathname === '/ws/node') {
      nodeHub.handleUpgrade(req, socket, head)
      return
    }
    socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n')
    socket.destroy()
  })

  return {
    server,
    scheduler: embeddedScheduler,
    schedulerClient,
    nodeHub,
    forwarder,
    ready,
    close: () =>
      new Promise((resolve) => {
        nodeHub.stop()
        server.close(() => resolve())
      }),
  }
}
