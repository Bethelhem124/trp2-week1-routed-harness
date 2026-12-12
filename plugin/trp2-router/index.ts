// index.ts: Pi glue for the TRP2 routed harness (pinned: Pi 1.10.0).
//
// Registers a virtual model `google/trp2-router`. Pi calls route() BEFORE EVERY REQUEST, so a
// decision always applies to the request it was made for (no one-call lag as with setModel()).
//
// Visibility:  /route [status|on|off|engine rules|engine score]   (interactive)
//              TRP2_ROUTER_OFF=1          off switch (always the default tier, still logged)
//              TRP2_ROUTER_PIN=high|low   with OFF: pin that tier (baselines A and B)
//              TRP2_ROUTER_ENGINE=score   swap engine without editing the policy
//              TRP2_ROUTER_SKIP=openrouter  treat a provider as blocked from the start
// Traces:      <log dir>/decisions.jsonl  one record per routing decision and per response
//              <log dir>/receipt.json     totals at the end of the run
// Log dir:     $TRP2_ROUTER_LOG_DIR, else /logs/agent/trp2-router (Harbor), else <tmp>/trp2-router

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  ENGINES, classifyError, extractFeatures, gateSwitch, newState, priceSwitch, referenceCost, round6,
  type Policy, type Price, type RouterState, type TierName,
} from "./core.ts";

const VIRTUAL_PROVIDER = process.env.TRP2_ROUTER_PROVIDER || "google";
const VIRTUAL_ID = "trp2-router";

// ---------- policy + log location ----------

function loadPolicy(): { policy: Policy; file: string } {
  const candidates = [
    process.env.TRP2_ROUTER_POLICY,
    process.env.PI_CODING_AGENT_DIR && path.join(process.env.PI_CODING_AGENT_DIR, "extensions", "trp2-router", "policy.json"),
    path.join(os.homedir(), ".pi", "agent", "extensions", "trp2-router", "policy.json"),
    path.join(process.cwd(), ".pi", "extensions", "trp2-router", "policy.json"),
  ].filter(Boolean) as string[];
  for (const file of candidates) {
    try { return { policy: JSON.parse(fs.readFileSync(file, "utf8")), file }; } catch { /* try next */ }
  }
  throw new Error(`trp2-router: policy.json not found in ${candidates.join(", ")}`);
}

function logDir(): string {
  if (process.env.TRP2_ROUTER_LOG_DIR) return process.env.TRP2_ROUTER_LOG_DIR;
  if (fs.existsSync("/logs/agent")) return "/logs/agent/trp2-router";
  return path.join(os.tmpdir(), "trp2-router");
}

