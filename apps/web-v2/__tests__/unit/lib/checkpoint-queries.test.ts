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

  it('reports native usage in the covered snapshot authoring window, in the authoring session, and unknown cost as unknown', async () => {
    if (handle.kind !== 'sqlite') throw new Error('sqlite required');
    const r = handle.raw;
    r.prepare(
      "INSERT INTO runs (id, project_id, session_id, agent_type, mode, status) VALUES ('author', 'p', 'author-session', 'claude_code', 'solo', 'in_progress')",
    ).run();
    r.prepare(
      `INSERT INTO context_packs (id, run_id, project_id, title, content, source, meta, created_at) VALUES ('cp2', 'run', 'p', 'Recovered', 'b', 'agent', ?, 200)`,
    ).run(
      JSON.stringify({
        checkpoint: { author: { runId: 'author', agentType: 'claude_code', identitySource: 'transport_binding' } },
      }),
    );
    r.prepare(
      `INSERT INTO checkpoint_snapshots (id, project_id, source_run_id, evidence_json, evidence_digest, omissions_json, status, attempts, context_pack_id, created_at, resolved_at)
       VALUES ('ck2', 'p', 'run', '[]', 'd', '{}', 'covered', 1, 'cp2', 100, 200)`,
    ).run();
    const tel = r.prepare(
      `INSERT INTO native_telemetry_events (id, harness, source, event_name, source_time_unix_nano, source_time_ms, session_id, model, attempt, agent_id, input_tokens, output_tokens, cost_usd_micros, cost_kind, attributes_json)
       VALUES (?, 'claude_code', 'otlp_logs', ?, '1', ?, ?, 'claude-sonnet-5-5', ?, ?, 10, 5, ?, ?, '{}')`,
    );
    tel.run('t1', 'claude_code.api_request', 150_000, 'author-session', 1, null, 2000, 'provider_estimate');
    tel.run('t2', 'claude_code.api_request', 160_000, 'author-session', 2, 'agent-1', 3000, 'provider_estimate');
    tel.run('t3', 'claude_code.api_request', 170_000, 'author-session', 1, null, null, 'unavailable');
    tel.run('t4', 'claude_code.api_request', 300_000, 'author-session', 1, null, 9999, 'provider_estimate'); // outside
    tel.run('t5', 'claude_code.api_request', 150_000, 's', 1, null, 9999, 'provider_estimate'); // source session, not author
    const d = await getRunCheckpointDiagnostics('run', handle);
    const u = d?.snapshots.find((s) => s.id === 'ck2')?.authoringUsage;
    expect(u).toMatchObject({
      observed: true,
      modelRequests: 3,
      retriedRequests: 1,
      subagentRequests: 1,
      inputTokens: 30,
      estimatedCostUsdMicros: 5000,
      requestsWithoutCost: 1,
      models: ['claude-sonnet-5-5'],
    });
  });
});
