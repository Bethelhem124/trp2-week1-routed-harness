#!/usr/bin/env python3
"""Build RESULTS.md from run files only (no hand-typed numbers).

Usage:  python3 scripts/build_results.py runs/ > RESULTS.md

Expects Harbor job folders copied into runs/<CONFIG>_<task>/... (CONFIG = A, B, Best, ...).
For each trial it reads:
  - result.json (Harbor)           -> pass/fail (reward), wall-clock
  - agent/pi/sessions/*.jsonl (Pi) -> every assistant response: model, usage, timestamps
  - agent/trp2-router/decisions.jsonl (plugin, Best only) -> switches, latency, reference cost
Prices come from plugin/trp2-router/policy.json (the same table the router uses).
"""
import glob, json, os, re, statistics, sys
from datetime import datetime

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
POLICY = json.load(open(os.path.join(ROOT, "plugin", "trp2-router", "policy.json")))
HELDOUT = [l.split("`")[1] for l in open(os.path.join(ROOT, "HELDOUT.md")) if l[:1].isdigit() and l.count("`") >= 2]


def canonical(job):
    """Map a job folder name to its config. Early harness/setup runs are 'pilot'."""
    head = job.split("_", 1)[0]
    if head in ("B", "B-flashlite", "Best", "Best2", "Best3"):
        return "pilot"
    base = head.split("-", 1)[0]
    return base if base in ("A", "B", "Best") else "pilot"


def prices():
    out = {}
    for t in POLICY["tiers"].values():
        out[f'{t["provider"]}/{t["model"]}'] = t["price"]
        if t.get("fallback"):
            f = t["fallback"]; out[f'{f["provider"]}/{f["model"]}'] = f["price"]
    return out


PRICES = prices()


def ts(x):
    if isinstance(x, (int, float)):
        return x / 1000.0 if x > 1e11 else float(x)
    try:
        return datetime.fromisoformat(str(x).replace("Z", "+00:00")).timestamp()
    except Exception:
        return None


def find_reward(obj):
    """Harbor result.json: look for a reward / resolved value wherever it is nested."""
    if isinstance(obj, dict):
        for k in ("reward", "resolved", "passed"):
            if k in obj and isinstance(obj[k], (int, float, bool)):
                return float(obj[k])
        for v in obj.values():
            r = find_reward(v)
            if r is not None:
                return r
    elif isinstance(obj, list):
        for v in obj:
            r = find_reward(v)
            if r is not None:
                return r
    return None


def wall_clock(res):
    for a, b in (("started_at", "finished_at"), ("start_time", "end_time")):
        if a in res and b in res and ts(res[a]) and ts(res[b]):
            return ts(res[b]) - ts(res[a])
    return None


def trial_stats(trial_dir):
    res_path = os.path.join(trial_dir, "result.json")
    res = json.load(open(res_path)) if os.path.exists(res_path) else {}
    reward = None
    rt = os.path.join(trial_dir, "verifier", "reward.txt")
    if os.path.exists(rt):
        try:
            reward = float(open(rt).read().strip().split()[0])
        except Exception:
            reward = None
    if reward is None:
        reward = find_reward(res.get("verifier_result", res))
    st = {"trial": os.path.basename(trial_dir), "reward": reward,
          "exception": bool(res.get("exception_info")), "wall_s": wall_clock(res),
          "calls": 0, "errors": 0, "input": 0, "output": 0, "cache_read": 0, "cache_write": 0,
          "ref_usd": 0.0, "ref_simple_usd": 0.0, "models": {}, "latencies": [], "switches": 0,
          "unpriced_models": set(), "trace": False}
    sess = sorted(glob.glob(os.path.join(trial_dir, "agent", "pi", "sessions", "**", "*.jsonl"), recursive=True))
    prev_t, prev_model = None, None
    for s in sess:
        for line in open(s, errors="replace"):
            try:
                e = json.loads(line)
            except Exception:
                continue
            if e.get("type") != "message":
                continue
            m = e.get("message", {})
            t = ts(m.get("timestamp") or e.get("timestamp"))
            if m.get("role") == "assistant":
                key = f'{m.get("provider")}/{m.get("model")}'
                u = m.get("usage") or {}
                i, o, cr, cw = (u.get(k, 0) or 0 for k in ("input", "output", "cacheRead", "cacheWrite"))
                st["calls"] += 1
                if m.get("stopReason") == "error":
                    st["errors"] += 1
                st["input"] += i; st["output"] += o; st["cache_read"] += cr; st["cache_write"] += cw
                st["models"][key] = st["models"].get(key, 0) + 1
                p = PRICES.get(key)
                if p:
                    st["ref_usd"] += (i * p["input"] + cr * p["cache_read"] + cw * p["cache_write"] + o * p["output"]) / 1e6
                    st["ref_simple_usd"] += ((i + cr + cw) * p["input"] + o * p["output"]) / 1e6
                elif key != "None/None":
                    st["unpriced_models"].add(key)
                if prev_model and key != prev_model:
                    st["switches"] += 1
                prev_model = key
                if t and prev_t:
                    st["latencies"].append(max(0.0, t - prev_t))
            if t:
                prev_t = t
    trace = os.path.join(trial_dir, "agent", "trp2-router", "decisions.jsonl")
    if os.path.exists(trace):
        st["trace"] = True
        lat = [json.loads(l).get("latency_ms") for l in open(trace) if '"type":"usage"' in l]
        lat = [x / 1000 for x in lat if isinstance(x, (int, float))]
        if lat:
            st["latencies"] = lat  # plugin-measured (route -> response end) is more exact
    return st


