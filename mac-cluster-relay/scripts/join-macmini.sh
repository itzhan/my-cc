#!/usr/bin/env bash
set -euo pipefail

# One-click Mac mini node onboarding & update script for vm2api mac-cluster-relay.
# Runs from your controller Mac and pushes packages/{protocol,node-agent} (+ optional
# node_modules), installs LaunchAgent com.relay.node-agent (chmod 0600), and verifies
# the node shows up online in the scheduler (/api/live).
#
# Never modifies remote ~/.npmrc or ~/.claude/settings.json.
# Never prints NODE_TOKEN or INTERNAL_TOKEN.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RELAY_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
WORKSPACE_DIR="$(cd "$RELAY_DIR/.." && pwd)"
ENV_FILE="${ENV_FILE:-$WORKSPACE_DIR/vm2api/.env.macmini}"
if [[ ! -f "$ENV_FILE" && -f "$WORKSPACE_DIR/.env" ]]; then
  ENV_FILE="$WORKSPACE_DIR/.env"
fi

TARGET=""
NODE_ID=""
GATEWAY_URL="${GATEWAY_URL:-}"
POOL_ID="${POOL_ID:-default}"
WEIGHT_TIER="${WEIGHT_TIER:-5}"
SUB_WEIGHT="${SUB_WEIGHT:-10}"
MAX_CONCURRENCY="${MAX_CONCURRENCY:-2}"
SESSION_IDLE_TTL_MS="${SESSION_IDLE_TTL_MS:-300000}"
AUTH_MODE="${AUTH_MODE:-keychain_local}"
NODE_DRIVER="${NODE_DRIVER:-agent-sdk}"
PROXY_URL=""
CLAUDE_BIN_OVERRIDE=""
REMOTE_DIR_NAME="mac-relay-node"
PORT="18787"
INSTALL_MODE="auto" # auto | sync | npm
FORCE_DEPS=0
CHECK_ONLY=0
DRY_RUN=0
SSH_PORT=""
SSH_IDENTITY=""

usage() {
  cat <<'EOF'
用法：
  ./mac-cluster-relay/scripts/join-macmini.sh <user>@<tailscale_ip_or_host> <node_id> [选项]

示例：
  # 新节点一键接入（自动读取本机 Tailscale IP 和 vm2api/.env.macmini）
  ./mac-cluster-relay/scripts/join-macmini.sh mac@100.88.12.34 macmini-02

  # 带本地代理（如 Clash 7897，自动设置 NO_PROXY 跳过 Tailscale 网段）
  ./mac-cluster-relay/scripts/join-macmini.sh mac@100.88.12.34 macmini-02 \
    --proxy http://127.0.0.1:7897 --concurrency 2

  # 仅做环境体检，不做任何改动
  ./mac-cluster-relay/scripts/join-macmini.sh mac@100.88.12.34 macmini-02 --check-only

  # 已有节点只升级代码（package-lock.json 未变时自动跳过 node_modules）
  ./mac-cluster-relay/scripts/join-macmini.sh mac@100.88.12.34 macmini-02

选项：
  --gateway <ws_url>         调度平台 WebSocket 地址（默认自动取本机 tailscale ip -4）
  --pool <pool_id>           号池 ID（默认 default）
  --tier <1-10>              权重档位（默认 5）
  --weight <num>             同档子权重（默认 10）
  --concurrency <num>        最大并发槽位（默认 2）
  --idle-ttl <ms>            会话空闲回收时间（默认 300000）
  --auth-mode <mode>         keychain_local（默认）或 api_key
  --driver <name>            agent-sdk（默认）或 claude
  --proxy <url>              可选 HTTP/HTTPS 代理，如 http://127.0.0.1:7897
  --claude-bin <path>        手动指定远端 claude 路径
  --remote-dir <name>        远端 $HOME 下的安装目录名（默认 mac-relay-node）
  --npm-install              不在本机上传 node_modules，改为远端执行 npm ci --omit=dev
  --force-deps               强制重新同步或重装 node_modules
  --env-file <path>          指定 .env.macmini 路径
  --ssh-port <port>          SSH 端口（默认 22）
  --ssh-key <path>           SSH 私钥路径
  --check-only               仅体检远端环境，不修改任何文件
  --dry-run                  打印执行计划（隐藏密钥），不连接远端
  -h, --help                 显示帮助
EOF
}

