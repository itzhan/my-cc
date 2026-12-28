/**
 * Official `@anthropic-ai/claude-agent-sdk` driver.
 *
 * Supports two strictly isolated tool execution modes:
 * - `local`  (default for Playground / direct node turns): built-in Claude Code tools run on the node.
 * - `remote` (Plan B for standard stateless `/v1/messages` clients): built-in tools are completely
 *            disabled (`tools: []`), caller-supplied `tools[]` JSON Schemas are exposed verbatim via
 *            an in-process MCP bridge (`RemoteMcpBridge`), and each `tool_use` turn cleanly pauses
 *            at `stop_reason: "tool_use"` so the HTTP response ends immediately while the SDK process
 *            stays warm waiting for the customer's next `/v1/messages` carrying `tool_result`.
 */
import { spawn } from 'node:child_process'
import { query } from '@anthropic-ai/claude-agent-sdk'
import { ErrorClass, TurnEventKind } from '../../protocol/frames.mjs'
import { buildCleanClaudeEnv } from '../env.mjs'
import { RemoteMcpBridge } from '../remote-mcp-bridge.mjs'

class UserMessagePump {
  constructor() {
    this._queue = []
    this._waiters = []
    this._closed = false
  }

  push(msg) {
    if (this._closed) throw new Error('sdk_pump_closed')
    const waiter = this._waiters.shift()
    if (waiter) waiter.resolve({ value: msg, done: false })
    else this._queue.push(msg)
  }

  close() {
    if (this._closed) return
    this._closed = true
    while (this._waiters.length > 0) {
      this._waiters.shift().resolve({ value: undefined, done: true })
    }
  }

  [Symbol.asyncIterator]() {
    return {
      next: () => {
        if (this._queue.length > 0) {
          return Promise.resolve({ value: this._queue.shift(), done: false })
        }
        if (this._closed) {
          return Promise.resolve({ value: undefined, done: true })
        }
        return new Promise((resolve) => this._waiters.push({ resolve }))
      },
      return: () => {
        this.close()
        return Promise.resolve({ value: undefined, done: true })
      },
    }
  }
}

function normalizeToolsOption(payload, defaultEnableTools) {
  if (Array.isArray(payload.tools) && payload.tools.every((t) => typeof t === 'string')) {
    return payload.tools
  }
  if (payload.enable_tools === false) return []
  if (payload.enable_tools === true || defaultEnableTools) {
    return { type: 'preset', preset: 'claude_code' }
  }
  return []
}

function extractBlockText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const b of content) {
    if (!b) continue
    if (typeof b === 'string') parts.push(b)
    else if (b.type === 'text' && typeof b.text === 'string') parts.push(b.text)
    else if (b.type === 'tool_use') {
      parts.push(`[tool_use id=${b.id || ''} name=${b.name || ''} input=${JSON.stringify(b.input ?? {})}]`)
    } else if (b.type === 'tool_result') {
      const inner = typeof b.content === 'string' ? b.content : JSON.stringify(b.content ?? '')
      parts.push(`[tool_result id=${b.tool_use_id || ''} is_error=${Boolean(b.is_error)}]\n${inner}`)
    }
  }
  return parts.join('\n')
}

function getTrailingNonAssistantMessages(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return []
  const trailing = []
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (m?.role === 'assistant') break
    trailing.push(m)
  }
  trailing.reverse()
  return trailing
}

function formatTrailingSystemReminder(systemText) {
  const trimmed = String(systemText || '').trim()
  if (!trimmed) return ''
  return `<system-reminder>\n${trimmed}\n</system-reminder>`
}

export function extractTextFromPayload(payload, isColdStart = false) {
  if (Array.isArray(payload.messages) && payload.messages.length > 0) {
    if (!isColdStart || payload.messages.length === 1) {
      const trailing = getTrailingNonAssistantMessages(payload.messages)
      if (trailing.length > 1) {
        const parts = []
        for (const m of trailing) {
          const t = extractBlockText(m?.content).trim()
          if (!t) continue
          parts.push(m?.role === 'system' ? formatTrailingSystemReminder(t) : t)
        }
        if (parts.length > 0) return parts.join('\n\n')
      }
      if (typeof payload.prompt === 'string' && payload.prompt.length > 0 && trailing.every((m) => m?.role !== 'system')) {
        return payload.prompt
      }
      const last = payload.messages[payload.messages.length - 1]
      return extractBlockText(last?.content)
    }
    // Cold replay fallback when the client supplies prior multi-turn history (e.g. after timeout/restart).
    const lines = ['[Conversation history replay]']
    for (let i = 0; i < payload.messages.length - 1; i++) {
      const m = payload.messages[i]
      lines.push(`<${m.role || 'user'}>\n${extractBlockText(m.content)}\n</${m.role || 'user'}>`)
    }
    const last = payload.messages[payload.messages.length - 1]
    lines.push('\n[Latest message]')
    lines.push(extractBlockText(last?.content))
    return lines.join('\n')
  }
  return typeof payload.prompt === 'string' ? payload.prompt : ''
}

