# Delegated checkpoint authoring and task attribution (COOD-132)

Manually invoked. Reuses `../telemetry-default-install/setup.ts`, enables checkpoint requests, seeds Work Packs `task-a` and `task-b` in the isolated store, then runs real Claude Code sessions:

- **task-switch** (`repo-a`): the agent gets its Run with `get_run_id` (no native session id), binds `task-a` → writes `a.txt` → binds `task-b` → writes `b.txt` → binds `task-a` → writes `a2.txt`, then saves the requested checkpoint. Checks: each frozen Write keeps the binding accepted at its own pre-tool receipt (A, B, A); a covered checkpoint exists; its pack links exactly the frozen source tasks.
- **delegated** (`repo-b`): the agent is told to delegate checkpoint authoring to a `general-purpose` subagent. Checks: coverage validated; SubagentStart/Stop hooks stored; native telemetry shows every Coodra MCP tool result came from a child agent (`agent_id`) and none from the main agent; the transcript shows `save_context_pack` inside the Agent tool.

```sh
pnpm --filter @coodra/shared build && pnpm --filter @coodra/db build && pnpm --filter @coodra/lifecycle build && pnpm --filter @coodra/mcp-server build
python3 scripts/acceptance/delegation-task-switch/run.py --claude /absolute/path/to/claude
```

Limit: a subagent shares its parent's stdio MCP transport, so checkpoint author metadata records the session Run for both; the distinct child identity is observable in native telemetry (`agent_id`) and hooks, not in Coodra's author field. Real inference; the real `~/.claude`, `~/.codex`, `~/.coodra` are not written.
