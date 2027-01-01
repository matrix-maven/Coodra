import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { insertRun, migrateSqlite, type SqliteHandle, sqliteSchema } from '@coodra/db';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { runQueueCommand } from '../../../src/commands/queue.js';
import { openLocalDb } from '../../../src/lib/open-local-db.js';
import { createOutboxDispatchHandler } from '../../../src/lib/outbox/dispatcher.js';
import { AUDIT_QUEUE_KINDS } from '../../../src/lib/outbox/types.js';
import { OutboxWorker } from '../../../src/lib/outbox/worker.js';
import { inspectJob, listJobs, queueStatus, replayJob } from '../../../src/lib/queue/recovery.js';

/** COOD-125 — inspection and selective replay of dead-lettered jobs. Synthetic data only. */

const SECRET = 'SYNTHETIC-SECRET-5c1f';
const QUEUED_AT = Math.floor(Date.parse('2026-03-01T10:00:00Z') / 1000);

let tmp: string;
let db: SqliteHandle;

beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), 'queue-recovery-'));
  db = await openLocalDb(join(tmp, 'data.db'), { loadVecExtension: true });
  migrateSqlite(db.db);
  for (const [id, slug] of [
    ['p1', 'alpha'],
    ['p2', 'beta'],
  ] as const) {
    await db.db.insert(sqliteSchema.projects).values({ id, slug, name: slug, orgId: '__solo__' });
  }
  await insertRun(db, { id: 'run-1', projectId: 'p1', sessionId: 's1', agentType: 'claude_code', mode: 'solo' });
  await insertRun(db, { id: 'run-2', projectId: 'p2', sessionId: 's1', agentType: 'codex', mode: 'solo' });
});

afterEach(() => {
  db.close();
  rmSync(tmp, { recursive: true, force: true });
});

interface Seed {
  readonly queue?: string;
  readonly payload?: unknown;
  readonly raw?: string;
  readonly status?: string;
  readonly lastError?: string | null;
  readonly projectId?: string | null;
  readonly runId?: string | null;
}

