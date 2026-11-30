import { createDb, type DbHandle, migrateSqlite } from '@coodra/db';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { getRunCheckpointDiagnostics } from '@/lib/queries/checkpoints';

describe('run checkpoint diagnostics query (COOD-117)', () => {
  let handle: DbHandle;
  beforeEach(() => {
    handle = createDb({ kind: 'local', mode: 'solo', sqlite: { path: ':memory:', skipPragmas: true } });
    if (handle.kind !== 'sqlite') throw new Error('sqlite required');
    migrateSqlite(handle.db);
    handle.raw.prepare("INSERT INTO projects (id, slug, org_id, name) VALUES ('p', 'proj', 'org', 'Project')").run();
    handle.raw
      .prepare(
        "INSERT INTO runs (id, project_id, session_id, agent_type, mode, status) VALUES ('run', 'p', 's', 'claude_code', 'solo', 'in_progress')",
      )
      .run();
  });
  afterEach(() => {
    if (handle.kind === 'sqlite') handle.close();
  });

  it('returns null for an unknown Run and empty, supported diagnostics for a Run without evidence', async () => {
    expect(await getRunCheckpointDiagnostics('missing', handle)).toBeNull();
    const d = await getRunCheckpointDiagnostics('run', handle);
    expect(d?.supported).toBe(true);
    expect(d?.capture.evidence).toBe(0);
    expect(d?.snapshots).toEqual([]);
  });

  it('reports unsupported instead of failing on a store without the checkpoint migration', async () => {
    if (handle.kind !== 'sqlite') throw new Error('sqlite required');
    handle.raw.prepare('DROP TABLE checkpoint_snapshots').run();
    expect((await getRunCheckpointDiagnostics('run', handle))?.supported).toBe(false);
  });

  it('counts legacy rows without an envelope separately and does not treat them as uncovered evidence', async () => {
    if (handle.kind !== 'sqlite') throw new Error('sqlite required');
    handle.raw
      .prepare(
        "INSERT INTO run_events (id, run_id, phase, tool_name, tool_use_id, tool_input, outcome, created_at) VALUES ('e1', 'run', 'post', 'Write', 'k1', '{}', 'allow', 1)",
      )
      .run();
    const d = await getRunCheckpointDiagnostics('run', handle);
    expect(d?.capture.withoutEnvelope).toBe(1);
    expect(d?.coverage.uncovered).toBe(0);
  });

  it('reports a covered snapshot with its pack and server-stamped author', async () => {
    if (handle.kind !== 'sqlite') throw new Error('sqlite required');
    handle.raw
      .prepare(
        `INSERT INTO context_packs (id, run_id, project_id, title, content, source, meta, created_at)
         VALUES ('cp1', 'run', 'p', 'Recap', 'body', 'agent', ?, 1)`,
      )
      .run(
        JSON.stringify({
          checkpoint: {
            snapshotId: 'ck1',
            evidenceDigest: 'd',
            author: {
              runId: 'other',
              transportSessionId: 't',
              agentType: 'claude_code',
              identitySource: 'transport_binding',
            },
          },
        }),
      );
    handle.raw
      .prepare(
        `INSERT INTO checkpoint_snapshots (id, project_id, source_run_id, evidence_json, evidence_digest, omissions_json, status, attempts, context_pack_id, created_at)
         VALUES ('ck1', 'p', 'run', '[{"id":"e9","tool":"Write","execution":"succeeded"}]', 'd', '{"queuePending":1}', 'covered', 1, 'cp1', 1)`,
      )
      .run();
    const d = await getRunCheckpointDiagnostics('run', handle);
    expect(d?.snapshots[0]).toMatchObject({
      status: 'covered',
      evidenceCount: 1,
      stillUncovered: 0,
      pendingAtIssue: 1,
      contextPackTitle: 'Recap',
      authoredElsewhere: true,
    });
    expect(d?.snapshots[0]?.author?.runId).toBe('other');
  });
});
