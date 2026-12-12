#!/usr/bin/env bash
# Copy the evidence from Harbor job folders into runs/ (small, key-free) and router traces into traces/.
# Usage (repo root): bash scripts/collect_runs.sh ~/trp2/jobs
set -eu
SRC=${1:-$HOME/trp2/jobs}
REPO=$(cd "$(dirname "$0")/.." && pwd)
set -a; source ~/.secrets/trp2.env; set +a
rm -rf "$REPO/runs" "$REPO/traces"; mkdir -p "$REPO/runs" "$REPO/traces"
for job in "$SRC"/*/; do
  name=$(basename "$job")
  for trial in "$job"*/; do
    [ -d "$trial" ] || continue
    tn=$(basename "$trial"); dst="$REPO/runs/$name/$tn"; mkdir -p "$dst"
    for f in result.json config.json verifier/reward.txt verifier/test-stdout.txt agent/trp2-router/receipt.json agent/trp2-router/decisions.jsonl; do
      [ -f "$trial$f" ] && mkdir -p "$dst/$(dirname "$f")" && cp "$trial$f" "$dst/$f"
    done
    s=$(ls "$trial"agent/pi/sessions/*/*.jsonl "$trial"agent/pi/sessions/*.jsonl 2>/dev/null | head -1 || true)
    [ -n "$s" ] && mkdir -p "$dst/agent/pi/sessions" && cp "$s" "$dst/agent/pi/sessions/"
    [ -f "$trial"agent/trp2-router/decisions.jsonl ] && cp "$trial"agent/trp2-router/decisions.jsonl "$REPO/traces/${name}.jsonl"
  done
done
for v in GEMINI_API_KEY OPENROUTER_API_KEY; do
  val="${!v:-}"; [ -n "$val" ] || continue
  grep -rlF -- "$val" "$REPO/runs" "$REPO/traces" 2>/dev/null | while read -r f; do
    python3 -c "import sys;p,v,n=sys.argv[1:];s=open(p,errors='surrogateescape').read();open(p,'w',errors='surrogateescape').write(s.replace(v,'<redacted:'+n+'>'))" "$f" "$val" "$v"
  done
done
echo "files in runs/: $(find "$REPO/runs" -type f | wc -l), traces/: $(find "$REPO/traces" -type f | wc -l)"
bash "$REPO/scripts/check_secrets.sh"
