import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { insertRun, migrateSqlite, type SqliteHandle, sqliteSchema } from '@coodra/db';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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

// Codex QA of b9768b6 — findings A1 to A5 and the serialized-attributes gap.

const resolved = (runId: string | null) => ({ kind: 'pre_resolved', runId });
const apply = (id: string, options = {}) => replayJob(db, id, { dryRun: false }, options);
const auditResults = (id: string) =>
  (
    db.raw.prepare('SELECT result FROM audit_events WHERE subject_id = ? ORDER BY rowid').all(id) as Array<{
      result: string;
    }>
  ).map((r) => r.result);
const destinationCounts = () => [count('run_events'), count('native_telemetry_events')];
const crash = { beforeAcknowledge: () => Promise.reject(new Error('killed')) };
const takeOver = async (leaseAgeMs = 60_000) => {
  const worker = new OutboxWorker({
    db,
    dispatchHandler: createOutboxDispatchHandler({ db }),
    queueFilter: AUDIT_QUEUE_KINDS,
    clock: () => Date.now() + leaseAgeMs,
  });
  await worker.tick();
  await worker.stop();
};

describe('A1 — replay never writes to another Run', () => {
  const cases: Array<[string, Seed]> = [
    ['a p1 job referencing a p2 Run', { projectId: 'p1', payload: runEvent('x', { resolution: resolved('run-2') }) }],
    ['a job Run that differs from the session Run', { runId: 'run-2', payload: runEvent('x') }],
    [
      'telemetry from another harness',
      { queue: 'native_telemetry', payload: { ...telemetry('x'), harness: 'codex', runId: 'run-1' } },
    ],
    [
      'project-less telemetry that would bind outside the job project',
      {
        queue: 'native_telemetry',
        projectId: 'p1',
        payload: { ...telemetry('x'), projectId: null, runId: null, harness: 'codex' },
      },
    ],
    [
      'a job that names a Run its payload leaves unattributed',
      { runId: 'run-1', payload: runEvent('x', { resolution: resolved(null) }) },
    ],
    [
      'a memory access naming another session',
      {
        queue: 'memory_access',
        payload: {
          v: 1,
          rowId: 'm',
          channel: 'pull',
          site: 'get_recipe',
          memoryType: 'recipe',
          triggerType: 'tool_call',
          sessionId: 's2',
          resolution: resolved('run-1'),
        },
      },
    ],
  ];
  it.each(cases)('refuses %s and keeps the job', async (_name, over) => {
    seed('j', over);
    const before = snapshot();
    expect(await apply('j')).toMatchObject({ outcome: 'refused', eligibility: 'ownership_mismatch' });
    expect(snapshot()).toBe(before);
    expect([...destinationCounts(), count('memory_access_events')]).toEqual([0, 0, 0]);
  });

  it('checks again when a worker resumes an interrupted replay', async () => {
    seed('j', { projectId: 'p1', payload: runEvent('x', { resolution: resolved('run-1') }) });
    await expect(apply('j', crash)).rejects.toThrow('killed');
    db.raw.prepare('DELETE FROM run_events').run();
    db.raw.prepare("UPDATE runs SET project_id = 'p2', session_id = 'moved' WHERE id = 'run-1'").run();
    await takeOver();
    expect(count('run_events')).toBe(0);
    expect(jobRow('j')).toMatchObject({ status: 'dead' });
    expect(auditResults('j')).toEqual(['selected', 'refused']);
  });
});