export function extractToolResultsFromPayload(payload) {
  if (Array.isArray(payload.tool_results) && payload.tool_results.length > 0) {
    return payload.tool_results
  }
  const out = []
  for (const msg of getTrailingNonAssistantMessages(payload.messages)) {
    if (msg?.role !== 'user' || !Array.isArray(msg.content)) continue
    for (const b of msg.content) {
      if (b?.type === 'tool_result' && b.tool_use_id) {
        out.push({
          tool_use_id: b.tool_use_id,
          content: b.content ?? '',
          is_error: Boolean(b.is_error),
        })
      }
    }
  }
  return out
}

export function extractTrailingExtraText(payload) {
  const parts = []
  for (const msg of getTrailingNonAssistantMessages(payload.messages)) {
    if (msg?.role !== 'user' || !Array.isArray(msg.content)) continue
    for (const b of msg.content) {
      if (b?.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
        parts.push(b.text)
      }
    }
  }
  return parts.join('\n')
}

export function extractTrailingSystemText(payload) {
  const parts = []
  for (const msg of getTrailingNonAssistantMessages(payload.messages)) {
    if (msg?.role !== 'system') continue
    const t = extractBlockText(msg.content).trim()
    if (t) parts.push(t)
  }
  return parts.join('\n\n')
}

export function appendSystemReminderToToolContent(content, systemText) {
  const reminder = formatTrailingSystemReminder(systemText)
  if (!reminder) return content
  const reminderBlock = { type: 'text', text: reminder }
  if (typeof content === 'string') {
    return content.length > 0 ? [{ type: 'text', text: content }, reminderBlock] : [reminderBlock]
  }
  if (Array.isArray(content)) {
    return [...content, reminderBlock]
  }
  if (content === null || content === undefined) {
    return [reminderBlock]
  }
  return [{ type: 'text', text: JSON.stringify(content) }, reminderBlock]
}

export class ClaudeAgentSdkSession {
  constructor({
    sessionId,
    cliSessionUuid = null,
    cwd,
    model,
    system,
    claudeBin = process.env.CLAUDE_BIN || '',
    remoteClaudeBin = process.env.NODE_REMOTE_CLAUDE_BIN || '',
    authMode = 'keychain_local',
    apiKey = '',
    enableTools = process.env.NODE_ENABLE_TOOLS !== '0',
    toolMode = 'local', // 'local' | 'remote'
    systemMode = process.env.NODE_REMOTE_SYSTEM_MODE || 'preset', // 'preset' | 'custom'
    remoteToolTimeoutMs = Number(process.env.REMOTE_TOOL_TIMEOUT_MS || 600_000),
    permissionMode = process.env.NODE_PERMISSION_MODE || 'bypassPermissions',
    allowedTools = null,
    settingSources = null,
    baseEnv = undefined,
    extraEnv = undefined,
  }) {
    this.sessionId = sessionId
    this.cliSessionUuid = cliSessionUuid
    this.cwd = cwd
    this.model = model
    this.system = system
    this.claudeBin = claudeBin
    this.remoteClaudeBin = remoteClaudeBin
    this.authMode = authMode
    this.apiKey = apiKey
    this.enableTools = enableTools
    this.toolMode = toolMode
    this.systemMode = systemMode
    this.remoteToolTimeoutMs = remoteToolTimeoutMs
    this.permissionMode = permissionMode
    this.allowedTools = allowedTools
    this.settingSources =
      settingSources ||
      (process.env.CLAUDE_SETTING_SOURCES
        ? process.env.CLAUDE_SETTING_SOURCES.split(',').map((s) => s.trim()).filter(Boolean)
        : undefined)
    this._baseEnv = baseEnv
    this._extraEnv = extraEnv

    this.alive = false
    this.pausedTool = false
    this._pausedToolIds = []
    this._pump = null
    this._query = null
    this._mcpBridge = null
    this._currentTurn = null
    this._emittedToolIds = new Set()
    this._pendingRemoteToolIds = new Set()
    this._expectedToolBlockCount = 0
    this._sawStopReasonToolUse = false
    this._pauseFallbackTimer = null
    this._streamedTextThisTurn = false
    this._turnUsage = {}
    this._sawStreamUsage = false
    this._loopPromise = null
  }

