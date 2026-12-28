/**
 * Clean child environment builder (Paseo-style minimal surface).
 *
 * Explicit rules:
 * - Never sets `CLAUDE_CODE_ENTRYPOINT` to a third-party name, and deletes any inherited value
 *   so the official CLI keeps its own default behavior.
 * - Never reads macOS Keychain via `security`.
 * - Enforces strict auth mode separation: never mixes `ANTHROPIC_API_KEY` with `keychain_local`.
 * - Disables silent CLI auto-updates so cluster nodes stay on a pinned, verified version.
 */

export function buildCleanClaudeEnv({
  baseEnv = process.env,
  authMode = 'keychain_local',
  apiKey = '',
  cwd,
} = {}) {
  const env = {}
  const ALLOW_KEYS = [
    'PATH',
    'HOME',
    'USER',
    'LOGNAME',
    'SHELL',
    'LANG',
    'LC_ALL',
    'TZ',
    'TMPDIR',
    'HTTPS_PROXY',
    'HTTP_PROXY',
    'NO_PROXY',
    'SSL_CERT_FILE',
    'NODE_EXTRA_CA_CERTS',
  ]

  for (const key of ALLOW_KEYS) {
    if (baseEnv[key] !== undefined) env[key] = baseEnv[key]
  }

  // Never inherit third-party entrypoint labels (e.g. 'orca').
  delete env.CLAUDE_CODE_ENTRYPOINT

  // Keep CLI version pinned; roll out upgrades intentionally after testing.
  env.DISABLE_AUTOUPDATER = '1'
  env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '0'

  if (cwd) {
    env.PWD = cwd
  }

  if (authMode === 'api_key') {
    const resolvedKey = apiKey || baseEnv.ANTHROPIC_API_KEY || ''
    if (!resolvedKey) {
      throw new Error('auth_mode=api_key requires ANTHROPIC_API_KEY')
    }
    env.ANTHROPIC_API_KEY = resolvedKey
  } else {
    // Strict separation: do not leak an API key into a local-subscription node.
    delete env.ANTHROPIC_API_KEY
    delete env.ANTHROPIC_AUTH_TOKEN
  }

  return env
}
