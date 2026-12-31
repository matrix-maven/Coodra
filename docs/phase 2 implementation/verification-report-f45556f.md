# Verification of f45556f — Epic 1 Revision 12

## Verdict

**The reported R1 and R2 fixes are verified in their original reproduction sequences. One related P2 attempt-budget defect remains.** An additional reminder behavior is recorded below without treating it as a request-loop failure.

Tested branch: `codex/cood-104-session-checkpoints`. Exact commit: `f45556f4072871ad4dfb48a6c0ba3bdce513f1fd`. The working-tree implementation matched this commit. The pre-existing `.gitignore` and Epic 2 documentation edits were preserved. This pass changes no implementation or test code and performs no push, merge, PR or Jira action.

The [verification guide](verification-guide-epics-1-2.md) defined the boundaries. The previous [11bbebe report](reverification-report-epics-1-2-11bbebe-2026-12-01.md) supplied the reproduction cases. All build steps in the guide passed before checking the compiled coordinator. Newly executed command logs and scratch-only probes are under `/private/tmp/cood-104-verify-f45556f/`. [Structured results](evidence/verification-f45556f.json) preserve outcomes and relevant rows without credentials.

## Confirmed fixes

| Case | Result on rebuilt f45556f |
| --- | --- |
| R1: issue A, issue a superset B, bypass B, then Stop | Quiet. Both snapshots are bypassed; A does not revive the abandoned work. |
| R1 reverse bypass order | The new integration regression passes; Stop stays quiet. A partially overlapping snapshot can still produce a recovery reminder, described below. |
| R2: 201 mutations, first request, then a new mutation beyond the old bound | The new mutation is included in a different snapshot; the new attempt receives requests 1 and 2 before bypass. Its counter is separate from the earlier row. |
| Original F1: 200 non-mutating receipts before a Write | Snapshot includes proven mutation; new meaningful work after bypass starts a request. |
| Original F2: explicit bypass before any automatic request | Next Stop stays quiet. |
| Explicit resume/save control | Explicit `issue`, persisted pack readback and acknowledgement succeed; Stop is quiet after coverage; a subsequent new Write opens request 1. |

All four checked-in reproduction scripts were rerun. The two new integration cases from f45556f also passed in the full suite. The explicit resume control used a real `context_packs` row and `acknowledgeSnapshot`, rather than manually relabelling coverage.

## R3 — P2: covering an older snapshot refunds a spent request within an active attempt

**Location:** `apps/mcp-server/src/lib/checkpoint.ts:389` (`resolveAttempt`). It selects only `status != 'covered'` rows before summing the attempt's requests at line 405. `recordContinuationRequest` then accepts the undercount at line 422.

This is a related existing issue exposed by expanded verification, not a claim that f45556f introduced this query.

Reproduction in a migrated in-memory SQLite database:

1. A successful Write is observed at time 100000. Stop at 200000 creates snapshot A and spends request 1.
2. A non-mutating Bash receipt is observed at 210000. Stop at 300000 creates overlapping snapshot B and spends request 2 of the **same attempt**. No new meaningful work was observed after the first request.
3. Save and acknowledge a valid Context Pack for A. This succeeds through `acknowledgeSnapshot` with A's exact evidence digest and persisted manifest. B remains open.
4. Deliver another successful Write whose preserved observation time is 150000, before either Stop request. It is a late receipt, not new work after the request boundary.
5. Stop at 400000 creates a third snapshot and returns **request 2 again**. All three rows have the same `attempt_id`; their `attempts` values sum to **3**.

A's spent request disappeared from the sum when A became covered, leaving B's request as the only counted one. A third request was then allowed under the unchanged attempt ID. This contradicts the two-request limit and the rule that late evidence must not renew that budget.

The scratch reproducer is `/private/tmp/cood-104-verify-f45556f/covered-attempt-budget.mjs`. Run it after rebuilding:

```sh
node /private/tmp/cood-104-verify-f45556f/covered-attempt-budget.mjs
```

Expected output includes `first.attempt: 1`, `second.attempt: 2`, `oldSnapshotCovered: true`, and `afterLateArrival: { action: "request", attempt: 2 }`. The structured report includes all three rows and their common attempt ID. The result was also asserted by checking total requests equals three and the set of attempt IDs has size one.

**Suggested correction:** preserve spent requests for the lifetime of an attempt, independently of whether individual snapshots later become covered. If coverage is intended to end an attempt, establish a new attempt identity explicitly rather than silently refunding requests under the old one. Add the overlapping-save plus late-delivery sequence as a regression case.

## Additional observation: partial overlap can retain a recovery reminder

Sequence: issue A for a Write; add a non-mutating Bash receipt and issue B; bypass A. Stop correctly returns `none`. B remains `issued` because it is not wholly contained in A. `pendingCheckpointNote` still reports two uncovered events, including the bypassed Write, because it subtracts covered IDs but does not apply abandonment to reminder membership (`checkpoint.ts:671`).

This pass does **not** classify that as another automatic-request defect: the bypass is honored by Stop, and the remaining Bash receipt is still uncovered. It means the R1 fix should not be described as making every reminder disappear in both bypass orders. The outcome is captured by the scratch `bypass-reminder.mjs` and its structured result.

## Fresh checks

| Package | Unit tests | Typecheck |
| --- | ---: | --- |
| shared | 469 passed | Passed |
| db | 178 passed | Passed |
| lifecycle | 65 passed | Passed |
| CLI | 683 passed | Passed |
| MCP server | 377 passed | Passed |
| web-v2 | 93 passed | Passed |
| sync-daemon | 16 passed | Passed |

- Full MCP integration: **461 passed, 54 files**. This includes checkpoint coverage, ownership, provenance and Codex checkpoint integration cases.
- Total freshly executed suite tests: **2,342 passed**. No test failure in these suites. The independent R3 probe is a separate reproduced contract failure.
- Shared, db, lifecycle, MCP-server and sync-daemon builds: passed.
- Biome over 145 changed applicable source/test/evidence files, excluding generated Drizzle artifacts: exit 0, 24 warning-level diagnostics.
- Migration-lock check: passed, 8 preserve blocks.
- `git diff --check`: passed before adding these report artifacts.

The database/Postgres and sync integration suites, CLI integration and live Codex/model acceptance were not repeated in this focused revision check. Their prior results remain historical: the CLI uninstall Fixture 5 failure is not freshly resolved or re-established here.

The three pinned native Claude context-recovery controls were attempted, but none executed: the guide's Claude Code **2.1.330** executable no longer exists. The currently available desktop-bundled binary reports **2.1.358**. The harness explicitly requires 2.1.330, so substituting the available version would not reproduce the declared pin. This is a validation limitation, not a checkpoint runtime failure. No current claim about Claude login validity is made.

## Effect on story verification

- **COOD-128:** original R1/R2 sequences verified; still needs R3 fixed before an unqualified two-request-budget claim.
- **COOD-127/129/130:** relevant evidence, recovery and provenance integration cases pass; this does not extend live host coverage.
- **COOD-132/133/134:** current local binding, ownership and Codex fixtures pass; delegation, real team login and live harness results retain the guide's documented limitations.
- **Epic 2 / COOD-117–124:** unit/rendering/telemetry fixtures in the repeated suites pass; no fresh populated-browser or real-model telemetry demonstration is claimed.
- **COOD-116, COOD-118 unknown harness cells, COOD-131 natural overflow/usefulness work, and COOD-135:** remain documented open boundaries, not failures found in this commit.

No implementation fixes were applied during verification.
