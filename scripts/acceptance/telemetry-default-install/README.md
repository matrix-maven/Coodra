# Default native telemetry acceptance (COOD-124)

Manually invoked. Runs the **real installer code** against an isolated user home, then real Claude Code (and optionally Codex) sessions against an isolated Coodra receiver and SQLite store, and checks attribution from what the receiver actually stored.

```sh
pnpm --filter @coodra/shared build && pnpm --filter @coodra/db build && pnpm --filter @coodra/lifecycle build && pnpm --filter @coodra/mcp-server build
python3 scripts/acceptance/telemetry-default-install/run.py \
  --claude /absolute/path/to/claude \
  --codex /absolute/path/to/codex   # optional
```

What it does:

1. `setup.ts` runs `runInstallCommand` twice (fresh install, then repeat/upgrade) with `MCP_SERVER_PORT=<port>` into `<scratch>/user` and `<scratch>/coodra`. The install writes the default exporters into `<scratch>/user/.claude/settings.json` and `<scratch>/user/.codex/config.toml`. Two registered repositories (`repo-a`, `repo-b`) get the current generated Coodra hooks projected to an isolated stdio server; `repo-unregistered` has none.
2. `run.py` starts an isolated HTTP receiver with telemetry on, then runs three Claude Code sessions **concurrently** (`repo-a`, `repo-b`, `repo-unregistered`) with `--setting-sources project --settings <installer-written settings.json>`, so the user-level settings and plugin are not loaded. A fourth session points the exporter at a closed port.
3. With `--codex`, one `codex exec --ignore-user-config` run applies the installer-written `[otel]` block as `-c` overrides. `--ignore-user-config` keeps the user's own Codex config, plugin hooks and exporter out of the run; auth still comes from `CODEX_HOME`.
4. It reads the isolated store and checks: each registered session attributed only to its own project; the unregistered Claude and Codex sessions unattributed; the receiver-down session still exits 0; no content attribute keys stored.

These runs use real inference (default model `claude-haiku-5-5`, `--max-budget-usd 1` per session). The real `~/.claude`, `~/.codex` and `~/.coodra` are never written. Raw transcripts stay in the scratch directory.

Not covered: desktop app restart/routing, the installed launchd daemon, upgrading an existing real installation, and Codex attribution for a registered Codex Run (needs the Codex plugin hooks).