  _resetTurnState() {
    this._emittedToolIds.clear()
    this._pendingRemoteToolIds.clear()
    this._expectedToolBlockCount = 0
    this._sawStopReasonToolUse = false
    this._streamedTextThisTurn = false
    this._turnUsage = {}
    this._sawStreamUsage = false
    if (this._pauseFallbackTimer) {
      clearTimeout(this._pauseFallbackTimer)
      this._pauseFallbackTimer = null
    }
  }

  _stripToolName(name) {
    return this._mcpBridge ? this._mcpBridge.stripPrefix(name) : name
  }

  _maybePauseForRemoteTools() {
    if (this.toolMode !== 'remote' || !this._currentTurn) return false
    if (!this._sawStopReasonToolUse) return false
    if (this._expectedToolBlockCount > 0 && this._pendingRemoteToolIds.size < this._expectedToolBlockCount) {
      if (!this._pauseFallbackTimer) {
        this._pauseFallbackTimer = setTimeout(() => {
          this._pauseFallbackTimer = null
          if (this._currentTurn && this._sawStopReasonToolUse && this._pendingRemoteToolIds.size > 0) {
            this._commitPauseForRemoteTools()
          }
        }, 250)
        this._pauseFallbackTimer.unref?.()
      }
      return false
    }
    if (this._pendingRemoteToolIds.size === 0) return false
    return this._commitPauseForRemoteTools()
  }

  _commitPauseForRemoteTools() {
    const turn = this._currentTurn
    if (!turn) return false
    if (this._pauseFallbackTimer) {
      clearTimeout(this._pauseFallbackTimer)
      this._pauseFallbackTimer = null
    }
    const pendingIds = [...this._pendingRemoteToolIds]
    const usage = { ...this._turnUsage }
    this._pausedToolIds = pendingIds
    this.pausedTool = true
    this._currentTurn = null
    this._resetTurnState()

    turn.emit({
      kind: TurnEventKind.DONE,
      payload: {
        cli_session_uuid: this.cliSessionUuid,
        stop_reason: 'tool_use',
        pending_tool_ids: pendingIds,
        usage,
      },
    })
    turn.finish()
    return true
  }

