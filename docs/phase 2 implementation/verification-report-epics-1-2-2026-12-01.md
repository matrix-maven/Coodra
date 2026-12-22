# Independent verification: Epic 1 and Epic 2, 1 December 2026

Latest recheck: [re-verification of fix commit 11bbebe](reverification-report-epics-1-2-11bbebe-2026-12-01.md). The original reproductions pass; two additional edge cases remain. The results below are the historical d10dd12 verification.

## Verdict

**The branch is not fully verified.** The documented unit suites, typechecks, MCP integration suite, and disposable-Postgres suites pass. Real Codex checkpointing and telemetry pass. All three pinned Claude context-limit controls pass against the scripted local API. Two additional checkpoint boundary probes reproduce behavior outside the claimed bypass/retry contract. Real-model Claude acceptance could not be repeated because the existing OAuth token is expired. Five committed evidence JSON files fail Biome formatting.

This is a report-only verification. No implementation fixes, push, merge, pull request, Jira changes, real plugin repair, or installed-daemon restart were performed. The pre-existing `.gitignore` and Epic 2 document edits remain local.

## Revision and evidence boundary

- Branch: `codex/cood-104-session-checkpoints`.
- Tested HEAD: `d10dd120212090b198b6cbc8c86fe6bfaae70a13`.
- `git ls-remote origin refs/heads/codex/cood-104-session-checkpoints` returned the same hash: **the verification guide is already pushed**. This differs from the handoff's statement that `d10dd12` was local only.
- `origin/main..HEAD` contains 30 commits: the guide plus the 29 implementation/history commits described in the guide.
- Prior acceptance reports were read as historical evidence; they were not counted as fresh passes.
- Full command logs and disposable runtime stores: `/private/tmp/cood-104-verification-dec01/` (temporary local artifacts, not committed).
- [Machine-readable results](evidence/verification-epics-1-2-2026-12-01.json) contain test totals, acceptance check results, and both boundary-probe outputs. They contain no login tokens.

## Reproduced findings

### F1 — P2: bounded snapshots hide new meaningful work after bypass

Location: `apps/mcp-server/src/lib/checkpoint.ts:249`, `:319`, `:483`.

`planStopCheckpoint` tests meaningful work across the whole Run, but `issueSnapshot` freezes only the first 200 uncovered events. `resolveAttempt` then decides whether the work is new by looking only at that bounded membership. When 200 earlier non-mutating events precede a successful mutation, the requested snapshot contains **zero** successful mutations. After two requests and a bypass, additional Stops keep selecting the same prefix. A newly observed successful mutation after the last request cannot start a new attempt because it is outside that prefix. All the work remains uncovered, and repeated Stops also create additional zero-request bypass rows.

Reproduction, against the rebuilt branch:

```sh
node 'docs/phase 2 implementation/evidence/verification-bounded-budget-probe-2026-12-01.mjs'
```

The probe uses a migrated in-memory SQLite database. It inserts 200 non-mutating Bash receipts and a successful Write, runs six Stop decisions, then inserts another successful Write whose observation time is after the earlier requests. Observed result: `request 1`, `request 2`, `bypass`, then `none: bypassed`; **after the new mutation: `none: bypassed`**, with 202 events uncovered. This goes beyond the documented 200-event limit: automatic attempts cannot respond to new work until the earlier prefix is explicitly covered.

Suggested correction: derive attempt novelty from the full uncovered meaningful-work set, independently of the bounded authoring snapshot; define how new attempts advance beyond a bypassed prefix. Add this sequence as a regression test.

### F2 — P2: an explicit bypass before the first request is ignored by the next Stop

Location: `apps/mcp-server/src/lib/checkpoint.ts:310`, `:350`; the tool invokes it at `apps/mcp-server/src/tools/checkpoint-snapshot/handler.ts:82`.

A snapshot frozen by PreCompact or issued manually has no `attempt_id` until a continuation request occurs. Explicit `bypass` marks it abandoned but does not assign an attempt. The next Stop excludes the bypassed row from `resolveAttempt`, creates another snapshot for identical evidence, and requests checkpoint authoring again without new meaningful work. The user has an explicit `issue` action for resuming; automatic Stop does not honor the prior skip in this case.

```sh
node 'docs/phase 2 implementation/evidence/verification-manual-bypass-probe-2026-12-01.mjs'
```

Observed: bypassed row with `attempts: 0`, `attempt_id: null`; next Stop returns `request`, attempt 1, for the unchanged evidence. Suggested correction: include zero-request explicit bypasses when deciding whether this evidence was abandoned, while preserving explicit resumption and new-work behavior.

