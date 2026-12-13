#!/usr/bin/env bash
# Detached cron wrapper for flop-farm.cjs
# Usage: ./cron-run.sh <spend|claim|audit> [extra args...]
# - Uses flock so two workers of the same action never overlap (BUG 3)
# - Spawns a detached 15-minute bounded worker and exits immediately
# - Silent stdout (logs written to /home/ubuntu/flop/logs/)

set -euo pipefail

ACTION="${1:-}"
shift || true

if [[ -z "$ACTION" ]]; then
  echo "Usage: $0 <spend|claim|audit> [args...]" >&2
  exit 1
fi

BASE_DIR="/home/ubuntu/flop"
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

# Ensure node and flop are in PATH for cron
export PATH="/home/ubuntu/.local/lib/node-v22.23.2-linux-x64/bin:$PATH"

LOCK_FILE="$STATE_DIR/cron-${ACTION}.lock"
LOG_FILE="$LOG_DIR/${ACTION}-$(date -u +%Y%m%d).log"

# Give claim 25m (1500s) to clear 503 faucet_busy; keep spend/audit at 15m (900s)
WORKER_TIMEOUT="900s"
if [[ "$ACTION" == "claim" ]]; then
  WORKER_TIMEOUT="1500s"
fi

# Spawn detached worker with bounded timeout and exit immediately
nohup flock -n "$LOCK_FILE" timeout "$WORKER_TIMEOUT" \
  node "$BASE_DIR/flop-farm.cjs" "$ACTION" "$@" \
  >> "$LOG_FILE" 2>&1 < /dev/null &

exit 0
