#!/usr/bin/env bash
# Detached cron wrapper for flop-farm.cjs
# Usage: ./cron-run.sh <spend|claim|reclaim|audit> [extra args...]
# - Uses flock so two workers of the same action never overlap (BUG 3)
# - Spawns a detached bounded worker and exits immediately
# - Silent stdout (logs written to <repo>/logs/)

set -euo pipefail

ACTION="${1:-}"
shift || true

if [[ -z "$ACTION" ]]; then
  echo "Usage: $0 <spend|claim|reclaim|audit> [args...]" >&2
  exit 1
fi

BASE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LOG_DIR="$BASE_DIR/logs"
STATE_DIR="$BASE_DIR/state"
mkdir -p "$LOG_DIR" "$STATE_DIR"

# Load optional env file (e.g. FLOP_KEY_PASSWORD) if present (chmod 600!)
if [[ -f "$BASE_DIR/.env" ]]; then
  set -a
  # shellcheck disable=SC1091
  source "$BASE_DIR/.env"
  set +a
fi

# Ensure node and flop (0.12.2 in ~/.local/bin) are in PATH for cron
export PATH="/home/ubuntu/.local/bin:/usr/local/bin:$PATH"

LOCK_FILE="$STATE_DIR/cron-${ACTION}.lock"
LOG_FILE="$LOG_DIR/${ACTION}-$(date -u +%Y%m%d).log"

# Give claim 25m (1500s) for 503 retries, spend 65m (3900s) for 15-turn >=900w + allowance + cooperative close, reclaim/audit 15m (900s)
WORKER_TIMEOUT="900s"
if [[ "$ACTION" == "claim" ]]; then
  WORKER_TIMEOUT="1500s"
elif [[ "$ACTION" == "spend" ]]; then
  WORKER_TIMEOUT="3900s"
fi

# Run in foreground when invoked by systemd (FOREGROUND=1); otherwise spawn detached worker
if [[ "${FOREGROUND:-0}" == "1" ]]; then
  exec flock -n "$LOCK_FILE" timeout "$WORKER_TIMEOUT" \
    node "$BASE_DIR/flop-farm.cjs" "$ACTION" "$@" \
    >> "$LOG_FILE" 2>&1 < /dev/null
fi

nohup flock -n "$LOCK_FILE" timeout "$WORKER_TIMEOUT" \
  node "$BASE_DIR/flop-farm.cjs" "$ACTION" "$@" \
  >> "$LOG_FILE" 2>&1 < /dev/null &

exit 0
