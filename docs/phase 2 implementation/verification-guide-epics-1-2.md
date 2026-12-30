# Verification guide: Epic 1 and Epic 2 on `codex/cood-104-session-checkpoints`

For an independent verifier, before the pull request is opened. It says what to check, how to run it, and what is expected to stay open. The detail lives in the two implementation references in this folder; this guide points into them.

## Scope

- Branch `codex/cood-104-session-checkpoints`, pushed to `origin`, not merged. Everything to verify is `git log origin/main..HEAD` (from `8e412b0`; the guide itself and the Revision 11 to 13 fixes are the latest commits).
- [Epic 1 reference](epic-1-reliable-session-memory-capture-decisions-and-checkpoints.md) (COOD-104): "Current state at a glance" and Revisions 1–15. Revision 11 fixes the findings of the [first verification report](verification-report-epics-1-2-2026-12-01.md), Revision 12 those of the [re-verification](reverification-report-epics-1-2-11bbebe-2026-12-01.md), Revision 13 that of the [f45556f verification](verification-report-f45556f.md).
- [Epic 2 reference](epic-2-capture-verification-telemetry-and-cost-evidence.md) (COOD-105): the status table, "Reviewer checklist", and Revisions 8 and 12–14.
- [`evidence/`](evidence/): the JSON report of each live run cited in those revisions.

Not part of the branch: the uncommitted `.gitignore` change and the uncommitted desktop-verification section in the Epic 2 reference ("Neutral endpoint desktop verification").

## Ground rules for the verifier

- Never write the real `~/.claude`, `~/.codex` or `~/.coodra`, and never restart the installed Coodra daemon. Every live script here uses scratch stores and says what it touches.
- Do not push, merge, open the pull request or change Jira. Report findings.
- A claim in the references that is not backed by a test, a live run or the code is a finding. So is a test that passes without checking what its name says.

## What to verify

| Story | Claim | Where it is described | Where it is proven |
| --- | --- | --- | --- |
| COOD-126–130 | Privacy-gated capture, server-issued snapshots, identity-based coverage, opt-in Stop request with a two-request budget and bypass, recovery, nonblocking Claude compaction, Decision provenance | Epic 1 Revisions 1–6 | `apps/mcp-server/__tests__/integration/tools/checkpoint-coverage.test.ts`, `lifecycle-evidence.test.ts`; `packages/shared/__tests__/unit/capture.test.ts`; `evidence/epic-1-cood-131-claude-2.1.330-2026-11-24.json` |
| COOD-131 | Context-limit error recovery, compaction races, upgrade refresh of earlier hooks | Epic 1 Revisions 6–8 | `scripts/acceptance/claude-context-recovery`; `packages/cli/__tests__/unit/agents/claude-plugin.test.ts`; doctor check 28 |
| COOD-132 | Delegated checkpoint authoring, A → B → A task attribution, hook-bound author Run, `get_run_id` reuse | Epic 1 Revision 8 | `scripts/acceptance/delegation-task-switch`; `evidence/epic-1-cood-132-*.json`; `apps/mcp-server/__tests__/unit/lib/run-binding.test.ts` |
| COOD-133 | Team mode on the local store (identity required, teammate Runs refused), snapshot and pack sync without regressions, puller fix | Epic 1 Revision 9 | `apps/mcp-server/__tests__/integration/tools/checkpoint-team.test.ts`; `apps/sync-daemon/__tests__/integration/checkpoint-sync.test.ts`; `scripts/acceptance/team-sync-checkpoint`; `evidence/epic-1-cood-133-*.json` |
| COOD-134 | Codex `apply_patch` proof, Codex Stop `decision: block`, Codex compaction never vetoed with checkpoints on, whole-patch privacy, SessionEnd in a detached worker | Epic 1 Revision 10 | `packages/shared/__tests__/unit/hooks/codex-apply-patch.test.ts`; `apps/mcp-server/__tests__/integration/tools/checkpoint-codex.test.ts`; `packages/cli/__tests__/unit/agents/codex-hook-runner-session-end.test.ts`; `scripts/acceptance/codex-checkpoint`; `evidence/epic-1-cood-134-*.json` |
| COOD-119–123 | Native telemetry table, receiver, Claude Code and Codex adapters, reconciliation, telemetry pages, CLI controls | Epic 2, sections up to "Validation" | Epic 2 "Reviewer checklist" |
| COOD-117 | Run-page capture and checkpoint diagnostics, authoring-window usage | Epic 2 Revision 12 | `packages/db/src/checkpoint-diagnostics.ts` (exercised by the COOD-117 cases in `checkpoint-coverage.test.ts`); `apps/web-v2/__tests__/unit/lib/checkpoint-queries.test.ts` and `checkpoint-panel-render.test.tsx`; `scripts/acceptance/checkpoint-diagnostics`; `evidence/epic-2-cood-117-*.json` |
| COOD-124 | Telemetry on by default at install, ownership ledger, sticky opt-out, uninstall removes only Coodra's settings | Epic 2 Revision 13 | `packages/cli/__tests__/unit/*telemetry*`, install and agent-command tests, doctor check 40; `scripts/acceptance/telemetry-default-install`; `evidence/epic-2-cood-124-*.json` |
| COOD-118 | Per-harness coverage matrix | Epic 2 Revision 14 | Observations only; "not tested" cells are unknown, not failures |

