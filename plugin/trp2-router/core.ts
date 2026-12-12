// core.ts: the pure part of the router. No Pi imports, no I/O, so it can be unit-tested with `node --test`.
//
// Split of responsibilities:
//   policy.json -> WHAT we want (tiers, prices, thresholds, phase map). Data only.
//   engines     -> HOW a decision is made from features + policy. Two swappable engines:
//                  "rules" (if/then thresholds) and "score" (weighted difficulty score with a band).
//                  Neither calls an LLM.
//   index.ts    -> Pi glue: registers the virtual model, logs traces, /route command, receipt.

// ---------- types (erasable TypeScript only, so Node can strip them) ----------

export type TierName = "low" | "high";
export type Phase = "start" | "explore" | "edit" | "verify" | "repair";

export interface Price { input: number; output: number; cache_read: number; cache_write: number; }
export interface TierSpec { provider: string; model: string; thinking: string; price: Price; fallback?: { provider: string; model: string; thinking: string; price: Price } }

export interface Policy {
  version: string;
  enabled: boolean;
  engine: "rules" | "score";
  default_tier: TierName;
  prices_checked: string;
  tiers: Record<TierName, TierSpec>;
  cache_ttl_seconds: Record<string, number>;
  phase_tier: Record<Phase, TierName>;
  step_up: { tool_error_streak: number; test_fail_streak: number; no_progress_calls: number; repeat_call_streak: number };
  step_down: { clean_calls_on_high: number; on_verify_pass: boolean };
  min_dwell_calls: number;
  switch_gate: { max_step_up_cost_usd: number; step_down_horizon_calls: number; expected_output_tokens: number };
  score: { weights: Record<string, number>; up_threshold: number; down_threshold: number };
  failover: { rate_limit: string; overloaded: string; too_large: string };
  thinking_by_phase: Record<Phase, string>;
}

export interface Usage { input: number; output: number; cacheRead: number; cacheWrite: number; }

export interface Features {
  calls_so_far: number;          // assistant responses in this conversation
  phase: Phase;                  // sub-task inferred from the latest tool calls
  tool_error_streak: number;     // consecutive failed tool results (most recent first)
  test_fail_streak: number;      // consecutive test runs that failed
  verify_passed: boolean;        // the latest test run passed
  calls_since_edit: number;      // assistant calls since the last successful edit/write
  repeat_call_streak: number;    // same tool call repeated back-to-back
  prefix_tokens: number;         // prompt size of the last response (input + cache read + cache write)
  last_model: string | null;     // "provider/model" that produced the latest response
}

export interface RouterState {
  tier: TierName;
  dwell: number;                 // calls spent on the current tier
  clean_on_high: number;         // consecutive clean calls while on high
  last_used_at: Record<string, number>; // "provider/model" -> epoch ms of last request (for cache warmth)
  switches: number;
}

export interface Decision {
  tier: TierName;
  reasons: string[];
  score?: number;
}

// ---------- feature extraction ----------

const EDIT_TOOLS = new Set(["edit", "write"]);
const TEST_RE = /\b(pytest|py\.test|unittest|tox|nox|npm (run )?test|go test|cargo test|make test)\b/i;
const FAIL_RE = /(\b\d+ failed\b|\bFAILED\b|\bERROR\b|Traceback \(most recent call last\)|AssertionError|exit code [1-9])/;
const PASS_RE = /\b\d+ passed\b/;

function textOf(content: any): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((b: any) => (b && b.type === "text" ? b.text : "")).join("\n");
}

function toolCallsOf(msg: any): any[] {
  if (!msg || msg.role !== "assistant" || !Array.isArray(msg.content)) return [];
  return msg.content.filter((b: any) => b && b.type === "toolCall");
}

function phaseOfCall(call: any): Phase {
  const name = String(call?.name ?? "");
  if (EDIT_TOOLS.has(name)) return "edit";
  if (name === "bash") {
    const cmd = String(call?.arguments?.command ?? "");
    if (TEST_RE.test(cmd)) return "verify";
  }
  return "explore";
}