die() {
  echo "[join-macmini] 错误：$*" >&2
  exit 1
}

read_env_value() {
  local file="$1" key="$2"
  [[ -f "$file" ]] || return 0
  awk -F= -v k="$key" '
    $0 ~ /^[[:space:]]*#/ { next }
    $1 == k {
      val = substr($0, index($0, "=") + 1)
      gsub(/^[[:space:]]+|[[:space:]]+$/, "", val)
      gsub(/^["'\'']|["'\'']$/, "", val)
      print val
      exit
    }
  ' "$file"
}

validate_positive_int() {
  local name="$1" val="$2"
  [[ "$val" =~ ^[0-9]+$ ]] && (( val >= 1 )) || die "$name 必须是正整数，收到：$val"
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    -h|--help)
      usage
      exit 0
      ;;
    --gateway) GATEWAY_URL="${2:-}"; shift 2 ;;
    --pool) POOL_ID="${2:-}"; shift 2 ;;
    --tier) WEIGHT_TIER="${2:-}"; shift 2 ;;
    --weight) SUB_WEIGHT="${2:-}"; shift 2 ;;
    --concurrency) MAX_CONCURRENCY="${2:-}"; shift 2 ;;
    --idle-ttl) SESSION_IDLE_TTL_MS="${2:-}"; shift 2 ;;
    --auth-mode) AUTH_MODE="${2:-}"; shift 2 ;;
    --driver) NODE_DRIVER="${2:-}"; shift 2 ;;
    --proxy) PROXY_URL="${2:-}"; shift 2 ;;
    --claude-bin) CLAUDE_BIN_OVERRIDE="${2:-}"; shift 2 ;;
    --remote-dir) REMOTE_DIR_NAME="${2:-}"; shift 2 ;;
    --npm-install) INSTALL_MODE="npm"; shift ;;
    --force-deps) FORCE_DEPS=1; shift ;;
    --env-file) ENV_FILE="${2:-}"; shift 2 ;;
    --ssh-port) SSH_PORT="${2:-}"; shift 2 ;;
    --ssh-key) SSH_IDENTITY="${2:-}"; shift 2 ;;
    --check-only) CHECK_ONLY=1; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    -*) die "未知参数：$1（用 --help 查看用法）" ;;
    *)
      if [[ -z "$TARGET" ]]; then
        TARGET="$1"
      elif [[ -z "$NODE_ID" ]]; then
        NODE_ID="$1"
      else
        die "多余的位置参数：$1"
      fi
      shift
      ;;
  esac
done

[[ -n "$TARGET" ]] || { usage; exit 2; }
[[ -n "$NODE_ID" ]] || {
  # Auto-derive a clean node id from hostname hint when omitted in check-only mode.
  if (( CHECK_ONLY )); then
    NODE_ID="check-only"
  else
    die "请提供 node_id（例如 macmini-02）"
  fi
}

[[ "$NODE_ID" =~ ^[A-Za-z0-9._-]+$ ]] || die "node_id 仅允许字母、数字、点、下划线、短横线：$NODE_ID"
[[ "$REMOTE_DIR_NAME" =~ ^[A-Za-z0-9._-]+$ ]] || die "remote-dir 仅允许 $HOME 下单层目录名：$REMOTE_DIR_NAME"
validate_positive_int "--tier" "$WEIGHT_TIER"
validate_positive_int "--weight" "$SUB_WEIGHT"
validate_positive_int "--concurrency" "$MAX_CONCURRENCY"
validate_positive_int "--idle-ttl" "$SESSION_IDLE_TTL_MS"
[[ "$NODE_DRIVER" == "agent-sdk" || "$NODE_DRIVER" == "claude" || "$NODE_DRIVER" == "mock" ]] || \
  die "不支持的 --driver：$NODE_DRIVER"
