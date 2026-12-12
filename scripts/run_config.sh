#!/usr/bin/env bash
# Run one configuration on one or more held-out tasks through Harbor, one after another.
# Usage:  bash scripts/run_config.sh <Best|A|B> <task-id> [<task-id> ...]
#   A    = same plugin, routing off, pinned to the high tier (Hydrogen, or its fallback 3.8 Flash when Hydrogen is unavailable)
#   Best = Pi 1.10.0 + trp2-router (routing on)
#   B    = Pi 1.10.0 + trp2-router with TRP2_ROUTER_OFF=1: pinned to the cheap tier, same pacing / 429 handling
# Keys are read from ~/.secrets/trp2.env (never from the repo).
set -u
REPO=$(cd "$(dirname "$0")/.." && pwd)
set -a; source ~/.secrets/trp2.env; set +a
cfg=$1; shift
TAG=${TAG:-v11}
for t in "$@"; do
  extra=()
  [ "$cfg" = "B" ] && extra=(--ae TRP2_ROUTER_OFF=1 --ae TRP2_ROUTER_PIN=low)
  [ "$cfg" = "A" ] && extra=(--ae TRP2_ROUTER_OFF=1 --ae TRP2_ROUTER_PIN=high)
  echo "=== $(date '+%H:%M:%S') start $cfg $t ==="
  harbor run -t "swe-rebench/$t" -a pi -m google/trp2-router --ak version=1.10.0 \
    --mounts "[{\"type\":\"bind\",\"source\":\"$REPO/plugin/trp2-router\",\"target\":\"/root/.pi/agent/extensions/trp2-router\",\"read_only\":true}]" \
    --ae GEMINI_API_KEY="$GEMINI_API_KEY" --ae TRP2_ROUTER_SKIP=openrouter "${extra[@]}" \
    --agent-setup-timeout-multiplier 3 -n 1 -o ~/trp2/jobs --job-name "${cfg}-${TAG}_${t}"
  echo "=== $(date '+%H:%M:%S') done  $cfg $t ==="
done
