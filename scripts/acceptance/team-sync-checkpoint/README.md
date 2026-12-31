# Team-mode checkpoint through sync (COOD-133)

Manually invoked runtime demonstration. A real Claude Code session in team mode (local SQLite store, as the MCP server always uses) writes a file, gets the Stop checkpoint request and saves a covered checkpoint; then the real sync daemon (`apps/sync-daemon/dist`) pushes to a dedicated Postgres database, and the script compares Postgres with the local store.

```sh
# Postgres 16 with pgvector, e.g. the throwaway container used for this run:
docker run -d --name coodra-pg-test -e POSTGRES_USER=coodra -e POSTGRES_PASSWORD=coodra_test -e POSTGRES_DB=coodra_test \
  -p 127.0.0.1:55432:5432 pgvector/pgvector:pg16 postgres -c shared_preload_libraries=vector
pnpm --filter @coodra/shared build && pnpm --filter @coodra/db build && pnpm --filter @coodra/lifecycle build \
  && pnpm --filter @coodra/mcp-server build && pnpm --filter @coodra/sync-daemon build
python3 scripts/acceptance/team-sync-checkpoint/run.py --claude /absolute/path/to/claude \
  --pg-admin-url postgres://coodra:coodra_test@127.0.0.1:55432/postgres
```

The script creates a new `coodra_demo_*` database for each run (it does not drop it, so the evidence stays inspectable). Checks: a covered checkpoint locally; team-mode sync jobs enqueued; the sync queue drained with no dead letters; cloud snapshots equal local (id, status, evidence digest); the cited pack in Postgres carries the same checkpoint manifest.

**Not covered: team identity.** The isolated store has no Clerk team login and boots team mode with the documented local-development sentinel `CLERK_SECRET_KEY=sk_test_replace_me`, so the identity check passes with no actor. Repeat with a real `coodra login` team session to demonstrate the identity path at runtime; the boundary itself (auth required, teammate Runs refused) is covered by `apps/mcp-server/__tests__/integration/tools/checkpoint-team.test.ts`.