  _ensureStarted(payload) {
    if (this.alive && this._pump && this._query) {
      if (this.toolMode === 'remote' && this._mcpBridge && Array.isArray(payload.tools)) {
        this._mcpBridge.updateTools(payload.tools)
      }
      return true // warm reuse
    }

    const env = buildCleanClaudeEnv({
      ...(this._baseEnv ? { baseEnv: this._baseEnv } : {}),
      authMode: this.authMode,
      apiKey: this.apiKey,
      cwd: this.cwd,
    })
    if (this._extraEnv && typeof this._extraEnv === 'object') {
      Object.assign(env, this._extraEnv)
    }

    const effectiveSystemMode = payload.system_mode || this.systemMode
    const systemPrompt =
      effectiveSystemMode === 'custom' && this.system
        ? { type: 'custom', prompt: this.system }
        : {
            type: 'preset',
            preset: 'claude_code',
            ...(this.system ? { append: this.system } : {}),
          }

    const options = {
      cwd: this.cwd,
      env,
      includePartialMessages: true,
      systemPrompt,
      // Paseo-style spawn hook: explicitly preserve the SDK's own version marker
      // and default entrypoint (`sdk-ts`) while never leaking a third-party identity.
      spawnClaudeCodeProcess: (spawnOptions) => {
        const childEnv = { ...spawnOptions.env }
        if (childEnv.CLAUDE_CODE_ENTRYPOINT === 'orca') {
          delete childEnv.CLAUDE_CODE_ENTRYPOINT
        }
        if (spawnOptions.env.CLAUDE_AGENT_SDK_VERSION) {
          childEnv.CLAUDE_AGENT_SDK_VERSION = spawnOptions.env.CLAUDE_AGENT_SDK_VERSION
        }
        return spawn(spawnOptions.command, spawnOptions.args, {
          cwd: spawnOptions.cwd,
          env: childEnv,
          signal: spawnOptions.signal,
          stdio: ['pipe', 'pipe', 'pipe'],
          shell: false,
        })
      },
      ...(this.model ? { model: this.model } : {}),
      ...(this.cliSessionUuid ? { resume: this.cliSessionUuid } : {}),
      ...(this.settingSources ? { settingSources: this.settingSources } : {}),
    }

    if (this.toolMode === 'remote') {
      // Remote mode requires Claude Code >= 2.1.326 for `initialize` MCP + append_system_prompt.
      // Omit `pathToClaudeCodeExecutable` unless explicitly overridden so the SDK uses its bundled 2.1.358 binary.
      if (this.remoteClaudeBin) {
        options.pathToClaudeCodeExecutable = this.remoteClaudeBin
      }
      // Official built-in flags: omit the Mac mini node's `# Environment` block (Primary working directory,
      // OS, Shell, git repo) and auto-memory path (which encodes node cwd) so the model reasons strictly
      // from the customer's own environment/paths — zero MITM, zero prompt rewriting, zero extra text appended.
      env.CLAUDE_CODE_DISABLE_ENVIRONMENT_INFO = '1'
      env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = '1'
      // Strictly disable ALL built-in tools on the Mac mini — tools execute on the customer's machine.
      options.tools = []
      options.permissionMode = 'bypassPermissions'
      options.allowDangerouslySkipPermissions = true

      const bridge = new RemoteMcpBridge({
        serverName: 'c',
        tools: Array.isArray(payload.tools) ? payload.tools : [],
        timeoutMs: this.remoteToolTimeoutMs,
      })
      this._mcpBridge = bridge
      options.mcpServers = { c: bridge.asSdkServerConfig() }
      options.hooks = {
        PreToolUse: [
          {
            matcher: '.*',
            hooks: [
              async (input) => {
                if (bridge.isBridgeTool(input?.tool_name)) {
                  bridge.bindPreToolUse(input.tool_name, input.tool_use_id, input.tool_input)
                  return {
                    hookSpecificOutput: {
                      hookEventName: 'PreToolUse',
                      permissionDecision: 'allow',
                    },
                  }
                }
                // Defense-in-depth: block any unexpected non-bridge tool on the Mac mini.
                return {
                  hookSpecificOutput: {
                    hookEventName: 'PreToolUse',
                    permissionDecision: 'deny',
                    permissionDecisionReason: 'Remote tool mode forbids local execution on node',
                  },
                }
              },
            ],
          },
        ],
      }
    } else {
      if (this.claudeBin) {
        options.pathToClaudeCodeExecutable = this.claudeBin
      }
      const toolsOpt = normalizeToolsOption(payload, this.enableTools)
      const toolsEnabled = Array.isArray(toolsOpt) ? toolsOpt.length > 0 : Boolean(toolsOpt)
      const effectivePermissionMode = payload.permission_mode || this.permissionMode
      options.tools = toolsOpt
      if (toolsEnabled) {
        if (effectivePermissionMode === 'bypassPermissions') {
          options.permissionMode = 'bypassPermissions'
          options.allowDangerouslySkipPermissions = true
        } else {
          options.permissionMode = effectivePermissionMode
        }
        const allowed = Array.isArray(payload.allowed_tools) ? payload.allowed_tools : this.allowedTools
        if (Array.isArray(allowed) && allowed.length > 0) {
          options.allowedTools = allowed
        }
      }
    }

    const pump = new UserMessagePump()
    const q = query({ prompt: pump, options })

    this._pump = pump
    this._query = q
    this.alive = true

    this._loopPromise = this._consumeLoop(q)
    return false // cold start
  }