function seed(id: string, over: Seed = {}): void {
  db.raw
    .prepare(
      `INSERT INTO pending_jobs (id, project_id, run_id, queue, payload, attempts, status, run_after, failed_at, last_error, created_at)
       VALUES (?, ?, ?, ?, ?, 6, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      over.projectId ?? null,
      over.runId ?? null,
      over.queue ?? 'run_event',
      over.raw ?? JSON.stringify(over.payload ?? runEvent(`row-${id}`)),
      over.status ?? 'dead',
      QUEUED_AT,
      QUEUED_AT + 60,
      over.lastError === undefined ? `FOREIGN KEY constraint failed ${SECRET}` : over.lastError,
      QUEUED_AT,
    );
}

function runEvent(rowId: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    v: 1,
    rowId,
    phase: 'pre',
    toolName: 'Bash',
    toolUseId: `use-${rowId}`,
    toolInput: SECRET,
    outcome: null,
    resolution: { kind: 'session_lookup', sessionId: 's1', projectId: 'p1' },
    ...over,
  };
}

const telemetry = (rowId: string) => ({
  v: 1,
  rowId,
  projectId: 'p1',
  runId: 'run-1',
  harness: 'claude_code',
  source: 'otlp_logs',
  eventName: 'claude_code.api_request',
  sourceTimeUnixNano: '1772359200000000000',
  sourceTimeMs: 1772359200000,
  sessionId: 's1',
  costKind: 'provider_estimate',
  attributesJson: '{}',
  receivedAt: '2026-03-01T10:00:00.000Z',
  inputTokens: 100,
  outputTokens: 20,
  costUsdMicros: 500,
});

const count = (table: string): number =>
  (db.raw.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;
const jobRow = (id: string) => db.raw.prepare('SELECT * FROM pending_jobs WHERE id = ?').get(id);
const snapshot = () => JSON.stringify(db.raw.prepare('SELECT * FROM pending_jobs ORDER BY id').all());

describe('queue status and list (R1)', () => {
  it('counts pending, processing, expired and dead accurately and bounds the list', () => {
    seed('a');
    seed('b');
    seed('c', { status: 'pending' });
    seed('d', { status: 'picked' });
    seed('e', { status: 'picked' });
    db.raw.prepare('UPDATE pending_jobs SET picked_at = ? WHERE id = ?').run(Math.floor(Date.now() / 1000), 'd');
    db.raw.prepare('UPDATE pending_jobs SET picked_at = ? WHERE id = ?').run(QUEUED_AT, 'e');
    expect(queueStatus(db)).toEqual([
      { queue: 'run_event', replaySupported: true, pending: 1, processing: 1, processingLeaseExpired: 1, dead: 2 },
    ]);
    const listed = listJobs(db, { deadOnly: true, limit: 1 });
    expect([listed.jobs.length, listed.total]).toEqual([1, 2]);
    expect(listJobs(db, { deadOnly: false, limit: 10_000 }).limit).toBe(500);
    expect(JSON.stringify(listJobs(db, { deadOnly: false }))).not.toContain(SECRET);
  });
});

describe('eligibility (R1, R3)', () => {
  const cases: Array<[string, Seed, string]> = [
    ['a valid job', {}, 'eligible'],
    ['a pending job', { status: 'pending' }, 'not_dead'],
    ['a sync job', { queue: 'sync_to_cloud', payload: { v: 1 } }, 'unsupported_queue'],
    ['broken JSON', { raw: `{${SECRET}` }, 'invalid_payload'],
    ['a missing field', { payload: { v: 1, rowId: 'x' } }, 'invalid_payload'],
    ['an unknown version', { payload: { v: 9 } }, 'invalid_payload'],
    [
      'a missing project',
      { payload: runEvent('x', { resolution: { kind: 'session_lookup', sessionId: 's1', projectId: 'gone' } }) },
      'missing_dependency',
    ],
    [
      'a missing Run',
      { payload: runEvent('x', { resolution: { kind: 'pre_resolved', runId: 'gone' } }) },
      'missing_dependency',
    ],
    ['a Run from another project', { payload: { ...telemetry('x'), runId: 'run-2' } }, 'ownership_mismatch'],
    ['a row owned by another project', { projectId: 'p2' }, 'ownership_mismatch'],
    ['a null Run', { payload: runEvent('x', { resolution: { kind: 'pre_resolved', runId: null } }) }, 'eligible'],
    [
      'a null project and Run',
      { queue: 'native_telemetry', payload: { ...telemetry('x'), projectId: null, runId: null, sessionId: 'nobody' } },
      'eligible',
    ],
    [
      'a close for a session with no Run',
      { queue: 'session_close', payload: { v: 1, projectId: 'p1', sessionId: 'none' } },
      'missing_dependency',
    ],
  ];
  it.each(cases)('reports %s as %s and writes nothing', async (_name, over, expected) => {
    seed('j', over);
    const before = snapshot();
    const result = await replayJob(db, 'j', { dryRun: true });
    expect(result.outcome === 'dry_run' && result.report.eligibility).toBe(expected);
    expect(JSON.stringify(result)).not.toContain(SECRET);
    expect(snapshot()).toBe(before);
    expect([count('run_events'), count('native_telemetry_events'), count('audit_events')]).toEqual([0, 0, 0]);
  });

  it('refuses an ineligible job, audits the refusal and leaves the row untouched', async () => {
    seed('j', { payload: { v: 1 } });
    const before = snapshot();
    const result = await replayJob(db, 'j', { dryRun: false });
    expect(result).toMatchObject({ outcome: 'refused', eligibility: 'invalid_payload' });
    expect(snapshot()).toBe(before);
    expect(db.raw.prepare('SELECT result, reason FROM audit_events').all()).toEqual([
      { result: 'refused', reason: 'invalid_payload' },
    ]);
  });

  it('distinguishes a missing id', async () => {
    expect(await inspectJob(db, 'nope')).toBeNull();
    expect(await replayJob(db, 'nope', { dryRun: false })).toMatchObject({ eligibility: 'not_found' });
  });

  it('refuses a close that the session has since outlived', async () => {
    db.raw
      .prepare(
        "INSERT INTO run_events (id, run_id, phase, tool_name, tool_use_id, tool_input, created_at) VALUES ('later','run-1','pre','Bash','u','{}',?)",
      )
      .run(QUEUED_AT + 3600);
    seed('j', { queue: 'session_close', payload: { v: 1, projectId: 'p1', sessionId: 's1' } });
    expect(await inspectJob(db, 'j')).toMatchObject({ eligibility: 'superseded' });
  });
});

describe('replay (R2, R4, R7)', () => {
  it('recovers only the selected job, keeps identity, time and attribution, and audits it', async () => {
    seed('j');
    seed('other');
    const other = jobRow('other');
    const result = await replayJob(db, 'j', { dryRun: false });
    expect(result.outcome).toBe('recovered');
    expect(db.raw.prepare('SELECT id, run_id, created_at FROM run_events').all()).toEqual([
      { id: 'row-j', run_id: 'run-1', created_at: QUEUED_AT },
    ]);
    expect(jobRow('j')).toBeUndefined();
    expect(jobRow('other')).toEqual(other);
    const audit = db.raw.prepare('SELECT * FROM audit_events ORDER BY rowid').all() as Array<Record<string, unknown>>;
    expect(audit.map((a) => [a.subject_id, a.result, a.reason])).toEqual([
      ['j', 'selected', 'missing_dependency'],
      ['j', 'recovered', 'none'],
    ]);
    expect(JSON.stringify(audit)).not.toContain(SECRET);
  });

  it.each([
    [
      'policy_decision',
      'policy_decisions',
      {
        v: 1,
        projectId: 'p1',
        sessionId: 's1',
        agentType: 'claude_code',
        eventType: 'PreToolUse',
        toolName: 'Bash',
        toolInputSnapshot: '{}',
        permissionDecision: 'allow',
        reason: 'ok',
        matchedRuleId: null,
        resolution: { kind: 'pre_resolved', runId: 'run-1' },
      },
    ],
    [
      'memory_access',
      'memory_access_events',
      {
        v: 1,
        rowId: 'm1',
        channel: 'pull',
        site: 'get_recipe',
        memoryType: 'recipe',
        triggerType: 'tool_call',
        resolution: { kind: 'pre_resolved', runId: 'run-1' },
      },
    ],
  ])('recovers a %s job with its original time', async (queue, table, payload) => {
    seed('j', { queue, payload });
    expect((await replayJob(db, 'j', { dryRun: false })).outcome).toBe('recovered');
    expect(db.raw.prepare(`SELECT created_at FROM ${table}`).all()).toEqual([{ created_at: QUEUED_AT }]);
  });

  it('opens a missing Run with the queued time and closes it with the queued time', async () => {
    seed('open', {
      queue: 'session_open',
      payload: { v: 1, rowId: 'run-9', projectId: 'p1', sessionId: 's9', agentType: 'codex', mode: 'solo' },
    });
    seed('close', { queue: 'session_close', payload: { v: 1, projectId: 'p1', sessionId: 's9' } });
    expect((await replayJob(db, 'open', { dryRun: false })).outcome).toBe('recovered');
    expect((await replayJob(db, 'close', { dryRun: false })).outcome).toBe('recovered');
    expect(db.raw.prepare("SELECT started_at, ended_at, status FROM runs WHERE id = 'run-9'").get()).toEqual({
      started_at: QUEUED_AT,
      ended_at: QUEUED_AT,
      status: 'completed',
    });
  });
});

describe('duplicates, races and interruption (R5, R6)', () => {
  const totals = () =>
    db.raw
      .prepare(
        'SELECT count(*) AS n, sum(input_tokens) AS input, sum(cost_usd_micros) AS cost FROM native_telemetry_events',
      )
      .get();
  const once = { n: 1, input: 100, cost: 500 };
  const seedTelemetry = (id: string) => seed(id, { queue: 'native_telemetry', payload: telemetry('nt-1') });

  it('counts an event once however many jobs and replays carry it', async () => {
    seedTelemetry('j');
    seedTelemetry('duplicate');
    expect((await replayJob(db, 'j', { dryRun: false })).outcome).toBe('recovered');
    expect(await replayJob(db, 'j', { dryRun: false })).toMatchObject({ outcome: 'refused', eligibility: 'not_found' });
    expect((await replayJob(db, 'duplicate', { dryRun: false })).outcome).toBe('recovered');
    expect(totals()).toEqual(once);
  });

  it('lets one of two racing operators and a live worker apply the job once', async () => {
    seedTelemetry('j');
    const second = await openLocalDb(join(tmp, 'data.db'), { loadVecExtension: true });
    const worker = new OutboxWorker({
      db: second,
      dispatchHandler: createOutboxDispatchHandler({ db: second }),
      queueFilter: AUDIT_QUEUE_KINDS,
    });
    try {
      const results = await Promise.all([
        replayJob(db, 'j', { dryRun: false }),
        replayJob(second, 'j', { dryRun: false }),
      ]);
      await worker.tick();
      expect(results.map((r) => r.outcome).sort()).toEqual(['recovered', 'refused']);
      expect(totals()).toEqual(once);
      expect(count('pending_jobs')).toBe(0);
    } finally {
      await worker.stop();
      second.close();
    }
  });

  it('can be retried after dying between the write and the acknowledgement', async () => {
    seedTelemetry('j');
    await expect(
      replayJob(db, 'j', { dryRun: false }, { beforeAcknowledge: () => Promise.reject(new Error('killed')) }),
    ).rejects.toThrow('killed');
    expect(jobRow('j')).toMatchObject({ status: 'picked' });
    // While the lease is fresh nobody else may take it.
    expect(await replayJob(db, 'j', { dryRun: false })).toMatchObject({ outcome: 'refused', eligibility: 'not_dead' });
    const later = { now: () => Date.now() + 60_000 };
    expect((await replayJob(db, 'j', { dryRun: false }, later)).outcome).toBe('recovered');
    expect(totals()).toEqual(once);
  });

  it('lets a worker finish an interrupted replay and keep the original time', async () => {
    seed('j');
    await expect(
      replayJob(db, 'j', { dryRun: false }, { beforeAcknowledge: () => Promise.reject(new Error('killed')) }),
    ).rejects.toThrow();
    db.raw.prepare('DELETE FROM run_events').run(); // as if it died before the write
    const worker = new OutboxWorker({
      db,
      dispatchHandler: createOutboxDispatchHandler({ db }),
      clock: () => Date.now() + 60_000,
    });
    await worker.tick();
    await worker.stop();
    expect(db.raw.prepare('SELECT id, created_at FROM run_events').all()).toEqual([
      { id: 'row-j', created_at: QUEUED_AT },
    ]);
    expect(count('pending_jobs')).toBe(0);
  });
});

describe('coodra queue command (R7)', () => {
  async function run(action: 'status' | 'list' | 'inspect' | 'replay', id?: string, options = {}) {
    let output = '';
    let code = -1;
    await runQueueCommand(action, id, options, {
      coodraHome: tmp,
      writeStdout: (c) => {
        output += c;
      },
      writeStderr: (c) => {
        output += c;
      },
      exit: ((c: number) => {
        code = c;
      }) as (c: number) => never,
    });
    return { output, code };
  }

  it('never prints payloads or stored errors, in text or JSON', async () => {
    seed('j');
    seed('bad', { raw: `{${SECRET}` });
    for (const json of [false, true]) {
      for (const [action, id, extra] of [
        ['status'],
        ['list', undefined, { dead: true }],
        ['inspect', 'j'],
        ['inspect', 'bad'],
        ['replay', 'j', { dryRun: true }],
        ['replay', 'bad'],
      ] as const) {
        const { output } = await run(action, id, { json, ...extra });
        expect(output).not.toContain(SECRET);
        if (json) expect(() => JSON.parse(output)).not.toThrow();
      }
    }
  });

  it('exits non-zero when a job cannot be replayed', async () => {
    seed('bad', { payload: { v: 1 } });
    expect((await run('replay', 'bad')).code).toBe(1);
    expect((await run('inspect', 'missing')).code).toBe(1);
    expect((await run('status')).code).toBe(0);
    expect((await run('list', undefined, { limit: 'x' })).code).toBe(1);
  });
});