export function extractFeatures(messages: readonly any[]): Features {
  const f: Features = {
    calls_so_far: 0, phase: "start", tool_error_streak: 0, test_fail_streak: 0, verify_passed: false,
    calls_since_edit: 0, repeat_call_streak: 0, prefix_tokens: 0, last_model: null,
  };
  const assistants = messages.filter((m) => m && m.role === "assistant");
  f.calls_so_far = assistants.length;
  const lastA = assistants[assistants.length - 1];
  if (lastA) {
    const u = lastA.usage ?? {};
    f.prefix_tokens = (u.input ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0);
    f.last_model = lastA.provider && lastA.model ? `${lastA.provider}/${lastA.model}` : null;
    const calls = toolCallsOf(lastA);
    if (calls.length) f.phase = phaseOfCall(calls[calls.length - 1]);
  }

  // Map toolCallId -> call so we can classify tool results.
  const callById = new Map<string, any>();
  for (const a of assistants) for (const c of toolCallsOf(a)) callById.set(c.id, c);

  // Walk tool results from newest to oldest.
  const results = messages.filter((m) => m && m.role === "toolResult");
  let errStreakOpen = true, testStreakOpen = true, sawTest = false;
  for (let i = results.length - 1; i >= 0; i--) {
    const r = results[i];
    if (errStreakOpen) { if (r.isError) f.tool_error_streak++; else errStreakOpen = false; }
    const call = callById.get(r.toolCallId);
    if (call && phaseOfCall(call) === "verify") {
      const out = textOf(r.content);
      const failed = r.isError || FAIL_RE.test(out);
      if (!sawTest) { f.verify_passed = !failed && PASS_RE.test(out); sawTest = true; }
      if (testStreakOpen) { if (failed) f.test_fail_streak++; else testStreakOpen = false; }
    }
  }

  // Calls since the last successful edit/write.
  let lastEditIdx = -1;
  for (let i = 0; i < assistants.length; i++) {
    for (const c of toolCallsOf(assistants[i])) {
      if (EDIT_TOOLS.has(c.name)) {
        const res = results.find((r) => r.toolCallId === c.id);
        if (res && !res.isError) lastEditIdx = i;
      }
    }
  }
  f.calls_since_edit = lastEditIdx < 0 ? assistants.length : assistants.length - 1 - lastEditIdx;

  // Same tool call (name + args) repeated back-to-back = a loop.
  const sigs = assistants.map((a) => toolCallsOf(a).map((c) => c.name + JSON.stringify(c.arguments ?? {})).join("|")).filter((s) => s);
  for (let i = sigs.length - 1; i > 0 && sigs[i] === sigs[i - 1]; i--) f.repeat_call_streak++;

  // A failed test after an edit means we are repairing, which is its own sub-task.
  if (f.test_fail_streak > 0 && (f.phase === "edit" || f.phase === "verify")) f.phase = "repair";
  return f;
}

// ---------- engines ----------

export function rulesEngine(f: Features, s: RouterState, p: Policy): Decision {
  const reasons: string[] = [];
  const up: string[] = [];
  if (f.tool_error_streak >= p.step_up.tool_error_streak) up.push(`tool_error_streak=${f.tool_error_streak}`);
  if (f.test_fail_streak >= p.step_up.test_fail_streak) up.push(`test_fail_streak=${f.test_fail_streak}`);
  if (f.calls_since_edit >= p.step_up.no_progress_calls) up.push(`no_progress_calls=${f.calls_since_edit}`);
  if (f.repeat_call_streak >= p.step_up.repeat_call_streak) up.push(`repeat_call_streak=${f.repeat_call_streak}`);

  if (s.tier === "low") {
    if (up.length >= 1) return { tier: "high", reasons: ["step_up", ...up] };
    const base = p.phase_tier[f.phase] ?? p.default_tier;
    if (base === "high") return { tier: "high", reasons: [`phase=${f.phase}->high`] };
    return { tier: "low", reasons: ["stay_low", `phase=${f.phase}`] };
  }
  // on high: step down?
  if (p.step_down.on_verify_pass && f.verify_passed) return { tier: "low", reasons: ["step_down", "verify_passed"] };
  if (up.length === 0 && s.clean_on_high >= p.step_down.clean_calls_on_high) return { tier: "low", reasons: ["step_down", `clean_calls_on_high=${s.clean_on_high}`] };
  reasons.push("stay_high", ...(up.length ? up : [`clean_calls_on_high=${s.clean_on_high}`]));
  return { tier: "high", reasons };
}

export function scoreEngine(f: Features, s: RouterState, p: Policy): Decision {
  const w = p.score.weights;
  const raw =
    (w.bias ?? 0) +
    (w.tool_error_streak ?? 0) * f.tool_error_streak +
    (w.test_fail_streak ?? 0) * f.test_fail_streak +
    (w.calls_since_edit ?? 0) * Math.min(f.calls_since_edit, 20) +
    (w.repeat_call_streak ?? 0) * f.repeat_call_streak +
    (w.repair_phase ?? 0) * (f.phase === "repair" ? 1 : 0) +
    (w.clean_on_high ?? 0) * s.clean_on_high +
    (w.verify_passed ?? 0) * (f.verify_passed ? 1 : 0);
  const score = 1 / (1 + Math.exp(-raw));
  // Hysteresis band: only move when the score crosses the far threshold.
  if (s.tier === "low" && score >= p.score.up_threshold) return { tier: "high", reasons: ["step_up", `score=${score.toFixed(3)}>=${p.score.up_threshold}`], score };
  if (s.tier === "high" && score <= p.score.down_threshold) return { tier: "low", reasons: ["step_down", `score=${score.toFixed(3)}<=${p.score.down_threshold}`], score };
  return { tier: s.tier, reasons: [`stay_${s.tier}`, `score=${score.toFixed(3)}`], score };
}

