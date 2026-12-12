#!/usr/bin/env bash
# Refuse to commit if any API key appears in the repo (including copied run folders).
# Usage: bash scripts/check_secrets.sh   (run from the repo root before every commit)
set -u
hits=$(grep -rIlE 'AIza[0-9A-Za-z_-]{30,}|AQ\.[0-9A-Za-z_-]{30,}|sk-or-v1-[0-9a-f]{20,}|sk-[A-Za-z0-9]{32,}' --exclude-dir=.git . || true)
# Also check for the literal values of the keys in this shell, if loaded.
for v in GEMINI_API_KEY OPENROUTER_API_KEY; do
  val="${!v:-}"
  if [ -n "$val" ]; then
    more=$(grep -rIlF --exclude-dir=.git -- "$val" . || true)
    hits="$hits $more"
  fi
done
hits=$(echo $hits | tr ' ' '\n' | sort -u | sed '/^$/d')
if [ -n "$hits" ]; then
  echo "SECRET FOUND in:"; echo "$hits"; echo "Remove or redact before committing."; exit 1
fi
echo "OK: no keys found."
