import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * Boot integration test for the auto-migrate fix (verification finding §8.1).
 *
 * Spawns the BUILT mcp-server binary as a stdio subprocess against a
 * brand-new SQLite path. Before the fix, the first tool call against a
 * non-migrated DB would fail with `SQLITE_ERROR: no such table: projects`.
 * After the fix, boot calls `migrateSqlite` idempotently before any tool
 * call lands.
 *
 * The test asserts the round-trip succeeds — `tools/list` returns the
 * full tool inventory and `get_run_id` succeeds against a freshly-minted DB
 * without any pre-migration step.
 */

const ROOT = resolve(__dirname, '..', '..', '..', '..');
const SERVER_BIN = resolve(ROOT, 'apps/mcp-server/dist/index.js');

interface Harness {
  readonly client: Client;
  readonly dataDir: string;
}

let h: Harness;
// Hoisted: the COOD-76 registration guard needs a real directory to
// register the project against, so the tests below reference it too.
let dataDir: string;

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'boot-test-'));
  const sqlitePath = join(dataDir, 'fresh-data.db');

  const transport = new StdioClientTransport({
    command: 'node',
    args: [SERVER_BIN, '--transport', 'stdio'],
    cwd: ROOT,
    env: {
      ...process.env,
      NODE_ENV: 'test',
      LOG_LEVEL: 'error',
      COODRA_MODE: 'solo',
      COODRA_LOG_DESTINATION: 'stderr',
      COODRA_SQLITE_PATH: sqlitePath,
      CLERK_SECRET_KEY: 'sk_test_replace_me',
    } as Record<string, string>,
    stderr: 'pipe',
  });

  const client = new Client({ name: 'boot-test', version: '0.0.0' }, { capabilities: {} });
  await client.connect(transport);

  h = { client, dataDir };
}, 60_000);

afterAll(async () => {
  if (h?.client) {
    await h.client.close().catch(() => {});
  }
  if (h?.dataDir) {
    rmSync(h.dataDir, { recursive: true, force: true });
  }
}, 30_000);

describe('boot auto-migrate (verification finding §8.1)', () => {
  it('tools/list succeeds against a fresh SQLite path with no pre-migration', async () => {
    const { tools } = await h.client.listTools();
    // Tool count drift log (locks current inventory; bump on add/remove,
    // see `apps/mcp-server/src/tools/index.ts::registerAllTools`):
    //   Slice 4  (2026-05-03 audit): query_decisions added → 10
    //   M02 S11/12 + M05 + M06 batch  (2026-05-08 → 2026-05-09):
    //     list_context_packs + read_context_pack + list_features +
    //     get_feature + get_feature_file + query_run_diff → 16
    //   Module 09 G1 (2026-05-21): query_codebase_graph removed → 15
    //   Module 09 G2 (2026-05-21): seed_feature_packs_from_graph added → 16
    //   Module 09 ADR-015 (2026-05-23): seed_feature_packs_from_graph +
    //     build_codebase_graph retired (1-community-1-pack was the wrong
    //     abstraction; Graphify is query-only via its own MCP) → 15
    //   Module 09 J2 (2026-05-31): link_run_to_issue added (Jira = Direct,
    //     ADR-016 — binds runs.issue_ref; the Jira tools themselves are
    //     Atlassian's Rovo MCP, not Coodra's) → 16
    //   Module 09 J3 (2026-05-31): prepare_jira_comment added (the on-request
    //     write-back helper — assembles the summary; the agent posts via Rovo) → 17
    //   Module 10 (2026-06-06): Deep Wiki — wiki_save_structure +
    //     wiki_save_page + wiki_status added (DeepWiki-style two-pass codebase
    //     wiki; agent is the model, Coodra is schema + persistence) → 20
    //   COOD-6 (2026-07-29): lifecycle_event added so native Codex plugin
    //     hooks can call Coodra MCP directly instead of the hooks bridge → 21
    //   Work Pack foundation (2026-07-31): work_pack_upsert + work_pack_status
    //     added → 22 (this drift log was stale until now — count verified
    //     directly against `registry.register(...)` call sites in
    //     registerAllTools, not carried forward by arithmetic).
    //   COOD-11 follow-up (2026-08-02): removed the six pre-rename
    //     list_skills/get_skill/get_skill_file/list_features/get_feature/
    //     get_feature_file aliases — unchanged count, aliases were always
    //     excluded from tools/list by design → 22
    //   coodra-work redesign (2026-08-03): link_run_to_pr added — sibling
    //     to link_run_to_issue, binds runs.pr_ref instead of
    //     runs.issue_ref, so a run can be linked to a tracker issue and a
    //     PR/MR at once → 23
    //   COOD-58 (2026-08-09): query_decisions_by_file added for reverse
    //     lookup over decision_edges target_type=file → 24
    //   Work Pack local revision flow (2026-08-09): work_pack_update added
    //     for partial local edits + local_ahead sync-state tracking → 25
    //   COOD-30 (2026-08-13): wiki_ask added for team-mode Deep Wiki
    //     retrieval — the read side of the wiki tools → 26
    //   COOD-104 (2026-11-23): read_run_evidence → 27, checkpoint_snapshot → 28
    //     (surfaced when `dist/` was rebuilt; the stale August build still reported 26)
    //
    //   NOTE: this assertion only exercises the BUILT binary, so a drift
    //   here stays invisible until `dist/` is rebuilt. wiki_ask landed
    //   without the count being updated and went unnoticed for exactly
    //   that reason (found while building COOD-81).
    // COOD-104 source-time attribution adds bind_work_pack.
    expect(tools.length).toBe(29);
  });

  it('get_run_id succeeds against the freshly-migrated DB (proves projects table exists)', async () => {
    // COOD-76 added a registration guard: get_run_id no longer
    // auto-creates a project for an unregistered directory. The
    // documented way in is cwd + confirmRegister, which is what a real
    // agent does after asking the user.
    const result = await h.client.callTool({
      name: 'get_run_id',
      arguments: { projectSlug: 'boot-test', cwd: dataDir, confirmRegister: true },
    });
    const text = (result.content as Array<{ text?: string }>)[0]?.text ?? '{}';
    const env = JSON.parse(text) as { ok: boolean; data?: { ok: boolean; runId: string } };
    expect(env.ok).toBe(true);
    expect(env.data?.ok).toBe(true);
    expect(env.data?.runId).toMatch(/^run:/);
  });

  it('re-running tools is idempotent (migration not re-applied destructively)', async () => {
    // A second get_run_id with the same slug should produce a fresh runId
    // (per get_run_id's runs-table semantics) without re-running migrations.
    // This indirectly proves migrate is idempotent — if it ran destructively,
    // the projects row would have been wiped.
    const args = { projectSlug: 'boot-test', cwd: dataDir, confirmRegister: true };
    const r1 = await h.client.callTool({ name: 'get_run_id', arguments: args });
    const r2 = await h.client.callTool({ name: 'get_run_id', arguments: args });
    const e1 = JSON.parse((r1.content as Array<{ text?: string }>)[0]?.text ?? '{}') as { ok: boolean };
    const e2 = JSON.parse((r2.content as Array<{ text?: string }>)[0]?.text ?? '{}') as { ok: boolean };
    expect(e1.ok).toBe(true);
    expect(e2.ok).toBe(true);
  });
});
