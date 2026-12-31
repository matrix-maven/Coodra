# Checkpoint diagnostics acceptance (COOD-117)

Manually invoked. Reuses `../telemetry-default-install/setup.ts` (isolated store, installer-written telemetry exporter, current Coodra hooks projected to an isolated stdio server), turns on `checkpoint.stop: "request"` in both repositories, and runs real Claude Code sessions:

| Case | What happens | Checked through `readRunCheckpointDiagnostics` |
| --- | --- | --- |
| covered | Write, Stop request, agent saves the checkpoint | covered snapshot with pack, Stop request counted, authoring-window telemetry with tokens |
| bypass | agent told to ignore hook requests | explicit bypass after two requests, evidence still uncovered |
| recovery | owned `claude` process killed right after the Stop request; a new session finishes it | covered by a different Run; authoring usage read from the recovering session |

```sh
pnpm --filter @coodra/shared build && pnpm --filter @coodra/db build && pnpm --filter @coodra/lifecycle build && pnpm --filter @coodra/mcp-server build
python3 scripts/acceptance/checkpoint-diagnostics/run.py --claude /absolute/path/to/claude
```

Real inference (default `claude-sonnet-5-5`, `--max-budget-usd 1` per session). Only the harness's own processes are signalled. The real `~/.claude`, `~/.codex` and `~/.coodra` are not written. Not covered: delegation to a subagent (no subagent authored a checkpoint here), Postgres/team stores, the web page rendering against this store.