### F3 — P3: the diagnostics harness can claim an interruption it did not perform

Location: `scripts/acceptance/checkpoint-diagnostics/run.py:104–112`.

`killedAfterRequest` is unconditionally set to `True`, including when Claude exits before a checkpoint request. This occurred in both authentication-failed runs: there was no Write or checkpoint, yet the report declared `killedAfterRequest: true`. The final acceptance checks correctly failed, so this did not create a whole-matrix false pass, but the intermediate evidence flag is inaccurate. Record whether the signal was actually sent after a request and assert that boundary before attempting recovery.

### F4 — P3: five committed evidence files fail the repository formatter

`pnpm exec biome check` across the 144 changed TypeScript/JavaScript/JSON files (excluding generated Drizzle artifacts) reports 5 errors and 24 warnings. All five errors are formatting errors in:

- `evidence/epic-1-cood-132-delegation-task-switch-2026-11-30.json`
- `evidence/epic-1-cood-133-team-sync-checkpoint-2026-11-30.json`
- `evidence/epic-1-cood-134-codex-checkpoint-2026-12-01.json`
- `evidence/epic-2-cood-117-checkpoint-diagnostics-2026-11-30.json`
- `evidence/epic-2-cood-124-default-telemetry-2026-11-30.json`

Paths above are relative to this report's directory. Warnings concern non-null assertions; this report does not treat every warning as newly introduced. Evidence formatting is a check failure, not a runtime defect.

## Build and automated verification

Rebuilt `shared`, `db`, `lifecycle`, `mcp-server`, and `sync-daemon` in guide order. Also rebuilt CLI TypeScript and its bundled executable before repeating its binary integration tests, since those tests must exercise current output. All builds passed. Dependencies were already installed; no dependency update was needed.

| Package | Unit tests | Integration tests | Typecheck |
| --- | ---: | ---: | --- |
| shared | 469 passed | — | Passed |
| db | 178 passed | 97 passed | Passed |
| lifecycle | 65 passed | — | Passed |
| CLI | 683 passed | 110 passed, **1 failed**, 11 skipped | Passed |
| MCP server | 377 passed | 457 passed | Passed |
| web-v2 | 93 passed | — | Passed |
| sync-daemon | 16 passed | 18 passed | Passed |

Total: **2,563 tests passed, 1 failed, 11 skipped**. The two boundary probes are separate reproductions, outside these suite counts.

- Unit commands: `pnpm --filter @coodra/<package> test:unit`; integration commands use `test:integration`; typechecks use `typecheck`.
- Database integration used newly created disposable databases `coodra_verify_dec01_db` and `coodra_verify_dec01_sync` in the existing `coodra-pg-test` container on port 55432. Database and sync suites used different databases because they truncate tables.
- `pnpm --filter @coodra/db check:migration-lock`: passed (8 preserve blocks).
- `git diff --check`: passed for the existing working-tree changes.
- Initial sandboxed MCP integration failed localhost `listen EPERM` cases. Repeating with localhost access passed all 457 tests; those initial failures are environment restrictions, not product regressions.
- CLI integration reproduced exactly the guide's known uninstall failure, both before and after rebuilding: `Fixture 5`, `packages/cli/__tests__/integration/uninstall.test.ts:431`, expected `merged`, received `unchanged` for a daemon step. The guide calls this pre-existing. This verification confirms the failure but did not independently run `origin/main` to establish its origin.

## Acceptance reruns

Pinned executables: Claude Code **2.1.330** (desktop-bundled executable) and Codex CLI **0.171.0-alpha.13.2**. Claude used a scratch `CLAUDE_CONFIG_DIR`; Codex used a scratch `CODEX_HOME` with a copied sign-in and the documented ephemeral/hook-trust overrides. Stores, hook generation and model projects were temporary. No real configuration files were edited to repair authentication.