describe('A2 — a conflicting record id does not consume the job', () => {
  const job = (id: string, over: Record<string, unknown>) =>
    seed(id, { queue: 'native_telemetry', payload: { ...telemetry('same'), ...over } });

  it('keeps a job whose id is already used by different work', async () => {
    job('first', {});
    job('second', { projectId: 'p2', runId: 'run-2', harness: 'codex', inputTokens: 321 });
    expect((await apply('first')).outcome).toBe('recovered');
    expect(await apply('second')).toMatchObject({ outcome: 'refused', eligibility: 'conflict' });
    expect(jobRow('second')).toMatchObject({ status: 'dead' });
    expect(db.raw.prepare('SELECT input_tokens FROM native_telemetry_events').all()).toEqual([{ input_tokens: 100 }]);
  });

  it('accepts a duplicate whose attribution was filled in after capture', async () => {
    job('first', {});
    job('late', { projectId: null, runId: null });
    expect((await apply('first')).outcome).toBe('recovered');
    expect((await apply('late')).outcome).toBe('recovered');
    expect(count('native_telemetry_events')).toBe(1);
  });

  it.each([
    ['run_event', runEvent('dup'), runEvent('dup', { toolName: 'Write' })],
    ['run_event', runEvent('dup'), runEvent('dup', { toolInput: 'different' })],
    [
      'memory_access',
      {
        v: 1,
        rowId: 'm',
        channel: 'pull',
        site: 'a',
        memoryType: 'recipe',
        triggerType: 't',
        resolution: resolved(null),
      },
      {
        v: 1,
        rowId: 'm',
        channel: 'pull',
        site: 'b',
        memoryType: 'recipe',
        triggerType: 't',
        resolution: resolved(null),
      },
    ],
    [
      'session_open',
      { v: 1, rowId: 'r9', projectId: 'p1', sessionId: 's9', agentType: 'codex', mode: 'solo' },
      { v: 1, rowId: 'r10', projectId: 'p1', sessionId: 's9', agentType: 'claude_code', mode: 'solo' },
    ],
    [
      'policy_decision',
      {
        v: 1,
        projectId: 'p1',
        sessionId: 's1',
        agentType: 'claude_code',
        eventType: 'PreToolUse',
        toolName: 'Bash',
        toolUseId: 'u1',
        toolInputSnapshot: '{}',
        permissionDecision: 'allow',
        reason: 'ok',
        matchedRuleId: null,
        resolution: resolved('run-1'),
      },
      {
        v: 1,
        projectId: 'p1',
        sessionId: 's1',
        agentType: 'claude_code',
        eventType: 'PreToolUse',
        toolName: 'Bash',
        toolUseId: 'u1',
        toolInputSnapshot: '{}',
        permissionDecision: 'deny',
        reason: 'no',
        matchedRuleId: null,
        resolution: resolved('run-1'),
      },
    ],
  ])('keeps a conflicting %s job', async (queue, first, second) => {
    seed('first', { queue, payload: first });
    seed('second', { queue, payload: second });
    expect((await apply('first')).outcome).toBe('recovered');
    expect(await apply('second')).toMatchObject({ outcome: 'refused', eligibility: 'conflict' });
    expect(jobRow('second')).toBeDefined();
  });

  it('dead-letters a conflicting job on the live worker path', async () => {
    job('first', {});
    job('second', { inputTokens: 321 });
    db.raw.prepare("UPDATE pending_jobs SET status = 'pending', attempts = 0, last_error = NULL").run();
    await takeOver(0);
    await takeOver(0);
    expect(count('native_telemetry_events')).toBe(1);
    expect(db.raw.prepare('SELECT status FROM pending_jobs').all()).toEqual([{ status: 'dead' }]);
  });
});

describe('A3 — a stale close does not close a newer Run', () => {
  const closeJob = () => seed('c', { queue: 'session_close', payload: { v: 1, projectId: 'p1', sessionId: 's1' } });
  const run1 = () => db.raw.prepare("SELECT status, ended_at FROM runs WHERE id = 'run-1'").get();
  const setRun = (startedAt: number, endedAt: number | null) =>
    db.raw.prepare("UPDATE runs SET started_at = ?, ended_at = ? WHERE id = 'run-1'").run(startedAt, endedAt);

  it.each([
    ['queued before the Run started', QUEUED_AT + 100, null],
    ['older than a known end time', QUEUED_AT - 100, QUEUED_AT + 100],
  ])('refuses a close %s', async (_name, startedAt, endedAt) => {
    setRun(startedAt, endedAt);
    closeJob();
    const before = run1();
    expect(await apply('c')).toMatchObject({ outcome: 'refused', eligibility: 'superseded' });
    expect(run1()).toEqual(before);
  });

  it('checks again when a worker takes over the expired lease', async () => {
    setRun(QUEUED_AT - 100, null);
    closeJob();
    await expect(apply('c', crash)).rejects.toThrow();
    setRun(QUEUED_AT + 100, null);
    db.raw.prepare("UPDATE runs SET status = 'in_progress' WHERE id = 'run-1'").run();
    await takeOver();
    expect(run1()).toEqual({ status: 'in_progress', ended_at: null });
    expect(jobRow('c')).toMatchObject({ status: 'dead' });
  });
});

