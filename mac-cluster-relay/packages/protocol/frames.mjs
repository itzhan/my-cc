/**
 * Shared control/data frames between the Linux Gateway (Node Hub)
 * and each Mac mini `node-agent` over a single multiplexed reverse WebSocket.
 */

export const PROTOCOL_VERSION = 1

export const FrameType = Object.freeze({
  // Node -> Gateway
  REGISTER: 'register',
  HEARTBEAT: 'heartbeat',
  TURN_EVENT: 'turn.event',
  MODELS_REPORT: 'models.report',
  USAGE_REPORT: 'usage.report',
  NODE_ERROR: 'node.error',

  // Gateway -> Node
  REGISTERED: 'registered',
  TURN_START: 'turn.start',
  TURN_RESUME_TOOLS: 'turn.resume_tools',
  TURN_CANCEL: 'turn.cancel',
  MODELS_REQUEST: 'models.request',
  USAGE_REQUEST: 'usage.request',
  SESSION_CLOSE: 'session.close',

  // Bidirectional
  ACK: 'ack',
})

export const TurnEventKind = Object.freeze({
  META: 'meta',
  THINKING: 'thinking',
  DELTA: 'delta',
  TOOL_USE: 'tool_use',
  TOOL_RESULT: 'tool_result',
  RATE_LIMIT: 'rate_limit',
  DONE: 'done',
  ERROR: 'error',
})

/**
 * Error classes aligned with vm2api `scheduler-proto::ErrorClass`.
 * Only errors before gateway `commit()` are eligible for cross-node `switch()`.
 */
export const ErrorClass = Object.freeze({
  RATE_LIMIT_429: 'rate_limit429',
  OVERLOADED_529: 'overloaded529',
  KERNEL_BUSY: 'kernel_busy',
  QUOTA_EXHAUSTED: 'quota_exhausted',
  AUTH_ERROR: 'auth_error',
  SERVER_5XX: 'server5xx',
  CLIENT_4XX: 'client4xx',
  CONTEXT_TOO_LONG: 'context_too_long',
  REQUEST_PROTOCOL: 'request_protocol',
  PROCESS_CRASHED: 'server5xx',
  TRANSPORT: 'transport',
  TIMEOUT: 'timeout',
})

export function isRetryableBeforeCommit(errorClass) {
  return (
    errorClass === ErrorClass.RATE_LIMIT_429 ||
    errorClass === ErrorClass.OVERLOADED_529 ||
    errorClass === ErrorClass.KERNEL_BUSY ||
    errorClass === ErrorClass.QUOTA_EXHAUSTED ||
    errorClass === ErrorClass.AUTH_ERROR ||
    errorClass === ErrorClass.SERVER_5XX ||
    errorClass === ErrorClass.TRANSPORT ||
    errorClass === ErrorClass.TIMEOUT
  )
}

export function normalizeNodeKey(nodeId, nodeType = 'claude_vm') {
  return `${nodeType}:${nodeId}`
}

export function parseFrame(raw) {
  const msg = typeof raw === 'string' ? JSON.parse(raw) : raw
  if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') {
    throw new Error('invalid_frame: missing string type')
  }
  return msg
}