[[ "$AUTH_MODE" == "keychain_local" || "$AUTH_MODE" == "api_key" ]] || \
  die "不支持的 --auth-mode：$AUTH_MODE"

if [[ -f "$ENV_FILE" ]]; then
  LISTEN_ADDR="$(read_env_value "$ENV_FILE" LISTEN_ADDR)"
  if [[ -n "$LISTEN_ADDR" && "$LISTEN_ADDR" == *:* ]]; then
    PORT="${LISTEN_ADDR##*:}"
  fi
fi

NODE_TOKEN_VAL="${NODE_TOKEN:-$(read_env_value "$ENV_FILE" NODE_TOKEN)}"
INTERNAL_TOKEN_VAL="${INTERNAL_TOKEN:-$(read_env_value "$ENV_FILE" INTERNAL_TOKEN)}"

if [[ -z "$GATEWAY_URL" ]]; then
  CTRL_IP=""
  if command -v tailscale >/dev/null 2>&1; then
    CTRL_IP="$(tailscale ip -4 2>/dev/null | head -n1 || true)"
  fi
  if [[ -n "$CTRL_IP" ]]; then
    GATEWAY_URL="ws://${CTRL_IP}:${PORT}/ws/node"
  elif (( ! CHECK_ONLY )); then
    die "未能自动获取本机 Tailscale IP，请显式传入 --gateway ws://<主控IP>:${PORT}/ws/node"
  fi
fi

if (( ! CHECK_ONLY )) && [[ -z "$NODE_TOKEN_VAL" ]]; then
  die "未找到 NODE_TOKEN（检查 $ENV_FILE 或传入环境变量 NODE_TOKEN）"
fi

if [[ ! -d "$RELAY_DIR/packages/node-agent" || ! -d "$RELAY_DIR/packages/protocol" ]]; then
  die "找不到 mac-cluster-relay 源码目录：$RELAY_DIR"
fi

LOCAL_ARCH="$(uname -m)"
LOCAL_LOCK_SHA="$(shasum -a 256 "$RELAY_DIR/package-lock.json" | awk '{print $1}')"

if (( DRY_RUN )); then
  cat <<EOF
[dry-run] 接入计划（密钥已隐藏）：
  target          : $TARGET
  node_id         : $NODE_ID
  gateway_url     : ${GATEWAY_URL:-<none>}
  pool / tier / w : $POOL_ID / T$WEIGHT_TIER / W$SUB_WEIGHT
  max_concurrency : $MAX_CONCURRENCY
  idle_ttl_ms     : $SESSION_IDLE_TTL_MS
  driver / auth   : $NODE_DRIVER / $AUTH_MODE
  proxy           : ${PROXY_URL:-<none>}
  remote_dir      : \$HOME/$REMOTE_DIR_NAME
  deps_mode       : $INSTALL_MODE (force=$FORCE_DEPS, local_arch=$LOCAL_ARCH, lock=${LOCAL_LOCK_SHA:0:12})
  env_file        : $ENV_FILE (NODE_TOKEN=$([[ -n "$NODE_TOKEN_VAL" ]] && echo "已加载" || echo "缺失"))
  check_only      : $CHECK_ONLY
EOF
  exit 0
fi

# Reuse a single SSH connection so password-auth setups only prompt once.
CTRL_DIR="$(mktemp -d "${TMPDIR:-/tmp}/macrelay-ssh.XXXXXX")"
SSH_OPTS=(
  -o "StrictHostKeyChecking=accept-new"
  -o "ConnectTimeout=10"
  -o "ServerAliveInterval=15"
  -o "ServerAliveCountMax=3"
  -o "ControlMaster=auto"
  -o "ControlPath=$CTRL_DIR/sock"
  -o "ControlPersist=120"
)
[[ -n "$SSH_PORT" ]] && SSH_OPTS+=(-p "$SSH_PORT")
[[ -n "$SSH_IDENTITY" ]] && SSH_OPTS+=(-i "$SSH_IDENTITY")