export default function (pi: ExtensionAPI) {
  const { policy, file: policyFile } = loadPolicy();
  let enabled = policy.enabled && process.env.TRP2_ROUTER_OFF !== "1";
  let engineName = process.env.TRP2_ROUTER_ENGINE || policy.engine;
  const dir = logDir();
  fs.mkdirSync(dir, { recursive: true });
  const tracePath = path.join(dir, "decisions.jsonl");
  const runId = new Date().toISOString().replace(/[:.]/g, "-");

  const trace = (rec: Record<string, unknown>) => {
    try { fs.appendFileSync(tracePath, JSON.stringify({ ts: new Date().toISOString(), run: runId, ...rec }) + "\n"); } catch { /* never break the agent */ }
  };

  // Providers we must not call (daily quota gone), with the time the block ends.
  const blocked = new Map<string, number>();
  for (const p of (process.env.TRP2_ROUTER_SKIP || "").split(",").map((s) => s.trim()).filter(Boolean)) blocked.set(p, Number.MAX_SAFE_INTEGER);
  // Models the policy marks as unavailable (e.g. daily free quota already used up), until a given time.
  for (const [k, until] of Object.entries((policy as any).unavailable_until ?? {})) {
    const t = Date.parse(String(until));
    if (t > Date.now()) blocked.set(k, t);
  }
  const isBlocked = (provider: string, key?: string) =>
    (blocked.get(provider) ?? 0) > Date.now() || (key != null && (blocked.get(key) ?? 0) > Date.now());

  // Rate-aware pacing. Free tiers limit requests AND input tokens per minute, per model (e.g. 250K TPM).
  // A Gemini free-tier quota 429 is not retried by Pi, so it ends the run: we must not send it.
  // We keep a 60 s window per model and wait before a request that would break the limit.
  const windows = new Map<string, { t: number; tokens: number }[]>();
  const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((res) => {
    const id = setTimeout(res, ms);
    signal?.addEventListener?.("abort", () => { clearTimeout(id); res(); }, { once: true });
  });
  const paceDelay = (key: string, est: number, now: number): number => {
    const lim = (policy as any).rate_limits?.[key];
    if (!lim) return 0;
    const w = (windows.get(key) ?? []).filter((e) => now - e.t < 60_000);
    windows.set(key, w);
    const tpm = (lim.tpm ?? Infinity) * ((policy as any).rate_safety ?? 0.85);
    const rpm = lim.rpm ?? Infinity;
    let sum = w.reduce((a, e) => a + e.tokens, 0), n = w.length, wait = 0;
    for (const e of w) { // drop oldest entries until the new request fits
      if (sum + est <= tpm && n + 1 <= rpm) break;
      sum -= e.tokens; n -= 1; wait = e.t + 60_000 - now + 250;
    }
    return Math.max(0, wait);
  };

  let cacheResetAt = 0;          // compaction rewrites the prompt prefix, so every cache is cold after it
  let callIdx = 0;
  const pending: { idx: number; t0: number; key: string; tier: string }[] = [];
  const receipt = {
    policy_version: policy.version, engine: engineName, enabled, calls: 0, switches: 0, errors: 0,
    by_model: {} as Record<string, { calls: number; input: number; output: number; cacheRead: number; cacheWrite: number; ref_cost_usd: number; ref_cost_simple_usd: number }>,
    actual_spend_usd: 0, prices_checked: policy.prices_checked,
  };

  // Price lookup for any physical model we may route to.
  const priceOf = (key: string | null): Price | null => {
    if (!key) return null;
    for (const t of Object.values(policy.tiers)) {
      if (`${t.provider}/${t.model}` === key) return t.price;
      if (t.fallback && `${t.fallback.provider}/${t.fallback.model}` === key) return t.fallback.price;
    }
    return null;
  };

  /** Physical target for a tier: the primary, or its fallback when the primary is blocked or has no key. */
  const resolveTier = (tier: TierName, ctx: any, avoidProvider?: string) => {
    const spec = policy.tiers[tier];
    const options = [spec, spec.fallback].filter(Boolean) as { provider: string; model: string; thinking: string; price: Price }[];
    for (const o of options) {
      if (isBlocked(o.provider, `${o.provider}/${o.model}`) || o.provider === avoidProvider) continue;
      const model = ctx.modelRegistry.find(o.provider, o.model);
      if (model && ctx.modelRegistry.hasConfiguredAuth(model)) return { ...o, modelObj: model, usedFallback: o !== spec };
    }
    return null;
  };

  pi.registerVirtualModel<RouterState>({
    provider: VIRTUAL_PROVIDER,
    id: VIRTUAL_ID,
    name: "TRP2 cost router",
    thinkingLevels: ["medium"],
    contextWindow: 1_000_000,
    maxTokens: 65_536,
    async route(request: any, ctx: any) {
      const now = Date.now();
      const idx = ++callIdx;
      const state: RouterState = request.state ? JSON.parse(JSON.stringify(request.state)) : newState(policy);
      const f = extractFeatures(request.messages);
      const reasons: string[] = [];
      let tier: TierName = state.tier;
      let avoid: string | undefined;
      let errorKind: string | undefined;

      if (!enabled) {
        // Off: no routing. TRP2_ROUTER_PIN=high|low picks the pinned tier (baseline A = high, B = low).
        const pin = process.env.TRP2_ROUTER_PIN;
        tier = pin === "high" || pin === "low" ? pin : policy.default_tier;
        reasons.push(pin ? `router_off_pinned_${tier}` : "router_off");
        // Off = no routing, but the same rate-limit infrastructure (back-off after a per-minute 429).
        if (request.reason === "retry" && request.failed && classifyError(request.failed.message?.errorMessage) === "rate_limit") {
          const retryS = Number((/retry in ([\d.]+)s/i.exec(String(request.failed.message?.errorMessage)) ?? [])[1] ?? 60);
          (state as any).backoff_ms = Math.round(Math.min(retryS, 75) * 1000) + 500;
          reasons.push(`backoff_${Math.round(retryS)}s_same_model`);
        }
      } else if (request.reason === "direct") {
        tier = "low"; reasons.push("direct_request(summary/compaction)->low");
      } else if (request.reason === "retry" && request.failed) {
        const msg = request.failed.message?.errorMessage ?? "";
        errorKind = classifyError(msg);
        const failedProvider = request.failed.model?.provider;
        reasons.push(`retry_after_${errorKind}`, `failed=${failedProvider}/${request.failed.model?.id}`);
        if (errorKind === "rate_limit") {
          // Daily quota: block that model for the day and move on. Per-minute quota: back off, then same model.
          const failedKey = `${failedProvider}/${request.failed.model?.id}`;
          const daily = /per-day|daily|free_tier_daily|PerDay|requests_per_day/i.test(msg);
          const retryS = Number((/retry in ([\d.]+)s/i.exec(msg) ?? [])[1] ?? 60);
          if (daily || retryS > 75) {
            blocked.set(failedKey, now + (daily ? 24 * 3600_000 : retryS * 1000));
            reasons.push(daily ? `blocked_${failedKey}_for_day` : `blocked_${failedKey}_${Math.round(retryS)}s`);
          } else {
            (state as any).backoff_ms = Math.round(retryS * 1000) + 500;
            reasons.push(`backoff_${Math.round(retryS)}s_same_model`);
          }
        } else if (errorKind === "too_large") {
          avoid = failedProvider; reasons.push("413->other_provider");
        } else if (errorKind === "other" && request.previous?.model) {
          // Unknown 4xx (e.g. a provider rejecting a replayed history): go back to the model that last answered.
          const prevKey = `${request.previous.model.provider}/${request.previous.model.id}`;
          const t = (Object.keys(policy.tiers) as TierName[]).find((k) => {
            const spec = policy.tiers[k];
            return `${spec.provider}/${spec.model}` === prevKey || (spec.fallback && `${spec.fallback.provider}/${spec.fallback.model}` === prevKey);
          });
          if (t) { tier = t; reasons.push(`back_to_last_good=${prevKey}`); }
        } else if (errorKind === "overloaded") {
          // Pi already waited (2 s, 4 s, 8 s backoff). First retry: same target. Later: move.
          const sameTargetRetries: number = (state as any).overload_retries ?? 0;
          if (sameTargetRetries >= 1) { avoid = failedProvider; reasons.push("503_again->other_provider"); }
          (state as any).overload_retries = sameTargetRetries + 1;
        }
      } else {
        const engine = ENGINES[engineName] ?? ENGINES.rules;
        const d = engine(f, state, policy);
        reasons.push(`engine=${engineName}`, ...d.reasons);
        if (d.tier !== state.tier) {
          const fromKey = f.last_model;
          const fromPrice = priceOf(fromKey) ?? policy.tiers[state.tier].price;
          const target = resolveTier(d.tier, ctx);
          if (target) {
            const toKey = `${target.provider}/${target.model}`;
            const lastUsed = Object.fromEntries(Object.entries(state.last_used_at).filter(([, t]) => t >= cacheResetAt));
            const sp = priceSwitch(f.prefix_tokens, fromKey, fromPrice, toKey, target.price, lastUsed, policy.cache_ttl_seconds[target.provider] ?? 300, now);
            const g = gateSwitch(d, state, sp, policy, fromPrice, target.price);
            reasons.push(`gate:${g.why}`);
            if (g.allow) tier = d.tier;
          } else reasons.push(`no_available_target_for_${d.tier}`);
        }
      }
      if (request.reason !== "retry") (state as any).overload_retries = 0;

      // Resolve the physical model (fallback if blocked / no key / avoided provider).
      let target = resolveTier(tier, ctx, avoid);
      if (!target) {
        const other: TierName = tier === "low" ? "high" : "low";
        target = resolveTier(other, ctx, avoid) ?? resolveTier(other, ctx) ?? resolveTier(tier, ctx);
        if (target) { reasons.push(`forced_${other}(no_${tier}_available)`); tier = other; }
      }
      if (!target) {
        const soon = [...blocked.values()].filter((t) => t > now && t !== Number.MAX_SAFE_INTEGER).sort((a, b) => a - b)[0];
        if (soon && soon - now <= 90_000) {
          reasons.push(`all_blocked_wait_${Math.round((soon - now) / 1000)}s`);
          await sleep(soon - now + 250, request.signal);
          target = resolveTier(tier, ctx) ?? resolveTier(tier === "low" ? "high" : "low", ctx);
        }
      }
      if (!target) throw new Error("trp2-router: no routable model has credentials");
      if (target.usedFallback) reasons.push(`fallback=${target.provider}/${target.model}`);

      const toKey = `${target.provider}/${target.model}`;
      const switched = f.last_model != null && f.last_model !== toKey;
      const fromPrice = priceOf(f.last_model);
      const lastUsed = Object.fromEntries(Object.entries(state.last_used_at).filter(([, t]) => t >= cacheResetAt));
      const sp = priceSwitch(f.prefix_tokens, f.last_model, fromPrice, toKey, target.price, lastUsed,
        policy.cache_ttl_seconds[target.provider] ?? 300, now);

      // Context integrity: count what Pi will drop for the new model (foreign thinking / signatures).
      let foreignThinking = 0, foreignSigs = 0;
      if (switched) {
        for (const m of request.messages as any[]) {
          if (m.role !== "assistant" || `${m.provider}/${m.model}` === toKey || !Array.isArray(m.content)) continue;
          for (const b of m.content) {
            if (b.type === "thinking") foreignThinking++;
            if (b.type === "toolCall" && b.thoughtSignature) foreignSigs++;
          }
        }
      }

      const thinking = tier === "high" && f.phase !== "repair" ? target.thinking : (policy.thinking_by_phase[f.phase] ?? target.thinking);

      // State update.
      if (tier !== state.tier) { state.switches++; state.dwell = 0; state.clean_on_high = 0; } else state.dwell++;
      if (tier === "high") state.clean_on_high = f.tool_error_streak === 0 && f.test_fail_streak === 0 ? state.clean_on_high + 1 : 0;
      state.tier = tier;
      state.last_used_at[toKey] = now;
      if (switched) receipt.switches++;

      trace({
        type: "decision", call: idx, reason: request.reason, engine: engineName, enabled, policy_version: policy.version,
        level: "per_call+subtask", subtask: f.phase,
        from: f.last_model, to: toKey, tier, thinking, switched, why: reasons, error_kind: errorKind ?? null,
        features: f, switch_price: sp, prices_checked: policy.prices_checked,
        context_integrity: switched ? { foreign_thinking_blocks_dropped_by_pi: foreignThinking, foreign_thought_signatures_dropped_by_pi: foreignSigs } : null,
        blocked: Object.fromEntries([...blocked].filter(([, t]) => t > now).map(([k, t]) => [k, t === Number.MAX_SAFE_INTEGER ? "env" : new Date(t).toISOString()])),
      });
      // Back-off requested by a per-minute 429, then pacing against the model's RPM/TPM window.
      let waited = 0;
      const backoff = (state as any).backoff_ms ?? 0;
      if (backoff > 0) { await sleep(backoff, request.signal); waited += backoff; (state as any).backoff_ms = 0; }
      // Estimate this request's input tokens: last prompt size + growth, or (first call) text size + ~30K for
      // Pi's system prompt and tool schemas (the tutors measured Pi's first request at 33-38K tokens).
      const est = f.prefix_tokens > 0 ? f.prefix_tokens + 4000 : Math.round(JSON.stringify(request.messages ?? []).length / 4) + 30000;
      const pace = paceDelay(toKey, est, Date.now());
      if (pace > 0) { await sleep(pace, request.signal); waited += pace; }
      if (waited > 0) trace({ type: "pacing", call: idx, model: toKey, waited_ms: waited, est_input_tokens: est, backoff_ms: backoff, pace_ms: pace });
      const w = windows.get(toKey) ?? [];
      w.push({ t: Date.now(), tokens: est });
      windows.set(toKey, w);
      pending.push({ idx, t0: Date.now(), key: toKey, tier });
      return { model: target.modelObj, thinkingLevel: thinking, state };
    },
  });

  // Free-tier quota 429s (Gemini says "quota exceeded ... billing") are classed by Pi as NOT retryable, so
  // one per-minute token-limit hit ends the whole run. We rewrite such an error into a retryable one that
  // carries what the router needs ([trp2:rate_limit], retry delay, daily or not). Pi then retries, route()
  // sees reason=retry and waits or moves. The original error text is kept in the trace.
  const rewriteQuota = (m: any): any => {
    if (process.env.TRP2_ROUTER_REWRITE_429 === "0") return undefined;
    const msg = String(m.errorMessage ?? "");
    const forced = process.env.TRP2_ROUTER_TEST_REWRITE && new RegExp(process.env.TRP2_ROUTER_TEST_REWRITE).test(msg);
    if (!forced && classifyError(msg) !== "rate_limit") return undefined;
    if (msg.startsWith("[trp2:")) return undefined;
    const retryS = Number((/retry in ([\d.]+)s/i.exec(msg) ?? [])[1] ?? 60);
    const daily = /per-day|daily|free_tier_daily|PerDay|requests_per_day/i.test(msg);
    const marker = process.env.TRP2_ROUTER_TEST_MARKER ?? `[trp2:rate_limit] 503 overloaded (free-tier quota hit, rewritten by trp2-router so Pi retries through the router) retry in ${retryS}s${daily ? " per-day" : ""}`;
    trace({ type: "error_rewrite", model: `${m.provider}/${m.model}`, original_error: msg.slice(0, 1500), rewritten_to: marker });
    return { ...m, errorMessage: marker };
  };

  // Actual usage for each response: pair it with the decision that produced it.
  pi.on("message_end", async (event: any) => {
    let m = event.message;
    if (!m || m.role !== "assistant") return;
    let replaced: any;
    if (m.stopReason === "error") { replaced = rewriteQuota(m); if (replaced) m = replaced; }
    const p = pending.shift();
    const key = `${m.provider}/${m.model}`;
    const u = { input: m.usage?.input ?? 0, output: m.usage?.output ?? 0, cacheRead: m.usage?.cacheRead ?? 0, cacheWrite: m.usage?.cacheWrite ?? 0 };
    const win = windows.get(key);
    if (win && win.length) win[win.length - 1].tokens = u.input + u.cacheRead + u.cacheWrite || win[win.length - 1].tokens;
    const price = priceOf(key);
    const ref = price ? referenceCost(u, price) : { full: 0, simple: 0 };
    receipt.calls++;
    if (m.stopReason === "error") receipt.errors++;
    const b = (receipt.by_model[key] ??= { calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, ref_cost_usd: 0, ref_cost_simple_usd: 0 });
    b.calls++; b.input += u.input; b.output += u.output; b.cacheRead += u.cacheRead; b.cacheWrite += u.cacheWrite;
    b.ref_cost_usd = round6(b.ref_cost_usd + ref.full); b.ref_cost_simple_usd = round6(b.ref_cost_simple_usd + ref.simple);
    trace({
      type: "usage", call: p?.idx ?? null, decided: p?.key ?? null, dispatched: key, dispatched_matches_decision: p ? p.key === key : null,
      stop_reason: m.stopReason, error: m.errorMessage ?? null, latency_ms: p ? Date.now() - p.t0 : null,
      usage: u, cache_hit_rate: u.input + u.cacheRead > 0 ? round6(u.cacheRead / (u.input + u.cacheRead)) : null,
      ref_cost_usd: round6(ref.full), ref_cost_simple_usd: round6(ref.simple), actual_cost_usd: 0,
    });
    if (replaced) return { message: replaced };
  });

  // Context integrity, Google side: Gemini 3+/4 rejects a replayed functionCall without a thought_signature
  // (HTTP 400 INVALID_ARGUMENT). Pi 1.10.0 correctly drops signatures that another model produced, but on
  // the generateContent API it does not add the placeholder Google documents for unsigned calls.
  // We add it here, only to functionCall parts that have no signature, and log how many we patched.
  const SKIP_SIG = "skip_thought_signature_validator";
  pi.on("before_provider_request", (event: any) => {
    const payload = event?.payload;
    if (!payload || !Array.isArray(payload.contents)) return undefined;
    let patched = 0;
    const contents = payload.contents.map((c: any) => {
      if (c?.role !== "model" || !Array.isArray(c.parts)) return c;
      let firstCallInStep = true;
      const parts = c.parts.map((part: any) => {
        if (!part?.functionCall) return part;
        const needs = firstCallInStep && !part.thoughtSignature;
        firstCallInStep = false;
        if (!needs) return part;
        patched++;
        return { ...part, thoughtSignature: SKIP_SIG };
      });
      return { ...c, parts };
    });
    if (patched === 0) return undefined;
    trace({ type: "context_patch", provider_api: "google-generative-ai", unsigned_function_calls_patched: patched });
    return { ...payload, contents };
  });

  pi.on("session_compact", async (event: any) => {
    cacheResetAt = Date.now();
    trace({ type: "compaction", reason: event?.reason ?? null, note: "prompt prefix rewritten: all provider caches treated as cold" });
  });

  const writeReceipt = () => {
    try { fs.writeFileSync(path.join(dir, "receipt.json"), JSON.stringify({ ...receipt, engine: engineName, enabled, policy_file: policyFile, trace: tracePath }, null, 2)); } catch { /* ignore */ }
  };
  pi.on("agent_end", async () => writeReceipt());
  pi.on("session_shutdown", async () => {
    writeReceipt();
    const tot = Object.values(receipt.by_model).reduce((a, b) => a + b.ref_cost_usd, 0);
    console.error(`[trp2-router] receipt: calls=${receipt.calls} switches=${receipt.switches} errors=${receipt.errors} ref_cost=$${round6(tot)} actual=$0 trace=${tracePath}`);
  });

  pi.registerCommand("route", {
    description: "TRP2 router: /route [status|on|off|engine rules|engine score]",
    handler: async (args: string, ctx: any) => {
      const a = (args || "").trim().split(/\s+/);
      if (a[0] === "off") enabled = false;
      else if (a[0] === "on") enabled = policy.enabled;
      else if (a[0] === "engine" && ENGINES[a[1]]) engineName = a[1];
      trace({ type: "command", args, enabled, engine: engineName });
      const tot = Object.values(receipt.by_model).reduce((x, y) => x + y.ref_cost_usd, 0);
      ctx.ui.notify(`router ${enabled ? "ON" : "OFF"} | engine=${engineName} | policy v${policy.version} | calls=${receipt.calls} switches=${receipt.switches} | ref $${round6(tot)} (actual $0) | trace ${tracePath}`, "info");
    },
  });

  trace({ type: "startup", policy_file: policyFile, policy_version: policy.version, engine: engineName, enabled, virtual_model: `${VIRTUAL_PROVIDER}/${VIRTUAL_ID}`, pi_pinned: "1.10.0" });
}
