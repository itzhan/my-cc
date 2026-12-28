import { createGatewayServer } from './server.mjs'

const host = process.env.GATEWAY_HOST || '0.0.0.0'
const port = Number(process.env.GATEWAY_PORT || 8787)

const gw = createGatewayServer({
  nodeToken: process.env.NODE_TOKEN || '',
  internalToken: process.env.INTERNAL_TOKEN || '',
  apiKey: process.env.GATEWAY_API_KEY || '',
  remoteSchedulerUrl: process.env.SCHEDULER_URL || '',
  defaultPoolId: process.env.DEFAULT_POOL_ID || 'default',
  heartbeatTimeoutMs: Number(process.env.HEARTBEAT_TIMEOUT_MS || 30_000),
  maxSwitchAttempts: Number(process.env.MAX_SWITCH_ATTEMPTS || 3),
})

await gw.ready
gw.server.listen(port, host, () => {
  const mode = process.env.SCHEDULER_URL ? `remote kin-scheduler (${process.env.SCHEDULER_URL})` : 'embedded scheduler'
  console.log(`[gateway] listening on http://${host}:${port} (mode=${mode}, WS Hub: /ws/node, API: /v1/messages & /v1/chat/turns)`)
})

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => {
    console.log(`[gateway] ${sig} received, shutting down`)
    await gw.close()
    process.exit(0)
  })
}
