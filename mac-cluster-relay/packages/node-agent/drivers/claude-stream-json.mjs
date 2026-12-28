/**
 * Official Claude Code CLI driver using bidirectional `stream-json` + control_request.
 * Follows the verified Orca/Paseo transport without any Keychain polling, reset-grant calls,
 * spoofed User-Agent headers, or third-party entrypoint labels.
 */
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import readline from 'node:readline'
import { ErrorClass, TurnEventKind } from '../../protocol/frames.mjs'
import { buildCleanClaudeEnv } from '../env.mjs'

export class ClaudeStreamJsonSession {
  constructor({
    sessionId,
    cliSessionUuid = null,
    cwd,
    model,
    system,
    claudeBin = process.env.CLAUDE_BIN || 'claude',
    sandboxProfile = process.env.CLAUDE_SANDBOX_PROFILE || '',
    authMode = 'keychain_local',
    apiKey = '',
    disableTools = true,
  }) {
    this.sessionId = sessionId
    this.cliSessionUuid = cliSessionUuid
    this.cwd = cwd
    this.model = model
    this.system = system
    this.claudeBin = claudeBin || 'claude'
    this.sandboxProfile = sandboxProfile
    this.authMode = authMode
    this.apiKey = apiKey
    this.disableTools = disableTools

    this.child = null
    this.alive = false
    this.currentTurn = null
    this.stderrTail = ''
    this._pendingControl = new Map()
  }

  _buildArgs() {
    const args = [
      '-p',
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--include-partial-messages',
      '--verbose',
      '--strict-mcp-config',
    ]
    if (this.disableTools) {
      args.push('--tools', '')
    }
    if (process.env.CLAUDE_SAFE_MODE === '1') {
      args.push('--safe-mode')
    }
    if (this.model) {
      args.push('--model', this.model)
    }
    if (this.system) {
      args.push('--system-prompt', this.system)
    }
    if (this.cliSessionUuid) {
      args.push('--resume', this.cliSessionUuid)
    }
    return args
  }

  ensureStarted() {
    if (this.alive && this.child && !this.child.killed) return

    const claudeArgs = this._buildArgs()
    const useSandbox = Boolean(this.sandboxProfile) && process.platform === 'darwin'
    const cmd = useSandbox ? 'sandbox-exec' : this.claudeBin
    const args = useSandbox ? ['-f', this.sandboxProfile, this.claudeBin, ...claudeArgs] : claudeArgs
    const env = buildCleanClaudeEnv({
      authMode: this.authMode,
      apiKey: this.apiKey,
      cwd: this.cwd,
    })

    const child = spawn(cmd, args, {
      cwd: this.cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    })

    this.child = child
    this.alive = true
    this.stderrTail = ''

    const rl = readline.createInterface({ input: child.stdout })
    rl.on('line', (line) => this._handleStdoutLine(line))

    child.stderr.on('data', (chunk) => {
      this.stderrTail = (this.stderrTail + chunk.toString('utf8')).slice(-4096)
    })

    child.on('exit', (code, signal) => {
      this.alive = false
      const turn = this.currentTurn
      this.currentTurn = null
      for (const p of this._pendingControl.values()) {
        p.reject(new Error(`cli_exited_${code ?? signal}`))
      }
      this._pendingControl.clear()
      if (turn) {
        const lower = this.stderrTail.toLowerCase()
        const isAuth =
          lower.includes('not logged in') ||
          lower.includes('please run /login') ||
          lower.includes('unauthorized') ||
          lower.includes('invalid api key')
        turn.emit({
          kind: TurnEventKind.ERROR,
          payload: {
            error_class: isAuth ? ErrorClass.AUTH_ERROR : ErrorClass.PROCESS_CRASHED,
            code: isAuth ? 'auth_required' : 'process_exited',
            message: this.stderrTail.trim() || `claude exited (code=${code}, signal=${signal})`,
          },
        })
        turn.finish()
      }
    })

    child.on('error', (err) => {
      this.alive = false
      const turn = this.currentTurn
      this.currentTurn = null
      if (turn) {
        turn.emit({
          kind: TurnEventKind.ERROR,
          payload: {
            error_class: ErrorClass.SERVER_5XX,
            code: 'spawn_failed',
            message: err.message,
          },
        })
        turn.finish()
      }
    })
  }

  _writeJson(obj) {
    if (!this.child || !this.child.stdin.writable) {
      throw new Error('cli_stdin_closed')
    }
    this.child.stdin.write(`${JSON.stringify(obj)}\n`)
  }