  async _consumeLoop(q) {
    try {
      for await (const msg of q) {
        if (typeof msg?.session_id === 'string' && msg.session_id) {
          this.cliSessionUuid = msg.session_id
        }

        const turn = this._currentTurn
        if (!turn) continue

        if (msg.type === 'system' && msg.subtype === 'init') {
          const reportedTools = Array.isArray(msg.tools)
            ? msg.tools.map((t) => this._stripToolName(t))
            : []
          turn.emit({
            kind: TurnEventKind.META,
            payload: {
              cli_session_uuid: this.cliSessionUuid,
              model: msg.model || this.model,
              tools: reportedTools,
              driver: 'agent-sdk',
              tool_mode: this.toolMode,
            },
          })
          continue
        }

        if (msg.type === 'system' && msg.subtype === 'api_retry') {
          console.warn(
            `[agent-sdk] api_retry sid=${this.sessionId} attempt=${msg.attempt}/${msg.max_retries} status=${msg.error_status} err=${msg.error}`,
          )
          continue
        }

        if (msg.type === 'rate_limit_event' && msg.rate_limit_info) {
          const info = msg.rate_limit_info
          const utilPct = typeof info.utilization === 'number'
            ? (info.utilization <= 1 ? info.utilization * 100 : info.utilization)
            : undefined
          const resetMs = typeof info.resetsAt === 'number'
            ? (info.resetsAt < 1e12 ? info.resetsAt * 1000 : info.resetsAt)
            : undefined
          const limitType = String(info.rateLimitType || 'five_hour')
          const payload = { rate_limit_type: limitType, status: info.status || 'allowed' }
          if (limitType.startsWith('seven_day')) {
            if (utilPct !== undefined) payload.quota_util_7d_pct = utilPct
            if (resetMs !== undefined) payload.reset_7d_at_ms = resetMs
          } else if (limitType === 'five_hour' || !info.rateLimitType) {
            if (utilPct !== undefined) payload.quota_util_5h_pct = utilPct
            if (resetMs !== undefined) payload.reset_5h_at_ms = resetMs
          }
          turn.emit({
            kind: TurnEventKind.RATE_LIMIT,
            payload,
          })
          continue
        }

        if (msg.type === 'stream_event' && msg.event) {
          const ev = msg.event
          if (ev.type === 'message_start' && ev.message?.usage) {
            // Reset per API call so resumed tool turns report exact single-call context size
            // instead of accumulating prior tool legs (which caused false 169K compactions).
            this._turnUsage = { ...ev.message.usage }
            this._sawStreamUsage = true
          } else if (ev.type === 'content_block_start' && ev.content_block?.type === 'tool_use') {
            if (this.toolMode === 'remote') {
              this._expectedToolBlockCount += 1
            }
          } else if (ev.type === 'content_block_delta') {
            if (ev.delta?.type === 'text_delta' && ev.delta.text) {
              this._streamedTextThisTurn = true
              turn.emit({ kind: TurnEventKind.DELTA, payload: { text: ev.delta.text } })
            } else if (ev.delta?.type === 'thinking_delta' && ev.delta.thinking) {
              turn.emit({ kind: TurnEventKind.THINKING, payload: { thinking: ev.delta.thinking } })
            }
          } else if (ev.type === 'message_delta') {
            if (ev.usage) {
              for (const [k, v] of Object.entries(ev.usage)) {
                if (v !== undefined && v !== null) this._turnUsage[k] = v
              }
              this._sawStreamUsage = true
            }
            if (this.toolMode === 'remote' && ev.delta?.stop_reason === 'tool_use') {
              this._sawStopReasonToolUse = true
              this._maybePauseForRemoteTools()
            }
          }
          continue
        }

        // Structured assistant blocks (emit tool_use blocks once per tool id, stripped of `mcp__c__`).
        if (msg.type === 'assistant' && Array.isArray(msg.message?.content)) {
          let sawTool = false
          for (const block of msg.message.content) {
            if (block?.type === 'tool_use' && block.id && !this._emittedToolIds.has(block.id)) {
              this._emittedToolIds.add(block.id)
              sawTool = true
              if (this.toolMode === 'remote') {
                this._pendingRemoteToolIds.add(block.id)
              }
              turn.emit({
                kind: TurnEventKind.TOOL_USE,
                payload: {
                  id: block.id,
                  name: this._stripToolName(block.name),
                  input: block.input ?? {},
                },
              })
            } else if (block?.type === 'text' && block.text && !this._streamedTextThisTurn) {
              this._streamedTextThisTurn = true
              turn.emit({ kind: TurnEventKind.DELTA, payload: { text: block.text } })
            }
          }
          if (sawTool && this.toolMode === 'remote') {
            this._maybePauseForRemoteTools()
          }
          continue
        }

        // Tool results executed inside the agent loop (only emitted in `local` mode).
        if (this.toolMode !== 'remote' && msg.type === 'user' && Array.isArray(msg.message?.content)) {
          for (const block of msg.message.content) {
            if (block?.type === 'tool_result') {
              const contentText =
                typeof block.content === 'string'
                  ? block.content
                  : Array.isArray(block.content)
                    ? block.content
                        .map((c) => (typeof c === 'string' ? c : c?.text || JSON.stringify(c)))
                        .join('\n')
                    : JSON.stringify(block.content ?? '')
              turn.emit({
                kind: TurnEventKind.TOOL_RESULT,
                payload: {
                  tool_use_id: block.tool_use_id || '',
                  is_error: Boolean(block.is_error),
                  content: contentText.slice(0, 4000),
                },
              })
            }
          }
          continue
        }

        if (msg.type === 'result') {
          const finalUsage =
            this._sawStreamUsage && Object.keys(this._turnUsage).length > 0
              ? { ...this._turnUsage }
              : msg.usage || null
          this.pausedTool = false
          this._pausedToolIds = []
          this._currentTurn = null
          this._resetTurnState()

          if (msg.is_error || msg.subtype === 'error_during_execution') {
            const text = String(msg.result || msg.errors?.join('; ') || 'agent sdk execution error')
            const lower = text.toLowerCase()
            const isAuth = lower.includes('not logged in') || lower.includes('login') || lower.includes('401')
            const isRate = lower.includes('rate limit') || lower.includes('429')
            turn.emit({
              kind: TurnEventKind.ERROR,
              payload: {
                error_class: isAuth
                  ? ErrorClass.AUTH_ERROR
                  : isRate
                    ? ErrorClass.RATE_LIMIT_429
                    : ErrorClass.SERVER_5XX,
                http_status: isAuth ? 401 : isRate ? 429 : 502,
                code: isAuth ? 'auth_required' : isRate ? 'rate_limited' : 'sdk_error',
                message: text,
              },
            })
          } else {
            turn.emit({
              kind: TurnEventKind.DONE,
              payload: {
                cli_session_uuid: this.cliSessionUuid,
                stop_reason: msg.stop_reason || 'end_turn',
                usage: finalUsage,
              },
            })
          }
          turn.finish()
        }
      }
    } catch (err) {
      const turn = this._currentTurn
      this._currentTurn = null
      this.pausedTool = false
      this._pausedToolIds = []
      this._resetTurnState()
      if (turn) {
        const message = err?.message || String(err)
        const lower = message.toLowerCase()
        const isAuth = lower.includes('not logged in') || lower.includes('invalid api key')
        turn.emit({
          kind: TurnEventKind.ERROR,
          payload: {
            error_class: isAuth ? ErrorClass.AUTH_ERROR : ErrorClass.SERVER_5XX,
            http_status: isAuth ? 401 : 502,
            code: isAuth ? 'auth_required' : 'sdk_crashed',
            message,
          },
        })
        turn.finish()
      }
    } finally {
      this.alive = false
      this.pausedTool = false
      this._pausedToolIds = []
      this._resetTurnState()
      await this._mcpBridge?.close()
      this._mcpBridge = null
      this._pump?.close()
      this._pump = null
      this._query = null
    }
  }

