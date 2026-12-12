#!/usr/bin/env bash
# Run every (config, held-out task) pair that has no valid run yet, one at a time.
# A run is valid when Harbor reached the verifier (verifier/reward.txt exists). Runs that died
# before the agent started (network, npm, setup timeout) do not count and are retried once.
# Usage: bash scripts/run_missing.sh
set -u
cd "$(dirname "$0")/.."
TASKS=(copier-org__copier-2646 pyinfra-dev__pyinfra-1679_interface sigma67__ytmusicapi-909_interface olofk__fusesoc-776_interface nesquena__hermes-webui-330_interface)
valid() { # $1=cfg $2=task
  for d in ~/trp2/jobs/"$1"-v1*_"$2"/*/ ~/trp2/jobs/"$1"-r*_"$2"/*/; do
    [ -f "${d}verifier/reward.txt" ] && return 0
  done
  return 1
}
for t in "${TASKS[@]}"; do
  for cfg in Best B A; do
    for attempt in 1 2; do
      if valid "$cfg" "$t"; then echo "--- have $cfg $t"; break; fi
      TAG="r$(date +%H%M%S)" bash scripts/run_config.sh "$cfg" "$t"
    done
  done
done
echo "=== ALL DONE $(date +%H:%M:%S) ==="
for t in "${TASKS[@]}"; do for cfg in Best B A; do valid "$cfg" "$t" && s=ok || s=MISSING; echo "$cfg $t $s"; done; done
