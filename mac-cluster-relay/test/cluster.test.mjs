import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { ErrorClass, TurnEventKind } from '../packages/protocol/frames.mjs'
import { createGatewayServer } from '../packages/gateway/server.mjs'
import { NodeAgent } from '../packages/node-agent/agent.mjs'
import { buildCleanClaudeEnv } from '../packages/node-agent/env.mjs'
import { LocalSessionPool } from '../packages/node-agent/session-pool.mjs'
import { Vm2ApiScheduler } from '../packages/platform-scheduler/engine.mjs'
import {
  ClaudeAgentSdkSession,
  appendSystemReminderToToolContent,
  extractTextFromPayload,
  extractToolResultsFromPayload,
  extractTrailingExtraText,
  extractTrailingSystemText,
} from '../packages/node-agent/drivers/claude-agent-sdk.mjs'

async function startCluster({ nodeConfigs, gwOpts = {} }) {
  const gw = createGatewayServer({
    nodeToken: 'tok-node',
    internalToken: 'tok-int',
    apiKey: 'sk-user',
    heartbeatTimeoutMs: 5_000,
    ...gwOpts,
  })
  await new Promise((r) => gw.server.listen(0, '127.0.0.1', r))
  const { port } = gw.server.address()
  const baseUrl = `http://127.0.0.1:${port}`
  const wsUrl = `ws://127.0.0.1:${port}/ws/node`

  const agents = []
  for (const cfg of nodeConfigs) {
    const agent = new NodeAgent({
      gatewayUrl: wsUrl,
      nodeToken: 'tok-node',
      driver: 'mock',
      heartbeatIntervalMs: 1_000,
      ...cfg,
    })
    await agent.start()
    await agent.waitUntilRegistered(3_000)
    agents.push(agent)
  }

  const cleanup = async () => {
    for (const a of agents) await a.stop()
    await gw.close()
  }

  return { gw, agents, baseUrl, wsUrl, cleanup }
}

function parseSse(text) {
  const events = []
  for (const block of text.split('\n\n')) {
    const lines = block.trim().split('\n')
    if (lines.length === 0 || !lines[0]) continue
    let event = null
    let data = ''
    for (const line of lines) {
      if (line.startsWith('event: ')) event = line.slice(7).trim()
      else if (line.startsWith('data: ')) data += line.slice(6)
    }
    if (data) events.push({ event, data: JSON.parse(data) })
  }
  return events
}

test('buildCleanClaudeEnv strips third-party entrypoint and isolates auth modes', () => {
  const subEnv = buildCleanClaudeEnv({
    baseEnv: {
      PATH: '/usr/bin',
      HOME: '/Users/cc',
      CLAUDE_CODE_ENTRYPOINT: 'orca',
      ANTHROPIC_API_KEY: 'sk-should-not-leak',
      ANTHROPIC_AUTH_TOKEN: 'tok-should-not-leak',
    },
    authMode: 'keychain_local',
  })
  assert.equal(subEnv.CLAUDE_CODE_ENTRYPOINT, undefined)
  assert.equal(subEnv.ANTHROPIC_API_KEY, undefined)
  assert.equal(subEnv.ANTHROPIC_AUTH_TOKEN, undefined)
  assert.equal(subEnv.DISABLE_AUTOUPDATER, '1')

  const apiEnv = buildCleanClaudeEnv({
    baseEnv: { PATH: '/usr/bin', CLAUDE_CODE_ENTRYPOINT: 'orca' },
    authMode: 'api_key',
    apiKey: 'sk-official-console',
  })
  assert.equal(apiEnv.CLAUDE_CODE_ENTRYPOINT, undefined)
  assert.equal(apiEnv.ANTHROPIC_API_KEY, 'sk-official-console')
})

