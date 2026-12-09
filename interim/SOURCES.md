# SOURCES: where each mechanism is documented or observed

Each mechanism a scenario rests on, with the source alias used in the scenario notes. All pages
opened 9 December 2026. "Observed" entries are my own runs; anything not yet observed says so.

## Source aliases

| Alias | Source | URL |
|---|---|---|
| **Prompt caching prices A** | Anthropic, *Prompt caching*, Claude developer docs | https://platform.claude.com/docs/en/build-with-claude/prompt-caching |
| **OpenRouter caching** | OpenRouter, *Prompt Caching* | https://openrouter.ai/docs/guides/best-practices/prompt-caching |
| **OpenRouter usage** | OpenRouter, *Usage Accounting* | https://openrouter.ai/docs/guides/administration/usage-accounting |
| **Gemini caching** | Google, *Context caching*, Gemini API docs | https://ai.google.dev/gemini-api/docs/generate-content/caching |
| **Pi extensions** | Pi, *Extensions* (docs for `@earendil-works/pi-coding-agent`) | https://pi.dev/docs/latest/extensions |
| **TTL change report** | dev.to, *LLM prompt caching in production* (secondary source) | https://dev.to/jangwook_kim_e31e7291ad98/llm-prompt-caching-in-production-cut-api-costs-78-with-claude-8dd |
| **Sim Hours catalog** | Sim Hours scenario-author skill, `reference/catalog.json` and authoring guide | (downloaded from the project page, 8 Dec 2026) |

## Mechanisms

### M1. A cached prefix is cheap to read and dearer to write; the cache expires

- Cache reads are billed at 0.1x the base input price; a 5-minute cache write at 1.25x; a 1-hour
  write at 2x. The default cache lifetime is 5 minutes. (**Prompt caching prices A**)
- A new model cannot read another model's cache, so a switch pays the write price again. (Brief;
  **Prompt caching prices A**: caches are per model and prefix.)
- Used by: all scenarios (the world's description and the `kb-provider-caching` runbook);
  *Switches that don't pay* (the estimator prices switches from these numbers).

### M2. Providers report cached tokens under different field names

- OpenRouter: `usage.prompt_tokens_details.cached_tokens` (cache hits) and `cache_write_tokens`,
  which is only returned for models with explicit caching and cache-write pricing.
  (**OpenRouter caching**, **OpenRouter usage**)
- Gemini: `cached_content_token_count` in `usage_metadata`. (**Gemini caching**)
- Anthropic: `cache_read_input_tokens` / `cache_creation_input_tokens`. (**Prompt caching prices A**,
  **OpenRouter usage**, which passes these through.)
- So a meter that reads one fixed field name reads a default (0) whenever a provider uses another
  name or omits the field. This is the real behaviour behind *Zero cache*.
- Sim Hours mechanism: `renamed-field-read-as-default` on the `usage-meter` worker (**Sim Hours catalog**).

### M3. Short prompts are not cached at all

- Gemini implicit caching only applies above a per-model minimum input size (2,048 or 4,096 tokens
  depending on the model). (**Gemini caching**)
- Used by: the `economy-api` card ("Short prompts are not cached at all") and the decoy reasoning
  in *Zero cache* (some zeros are expected; all zeros are not).

### M4. Provider caching terms change over time

- A secondary source reports that Anthropic's default cache lifetime changed from 1 hour to 5 minutes
  in March 2026. (**TTL change report**, not yet confirmed against Anthropic's changelog)
- OpenRouter documents per-provider "caching price changes" on its caching page. (**OpenRouter caching**)
- Used by: *Switches that don't pay* (a provider raises the cache-write premium; a stale price sheet
  makes the estimator approve switches that no longer pay). The 1.25x → 2.0x change in that
  scenario is invented for the scenario; the 2.0x figure matches the documented 1-hour write price.
- Sim Hours mechanism: `stale-enrichment-cache` on `router-dispatch`'s `price-refresh` job (**Sim Hours catalog**).

### M5. Pi loads extensions when a session starts

- Pi's extension lifecycle starts at process start-up (`session_start` with reason `startup`);
  `/reload` replaces the extension runtime. A session that is never reloaded keeps the extension
  version it started with. (**Pi extensions**)
- Used by: *Old sessions fail* (sessions started before a plugin upgrade still run the old plugin).
- Sim Hours mechanism: `poison-message` on `router-dispatch` (calls without the new field make
  dispatch throw; after three tries they are dead) (**Sim Hours catalog**).

### M6. Extensions run with the same permissions as Pi

- An extension runs inside the Pi process and can read prompts, files and credentials. (**Pi extensions**)
- Used by: the world (Pi runs in containers; the plugin is reviewed before install).

## Observed by me

| Date | What I ran | What I saw | Evidence file |
|---|---|---|---|
| _to add_ | Same long prompt twice to one model, then to a second model | _cached tokens on the 2nd call; 0 on the other model_ | `notes/obs-cache-switch.json` |

_Not yet observed. I will add my own observation before the interim deadline if I can run it;
otherwise every mechanism above rests on documentation only._

## Where the world simplifies

- Prices in the world's composed `llm-api` component (premium 300, economy 38) are placeholders, not
  real prices; real prices will come from my provider pricing pages and replace them.
- The simulator models usage reports, price refreshes and dead calls as message flows; it does not
  simulate token-level caching. The caching behaviour lives in the cards, runbooks and evidence text.
