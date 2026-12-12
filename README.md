# TRP2 Week 1: The Routed Harness (Bethelhem Demisie)

A Pi plugin, `trp2-router`, that picks the model and reasoning effort **for every LLM call** and for each **sub-task** (explore / edit / verify / repair). Every switch is priced, every decision is logged as JSONL, and it was evaluated on the 5 held-out SWE-rebench tasks through Harbor at **$0 actual spend**.

| What | Where |
|---|---|
| Plugin (Pi extension) | `plugin/trp2-router/index.ts` (Pi glue), `core.ts` (pure logic: features, 2 engines, pricing), `policy.json` (the policy) |
| Policy, in words | `POLICY.md` |
| Design (2 pages) | `DESIGN.md` |
| Held-out tasks (unchanged) | `HELDOUT.md` |
| Results (generated from run files) | `RESULTS.md`, built by `scripts/build_results.py` |
| Failures, prediction scoring | `FAILURES.md` (scoring by `scripts/score_predictions.py`) |
| Claims, gaps, memo | `CLAIMS.md`, `KNOWN_GAPS.md`, `MEMO.md` |
| Run files | `runs/<config>_<task>/...` (Harbor job folders, keys redacted) |
| Decision traces | `traces/<config>_<task>.jsonl` (one JSON record per decision / response) |
| Interim (Sim Hours world + predictions) | `interim/`, `PREDICTIONS.md` (frozen at the interim) |

## Pinned platform

| Component | Version |
|---|---|
| Pi | `@earendil-works/pi-coding-agent@1.10.0` (Harbor installs it with `--ak version=1.10.0`) |
| Harbor | 0.28.0 (`uv tool install harbor`), built-in agent adapter `pi` |
| Node in the task container | 22.x via nvm (installed by Harbor's Pi adapter) |
| Dataset | `swe-rebench/swe-rebench-leaderboard`, tasks run with `-t swe-rebench/<id>` |
| Models (prices checked 2026-12-12) | low: OpenRouter `nvidia/nemotron-3-ultra-550b-a55b:free` with fallback Google `gemini-3.1-flash-lite`; high: Google `gemini-4-hydrogen` |

I did not copy any Pi source into this repo. Harbor installs Pi from npm inside each task container.

## Install

```bash
# Windows: WSL2 Ubuntu + Docker Desktop (WSL2 backend). Linux/macOS: Docker.
curl -LsSf https://astral.sh/uv/install.sh | sh && source ~/.local/bin/env
uv tool install harbor            # 0.28.0
git clone <this repo> ~/trp2/repo

# Keys live OUTSIDE the repo:
mkdir -p ~/.secrets && chmod 700 ~/.secrets
nano ~/.secrets/trp2.env          # GEMINI_API_KEY=...   OPENROUTER_API_KEY=...
chmod 600 ~/.secrets/trp2.env
```

## Run

```bash
cd ~/trp2/repo
# Best (routing on) and B (same plugin, TRP2_ROUTER_OFF=1 = pinned to the cheap tier) on one task:
bash scripts/run_config.sh Best copier-org__copier-2646
bash scripts/run_config.sh B    copier-org__copier-2646
```

`run_config.sh` calls Harbor like this. The plugin folder is bind-mounted where Pi auto-discovers extensions:

```bash
harbor run -t swe-rebench/<task> -a pi -m google/trp2-router --ak version=1.10.0 \
  --mounts '[{"type":"bind","source":"<repo>/plugin/trp2-router","target":"/root/.pi/agent/extensions/trp2-router","read_only":true}]' \
  --ae GEMINI_API_KEY="$GEMINI_API_KEY" --ae TRP2_ROUTER_SKIP=openrouter \
  -n 1 -o ~/trp2/jobs --job-name Best-v11_<task>
```

Harbor writes `--ae` values into `config.json`, so the next step redacts them before anything is copied into the repo.

## Results, traces, checks

```bash
bash scripts/collect_runs.sh ~/trp2/jobs        # copy runs + traces into the repo, redact keys, scan for secrets
python3 scripts/build_results.py runs/ > RESULTS.md
python3 scripts/score_predictions.py runs/      # paste into FAILURES.md
node --test tests/                              # unit tests (Node >= 22.18)
bash scripts/check_secrets.sh                   # run before every commit
```

## Controls

- `/route [status|on|off|engine rules|engine score]` (interactive Pi)
- `TRP2_ROUTER_OFF=1`: off switch
- `TRP2_ROUTER_ENGINE=score`: swap the engine
- `TRP2_ROUTER_SKIP=openrouter`: treat a provider as unavailable
- `TRP2_ROUTER_LOG_DIR=...`: where traces go (default `/logs/agent/trp2-router` in Harbor)
