# ADMISSION: each scenario's Admission result

Project: Week 1 Interim, "A World Where Routing Fails"
World: `software/bethelhemdemisie-copperline-routing-bethelhem` v1.0.0 (22 components; world checks
all passed: compiles, software domain, observability, enough components).

| Scenario | Version | Result | Date (EAT, UTC+3) | What failed, and what I changed |
|---|---|---|---|---|
| Zero cache (`bethelhem-zero-cache`) | 1.0.0 | Failed | 2026-12-08 ~23:00 | `symptom_not_observed` and `symptom_resolves_itself`: the fault started at 08:00, before the provider's format change at 09:40, so there was nothing to pin and the meter followed the new format. |
| Zero cache | 1.0.1 | **Admitted** | 2026-12-08, seen at 23:28 | Fault now starts right after the format-change beat. |
| Switches that don't pay (`bethelhem-stale-price-sheet`) | 1.0.0 | **Admitted** | 2026-12-08, seen at 23:42 | — |
| Frontier calls bounce (`bethelhem-old-key`) | 1.0.0 | Not run | — | Saved; same timing problem as Zero cache 1.0.0, so replaced before checking. |
| Frontier calls bounce | 1.0.1 | Failed | 2026-12-08 ~23:38 | `oracle_did_not_repair`: restart + re-drive did not clear the stale credential. |
| Frontier calls bounce | 1.0.2 | Failed | 2026-12-09 ~00:03 and 12:32 | `oracle_did_not_repair`: rollback + re-drive did not clear it either. Withdrawn; I could not find which action repairs this fault driver. |
| Old sessions fail (`bethelhem-effort-field`) | 1.0.0 | **Admitted** | 2026-12-09, seen at 11:04 | The page returned HTTP 504 (server timeout) twice while admission was queued; the result appeared after the queue cleared. |

Submitted on Sim Hours: attempt 1, 2026-12-09 12:34:35 EAT.

Admitted: **3** of 3 needed (Zero cache 1.0.1, Switches that don't pay 1.0.0, Old sessions fail 1.0.0). All six project checks are green.

## What admission taught me

- The engine compares each run with the same world without the fault. A fault that starts before its
  trigger exists produces no symptom, so the scenario fails even though the story is right.
- An answer key is only correct if the engine's own fix checks pass after the oracle's actions; a fix
  that sounds right (restart to reload a key) is not enough.