  runTurn(payload, emit) {
    const hadResumeUuid = Boolean(this.cliSessionUuid)
    const wasWarm = this._ensureStarted(payload)
    this._resetTurnState()

    return new Promise((resolve) => {
      this._currentTurn = {
        requestId: payload.request_id,
        emit,
        finish: resolve,
      }
      // When restarting with a persisted `cliSessionUuid`, the SDK uses `--resume` so we must
      // NOT prepend `[Conversation history replay]` on top of the resumed session history.
      const text = extractTextFromPayload(payload, !wasWarm && !hadResumeUuid)
      try {
        this._pump.push({
          type: 'user',
          message: { role: 'user', content: text },
          parent_tool_use_id: null,
          session_id: this.cliSessionUuid || '',
        })
      } catch (err) {
        this._currentTurn = null
        emit({
          kind: TurnEventKind.ERROR,
          payload: { error_class: ErrorClass.SERVER_5XX, code: 'sdk_write_failed', message: err.message },
        })
        resolve()
      }
    })
  }

  /**
   * Plan B Turn 2+: wake up the paused SDK process with client-executed `tool_result` blocks.
   * Returns `false` if the session is not paused on those tool IDs so the pool can cold-replay.
   */
  resumeTools(payload, emit) {
    if (!this.alive || !this.pausedTool || !this._mcpBridge || this._pausedToolIds.length === 0) {
      console.warn(
        `[agent-sdk] resumeTools skipped sid=${this.sessionId} alive=${this.alive} pausedTool=${this.pausedTool} hasBridge=${Boolean(this._mcpBridge)} pausedCount=${this._pausedToolIds.length}`,
      )
      return Promise.resolve(false)
    }
    const results = extractToolResultsFromPayload(payload)
    if (results.length === 0) {
      console.warn(
        `[agent-sdk] resumeTools empty_results sid=${this.sessionId} pausedIds=${this._pausedToolIds.join(',')}`,
      )
      return Promise.resolve(false)
    }
    const expectedSet = new Set(this._pausedToolIds)
    const matched = results.filter((r) => expectedSet.has(r.tool_use_id))
    if (matched.length === 0) {
      console.warn(
        `[agent-sdk] resumeTools id_mismatch sid=${this.sessionId} pausedIds=${this._pausedToolIds.join(',')} receivedIds=${results.map((r) => r.tool_use_id).join(',')}`,
      )
      return Promise.resolve(false)
    }

    if (Array.isArray(payload.tools)) {
      this._mcpBridge.updateTools(payload.tools)
    }

    this._resetTurnState()
    const extraText = extractTrailingExtraText(payload)
    const trailingSystemText = extractTrailingSystemText(payload)
    // Attach trailing client `role: "system"` updates (e.g. `# Environment update`)
    // atomically onto the MCP tool_result payload so they land in the exact same
    // API call without queuing an unrequested extra turn on `_pump`.
    let reminderTargetIdx = -1
    if (trailingSystemText) {
      for (let i = matched.length - 1; i >= 0; i--) {
        if (!matched[i].is_error) {
          reminderTargetIdx = i
          break
        }
      }
      if (reminderTargetIdx === -1) reminderTargetIdx = matched.length - 1
    }
    const donePromise = new Promise((resolve) => {
      this._currentTurn = {
        requestId: payload.request_id,
        emit,
        finish: () => resolve(true),
      }
    })

    const matchedIds = new Set()
    for (let i = 0; i < matched.length; i++) {
      const tr = matched[i]
      matchedIds.add(tr.tool_use_id)
      const content =
        i === reminderTargetIdx
          ? appendSystemReminderToToolContent(tr.content, trailingSystemText)
          : tr.content
      this._mcpBridge.resolveToolResult(
        tr.tool_use_id,
        { content, isError: tr.is_error },
        true,
      )
    }
    // Fail-safe: resolve any missing parallel tool call from the same assistant batch so the loop never hangs.
    for (const id of this._pausedToolIds) {
      if (!matchedIds.has(id)) {
        this._mcpBridge.resolveToolResult(
          id,
          { content: 'Tool result omitted by client', isError: true },
          true,
        )
      }
    }
    this._pausedToolIds = []
    this.pausedTool = false

    if (extraText) {
      try {
        this._pump?.push({
          type: 'user',
          message: { role: 'user', content: extraText },
          parent_tool_use_id: null,
          session_id: this.cliSessionUuid || '',
        })
      } catch {}
    }

    return donePromise
  }

