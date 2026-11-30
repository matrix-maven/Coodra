# Claude Code context-error recovery acceptance (COOD-131)

This manually invoked fixture runs the actual pinned **Claude Code 2.1.330** host and rebuilt Coodra MCP server against a localhost scripted Anthropic-compatible API. It injects a context-limit HTTP 400 after native tool execution. It tests host recovery and checkpoint bookkeeping, **not real model inference, natural provider overflow, recap quality, delegation, or installed-plugin upgrade**. The host's cost/usage output is calculated from synthetic usage fields; it is not incurred provider billing.

Prerequisites: workspace dependencies, Node, Python 3, git, the exact Claude binary, and permission to bind localhost. Rebuild dependencies and server before running:

```sh
pnpm --filter @coodra/shared build
pnpm --filter @coodra/db build
pnpm --filter @coodra/lifecycle build
pnpm --filter @coodra/mcp-server build
python3 scripts/acceptance/claude-context-recovery/run.py --claude /absolute/path/to/claude --checkpoint request
python3 scripts/acceptance/claude-context-recovery/run.py --claude /absolute/path/to/claude --checkpoint off
python3 scripts/acceptance/claude-context-recovery/run.py --claude /absolute/path/to/claude --checkpoint request --block
```

Each invocation creates a separate temporary project, Coodra database, mirror root, Claude config and fake installer home. It prints the scratch path and retains diagnostics there. It uses an allowlisted child environment, a synthetic API key and a loopback endpoint, with no upstream forwarding. The harness does not invoke the keychain or copy login files. The actual installer generates the current hooks with an explicit no-CLI runner; hooks are projected to a bare stdio server. This does not install/update the user's plugin. Current user settings, installed runtime, production queues and real project stores are untouched.

The script supplies `get_run_id`, an unknown-authority fixture Decision, Write and Read responses, then injects the API error. Native Write creates a synthetic file; native Read supplies synthetic conversation history. Native hook receipts independently classify compaction requests. Scripted summary/final responses intentionally do **not** save a Context Pack, so successful compaction cannot be mistaken for covered work. The on case must freeze a zero-attempt snapshot before the summary and deliver its recovery note to the next main request, then exhaust only the shared two-request Stop budget and leave snapshots bypassed and evidence uncovered. The off case must not freeze/request. Both must compact successfully without marking the old Decision/no-pack nudge.

`--block` adds a deliberately blocking **test command hook** alongside the nonblocking Coodra hook. This control must fail the request without PostCompact or summary requests. Never install this hook in a user project. It verifies the injected error reached the host's error-recovery branch and reproduces why restoring the old compaction veto is unsafe.

The native child has a 90-second bound; timeout terminates only its owned process group, including its MCP descendants. The localhost server shuts down in `finally`. The command exits nonzero if an acceptance assertion fails. `report.json` separates native hooks, API receipts and SQLite state; `before-error.json` and `at-compaction.json` capture storage boundaries. `hooks.jsonl` and `api-receipts.json` are content-free. `native.jsonl` contains synthetic fixture content and remains in scratch. Do not treat a native hook's normalized `ok`, a tool result, or HTTP 200 as durable evidence.

Known surface limits: startup SessionStart has no MCP client context on this pin; UserPromptSubmit bootstraps capture. SessionEnd may run after MCP disconnect, leaving trailing lifecycle receipts queued. The report preserves pending queue counts instead of draining/replaying them. A stalled outbox may outlast the three-second PreCompact wait; compaction still proceeds, a diagnostic records the gap, and later authorized checkpoint processing must pick up that evidence. Natural provider overflow remains separately unverified.
