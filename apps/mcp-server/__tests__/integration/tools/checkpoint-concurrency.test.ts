import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSqliteDb, migrateSqlite, type SqliteHandle } from '@coodra/db';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { bypassSnapshot, planStopCheckpoint, recordContinuationRequest } from '../../../src/lib/checkpoint.js';

/**
 * Verification finding R4: the budget check and the reservation were separate statements, so another process
 * (a second hook transport on the same data.db) could act between them. A second connection stands in for that
 * process and acts at exactly that point; it must be locked out rather than read the unreserved state.
 */
describe('checkpoint request reservation across database connections', () => {
  let dir: string;
  let first: SqliteHandle;
  let other: SqliteHandle;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'coodra-ckpt-race-'));
    first = createSqliteDb({ path: join(dir, 'data.db') });
    migrateSqlite(first.db);
    first.raw.prepare("INSERT INTO projects (id,slug,name,org_id) VALUES ('p','p','p','__solo__')").run();
    first.raw
      .prepare(
        "INSERT INTO runs (id,project_id,session_id,agent_type,mode,status) VALUES ('r','p','s','claude_code','solo','in_progress')",
      )
      .run();
    const evidence = {
      v: 1,
      source: {
        runId: 'r',
        sessionId: 's',
        agentType: 'claude_code',
        eventPhase: 'post',
        toolUseId: 't',
        subagentId: null,
        subagentType: null,
        observedAt: new Date(1000).toISOString(),
        workPackAssociation: 'unknown',
      },
      executionStatus: 'succeeded',
      inputState: 'captured',
      outputState: 'omitted',
      exclusion: null,
    };
    first.raw
      .prepare(
        "INSERT INTO run_events (id,run_id,phase,tool_name,tool_use_id,tool_input,created_at) VALUES ('e','r','post','Write','t',?,1)",
      )
      .run(JSON.stringify({ input: {}, evidence }));
    other = createSqliteDb({ path: join(dir, 'data.db') });
    other.raw.pragma('busy_timeout = 0'); // fail at once instead of waiting for the lock
  });
  afterEach(async () => {
    first.close();
    other.close();
    await rm(dir, { recursive: true, force: true });
  });

  /** Run `action` on the other connection just before the first one reserves its request. */
  function interleave(action: () => unknown): { result: () => unknown } {
    const prepare = first.raw.prepare.bind(first.raw);
    let outcome: unknown = 'not reached';
    first.raw.prepare = ((sql: string) => {
      if (sql.includes('attempts = attempts + 1')) {
        first.raw.prepare = prepare;
        try {
          outcome = action();
        } catch (err) {
          outcome = (err as { code?: string }).code;
        }
      }
      return prepare(sql);
    }) as typeof first.raw.prepare;
    return { result: () => outcome };
  }
  const stop = (db: SqliteHandle) => planStopCheckpoint(db, 'p', 'r', new Date());
  const spent = () =>
    (first.raw.prepare('SELECT sum(attempts) AS n FROM checkpoint_snapshots').get() as { n: number }).n;
  const snapshotId = () => (first.raw.prepare('SELECT id FROM checkpoint_snapshots').get() as { id: string }).id;

  it('a concurrent Stop cannot spend the same request twice', () => {
    expect(stop(first)).toMatchObject({ action: 'request', attempt: 1 });
    const concurrent = interleave(() => stop(other));
    expect(stop(first)).toMatchObject({ action: 'request', attempt: 2 });
    expect(concurrent.result()).toBe('SQLITE_BUSY');
    expect(stop(other)).toMatchObject({ action: 'bypass' });
    expect(spent()).toBe(2);
  });

  it('a direct reservation is atomic too', () => {
    stop(first);
    const id = snapshotId();
    const concurrent = interleave(() => recordContinuationRequest(other, id));
    expect(recordContinuationRequest(first, id)).toEqual({ allowed: true, attempt: 2 });
    expect(concurrent.result()).toBe('SQLITE_BUSY');
    expect(recordContinuationRequest(other, id)).toEqual({ allowed: false, reason: 'exhausted' });
    expect(spent()).toBe(2);
  });

  it('a bypass cannot commit between the check and the reservation, and holds afterwards', () => {
    stop(first);
    const id = snapshotId();
    const concurrent = interleave(() => bypassSnapshot(other, id, new Date()));
    expect(stop(first)).toMatchObject({ action: 'request', attempt: 2 });
    expect(concurrent.result()).toBe('SQLITE_BUSY');
    expect(bypassSnapshot(other, id, new Date())).toBe(true);
    expect(stop(first)).toMatchObject({ action: 'none', why: 'bypassed' });
    expect(spent()).toBe(2);
  });
});