describe('A4 — diagnostics never carry job content', () => {
  const MARKER = 'PRIVATE_MARKER_UNPARSEABLE';
  const captured = () => {
    const lines: string[] = [];
    const log = (obj: unknown) => void lines.push(JSON.stringify(obj));
    return { lines, logger: { error: log, warn: log, debug: log, info: log, child: () => undefined } as never };
  };

  it('records only a category and position for unparseable payloads', async () => {
    seed('bad', { status: 'pending', raw: `${MARKER} {`, lastError: null });
    const { lines, logger } = captured();
    const worker = new OutboxWorker({ db, logger, dispatchHandler: createOutboxDispatchHandler({ db }) });
    await worker.tick();
    await worker.stop();
    const stored = JSON.stringify(jobRow('bad'), ['last_error', 'status']);
    expect(stored).toContain('not valid JSON');
    expect(`${stored}${lines.join('')}`).not.toContain('PRIVATE');
    expect((await inspectJob(db, 'bad'))?.failure).toBe('invalid_payload');
  });

  it.each([
    [
      'a database error',
      () =>
        Object.assign(new Error(`Failed query: insert params: ${MARKER}`), {
          cause: { code: 'SQLITE_CONSTRAINT_FOREIGNKEY' },
        }),
    ],
    ['an unknown error', () => new Error(MARKER)],
  ])('redacts %s thrown by a handler', async (_name, boom) => {
    seed('j', { status: 'pending', lastError: null });
    const { lines, logger } = captured();
    const worker = new OutboxWorker({ db, logger, dispatchHandler: () => Promise.reject(boom()) });
    await worker.tick();
    await worker.stop();
    expect(`${JSON.stringify(jobRow('j'), ['last_error'])}${lines.join('')}`).not.toContain(MARKER);
  });

  it('does not echo payload values in handler rejections', async () => {
    for (const payload of [
      { v: MARKER },
      { ...runEvent('m'), channel: MARKER, site: 's', memoryType: 't', triggerType: 't' },
    ]) {
      const queue = 'v' in payload && payload.v === MARKER ? 'run_event' : 'memory_access';
      const outcome = await createOutboxDispatchHandler({ db })({ id: 'x', queue, payload, attempts: 1 });
      expect(JSON.stringify(outcome)).not.toContain(MARKER);
    }
  });
});

describe('A5 — every replay attempt ends in an audit outcome', () => {
  it('audits the outcome when a worker finishes an interrupted replay', async () => {
    seed('j');
    await expect(apply('j', crash)).rejects.toThrow();
    await takeOver();
    expect(jobRow('j')).toBeUndefined();
    expect(count('run_events')).toBe(1);
    expect(auditResults('j')).toEqual(['selected', 'recovered']);
  });

  it('returns a failed takeover to dead instead of retrying it unchecked', async () => {
    seed('j');
    await expect(apply('j', crash)).rejects.toThrow();
    const worker = new OutboxWorker({
      db,
      dispatchHandler: () => Promise.resolve({ status: 'transient_failure', error: 'database is locked' }),
      clock: () => Date.now() + 60_000,
    });
    await worker.tick();
    await worker.stop();
    expect(jobRow('j')).toMatchObject({ status: 'dead' });
    expect(auditResults('j')).toEqual(['selected', 'failed']);
  });

  it('audits a refusal for a job that is already gone', async () => {
    seed('j');
    await apply('j');
    await apply('j');
    expect(auditResults('j')).toEqual(['selected', 'recovered', 'refused']);
  });
});

