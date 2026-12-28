/**
 * Unified scheduler client interface.
 * - Default: `InProcessSchedulerClient` backed by our distilled `Vm2ApiScheduler`.
 * - Optional: `RemoteSchedulerClient` talking `contracts/scheduler-ipc.json` HTTP
 *   to vm2api's compiled Rust `kin-scheduler` binary (requires rustc >= 1.98).
 */
import { SchedulerError } from './engine.mjs'

export class InProcessSchedulerClient {
  constructor(engine) {
    this.engine = engine
  }

  health() { return Promise.resolve(this.engine.health()) }
  live() { return Promise.resolve(this.engine.live()) }
  bootstrap(req) { return Promise.resolve(this.engine.bootstrap(req)) }
  configSync(req) { return Promise.resolve(this.engine.configSync(req)) }
  ingestTelemetry(req) { return Promise.resolve(this.engine.ingestTelemetry(req)) }
  acquire(req) { return this.engine.acquire(req) }
  switch(req) { return this.engine.switch(req) }
  heartbeat(req) { return Promise.resolve(this.engine.heartbeat(req)) }
  commit(req) { return Promise.resolve(this.engine.commit(req)) }
  release(req) { return Promise.resolve(this.engine.release(req)) }
  explain(req) { return Promise.resolve(this.engine.explain(req)) }
  unrest(req) { return Promise.resolve(this.engine.unrest(req)) }
}

export class RemoteSchedulerClient {
  constructor({ baseUrl, internalToken }) {
    this.baseUrl = baseUrl.replace(/\/+$/, '')
    this.internalToken = internalToken || ''
  }

  async _call(method, path, body) {
    const res = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers: {
        'content-type': 'application/json',
        ...(this.internalToken ? { 'x-kin-internal-token': this.internalToken } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const json = await res.json().catch(() => ({}))
    if (!res.ok) {
      const code = json?.error?.code || `scheduler_http_${res.status}`
      const message = json?.error?.message || res.statusText
      throw new SchedulerError(code, message, res.status, Number(res.headers.get('retry-after')) || null, json?.error?.details)
    }
    return json
  }

  health() { return this._call('GET', '/internal/v1/health') }
  live() { return this._call('GET', '/internal/v1/live') }
  bootstrap(req) { return this._call('POST', '/internal/v1/bootstrap', req) }
  configSync(req) { return this._call('POST', '/internal/v1/config/sync', req) }
  ingestTelemetry(req) { return this._call('POST', '/internal/v1/nodes/telemetry', req) }
  acquire(req) { return this._call('POST', '/internal/v1/schedule/acquire', req) }
  switch(req) { return this._call('POST', '/internal/v1/schedule/switch', req) }
  heartbeat(req) { return this._call('POST', '/internal/v1/schedule/heartbeat', req) }
  commit(req) { return this._call('POST', '/internal/v1/schedule/commit', req) }
  release(req) { return this._call('POST', '/internal/v1/schedule/release', req) }
  explain(req) { return this._call('POST', '/internal/v1/schedule/explain', req) }
  unrest(req) { return this._call('POST', '/internal/v1/admin/unrest', req) }
}
