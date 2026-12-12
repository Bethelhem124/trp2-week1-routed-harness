#!/usr/bin/env bash
# Copy Harbor job folders into the repo (runs/) and the router traces into traces/, with keys removed.
# Usage (from the repo root):  bash scripts/collect_runs.sh ~/trp2/jobs
# Harbor stores --ae values (including GEMINI_API_KEY) in config.json, so every copied file is redacted.
set -eu
SRC=${1:-$HOME/trp2/jobs}
REPO=$(cd "$(dirname "$0")/.." && pwd)
set -a; source ~/.secrets/trp2.env; set +a
mkdir -p "$REPO/runs" "$REPO/traces"
for job in "$SRC"/*/; do
  name=$(basename "$job")
  rm -rf "$REPO/runs/$name"
  # keep results, logs, sessions and traces; skip large setup logs
  rsync -a --exclude 'agent/setup' --exclude 'artifacts' "$job" "$REPO/runs/$name/" 2>/dev/null || cp -r "$job" "$REPO/runs/$name"
  for tr in "$REPO/runs/$name"/*/agent/trp2-router/decisions.jsonl; do
    [ -f "$tr" ] && cp "$tr" "$REPO/traces/${name}.jsonl"
  done
done
# Redact the literal key values everywhere we copied.
for v in GEMINI_API_KEY OPENROUTER_API_KEY; do
  val="${!v:-}"
  [ -n "$val" ] || continue
  grep -rlF -- "$val" "$REPO/runs" "$REPO/traces" 2>/dev/null | while read -r f; do
    python3 - "$f" "$val" "$v" <<'PY'
import sys
p, val, name = sys.argv[1], sys.argv[2], sys.argv[3]
s = open(p, encoding="utf-8", errors="surrogateescape").read()
open(p, "w", encoding="utf-8", errors="surrogateescape").write(s.replace(val, f"<redacted:{name}>"))
PY
  done
done
du -sh "$REPO/runs" "$REPO/traces"
bash "$REPO/scripts/check_secrets.sh"
