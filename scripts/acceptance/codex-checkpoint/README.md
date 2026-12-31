# Codex checkpoint (COOD-134)

Manually invoked live acceptance. A real Codex CLI session in a scratch repository (opted in with `"checkpoint": { "stop": "request" }`) creates a file with `apply_patch`; Coodra's Stop hook requests a checkpoint; Codex calls the checkpoint tools and saves a covered Context Pack.

```sh
pnpm --filter @coodra/shared build && pnpm --filter @coodra/db build && pnpm --filter @coodra/mcp-server build
python3 scripts/acceptance/codex-checkpoint/run.py --codex /absolute/path/to/codex
```

Isolation:

- `setup.ts` generates the current Codex plugin (hooks, hook runner, `.mcp.json`) into a scratch user home and Coodra store; it is never registered with Codex.
- Codex runs with `--ignore-user-config` (your `config.toml` is not loaded), `--ephemeral` (no saved session), and the hooks and Coodra MCP server passed as `-c` overrides. It still uses your sign-in from `CODEX_HOME`. The script checks that `~/.codex/config.toml` and `hooks.json` are unchanged.
- `--dangerously-bypass-hook-trust` is required: Codex skips hooks nobody has reviewed. Every hook it runs is the one this repository generates. A project-local `.codex/hooks.json` is not an alternative: Codex ignores an untrusted project's config.
- Only the Coodra MCP server is pre-approved (`default_tools_approval_mode = "approve"`); otherwise `approval_policy=never` refuses its calls.
- The scratch repo uses the manual workflow profile: Codex's `workspace-write` sandbox keeps `.git` read-only, so a branch-first policy stops the agent before it edits.
- Hooks reach Coodra through the hook runner's stdio fallback (no daemon secret in the scratch store).

Checks: Codex exit 0; `notes.txt` written by `apply_patch`; one Codex Run captured; a covered checkpoint whose evidence includes a succeeded `apply_patch`; the cited pack carries the checkpoint manifest; Codex made the checkpoint MCP calls; real `~/.codex` unchanged.

Not covered: compaction, the Codex desktop app, the HTTP-daemon hook path, delegated authoring.
