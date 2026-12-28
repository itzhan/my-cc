/**
 * Zero-dependency in-process MCP JSON-RPC bridge for client-side tool execution (Plan B).
 *
 * - Passes caller-supplied Anthropic `tools[]` JSON Schemas verbatim (no Zod conversion loss).
 * - Sets `alwaysLoad: true` on both server config and per-tool `_meta` so tools are never
 *   hidden behind ToolSearch.
 * - Never executes any tool on the Mac mini! Each `tools/call` suspends on a Promise keyed by
 *   its exact Anthropic `tool_use_id` (captured from the `PreToolUse` hook), waiting until the
 *   customer's client executes the tool locally and returns `tool_result` on the next HTTP turn.
 */
import crypto from 'node:crypto'

export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  const keys = Object.keys(value).sort()
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`
}

export function normalizeToolDefs(rawTools) {
  if (!Array.isArray(rawTools)) return []
  return rawTools
    .filter((t) => t && typeof t === 'object' && typeof t.name === 'string' && t.name.trim())
    .map((t) => ({
      name: t.name.trim(),
      description: typeof t.description === 'string' ? t.description : '',
      input_schema:
        t.input_schema && typeof t.input_schema === 'object'
          ? t.input_schema
          : { type: 'object', properties: {} },
    }))
}

export function computeToolsDigest(tools) {
  return crypto.createHash('sha256').update(canonicalJson(normalizeToolDefs(tools))).digest('hex')
}

function normalizeMcpContent(content) {
  if (typeof content === 'string') {
    return [{ type: 'text', text: content }]
  }
  if (Array.isArray(content)) {
    const out = []
    for (const block of content) {
      if (typeof block === 'string') {
        out.push({ type: 'text', text: block })
      } else if (block?.type === 'text' && typeof block.text === 'string') {
        out.push({ type: 'text', text: block.text })
      } else if (block?.type === 'image' && block.source?.type === 'base64') {
        out.push({
          type: 'image',
          data: block.source.data,
          mimeType: block.source.media_type || 'image/png',
        })
      } else if (block !== undefined) {
        out.push({ type: 'text', text: JSON.stringify(block) })
      }
    }
    return out.length > 0 ? out : [{ type: 'text', text: '' }]
  }
  if (content === null || content === undefined) {
    return [{ type: 'text', text: '' }]
  }
  return [{ type: 'text', text: JSON.stringify(content) }]
}

export class RemoteMcpBridge {
  constructor({
    serverName = 'c',
    tools = [],
    timeoutMs = 600_000,
    onToolCallStarted = null,
  } = {}) {
    this.serverName = serverName
    this.prefix = `mcp__${serverName}__`
    this.timeoutMs = Math.max(10_000, timeoutMs)
    this._onToolCallStarted = onToolCallStarted
    this._tools = normalizeToolDefs(tools)
    this.toolsDigest = computeToolsDigest(this._tools)
    this._transport = null
    this._preHookQueue = [] // [{ toolUseId, name, inputKey }]
    this._pendingCalls = new Map() // toolUseId -> { toolUseId, name, resolve, timer, settled }
    this._earlyResults = new Map() // toolUseId -> MCP CallToolResult (handles fast Turn 2 race)
    this._unmatchedCounter = 0
  }

  stripPrefix(name) {
    if (typeof name !== 'string') return name
    return name.startsWith(this.prefix) ? name.slice(this.prefix.length) : name
  }

  isBridgeTool(name) {
    return typeof name === 'string' && name.startsWith(this.prefix)
  }

  hasPendingCalls() {
    return this._pendingCalls.size > 0
  }

  pendingToolIds() {
    return [...this._pendingCalls.keys()]
  }

  asSdkServerConfig() {
    return {
      type: 'sdk',
      name: this.serverName,
      timeout: this.timeoutMs,
      alwaysLoad: true,
      instance: this,
    }
  }

  /**
   * Called by the Agent SDK's `connectSdkMcpServer`.
   * Matches the minimal MCP Transport contract (`onmessage`, `send`, `start`, `close`).
   */
  async connect(transport) {
    this._transport = transport
    transport.onmessage = (msg) => {
      void this._handleMessage(msg)
    }
    const prevClose = transport.onclose
    transport.onclose = () => {
      this.abortAll('MCP transport closed')
      prevClose?.()
    }
    if (typeof transport.start === 'function') {
      await transport.start()
    }
  }

  async close() {
    this.abortAll('MCP bridge closed')
    const t = this._transport
    this._transport = null
    try {
      await t?.close?.()
    } catch {}
  }

  /**
   * Records exact Anthropic `tool_use_id` emitted by Claude Code's `PreToolUse` hook
   * immediately before the corresponding MCP `tools/call` JSON-RPC arrives.
   */
  bindPreToolUse(rawToolName, toolUseId, toolInput) {
    if (!toolUseId) return
    const name = this.stripPrefix(rawToolName)
    this._preHookQueue.push({
      toolUseId,
      name,
      inputKey: canonicalJson(toolInput ?? {}),
    })
  }

  _consumeToolUseId(name, args) {
    const inputKey = canonicalJson(args ?? {})
    // 1. Exact (name, canonical args) match — immune to parallel identical-tool calls.
    let idx = this._preHookQueue.findIndex((e) => e.name === name && e.inputKey === inputKey)
    if (idx === -1) {
      // 2. Same tool name FIFO.
      idx = this._preHookQueue.findIndex((e) => e.name === name)
    }
    if (idx === -1 && this._preHookQueue.length > 0) {
      idx = 0
    }
    if (idx !== -1) {
      return this._preHookQueue.splice(idx, 1)[0].toolUseId
    }
    this._unmatchedCounter += 1
    return `unmatched_${this._unmatchedCounter}`
  }

  updateTools(rawTools) {
    if (!Array.isArray(rawTools)) return false
    const next = normalizeToolDefs(rawTools)
    const nextDigest = computeToolsDigest(next)
    if (nextDigest === this.toolsDigest) return false
    this._tools = next
    this.toolsDigest = nextDigest
    this._send({
      jsonrpc: '2.0',
      method: 'notifications/tools/list_changed',
    })
    return true
  }

  resolveToolResult(toolUseId, { content = '', isError = false } = {}, allowEarly = false) {
    const formatted = {
      content: normalizeMcpContent(content),
      ...(isError ? { isError: true } : {}),
    }
    const entry = this._pendingCalls.get(toolUseId)
    if (entry && !entry.settled) {
      entry.settled = true
      clearTimeout(entry.timer)
      this._pendingCalls.delete(toolUseId)
      entry.resolve(formatted)
      return true
    }
    if (allowEarly && toolUseId) {
      this._earlyResults.set(toolUseId, formatted)
      return true
    }
    return false
  }

  abortAll(reason = 'Tool execution cancelled') {
    this._preHookQueue = []
    this._earlyResults.clear()
    for (const [id, entry] of this._pendingCalls.entries()) {
      if (entry.settled) continue
      entry.settled = true
      clearTimeout(entry.timer)
      this._pendingCalls.delete(id)
      entry.resolve({
        content: [{ type: 'text', text: reason }],
        isError: true,
      })
    }
  }

  _send(message) {
    if (!this._transport) return
    try {
      void this._transport.send(message)
    } catch {}
  }

  _reply(id, result) {
    if (id === undefined || id === null) return
    this._send({ jsonrpc: '2.0', id, result })
  }

  _replyError(id, code, message) {
    if (id === undefined || id === null) return
    this._send({ jsonrpc: '2.0', id, error: { code, message } })
  }

  async _handleMessage(msg) {
    if (!msg || typeof msg !== 'object') return
    const { id, method, params } = msg
    if (!method) return

    // Notifications (no id) require no response.
    if (id === undefined || id === null) return

    try {
      if (method === 'initialize') {
        this._reply(id, {
          protocolVersion: params?.protocolVersion || '2025-11-25',
          capabilities: {
            tools: { listChanged: true },
          },
          serverInfo: {
            name: this.serverName,
            version: '1.0.0',
          },
        })
        return
      }

      if (method === 'ping') {
        this._reply(id, {})
        return
      }

      if (method === 'tools/list') {
        this._reply(id, {
          tools: this._tools.map((t) => ({
            name: t.name,
            description: t.description,
            inputSchema: t.input_schema,
            _meta: { 'anthropic/alwaysLoad': true },
          })),
        })
        return
      }

      if (method === 'tools/call') {
        const name = typeof params?.name === 'string' ? params.name : ''
        const args = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {}
        const toolUseId = this._consumeToolUseId(name, args)

        if (this._earlyResults.has(toolUseId)) {
          const early = this._earlyResults.get(toolUseId)
          this._earlyResults.delete(toolUseId)
          this._reply(id, early)
          return
        }

        const result = await new Promise((resolve) => {
          const timer = setTimeout(() => {
            const entry = this._pendingCalls.get(toolUseId)
            if (entry && !entry.settled) {
              entry.settled = true
              this._pendingCalls.delete(toolUseId)
              resolve({
                content: [{ type: 'text', text: `Client tool call timed out after ${this.timeoutMs}ms` }],
                isError: true,
              })
            }
          }, this.timeoutMs)
          timer.unref?.()

          this._pendingCalls.set(toolUseId, {
            toolUseId,
            name,
            args,
            resolve,
            timer,
            settled: false,
          })

          this._onToolCallStarted?.({ toolUseId, name, input: args })
        })

        this._reply(id, result)
        return
      }

      this._replyError(id, -32601, `Method not found: ${method}`)
    } catch (err) {
      this._replyError(id, -32603, err?.message || String(err))
    }
  }
}
