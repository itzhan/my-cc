# my-cc

基于裁剪版 `vm2api` Rust 调度核心 + 原生 Mac mini 物理节点执行层（`@anthropic-ai/claude-agent-sdk`）的集群中转站与现代管理控制台。

## 架构概览

```text
客户 CLI / SDK (/v1/messages, /v1/chat/completions, /v1/models)
        │
        ▼
┌──────────────────────────────────────────────────────────┐
│  中心调度平台 kin-macmini (Rust + Axum + PostgreSQL)      │
│  - 真实 scheduler-core 引擎：分层权重、粘性调度、两阶段提交 │
│  - 服务端前置风控（支持 TypeSafe AI JEV / OpenAI 审核）     │
│  - 抗暴力破解认证守卫（常量时间比对 + IP 失败锁定）         │
│  - 现代管理控制台 web-macmini (React + Vite + Tailwind v4) │
└───────────────────────────┬──────────────────────────────┘
                            │ 反向 WebSocket (/ws/node, NODE_TOKEN 鉴权)
              ┌─────────────┴─────────────┐
              ▼                           ▼
   Mac mini 节点 01            Mac mini 节点 02
   (mac-cluster-relay)         (mac-cluster-relay)
   官方 claude-agent-sdk       官方 claude-agent-sdk
   无主动轮询 / 无钥匙串读取    无主动轮询 / 无钥匙串读取
```

## 目录结构

- `crates/scheduler/`：裁剪保留自 `vm2api` 的调度核心 (`credential-health`、`scheduler-proto`、`scheduler-core`、`scheduler-daemon`)
- `crates/macmini-platform/`：中心网关 `kin-macmini`（HTTP/SSE/WS、PostgreSQL 持久化、计费与 SLA 聚合、抗爆破守卫、服务端前置风控）
- `web-macmini/`：管理控制台（总览 SLA、计费与统计、请求日志、物理节点、模型广场、号池与策略、会话粘性、API Key、内容风控、对话测试、系统设置）
- `mac-cluster-relay/`：Mac mini 单机执行层与一键接入脚本 `scripts/join-macmini.sh`
- `Dockerfile` / `docker-compose.yml`：Linux 服务器一键容器化部署（含 PostgreSQL 内网隔离）

## 快速部署（Docker Compose）

```bash
cp .env.example .env
chmod 600 .env
# 务必替换 INTERNAL_TOKEN / NODE_TOKEN / GATEWAY_API_KEY / POSTGRES_PASSWORD 为强随机值：
#   openssl rand -hex 24
docker compose up -d --build
```

打开 `http://<你的服务器IP>:18787/`，输入 `.env` 中的 `INTERNAL_TOKEN` 登录控制台。

> PostgreSQL 仅绑定在 Docker 内部网络，不对外暴露 `5432` 端口。

## 安全与防暴力破解设计

- **强制强密码启动（Fail-Closed）**：设置 `REQUIRE_AUTH=1`（`docker-compose.yml` 默认开启）时，若 `INTERNAL_TOKEN`、`NODE_TOKEN` 或 `GATEWAY_API_KEY` 长度小于 20 位，服务直接拒绝启动。
- **常量时间比对 + 按 IP 失败锁定**：所有 `/api/*`、`/internal/*`、`/ws/*`、`/v1/*` 接口均受 `AuthFailGuard` 保护。默认同一 IP 在 **60 秒内连续认证失败 5 次**，将返回 `HTTP 429` + `Retry-After` 并锁定 **15 分钟**（可通过 `AUTH_MAX_FAILS` / `AUTH_WINDOW_SECS` / `AUTH_LOCKOUT_SECS` 调整；若前面挂载了 Caddy/Nginx 反代，请设置 `TRUST_PROXY=1`）。
- **最小权限容器与响应头**：容器以非 root 用户 `app` 运行并启用 `no-new-privileges:true`；默认附带 `X-Content-Type-Options: nosniff`、`X-Frame-Options: DENY`、`Referrer-Policy: no-referrer`。
- **生产建议**：建议通过反向代理（OpenResty / Caddy / Nginx）终结 HTTPS（TLS），并仅对管理与节点网段开放或配合防火墙/VPN 使用。

## 接入 Mac mini 物理节点

详见 [`mac-cluster-relay/deploy/ONBOARDING.md`](./mac-cluster-relay/deploy/ONBOARDING.md)：

```bash
./mac-cluster-relay/scripts/join-macmini.sh <user>@<tailscale_ip> macmini-01 \
  --gateway ws://<服务器IP或TailscaleIP>:18787/ws/node
```

## 开源与许可说明

- 本项目新增代码（`crates/macmini-platform/`、`web-macmini/`、`mac-cluster-relay/` 等）基于 MIT 许可说明。
- `crates/scheduler/` 下保留的调度器核心来自 `vm2api`，须遵守随仓库附带的 [`THIRD_PARTY_LICENSE_VM2API`](./THIRD_PARTY_LICENSE_VM2API)（仅限个人学习、研究与非商用自建，商用需联系原作者获取书面授权）。
