# POLICY

The policy is data: `plugin/trp2-router/policy.json`. The engines (`core.ts`) read it and never hard-code a model, a price or a threshold. Changing the policy changes behaviour without touching code. Every decision record logs `policy_version` (current: 1.2.0; history: 1.0.0 first Harbor runs, 1.1.0 pacing + 429 recovery, 1.2.0 high-tier fallback).

## Tiers (prices checked 2026-12-12, USD per 1M tokens)

| Tier | Provider / model | Input | Output | Cache read | Cache write | Role |
|---|---|---|---|---|---|---|
| low (primary) | OpenRouter `nvidia/nemotron-3-ultra-550b-a55b:free` | 0.25 | 2.00 | 0.25 (assumed: no discount published) | 0 | default |
| low (fallback) | Google `gemini-3.1-flash-lite` | 0.25 | 1.50 | 0.025 | 0 | used when OpenRouter is blocked (429 daily quota) or has no key |
| high | Google `gemini-4-hydrogen` | 1.50 | 7.50 | 0.075 | 0 | step-up tier |
| high (fallback, v1.2) | Google `gemini-3.8-flash` | 0.75 | 3.75 | 0.075 | 0 | used while Hydrogen is unavailable (daily quota used up, `unavailable_until`) |

Price gap high/low: Nemotron 6.0x input, 3.75x output. Flash-Lite 6.0x input, 5.0x output. Both pass the 3x rule on input and on output. The v1.2 fallback pair (3.8 Flash vs Flash-Lite) is only 3.0x input and 2.5x output, which fails the rule on output (KNOWN_GAPS 3). Prices are the published reference prices for the paid versions. Actual spend is $0 on the free tiers.

## Level 1: per call

Pi calls the router before **every** request (`route()` of the virtual model `google/trp2-router`). The decision applies to that request.

| Request reason | Rule |
|---|---|
| `direct` (compaction summary) | low tier |
| `retry` after **429** | per-minute quota: wait the delay the provider asks for, same model. Per-day quota (or a wait over 75 s): block that model and go to the tier's fallback or the other tier |
| `retry` after **413** / context too large | move to a different provider |
| `retry` after **503** / overloaded / connection error | first retry stays (Pi already backed off 2 s, 4 s, 8 s); a second retry moves to the other provider |
| `user` / `continuation` | ask the engine (below), then the switch gate |

## Rate limits and pacing (v1.1)

`rate_limits` in the policy holds each model's free-tier limits (Flash-Lite: 250K TPM from Google's 429 message, RPM assumed 15; Hydrogen: 5 RPM, 250K TPM, 20 RPD from the AI Studio dashboard). Before each request, the router estimates the input tokens: the last prompt size plus 4K, or on the first call the text size plus 30K for Pi's system prompt and tools. It waits if the request would take the model's last 60 s above 85% of its TPM or above its RPM. After a 429:
- **per-minute**: wait the delay Google gives ("retry in 35s"), then retry the same model;
- **per-day**: block that model for 24 h and move to the fallback or the other tier.

## Level 2: sub-task (written spec)

The router infers the current sub-task from the latest tool calls:

| Sub-task | Detected by | Base tier | Thinking |
|---|---|---|---|
| start | no tool calls yet | low | medium |
| explore | `read`, `ls`, `grep`, `find`, non-test `bash` | low | low |
| edit | `edit` or `write` | low | medium |
| verify | `bash` running tests (`pytest`, `tox`, `npm test`, ...) | low | low |
| repair | a test run failed after an edit | **high** | high |

## Signals to step up (any one is enough, rules engine)

1. `tool_error_streak >= 2`: two tool calls in a row returned an error.
2. `test_fail_streak >= 2`: two test runs in a row failed.
3. `no_progress_calls >= 12`: 12 calls since the last successful edit.
4. `repeat_call_streak >= 2`: the same tool call with the same arguments, repeated.

## Step-down rule

On the high tier, step down when the latest test run **passed**, or after **4 clean calls** in a row (no tool error, no failing test).

## Switch gate (every switch is priced)

Before any engine-driven switch, the router prices it:

- `prefix_tokens` = prompt size of the last response (input + cache read + cache write).
- Target cache is **warm** if the target model was used within its TTL (300 s, an assumption; compaction makes every cache cold).
- `switch_premium = prefix x (target warm ? cache_read : input + cache_write) - prefix x (current warm ? cache_read : input)`.
- **Step up** is allowed when `switch_premium <= $0.10`.
- **Step down** is allowed when the saving over the next 5 calls beats the premium.
- **Hysteresis:** at least 2 calls on a tier before another switch (`min_dwell_calls`).

The estimate is logged before the call (`switch_price`). The actual usage and reference cost are logged after it (`type: "usage"`).

## Engines (swappable, neither uses an LLM)

- `rules` (default): the thresholds above.
- `score`: a logistic score over the same features (weights in `policy.json`). It steps up at a score of 0.60 or more and steps down at 0.35 or less. Between those values it stays where it is (hysteresis band).

Swap with `TRP2_ROUTER_ENGINE=score`, `"engine": "score"` in the policy, or `/route engine score`.

## Off switch

`TRP2_ROUTER_OFF=1`, `"enabled": false`, or `/route off`. When off, every call goes to the default tier, and the router still logs each decision as `router_off`.