  async interrupt() {
    this._mcpBridge?.abortAll('Turn interrupted')
    if (!this.alive || !this._query) return
    try {
      await this._query.interrupt()
    } catch {
      await this.close()
    }
  }

  async close() {
    this.alive = false
    this.pausedTool = false
    this._pausedToolIds = []
    this._resetTurnState()
    try {
      await this._mcpBridge?.close()
    } catch {}
    this._mcpBridge = null
    try {
      this._pump?.close()
    } catch {}
    try {
      this._query?.close?.()
    } catch {}
    this._pump = null
    this._query = null
    if (this._loopPromise) {
      await Promise.race([this._loopPromise, new Promise((r) => setTimeout(r, 2_000))])
    }
  }
}

/**
 * Lightweight zero-token probe of the live models exposed by the node's official Claude Code CLI
 * via Agent SDK `query().supportedModels()`. Never touches Keychain or `/api/oauth/usage`.
 */
export async function probeSupportedModels({
  claudeBin = process.env.CLAUDE_BIN || '',
  remoteClaudeBin = process.env.NODE_REMOTE_CLAUDE_BIN || '',
  authMode = 'keychain_local',
  apiKey = '',
  cwd = process.cwd(),
  baseEnv = undefined,
  timeoutMs = 15_000,
} = {}) {
  const env = buildCleanClaudeEnv({
    ...(baseEnv ? { baseEnv } : {}),
    authMode,
    apiKey,
    cwd,
  })
  env.CLAUDE_CODE_DISABLE_ENVIRONMENT_INFO = '1'
  env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = '1'

  let releasePrompt
  const hold = new Promise((resolve) => {
    releasePrompt = resolve
  })
  async function* idlePrompt() {
    await hold
  }

  const bin = remoteClaudeBin || claudeBin
  const options = {
    cwd,
    env,
    tools: [],
    ...(bin ? { pathToClaudeCodeExecutable: bin } : {}),
    spawnClaudeCodeProcess: (spawnOptions) => {
      const childEnv = { ...spawnOptions.env }
      if (childEnv.CLAUDE_CODE_ENTRYPOINT === 'orca') {
        delete childEnv.CLAUDE_CODE_ENTRYPOINT
      }
      if (spawnOptions.env.CLAUDE_AGENT_SDK_VERSION) {
        childEnv.CLAUDE_AGENT_SDK_VERSION = spawnOptions.env.CLAUDE_AGENT_SDK_VERSION
      }
      return spawn(spawnOptions.command, spawnOptions.args, {
        cwd: spawnOptions.cwd,
        env: childEnv,
        signal: spawnOptions.signal,
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: false,
      })
    },
  }

  let timer
  const q = query({ prompt: idlePrompt(), options })
  try {
    const models = await Promise.race([
      q.supportedModels(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('supported_models_timeout')), timeoutMs)
        timer.unref?.()
      }),
    ])
    if (!Array.isArray(models)) return []
    return models
      .filter((m) => m && typeof m === 'object' && (m.resolvedModel || m.value))
      .map((m) => ({
        value: String(m.value || m.resolvedModel),
        resolvedModel: m.resolvedModel ? String(m.resolvedModel) : undefined,
        displayName: String(m.displayName || m.resolvedModel || m.value),
        description: typeof m.description === 'string' ? m.description : '',
        supportsEffort: Boolean(m.supportsEffort),
        supportedEffortLevels: Array.isArray(m.supportedEffortLevels)
          ? m.supportedEffortLevels.map(String)
          : [],
        supportsAdaptiveThinking: Boolean(m.supportsAdaptiveThinking),
        supportsFastMode: Boolean(m.supportsFastMode),
        supportsAutoMode: Boolean(m.supportsAutoMode),
      }))
  } finally {
    clearTimeout(timer)
    releasePrompt?.()
    try {
      q.close?.()
    } catch {}
  }
}

