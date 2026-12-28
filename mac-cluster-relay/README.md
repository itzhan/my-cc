# mac-cluster-relay

基于 **Linux 中心调度转发网关（源自 `vm2api` 调度核心与 IPC 契约）+ Mac mini 原生单机执行层（借鉴 Orca `kept-agent` 与 Paseo 最小风险面）** 的集群中转方案。

> 零外部 npm 依赖，Node.js >= 22 即可直接运行与测试。

## 架构与模块

```text
mac-cluster-relay/
├── packages/
│   ├── protocol/
│   │   ├── frames.mjs              # 6 类反向长连接帧定义 + vm2api ErrorClass
│   │   └── ws.mjs                  # 零依赖 RFC 6455 WebSocket 服务端/客户端
│   ├── platform-scheduler/         # 从 vm2api crates/scheduler 提炼（去除了 Docker/KVM/PG/CRAG）
│   │   ├── engine.mjs              # Vm2ApiScheduler：准入、L1/L2 Sticky、分层 SWRR、两阶段 commit/switch、队列、冷却阶梯
│   │   ├── http-router.mjs         # 兼容 vm2api contracts/scheduler-ipc.json 的 /internal/v1/* 路由
│   │   └── client.mjs              # InProcessSchedulerClient & RemoteSchedulerClient（可无缝切真 Rust kin-scheduler）
│   ├── gateway/                    # Linux 中心网关（只保留转发与调度）
│   │   ├── node-hub.mjs            # /ws/node 反向长连接 Hub、心跳超时摘流、seq ack 去重
│   │   ├── forwarder.mjs           # 严格两阶段提交转发器（commit 前无感 switch，commit 后禁重放）
│   │   ├── server.mjs              # /v1/messages、/v1/chat/turns、/admin/*、/internal/v1/*
│   │   └── main.mjs
│   └── node-agent/                 # Mac mini 单机执行层
│       ├── env.mjs                 # 干净环境构建（清 CLAUDE_CODE_ENTRYPOINT、防 API Key/订阅混挂、禁自动升级）
│       ├── session-pool.mjs        # warm / parked / cold 三态会话池 + ringBuffer + ack
│       ├── drivers/
│       │   ├── claude-stream-json.mjs  # 官方 claude -p 双向 stream-json + control_request: interrupt
│       │   └── mock.mjs            # 本地 E2E 测试用确定性模拟驱动
│       ├── agent.mjs               # 反向 WS 客户端 + 指数退避重连 + 被动上报限额
│       └── main.mjs
├── deploy/
│   ├── com.relay.node-agent.plist  # Mac mini LaunchAgent 模板（gui/<uid> 自动登录域）
│   └── claude.sb                   # macOS sandbox-exec 沙箱模板
└── test/
    └── cluster.test.mjs            # 端到端集成测试
```

## 快速验证

```bash
cd mac-cluster-relay
npm test
```

## 启动方式

### 1. Linux 网关

```bash
NODE_TOKEN="replace-node-secret" \
INTERNAL_TOKEN="replace-internal-secret" \
GATEWAY_API_KEY="replace-user-key" \
GATEWAY_PORT=8787 \
npm run start:gateway
```

如果后续在具备 `rustc >= 1.98` 的机器上编译出了 `vm2api` 的真实 Rust `kin-scheduler`，只需加上：

```bash
SCHEDULER_URL="http://127.0.0.1:18787" \
INTERNAL_TOKEN="同 kin-scheduler 的 token" \
npm run start:gateway
```

网关和 Mac mini 节点代码**一行不用改**即可切换为真实 `vm2api` Rust 调度器。

### 2. Mac mini 单机执行层

```bash
NODE_ID="macmini-01" \
GATEWAY_URL="wss://your-gateway/ws/node" \
NODE_TOKEN="replace-node-secret" \
MAX_CONCURRENCY=2 \
AUTH_MODE="keychain_local" \
CLAUDE_SANDBOX_PROFILE="./deploy/claude.sb" \
npm run start:node-agent
```

若要切到官方按量 API Key，只需将 `AUTH_MODE="api_key"` 并注入 `ANTHROPIC_API_KEY`，同时清理该机上的个人 OAuth 登录态（`env.mjs` 保证两种模式严格隔离、绝不混挂）。

## 安全与风控收敛清单（对照 Orca/Paseo 源码审查结论）

- 不调用 `security` 读取 macOS Keychain
- 不主动轮询 `/api/oauth/usage`（仅被动消费 CLI 流式吐出的 `rate_limit_event`）
- 不调用 `cedar_ember` 重置接口，不伪装 `User-Agent`
- 不注入 `CLAUDE_CODE_ENTRYPOINT=orca`，并清理继承的第三方值
- 无任何后台定时巡检 / 记忆整理 / 心跳对话任务
- 严格一机一身份，不带多账号托管切换模块
- `commit` 前（未出首字节）可透明 `switch` 切机；`commit` 后严格禁止跨机重放
