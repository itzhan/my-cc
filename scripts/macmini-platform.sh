#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BIN="${BIN:-$ROOT_DIR/target/release/kin-macmini}"
ENV_FILE="${ENV_FILE:-$ROOT_DIR/.env.macmini}"
RUN_DIR="$ROOT_DIR/.runtime-macmini"
PID_FILE="$RUN_DIR/kin-macmini.pid"
LOG_FILE="$RUN_DIR/kin-macmini.log"

mkdir -p "$RUN_DIR"

ensure_env() {
  if [[ ! -f "$ENV_FILE" ]]; then
    local node_tok int_tok api_key
    node_tok="$(openssl rand -hex 24)"
    int_tok="$(openssl rand -hex 24)"
    api_key="sk-macmini-$(openssl rand -hex 20)"
    cat >"$ENV_FILE" <<EOF
LISTEN_ADDR=0.0.0.0:18787
DEFAULT_POOL_ID=default
LEASE_TTL_MS=120000
HEARTBEAT_TIMEOUT_MS=30000
MAX_SWITCH_ATTEMPTS=3
NODE_TOKEN=nt_$node_tok
INTERNAL_TOKEN=it_$int_tok
GATEWAY_API_KEY=$api_key
EOF
    chmod 600 "$ENV_FILE"
    echo "[macmini-platform] created $ENV_FILE (mode 0600)"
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
    if [[ ! -x "$BIN" ]]; then
      echo "[macmini-platform] binary not found: $BIN"
      echo "Run: cargo +1.98.0 build --release -p macmini-platform"
      exit 1
    fi
    if is_running; then
      echo "[macmini-platform] already running (pid=$(cat "$PID_FILE"))"
      exit 0
    fi
    load_env
    cd "$ROOT_DIR"
    export STATIC_DIR="${STATIC_DIR:-$ROOT_DIR/web-macmini/dist}"
    nohup "$BIN" >>"$LOG_FILE" 2>&1 < /dev/null &
    pid=$!
    echo "$pid" >"$PID_FILE"
    sleep 0.6
    if ! kill -0 "$pid" 2>/dev/null; then
      echo "[macmini-platform] failed to start; recent logs:"
      tail -n 20 "$LOG_FILE"
      exit 1
    fi
    echo "[macmini-platform] started pid=$pid addr=${LISTEN_ADDR:-0.0.0.0:18787} log=$LOG_FILE"
    ;;
  stop)
    if ! is_running; then
      rm -f "$PID_FILE"
      echo "[macmini-platform] not running"
      exit 0
    fi
    pid="$(cat "$PID_FILE")"
    kill "$pid" 2>/dev/null || true
    for _ in $(seq 1 25); do
      if ! kill -0 "$pid" 2>/dev/null; then break; fi
      sleep 0.2
    done
    rm -f "$PID_FILE"
    echo "[macmini-platform] stopped pid=$pid"
    ;;
  restart)
    "$0" stop
    "$0" start
    ;;
  status)
    ensure_env
    load_env
    local_port="${LISTEN_ADDR##*:}"
    if is_running; then
      echo "[macmini-platform] running pid=$(cat "$PID_FILE") http://127.0.0.1:${local_port}"
      curl -fsS "http://127.0.0.1:${local_port}/health" && echo
    else
      echo "[macmini-platform] stopped"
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
