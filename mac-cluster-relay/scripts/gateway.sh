#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENV_FILE="${ENV_FILE:-$ROOT_DIR/.env.local}"
RUN_DIR="$ROOT_DIR/runtime"
PID_FILE="$RUN_DIR/gateway.pid"
LOG_FILE="$RUN_DIR/gateway.log"

mkdir -p "$RUN_DIR"

ensure_env() {
  if [[ ! -f "$ENV_FILE" ]]; then
    local node_tok int_tok api_key
    node_tok="$(node -e "console.log('nt_' + require('crypto').randomBytes(24).toString('hex'))")"
    int_tok="$(node -e "console.log('it_' + require('crypto').randomBytes(24).toString('hex'))")"
    api_key="$(node -e "console.log('sk-relay-' + require('crypto').randomBytes(20).toString('hex'))")"
    cat >"$ENV_FILE" <<EOF
GATEWAY_HOST=0.0.0.0
GATEWAY_PORT=18787
DEFAULT_POOL_ID=default
HEARTBEAT_TIMEOUT_MS=30000
MAX_SWITCH_ATTEMPTS=3
NODE_TOKEN=$node_tok
INTERNAL_TOKEN=$int_tok
GATEWAY_API_KEY=$api_key
# Optional: swap in compiled vm2api Rust kin-scheduler binary
# SCHEDULER_URL=http://127.0.0.1:18788
EOF
    chmod 600 "$ENV_FILE"
    echo "[gateway.sh] created $ENV_FILE (mode 0600)"
  fi
}

is_running() {
  if [[ -f "$PID_FILE" ]]; then
    local pid
    pid="$(cat "$PID_FILE")"
    if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null; then
      return 0
    fi
  fi
  return 1
}

load_env() {
  set -a
  # shellcheck disable=SC1090
  source "$ENV_FILE"
  set +a
}

case "${1:-status}" in
  start)
    ensure_env
    if is_running; then
      echo "[gateway.sh] already running (pid=$(cat "$PID_FILE"))"
      exit 0
    fi
    load_env
    cd "$ROOT_DIR"
    nohup node packages/gateway/main.mjs >>"$LOG_FILE" 2>&1 < /dev/null &
    pid=$!
    echo "$pid" >"$PID_FILE"
    sleep 0.6
    if ! kill -0 "$pid" 2>/dev/null; then
      echo "[gateway.sh] failed to start; recent logs:"
      tail -n 20 "$LOG_FILE"
      exit 1
    fi
    echo "[gateway.sh] started pid=$pid port=${GATEWAY_PORT:-18787} log=$LOG_FILE"
    ;;
  stop)
    if ! is_running; then
      rm -f "$PID_FILE"
      echo "[gateway.sh] not running"
      exit 0
    fi
    pid="$(cat "$PID_FILE")"
    kill "$pid" 2>/dev/null || true
    for _ in $(seq 1 20); do
      if ! kill -0 "$pid" 2>/dev/null; then break; fi
      sleep 0.2
    done
    rm -f "$PID_FILE"
    echo "[gateway.sh] stopped pid=$pid"
    ;;
  restart)
    "$0" stop
    "$0" start
    ;;
  status)
    ensure_env
    load_env
    if is_running; then
      pid="$(cat "$PID_FILE")"
      echo "[gateway.sh] running pid=$pid http://127.0.0.1:${GATEWAY_PORT:-18787}"
      curl -fsS "http://127.0.0.1:${GATEWAY_PORT:-18787}/health" && echo
    else
      echo "[gateway.sh] stopped"
      exit 1
    fi
    ;;
  logs)
    touch "$LOG_FILE"
    tail -n "${2:-50}" "$LOG_FILE"
    ;;
  *)
    echo "Usage: $0 {start|stop|restart|status|logs [N]}"
    exit 2
    ;;
esac
