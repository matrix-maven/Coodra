import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createDb, migrateSqlite, type SqliteHandle } from '@coodra/db';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let db: SqliteHandle;
let tmp: string;

vi.mock('@/lib/db', () => ({ createWebDb: () => db }));

import { retryAllDeadJobs, retryDeadJob } from '@/lib/queries/sync';

/** The dashboard must not requeue audit jobs past the checks `coodra queue replay` makes. */

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'web-sync-'));
  db = createDb({ kind: 'local', sqlite: { path: join(tmp, 'data.db') } }) as SqliteHandle;
  migrateSqlite(db.db);
  for (const [id, queue] of [
    ['audit', 'run_event'],
    ['cloud', 'sync_to_cloud'],
  ]) {
    db.raw
      .prepare("INSERT INTO pending_jobs (id, queue, payload, status, run_after) VALUES (?, ?, '{}', 'dead', 0)")
      .run(id, queue);
  }
});

afterEach(() => {
  db.close();
  rmSync(tmp, { recursive: true, force: true });
});

const status = (id: string) =>
  (db.raw.prepare('SELECT status FROM pending_jobs WHERE id = ?').get(id) as { status: string }).status;

describe('dashboard retry', () => {
  it('leaves audit jobs dead, singly and in bulk', async () => {
    expect(await retryDeadJob('audit')).toBe(0);
    expect(await retryAllDeadJobs('run_event')).toBe(0);
    expect(status('audit')).toBe('dead');
  });

  it('still retries cloud sync jobs', async () => {
    expect(await retryDeadJob('cloud')).toBe(1);
    expect(status('cloud')).toBe('pending');
  });
});
