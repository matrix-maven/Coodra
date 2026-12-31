import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb, migrateSqlite } from '@coodra/db';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { extractHookOutput, sweepProbeRows } from '../../../src/doctor/checks/29-pre-tool-use-loop.js';

const envelope = {
  ok: true,
  hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'no .env' },
};

describe('doctor check 29 hook output', () => {
  it.each([
    ['structuredContent', { structuredContent: { hookOutput: envelope } }],
    ['text content', { content: [{ type: 'text', text: JSON.stringify({ hookOutput: envelope }) }] }],
  ])('reads the decision from %s', (_name, result) => {
    expect(extractHookOutput({ result })?.permissionDecision).toBe('deny');
  });
});

describe('doctor check 29 probe cleanup', () => {
  const probeSessionId = 'doctor-check-29-test';
  let dir: string;
  let dataDb: string;
  const open = () => {
    const handle = createDb({ kind: 'local', mode: 'solo', sqlite: { path: dataDb } });
    if (handle.kind !== 'sqlite') throw new Error('sqlite required');
    return handle;
  };

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'coodra-check29-'));
    dataDb = join(dir, 'data.db');
    const handle = open();
    migrateSqlite(handle.db);
    handle.raw.exec(`
      INSERT INTO projects (id, slug, org_id, name) VALUES ('p', 'p', 'o', 'P');
      INSERT INTO runs (id, project_id, session_id, agent_type, mode, status)
        VALUES ('probe', 'p', '${probeSessionId}', 'claude_code', 'solo', 'in_progress'),
               ('real', 'p', 'user-session', 'claude_code', 'solo', 'in_progress');
      INSERT INTO pending_jobs (id, queue, payload, status) VALUES
        ('mine-1', 'run_event', '{"resolution":{"runId":"probe"}}', 'pending'),
        ('mine-2', 'policy_decision', '{"runId":"probe"}', 'pending'),
        ('other-run', 'run_event', '{"resolution":{"runId":"real"}}', 'pending'),
        ('other-dead', 'run_event', '{"resolution":{"runId":"gone"}}', 'dead'),
        ('unreadable', 'run_event', 'not json', 'dead');
    `);
    handle.close();
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  const ids = (table: 'pending_jobs' | 'runs') => {
    const handle = open();
    const rows = handle.raw.prepare(`SELECT id FROM ${table} ORDER BY id`).all() as Array<{ id: string }>;
    handle.close();
    return rows.map((r) => r.id);
  };

  it("removes only the probe's queued jobs and Run", async () => {
    expect(await sweepProbeRows({ dataDb, probeSessionId })).toBeNull();
    expect(ids('pending_jobs')).toEqual(['other-dead', 'other-run', 'unreadable']);
    expect(ids('runs')).toContain('real');
    expect(ids('runs')).not.toContain('probe');
  });

  it('reports a failed cleanup and leaves the queue as it was', async () => {
    const handle = open();
    handle.raw.exec("CREATE TRIGGER no_delete BEFORE DELETE ON runs BEGIN SELECT RAISE(ABORT, 'PRIVATE'); END;");
    handle.close();
    const error = await sweepProbeRows({ dataDb, probeSessionId });
    expect(error).toMatch(/^SQLITE_/);
    expect(ids('pending_jobs')).toHaveLength(5);
  });
});