test('vm2api scheduler enforces strict tier ranking, sticky affinity, and forbids post-commit switch', async () => {
  let now = 1_000_000
  const sched = new Vm2ApiScheduler({ clock: () => now })
  sched.bootstrap({
    config_snapshot: {
      config_version: 1,
      pools: [{ id: 'default', enabled: true, intra_tier_strategy: 'balanced', session_sticky_enabled: true }],
      nodes: [
        { node_id: 'mini-hi', weight_tier: 9, sub_weight: 10, capacity: { max_concurrency: 2 } },
        { node_id: 'mini-lo', weight_tier: 5, sub_weight: 10, capacity: { max_concurrency: 2 } },
      ],
    },
  })

  // Turn 1 picks higher weight_tier (mini-hi)
  const l1 = await sched.acquire({ request_id: 'r1', origin_pool_id: 'default', session_id: 's1', model: 'claude-sonnet-4-5' })
  assert.equal(l1.selected_node.node_id, 'mini-hi')
  sched.commit({ lease_id: l1.lease_id })

  // Attempting to switch AFTER commit must fail with 409 lease_already_committed.
  await assert.rejects(
    () => sched.switch({ release_lease_id: l1.lease_id, next_attempt: { origin_pool_id: 'default', session_id: 's1' } }),
    (err) => err.code === 'lease_already_committed' && err.httpStatus === 409,
  )
  sched.release({ lease_id: l1.lease_id, outcome: 'ok', ttft_ms: 120 })

  // Mark mini-hi saturated with 429 cooldown -> sticky falls back to mini-lo on next turn.
  const l2 = await sched.acquire({ request_id: 'r2', origin_pool_id: 'default', session_id: 's1', model: 'claude-sonnet-4-5' })
  assert.equal(l2.selected_node.node_id, 'mini-hi')
  assert.equal(l2.explain.reason, 'sticky_l1_hit')

  // Uncommitted switch succeeds seamlessly.
  const l3 = await sched.switch({
    release_lease_id: l2.lease_id,
    failure: { error_class: ErrorClass.RATE_LIMIT_429, retry_after_sec: 30 },
    next_attempt: { request_id: 'r2_a2', origin_pool_id: 'default', session_id: 's1', model: 'claude-sonnet-4-5' },
  })
  assert.equal(l3.selected_node.node_id, 'mini-lo')
  sched.release({ lease_id: l3.lease_id, outcome: 'ok' })

  // Advance past 30s cooldown: mini-hi is admissible again, still sunk (band 2) behind healthy mini-lo
  // (exact vm2api tier_rank.rs sink_seq behavior) until an ok turn or unrest restores it.
  now += 31_000
  const sunkExplain = sched.explain({ origin_pool_id: 'default', session_id: 'new-sess', model: 'claude-sonnet-4-5' })
  assert.equal(sunkExplain.selected_node, 'claude_vm:mini-lo')
  assert.equal(sunkExplain.ranked_order.length, 2)
  assert.equal(sunkExplain.ranked_order[1].node_key, 'claude_vm:mini-hi')
  assert.equal(sunkExplain.ranked_order[1].restricted_band, 2)

  // After unrest / healthy recovery, mini-hi returns to band 0 and outranks mini-lo again.
  sched.unrest({ node_key: 'claude_vm:mini-hi' })
  const explain = sched.explain({ origin_pool_id: 'default', session_id: 'new-sess', model: 'claude-sonnet-4-5' })
  assert.equal(explain.selected_node, 'claude_vm:mini-hi')
})