describe('serialized telemetry attributes', () => {
  it.each(['bad JSON', '[1]', 'null', '{"a":{"nested":1}}'])('refuses attributesJson %s', async (attributesJson) => {
    seed('j', { queue: 'native_telemetry', payload: { ...telemetry('x'), attributesJson } });
    expect(await apply('j')).toMatchObject({ outcome: 'refused', eligibility: 'invalid_payload' });
    expect(count('native_telemetry_events')).toBe(0);
  });
});

// Codex recheck of bc260ae — A1-R2, A2-R2 and A5-R2.

const legacyEnvelope = (output: Record<string, unknown>) =>
  runEvent('native_telemetry_legacy', {
    phase: 'telemetry',
    resolution: resolved('run-1'),
    toolInput: JSON.stringify({
      output: {
        projectId: 'p1',
        harness: 'claude_code',
        eventName: 'claude_code.tool_result',
        sourceTimeUnixNano: '1772359200000000000',
        sessionId: 's1',
        costKind: 'unavailable',
        attributes: { input_tokens: 123 },
        ...output,
      },
    }),
  });

describe('A1-R2 — legacy telemetry envelopes are refused and kept', () => {
  it.each([
    ['another project and agent', { projectId: 'p2', harness: 'codex' }],
    ['a scalar-only project conflict', { projectId: 'p2' }],
    ['nested attributes', { attributes: { a: { nested: 1 } } }],
    ['a matching target', {}],
  ])('refuses an envelope with %s', async (_name, output) => {
    seed('j', { projectId: 'p1', payload: legacyEnvelope(output) });
    const before = snapshot();
    expect(await apply('j')).toMatchObject({ outcome: 'refused', eligibility: 'invalid_payload' });
    expect(snapshot()).toBe(before);
    expect(destinationCounts()).toEqual([0, 0]);
  });

  it('refuses it on the live worker too', async () => {
    seed('j', { status: 'pending', lastError: null, payload: legacyEnvelope({ projectId: 'p2' }) });
    await takeOver(0);
    expect(jobRow('j')).toMatchObject({ status: 'dead' });
    expect(destinationCounts()).toEqual([0, 0]);
  });
});

describe('A2-R2 — only equivalent work consumes a job', () => {
  const pair = async (first: Record<string, unknown>, second: Record<string, unknown>) => {
    seed('first', { queue: 'native_telemetry', payload: { ...telemetry('same'), ...first } });
    seed('second', { queue: 'native_telemetry', payload: { ...telemetry('same'), ...second } });
    expect((await apply('first')).outcome).toBe('recovered');
    return apply('second');
  };
  const unused = { inputTokens: null, costUsdMicros: null };
  const used = { inputTokens: 543, costUsdMicros: 12345 };

  it.each([
    [
      'tool identity and outcome',
      { toolUseId: 't1', toolName: 'Write', success: false },
      { toolUseId: 't2', toolName: 'Read', success: true },
    ],
    ['outcome alone', { success: false }, { success: true }],
    ['request identity', { requestId: 'r1' }, { requestId: 'r2' }],
    ['usage the stored row lacks', unused, used],
    ['usage the job lacks', used, unused],
    ['attributes', { attributesJson: '{"a":1}' }, { attributesJson: '{"a":2}' }],
  ])('keeps a job that differs in %s', async (_name, first, second) => {
    expect(await pair(first, second)).toMatchObject({ outcome: 'refused', eligibility: 'conflict' });
    expect(jobRow('second')).toMatchObject({ status: 'dead' });
    expect(count('native_telemetry_events')).toBe(1);
  });

  it('accepts an exact duplicate, with a version filled in or attributes reordered', async () => {
    const result = await pair(
      { success: true, attributesJson: '{"a":1,"b":2}' },
      { success: true, attributesJson: '{"b":2,"app.version":"2.0.0","a":1}', appVersion: '2.0.0' },
    );
    expect(result.outcome).toBe('recovered');
    expect(count('native_telemetry_events')).toBe(1);
  });

  it('fills in attribution the stored event lacks, once verified', async () => {
    seed('first', { queue: 'native_telemetry', payload: telemetry('late') });
    await apply('first');
    db.raw.prepare('UPDATE native_telemetry_events SET run_id = NULL').run();
    seed('second', { queue: 'native_telemetry', payload: telemetry('late') });
    expect((await apply('second')).outcome).toBe('recovered');
    expect(db.raw.prepare('SELECT run_id, input_tokens FROM native_telemetry_events').all()).toEqual([
      { run_id: 'run-1', input_tokens: 100 },
    ]);
  });

  it('keeps a memory access that differs in what it measured', async () => {
    const access = (bytes: number) => ({
      v: 1,
      rowId: 'm',
      channel: 'pull',
      site: 'get_recipe',
      memoryType: 'recipe',
      triggerType: 'tool_call',
      bytes,
      resolution: resolved('run-1'),
    });
    seed('first', { queue: 'memory_access', payload: access(10) });
    seed('second', { queue: 'memory_access', payload: access(20) });
    await apply('first');
    expect(await apply('second')).toMatchObject({ eligibility: 'conflict' });
  });
});