def main(runs_dir):
    rows = []
    for job in sorted(glob.glob(os.path.join(runs_dir, "*"))):
        if not os.path.isdir(job):
            continue
        name = os.path.basename(job)
        cfg = canonical(name)
        for trial in sorted(glob.glob(os.path.join(job, "*"))):
            if os.path.isdir(trial) and (os.path.exists(os.path.join(trial, "result.json")) or os.path.isdir(os.path.join(trial, "agent"))):
                task = next((h for h in HELDOUT if os.path.basename(trial).startswith(h[:20])), os.path.basename(trial))
                st = trial_stats(trial); st["config"] = cfg; st["job"] = name; st["task"] = task
                rows.append(st)

    print("# RESULTS\n")
    print("Generated by `scripts/build_results.py` from the files in `runs/`. Do not edit numbers by hand.\n")
    print(f"Reference prices: `plugin/trp2-router/policy.json` (checked {POLICY['prices_checked']}). Actual spend on every run: **$0** (free tiers).\n")
    print("## Per run\n")
    print("| Config | Task | Run folder | Pass | Calls | Errors | Models used | Switches | Input | Cache read | Output | Cache hit | Ref. cost (full) | Ref. cost (tutor formula) | Median latency/call (s) | Wall-clock (s) |")
    print("|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|")
    for r in rows:
        hit = r["cache_read"] / (r["input"] + r["cache_read"]) if (r["input"] + r["cache_read"]) else None
        med = statistics.median(r["latencies"]) if r["latencies"] else None
        passed = "n/a" if r["reward"] is None else ("PASS" if r["reward"] >= 1 else "FAIL")
        models = "; ".join(f"{k} x{v}" for k, v in r["models"].items()) or "-"
        print(f"| {r['config']} | {r['task']} | `{r['job']}/{r['trial']}` | {passed} | {r['calls']} | {r['errors']} | {models} | {r['switches']} | "
              f"{r['input']} | {r['cache_read']} | {r['output']} | {'-' if hit is None else f'{hit:.1%}'} | ${r['ref_usd']:.4f} | ${r['ref_simple_usd']:.4f} | "
              f"{'-' if med is None else f'{med:.1f}'} | {'-' if r['wall_s'] is None else f'{r['wall_s']:.0f}'} |")

    print("\n_Config labels: **A** = routing off, pinned to the high tier; **B** = routing off, pinned to the low tier; **Best** = routing on; **pilot** = harness/setup runs before the held-out comparison (see FAILURES.md section A). `n/a` = the run died before the verifier (network, npm, setup timeout) and is not counted._\n")
    print("\n## Per config (valid runs only: the verifier ran)\n")
    print("| Config | Runs | Passed | Pass rate | Ref. cost total | Ref. cost per passed task | Cache hit | Switches |")
    print("|---|---|---|---|---|---|---|---|")
    for cfg in ["A", "B", "Best"]:
        rs = [r for r in rows if r["config"] == cfg and r["reward"] is not None]
        if not rs:
            print(f"| {cfg} | 0 | - | - | - | - | - | - |"); continue
        n = len(rs); p = sum(1 for r in rs if (r["reward"] or 0) >= 1)
        cost = sum(r["ref_usd"] for r in rs)
        inp = sum(r["input"] for r in rs); cr = sum(r["cache_read"] for r in rs)
        print(f"| {cfg} | {n} | {p} | {p / n:.0%} | ${cost:.4f} | {'n/a (0 passed)' if p == 0 else f'${cost / p:.4f}'} | "
              f"{'-' if not (inp + cr) else f'{cr / (inp + cr):.1%}'} | {sum(r['switches'] for r in rs)} |")

    print("\n## Coverage: held-out task x config\n")
    cfgs = ["A", "B", "Best"]
    print("| Task | " + " | ".join(cfgs) + " |")
    print("|---|" + "---|" * len(cfgs))
    for h in HELDOUT:
        cells = []
        for c in cfgs:
            rs = [r for r in rows if r["task"] == h and r["config"] == c]
            cells.append(", ".join("n/a" if r["reward"] is None else ("PASS" if r["reward"] >= 1 else "FAIL") for r in rs) or "**not run** (see KNOWN_GAPS.md)")
        print(f"| `{h}` | " + " | ".join(cells) + " |")
    un = set().union(*[r["unpriced_models"] for r in rows]) if rows else set()
    if un:
        print(f"\nModels with no price in policy.json (cost counted as 0): {', '.join(sorted(un))}")


if __name__ == "__main__":
    main(sys.argv[1] if len(sys.argv) > 1 else os.path.join(ROOT, "runs"))
