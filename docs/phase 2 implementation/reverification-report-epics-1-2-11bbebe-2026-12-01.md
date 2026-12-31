# Re-verification of 11bbebe, 1 December 2026

## Verdict

**The original F1 and F2 reproducers pass, F3 is corrected, and F4's formatting errors are gone. Two related checkpoint edge cases still fail.** These are fresh findings against `11bbebe`, not repetitions of the original failure sequences. COOD-128 still needs correction before an unqualified verification claim.

This report follows [the first independent verification](verification-report-epics-1-2-2026-12-01.md). No implementation files were edited, no changes were committed or pushed, and the pre-existing `.gitignore` and Epic 2 document edits were preserved. All new artifacts are documentation and in-memory reproducer scripts.

Tested branch: `codex/cood-104-session-checkpoints`, HEAD `11bbebe` (`fix(memory): checkpoint requests after bypass and bounded snapshots (verification F1-F4)`). The shared, database, lifecycle, MCP-server and sync-daemon builds passed before running the probes. Logs and isolated acceptance stores are at `/private/tmp/cood-104-reverification-dec01/`.

## Original findings

| Finding | Fresh result |
| --- | --- |
| F1: 200 non-mutating events hide a later mutation | Original assertion-bearing probe passes. The snapshot now includes the Write; a new mutation after bypass starts request 1; quiet Stops no longer create additional bypass rows. A different bounded-snapshot sequence still fails below. |
| F2: bypass before the first automatic request is ignored | Original assertion-bearing probe passes. Next Stop is quiet with one bypassed row. The new integration test also exercises PreCompact and explicit resumption. An older overlapping open snapshot still defeats the bypass below. |
| F3: `killedAfterRequest` hard-coded true | Fixed in source and verified with an early-exit child stub: `killedAfterRequest` is false, and the new acceptance check is false. The harness exits unsuccessfully as expected for this control; it does not claim an interruption. This was a reporting-control check without model inference. |
| F4: evidence formatting errors | Biome exits 0 across all 145 changed applicable files, excluding generated Drizzle files. The 24 warning-level non-null assertions remain; the five errors are gone. |

## Remaining findings

### R1 — P2: an older open snapshot reopens a later explicit bypass

Location: `apps/mcp-server/src/lib/checkpoint.ts:241` (`abandonedIds`), especially the unconditional subtraction of all open memberships at line 250.

The new helper says evidence is reopened when an explicit issue occurs **after** abandonment. It does not inspect ordering: every open snapshot, including one issued **before** the bypassed snapshot, removes matching IDs from the abandoned set.

Reproduction using a migrated in-memory database:

1. Insert a successful Write and issue snapshot A.
2. Insert a non-mutating Bash event and issue snapshot B, containing A's evidence plus the Bash event.
3. Explicitly bypass B; A remains open.
4. Call Stop without adding any further work.

Observed: Stop returns `request`, attempt 1, reusing **A**. The newer explicit bypass did not prevent an automatic request. This is a normal overlapping-snapshot history, possible when a snapshot was frozen and a later snapshot was issued before authoring finished.

```sh
node 'docs/phase 2 implementation/evidence/reverification-overlapping-bypass-2026-12-01.mjs'
```

Required correction: distinguish a subsequent explicit reopen from an older surviving open snapshot, or retire superseded open memberships when the later snapshot is bypassed. Preserve explicit resumption and new-work behavior.

### R2 — P2: new work outside a full mutation snapshot reuses old request counters

Location: `apps/mcp-server/src/lib/checkpoint.ts:290`, `:295`, `:366`, `:396`.

Novelty now considers the full candidate set, but the issued snapshot can still be the same bounded snapshot. When `resolveAttempt` detects new work, it returns `used: 0` and the existing snapshot ID as the new attempt ID. `recordContinuationRequest` increments that row's accumulated counter rather than separating the new attempt's counter. The next Stop sees the accumulated count and bypasses early.

Reproduction:

1. Insert 201 successful Writes and make the first Stop request. The snapshot includes the oldest 200 mutations.
2. Before retry/exhaustion, insert another successful Write observed after that request.
3. Make another Stop request. The new mutation remains outside the selected 200, so the exact same snapshot is reused. The reported attempt is **1**, but the row's accumulated `attempts` becomes **2**.
4. Make the next Stop. It returns **bypass**, instead of the reported new attempt receiving request 2. A subsequent Stop also bypasses the omitted mutations without another authoring request.

The probe records `afterNewWork.containsNew: false`, the same snapshot ID for both “request 1” responses, and two request increments on that single row. No new work is added between the last two Stops.

```sh
node 'docs/phase 2 implementation/evidence/reverification-new-work-outside-bound-2026-12-01.mjs'
```

Required correction: keep the automatic attempt's identity/counter independent of a reused bounded snapshot, or issue a snapshot containing the new mutation with correctly separated counters. Test new work arriving **before** the previous attempt exhausts as well as after bypass.

## Checks repeated

| Package | Unit tests | Integration tests | Typecheck |
| --- | ---: | ---: | --- |
| shared | 469 passed | — | Passed |
| db | 178 passed | 97 passed | Passed |
| lifecycle | 65 passed | — | Passed |
| CLI | 683 passed | 110 passed, 1 failed, 11 skipped | Passed |
| MCP server | 377 passed | **459 passed** | Passed |
| web-v2 | 93 passed | — | Passed |
| sync-daemon | 16 passed | 18 passed | Passed |

**2,565 tests passed, 1 failed, 11 skipped**, plus the independent probes and acceptance controls. The known CLI uninstall “Fixture 5” failure remains (`expected merged, received unchanged`). It matches the earlier run and the guide; its origin is not reassessed here.

- All seven typechecks passed.
- Migration-lock verification passed (8 preserve blocks).
- All three pinned Claude 2.1.330 scripted context-limit cases passed: checkpoint request, checkpoint off, and the deliberately blocking control. These exercise native host behavior against a local scripted API, not natural provider overflow or model quality.
- The real Codex acceptance was repeated on Codex CLI 0.171.0-alpha.13.2 against scratch stores and hooks: **10/10 checks passed**, including covered checkpoint, matching manifest, successful apply_patch evidence, and detached SessionEnd completion.
- The existing Claude login expiry was checked read-only and is **still expired**. Real-model Claude diagnostics, delegation, team-sync demonstration, and successful-work telemetry remain unverified in this recheck. The early-exit diagnostics control above does not substitute for them.
- Database and sync integration reused only the two disposable verification databases from the earlier run.
- Copied temporary Codex authentication was removed after the acceptance process finished.

## Evidence

[Machine-readable results](evidence/reverification-epics-1-2-11bbebe-2026-12-01.json) include the original probes, both new failure sequences, suite outcomes, reporting-control result, native scripted context checks and real Codex acceptance checks. Both new scripts only open in-memory databases. Rebuild the workspace dependencies and MCP server before repeating them.

The earlier report remains a historical record. This recheck supersedes its F1–F4 status only to the extent stated above; it does not close the remaining story or harness limitations.