| Script/case | Fresh result | Interpretation |
| --- | --- | --- |
| `claude-context-recovery`, checkpoint `request` | All 9 checks passed | Real pinned host accepted injected context-limit error, froze before summary, restored recovery note, and boundedly bypassed ignored requests |
| Same, checkpoint `off` | All 7 checks passed | Recovery succeeded without checkpoint requests or the old compaction block |
| Same, deliberately blocking test hook | All 6 checks passed | Control reproduced failure without PostCompact/summary; demonstrates why restoring the blocker is unsafe |
| `codex-checkpoint` | **All 10 checks passed** | Real `apply_patch`, Stop continuation, covered snapshot/manifest, completed Run with `ended_at` from detached worker, no timeout-clamp warning |
| `telemetry-default-install`, optional Codex | Both Codex checks passed | Real Codex exit 0; exported events received and stayed unattributed without a registered Run |
| Same, Claude sessions | **Blocked by expired OAuth token** | Receiver did capture hook/connection health events, attribution checks and content-key exclusion passed; model sessions exited with HTTP 401. This cannot validate successful Claude work or receiver-down noninterference |
| `checkpoint-diagnostics` | **Blocked by expired OAuth token** | No covered/bypassed/interrupted model workflow occurred. Initial attempt without supplied login also failed authentication |
| `delegation-task-switch` | **Blocked by expired OAuth token** | No task writes or delegated checkpoint were produced; historical evidence is not a fresh pass |
| `team-sync-checkpoint` | **Blocked by expired OAuth token** | No checkpoint was produced. It also failed its queue-drain check; empty snapshot sets matching each other are not evidence of checkpoint sync. The independent 18-test Postgres sync suite passed |

The scripted API cases exercise the real host with synthetic responses and a deliberately injected error. They do not establish natural provider overflow, real model quality, or new successful Claude inference.

Codex live snapshot: `ckpt_f548dc4f-ba58-4080-b149-f5b598299cb0`; pack: `cp_b665d051-4a6a-4bef-95e7-ab7009d4edff`. The generated report and local DB show `apply_patch: succeeded`, `status: covered`, and the Run completed after detached SessionEnd. Author metadata correctly remains `transport_only` with `runId: null`, as documented.

## Story-by-story verdict

“Verified with caveats” below means the named automated/source boundary was checked, while the limitation stays explicit. It does not promote an old live report to a new runtime observation.

| Story | Verdict | Evidence and limits |
| --- | --- | --- |
| COOD-126 | Verified with caveats | Checkpoint integration cases pass; current main-agent Claude live repeat blocked by authentication |
| COOD-127 | Verified with caveats | Capture/shared/evidence and binding fixtures pass; new A–B–A live repeat blocked |
| COOD-128 | **Not verified: reproduced defects** | Existing tests pass, but F1 and F2 contradict claimed new-work/bypass behavior |
| COOD-129 | Verified with caveats | Scripted native context-recovery on/off/control pass; fresh real-model interruption/recovery blocked; F2 affects a zero-request compaction snapshot bypass |
| COOD-130 | Verified with caveats | `decision-provenance.test.ts` and local query tests pass; team authority extension remains open |
| COOD-131 | Verified with caveats | All three pinned scripted context-limit cases passed; natural overflow/usefulness comparison remains open |
| COOD-132 | Verified with caveats | Binding/author tests pass; A–B–A and delegation were not freshly established live; distinct child identity limitation remains |
| COOD-133 | Verified with caveats | Local ownership tests and all 18 Postgres sync tests pass; real-model sync demonstration and real Clerk identity not verified |
| COOD-134 | Verified with caveats | All 10 real Codex acceptance checks pass; documented compaction/desktop/HTTP/delegation limits remain |
| COOD-119 | Verified | Database migrations, outbox/storage/retention/privacy fixtures pass; all 97 database integration tests run with Postgres |
| COOD-120 | Verified with caveats | Claude telemetry fixtures pass and current hook/connection exports were received; successful real-model usage capture blocked |
| COOD-121 | Verified with caveats | Codex telemetry fixtures and fresh unregistered export pass; desktop coverage remains bounded by documented evidence |
| COOD-122 | Verified with caveats | Reconciliation and web telemetry tests pass; populated pages were not viewed in a browser |
| COOD-123 | Verified | Telemetry CLI configuration/status tests pass |
| COOD-117 | Verified with caveats | Diagnostic query and panel tests pass; fresh model-based covered/bypass/recovery diagnostics not verified |
| COOD-124 | Verified with caveats | Installer/ownership/opt-out/uninstall unit cases pass; scratch installer ran and Codex export worked; full Claude success/receiver-down case blocked |
| COOD-118 | Verified with caveats | Historical coverage matrix reviewed as observations; untested harness cells remain unknown |
| COOD-116, COOD-135 | Documented as open | Installed desktop hook retest and Epic 3 authority work remain outside a completed-branch claim |

## Follow-up

1. Correct F1 and F2 with targeted regression tests, then repeat the package checks and boundary probes.
2. Correct the diagnostics evidence flag and format the five evidence JSON files.
3. Renew Claude authentication outside these isolated tests, then rerun `checkpoint-diagnostics`, `delegation-task-switch`, `team-sync-checkpoint`, and the Claude portions of `telemetry-default-install`.
4. Track the documented uninstall test failure separately. This report does not infer branch causation from it.

No Epic is marked complete by this verification.