export const ENGINES: Record<string, (f: Features, s: RouterState, p: Policy) => Decision> = {
  rules: rulesEngine,
  score: scoreEngine,
};

// ---------- pricing ----------

/** Reference cost of one response at published prices (USD). Actual spend is $0 on free tiers. */
export function referenceCost(u: Usage, price: Price): { full: number; simple: number } {
  const M = 1_000_000;
  const full = (u.input * price.input + u.cacheRead * price.cache_read + u.cacheWrite * price.cache_write + u.output * price.output) / M;
  // The tutors' formula: every input token at the input price, plus output.
  const simple = ((u.input + u.cacheRead + u.cacheWrite) * price.input + u.output * price.output) / M;
  return { full, simple };
}

export interface SwitchPrice {
  prefix_tokens: number;
  target: string;
  target_cache_warm: boolean;
  target_cache_age_s: number | null;
  ttl_s: number;
  est_next_call_stay_usd: number;
  est_next_call_switch_usd: number;
  switch_premium_usd: number; // extra input cost of the first call after switching (cache loss + write premium)
}

/** Price a switch: what the next call's prompt costs if we stay vs if we move to `target`. */
export function priceSwitch(prefixTokens: number, fromKey: string | null, fromPrice: Price | null, toKey: string, toPrice: Price,
  lastUsedAt: Record<string, number>, ttlS: number, now: number): SwitchPrice {
  const M = 1_000_000;
  const age = lastUsedAt[toKey] != null ? (now - lastUsedAt[toKey]) / 1000 : null;
  const warm = age != null && age <= ttlS;
  const fromAge = fromKey && lastUsedAt[fromKey] != null ? (now - lastUsedAt[fromKey]) / 1000 : null;
  const fromWarm = fromAge != null && fromAge <= ttlS;
  const stay = fromPrice ? (prefixTokens * (fromWarm ? fromPrice.cache_read : fromPrice.input)) / M : 0;
  const sw = (prefixTokens * (warm ? toPrice.cache_read : toPrice.input + toPrice.cache_write)) / M;
  return {
    prefix_tokens: prefixTokens, target: toKey, target_cache_warm: warm, target_cache_age_s: age == null ? null : Math.round(age),
    ttl_s: ttlS, est_next_call_stay_usd: round6(stay), est_next_call_switch_usd: round6(sw), switch_premium_usd: round6(sw - stay),
  };
}

export function round6(x: number): number { return Math.round(x * 1e6) / 1e6; }

/** Gate: is a proposed tier change worth its price? */
export function gateSwitch(d: Decision, s: RouterState, sp: SwitchPrice, p: Policy, fromPrice: Price, toPrice: Price): { allow: boolean; why: string } {
  if (d.tier === s.tier) return { allow: true, why: "no_switch" };
  if (s.dwell < p.min_dwell_calls) return { allow: false, why: `min_dwell(${s.dwell}<${p.min_dwell_calls})` };
  if (d.tier === "high") {
    // Stepping up buys quality; refuse only if the one-off premium is above the cap.
    return sp.switch_premium_usd <= p.switch_gate.max_step_up_cost_usd
      ? { allow: true, why: `premium ${sp.switch_premium_usd} <= cap ${p.switch_gate.max_step_up_cost_usd}` }
      : { allow: false, why: `premium ${sp.switch_premium_usd} > cap ${p.switch_gate.max_step_up_cost_usd}` };
  }
  // Stepping down: savings over the horizon must beat the premium.
  const M = 1_000_000, H = p.switch_gate.step_down_horizon_calls, out = p.switch_gate.expected_output_tokens;
  const perCallSave = (sp.prefix_tokens * (fromPrice.cache_read - toPrice.cache_read) + out * (fromPrice.output - toPrice.output)) / M;
  const saving = perCallSave * H;
  return saving > sp.switch_premium_usd
    ? { allow: true, why: `saving ${round6(saving)} over ${H} calls > premium ${sp.switch_premium_usd}` }
    : { allow: false, why: `saving ${round6(saving)} over ${H} calls <= premium ${sp.switch_premium_usd}` };
}

// ---------- failover for errors (429 / 413 / 503) ----------

export type ErrKind = "rate_limit" | "too_large" | "overloaded" | "other";

export function classifyError(msg: string | undefined): ErrKind {
  const m = String(msg ?? "");
  if (/\b429\b|rate.?limit|quota|RESOURCE_EXHAUSTED/i.test(m)) return "rate_limit";
  if (/\b413\b|too large|context.{0,20}(length|window)|maximum context|request entity/i.test(m)) return "too_large";
  if (/\b50[0234]\b|overloaded|unavailable|UNAVAILABLE|timeout|connection error|ECONNRESET|socket hang up/i.test(m)) return "overloaded";
  return "other";
}

export function newState(p: Policy): RouterState {
  return { tier: p.default_tier, dwell: 0, clean_on_high: 0, last_used_at: {}, switches: 0 };
}
