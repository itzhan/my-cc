# 新 Mac mini 节点一键接入流程

以后每多一台 Mac mini，只需要按下面 2 步操作，就能自动连回本机调度平台（`ws://<主控 Tailscale IP>:18787/ws/node`），并作为开机自启的 `launchd` 常驻服务运行。

---

## 第一步：在新 Mac mini 上做 4 个一次性准备

1. **安装 Tailscale 并免登账号入网（和主控机同一个组网）**
   - 下载地址：https://tailscale.com/download/mac
   - **推荐方式（不用在每台 Mac mini 登 Google）**：在你自己主控机浏览器打开 https://login.tailscale.com/admin/settings/keys 生成一个 **Auth Key**（可选 `Reusable`、加 `tag:macmini` 避免节点过期），然后在新 Mac mini 终端直接执行：
     ```bash
     /Applications/Tailscale.app/Contents/MacOS/Tailscale up --auth-key=tskey-auth-你的密钥 --hostname=macmini-02
     /Applications/Tailscale.app/Contents/MacOS/Tailscale ip -4
     ```
   - 也可以在主控机记下它的 `100.x.y.z` IP，以及新机用户名（终端 `whoami`）。
   - 如果和主控机在**同一个局域网**，可以直接跳过 Tailscale，查 `ipconfig getifaddr en0` 并在对接时显式传 `--gateway ws://<主控局域网IP>:18787/ws/node`。
2. **开启远程登录（SSH）**
   - 「系统设置 → 通用 → 共享 → 打开远程登录」
3. **安装 Node.js 22+ 并确认账号已登录**
   - 推荐：`brew install node@22` 或官网安装 LTS（`>= 22.0.0`，`node-agent` 需要内置 WebSocket）。
   - 在新机上登录好官方 `claude`（`keychain_local` 模式默认读取本机钥匙串，脚本不会修改 `~/.claude/settings.json` 或 `~/.npmrc`）。
4. **关闭自动休眠 & 开启自动登录（无显示器托管推荐）**
   ```bash
   sudo pmset -a sleep 0 displaysleep 0 autorestart 1
   ```
   - 并在「系统设置 → 用户与群组」开启自动登录，因为 `LaunchAgent` 依赖桌面 `gui/$(id -u)` 会话。

---

## 第二步：在主控机执行一键接入脚本

### 1.（可选但强烈推荐）先配一次免密 SSH

```bash
ssh-copy-id <用户名>@<新机100.x.y.z>
```

### 2. 先体检环境（不修改远端任何文件）

```bash
./mac-cluster-relay/scripts/join-macmini.sh <用户名>@<新机100.x.y.z> macmini-02 --check-only
```

### 3. 一键部署并上线

- **无需代理（海外直连）：**
  ```bash
  ./mac-cluster-relay/scripts/join-macmini.sh <用户名>@<新机100.x.y.z> macmini-02
  ```
- **需要本地代理（例如 Clash 端口 `7897`）：**
  ```bash
  ./mac-cluster-relay/scripts/join-macmini.sh <用户名>@<新机100.x.y.z> macmini-02 \
    --proxy http://127.0.0.1:7897 \
    --concurrency 2
  ```
  > 传入 `--proxy` 会自动写入 `NO_PROXY=127.0.0.1,localhost,100.64.0.0/10,192.168.0.0/16`，避免 Tailscale 流量被本地代理劫持。

脚本会自动完成：
1. 体检 macOS 版本、架构、Node 22+、Claude、休眠设置和 GUI `launchd` 会话
2. 同步 `packages/protocol` 与 `packages/node-agent`
3. 首次同步 `node_modules`（或架构不同时自动改用远端 `npm ci --omit=dev`）；后续升级 `package-lock.json` 未变时自动跳过
4. 写入 `~/Library/LaunchAgents/com.relay.node-agent.plist`（权限 `0600`，`NODE_TOKEN` 经 stdin 传输不出现在命令行或日志里）并启动守护进程
5. 轮询本机 `http://127.0.0.1:18787/api/live` 确认新节点真正上线

---

## 常用运维命令

| 场景 | 命令 |
|------|------|
| 查看执行计划（不连接远端） | `./mac-cluster-relay/scripts/join-macmini.sh user@100.x.y.z macmini-02 --dry-run` |
| 升级已有节点代码 | 重新执行同一条 `join-macmini.sh` 命令（会自动跳过未变的 `node_modules`） |
| 强制重传/重装依赖 | 加 `--force-deps`（或 `--npm-install` 改为远端安装） |
| 指定号池/权重/并发 | `--pool default --tier 5 --weight 10 --concurrency 2` |
| 查看节点日志 | `ssh user@100.x.y.z 'tail -n 50 ~/.mac-relay/logs/node-agent.{out,err}.log'` |
| 重启节点进程 | `ssh user@100.x.y.z 'launchctl kickstart -k gui/$(id -u)/com.relay.node-agent'` |
| 卸载节点 | `ssh user@100.x.y.z 'launchctl bootout gui/$(id -u)/com.relay.node-agent; rm -f ~/Library/LaunchAgents/com.relay.node-agent.plist'` |

## 常见排错

- **SSH 连不上**：确认双方 `tailscale status` 都在线，新机已开启「远程登录」，IP 没填错。
- **`未检测到 Node.js >= 22`**：新机安装 Node 22+ 后重跑脚本即可（自动识别 `/opt/homebrew/bin/node`、`/usr/local/bin/node`、nvm、volta）。
- **`未检测到 gui/<uid> 会话`**：新机当前没登录桌面；先通过屏幕共享/接显示器登录一次，并打开自动登录。
- **节点连不上 `ws://<主控IP>:18787/ws/node`**：检查主控机 `vm2api/scripts/macmini-platform.sh status` 是否运行中，以及新机代理的 `NO_PROXY` 是否排除了 `100.64.0.0/10`。
