/**
 * HTTP router exposing the vm2api `contracts/scheduler-ipc.json` subset.
 * Protected by `x-kin-internal-token` so the gateway can talk identically to either
 * this embedded scheduler or a compiled Rust `kin-scheduler` binary.
 */
import crypto from 'node:crypto'
import { SchedulerError } from './engine.mjs'

function safeEqual(a, b) {
  const ba = Buffer.from(String(a || ''))
  const bb = Buffer.from(String(b || ''))
  if (ba.length !== bb.length || ba.length === 0) return false
  return crypto.timingSafeEqual(ba, bb)
}

function sendJson(res, status, body) {
  const data = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(data),
  })
  res.end(data)
}

export async function readJsonBody(req, limitBytes = 8 * 1024 * 1024) {
  const chunks = []
  let total = 0
  for await (const chunk of req) {
    total += chunk.length
    if (total > limitBytes) {
      throw new SchedulerError('payload_too_large', 'request body exceeded limit', 413)
    }
    chunks.push(chunk)
  }
  if (total === 0) return {}
  try {
    return JSON.parse(Buffer.concat(chunks, total).toString('utf8'))
  } catch {
    throw new SchedulerError('invalid_json', 'invalid JSON request body', 400)
  }
}

export async function handleSchedulerIpc(req, res, url, scheduler, internalToken) {
  if (!url.pathname.startsWith('/internal/v1/')) return false

  if (internalToken) {
    const provided = req.headers['x-kin-internal-token']
    if (!safeEqual(provided, internalToken)) {
      sendJson(res, 401, { error: { code: 'unauthorized', message: 'invalid internal token' } })
      return true
    }
  }

  try {
    const { method } = req
    const path = url.pathname

    if (method === 'GET' && path === '/internal/v1/health') {
      sendJson(res, 200, scheduler.health())
      return true
    }
    if (method === 'GET' && path === '/internal/v1/live') {
      sendJson(res, 200, scheduler.live())
      return true
    }
    if (method === 'POST' && path === '/internal/v1/bootstrap') {
      sendJson(res, 200, scheduler.bootstrap(await readJsonBody(req)))
      return true
    }
    if (method === 'POST' && path === '/internal/v1/config/sync') {
      sendJson(res, 200, scheduler.configSync(await readJsonBody(req)))
      return true
    }
    if (method === 'POST' && path === '/internal/v1/nodes/telemetry') {
      sendJson(res, 200, scheduler.ingestTelemetry(await readJsonBody(req)))
      return true
    }
    if (method === 'POST' && path === '/internal/v1/schedule/acquire') {
      sendJson(res, 200, await scheduler.acquire(await readJsonBody(req)))
      return true
    }
    if (method === 'POST' && path === '/internal/v1/schedule/switch') {
      sendJson(res, 200, await scheduler.switch(await readJsonBody(req)))
      return true
    }
    if (method === 'POST' && path === '/internal/v1/schedule/heartbeat') {
      sendJson(res, 200, scheduler.heartbeat(await readJsonBody(req)))
      return true
    }
    if (method === 'POST' && path === '/internal/v1/schedule/commit') {
      sendJson(res, 200, scheduler.commit(await readJsonBody(req)))
      return true
    }
    if (method === 'POST' && path === '/internal/v1/schedule/release') {
      sendJson(res, 200, scheduler.release(await readJsonBody(req)))
      return true
    }
    if (method === 'POST' && path === '/internal/v1/schedule/explain') {
      sendJson(res, 200, scheduler.explain(await readJsonBody(req)))
      return true
    }
    if (method === 'POST' && path === '/internal/v1/admin/unrest') {
      sendJson(res, 200, scheduler.unrest(await readJsonBody(req)))
      return true
    }
    if (method === 'GET' && path === '/internal/v1/sticky') {
      sendJson(
        res,
        200,
        scheduler.listSticky({
          pool_id: url.searchParams.get('pool_id') || undefined,
          scope_kind: url.searchParams.get('scope_kind') || undefined,
        }),
      )
      return true
    }
    if (method === 'DELETE' && path === '/internal/v1/sticky') {
      sendJson(
        res,
        200,
        scheduler.deleteSticky({
          pool_id: url.searchParams.get('pool_id') || undefined,
          scope_kind: url.searchParams.get('scope_kind') || undefined,
          session_id: url.searchParams.get('session_id') || undefined,
        }),
      )
      return true
    }

    sendJson(res, 404, { error: { code: 'not_found', message: `unknown route ${method} ${path}` } })
    return true
  } catch (err) {
    if (err instanceof SchedulerError) {
      if (err.retryAfterSec) res.setHeader('retry-after', String(err.retryAfterSec))
      sendJson(res, err.httpStatus, err.toEnvelope())
      return true
    }
    sendJson(res, 500, { error: { code: 'internal_error', message: err?.message || String(err) } })
    return true
  }
}