test('E2E cluster: sticky multi-turn, pre-commit failover, post-commit no-replay, SSE framing, cancel & IPC auth', async () => {
  let failMini1OnceBeforeCommit = true
  let crashMini1AfterFirstDelta = false

  const { gw, baseUrl, cleanup } = await startCluster({
    nodeConfigs: [
      {
        nodeId: 'mini-1',
        weightTier: 8,
        driverOptions: {
          mockBehavior: {
            chunkDelayMs: 10,
            onTurn: async (session, payload, emit) => {
              if (failMini1OnceBeforeCommit) {
                failMini1OnceBeforeCommit = false
                emit({
                  kind: TurnEventKind.ERROR,
                  payload: { error_class: ErrorClass.RATE_LIMIT_429, http_status: 429, code: 'rate_limited', message: 'busy', retry_after_sec: 2 },
                })
                return
              }
              if (crashMini1AfterFirstDelta) {
                crashMini1AfterFirstDelta = false
                emit({ kind: TurnEventKind.DELTA, payload: { text: 'partial ' } })
                await new Promise((r) => setTimeout(r, 10))
                emit({
                  kind: TurnEventKind.ERROR,
                  payload: { error_class: ErrorClass.SERVER_5XX, http_status: 502, code: 'process_crashed', message: 'boom' },
                })
                return
              }
              return null // default echo
            },
          },
        },
      },
      {
        nodeId: 'mini-2',
        weightTier: 6,
        driverOptions: {
          mockBehavior: { chunkDelayMs: 10, emitRateLimitPct: 42 },
        },
      },
    ],
  })

  try {
    // 1. Pre-commit failover: mini-1 rejects with 429 before first delta -> gateway transparently switches to mini-2!
    const r1 = await fetch(`${baseUrl}/v1/chat/turns`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer sk-user' },
      body: JSON.stringify({ session_id: 'chat-A', prompt: 'hello world', stream: false }),
    })
    assert.equal(r1.status, 200)
    const j1 = await r1.json()
    assert.match(j1.text, /^\[mini-2\|turn=1\|ctx=1\] echo: hello world$/)

    // 2. Sticky L1 follow-up stays on mini-2 (warm session: turn=2, ctx=2, cache_read_input_tokens > 0).
    const r2 = await fetch(`${baseUrl}/v1/chat/turns`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer sk-user' },
      body: JSON.stringify({ session_id: 'chat-A', prompt: 'second msg', stream: false }),
    })
    assert.equal(r2.status, 200)
    const j2 = await r2.json()
    assert.match(j2.text, /^\[mini-2\|turn=2\|ctx=2\] echo: second msg$/)
    assert.ok(j2.usage.cache_read_input_tokens > 0)

    // 3. Verify passive rate_limit_event propagated to scheduler live telemetry.
    const liveRes = await fetch(`${baseUrl}/internal/v1/live`, {
      headers: { 'x-kin-internal-token': 'tok-int' },
    })
    assert.equal(liveRes.status, 200)
    const live = await liveRes.json()
    const mini2 = live.nodes.find((n) => n.node_id === 'mini-2')
    assert.equal(mini2.quota_util_5h_pct, 42)

    // 4. Verify internal IPC rejects missing/wrong token.
    const unauthRes = await fetch(`${baseUrl}/internal/v1/live`)
    assert.equal(unauthRes.status, 401)

    // 5. Anthropic /v1/messages SSE streaming works end-to-end.
    const sseRes = await fetch(`${baseUrl}/v1/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': 'sk-user',
        'x-session-id': 'chat-A',
      },
      body: JSON.stringify({
        model: 'claude-sonnet-4-5',
        stream: true,
        messages: [{ role: 'user', content: 'stream check' }],
      }),
    })
    assert.equal(sseRes.status, 200)
    const events = parseSse(await sseRes.text())
    const names = events.map((e) => e.event)
    assert.equal(names[0], 'message_start')
    assert.ok(names.includes('content_block_start'))
    assert.ok(names.includes('content_block_delta'))
    assert.ok(names.includes('content_block_stop'))
    assert.ok(names.includes('message_delta'))
    assert.equal(names[names.length - 1], 'message_stop')

    // 6. Post-commit failure does NOT replay onto mini-2 (emits partial text then error).
    gw.scheduler.unrest({ node_key: 'claude_vm:mini-1' })
    crashMini1AfterFirstDelta = true
    const crashRes = await fetch(`${baseUrl}/v1/chat/turns`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer sk-user' },
      body: JSON.stringify({ session_id: 'chat-crash', prompt: 'trigger', stream: true }),
    })
    const crashEvents = parseSse(await crashRes.text())
    assert.equal(crashEvents[0].event, 'delta')
    assert.equal(crashEvents[0].data.text, 'partial ')
    assert.equal(crashEvents[crashEvents.length - 1].event, 'error')
    assert.equal(crashEvents[crashEvents.length - 1].data.error.code, 'process_crashed')

    // Verify all leases released cleanly.
    const health = await gw.schedulerClient.health()
    assert.equal(health.active_leases, 0)
  } finally {
    await cleanup()
  }
})

test('E2E client disconnect propagates turn.cancel and releases lease, plus idle park works', async () => {
  const { gw, agents, baseUrl, cleanup } = await startCluster({
    nodeConfigs: [
      {
        nodeId: 'mini-slow',
        idleTtlMs: 80,
        driverOptions: { mockBehavior: { chunkDelayMs: 60 } },
      },
    ],
  })

  try {
    const controller = new AbortController()
    const fetchPromise = fetch(`${baseUrl}/v1/chat/turns`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer sk-user' },
      body: JSON.stringify({
        session_id: 'slow-sess',
        prompt: 'one two three four five six seven eight nine ten',
        stream: true,
      }),
      signal: controller.signal,
    })

    await new Promise((r) => setTimeout(r, 90))
    controller.abort()
    await fetchPromise.catch(() => {})

    await new Promise((r) => setTimeout(r, 150))
    const health = await gw.schedulerClient.health()
    assert.equal(health.active_leases, 0)
    assert.equal(agents[0].pool.inFlight, 0)

    // After idleTtlMs, warm session parks cleanly while retaining cliSessionUuid.
    const rec = agents[0].pool.sessions.get('slow-sess')
    assert.ok(rec)
    const savedUuid = rec.cliSessionUuid
    assert.ok(savedUuid)
    await agents[0].pool.parkIdleSessions()
    assert.equal(rec.state, 'parked')
    assert.equal(rec.cliSessionUuid, savedUuid)
  } finally {
    await cleanup()
  }
})

test('claude-agent-sdk preserves tool_result resume when trailing role:system messages are present', async () => {
  const payload = {
    messages: [
      { role: 'user', content: 'start services' },
      {
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'cd gptibo && ls' } },
          { type: 'tool_use', id: 'toolu_2', name: 'Bash', input: { command: 'curl -s localhost:5175' } },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'toolu_1', content: 'compose.yaml' },
          { type: 'tool_result', tool_use_id: 'toolu_2', content: 'Exit code 1', is_error: true },
        ],
      },
      {
        role: 'system',
        content: [{ type: 'text', text: '# Environment update\n - Primary working directory: /a/gptibo (was /a)' }],
      },
    ],
  }

  const results = extractToolResultsFromPayload(payload)
  assert.equal(results.length, 2)
  assert.equal(results[0].tool_use_id, 'toolu_1')
  assert.equal(results[1].tool_use_id, 'toolu_2')
  assert.equal(results[1].is_error, true)
  assert.equal(extractTrailingExtraText(payload), '')
  assert.match(extractTrailingSystemText(payload), /# Environment update/)

  const attached = appendSystemReminderToToolContent('compose.yaml', extractTrailingSystemText(payload))
  assert.deepEqual(attached, [
    { type: 'text', text: 'compose.yaml' },
    { type: 'text', text: '<system-reminder>\n# Environment update\n - Primary working directory: /a/gptibo (was /a)\n</system-reminder>' },
  ])

  // Verify resumeTools wakes up the paused bridge on toolu_1/toolu_2 and attaches the system reminder
  // to the last non-error matched tool_result instead of queuing an extra pump message.
  const resolved = []
  const pushed = []
  const session = new ClaudeAgentSdkSession({ sessionId: 's-sys-tail', cwd: '/tmp', model: 'claude-opus-5-6', toolMode: 'remote' })
  session.alive = true
  session.pausedTool = true
  session._pausedToolIds = ['toolu_1', 'toolu_2']
  session._pump = { push: (m) => pushed.push(m) }
  session._mcpBridge = {
    updateTools: () => false,
    resolveToolResult: (id, res) => {
      resolved.push({ id, res })
      if (resolved.length === 2) {
        queueMicrotask(() => session._currentTurn?.finish())
      }
      return true
    },
  }
  const ok = await session.resumeTools(payload, () => {})
  assert.equal(ok, true)
  assert.equal(pushed.length, 0)
  assert.equal(resolved.length, 2)
  assert.equal(resolved[0].id, 'toolu_1')
  assert.deepEqual(resolved[0].res.content, attached)
  assert.equal(resolved[1].id, 'toolu_2')
  assert.equal(resolved[1].res.content, 'Exit code 1')

  // Verify non-tool trailing role:system message does NOT leak stale tool_result and preserves warm user text.
  const warmFollowUp = {
    prompt: 'next task',
    messages: [
      { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_old', name: 'Bash', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_old', content: 'old' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'done' }] },
      { role: 'user', content: [{ type: 'text', text: 'next task' }] },
      { role: 'system', content: [{ type: 'text', text: '# Environment update\n - Primary working directory: /a/new' }] },
    ],
  }
  assert.deepEqual(extractToolResultsFromPayload(warmFollowUp), [])
  const warmText = extractTextFromPayload(warmFollowUp, false)
  assert.match(warmText, /next task/)
  assert.match(warmText, /# Environment update/)
})

test('LocalSessionPool persists sessionId -> cliSessionUuid across restarts and prunes expired/closed entries', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-sessmap-'))
  const mapPath = path.join(tmpDir, 'session-map.json')
  try {
    const pool1 = new LocalSessionPool({ nodeId: 'mini-p1', driver: 'mock', sessionMapPath: mapPath })
    const frames = []
    await pool1.runTurn(
      { request_id: 'r1', session_id: 'sess-keep', prompt: 'hello', tool_mode: 'local' },
      (f) => frames.push(f),
    )
    const uuid1 = pool1.sessions.get('sess-keep')?.cliSessionUuid
    assert.ok(uuid1)

    // Inject an expired entry directly to verify TTL pruning on load.
    const raw = JSON.parse(fs.readFileSync(mapPath, 'utf8'))
    raw.sessions['sess-expired'] = {
      cliSessionUuid: 'expired-uuid',
      toolMode: 'remote',
      lastActiveMs: Date.now() - 8 * 24 * 60 * 60_000,
      cwd: '/tmp/expired',
    }
    fs.writeFileSync(mapPath, JSON.stringify(raw))
    await pool1.shutdown()

    // Shutdown persists live sessions; re-inject expired entry before constructing pool2.
    const raw2 = JSON.parse(fs.readFileSync(mapPath, 'utf8'))
    raw2.sessions['sess-expired'] = {
      cliSessionUuid: 'expired-uuid',
      toolMode: 'remote',
      lastActiveMs: Date.now() - 8 * 24 * 60 * 60_000,
      cwd: '/tmp/expired',
    }
    fs.writeFileSync(mapPath, JSON.stringify(raw2))

    const pool2 = new LocalSessionPool({ nodeId: 'mini-p1', driver: 'mock', sessionMapPath: mapPath })
    const restored = pool2.sessions.get('sess-keep')
    assert.ok(restored)
    assert.equal(restored.cliSessionUuid, uuid1)
    assert.equal(restored.state, 'parked')
    assert.equal(pool2.sessions.has('sess-expired'), false)

    await pool2.closeSession('sess-keep')
    await pool2.shutdown()

    const pool3 = new LocalSessionPool({ nodeId: 'mini-p1', driver: 'mock', sessionMapPath: mapPath })
    assert.equal(pool3.sessions.has('sess-keep'), false)
    await pool3.shutdown()
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
