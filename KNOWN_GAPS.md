# KNOWN GAPS

Everything below is a place where my submission is weaker than the brief asks. Each gap has its evidence.

## 1. Config A (Pi pinned to the strongest model) was not run on the held-out tasks
- **Why:** Gemini 4 Hydrogen's free tier is **5 requests/min and 20 requests/day** (AI Studio rate-limit page, 2026-12-12, screenshot in `evidence/`). One SWE-rebench task takes 25–50 model calls (runs B_copier-2646: 50+, Best3: 27). A full A run is impossible at $0. My budget is $0.
- **What I did instead:** the high tier is used only where the router steps up. RESULTS compares Best with B. Best's pass/fail against A on the same tasks is **unknown**, and CLAIMS makes no claim about it.

## 2. Today's runs use two models from ONE provider (Google)
- **Why:** the planned lower tier was Nemotron 3 Ultra via OpenRouter `:free`. Its free quota is **50 requests/day**. One task (run `B_copier-2646`, Pi 0.85.1) used all 50 and got `429 free-models-per-day` (reset 00:00 UTC = 03:00 EAT, after the deadline; the error is in that run's `pi.txt`).
- **What I did instead:** the router keeps OpenRouter Nemotron as the primary low tier and falls back to Google Gemini 3.1 Flash-Lite when OpenRouter is blocked. The held-out runs set `TRP2_ROUTER_SKIP=openrouter`, so they used Flash-Lite (low) and Hydrogen (high). Both are Google models, which breaks the tutors' "two providers" rule. The price gap still holds: 6.0x input and 5.0x output.

## 3. Hydrogen's daily quota ran out in the first v1.1 Best run, so later Best runs use a weaker high tier
- The 20 requests/day were used up in `Best-v11_copier-org__copier-2646`: it made 15 Hydrogen calls, then got a daily 429 (an `error_rewrite` record with `per-day`). The router blocked Hydrogen and finished the run on Flash-Lite.
- From policy **v1.2.0** (every later Best run), Hydrogen is marked unavailable until Google's reset (`unavailable_until`), and the high tier falls back to **Gemini 3.8 Flash** ($0.75 / $3.75). Against Flash-Lite ($0.25 / $1.50) that is **3.0x on input but only 2.5x on output, below the 3x rule**. Each run's trace starts with its `policy_version`, so RESULTS shows which Best runs had Hydrogen (only copier) and which had 3.8 Flash.

## 4. Pacing makes runs slower
- To stay under 250K input tokens/minute, the router waits between calls (`pacing` records). Wall-clock times in RESULTS include these waits. They are a free-tier artefact, not model latency. RESULTS shows median latency per call separately.

## 5. Assumptions in the price and cache model
- OpenRouter publishes no cache-read price for Nemotron 3 Ultra: assumed equal to input (no discount).
- The cache TTL of 300 s for both providers is an assumption, not measured.
- Gemini's implicit caching only works above a minimum prompt size and is not guaranteed, so "warm" in the switch price is an estimate. CLAIMS compares estimates with actual cached tokens.

## 6. Mixed Pi versions in early runs
- `B_copier-2646` (the OpenRouter pilot) ran on Pi 0.85.1, before I found that 0.85.1 does not know Hydrogen. Every run from `B-flashlite_copier-2646` onward uses Pi 1.10.0. The pilot is reported, labelled, and kept out of the per-config averages.

## 7. Setup failures are kept, not hidden
- `B-flashlite_copier-2646`: Harbor did not pass `GEMINI_API_KEY` ("No API key found for google").
- `Best_copier-2646`: the plugin was mounted where Pi does not look (404 for `trp2-router`).
- `Best2_copier-2646`: the Gemini thought-signature 400 after a switch.
- `Best3_copier-2646`: the 250K TPM 429 ended the run (6 of 7 tests passed).

All four are in FAILURES.md with what I changed.

## 8. Small sample
- 5 tasks, 1 attempt each, per config. No pass-rate difference here is statistically meaningful. CLAIMS says so.

## 9. Sub-task detection is a heuristic
- Phases come from tool names and test-command keywords (`pytest`, `tox`, ...). A repo whose tests run any other way is classed as "explore".