describe('A5-R2 — only the current claimant finishes a replay', () => {
  it('reports and audits one outcome when a worker takes over a slow operator', async () => {
    seed('j');
    const result = await apply('j', { beforeAcknowledge: () => takeOver(32_000) });
    expect(result).toMatchObject({ outcome: 'refused', eligibility: 'not_dead' });
    expect(auditResults('j')).toEqual(['selected', 'recovered']);
    expect(count('run_events')).toBe(1);
  });

  it.each([
    ['success', { status: 'success' } as const],
    ['failure', { status: 'transient_failure', error: 'database is locked' } as const],
  ])('ignores a stale worker %s after another claimant took over', async (_name, late) => {
    seed('j');
    await expect(apply('j', crash)).rejects.toThrow();
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const slow = new OutboxWorker({
      db,
      clock: () => Date.now() + 60_000,
      dispatchHandler: async () => {
        await held;
        return late;
      },
    });
    const first = slow.tick();
    await new Promise((resolve) => setTimeout(resolve, 20));
    // The second claimant is still working when the first one answers.
    let finish: () => void = () => undefined;
    const working = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const current = new OutboxWorker({
      db,
      clock: () => Date.now() + 120_000,
      dispatchHandler: async (job) => {
        await working;
        return createOutboxDispatchHandler({ db })(job);
      },
    });
    const second = current.tick();
    await new Promise((resolve) => setTimeout(resolve, 20));
    release();
    await first;
    expect(jobRow('j')).toMatchObject({ status: 'picked' });
    expect(auditResults('j')).toEqual(['selected']);
    finish();
    await second;
    await slow.stop();
    await current.stop();
    expect(auditResults('j')).toEqual(['selected', 'recovered']);
  });

  it('finishes once after the replaying process really exits', async () => {
    seed('j');
    const script = join(tmp, 'die.mts');
    const source = (path: string) => fileURLToPath(new URL(`../../../src/lib/${path}`, import.meta.url));
    writeFileSync(
      script,
      `import { openLocalDb } from ${JSON.stringify(source('open-local-db.ts'))};
       import { replayJob } from ${JSON.stringify(source('queue/recovery.ts'))};
       const db = await openLocalDb(${JSON.stringify(join(tmp, 'data.db'))}, { loadVecExtension: true });
       await replayJob(db, 'j', { dryRun: false }, { beforeAcknowledge: () => process.exit(9) });`,
    );
    const child = spawnSync(process.execPath, ['--import', 'tsx', script], {
      cwd: fileURLToPath(new URL('../../..', import.meta.url)),
      encoding: 'utf8',
    });
    expect(child.status, child.stderr).toBe(9);
    expect(jobRow('j')).toMatchObject({ status: 'picked' });
    await takeOver();
    expect(auditResults('j')).toEqual(['selected', 'recovered']);
    expect(count('run_events')).toBe(1);
  });
});

// Codex recheck of c7f1c9e — A2-R3.

