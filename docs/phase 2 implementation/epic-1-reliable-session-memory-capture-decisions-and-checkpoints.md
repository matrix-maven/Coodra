# Epic 1: Reliable session memory — capture, Decisions and checkpoints

Implementation reference for [COOD-104](https://matrixmaven.atlassian.net/browse/COOD-104).

## Current state at a glance (30 December 2026)

Branch `codex/cood-104-session-checkpoints`, pushed to `origin` for review, not merged, released or deployed. Epic 1 is **not complete**: the items under "Waiting on other epics or on you" below remain.

| Area | Status |
| --- | --- |
| Privacy-gated capture, durable acceptance, bounded evidence reads | Implemented; live on Claude Code 2.1.330 (Revisions 3, 6) |
| Server-issued snapshots, identity-based coverage, exact-pack readback | Implemented; live save/readback for Write and Edit (Revisions 3, 6) |
| Opt-in Stop request, bounded retries, explicit bypass, resume | Implemented; live continuation, exhaustion and bypass (Revisions 3, 6, 8). Two boundary defects found by independent verification fixed in Revision 11, two more found on recheck fixed in Revision 12, one more in Revision 13 |
| Interruption recovery | Live: kill before save and next-session recovery (Revisions 3, 8); kill after save before acknowledgement (Revision 6) |
| Compaction | Claude `PreCompact` never blocks; manual (Revision 3), automatic (Revision 6) and injected context-limit error recovery (Revision 7) observed. Natural provider overflow not observed |
| Delegated authoring | Live: a `general-purpose` subagent authored a covered checkpoint (Revision 8). Coodra's author field records the session Run; the child is identified by native telemetry `agent_id` and hooks |
| Author identity | Server-stamped from the transport binding; native hooks now bind a stdio transport to its session Run, so authors are known without `get_run_id` (Revision 8) |
| Source-time Work Pack attribution | Live A → B → A switch kept each Write's binding and the pack linked exactly the frozen tasks (Revision 8) |
| Decision provenance (Epic 3 minimum) | Local contract (Revision 5); authority/version lifecycle is Epic 3 |
| Upgrade of existing installs | Earlier Coodra-generated `hooks.json` now refreshes on add/upgrade; doctor flags stale installed hooks (Revision 8). This machine's installed 0.5.14 plugin is stale until `coodra agent repair claude` |
| Capture/checkpoint diagnostics | Run page panel and read model (Epic 2 COOD-117, live-verified) |
| Team mode and team sync | Checkpoint tools and coordinator run in team mode on the local store; snapshots and cited packs sync to Postgres (Revision 9). Runtime with a real Clerk team session not yet shown |
| Codex checkpoints | Implemented; live on Codex CLI 0.171.0-alpha.13.2: `apply_patch` proof, Stop request, covered save (Revision 10). Codex compaction, desktop app and HTTP-daemon hook path not observed live |

Waiting on other epics or on you:

- **COOD-131** usefulness comparison needs the Epic 5 / COOD-108 baseline. Natural provider overflow is unobserved (only an injected context-limit error was).
- **COOD-135** consumes Epic 3's COOD-106 authority contract.
- **COOD-133** remaining: a runtime run with a real Clerk team login (`coodra login`), Checkpoint diagnostics read from a Postgres-backed (team-hosted) web, and team Decision provenance (Epic 3 owns the authority contract).
- **COOD-134** remaining: Codex compaction and the Codex desktop app, the HTTP-daemon hook path live, checkpoint author identity for Codex (recorded as transport-only), and whether Coodra's Codex plugin should pre-approve its own MCP tools (Codex asks before every MCP call).
- **COOD-116** (Epic 2) desktop hook retest needs a session in your installed desktop app after `coodra agent repair claude`.

Enabling it (local solo only): `"checkpoint": { "stop": "request" }` in `.coodra/config.json` plus current plugin hooks (`coodra agent add claude`, or `coodra agent repair claude` on an older install). To disable, remove the key or set `"off"`; the old Claude compaction blocker does not come back.

## Jira delivery breakdown — 23 November 2026

[COOD-104](https://matrixmaven.atlassian.net/browse/COOD-104) is **In Progress**, per the user's confirmed instruction. Created and read back ten child Stories: five scoped local implementation stories are Done; five acceptance/parity follow-ups are To Do. A Done child does not imply full Epic 1 acceptance, deployment, or cross-harness parity.

| Story | Outcome | Status |
| --- | --- | --- |
| [COOD-126](https://matrixmaven.atlassian.net/browse/COOD-126) | Prove main-agent checkpoint capture on pinned Claude Code | Done |
| [COOD-127](https://matrixmaven.atlassian.net/browse/COOD-127) | Capture and read privacy-gated evidence with source task bindings locally | Done |
| [COOD-128](https://matrixmaven.atlassian.net/browse/COOD-128) | Persist validated Stop checkpoints with bounded retries locally | Done |
| [COOD-129](https://matrixmaven.atlassian.net/browse/COOD-129) | Recover incomplete checkpoints and keep Claude compaction nonblocking | Done |
| [COOD-130](https://matrixmaven.atlassian.net/browse/COOD-130) | Preserve reported Decision provenance without invented endorsement locally | Done |
| [COOD-131](https://matrixmaven.atlassian.net/browse/COOD-131) | Complete remaining pinned Claude Code checkpoint acceptance cases | To Do |
| [COOD-132](https://matrixmaven.atlassian.net/browse/COOD-132) | Verify delegated checkpoint authors and source task attribution live | To Do |
| [COOD-133](https://matrixmaven.atlassian.net/browse/COOD-133) | Support team/Postgres checkpoints and safe memory synchronization | To Do |
| [COOD-134](https://matrixmaven.atlassian.net/browse/COOD-134) | Implement and verify Codex checkpoint compatibility | To Do |
| [COOD-135](https://matrixmaven.atlassian.net/browse/COOD-135) | Validate faithful Decision capture under existing permissions end to end | To Do |

Each story preserves acceptance boundaries and evidence/unknowns. COOD-106 retains full Decision authority/version lifecycle, human web/cloud views and Work Pack specification reconciliation; COOD-135 consumes that contract without duplicating ownership. COOD-117's observability work remains separate. No assignee, sprint or release date was set. Jira descriptions retain the original planning snapshot below a current delivery overview.

## Revision 1 — capture and evidence-read foundation, 23 November 2026

Implemented locally on `codex/cood-104-session-checkpoints` after the first boundary below was presented. This is the independent capture/read prerequisite; **Stop checkpoint coordination, server-issued coverage snapshots, checkpoint saves/recovery and pinned live harness validation are not implemented by this increment.** No installed runtime was changed.

- Claude Code `tool_response`, error results and `stop_hook_active` now have explicit normalized fields. Structured Write create/update results can report success; explicit errors report failure; arbitrary post events, shell output and policy allow remain unknown execution outcomes. This mapping is documentation/fixture-backed, not pinned live verification. [Claude Code hook reference](https://code.claude.com/docs/en/hooks), consulted 23 November 2026, documents that PostToolUse may include failed responses; do not assume the hook name proves success.
- Native lifecycle inputs now pass through a bounded capture gate before the Run-event outbox. Results are omitted by default and require project opt-in. Known sensitive keys/token/credential patterns are redacted; private/external paths and configured tool/path exclusions omit input and output content. Invalid capture settings omit content. Native pre-tool policy evaluation still receives its original input, while its durable audit snapshot receives the gated input, so the second audit path does not bypass the tested exclusions.
- New v1 evidence envelopes preserve source Run/session, native tool-use ID, observed child identity, receipt-time observation, execution uncertainty and omission/truncation states. Work Pack source-time membership is explicitly unknown; the current Run pointer is not copied into history. Decisions, binding-history stamping and cross-task retrieval transitions remain pending.
- The real Run recorder returns durable outbox acceptance or explicit enqueue rejection. A failed worker kick cannot reverse acceptance. Existing injected recorders returning void remain compatible and do not acquire a false acceptance claim. Acceptance is not destination persistence; a paired sync enqueue can fail after local audit enqueue, so rejection means the full enqueue was not confirmed, not proof no local job exists.
- Distinct missing-ID receipts no longer collapse into the same `no-turn` Run-event row. Stable native tool IDs still deduplicate. Overlength event keys are hashed instead of prefix-truncated; source native IDs remain in the envelope. Missing native IDs do not establish redelivery identity. Hashed legacy-style keys may be not-comparable in telemetry reconciliation; do not synthesize an operation match.
- New local-solo `read_run_evidence` takes `projectSlug`, **`sourceRunId`**, optional exact `eventIds` and a bounded `limit`. It returns privacy-processed v1 evidence, queue pending/dead counts, missing IDs, omitted records and bounded-window limitations. Default 20/max 50 events, 16 KiB per returned input/result and 64 KiB total event content. It rejects project mismatch and unsupported team/storage modes, excludes legacy unreviewed payloads, and never advances checkpoint progress. The separate sourceRunId input avoids the generic registry's runId audit path attributing an author's read to the historical source Run.

Project configuration, under `.coodra/config.json`:

```json
{
  "capture": {
    "toolResults": true,
    "excludeTools": ["Bash"],
    "excludePaths": ["private", "client-data"],
    "maxBytes": 16384
  }
}
```

Only the `capture` portion is shown; preserve the existing project configuration. Results remain off when this field is absent. Excluded paths are lexical project-relative paths/prefixes, not glob patterns or a verified symlink/content-classification system. Pattern redaction is not a universal secret detector. The new gate covers native lifecycle evidence and its paired native policy audit snapshot; it does not retroactively sanitize old data or establish the final privacy contract for explicit Decision/Context Pack writes, arbitrary direct MCP calls, mirrors, diffs or team publication. The old hooks-bridge capture path is not migrated here. No real project config was enabled in this pass.

Validation results and pending cases are recorded below. No Epic 1 completion claim, automatic Decision authority change or Codex checkpoint parity is implied.

## Revision 2 — server-issued snapshots and validated checkpoint coverage, 23 November 2026

Local source and synthetic SQLite fixtures only; nothing pushed, deployed or run against a live harness. **Still not implemented:** Stop continuation/fallback coordinator, the PreCompact nudge migration, next-session recovery workflow, source-time Work Pack binding history, Decision provenance contract, Postgres/team parity, and every pinned live Claude Code case. No `claude` executable was on this shell's PATH, so no host behavior was observed.

Gap review of Revision 1 against the five stories: story 2 (capture/read) is largely done; stories 1, 3, 4 and 5 were open. This revision delivers the data/validation half of story 3 so the live Stop work has a tested contract to drive.

- **New table `checkpoint_snapshots`** (SQLite 0046, Postgres 0047; cascades with the source Run; cleared by project delete). One row freezes the ids plus content fingerprints of the uncovered evidence the server chose, a digest over that membership, omissions at issue time (queue pending/dead, remaining uncovered beyond the 200-event bound, invalid envelopes), a predecessor link, a bounded `attempts` counter, and the validated pack id/content digest once covered. Statuses: `issued`, `covered`, `bypassed`.
- **Coverage is by evidence identity, not time.** Uncovered = privacy-reviewed v1 evidence ids not in any `covered` snapshot. A late event with an old timestamp therefore stays uncovered. Content-free lifecycle markers (`Stop`, `SessionStart`, `SessionEnd`, `PreCompact`, `UserPromptSubmit`, `Notification`) are excluded so repeated Stops cannot self-trigger a checkpoint. `meaningful` is true only for a proven-successful `Write`/`Edit`/`MultiEdit`/`NotebookEdit` post-tool result; shell, failed and read-only activity is not classified as mutation. Recorded Decisions are not yet a trigger input.
- **New local-solo tool `checkpoint_snapshot`** (`status` read-only, `issue`, `bypass`). Re-issuing with unchanged evidence returns the same open snapshot, so a new Stop cannot mint a fresh retry budget. `recordContinuationRequest` bounds requests per snapshot (initial + one retry) for the future Stop coordinator. `bypass` requires a reason and never counts as coverage.
- **`save_context_pack` accepts `meta.checkpoint { snapshotId, evidenceDigest }`.** After the store write it reads the exact persisted row back and acknowledges only if: the snapshot is open, source Run and project match, the persisted `meta` names this snapshot id and digest, and every frozen event still has its frozen fingerprint. The response carries `checkpoint: { covered, reason?, coveredEvents?, packContentDigest? }`; a pack is saved even when coverage is refused (a bad citation never loses a recap). An idempotent content hit whose persisted meta lacks this snapshot is refused (`manifest_mismatch`), so identical prose for a distinct snapshot cannot reuse old coverage. A crash between persistence and acknowledgement recovers with the same pack id and no duplicate.
- **Checkpoint saves no longer complete the Run.** Ordinary saves keep the existing `markRunCompleted` behavior.
- `read_context_pack` round-trips `meta.checkpoint` on exact-ID reads.

Fixtures: 7 new integration cases (frozen coverage + exact-ID round trip + active Run; late older-timestamp evidence and identical-prose reuse; stable snapshot reuse and bounded requests; failed/shell/read-only not meaningful and bypass stays uncovered; unknown/tampered/wrong-digest citations; crash-before-acknowledgement recovery; ordinary save still completes). Results: db unit 178, db integration 82 (15 skipped, Postgres), MCP unit 373, MCP integration 406+7, shared/MCP/CLI typechecks and Biome passed.

### Revision 2 addendum — opt-in Stop coordinator (synthetic fixtures only)

`.coodra/config.json` `checkpoint: { "stop": "request" }` (default and any invalid value: `off`, which leaves Stop unchanged). On a normal Claude Code `Stop` for a local solo Run with uncovered, proven-successful mutation evidence, the lifecycle handler issues or reuses the stable snapshot, counts one continuation request against it, and returns the existing `decision: "block"` + `reason` shape; the reason carries the snapshot id/digest and the read/save steps. It never waits on inference. The host's `stop_hook_active` flag is deliberately **not** trusted; the per-snapshot budget (initial + one retry) is the bound. On exhaustion the snapshot is explicitly `bypassed`, the Stop is allowed, the evidence stays uncovered, and Stops over the same membership are not re-requested; new meaningful work changes the membership and starts a fresh attempt. Read-only/failed/shell-only activity, repeated Stops, and checkpoint-tool calls (self-calls, not evidence) request nothing. A checkpoint save leaves the Run in progress.

**Not proven:** that Claude Code actually continues after this reply, that the main agent then authors and saves the checkpoint, and delegation to a subagent. The reply shape is documentation/source-derived. Live pinned validation is required before enabling this on a real project; PreCompact coordination remains unmigrated and independent of this setting, so the old nudge and this request are not yet owned by one coordinator.

### Revision 2 addendum — attempt identity, nonblocking compaction and recovery (synthetic fixtures only)

Following the Codex review of the Stop coordinator:

- **Retry identity fixed.** The request budget belongs to an *attempt* (`attempt_id`, `last_request_at` on the snapshot). A snapshot continues the previous attempt unless it contains a proven-successful mutation whose hook receipt time is **after** the previous request. Read-only events, the author's own reads, and a late-delivered mutation (older receipt time) therefore cannot renew the budget; the budget is summed across the attempt's snapshots and exhaustion bypasses them all. Authoring/read/save tool calls are self-calls and produce no evidence. Receipt time is the hook-adaptation time, not a verified source execution time.
- **Claude Code PreCompact is nonblocking.** The old "Decisions exist but no pack" veto no longer runs for `claude_code` (other harnesses keep it, untouched and unverified here). With `checkpoint.stop: "request"`, PreCompact only freezes the pending snapshot so it remains discoverable; it never requires authoring. Rationale: blocking compaction during context-limit recovery fails the request and `trigger: auto` cannot distinguish that case. This is a **default behavior change for Claude Code**, applied even when `checkpoint.stop` is `off`, where PreCompact now does nothing.
- **Recovery surfacing.** With the setting on, SessionStart (including `source: compact`) injects a note listing up to three Runs with an open snapshot (newest per Run), the exact tools to finish it, and a warning not to treat it as covered until `checkpoint.covered` is true. It disappears once covered. Bypassed snapshots are not in reminders but stay uncovered, are listed by `checkpoint_snapshot` `status` (`bypassed`), and are explicitly resumable with a new `issue` (chained by predecessor). Post-compaction delivery: the first `UserPromptSubmit` after `PostCompact` re-emits the same note through the existing generation re-emission path (fixture-tested); the real host event order is not yet observed.

Not yet done: the pinned live matrix, delegation/separate author identity, source-time Work Pack attribution, Decision provenance, Postgres parity, and non-Claude hosts. Whether Claude Code honors SessionStart context after compaction is documentation-derived, not observed.

Known limits: snapshot authoring identity (`author_run_id`) records the saving Run, so a distinct delegated-author identity is not yet separated from the source; the 200-event bound leaves the remainder uncovered for a later snapshot; fingerprints cover the stored privacy-processed row, not any external content; coverage means evidence was presented and referenced, not understood. Next: Stop coordinator behind an opt-in project setting driven by the pinned live matrix, PreCompact coordination, recovery surfacing at SessionStart, then source-time binding and Decision provenance.

## Revision 3 — pinned live Claude Code matrix, 23 November 2026

**Live observations only, and only for the configuration below.** Synthetic-fixture results above are not repeated here. Raw run files (stream-json, hook payload log, isolated database) were kept in the session scratchpad and are not committed.

### Pinned configuration

| Item | Value |
| --- | --- |
| Host | Claude Code **2.1.330**, the executable bundled with the Claude desktop app (`~/Library/Application Support/Claude/claude-code/2.1.330/…/claude.app/Contents/MacOS/claude`). `/opt/homebrew/bin/claude` does not exist on this machine. |
| Launch mode | `claude -p` (non-interactive), `--setting-sources project`, `--strict-mcp-config`, `--permission-mode acceptEdits`, `--allowedTools "mcp__coodra__*"`, `--output-format stream-json --verbose --include-hook-events`, model `claude-sonnet-5-5`, one session per run (`--resume` where stated) |
| Coodra | Repository HEAD `cb1c190` plus the uncommitted fixes listed under "Defects found live"; `apps/mcp-server/dist` rebuilt from source before the runs (the previous `dist` was a stale August build) |
| MCP transport | stdio, one server process per Claude session (as the shipped plugin does), isolated `COODRA_HOME`, fresh SQLite database, `COODRA_MODE=solo` |
| Hooks | Project-scoped `mcp_tool` hooks copied from the installed plugin 0.5.14 hook template, server renamed to the isolated one, **plus** `tool_response.type` / `tool_response.filePath` placeholders (see defect 1). A raw-stdin `command` hook logged every payload for ground truth. |
| Project | Throwaway git repository with `.coodra/config.json` `{ "projectSlug": "live-matrix", "checkpoint": { "stop": "request" } }` |

An HTTP-transport daemon was tried first and abandoned: the daemon binds a single MCP session, so only the first Claude run could initialize and later runs reported `MCP server 'coodra' not connected`. That is a property of the HTTP daemon's single-transport design, not of the checkpoint code; the shipped plugin uses stdio.

### Results

| Case | Observed live | Verdict |
| --- | --- | --- |
| Meaningful work, normal Stop (`Write`) | Stop returned `decision: block` with the checkpoint reason; the host **continued** the same turn; the main agent called `checkpoint_snapshot`, `read_run_evidence`, `save_context_pack`; the response reported `checkpoint.covered: true`. Independent DB readback: snapshot `covered`, pack `meta.checkpoint` carries the snapshot id and evidence digest, Run still `in_progress`. | Passed (main-agent fallback only) |
| Same, with `Edit` | Initially quiet (defect 2). After the fix: block, continuation, covered pack, Run active. | Passed after fix |
| No new meaningful work | Read-only/brief sessions and the Stop after a covered save returned a plain allow; no request or pack. | Passed |
| Interruption before save | The `claude` process was killed immediately after the block. Snapshot stayed `issued`, attempts 1, no pack, Run `in_progress`. | Passed |
| Recovery in a new session | A fresh session received the interrupted-Run note through `UserPromptSubmit` additional context; when asked, it issued, read, saved and got `covered: true`. The saving session was a different Run from the source. | Passed; see author identity limit |
| Retry exhaustion | An agent told to ignore the hook was asked twice, then allowed to stop. Snapshot `bypassed`, attempts 2, no pack, no loop. | Passed |
| Manual compaction (`/compact` on a resumed session) | Real event order: `PreCompact` (trigger `manual`) → `SessionStart` (source `compact`) → `PostCompact`. Compaction was **not blocked**. The `SessionStart(compact)` response carried the pending-checkpoint note, and the first prompt afterwards received it again through `UserPromptSubmit`. The agent was then asked to stop, hit request 2 of 2 (the interrupted attempt's budget carried over), and saved a covered checkpoint. | Passed for manual compaction |

### Defects found live (fixed, with regression tests)

1. **The shipped plugin hook template dropped `tool_response`.** Every live `PostToolUse` was stored with `executionStatus: unknown`, so the Stop coordinator could never see a proven mutation and would have stayed silent in real use while every synthetic test passed. The template now forwards only `tool_response.type` and `tool_response.filePath` (not the full response; `Edit`'s `structuredPatch` contains file content). **Existing installations need the updated plugin hooks** before the setting does anything.
2. **`Edit` was never recognised as a successful mutation.** The real `Edit` response is `{filePath, oldString, newString, structuredPatch, …}` with no `type`. The adapter now accepts a `PostToolUse` `Edit` response that names the file (failures arrive as `PostToolUseFailure`) and rejects empty or unresolved-placeholder paths. `MultiEdit` and `NotebookEdit` response shapes were not observed and stay `unknown`.
3. **Stop raced the evidence outbox.** A Stop arriving soon after a `PostToolUse` saw only persisted rows, found nothing meaningful and allowed the stop (reproduced once, then fixed). Stop now waits, bounded at 3 s, for this Run's queued evidence to drain; on timeout it logs a warning and the evidence stays uncovered for a later snapshot.
4. **A superseded open snapshot kept nagging.** After an interruption plus a resumed session, a later snapshot covered a superset of an older open one, yet the older one still produced recovery notes. Notes and `status.openSnapshot` now count only evidence not yet covered by identity. The older row stays `issued` in the table; it is not relabelled.
5. Two boot integration tests asserted 26 tools against a stale build; the rebuilt binary exposes 28 (`read_run_evidence`, `checkpoint_snapshot`).

### Not observed, so not claimed

- **Automatic and error-recovery compaction.** Only `trigger: manual` was observed. `trigger: auto` ordering and behaviour near the context limit are unverified.
- **Interactive (TUI) sessions.** All runs were `-p`. In `-p`, `mcp_tool` hooks are **not available** for the first `SessionStart` (`no MCP client context`) on startup and resume; they were available for `SessionStart(source=compact)`. Recovery therefore relied on `UserPromptSubmit` here. Whether interactive startup delivers the `SessionStart` note is unverified.
- **Delegation.** Only the main-agent fallback was exercised. No subagent authoring, no distinct author identity: `author_run_id` equals the source Run even when a different session saved the pack.
- **Late-arriving old-timestamp evidence, concurrent authors, and `MultiEdit`/`NotebookEdit`/shell mutations** were covered by fixtures only.
- **Other harnesses, Postgres/team mode, and any model other than `claude-sonnet-5-5`.** One model and one run per case; no repetition statistics. The Stop-race defect was intermittent, so the other cases passing once does not rule out timing issues.
- Coverage means evidence was presented and referenced. These runs did not judge the quality of the authored packs.

## Initial assessment on 23 November 2026 (before coding)

Initial source assessment and first implementation boundary, preserved as the pre-change baseline. The six live checkpoint acceptance cases remain pending; Revision 1 above is the implementation delta.

Requirements read: `docs/new design/phase-2-epics.md` (Epic 1), `phase-2-prd.md`, revision 6 of `engineering-governance-prd.md` (particularly §§6.4–6.7), `phase-2-architecture.md` (D1, task association and Epic 3 authority), and `jira-epic-index.md`. COOD-104 was read through Jira; `parent = COOD-104 ORDER BY key` returned no children, with pagination complete. No Jira issues or comments were written.

Starting revision: `aa3333f`, branch `cood-124-neutral-telemetry-routing`. Created local branch `codex/cood-104-session-checkpoints` from that revision. It inherits the existing telemetry implementation; no Epic 1 commit is added to the telemetry branch. Existing `.gitignore` and Epic 2 reference modifications, and untracked `.agents/`, `.codegraph/`, `.codex/`, `.coodra/`, `docs/new design/` and `promo-video/` were preserved. Nothing was staged, committed, pushed or redeployed.

CodeGraph was used before source discovery/reads. The repository has no root `AGENTS.md`; the supplied CodeGraph instructions apply. Project context was retrieved through the Coodra context skill and existing MCP reads. The returned Run used the MCP transport's session identity; this is not evidence of native desktop-hook association for this chat.

## First implementation boundary

Prove one local, pinned **Claude Code CLI Stop checkpoint**, using permitted fixture work and isolated project/COODRA_HOME. Pin the actual executable version, plugin version/revision, launch mode and configuration in the result before claiming support. No executable was found on this shell's PATH or at the two checked locations (`~/.local/bin/claude`, `/opt/homebrew/bin/claude`); no version was selected or live Claude session launched in this pass. Earlier Epic 2 validation on Claude Code 2.1.325 is historical telemetry evidence, not a checkpoint compatibility pin.

The slice runs end to end:

1. Capture a successful fixture Write/Edit, its available result/status and source identity through the existing adapter → lifecycle handler → privacy gate → durable Run-event outbox → canonical store. Keep execution result separate from policy permission. Failed and uncertain outcomes remain available evidence without being asserted as successful mutations. Initial automatic mutation detection is limited to proven tool results; arbitrary shell commands and commits are not classified from names alone. Explicit investigation checkpoints remain possible.
2. At normal Stop, inspect meaningful **uncovered** evidence. Freeze a bounded, server-issued evidence snapshot. Return a supported continuation request promptly; never wait on inference inside a hook. Demonstrate whether the pinned host actually continues. A reason string or denial-shaped response alone is not enforcement evidence.
3. The active harness authors the checkpoint. Test supported delegation separately; if unavailable, use an explicitly configured and tested main-agent fallback within the same authorized session. Do not assume a hook can launch a subagent. The author receives only the permitted snapshot, preserves missing results, findings, failed attempts, verification and unfinished work, and keeps candidate choices labelled.
4. Save through `save_context_pack`, including a validated snapshot reference and distinct source/author identities. Read the exact persisted pack by ID, validate evidence membership and content identity, then acknowledge that snapshot. A pack's existence, Run completion, hook return, delivered instruction or HTTP 200 does not satisfy this step.
5. New work during authoring, delayed accepted writes and late events remain uncovered. The next authorized session can find interrupted attempts and finish or explicitly bypass them. No authoring is promised after session exit.

This is a feasibility/implementation slice across the existing capture/save/read seams, not a claim that all five Epic 1 story outcomes ship. Stop is turn completion; the slice must not close an active Run merely because it saved a checkpoint. Compaction is a separately observed case and cannot inherit a successful Stop result.

## Source-inspected baseline and required changes (before Revision 1)

Paths below are repository-relative. These are source observations, with the limited test evidence listed separately.

| Seam | Existing behavior | Change needed for the slice |
| --- | --- | --- |
| `packages/shared/src/hooks/payloads/claude-code.ts`; `hooks/adapters/claude-code.ts`; `hooks/event.ts` | Payload parsing tolerates extra fields. Adapter maps Stop to `turn_end`, SessionEnd to `session_end`; normalized schema has input, selected errors and child-agent metadata but no general tool result. Adapter timestamps at adaptation time. | Prove actual fixture payloads; map allowed result/status and occurrence/source identity. Do not infer payload availability from permissive parsing or treat receipt time as source execution time. |
| `apps/mcp-server/src/tools/lifecycle-event/handler.ts` | Resolves a Run through `get_run_id` using native session ID, agent type and verified project cwd. Records inputs and policy verdict/reason. Own Coodra/Graphify calls are suppressed. No semantic Stop coordinator was found. `idempotencyFor` uses `no-turn` when no tool ID exists. | Preserve source identity and legitimate repeated occurrences; avoid collapsing Stop attempts or missing-ID events. Keep capture/save work from recursively triggering capture while preserving sibling engineering activity. |
| `apps/mcp-server/src/lib/run-recorder.ts` | Serializes `{input, output, decision, reason}` into `RunEventPayloadV1`, with run-scoped row ID. Enqueues via `scheduleAuditWriteWithSync`; catches/logs enqueue exceptions and resolves without an acceptance result. | Return inspectable durable acceptance/rejection. Privacy and byte/tool/path limits must run before serialization into pending jobs. Do not infer accepted evidence from a successful handler response. |
| `packages/cli/src/lib/outbox/{types,dispatcher}.ts` | Existing audit worker/queues, retry/dead-letter contract and destination conflict handling; supports pre-resolved Run and session lookup. Run-event payload lacks explicit source-time Work Pack attribution. | Reuse this machinery, carrying source-time attribution in the accepted payload. Snapshot accounting must include pending/dead evidence and distinguish accepted from destination-persisted records. Prove crash/replay behavior; no production replay. |
| `query-run-history/{schema,handler}.ts` | Returns Run metadata/title/status/issue/PR, not event inputs/results or diffs. `runId` is attribution-only. Title join still assumes one pack in its comment, despite multiple-pack storage. | Provide a bounded authorized evidence read surface; do not use this tool as a raw-output reader or as proof of an exact latest checkpoint. Scope any history-query correction separately unless required by recovery. |
| `save-context-pack/schema.ts`; `lib/context-pack.ts` | Strict tool meta accepts decisionIds, affectedFiles, testStatus and openTodos. Store supports multiple packs, exact title/content retry matching and upgrading the most recent `bridge_auto` row. Retry matching does not compare meta. | Extend validated schemas/types and all read paths together. Snapshot/attempt identity must distinguish separate occurrences with identical prose. Do not attach a new coverage claim to an old content-only idempotent hit. Preserve ordinary save behavior. |
| `save-context-pack/handler.ts` | Authenticates team writes; resolves project from Run; explicit primary/additional Work Pack links; a primary slug can rebind the Run. Calls `markRunCompleted` after every pack save. | Checkpoint save must preserve an active Run and source-work associations rather than rebinding from the author session. Make retries recover safely after partial link/ack failure. Keep normal explicit-save compatibility deliberate. |
| `read-context-pack/handler.ts` | Exact pack-ID read exists; meta parser returns only its known fields. Run-ID lookup has no ordering and selects one pack. Attached Decisions are selected by Run, not exact checkpoint coverage. | Read by exact pack ID for validation. Round-trip coverage/provenance explicitly; do not treat all Run Decisions as covered or ordered/latest by default. |
| `apps/sync-daemon/src/lib/dispatch.ts::syncContextPacks` | Copies content/source/meta/owner into Postgres using conflict-do-nothing on pack ID; inspected insert omits current Work Pack/kind/importance fields. | Adding JSON meta locally is insufficient proof of sync. Verify snapshot references, explicit links and source identity propagation. A previously synced bridge-auto row will not be updated by this insert; do not anchor immutable validated coverage to that mutable content without a content digest/version check. Team checkpoint parity remains unverified. |
| `packages/lifecycle/src/finalize-run-on-session-end.ts`; `auto-context-pack.ts` | Awaited diff/bookkeeping; marks Run completed before fallback; SQLite digest skips if any pack already exists. Fallback is labelled `bridge_auto`. | Preserve the labelled deterministic floor. A prior explicit pack must not erase the fact that later evidence is uncovered. SessionEnd stays bounded and separate from semantic-checkpoint completion. |
| Lifecycle PreCompact and `packages/db/src/runs-admin.ts` nudge contract | Handler requests one denial if Decisions exist and no pack exists, then records attempted nudge. Claude output shaping includes a PreCompact block-shaped response. | Observe actual host response independently of source comments. One coordinator must own Stop/compaction policy before enabling a replacement, avoiding competing nudges. Never require a successful summary to allow error-recovery compaction. |
| `packages/shared/src/hooks/adapters/codex.ts` | Shared normalized phases and tool-ID precedence exist; general output is not passed through. Source supports more phases than some older schema comments describe. | Keep additive shared contracts backward-compatible. Codex telemetry/CLI results from Epic 2 do not establish desktop hooks, Stop continuation, delegation or checkpoint parity. |

## Coverage contract to implement

The exact schema is still to be selected after payload/Stop feasibility. Required invariants constrain that choice:

- Server-issued snapshot identity binds project, source Run/session, explicit bounded evidence IDs/content fingerprints, exclusions/omissions and any predecessor checkpoint. An agent-supplied timestamp/cursor is not accepted as proof.
- Freeze source Work Pack association and binding provenance per evidence item/range at acceptance, not outbox drain or summarizer-save time. Unknown legacy/unbound associations stay unknown. Preserve deliberate multi-task evidence or split the pack; never infer historical membership from the current Run pointer.
- Inspect existing binding writes/event history before adding a history type. Source inspection of save-context-pack and link-run-to-issue shows mutable Run updates; it has not established complete durable binding history. Cross-task A → B → A, concurrent changes and late writes must be tested. Epic 4's current-pointer membership query transition must be coordinated before claiming end-to-end task isolation.
- Snapshot validation distinguishes available evidence, deliberate omission, truncation, unavailable output, accepted pending writes and failed/dead capture. A snapshot may describe a partial observed window honestly; it must not mark pending/unknown evidence as covered.
- Validate exact persisted pack ID, source, content digest and manifest before acknowledging progress. The existing bridge-auto upgrade means a pack ID alone is not an immutable content identity.
- Retry identity binds source snapshot/attempt. A crash after pack persistence but before acknowledgement recovers the same save; a new occurrence with identical narrative is not that retry. Concurrent authors must not overwrite a newer acknowledgement.
- Recompute uncovered membership using evidence identities, including late arrivals with old source timestamps. A high-water timestamp alone skips such arrivals. Retention must leave explicit gaps rather than imply complete coverage after evidence removal.
- Record invocation and result separately: continuation requested/observed, delegation configured/observed/unavailable, fallback selected, save pending/failed/persisted, coverage validated/partial, explicit bypass/retry exhaustion. These names are conceptual states, not shipped fields.
- Limit continuation retries per stable authoring attempt (candidate: initial request plus one retry); on exhaustion leave inspectable incomplete/bypassed state. Honor native recursion guards only after proving their payload/behavior. A new Stop event must not reset the retry budget indefinitely.

Server validation establishes which permitted evidence was presented and referenced. It does not establish semantic completeness or that every fact was understood; Epic 5 owns those assessments.

## Minimum Epic 3 provenance boundary

`record_decision/schema.ts` currently carries description, rationale, optional alternatives/context/impact/confidence/reversibility, supersession IDs and Work Pack slugs. It has no structural proposal/agreement/delegation or source-version field. The handler deduplicates by Run plus description and stamps current Run Work Pack plus explicit extra links; retries can therefore add current-binding links to an existing Decision. This is insufficient for faithful checkpoint-discovered candidates and needs a safe transition rather than an assumption that existing links solve historical association.

Before checkpoint candidates enter that path, coordinate a versioned minimum contract preserving:

| Concept | Minimum evidence |
| --- | --- |
| Permission to record | Existing permission/preference and its scope/source, when actually available; unknown otherwise |
| Choice status and maker | User-agreed, delegated agent choice, proposal/candidate or unknown, represented without implying endorsement |
| Exact content | Stable Decision content version/digest to which agreement/delegation evidence applies |
| Agreement/delegation | Attributable source reference/version and delegated scope; absent evidence remains absent |
| Capture attribution | Source Run/session/agent and event references, separate author/recorder identity and source-time Work Pack links |

The project workflow policy requires Decision logging; that requirement is not evidence that the user agreed to every captured choice. No dedicated scoped automatic-recording preference was established from the inspected project config and capture schemas. Preference discovery/integration remains pending; do not install a duplicate consent mechanism or infer that no existing preference exists anywhere.

Until the structural contract is safely supported through record/read/sync, keep discovered choices labelled as candidates/proposals in the Context Pack. Preserve existing explicit user agreement without asking again. This boundary does not authorize governance UI, automatic ratification, scope changes, policy activation or Jira publication.

## Acceptance evidence to collect

Live status per case is in the 'Current state at a glance' section and the Revision 3 section; cases not marked passed there remain **pending**. Revision 1 has synthetic capture/read/privacy/failure tests only; those do not close this matrix. Use an isolated fixture, permitted payloads and exact DB/pack-ID readback. Preserve redacted evidence/version/configuration with each result; synthetic fixtures and live observations must be identified separately.

| Case | Required observation |
| --- | --- |
| Meaningful work, normal Stop | Successful fixture action → accepted/destination-persisted evidence → observed continuation → supported delegation or configured main-agent fallback → exact persisted pack → validated manifest. Active Run stays active. |
| No new meaningful work | Read-only/brief reply and repeated Stop do not create redundant requests/packs; explicit investigation capture still works. Capture-tool activity alone cannot self-trigger. |
| Existing checkpoint, later work | Later mutation remains uncovered until a new snapshot is saved. Identical prose for a distinct snapshot does not reuse old coverage. |
| Late/pending evidence | Delay a queued post-result; save another snapshot; deliver an older-source-time event afterwards. Both remain discoverably pending/uncovered, then can be covered without skipping or duplication. |
| Failed save/unavailable delegation | Inject unavailable delegation, rejected enqueue, temporary save failure and retry exhaustion. Exercise configured fallback; bounded retries and failure/bypass stay inspectable, with no false coverage advance. |
| Interruption/recovery | Interrupt before save, after DB save before acknowledgement, and without Stop/SessionEnd. Next authorized session finds source evidence and exact prior attempt; does not duplicate the saved pack or reattribute source work. No background inference. |
| Compaction near limit | Observe manual and automatic/error-recovery behavior on the pinned host. Confirm unsupported response handling and full-context conditions safely allow compaction; no recursive or competing nudge. Stop success is not compaction proof. |
| Task association and identity | A → B → A, delayed drain, shared artifact and unbound evidence preserve source membership. Child source and author identities stay distinct; unresolved parent linkage stays unknown. Coordinate retrieval membership checks with Epic 4. |
| Privacy and scope | Excluded paths/tools and sensitive fixture fields never enter pending jobs, canonical storage, logs, mirrors, sync or author inputs. Byte bounds and unavailable/truncated results remain visible without leaking omitted content. Reject cross-project/Run snapshot references. |
| Store/read/sync compatibility | Ordinary explicit packs and deterministic fallback remain usable; metadata survives exact-ID reads. Verify bridge-auto upgrade and partial sync/retry behavior separately. SQLite fixture success does not prove Postgres/team support. |

## Baseline checks performed

23 November 2026, existing code, before any Epic 1 runtime changes:

| Command (from the named package directory) | Result |
| --- | --- |
| `packages/lifecycle`: `pnpm exec vitest run __tests__/unit/finalize-run-on-session-end.test.ts __tests__/unit/auto-context-pack.test.ts` | 13 tests passed, 2 files |
| `apps/mcp-server`: `pnpm exec vitest run --config vitest.integration.config.ts __tests__/integration/lib/run-recorder.test.ts __tests__/integration/tools/save-context-pack.test.ts` | 28 tests passed, 2 files |

Some lifecycle fixtures use the default packs root; the sandbox denied their mirror writes under `~/.coodra/packs`, and tests passed through the existing nonfatal filesystem-error path. These results verify the existing tested behavior, not a live installed runtime, new privacy gate, validated coverage, recovery or compaction. No production jobs were replayed and no other sessions were stopped.

## Relationship to Epic 2

Use `epic-2-capture-verification-telemetry-and-cost-evidence.md` for the telemetry implementation and the handoff for deployment observations. Neutral receiver endpoints and reported live Codex desktop-to-Run association do not prove native desktop hooks or checkpoint persistence. Unknown telemetry sessions stay unattributed. COOD-125's pre-upgrade stdio/dead-letter cause remains a supported hypothesis, not a proven root cause.

COOD-117 consumes Epic 1 attempt/snapshot/persisted-result evidence for observability. This slice supplies that contract; it does not duplicate telemetry collection or build its dashboard. Native telemetry is supplementary and its absence must not block a permitted checkpoint. No new model service, vector store, unattended worker or production deployment is included.

## Next implementation step

See "Current state at a glance" at the top: it lists what remains and what each remaining item waits on. Do not mark Epic 1 complete from baseline tests, a saved recap or a passing live matrix alone.

## Revision 1 verification

23 November 2026, local source and isolated SQLite fixtures:

| Check | Result |
| --- | --- |
| Shared unit suite (`packages/shared`: `pnpm exec vitest run`) | 463 passed, 31 files; includes 6 new capture tests |
| MCP unit suite (`apps/mcp-server`: `pnpm exec vitest run`) | 373 passed, 33 files |
| Related MCP integration selection (`--config vitest.integration.config.ts`, lifecycle-event, check-policy, lifecycle-evidence and run-recorder paths) | 107 passed, 17 files; includes 8 new lifecycle-evidence and 2 new recorder cases |
| Evidence suite after final reader sourceRunId/attribution change | 8 passed |
| Shared build; shared, MCP-server and CLI typechecks | Passed |
| Changed TypeScript files Biome; `git diff --check` | Passed (ordinary void-return mock compatibility is intentional) |

New fixtures cover structured/failed/missing/empty results; opt-in outputs; excluded paths/tools and invalid configuration; known secret redaction, Unicode byte/depth/array limits; source identity; queue acceptance versus destination readback; rejected enqueue; worker-kick failure; pending/dead evidence; project mismatch; unsupported team reads; exclusion of legacy raw data; exact-ID misses; independent Stop receipts; stable-ID redelivery and long-ID collisions. The reader does not log an author's read into the source Run. Existing lifecycle/compaction/session-finalizer regression tests passed, but their host behavior was not tested live. No production database or telemetry job replay was used.

## Revision 3 verification and evidence log

23 November 2026, after the Revision 3 fixes (now committed as `d872920`):

| Check | Result |
| --- | --- |
| MCP unit (`apps/mcp-server`, `pnpm exec vitest run`) | 373 passed, 33 files |
| MCP integration (`--config vitest.integration.config.ts`) | 416 passed, 51 files; the checkpoint suite has 17 cases, including 3 new ones (Stop waits for queued evidence, bounded wait, superseded snapshot) |
| Shared unit | 463 passed, 31 files (new Edit and placeholder cases) |
| CLI unit, `__tests__/unit/agents` | 82 passed (new template placeholder assertions) |
| Shared, MCP-server and CLI typechecks | Passed |
| Biome on touched files | Passed (pre-existing `noNonNullAssertion` findings elsewhere are not from this work) |

Live evidence (isolated database; synthetic fixture content only; raw stream-json and payload logs were kept in the session scratchpad and are not committed). IDs are from the isolated store:

| Case | Snapshot | Result | Pack |
| --- | --- | --- | --- |
| Write, normal Stop | `ckpt_db082baa-21b9-4093-85b7-ee8d861602df` | covered, 1 request | `cp_e7829323-6524-4851-b4aa-f6cad1243b89` |
| Edit, normal Stop (after fix) | `ckpt_daba3261-f8f9-4900-83e4-d3e1f9ab973d` | covered, 1 request | `cp_3450adb8-b2d8-407f-8902-8fd697bfd963` |
| Killed after block, recovered by a new session | `ckpt_f724f0a2-aeaf-4868-90fa-1bad13e06233` | issued, then covered | `cp_e60a24da-c9a1-4643-9fcf-574f844316e8` |
| Agent ignoring the hook | `ckpt_3dcb40bd-d57c-4052-ac9e-9305af3ce24c` | bypassed, 2 requests | none |
| Killed, then `/compact` on resume | `ckpt_568fe943-d135-436b-b3b7-c2d2a681ed66` | stays `issued` (superseded; no longer produces notes after the defect 4 fix) | none |
| Same session after compaction | `ckpt_46207700-5625-48f8-a824-ef9caedf9404` | covered; request 2 of 2 carried the interrupted attempt's budget | `cp_12b2f04d-3693-417d-a657-5d75b76dc1b7` |

Observed hook order for manual compaction on 2.1.330: `SessionStart(resume)`, `PreCompact(manual)`, `SessionStart(compact)`, `PostCompact`. In `-p`, `mcp_tool` hooks for `SessionStart(startup|resume)` reported `no MCP client context`; `SessionStart(compact)` and every other event worked.

### How the live matrix was run (to repeat it)

1. Rebuild: `pnpm --filter @coodra/shared build`, then `@coodra/db`, `@coodra/lifecycle`, `@coodra/mcp-server`. A stale `apps/mcp-server/dist` silently tests old code.
2. Throwaway git repo with `.coodra/config.json` `{ "projectSlug": "live-matrix", "checkpoint": { "stop": "request" } }`; the project registers itself on the first `get_run_id` because the slug matches.
3. `.claude/settings.json` in that repo: the plugin's `mcp_tool` hooks with the server renamed, plus `tool_response.type` and `tool_response.filePath` in `rawPayload`, plus a `command` hook per event that appends raw stdin to a log (ground truth for payloads).
4. `--mcp-config` file with a **stdio** server (`node apps/mcp-server/dist/index.js --transport stdio`) and env `COODRA_MODE=solo`, an isolated `COODRA_HOME`, `COODRA_MIGRATIONS_DIR=packages/db/drizzle`. Do not use the HTTP daemon: it accepts one MCP session per process.
5. Run `claude -p "<prompt>" --model claude-sonnet-5-5 --setting-sources project --strict-mcp-config --mcp-config <file> --permission-mode acceptEdits --allowedTools "mcp__coodra__*" --output-format stream-json --verbose --include-hook-events --max-budget-usd 1`. `--setting-sources project` keeps the user-level Coodra plugin and the real store out of the run.
6. Interruption: kill only the `claude` process you started, when the stream shows the Stop block. Avoid broad `pkill -f` patterns, since other Coodra servers may be running. Compaction: `--resume <session_id>` with prompt `/compact`.
7. Verify in the isolated SQLite (`checkpoint_snapshots`, `context_packs.meta`, `runs.status`), not from the agent's own report.

### Residual risks to carry forward

- One model, one run per case, non-interactive only. The Stop-versus-outbox race was intermittent, so other timing issues may remain.
- The 3-second Stop wait adds latency to a Stop with queued evidence (inside the 10-second hook timeout). If the outbox is wedged, Stop proceeds without that evidence.
- Existing plugin installations keep the old hook template until updated; the setting then appears to do nothing.
- A fully covered older open snapshot stays `issued` in the table by design; code that counts `issued` rows directly will overcount.


## Revision 4 — source identity and source-time Work Pack binding

23 November 2026, local solo SQLite implementation. No installed runtime, production store or exporter was changed.

- Checkpoint authors are server-stamped from the transport caller's existing Run binding, separately from the source Run. An unbound transport records a null author Run and explicit transport-only identity. The caller cannot supply author metadata. Exact persisted-pack readback supplies the acknowledgement and retry author; a different retry caller cannot replace it. A checkpoint save does not replace the transport's caller binding with its source Run. This is caller attribution, not proof of a distinct delegated child or parent relationship. Historical packs without author metadata remain unknown; legacy `author_run_id` values are not promoted to verified identity.
- `bind_work_pack` reads status or applies an explicit source task binding with a required prior binding ID and reason. Immutable revisions reuse `run_events`; the current `runs.work_pack_id` remains a pointer. Bindings support shared tasks and explicit unbound state, reject stale concurrent writes and replay retries without restoring an old pointer. No migration or unattended worker was added.
- Native pre-tool receipt captures the accepted binding. Post-tool evidence inherits that exact binding from canonical storage or the pending outbox, including delayed drain after rebinding. Missing/ambiguous pre evidence and historical raw pointers remain unknown. This establishes association at accepted pre-tool receipt, not an independently verified execution timestamp. Snapshots freeze these associations; checkpoint saves link only frozen source tasks and never rebind the source from the author's current task or a supplied slug.
- Ordinary explicit Context Pack task saves continue to establish a Run binding. Intentional shared bindings survive a same-primary save. A binding failure is reported as a warning after pack persistence.
- Decision association intent is frozen before the first insert and reused after retries/rebinding. Explicit additional task links remain intentional. Task- and issue-scoped Decision reads use explicit artifact links; current Run task/issue pointers cannot retrospectively move history. Legacy unlinked Decisions remain accessible by project/Run, with a limitation in task-scoped results. This does not implement Decision agreement, authority or the remaining Epic 3 provenance contract.

Verification: focused integration selection passed **89 tests across 5 files**; MCP unit suite passed **374 tests across 33 files**. New fixtures cover distinct source/author Runs and author-preserving retry, queued pre A followed by delayed post after binding B, A → B → A, shared/unbound bindings, stale concurrent bind and retry, immutable Decision links and issue retrieval after pointer changes, and unknown legacy evidence. Full MCP integration passed **422 tests across 51 files** (localhost-enabled isolated fixtures); shared unit passed **463 tests across 31 files**. Shared, MCP and CLI typechecks and MCP build passed. Changed TypeScript Biome and `git diff --check` passed. The first sandbox run blocked HTTP listeners; all HTTP/telemetry fixtures passed with localhost enabled.

Pending: live delegated child attribution, task-switch/recovery matrix on the pinned Claude host, automatic/error-recovery compaction and interactive sessions, Decision provenance, Postgres/team implementation and runtime validation, Codex parity, and store/read/sync upgrade/partial retry acceptance. Existing labelled deterministic fallback is preserved. An older pack or covered snapshot does not cover later evidence.


## Revision 5 — minimum Decision provenance capture/read contract

23 November 2026. This increment reuses the local SQLite Run event stream for an immutable `coodra__decision_provenance` intent, keyed to the existing Decision retry identity. No new store, migration, model call, worker or approval interaction is added. Structured writes explicitly reject team/Postgres rather than drop provenance; legacy calls retain their prior storage behavior there. Local provenance is not synchronized to cloud by this slice.

`record_decision.provenance` optionally reports:

- `selection`: `unknown`, `proposal`, `agent_choice` or `user_agreed`. Omitted provenance for a new local Decision records `unknown`; confidence is not authority.
- `evidence`: bounded source references. A `run_event` reference supplies exact `runId`/`eventId`; the recorder checks a persisted privacy-processed v1 envelope in the same project and stores its digest, without copying content. A `conversation` reference supplies opaque `sessionId`/`messageId` and is explicitly unverified; no transcript fetch is implied.
- `agreement`: existing `actorRef` and evidence references, required only when reporting `user_agreed`. The actor reference is caller-reported, not the authenticated recorder and not proof of who agreed. Do not ask the user for the same agreement again.
- `delegation`: the reported scope and evidence for an `agent_choice`, when known. Its absence stays unknown. Capture permission, delegation and agreement are separate; capture permission remains unknown here rather than inferred from recording permission.

The server stamps source Run/session independently from the transport-bound recorder. Provenance-aware Decision recording does not rebind the recorder transport to the source Run. Callers establish their own identity through `get_run_id`; two pull-attribution fixtures now use that explicit identity path rather than treating a source Decision write as recorder identity. Agreement and delegation are always marked **unverified**; validating an evidence reference proves identity, not semantic agreement. Caller-supplied verification fields are rejected. Policy denial still occurs before any provenance/Decision write; capture does not create grants or bypass native/action permissions.

A digest binds the record to the stored description, rationale, alternatives, context, impact, confidence and reversibility. The first intent survives interruption before content insertion. Retrying cannot replace the original recorder or upgrade unknown/proposed authority by supplying new agreement. Existing impact-merge behavior remains; a changed scope/content digest returns `content_changed`, so the original agreement is not presented as applying to new content. This detects drift, not a complete version-history/editor implementation.

Historical Decisions without provenance return `legacy_unknown` with their existing treatment preserved. They are neither automatically proposed nor assumed user-agreed. Malformed stored metadata is unavailable. `query_decisions`, `query_decisions_by_file` and `read_context_pack` expose the same provenance; SessionStart, prompt context and local policy-teaching text retain authority/verification qualifiers. Human web views and cloud consumers have not been migrated in this increment.

The `record_decision` supersession path rejects a proposal's replacement edge and rejects replacing a Decision with reported user agreement because this capture contract cannot independently establish replacement authority. It leaves a visible `provenance_conflict` and permits recording contradictory evidence/proposals without the edge. Ordinary non-superseding permitted choices add no approval step. Existing legacy supersession validation/cycle handling remains. This is a narrow protection on this MCP path, not a complete authority resolver or a new universal ratification state; attributable authorized correction/supersession/withdrawal is Epic 3 work.

Verification: **17 new local integration fixtures passed**, including agreement/delegation reports, unknowns, source/recorder separation across repeated calls, retry and interrupted intent, changed content/impact, historical treatment, missing/cross-project/raw references, source digest without content copies, metadata redaction before policy/audit, unsupported team writes, preventive denial, rejected spoofed verification, protected supersession, malformed provenance, query/pack/file readback and prompt qualifiers. MCP unit suite passed **374 tests across 33 files**; MCP typecheck and build passed. Final full MCP integration passed **439 tests across 52 files**, including the unchanged checkpoint regression matrix. Changed TypeScript Biome passed with three existing `noNonNullAssertion` warnings in file-query code; `git diff --check` passed. These are local fixtures, not live host or cloud verification.

Remaining Epic 3 contract work: independently correlated agreement/permission evidence where observable, authorized replacement resolution, explicit content versions and reasons, correction/withdrawal, Work Pack specification reconciliation/history, web inspection, cloud synchronization and Postgres/team parity. No existing human endorsement was inferred and no historical records were rewritten. Remaining Epic 1 live task/delegation, compaction and compatibility acceptance cases are unchanged.


## Revision 6 — expanded pinned Claude acceptance and plugin self-capture fix

24 November 2026. COOD-131 remains In Progress. Synthetic local solo SQLite tests used Claude Code **2.1.330**, `claude-sonnet-5-5`, rebuilt local artifacts and a throwaway project. No production deployment or external push. Sanitized IDs/checks are in [the evidence manifest](evidence/epic-1-cood-131-claude-2.1.330-2026-11-24.json); raw native transcripts and fault fixtures remain in `/tmp/cood-131-acceptance` and are not committed.

Observed and read back from storage:

- Successful Write → Stop continuation → snapshot/read/save → covered checkpoint. A later Edit created a separate covered snapshot/pack; a subsequent no-work Stop issued no request or pack. Existing pack presence was never treated as coverage of later work.
- One rejected save before persistence retried successfully. A separate fault committed the pack while a SQLite fixture rejected acknowledgement; interruption of only the owned native process and resume returned the exact original pack idempotently and acknowledged coverage, with one persisted pack.
- A delayed Write result was deliberately held in the durable queue. The first snapshot reported pending evidence. Releasing it produced a separate covered snapshot even though its source observation timestamp preceded the first request. No timestamp cursor skipped late evidence.
- Excluded private file content and a synthetic token were absent from canonical events, queue payloads, packs and exact mirrors after privacy processing. Raw native test logs intentionally retain synthetic fixture inputs and are not product privacy output.
- Rejected durable enqueue emitted `run_event_enqueue_failed` in server diagnostics and did not establish successful mutation coverage. The normalized native hook reply is not itself persistence proof.
- An actual interactive TUI session continued after Stop and persisted a covered three-event checkpoint. Launch SessionStart MCP availability remains a limitation; the prompt path captured the source session.
- Native automatic compaction fired PreCompact/PostCompact repeatedly without Coodra blocking it. The stress agent repeatedly reread ballast and its exact owned process was stopped; a separate resume then saved a checkpoint covering 18 events. This is partial automatic-compaction/recovery evidence, not uninterrupted stress completion or naturally observed provider context-limit recovery.

The actual plugin loader exposed a defect missed by bare-server projection tests: native tools use `mcp__plugin_coodra_coodra__*` and `mcp__plugin_coodra_graphify__*`. The generated matcher and lifecycle self-call guard now exclude these exact own prefixes, while unrelated plugin/server namespaces remain eligible. A native plugin rerun persisted a covered three-event snapshot with zero scoped own-tool source events. The server guard also protects stale broad matchers. Install/update is required to refresh generated hooks; this run used the local plugin loader and an isolated installer/cache, not an existing user installation upgrade.

Isolation correction: `COODRA_HOME` alone does not relocate Context Pack mirrors. The first four synthetic packs wrote mirrors under the default user mirror root. Their exact content was verified against the isolated database, checked for fixture secrets and moved to the scratch mirror directory. Subsequent server and native environments explicitly set **both** `COODRA_HOME` and `COODRA_CONTEXT_PACKS_ROOT`. Unrelated mirrors were untouched. Repeat the earlier recipe with both roots specified.

A one-fixture comparison through the existing `buildAutoSummary` preserved its deterministic label but omitted concrete file/value detail that the two agent recaps included. This was a pure counterfactual function evaluation, not a saved fallback, and does not satisfy a calibrated quality baseline or broad semantic accuracy claim. Hooks still never wait on a model; there is no unattended model worker.

Validation: MCP unit **374**, full integration **441**, CLI agents unit **82** passed; MCP/CLI typechecks and builds passed. Changed TypeScript formatting passed. Two new integration cases protect Claude/Codex scoped self-call handling; this is a regression fixture, not live Codex parity.

Pending COOD-131: natural API context-limit error recovery, calibrated recap/explicit-pack quality comparison, and existing-install upgrade/refresh acceptance. An attempted scripted localhost context-error control fixture has no verified outcome and is excluded from accepted evidence. Task/delegated-host attribution remains COOD-132; Postgres/team/sync COOD-133; live Codex COOD-134; capture permission acceptance COOD-135. Epic 3 authority/version work remains separate. Epic 1 stays In Progress.


## Revision 7 — reproducible context-error recovery and compaction races

30 November 2026, COOD-131 remains In Progress. The temporary Revision 6 harness was no longer available. Added the manually invoked [context-recovery fixture](../../scripts/acceptance/claude-context-recovery/README.md) and [sanitized evidence](evidence/epic-1-cood-131-context-error-recovery-2026-11-30.json). It runs the actual **Claude Code 2.1.330** host with current generated hooks projected to an isolated stdio server, synthetic project/database/mirror/config/installer roots, an allowlisted child environment and a localhost API with no upstream forwarding. `claude-sonnet-5-5` is the configured model ID, but all responses and usage are scripted: no real inference, billing, semantic-quality, delegation or natural provider-overflow claim. No production installation, deployment or push.

| Native error-recovery case | Observed result |
| --- | --- |
| Checkpoint requests on; Decision plus successful Write, no pack; injected context-limit HTTP 400 | `PreCompact(auto)` → summary requests → `SessionStart(compact)` → `PostCompact(auto)` → continued main request. Snapshot persisted with zero attempts before summary; recovery note reached the next main API request. Scripted author ignored it; exactly two Stop requests exhausted the shared budget and both superseded snapshots became bypassed, never covered. |
| Requests off, same Decision/no-pack error | Compaction/replay completed. No old nudge, checkpoint request or snapshot. Two trailing lifecycle receipts remained queued at process exit and are preserved in the report, not replayed. |
| Deliberately blocking test-only PreCompact command, alongside Coodra | Native request failed (exit 1), with no summary request or PostCompact. This control reproduces the veto hazard; it is not installed product behavior. |

The [official hook contract](https://code.claude.com/docs/en/hooks#precompact) distinguishes proactive compaction from recovery after an API context-limit error: vetoing the latter fails the request. The native fault-injection matrix now independently demonstrates this path on the pin. A naturally occurring provider overflow remains unverified. The old Decision/no-pack blocker must remain disabled for Claude regardless of the checkpoint setting; other harness behavior is unchanged.

Two observed gaps were reproduced by failing integration tests and fixed:

1. **Queued result before compaction.** A successful Write can still be in the outbox when PreCompact examines canonical events, so it previously froze nothing and delivered no recovery note. PreCompact now reuses the existing bounded persistence wait (up to three seconds within the ten-second hook timeout) before freezing. It never waits on inference or vetoes compaction on timeout. A diagnostic `checkpoint_compaction_evidence_still_pending` records an expired wait; undrained evidence stays eligible for later authorized checkpoint processing. This can add up to three seconds of latency to opted-in compaction. The timeout case is tested explicitly.
2. **Superseded frozen reminder after bypass.** Compaction's own receipts can expand the later Stop snapshot. Exhausting that attempt previously bypassed only requested snapshots, leaving the earlier zero-request snapshot and its recovery reminder open. Exhaustion now also bypasses an issued same-source snapshot only when all its exact event IDs belong to the exhausted attempt. Evidence outside that membership remains open. Bypass still contributes no validated coverage; attempt counts and history are preserved.

The final request-on source session is `f375c184-b68f-42c5-af00-202eedb41386`; its frozen snapshot `ckpt_0c59c8d3-0774-4740-8fe5-8e7bd5f9b8cb` is bypassed with zero attempts, alongside the later two-attempt snapshot recorded in the manifest. No Context Pack was saved in this control fixture. Do not interpret the scripted compaction summary or successful host exit as checkpoint coverage. Failed native pre-fix/intermediate evidence and initial harness mistakes are listed separately in the manifest; raw synthetic transcripts remain scratch-only.

Validation: **444 integration tests across 52 files**, **374 unit tests across 33 files**, MCP typecheck/build and changed-TypeScript Biome passed. Three new integration cases cover delayed persistence, bounded expiry and superseded-reminder exhaustion. The native on/off/block matrix passes its assertions. Startup SessionStart MCP unavailability and SessionEnd MCP disconnection remain visible limits; this work does not claim to resolve them.

Next COOD-131 item: checkpoint usefulness comparison against the Epic 5/COOD-108 baseline, followed by existing-install hook refresh/upgrade acceptance. Natural provider overflow is still separately unverified; all COOD-132–135 and Epic 3 authority/version boundaries from Revision 6 remain pending. Epic 1 stays In Progress.


## Revision 8 — delegated authoring, task attribution, recovery identity and upgrade refresh

30 November 2026, Claude Code 2.1.330 with real inference (`claude-sonnet-5-5`), isolated store, receiver, user home and Context Pack mirrors; reproducible harnesses under `scripts/acceptance/`. No production installation, deployment or push.

Defects found live and fixed (each with a regression test):

1. **Recovering author cited its own Run.** A new session finishing an interrupted checkpoint passed its own `runId` to `save_context_pack`; the server correctly refused the cross-Run citation, so nothing was covered. `checkpoint_snapshot` `saveWith` now carries `runId` (the source Run), and the Stop request and recovery note name it.
2. **Author identity was null without `get_run_id`.** A native lifecycle hook on a stdio transport (one agent session per connection) now binds that transport to the Run its hooks resolve, only when nothing is bound and never on shared HTTP transports.
3. **`get_run_id` without `agentSessionId` minted a second Run.** It keyed the Run on the transport id, so `bind_work_pack` landed on an orphan Run and the session's real Writes stayed unbound. When the transport is already bound to a Run in the same project, `get_run_id` now returns it.
4. **Upgrades kept stale hooks.** `coodra agent add` refused to overwrite an existing `hooks.json` without `--force`, and `coodra upgrade` does not re-wire agents, so upgraded users kept hooks that never forward `tool_response` and checkpoint requests never fired. A `hooks.json` whose every hook is an earlier Coodra `lifecycle_event` call is now refreshed; a file with any other hook still needs `--force`. Doctor check 28 reads the version Claude Code actually loads (`installed_plugins.json`) and reports stale hooks.

Live results:

| Harness | Case | Result |
| --- | --- | --- |
| `delegation-task-switch` | Agent binds `task-a`, writes, binds `task-b`, writes, binds `task-a`, writes; checkpoint saved | Each Write kept the binding accepted at its own pre-tool receipt (A, B, A); covered; pack linked exactly A and B. `get_run_id` was called without `agentSessionId` and returned the native session Run |
| `delegation-task-switch` | Main agent delegates checkpoint authoring to a subagent | Covered; SubagentStart/Stop stored; all three Coodra MCP results in telemetry came from a child `agent_id`, none from the main agent; transcript shows `save_context_pack` inside the Agent tool |
| `checkpoint-diagnostics` | Covered, bypass, kill-and-recover | All six checks passed after fixes 1–2 (Epic 2 Revision 12) |

Evidence: `evidence/epic-1-cood-132-delegation-task-switch-2026-11-30.json`, `evidence/epic-2-cood-117-checkpoint-diagnostics-2026-11-30.json`.

Limits: a subagent shares its parent's stdio transport, so the checkpoint author field cannot distinguish child from parent; telemetry `agent_id` and hooks are the observable child identity. One model, one run per case. The upgrade refresh is fixture-tested through the real installer code path without a CLI runner; the `claude plugin install` path copies the refreshed marketplace source but was not run against a real user installation.

Verification (30 November 2026, all run in this session): MCP unit 377 and integration 448; CLI unit 681 and integration 110 passed, 1 failed, 11 skipped (the failure, uninstall `daemon:` idempotency, also fails with these changes stashed and depends on daemon state on this machine); shared 463; db unit 178 and integration 82 (15 Postgres cases skipped: no `DATABASE_URL`); lifecycle 65; web 93. Typechecks for shared, db, lifecycle, MCP server, CLI and web pass; Biome passes on changed files.

## Revision 9 — team mode and team sync (COOD-133)

30 November 2026. Postgres 16.16 (`pgvector/pgvector:pg16`) in a local Docker container, isolated databases.

The MCP server always writes the local SQLite store, also in team mode; the sync daemon carries rows to cloud Postgres. So "team checkpoints" means the local tools running in team mode plus safe sync:

- **Team mode on the local store.** `checkpoint_snapshot`, `read_run_evidence`, `bind_work_pack`, the Stop/compaction coordinator and pre-tool binding capture no longer refuse team mode. Boundary: a verified identity is required (`auth_required` otherwise), and a Run created by another user (a teammate's Run pulled from the cloud) is not found in those tools and is kept out of recovery notes. Postgres-backed stores still return `unsupported_storage`.
- **Snapshot sync.** `checkpoint_snapshots` is a sync table. Each state change enqueues a job whose id encodes status and request count (retries collapse, changes push). The dispatcher pushes the Run/project chain and a covered snapshot's Context Pack first, then upserts the snapshot without ever regressing a covered/bypassed cloud row to `issued`. Local-only projects stay local.
- **Pack sync.** The Context Pack push overwrites a cloud row only while it is still `bridge_auto`; an in-place bridge_auto upgrade enqueues a re-push. Before this, an upgraded recap (possibly citing a checkpoint) never reached the cloud and the cloud kept the fallback.
- **Pull fix (separate commit).** The team puller inserted pulled packs with `ON CONFLICT(run_id)`, which no longer matches a unique key, so every teammate pack failed to arrive (logged only as a warning). It now dedupes on the pack id.

Evidence:

| Check | Result |
| --- | --- |
| Postgres suites (previously skipped) | db 97, sync-daemon 18 (4 new checkpoint-sync cases), all passing. Running them also exposed and fixed stale test cleanup and the puller bug above |
| Team-mode tool tests | Covered checkpoint with a sync job per state; teammate Run refused in all three tools and absent from notes; `auth_required` without identity; solo enqueues nothing |
| Runtime (`scripts/acceptance/team-sync-checkpoint`) | Real Claude Code 2.1.330 session in team mode saved a covered checkpoint; 14 sync jobs; the real sync daemon drained them with no dead letters; Postgres snapshot id/status/digest equal local; the cited pack in Postgres carries the same checkpoint manifest. Evidence: `evidence/epic-1-cood-133-team-sync-checkpoint-2026-11-30.json` |

Not shown: a runtime run with a real Clerk team session (the demo used the documented local-development sentinel key and no team login), checkpoint diagnostics read from Postgres for a team-hosted web (reports unsupported), team Decision provenance (still rejected explicitly; Epic 3 owns authority), and interrupted schema upgrades.

Verification (all run in this session): MCP unit 377 and integration 452; db unit 178 and Postgres integration 97; sync-daemon unit 16 and Postgres integration 18; CLI unit 681; shared 463; web 93. Typechecks pass for shared, db, lifecycle, MCP server, CLI, web and sync daemon.

## Revision 10 — Codex checkpoints (COOD-134)

1 December 2026. Codex CLI 0.171.0-alpha.13.2 (`/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex`). Isolation decided with the user: `codex exec --ignore-user-config --ephemeral --dangerously-bypass-hook-trust`, with Coodra's generated hooks and MCP server passed as `-c` overrides. Codex keeps using your sign-in from `CODEX_HOME`, but nothing is registered, trusted or saved there (the harness checks `config.toml` and `hooks.json` are byte-identical afterwards). A project-local `.codex/hooks.json` does not work for this: Codex ignores an untrusted project's config even with the bypass flag.

Observed Codex hook wire shapes (probe, then the acceptance run):

- File edits arrive as `PostToolUse` with `tool_name: "apply_patch"`, the patch text in `tool_input.command`, and a text `tool_response` that begins `Exit code: 0` and contains `Success. Updated the following files:`. A patch Codex rejects before applying fires no `PostToolUse` at all. Shell writes arrive as `Bash` with plain output.
- `Stop` carries `stop_hook_active` and `last_assistant_message`. Replying `{"decision":"block","reason":…}` makes Codex continue with the reason as its next prompt; the next `Stop` has `stop_hook_active: true`. Codex has no built-in loop cap.
- Codex warned that it clamps Coodra's 20-second `SessionEnd` hook timeout to 3 seconds, and that `PreCompact` and `PermissionRequest` cannot emit `additionalContext`. Both were pre-existing plugin settings; both are fixed below.

Changes:

- **Proof of mutation.** The Codex adapter maps `apply_patch` results to `succeeded` only for that exact success report, `failed` for a non-zero exit code, and `unknown` otherwise. `apply_patch` is a checkpoint mutating tool. Shell output is never proof, even when it says success.
- **Privacy.** A patch can touch several files; capture now checks every path in the patch envelope, so one private file (for example `.env`) omits the whole patch content.
- **Stop.** Codex gets the `decision: "block"` reply when Coodra requests a checkpoint; the existing two-request budget is the loop bound.
- **Compaction.** With `checkpoint.stop: "request"`, Codex `PreCompact` freezes pending state like Claude Code's and is never vetoed. With checkpoints off, Codex keeps the old one-time nudge.
- **SessionEnd under Codex's 3-second clamp.** Codex kills a SessionEnd hook after 3 seconds, which could stop run finalization (run diff, automatic Context Pack, Work Pack sync) partway, and the runner's own 18-second HTTP budget for SessionEnd already exceeded what Codex allows. Finalization measured about 0.5 seconds on this repository, so normal runs fit, but a cold start or a large diff can cross the limit. The generated hook runner now replies `{}` at once and hands SessionEnd to a detached worker (same script, payload through its environment) that Codex's kill cannot reach. The worker runs the normal HTTP-then-stdio path with a 30-second stdio budget. The hook declares `timeout: 3`, and `PreCompact` and `PermissionRequest` no longer set `additionalContextLimit`, so Codex reports no hook-config warnings.
- **Hook timing.** Stop and PreCompact may wait up to 3 seconds for queued evidence, longer than the hook runner's 800 ms HTTP budget, which would replay the call through the stdio fallback. These two events now get an 8-second HTTP budget and a 30-second hook timeout.

Evidence:

| Check | Result |
| --- | --- |
| Adapter and capture tests | `packages/shared/__tests__/unit/hooks/codex-apply-patch.test.ts`, built from the observed payloads: paths, success/failure/unknown, shell never proof, Stop guard, whole-patch privacy exclusion |
| Lifecycle tests | `apps/mcp-server/__tests__/integration/tools/checkpoint-codex.test.ts`: Codex Stop wire shape and covered save; shell and failed patches do not ask; attempt budget bounds repeated Stops; PreCompact not vetoed and pending state restored at `SessionStart(compact)`; requests off |
| SessionEnd worker | `packages/cli/__tests__/unit/agents/codex-hook-runner-session-end.test.ts` runs the generated runner against a fake server that needs 1.5 seconds: SessionEnd replies at once and the worker still delivers the call; other events still wait for the reply |
| Live (`scripts/acceptance/codex-checkpoint`) | Real Codex session in a scratch repo through the generated hook runner's stdio path: `apply_patch` created `notes.txt`; Stop requested a checkpoint; Codex called `checkpoint_snapshot` (twice), `read_run_evidence` and `save_context_pack`; the snapshot is covered on the first request with a succeeded `apply_patch` in its evidence and the cited pack carries the manifest; real `~/.codex` unchanged; after Codex exited, the detached SessionEnd worker marked the Run completed; Codex reported no hook-config warnings. All 10 checks pass. Evidence: `evidence/epic-1-cood-134-codex-checkpoint-2026-12-01.json` |

Two fixture findings along the way, both correct product behaviour: Coodra's workflow policy told Codex to branch first, which Codex's `workspace-write` sandbox (read-only `.git`) refused, so the agent stopped before editing (the fixture now uses the manual profile); and Codex asks before every MCP tool call, which `approval_policy=never` turns into a refusal (the fixture pre-approves only the Coodra server with `default_tools_approval_mode = "approve"`, the counterpart of the Claude harness's `--allowedTools mcp__coodra__*`). In normal use you approve Coodra's tools in Codex, or configure that per server.

Not shown: Codex compaction (manual or automatic), the Codex desktop app, the HTTP-daemon hook path with a live Codex session, and delegated authoring in Codex. Author identity: the saved pack records the author as `transport_only` with no author Run, because Codex hooks run in their own processes and never bind the agent's MCP connection to the Run (Claude Code's `mcp_tool` hooks do). Coverage does not depend on it.

Verification (all run in this session): shared 469; MCP unit 377 and integration 457; db 178; CLI 683. Typechecks pass for shared, db, MCP server and CLI.

## Revision 11 — fixes from independent verification

1 December 2026. An independent verification of this branch ([report](verification-report-epics-1-2-2026-12-01.md)) reproduced two checkpoint boundary defects with in-memory probes. Both are fixed in `apps/mcp-server/src/lib/checkpoint.ts`.

- **F1: the 200-event bound could hide the work.** A snapshot froze the oldest 200 uncovered events, and whether work was new was judged only inside that slice. With 200 read-only events before a successful Write, the request carried no mutation; after the bypass, a new Write outside the slice could not open a new attempt, and every further Stop added another bypassed row. Now a snapshot takes proven mutations first, then the oldest remaining events, kept in order. Whether work is new is judged on all uncovered evidence the Stop considered, not on the bounded slice.
- **F2: an explicit bypass before any request was ignored.** A snapshot frozen by `PreCompact` or issued by hand has no attempt until a request is made, so bypassing it did not stop the next Stop from requesting the same evidence again. Now the automatic paths (Stop and `PreCompact`) leave out abandoned evidence (anything in a bypassed snapshot that no explicit `issue` has reopened). An explicit `issue` still includes it, which is how you resume it, and genuinely new work still gets a fresh request.
- Side effect of both: repeated Stops after a bypass no longer create extra bypassed rows.

Also from the report: the `checkpoint-diagnostics` harness set `killedAfterRequest` to true even when no request had been seen (F3). It now records whether the kill actually happened and checks it. The five evidence JSON files the formatter flagged (F4) are formatted.

| Check | Result |
| --- | --- |
| Regression tests | Two new cases in `apps/mcp-server/__tests__/integration/tools/checkpoint-coverage.test.ts`, one per finding. Both fail on the previous code and pass now |
| Verifier's probes | `evidence/verification-bounded-budget-probe-2026-12-01.mjs`: request 1, request 2, bypass, then `none: bypassed` with no new rows; after the new Write, `request` attempt 1. `evidence/verification-manual-bypass-probe-2026-12-01.mjs`: the next Stop returns `none` |
| Suites | MCP unit 377, integration 459 (two new); typecheck passes |

Not repeated: the real-model Claude acceptance scripts the report could not run (expired login). These fixes change only the server's choice of what to request, not the hook or host behaviour those scripts exercise.

## Revision 12 — fixes from re-verification

22 December 2026. The [re-verification of Revision 11](reverification-report-epics-1-2-11bbebe-2026-12-01.md) (1 December) confirmed the original fixes and found two related cases. Both reproduced on `11bbebe` and are fixed in `apps/mcp-server/src/lib/checkpoint.ts`.

- **R1: an older open snapshot reopened a later bypass.** Any open snapshot overlapping a bypassed one counted as resuming it, even one issued before the bypass. Now only an explicit `issue` made after the bypass resumes abandoned evidence: the snapshot records which abandoned events it resumed (`resumedIds`, stored beside `omissions_json`, no migration, not returned by the tool). A bypass also closes open snapshots that hold nothing but bypassed evidence, and withdraws the bypassed events from any earlier resume.
- **R2: new work outside a full snapshot reused the old request counter.** With more than 200 mutations, the snapshot kept the oldest 200, so a new write was left out and the new attempt counted on the old row. The bounded slice now takes the newest mutations first, so new work is inside the snapshot and gets its own row and two requests. Older mutations left out stay uncovered for a later snapshot.

| Check | Result |
| --- | --- |
| Regression tests | Two new cases in `checkpoint-coverage.test.ts` (R1 in both bypass orders, R2). Both fail on `11bbebe` and pass now |
| Verifier's probes | All four, both rounds, behave correctly against the rebuilt server |
| Suites | MCP unit 377, integration 461; typecheck passes |

Not repeated: the real-model Claude acceptance scripts (see the re-verification report).

## Revision 13 — saved snapshots no longer refund the request budget

30 December 2026. [Verification of `f45556f`](verification-report-f45556f.md) confirmed R1 and R2 and found one related defect (R3), older than that commit.

- **R3: covering a snapshot refunded its request.** The attempt total skipped covered snapshots. After two requests on one attempt, saving the older snapshot removed its request from the sum, and late-delivered work (observed before that request) drew a third one. Saving a snapshot with no other open also let late work start a fresh attempt. Covered snapshots now count toward the attempt they belong to; only a successful mutation observed after the previous request opens a new attempt.

| Check | Result |
| --- | --- |
| Regression tests | Two new cases in `checkpoint-coverage.test.ts`: overlapping save then late delivery, and save then late delivery. Both fail on `f45556f` and pass now |
| Verifier's probe | The late arrival now ends in `bypass` instead of a repeated `request` |
| Suites | MCP unit 377, integration 463; typecheck passes |

Known and unchanged: with two partly overlapping snapshots, bypassing one can leave the other in the session-start recovery note, including the bypassed event. Stop stays quiet. The native Claude context-recovery controls are pinned to 2.1.330, which the verifier no longer found installed (2.1.358 is), so they were not rerun at the time (moved to 2.1.358 in Revision 14).
## Revision 14 — context-recovery fixture moved to Claude Code 2.1.358

30 December 2026. The pinned 2.1.330 executable is no longer installed, so `scripts/acceptance/claude-context-recovery` now pins 2.1.358 (the desktop-bundled binary). All three cases passed against the rebuilt server: checkpoint `request` (9 checks), checkpoint `off` (7) and the blocking-hook control (6). Hook order, API request counts, stored events and snapshot outcomes match the 2.1.330 run. Evidence: `evidence/epic-1-cood-131-context-error-recovery-2.1.358-2026-12-30.json`.

The scope is unchanged: scripted responses and an injected error, not real inference or natural provider overflow. The real-model Claude scripts and the other live observations recorded for 2.1.330 were not repeated on 2.1.358.

## Revision 15 — request reservation is atomic across processes (R4)

30 December 2026. Verification found that the budget check and the reservation were separate statements. Processes sharing `data.db` could both read one request as spent and both reserve the second, and a retry could proceed after a bypass had committed. A stress script with four processes stopping at the same instant went over budget in 22 of 25 rounds.

`issueSnapshot`, `recordContinuationRequest`, `bypassSnapshot`, `planStopCheckpoint` and `freezeForCompaction` now each run in one `BEGIN IMMEDIATE` transaction, so another connection waits (SQLite busy timeout) and then sees the committed result. No schema change. After the change the same script went over budget in 0 of 25 rounds. `checkpoint-concurrency.test.ts` covers the concurrent Stop, direct reservation and bypass cases; all three failed before the change.

Checks: MCP unit 377, MCP integration 466, repository typecheck and unit tests passed.

## Revision 16 — a waiting Stop cannot renew the budget with work it already included (R5)

30 December 2026. A Stop reads its clock before it gets the write lock. A mutation that arrived during that wait looked newer than the Stop's own request, so each queued Stop opened the attempt again: Codex reproduced three and five requests against a budget of two.

A request is now recorded at the latest of the Stop's clock, the previous request time and the observation time of every item it considered, so the threshold covers the included work and never moves backwards. Two tests in `checkpoint-concurrency.test.ts` failed before the change; the verification report's four-process script stayed at two requests in five of five rounds.

CI had not built `@coodra/lifecycle` before bundling the CLI, so the pull request's first run failed on a clean checkout (`main` has been failing too). The CI jobs and `build-for-publish.mjs` now build it.

## Revision 17 — the request is timed under the write lock (R6)

30 December 2026. After Revision 16 a request was still stamped with a time read before the lock. A mutation observed during the wait but still queued in the outbox was not in the considered evidence, so on delivery it looked newer than both requests and opened a second attempt: four requests in all.

`planStopCheckpoint` and `freezeForCompaction` (and `recordContinuationRequest`) now take a clock instead of a time and read it inside the transaction, so a caller cannot read it too early. The monotonic protection from Revision 16 is unchanged. Two new tests cover the lock-held clock read and late delivery. The verification report's late-delivery probe drew two extra requests in five of five rounds before the change and none after; genuine new work still opens a fresh attempt.

Checks: MCP integration 470, unit 377, typecheck passed.