Points worth a close look: the checkpoint budget and bypass cannot loop (Claude Code and Codex); a Stop request never fires without a proven mutation (shell output never counts); a covered or bypassed cloud snapshot never goes back to `issued`; `.env`-style paths are excluded from capture, including one file inside a multi-file patch; and setting `checkpoint.stop` to `off` does not bring back the old Claude compaction blocker.

## How to run it

Build first (the live scripts and some integration tests use `dist`):

```sh
pnpm install
pnpm --filter @coodra/shared build && pnpm --filter @coodra/db build && pnpm --filter @coodra/lifecycle build \
  && pnpm --filter @coodra/mcp-server build && pnpm --filter @coodra/sync-daemon build
```

Suites and the counts observed on 1 December 2026:

| Package | Command | Observed |
| --- | --- | --- |
| shared | `pnpm --filter @coodra/shared test:unit` | 469 pass |
| MCP server | `test:unit` / `test:integration` | 377 / 463 pass |
| db | `pnpm --filter @coodra/db test:unit` | 178 pass |
| CLI | `pnpm --filter @coodra/cli test:unit` | 683 pass |
| web | `pnpm --filter @coodra/web-v2 test:unit` | 93 pass (last run 30 November) |
| sync daemon | `test:unit` | 16 pass |
| db, sync daemon on Postgres | `DATABASE_URL=… test:integration` | 97 and 18 pass (30 November) |
| all of the above | `typecheck` | pass |

Postgres for the integration suites and the team-sync demo: Postgres 16 with pgvector on a throwaway database. The run used `pgvector/pgvector:pg16` in Docker on `127.0.0.1:55432`. The tests drop and recreate tables, so never point `DATABASE_URL` at a database you care about.

Known pre-existing failure, not from this branch: the CLI integration uninstall test "Fixture 5" (`daemon:` idempotency) depends on the machine's daemon state and failed the same way with this branch's changes stashed.

## Live acceptance scripts

Each has a README in `scripts/acceptance/<name>/` with the exact command, what it isolates and what it does not cover. They run real agent sessions and spend a small amount of model usage.

| Script | Needs |
| --- | --- |
| `telemetry-default-install` | Claude Code binary; optional Codex binary |
| `checkpoint-diagnostics` | Claude Code binary |
| `delegation-task-switch` | Claude Code binary |
| `claude-context-recovery` | Claude Code binary |
| `team-sync-checkpoint` | Claude Code binary, Postgres admin URL (creates one `coodra_demo_*` database) |
| `codex-checkpoint` | Codex CLI binary and a signed-in Codex. Runs with `--dangerously-bypass-hook-trust`, approved by the user for this purpose; hooks and the MCP server are passed as `-c` overrides and the script checks `~/.codex` is unchanged |

On this machine: Claude Code is the desktop-bundled binary (2.1.358 since 30 December, which `claude-context-recovery` now pins; earlier evidence was recorded on 2.1.330), Codex is `/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex` (0.171.0-alpha.13.2).

## Expected to stay open (not failures)

- COOD-116: desktop app hook retest after `coodra agent repair claude`; the installed 0.5.14 plugin predates tool-result forwarding (doctor check 28 says so).
- COOD-118: Cursor, Devin and Antigravity cells.
- COOD-131: usefulness comparison (needs Epic 5), natural provider overflow not observed.
- COOD-133: a run with a real Clerk team login; checkpoint diagnostics from a Postgres-backed web; team Decision provenance (Epic 3).
- COOD-134: Codex compaction, Codex desktop, the HTTP-daemon hook path live, delegated authoring in Codex; Codex checkpoint authors are recorded as transport-only; whether the plugin should pre-approve Coodra's MCP tools in Codex.
- COOD-135: waits on Epic 3.
- Epic 2 populated telemetry pages not viewed in a browser (server-render tests only).

## Reporting

For each story: verified, verified with caveats, or not verified, with the command or file that shows it. List findings with file and line, how to reproduce, and severity. Keep "documented as open" separate from "claimed done but wrong".
