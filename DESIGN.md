# DESIGN

## What it is

`trp2-router` is a Pi extension (Pi **1.10.0**, pinned). It registers a **virtual model** `google/trp2-router`. Pi calls its `route()` **before every request** and sends the request to whichever physical model `route()` returns. Policy (`policy.json`) is separate from the engines (`core.ts`), and the Pi glue (`index.ts`) only wires them together and writes traces.

```
 Harbor (pinned 0.28.0, built-in `pi` adapter)
   └─ task container: Pi 1.10.0  --provider google --model trp2-router
        │  every request
        ▼
   route(request)  ── index.ts ─────────────────────────────────────────────┐
     1. features = extractFeatures(messages)          (core.ts, pure)       │
        sub-task: start/explore/edit/verify/repair, error/test streaks,     │
        loop detection, prefix tokens from last usage                       │
     2. reason?  direct → low │ retry → failover (429/413/503 rules)        │
                 user/continuation → ENGINE (rules | score) → tier          │
     3. switch gate: price the switch (prefix, cache warm vs TTL,           │
        input / cache-read / cache-write prices) → allow / refuse           │
     4. resolve tier → physical model (fallback if provider blocked/no key) │
     5. log decision record (JSONL)  → return {model, thinkingLevel, state} │
        │                                                                   │
        ▼                                                                   │
   provider (OpenRouter Nemotron free │ Google Flash-Lite │ Google Hydrogen)│
        │                                                                   │
        ▼                                                                   │
   message_end → log actual usage, latency, reference cost, and check that  │
                 the dispatched model == the decided model                  │
   session_compact → mark all caches cold   agent_end → receipt.json ───────┘
```

## Decisions and why

- **Virtual model, not `pi.setModel()`.** I read the Pi source for both versions. In 0.85.1 the next request's model is fixed in `prepareNextTurn` *before* `turn_start` fires, so a `setModel()` inside `turn_start` lands one call late. In 1.10.0 `route()` runs inside request preparation, so the decision and the dispatch are the same request. Every usage record checks this (`dispatched_matches_decision`).
- **Router state lives in Pi's session** (`route()` returns `state`). It survives compaction and follows forks. Tier, dwell, clean streak and cache timestamps are kept there.
- **Start low, step up on evidence.** This follows the tutors' guardrail. Repair (tests failing after an edit) is the one sub-task that goes to the high tier by default.
- **Price every switch.** A switch loses the prompt cache. The gate compares the next call's prompt cost if we stay against if we move. Stepping up is capped at $0.10 per switch. Stepping down must pay back within 5 calls. A 2-call minimum dwell stops thrashing.
- **Failover is part of routing.** 429, 413 and 503 come back to `route()` as `reason: retry` with the failed message. A daily-quota 429 blocks that model for the day and the router moves to the fallback. A per-minute 429 makes the router wait the delay the provider asked for, then retry the same model.
- **Pacing (added in v1.1 after run Best3 died).** Gemini's free tier allows 250K input tokens per minute per model, and Pi re-sends about 40K tokens per call. The router keeps a 60 s window of requests and tokens for each model and waits before a call that would break the limit (`type: "pacing"` records).
- **Quota 429s made retryable (v1.1).** Pi 1.10.0 treats "quota exceeded / billing" errors as final, so one per-minute limit hit ended a whole run (Best3). In `message_end`, the plugin rewrites such an error into a retryable one that carries the retry delay, so Pi retries through `route()`. The original text is kept in the trace (`type: "error_rewrite"`). I tested in Pi that rewriting the message does change Pi's retry decision.
- **Baseline B = this plugin with the off switch.** B is pinned to the cheap tier with the same pacing and 429 handling. So B and Best differ only in routing. A (pinned to Hydrogen) could not be run: Hydrogen's free tier allows 20 requests a day (KNOWN_GAPS.md).

## Context integrity

- **Thinking blocks:** Pi 1.10.0 (`pi-ai/dist/api/transform-messages.js`) drops thinking blocks and tool-call `thoughtSignature`s that came from a different model before it sends the request. The router **counts** what will be dropped at each switch and logs it (`context_integrity` in the decision record).
- **Gemini signature bug, found in run Best2.** After the router switched Flash-Lite → Hydrogen, Google rejected the request: `400 Function call is missing a thought_signature`. Gemini 3+/4 refuses replayed tool calls that have no signature. Pi drops the foreign signature correctly, but on the `generateContent` path it does not add the placeholder Google documents (`skip_thought_signature_validator`). Pi's own `google-interactions.js` path does add it. The plugin adds the placeholder in `before_provider_request` to the first unsigned `functionCall` of each model step, and logs the count (`type: "context_patch"`). After this, run Best3 switched twice without a 400.
- **Compaction = cache reset:** on `session_compact` the router marks every cache cold. The next switch price then uses the full input price.
- **Retries:** Pi removes the failed assistant message before retrying. The router sees it only as `request.failed`.

## Visibility

- `/route [status|on|off|engine rules|engine score]`
- receipt at the end of the run (`receipt.json`, plus one line on stderr)
- one JSONL decision record per routing decision and one usage record per response (`decisions.jsonl`)
- off switch: `TRP2_ROUTER_OFF=1`

## Platform: pinned and tested

| Item | Version | Test |
|---|---|---|
| Pi | `@earendil-works/pi-coding-agent@1.10.0` | The extension loads and `route()` runs per request. Retries are routed. The receipt is written (local run, 2026-12-12). |
| Harbor | 0.28.0, built-in `pi` adapter | The adapter installs Pi with `npm install -g --ignore-scripts @earendil-works/pi-coding-agent@<version>` and runs `pi --print --mode json`. |
| Unit tests | `node --test tests/` | 10 tests: features, both engines, gate, pricing, error classes, loop detection. |

## Limits of this design

See KNOWN_GAPS.md. The main ones: the cache TTL of 300 s is an assumption. The OpenRouter cache-read price is assumed equal to input. Sub-task detection uses keyword heuristics.
