# MEMO: Should we route per call on a $0 budget?

**To:** TRP2 tutors · **From:** Bethelhem Demisie · **Date:** 2026-12-12

## Recommendation

**Not yet for pass rate. Yes for keeping runs alive and paying the strong model only when it is needed.** On the five held-out tasks, the router passed exactly what the cheap pinned model passed (fusesoc, 1 of 5) and failed the same four, at 47% more reference spend ($0.48 vs $0.33; RESULTS "Per config"). Baseline A (pinned high tier) scored 0 of 5, but only because its model's free quota was gone, so it says nothing about quality (CLAIMS 11). It did not buy quality. What it did buy was operational: pacing and 429 recovery let runs finish inside free-tier limits that killed unprotected runs, and the step-up spent the scarce strong-model quota only on repair phases.

## What the evidence says

1. **Most calls stay cheap.** 74% of calls in the valid Best runs went to Flash-Lite (CLAIMS 1).
2. **Stepping up did not pay on these tasks.** Copier with Hydrogen cost 2.3x the cheap baseline and still failed (CLAIMS 4). On fusesoc, routing added switches and cost slightly more for the same pass (CLAIMS 3).
3. **My switch economics are only half right.** The first step-up is priced within 3–10%. After that, my "cache is warm for 300 s" assumption is wrong: Gemini charged close to full input on the switch back, so later switches were underestimated by 70–95% (CLAIMS 5). Switching back and forth is more expensive than my policy thinks. The gate should use the measured cache-read of the target's last call, not a TTL guess.
4. **The real engineering problems were the platform, not the policy.** In order:
   - a Gemini thought-signature 400 on every cross-model switch (fixed in the plugin, and reported as a Pi gap);
   - free-tier quotas: OpenRouter 50/day, Hydrogen 20/day, Flash-Lite 250K tokens/min;
   - Pi treating quota 429s as final;
   - Harbor not forwarding the Gemini key.

   Each is in FAILURES.md with the run that shows it.

## What I would change next

1. Price switches with **measured** cache behaviour per model, and raise the step-down threshold so the router stops ping-ponging (copier-v11: 6 switches).
2. Step up only on `repair` (failing tests after an edit), not on `no_progress`. The pass/fail data does not justify early step-ups.
3. Re-run A, B and Best with a strong model that has real quota (a paid key, or OpenRouter with credits), 3 attempts per task. Without that, no claim about routing vs A can be made (CLAIMS 10).

## Bottom line

The plugin is correct and observable. Every decision is priced, logged and replayable, and the off switch gives clean baselines. On today's free-tier data, though, its value is in **reliability and quota discipline, not accuracy**. I would not tell anyone it improves pass rate.
