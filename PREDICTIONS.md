# PREDICTIONS: will each scenario happen in my own runs this week?

Committed at the interim deadline and scored against `FAILURES.md` at the final (Brier score).
"My runs" means my tuning runs and the held-out runs of configuration Best (Pi + my plugin) through
Harbor. Each scenario is stated as an event I can check in my traces.

| # | Scenario | Event that counts as "it happened" | P |
|---|---|---|---|
| 1 | Zero cache | At least one Best run where my plugin records 0 cached tokens for a call whose provider usage shows cached tokens under a different field | **0.45** |
| 2 | Switches that don't pay | At least one switch whose logged estimate is off from the provider's reported cost by more than 50%, because a price or cache assumption in my price table was wrong | **0.35** |
| 3 | Old sessions fail | At least one run fails because Pi was running an older version of my plugin than the one I installed | **0.10** |

## Reasons

**1. Zero cache: 0.45.** My pool uses two providers that name cached tokens differently: OpenRouter
reports `prompt_tokens_details.cached_tokens`, Gemini reports `cached_content_token_count`, and
`cache_write_tokens` only appears for models with explicit caching (SOURCES M2). My plugin needs one
reader per provider; the first version of any field mapping is likely to miss one case (a missing
field read as 0, or a write count read as absent). I put it below 0.5 because I will log the raw
usage object next to my parsed numbers and check them in tuning, which should catch it before the
held-out runs.

**2. Switches that don't pay: 0.35.** My estimator prices a switch from a price table I write by hand
(read, write, cache lifetime per model). Gemini does not cache prompts under its minimum size
(SOURCES M3), and OpenRouter can serve a model from different providers with different cache rules
(SOURCES M2), so at least one assumption is likely wrong for some calls. Prices are unlikely to change
during the week, which is why this is lower than scenario 1: the failure would come from a wrong
assumption, not a stale one.

**3. Old sessions fail: 0.10.** Harbor starts a fresh container for each task, and Pi loads
extensions at start-up (SOURCES M5), so every held-out run should load the plugin version I install.
The risk is in my own testing, where I keep a long Pi session open and edit the plugin; I will use
`/reload` or restart, and I will record the plugin version in every trace. The 0.10 covers a mistake
in how I install the plugin into Harbor's container.

_Review before committing: change any number you can't defend in your own words. The spread is
deliberate: the interview asks why scenario 1 is more likely than scenario 3._
