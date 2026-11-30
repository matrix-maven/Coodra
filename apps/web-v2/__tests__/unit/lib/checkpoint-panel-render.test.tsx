import { createDb, type DbHandle, migrateSqlite } from '@coodra/db';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

let handle: DbHandle;
vi.mock('@/lib/db', () => ({ createWebDb: () => handle }));

const { RunCheckpointPanel } = await import('@/app/runs/[id]/RunCheckpointPanel');

describe('RunCheckpointPanel server render (COOD-117)', () => {
  beforeAll(() => {
    handle = createDb({ kind: 'local', mode: 'solo', sqlite: { path: ':memory:', skipPragmas: true } });
    if (handle.kind !== 'sqlite') throw new Error('sqlite required');
    migrateSqlite(handle.db);
    const r = handle.raw;
    r.prepare("INSERT INTO projects (id, slug, org_id, name) VALUES ('p', 'proj', 'org', 'Project')").run();
    r.prepare(
      "INSERT INTO runs (id, project_id, session_id, agent_type, mode, status) VALUES ('run', 'p', 's', 'claude_code', 'solo', 'in_progress'), ('empty', 'p', 's2', 'claude_code', 'solo', 'in_progress')",
    ).run();
    const envelope = (exec: string) =>
      JSON.stringify({
        evidence: {
          v: 1,
          source: {
            runId: 'run',
            sessionId: 's',
            agentType: 'claude_code',
            eventPhase: 'post',
            toolUseId: 't',
            subagentId: null,
            subagentType: null,
            observedAt: new Date().toISOString(),
            workPackAssociation: 'unknown',
          },
          executionStatus: exec,
          inputState: 'captured',
          outputState: 'truncated',
          exclusion: null,
        },
      });
    const ev = r.prepare(
      "INSERT INTO run_events (id, run_id, phase, tool_name, tool_use_id, tool_input, outcome, created_at) VALUES (?, 'run', 'post', 'Edit', ?, ?, 'allow', 1)",
    );
    ev.run('e1', 'k1', envelope('succeeded'));
    ev.run('e2', 'k2', envelope('succeeded'));
    r.prepare(
      `INSERT INTO checkpoint_snapshots (id, project_id, source_run_id, evidence_json, evidence_digest, omissions_json, status, attempts, created_at)
       VALUES ('ckpt_bypassed_1', 'p', 'run', '[{"id":"e2","tool":"Edit","execution":"succeeded"}]', 'd', '{}', 'bypassed', 2, 1)`,
    ).run();
  });
  afterAll(() => {
    if (handle.kind === 'sqlite') handle.close();
  });

  it('renders evidence, uncovered work and an explicit bypass', async () => {
    const html = renderToStaticMarkup(await RunCheckpointPanel({ runId: 'run' }));
    expect(html).toContain('Capture and checkpoints');
    expect(html).toContain('includes successful edits');
    expect(html).toContain('bypassed');
    expect(html).toContain('(1 uncovered)');
    expect(html).toContain('<span class="muted">none</span>');
  });

  it('renders nothing for a Run with no lifecycle evidence', async () => {
    expect(await RunCheckpointPanel({ runId: 'empty' })).toBeNull();
  });
});
