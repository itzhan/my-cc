import { NodeAgent } from './agent.mjs'

const nodeId = process.env.NODE_ID || `macmini-${process.pid}`
const gatewayUrl = process.env.GATEWAY_URL || 'ws://127.0.0.1:8787/ws/node'
const driver = process.env.NODE_DRIVER || 'agent-sdk' // 'agent-sdk' | 'claude' | 'mock'

const agent = new NodeAgent({
  nodeId,
  gatewayUrl,
  nodeToken: process.env.NODE_TOKEN || '',
  poolId: process.env.POOL_ID || 'default',
  weightTier: Number(process.env.WEIGHT_TIER || 5),
  subWeight: Number(process.env.SUB_WEIGHT || 10),
  maxConcurrency: Number(process.env.MAX_CONCURRENCY || 2),
  idleTtlMs: Number(process.env.SESSION_IDLE_TTL_MS || 5 * 60_000),
  authMode: process.env.AUTH_MODE || 'keychain_local',
  apiKey: process.env.ANTHROPIC_API_KEY || '',
  driver,
  driverOptions: {
    claudeBin: process.env.CLAUDE_BIN || '',
    sandboxProfile: process.env.CLAUDE_SANDBOX_PROFILE || '',
    enableTools: process.env.NODE_ENABLE_TOOLS !== '0',
    permissionMode: process.env.NODE_PERMISSION_MODE || 'bypassPermissions',
  },
})

await agent.start()
console.log(`[node-agent] ${nodeId} connecting to ${gatewayUrl} (driver=${driver}, authMode=${agent.authMode})`)

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => {
    console.log(`[node-agent] ${sig} received, shutting down`)
    await agent.stop()
    process.exit(0)
  })
}