/**
 * On-demand manual `/usage` query via official Agent SDK experimental control API.
 * Strictly invoked ONLY on explicit administrator click (never on a background timer).
 * Always passes `{ skipBehaviors: true }` so local 7-day transcripts are never scanned.
 */
export async function probeUsage({
  claudeBin = process.env.CLAUDE_BIN || '',
  remoteClaudeBin = process.env.NODE_REMOTE_CLAUDE_BIN || '',
  authMode = 'keychain_local',
  apiKey = '',
  cwd = process.cwd(),
  baseEnv = undefined,
  timeoutMs = 20_000,
} = {}) {
  const env = buildCleanClaudeEnv({
    ...(baseEnv ? { baseEnv } : {}),
    authMode,
    apiKey,
    cwd,
  })
  env.CLAUDE_CODE_DISABLE_ENVIRONMENT_INFO = '1'
  env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = '1'

  let releasePrompt
  const hold = new Promise((resolve) => {
    releasePrompt = resolve
  })
  async function* idlePrompt() {
    await hold
  }

  const bin = remoteClaudeBin || claudeBin
  const options = {
    cwd,
    env,
    tools: [],
    ...(bin ? { pathToClaudeCodeExecutable: bin } : {}),
    spawnClaudeCodeProcess: (spawnOptions) => {
      const childEnv = { ...spawnOptions.env }
      if (childEnv.CLAUDE_CODE_ENTRYPOINT === 'orca') {
        delete childEnv.CLAUDE_CODE_ENTRYPOINT
      }
      if (spawnOptions.env.CLAUDE_AGENT_SDK_VERSION) {
        childEnv.CLAUDE_AGENT_SDK_VERSION = spawnOptions.env.CLAUDE_AGENT_SDK_VERSION
      }
      return spawn(spawnOptions.command, spawnOptions.args, {
        cwd: spawnOptions.cwd,
        env: childEnv,
        signal: spawnOptions.signal,
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: false,
      })
    },
  }

  let timer
  const q = query({ prompt: idlePrompt(), options })
  try {
    if (typeof q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET !== 'function') {
      throw new Error('sdk_get_usage_unavailable')
    }
    const raw = await Promise.race([
      q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('get_usage_timeout')), timeoutMs)
        timer.unref?.()
      }),
    ])
    const parseIsoMs = (iso) => {
      if (typeof iso !== 'string' || !iso) return null
      const ms = Date.parse(iso)
      return Number.isFinite(ms) ? ms : null
    }
    const rl = raw?.rate_limits || null
    const mapWin = (w) => {
      if (!w || typeof w !== 'object') return null
      // SDKControlGetUsageResponse specifies utilization in 0..100 scale directly.
      const pct = typeof w.utilization_precise === 'number'
        ? w.utilization_precise
        : (typeof w.utilization === 'number' ? w.utilization : null)
      return {
        utilization_pct: pct != null ? Number(pct.toFixed(1)) : null,
        resets_at: w.resets_at || null,
        resets_at_ms: parseIsoMs(w.resets_at),
      }
    }
    return {
      subscription_type: raw?.subscription_type || null,
      rate_limits_available: Boolean(raw?.rate_limits_available),
      five_hour: mapWin(rl?.five_hour),
      seven_day: mapWin(rl?.seven_day),
      seven_day_opus: mapWin(rl?.seven_day_opus),
      fetched_at_ms: Date.now(),
    }
  } finally {
    clearTimeout(timer)
    releasePrompt?.()
    try {
      q.close?.()
    } catch {}
  }
}
