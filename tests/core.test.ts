// Unit tests for the pure router logic. Run: node --test tests/   (Node >= 22.18 strips TypeScript types)
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  classifyError, extractFeatures, gateSwitch, newState, priceSwitch, referenceCost, rulesEngine, scoreEngine,
} from "../plugin/trp2-router/core.ts";

const policy = JSON.parse(readFileSync(new URL("../plugin/trp2-router/policy.json", import.meta.url), "utf8"));

const asst = (calls: any[], model = "gemini-3.1-flash-lite", provider = "google", usage = { input: 30000, output: 200, cacheRead: 0, cacheWrite: 0 }) =>
  ({ role: "assistant", provider, model, usage, content: calls.map((c, i) => ({ type: "toolCall", id: c.id ?? `t${Math.random()}`, name: c.name, arguments: c.args ?? {} })) });
const res = (id: string, text: string, isError = false) => ({ role: "toolResult", toolCallId: id, toolName: "x", isError, content: [{ type: "text", text }] });

test("policy: primary high tier is >=3x both low models on input and output", () => {
  const lo = policy.tiers.low.price, hi = policy.tiers.high.price, fb = policy.tiers.low.fallback.price;
  for (const low of [lo, fb]) {
    assert.ok(hi.input / low.input >= 3, "input gap");
    assert.ok(hi.output / low.output >= 3, "output gap");
  }
});

test("fresh conversation starts on the low tier", () => {
  const f = extractFeatures([{ role: "user", content: "fix the bug" }]);
  assert.equal(f.phase, "start");
  assert.equal(rulesEngine(f, newState(policy), policy).tier, "low");
});

test("two failing test runs after an edit step up (repair sub-task)", () => {
  const msgs = [
    { role: "user", content: "fix" },
    asst([{ id: "e1", name: "edit", args: { path: "a.py" } }]), res("e1", "ok"),
    asst([{ id: "v1", name: "bash", args: { command: "pytest -q" } }]), res("v1", "1 failed, 3 passed"),
    asst([{ id: "v2", name: "bash", args: { command: "pytest -q" } }]), res("v2", "1 failed, 3 passed"),
  ];
  const f = extractFeatures(msgs);
  assert.equal(f.test_fail_streak, 2);
  assert.equal(f.phase, "repair");
  const d = rulesEngine(f, newState(policy), policy);
  assert.equal(d.tier, "high");
  assert.ok(d.reasons.some((r) => r.startsWith("test_fail_streak")));
});

test("tool error streak steps up; passing tests step down", () => {
  const errs = [{ role: "user", content: "x" },
    asst([{ id: "a", name: "read", args: { path: "nope" } }]), res("a", "ENOENT", true),
    asst([{ id: "b", name: "read", args: { path: "nope2" } }]), res("b", "ENOENT", true)];
  assert.equal(rulesEngine(extractFeatures(errs), newState(policy), policy).tier, "high");

  const pass = [{ role: "user", content: "x" },
    asst([{ id: "v", name: "bash", args: { command: "python -m pytest" } }]), res("v", "5 passed in 1.2s")];
  const f = extractFeatures(pass);
  assert.equal(f.verify_passed, true);
  const s = { ...newState(policy), tier: "high" as const, dwell: 5 };
  assert.equal(rulesEngine(f, s, policy).tier, "low");
});

test("score engine has a hysteresis band", () => {
  const f = extractFeatures([{ role: "user", content: "x" }]);
  assert.equal(scoreEngine(f, newState(policy), policy).tier, "low");
  const s = { ...newState(policy), tier: "high" as const };
  // A middling score keeps whatever tier we are on.
  const mid = { ...f, calls_since_edit: 14 }; // score ~0.42: between 0.35 and 0.6
  assert.equal(scoreEngine(mid, s, policy).tier, "high");
});

test("switch pricing: cold target pays full input, warm target pays cache read", () => {
  const hi = policy.tiers.high.price, lo = policy.tiers.low.fallback.price, now = 1_000_000;
  const cold = priceSwitch(40000, "google/gemini-3.1-flash-lite", lo, "google/gemini-4-hydrogen", hi, { "google/gemini-3.1-flash-lite": now - 10_000 }, 300, now);
  assert.equal(cold.target_cache_warm, false);
  assert.equal(cold.est_next_call_switch_usd, 0.06); // 40k * $1.50 / 1M
  const warm = priceSwitch(40000, "google/gemini-3.1-flash-lite", lo, "google/gemini-4-hydrogen", hi, { "google/gemini-4-hydrogen": now - 60_000 }, 300, now);
  assert.equal(warm.target_cache_warm, true);
  assert.equal(warm.est_next_call_switch_usd, 0.003); // 40k * $0.075 / 1M
});

test("gate respects min dwell and the step-up cap", () => {
  const hi = policy.tiers.high.price, lo = policy.tiers.low.fallback.price;
  const sp = priceSwitch(40000, "a", lo, "b", hi, {}, 300, 0);
  assert.equal(gateSwitch({ tier: "high", reasons: [] }, { ...newState(policy), dwell: 0 }, sp, policy, lo, hi).allow, false);
  assert.equal(gateSwitch({ tier: "high", reasons: [] }, { ...newState(policy), dwell: 5 }, sp, policy, lo, hi).allow, true);
  const huge = priceSwitch(900000, "a", lo, "b", hi, {}, 300, 0); // 900k * 1.5 = $1.35 > cap
  assert.equal(gateSwitch({ tier: "high", reasons: [] }, { ...newState(policy), dwell: 5 }, huge, policy, lo, hi).allow, false);
});

test("reference cost: full and tutor-simple formulas", () => {
  const c = referenceCost({ input: 1_000_000, output: 1_000_000, cacheRead: 1_000_000, cacheWrite: 0 }, policy.tiers.high.price);
  assert.equal(c.full, 1.5 + 7.5 + 0.075);
  assert.equal(c.simple, 2 * 1.5 + 7.5);
});

test("error classification for 429 / 413 / 503", () => {
  assert.equal(classifyError('429: {"message":"Rate limit exceeded: free-models-per-day"}'), "rate_limit");
  assert.equal(classifyError("RESOURCE_EXHAUSTED quota"), "rate_limit");
  assert.equal(classifyError("413 Request Entity Too Large"), "too_large");
  assert.equal(classifyError("503 The model is overloaded"), "overloaded");
  assert.equal(classifyError("something odd"), "other");
});

test("repeated identical tool calls are detected as a loop", () => {
  const msgs = [{ role: "user", content: "x" },
    asst([{ id: "1", name: "bash", args: { command: "ls" } }]), res("1", "a"),
    asst([{ id: "2", name: "bash", args: { command: "ls" } }]), res("2", "a"),
    asst([{ id: "3", name: "bash", args: { command: "ls" } }]), res("3", "a")];
  assert.equal(extractFeatures(msgs).repeat_call_streak, 2);
});