  _handleStdoutLine(line) {
    const trimmed = line.trim()
    if (!trimmed) return
    let msg
    try {
      msg = JSON.parse(trimmed)
    } catch {
      return
    }

    // Control responses (e.g. interrupt / set_model).
    if (msg.type === 'control_response') {
      const reqId = msg.response?.request_id
      const pending = reqId ? this._pendingControl.get(reqId) : null
      if (pending) {
        this._pendingControl.delete(reqId)
        pending.resolve(msg.response)
      }
      return
    }

    // Capture CLI session UUID for future --resume after idle parking.
    if (typeof msg.session_id === 'string' && msg.session_id) {
      this.cliSessionUuid = msg.session_id
    }

    const turn = this.currentTurn
    if (!turn) return

    // Passive rate-limit events emitted naturally by the official CLI.
    if (msg.type === 'rate_limit_event' && msg.rate_limit_info) {
      const info = msg.rate_limit_info
      turn.emit({
        kind: TurnEventKind.RATE_LIMIT,
        payload: {
          quota_util_5h_pct: typeof info.utilization === 'number' ? info.utilization * 100 : undefined,
          reset_5h_at_ms: typeof info.resetsAt === 'number' ? info.resetsAt * 1000 : undefined,
        },
      })
      return
    }

    if (msg.type === 'system' && msg.subtype === 'init') {
      turn.emit({
        kind: TurnEventKind.META,
        payload: { cli_session_uuid: this.cliSessionUuid, model: msg.model || this.model },
      })
      return
    }

    // Streaming token deltas (--include-partial-messages).
    if (msg.type === 'stream_event' && msg.event) {
      const ev = msg.event
      if (ev.type === 'content_block_delta') {
        if (ev.delta?.type === 'text_delta' && ev.delta.text) {
          turn.emit({ kind: TurnEventKind.DELTA, payload: { text: ev.delta.text } })
        } else if (ev.delta?.type === 'thinking_delta' && ev.delta.thinking) {
          turn.emit({ kind: TurnEventKind.THINKING, payload: { thinking: ev.delta.thinking } })
        }
      }
      return
    }

    // Terminal result event for this turn.
    if (msg.type === 'result') {
      this.currentTurn = null
      if (msg.is_error || msg.subtype === 'error_during_execution') {
        const text = String(msg.result || msg.error || 'claude turn error')
        const lower = text.toLowerCase()
        const isAuth = lower.includes('not logged in') || lower.includes('login') || lower.includes('401')
        const isRateLimit = lower.includes('rate limit') || lower.includes('429')
        turn.emit({
          kind: TurnEventKind.ERROR,
          payload: {
            error_class: isAuth
              ? ErrorClass.AUTH_ERROR
              : isRateLimit
                ? ErrorClass.RATE_LIMIT_429
                : ErrorClass.SERVER_5XX,
            http_status: isAuth ? 401 : isRateLimit ? 429 : 502,
            code: isAuth ? 'auth_required' : isRateLimit ? 'rate_limited' : 'cli_error',
            message: text,
          },
        })
      } else {
        turn.emit({
          kind: TurnEventKind.DONE,
          payload: {
            cli_session_uuid: this.cliSessionUuid,
            stop_reason: msg.stop_reason || 'end_turn',
            usage: msg.usage || null,
          },
        })
      }
      turn.finish()
    }
  }

  runTurn(payload, emit) {
    this.ensureStarted()
    return new Promise((resolve) => {
      this.currentTurn = {
        requestId: payload.request_id,
        emit,
        finish: resolve,
      }
      const text =
        typeof payload.prompt === 'string' && payload.prompt.length > 0
          ? payload.prompt
          : Array.isArray(payload.messages) && payload.messages.length > 0
            ? String(payload.messages[payload.messages.length - 1].content || '')
            : ''
      try {
        this._writeJson({
          type: 'user',
          message: { role: 'user', content: text },
        })
      } catch (err) {
        this.currentTurn = null
        emit({
          kind: TurnEventKind.ERROR,
          payload: { error_class: ErrorClass.SERVER_5XX, code: 'write_failed', message: err.message },
        })
        resolve()
      }
    })
  }

  async interrupt() {
    if (!this.alive || !this.child) return
    const reqId = `ctrl_${crypto.randomBytes(6).toString('hex')}`
    try {
      this._writeJson({
        type: 'control_request',
        request_id: reqId,
        request: { subtype: 'interrupt' },
      })
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          this._pendingControl.delete(reqId)
          reject(new Error('interrupt_timeout'))
        }, 2_000)
        this._pendingControl.set(reqId, {
          resolve: (v) => { clearTimeout(timer); resolve(v) },
          reject: (e) => { clearTimeout(timer); reject(e) },
        })
      })
    } catch {
      this.child?.kill('SIGINT')
    }
  }

  async close() {
    if (!this.alive || !this.child) return
    const child = this.child
    this.alive = false
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        try { child.kill('SIGKILL') } catch {}
        resolve()
      }, 3_000)
      child.once('exit', () => { clearTimeout(timer); resolve() })
      try {
        child.stdin.end()
        child.kill('SIGTERM')
      } catch {
        clearTimeout(timer)
        resolve()
      }
    })
  }
}
