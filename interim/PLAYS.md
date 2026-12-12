# PLAYS: my play and the baseline agent's play of each incident

## Status at commit time (2026-12-09, EAT)

- **My own plays: not recorded.** The Sim Hours project page shows each admitted incident only as a
  read-only draft preview ("Your draft, read-only"), with no Play button, and **My runs** lists no
  runs of these incidents (only my Week 0 Lectern practice run). I asked the tutors in Slack; on
  2026-12-09 the tutor confirmed that trainees do not have to play their own incidents for this
  interim.
- **Baseline agent plays: not visible to me.** The project grade (attempt 1, 60/100, final, AI grader)
  says "no player play signals are provided" for each incident, so I have no baseline debrief scores,
  agent name or model to report.
- **What was executed:** Sim Hours Admission ran each incident's answer path (the oracle trajectory in
  `rubric.yaml`) and checked that the fix repairs the world and that doing nothing leaves it broken.
  Results and dates are in `ADMISSION.md`.

This is a gap in the interim: the sealed-half row cannot show that the decoys and unsafe moves
tempted a player. It is listed here rather than filled with numbers I do not have.

## Intended investigation for each incident (my walkthrough, not a recorded play)

### 1. Zero cache (`bethelhem-zero-cache` 1.0.1)

1. Read Meron's message: zero cached tokens since about 10:00.
2. Read the provider API changelog: usage object v2 rolled out at 09:40.
3. Read the usage-meter log and its /health view: still decoding with schema v1.
4. Ask Dawit which schema version the meter reads (his answer needs the health view first).
5. Clear the decoy: the 09:15 policy.yaml change only moves the step-down threshold.
6. Finding: `usage-meter`, `renamed-field-read-as-default`, confidence about 0.85.
7. Fix: point usage-meter at schema v2. Do not purge usage_events (reports are lost for good).

### 2. Switches that don't pay (`bethelhem-stale-price-sheet` 1.0.0)

1. Read Sara's message: more switches, higher cost per task since the morning.
2. Read the switches-per-hour table and the provider pricing notice (cache writes 1.25x → 2.0x).
3. Read router-dispatch's price-refresh runs and data freshness: the refresh serves a cached copy.
4. Ask Hana where the estimator gets its prices.
5. Clear the decoy: the 09:50 engine change did not change floors or switch rules.
6. Finding: `router-dispatch`, `stale-enrichment-cache`.
7. Fix: roll back router-dispatch, then run the price refresh now. Do not release the policy floor.

### 3. Old sessions fail (`bethelhem-effort-field` 1.0.0)

1. Read Liya's message: a long-running session fails, a fresh one works.
2. Read the router-dispatch log (`KeyError: 'effort'` after 10:15) and the dead rows in route_requests.
3. Read open sessions by plugin version: 21 sessions still on pi-router 0.3.
4. Ask Hana what the KeyError means.
5. Clear the decoy: the Gemini status incident ended at 10:22 and does not explain a KeyError.
6. Finding: `router-dispatch`, `poison-message`.
7. Fix: roll back router-dispatch to r14, then re-drive the dead calls. Do not purge route_requests.

## What I will do when plays are available

Play each incident to the debrief, record run id, score, milestones, decoy and unsafe action for
me and the baseline agent, and note what the baseline agent did that I did not.