cleanup() {
  ssh "${SSH_OPTS[@]}" -O exit "$TARGET" >/dev/null 2>&1 || true
  rm -rf "$CTRL_DIR"
}
trap cleanup EXIT

echo "[1/5] 连接远端并体检环境：$TARGET"
PROBE_OUT="$(ssh "${SSH_OPTS[@]}" "$TARGET" 'bash -s' -- "$REMOTE_DIR_NAME" <<'REMOTE_PROBE'
set -euo pipefail
dir_name="$1"
os_name="$(uname -s)"
arch="$(uname -m)"
macos_ver="$(sw_vers -productVersion 2>/dev/null || echo unknown)"
home_dir="$HOME"
uid_num="$(id -u)"

node_bin=""
for cand in \
  "$(command -v node 2>/dev/null || true)" \
  "$HOME/.local/bin/node" \
  "$HOME/.local/node/bin/node" \
  /opt/homebrew/bin/node \
  /usr/local/bin/node \
  "$HOME/.volta/bin/node" \
  "$HOME"/.nvm/versions/node/*/bin/node; do
  if [[ -n "$cand" && -x "$cand" ]]; then
    ver="$("$cand" -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
    if [[ "$ver" =~ ^[0-9]+$ ]] && (( ver >= 22 )); then
      node_bin="$cand"
      break
    fi
  fi
done

node_ver="missing"
[[ -n "$node_bin" ]] && node_ver="$("$node_bin" -v 2>/dev/null || echo unknown)"

claude_bin=""
for cand in \
  "$(command -v claude 2>/dev/null || true)" \
  /opt/homebrew/bin/claude \
  /usr/local/bin/claude \
  "$HOME/.local/bin/claude"; do
  if [[ -n "$cand" && -x "$cand" ]]; then
    claude_bin="$cand"
    break
  fi
done

sleep_val="$(pmset -g 2>/dev/null | awk '$1=="sleep"{print $2; exit}' || echo unknown)"
gui_ok="no"
if launchctl print "gui/${uid_num}" >/dev/null 2>&1; then
  gui_ok="yes"
fi

remote_lock_sha=""
if [[ -f "$home_dir/$dir_name/package-lock.json" ]]; then
  remote_lock_sha="$(LC_ALL=C shasum -a 256 "$home_dir/$dir_name/package-lock.json" | awk '{print $1}')"
fi
sdk_present="no"
if [[ -f "$home_dir/$dir_name/node_modules/@anthropic-ai/claude-agent-sdk/package.json" ]]; then
  sdk_present="yes"
fi

agent_running="no"
if launchctl print "gui/${uid_num}/com.relay.node-agent" >/dev/null 2>&1; then
  agent_running="yes"
fi

printf 'OS=%s\n' "$os_name"
printf 'ARCH=%s\n' "$arch"
printf 'MACOS=%s\n' "$macos_ver"
printf 'HOME_DIR=%s\n' "$home_dir"
printf 'UID_NUM=%s\n' "$uid_num"
printf 'NODE_BIN=%s\n' "$node_bin"
printf 'NODE_VER=%s\n' "$node_ver"
printf 'CLAUDE_BIN=%s\n' "$claude_bin"
printf 'PMSET_SLEEP=%s\n' "${sleep_val:-unknown}"
printf 'GUI_DOMAIN=%s\n' "$gui_ok"
printf 'REMOTE_LOCK_SHA=%s\n' "$remote_lock_sha"
printf 'SDK_PRESENT=%s\n' "$sdk_present"
printf 'AGENT_LOADED=%s\n' "$agent_running"
REMOTE_PROBE
)" || die "SSH 连接失败。请确认：1) 双方 Tailscale 在线；2) 新机已开启「系统设置 → 通用 → 共享 → 远程登录」；3) 可先运行 ssh-copy-id $TARGET 配免密。"

get_fact() {
  printf '%s\n' "$PROBE_OUT" | awk -F= -v k="$1" '$1==k {print substr($0, index($0, "=")+1); exit}'
}

R_OS="$(get_fact OS)"
R_ARCH="$(get_fact ARCH)"
R_MACOS="$(get_fact MACOS)"
R_HOME="$(get_fact HOME_DIR)"
R_UID="$(get_fact UID_NUM)"
R_NODE_BIN="$(get_fact NODE_BIN)"
R_NODE_VER="$(get_fact NODE_VER)"
R_CLAUDE_BIN="$(get_fact CLAUDE_BIN)"
R_SLEEP="$(get_fact PMSET_SLEEP)"
R_GUI="$(get_fact GUI_DOMAIN)"
R_LOCK_SHA="$(get_fact REMOTE_LOCK_SHA)"
R_SDK="$(get_fact SDK_PRESENT)"
R_AGENT="$(get_fact AGENT_LOADED)"

echo "  系统: $R_OS $R_MACOS ($R_ARCH) | HOME: $R_HOME"
echo "  Node: ${R_NODE_VER} (${R_NODE_BIN:-未找到}) | Claude: ${R_CLAUDE_BIN:-未找到(可用 SDK 内置版)}"
echo "  GUI launchd: $R_GUI | 睡眠设置 sleep=$R_SLEEP | 现有 SDK: $R_SDK | 现有 agent: $R_AGENT"

if [[ "$R_OS" != "Darwin" ]]; then
  die "目标主机不是 macOS（检测到 $R_OS）"
fi
if [[ "$R_SLEEP" != "0" && "$R_SLEEP" != "unknown" ]]; then
  echo "  [提示] 目标机当前会自动休眠 (sleep=$R_SLEEP)，建议在目标机执行：sudo pmset -a sleep 0 displaysleep 0 autorestart 1"
fi
if [[ "$R_GUI" != "yes" ]]; then
  echo "  [警告] 未检测到 gui/$R_UID 会话。请确认目标 Mac mini 已登录桌面（建议开启系统自动登录），否则 LaunchAgent 无法启动。"
fi

if (( CHECK_ONLY )); then
  echo "[check-only] 体检完成，未修改远端任何文件。"
  exit 0
fi

if [[ -z "$R_NODE_BIN" ]]; then
  die "远端未检测到 Node.js >= 22。请在目标 Mac mini 安装 Node 22+（如 brew install node@22 或官网安装包）后重试。"
fi
if [[ "$R_GUI" != "yes" ]]; then
  die "远端缺少 GUI launchd 会话 (gui/$R_UID)，请先登录桌面再执行。"
fi

RESOLVED_CLAUDE_BIN="${CLAUDE_BIN_OVERRIDE:-$R_CLAUDE_BIN}"
REMOTE_DIR="$R_HOME/$REMOTE_DIR_NAME"

# Ensure remote directory exists.
ssh "${SSH_OPTS[@]}" "$TARGET" "mkdir -p '$REMOTE_DIR' '$R_HOME/.mac-relay/logs' '$R_HOME/Library/LaunchAgents'"

echo "[2/5] 同步代码（packages/protocol + packages/node-agent + package*.json）"
COPYFILE_DISABLE=1 tar -C "$RELAY_DIR" -czf - \
  package.json \
  package-lock.json \
  packages/protocol \
  packages/node-agent \
  | ssh "${SSH_OPTS[@]}" "$TARGET" "rm -rf '$REMOTE_DIR/packages/protocol' '$REMOTE_DIR/packages/node-agent' && tar -C '$REMOTE_DIR' -xzf -"

NEED_DEPS=0
if (( FORCE_DEPS )) || [[ "$R_SDK" != "yes" ]] || [[ "$R_LOCK_SHA" != "$LOCAL_LOCK_SHA" ]]; then
  NEED_DEPS=1
fi

if (( NEED_DEPS )); then
  USE_NPM=0
  if [[ "$INSTALL_MODE" == "npm" ]]; then
    USE_NPM=1
  elif [[ "$INSTALL_MODE" == "auto" && "$R_ARCH" != "$LOCAL_ARCH" ]]; then
    USE_NPM=1
    echo "  [提示] 远端架构 ($R_ARCH) 与本机 ($LOCAL_ARCH) 不同，自动切换为远端 npm ci --omit=dev"
  fi

  if (( USE_NPM )); then
    echo "[3/5] 远端安装依赖（npm ci --omit=dev）"
    NPM_DIR="$(dirname "$R_NODE_BIN")"
    ssh "${SSH_OPTS[@]}" "$TARGET" "export PATH='$NPM_DIR:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin' && ${PROXY_URL:+export HTTPS_PROXY='$PROXY_URL' HTTP_PROXY='$PROXY_URL' && }cd '$REMOTE_DIR' && npm ci --omit=dev"
  else
    echo "[3/5] 同步本机 node_modules（约 394MB，内含官方 SDK；首次较慢，后续未变自动跳过）"
    COPYFILE_DISABLE=1 tar -C "$RELAY_DIR" -czf - node_modules \
      | ssh "${SSH_OPTS[@]}" "$TARGET" "rm -rf '$REMOTE_DIR/node_modules' && tar -C '$REMOTE_DIR' -xzf -"
  fi
else
  echo "[3/5] 依赖已是最新（lock hash 一致），跳过 node_modules 上传"
fi

echo "[4/5] 写入 LaunchAgent (chmod 0600) 并启动 com.relay.node-agent"
# Render plist XML locally and pipe via stdin with umask 077 so NODE_TOKEN never hits argv or logs.
REMOTE_PLIST="$R_HOME/Library/LaunchAgents/com.relay.node-agent.plist"
PLIST_XML="$(
  CFG_LABEL="com.relay.node-agent" \
  CFG_LOCAL_BIN="$R_HOME/.local/bin" \
  CFG_NODE_BIN="$R_NODE_BIN" \
  CFG_MAIN="$REMOTE_DIR/packages/node-agent/main.mjs" \
  CFG_WORKDIR="$REMOTE_DIR" \
  CFG_OUT_LOG="$R_HOME/.mac-relay/logs/node-agent.out.log" \
  CFG_ERR_LOG="$R_HOME/.mac-relay/logs/node-agent.err.log" \
  CFG_NODE_ID="$NODE_ID" \
  CFG_GATEWAY_URL="$GATEWAY_URL" \
  CFG_NODE_TOKEN="$NODE_TOKEN_VAL" \
  CFG_POOL_ID="$POOL_ID" \
  CFG_WEIGHT_TIER="$WEIGHT_TIER" \
  CFG_SUB_WEIGHT="$SUB_WEIGHT" \
  CFG_MAX_CONCURRENCY="$MAX_CONCURRENCY" \
  CFG_IDLE_TTL="$SESSION_IDLE_TTL_MS" \
  CFG_AUTH_MODE="$AUTH_MODE" \
  CFG_DRIVER="$NODE_DRIVER" \
  CFG_CLAUDE_BIN="$RESOLVED_CLAUDE_BIN" \
  CFG_PROXY="$PROXY_URL" \
  node -e '
    const e = process.env
    const esc = (s) => String(s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/\x27/g, "&apos;")
    const envVars = {
      PATH: `${e.CFG_LOCAL_BIN}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin`,
      NODE_ID: e.CFG_NODE_ID,
      GATEWAY_URL: e.CFG_GATEWAY_URL,
      NODE_TOKEN: e.CFG_NODE_TOKEN,
      POOL_ID: e.CFG_POOL_ID,
      WEIGHT_TIER: e.CFG_WEIGHT_TIER,
      SUB_WEIGHT: e.CFG_SUB_WEIGHT,
      MAX_CONCURRENCY: e.CFG_MAX_CONCURRENCY,
      SESSION_IDLE_TTL_MS: e.CFG_IDLE_TTL,
      AUTH_MODE: e.CFG_AUTH_MODE,
      NODE_DRIVER: e.CFG_DRIVER,
      NODE_ENABLE_TOOLS: "1",
      NODE_PERMISSION_MODE: "bypassPermissions",
    }
    if (e.CFG_CLAUDE_BIN) envVars.CLAUDE_BIN = e.CFG_CLAUDE_BIN
    if (e.CFG_PROXY) {
      envVars.HTTPS_PROXY = e.CFG_PROXY
      envVars.HTTP_PROXY = e.CFG_PROXY
      envVars.NO_PROXY = "127.0.0.1,localhost,100.64.0.0/10,192.168.0.0/16"
    }
    const envLines = Object.entries(envVars)
      .map(([k, v]) => `    <key>${esc(k)}</key>\n    <string>${esc(v)}</string>`)
      .join("\n")
    process.stdout.write(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${esc(e.CFG_LABEL)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${esc(e.CFG_NODE_BIN)}</string>
    <string>${esc(e.CFG_MAIN)}</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${envLines}
  </dict>
  <key>WorkingDirectory</key>
  <string>${esc(e.CFG_WORKDIR)}</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>ExitTimeOut</key>
  <integer>15</integer>
  <key>Umask</key>
  <integer>63</integer>
  <key>StandardOutPath</key>
  <string>${esc(e.CFG_OUT_LOG)}</string>
  <key>StandardErrorPath</key>
  <string>${esc(e.CFG_ERR_LOG)}</string>
</dict>
</plist>
`)
  '
)"

printf '%s' "$PLIST_XML" | ssh "${SSH_OPTS[@]}" "$TARGET" "umask 077 && cat > '$REMOTE_PLIST' && chmod 600 '$REMOTE_PLIST' && { launchctl bootout gui/$R_UID/com.relay.node-agent 2>/dev/null || true; for _ in 1 2 3 4 5 6 7 8 9 10; do launchctl print gui/$R_UID/com.relay.node-agent >/dev/null 2>&1 || break; sleep 0.3; done; launchctl bootstrap gui/$R_UID '$REMOTE_PLIST' || { sleep 1; launchctl bootstrap gui/$R_UID '$REMOTE_PLIST'; }; launchctl kickstart -k gui/$R_UID/com.relay.node-agent; }"

echo "[5/5] 验证节点是否上线调度平台"
ONLINE_OK=0
if [[ -n "$INTERNAL_TOKEN_VAL" ]]; then
  for _ in $(seq 1 12); do
    if curl -fsS -H "x-kin-internal-token: $INTERNAL_TOKEN_VAL" "http://127.0.0.1:${PORT}/api/live" 2>/dev/null \
      | NODE_ID_CHECK="$NODE_ID" node -e '
          const d = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
          const hit = (d.connected_nodes || []).find((n) => n.node_id === process.env.NODE_ID_CHECK);
          process.exit(hit ? 0 : 1);
        '; then
      ONLINE_OK=1
      break
    fi
    sleep 1
  done
fi

if (( ONLINE_OK )); then
  echo "[完成] 节点 $NODE_ID 已上线！打开 http://127.0.0.1:${PORT}/ →「物理节点」即可看到。"
else
  echo "[提示] 已部署并启动，但暂未在 /api/live 检测到 $NODE_ID。查看远端日志："
  ssh "${SSH_OPTS[@]}" "$TARGET" "tail -n 20 '$R_HOME/.mac-relay/logs/node-agent.out.log' '$R_HOME/.mac-relay/logs/node-agent.err.log' 2>/dev/null || true"
  echo "如日志提示连不上 ${GATEWAY_URL}，请检查双方 Tailscale 状态与本机防火墙。"
  exit 1
fi