describe('A2-R3 — a record never combines one project with another project’s Run', () => {
  const crossProject = () =>
    ['native_telemetry_events', 'memory_access_events', 'policy_decisions'].flatMap((table) =>
      db.raw
        .prepare(
          `SELECT t.id, t.project_id, t.run_id FROM ${table} t JOIN runs r ON r.id = t.run_id
           WHERE t.project_id IS NOT NULL AND t.project_id <> r.project_id`,
        )
        .all(),
    );
  const stored = () => db.raw.prepare('SELECT project_id, run_id FROM native_telemetry_events').all();
  /** s9 has one Claude Code Run, in p2. s1 gains a second one, so it is ambiguous. */
  beforeEach(async () => {
    const run = { agentType: 'claude_code', mode: 'solo' } as const;
    await insertRun(db, { ...run, id: 'run-9', projectId: 'p2', sessionId: 's9' });
    await db.db.insert(sqliteSchema.projects).values({ id: 'p3', slug: 'gamma', name: 'gamma', orgId: '__solo__' });
    await insertRun(db, { ...run, id: 'run-3', projectId: 'p3', sessionId: 's1' });
  });

  const job = (id: string, projectId: string | null, runId: string | null, sessionId: string, over: Seed = {}) =>
    seed(id, { queue: 'native_telemetry', payload: { ...telemetry('a'), projectId, runId, sessionId }, ...over });

  it.each(['s9', 's1'])('keeps the second job, project first, session %s', async (session) => {
    const run = session === 's9' ? 'run-9' : 'run-3';
    job('a1', 'p1', null, session);
    job('a2', null, run, session);
    expect((await apply('a1')).outcome).toBe('recovered');
    const before = stored();
    const queued = snapshot();
    expect(await replayJob(db, 'a2', { dryRun: true })).toMatchObject({ report: { eligibility: 'conflict' } });
    expect(snapshot()).toBe(queued);
    expect(await apply('a2')).toMatchObject({ outcome: 'refused', eligibility: 'conflict' });
    expect(jobRow('a2')).toMatchObject({ status: 'dead' });
    expect(stored()).toEqual(before);
    expect(auditResults('a2')).not.toContain('recovered');
    expect(crossProject()).toEqual([]);
  });

  it.each(['s9', 's1'])('keeps the second job, Run first, session %s', async (session) => {
    const run = session === 's9' ? 'run-9' : 'run-3';
    job('a2', null, run, session);
    job('a1', 'p1', null, session);
    expect((await apply('a2')).outcome).toBe('recovered');
    expect(await apply('a1')).toMatchObject({ outcome: 'refused', eligibility: 'conflict' });
    expect(stored()).toEqual([{ project_id: session === 's9' ? 'p2' : 'p3', run_id: run }]);
    expect(crossProject()).toEqual([]);
  });

  it.each([
    ['project then Run', ['p2', null], [null, 'run-9']],
    ['Run then project', [null, 'run-9'], ['p2', null]],
    ['the same partial job twice', [null, 'run-9'], [null, 'run-9']],
    ['no evidence then both', [null, null], ['p2', 'run-9']],
  ] as const)('accepts matching evidence: %s', async (_name, first, second) => {
    job('a1', first[0], first[1], 's9');
    job('a2', second[0], second[1], 's9');
    expect((await apply('a1')).outcome).toBe('recovered');
    expect((await apply('a2')).outcome).toBe('recovered');
    expect(stored()).toEqual([{ project_id: 'p2', run_id: 'run-9' }]);
  });

  it('leaves an ambiguous session unattributed when no job knows anything', async () => {
    job('a1', null, null, 's1');
    job('a2', null, null, 's1');
    await apply('a1');
    expect((await apply('a2')).outcome).toBe('recovered');
    expect(stored()).toEqual([{ project_id: null, run_id: null }]);
  });

  it.each([
    ['another project', 'p1', 'run-9', 's9'],
    ['another session', null, 'run-9', 's1'],
    ['another agent', null, 'run-2', 's1'],
  ] as const)('refuses a job whose own Run belongs to %s', async (_name, projectId, runId, session) => {
    job('a1', projectId, runId, session);
    expect(await apply('a1')).toMatchObject({ outcome: 'refused' });
    expect(count('native_telemetry_events')).toBe(0);
  });

  it.each([
    ['an interrupted replay', { status: 'picked', lastError: '[replay] interrupted' }],
    ['a live job', { status: 'pending', lastError: null }],
  ] as const)('holds on a worker processing %s', async (_name, state) => {
    job('a1', 'p1', null, 's9');
    await apply('a1');
    job('a2', null, 'run-9', 's9', state);
    db.raw.prepare('UPDATE pending_jobs SET picked_at = ?, attempts = 1 WHERE id = ?').run(QUEUED_AT, 'a2');
    await takeOver(0);
    expect(jobRow('a2')).toMatchObject({ status: 'dead' });
    expect(stored()).toEqual([{ project_id: 'p1', run_id: null }]);
    expect(auditResults('a2')).not.toContain('recovered');
  });

  it('lets no other writer in between checking and filling in attribution', async () => {
    job('a1', null, null, 's9', { status: 'pending', lastError: null });
    const dispatch = createOutboxDispatchHandler({ db });
    const send = (projectId: string | null, runId: string | null) =>
      dispatch({
        id: 'j',
        queue: 'native_telemetry',
        attempts: 1,
        payload: { ...telemetry('a'), projectId, runId, sessionId: 's9' },
      });
    await send(null, null);
    db.raw.prepare('UPDATE native_telemetry_events SET project_id = NULL, run_id = NULL').run();
    const other = await openLocalDb(join(tmp, 'data.db'), { loadVecExtension: true });
    other.raw.pragma('busy_timeout = 0');
    const attempts: string[] = [];
    const prepare = db.raw.prepare.bind(db.raw);
    const spy = vi.spyOn(db.raw, 'prepare').mockImplementation(((source: string) => {
      if (db.raw.inTransaction && source.includes('FROM runs')) {
        try {
          other.raw.prepare("UPDATE native_telemetry_events SET project_id = 'p1'").run();
          attempts.push('wrote');
        } catch {
          attempts.push('blocked');
        }
      }
      return prepare(source);
    }) as typeof db.raw.prepare);
    // The stored event now has neither, so this job fills in both.
    await send('p2', 'run-9');
    spy.mockRestore();
    other.close();
    expect(attempts).toEqual(['blocked']);
    expect(crossProject()).toEqual([]);
  });

  const access = (projectId: string | null, runId: string | null) => ({
    v: 1,
    rowId: 'm',
    channel: 'pull',
    site: 'get_recipe',
    memoryType: 'recipe',
    triggerType: 'tool_call',
    ...(projectId === null ? {} : { projectId }),
    resolution: resolved(runId),
  });

  it.each([
    ['project then Run', ['p1', null], [null, 'run-2']],
    ['Run then project', [null, 'run-2'], ['p1', null]],
    ['both in one job', [null, null], ['p1', 'run-2']],
  ] as const)('applies to memory access: %s', async (_name, first, second) => {
    seed('a1', { queue: 'memory_access', payload: access(first[0], first[1]) });
    seed('a2', { queue: 'memory_access', payload: access(second[0], second[1]) });
    expect((await apply('a1')).outcome).toBe('recovered');
    expect(await apply('a2')).toMatchObject({ outcome: 'refused' });
    expect(jobRow('a2')).toMatchObject({ status: 'dead' });
    expect(crossProject()).toEqual([]);
  });

  it('applies to policy decisions, including on the live worker', async () => {
    const decision = (runId: string | null) => ({
      v: 1,
      projectId: 'p1',
      sessionId: 's1',
      agentType: 'claude_code',
      eventType: 'PreToolUse',
      toolName: 'Bash',
      toolUseId: 'u1',
      toolInputSnapshot: '{}',
      permissionDecision: 'allow',
      reason: 'no_rule_matched',
      resolution: resolved(runId),
    });
    const live = { queue: 'policy_decision', status: 'pending', lastError: null } as const;
    seed('a1', { ...live, payload: decision('run-2') });
    await takeOver(0);
    expect(jobRow('a1')).toMatchObject({ status: 'dead' });
    expect(count('policy_decisions')).toBe(0);
    seed('a2', { ...live, payload: decision(null) });
    await takeOver(0);
    seed('a3', { ...live, payload: decision('run-2') });
    await takeOver(0);
    expect(jobRow('a3')).toMatchObject({ status: 'dead' });
    expect(db.raw.prepare('SELECT run_id FROM policy_decisions').all()).toEqual([{ run_id: null }]);
  });
});
