import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { OutboxWorker } from '@coodra/cli/lib/outbox';
import {
  createPostgresDb,
  createSqliteDb,
  ensureGlobalProject,
  ensureProject,
  migratePostgres,
  migrateSqlite,
  type PostgresHandle,
  postgresSchema as pg,
  type SqliteHandle,
  scheduleDurableWrite,
  sqliteSchema,
} from '@coodra/db';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { createSyncDispatchHandler } from '../../src/lib/dispatch.js';
import { cleanCloud } from './_helpers/clean-cloud.js';

/**
 * COOD-133 — checkpoint snapshots and their Context Packs through team sync, against real Postgres.
 * Skipped without DATABASE_URL.
 */
const databaseUrl = process.env.DATABASE_URL;
const isEnabled = typeof databaseUrl === 'string' && databaseUrl.length > 0;

let tmpDir: string;
let local: SqliteHandle;
let cloud: PostgresHandle;

(isEnabled ? describe : describe.skip)('checkpoint sync (COOD-133)', () => {
  beforeAll(async () => {
    cloud = createPostgresDb({ databaseUrl: databaseUrl as string });
    const tables = await cloud.raw<Array<{ table_name: string }>>`
      SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
    `;
    for (const t of tables) await cloud.raw.unsafe(`DROP TABLE IF EXISTS "${t.table_name}" CASCADE`);
    await cloud.raw.unsafe('DROP SCHEMA IF EXISTS drizzle CASCADE');
    await cloud.raw.unsafe('CREATE EXTENSION IF NOT EXISTS vector');
    await migratePostgres(cloud.db);
    await ensureGlobalProject(cloud);
  });
  afterAll(async () => {
    if (cloud) await cloud.close();
  });
  beforeEach(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'sync-checkpoint-'));
    local = createSqliteDb({ path: join(tmpDir, 'data.db') });
    migrateSqlite(local.db);
    await ensureGlobalProject(local);
  });
  afterEach(async () => {
    if (local) local.close();
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
    if (cloud) await cleanCloud(cloud);
  });

  const RUN = 'run:ckpt-sync:s1:abc';
  const SNAP = 'ckpt_sync_1';

  async function seed(orgId = 'org_team') {
    const project = await ensureProject(local, { slug: 'ckpt-sync', orgId, name: 'ckpt-sync' });
    local.raw
      .prepare(
        `INSERT INTO runs (id, project_id, session_id, agent_type, mode, status, started_at)
         VALUES (?, ?, 's1', 'claude_code', 'team', 'in_progress', unixepoch())`,
      )
      .run(RUN, project.id);
    local.raw
      .prepare(
        `INSERT INTO checkpoint_snapshots (id, project_id, source_run_id, evidence_json, evidence_digest, omissions_json,
           status, attempts, attempt_id, created_at)
         VALUES (?, ?, ?, '[{"id":"e1","fingerprint":"f","tool":"Write","execution":"succeeded"}]', 'digest-1', '{}',
           'issued', 1, ?, unixepoch())`,
      )
      .run(SNAP, project.id, RUN, SNAP);
    return project.id;
  }
  const enqueue = (table: string, value: string, id: string) =>
    scheduleDurableWrite(local, {
      id,
      queue: 'sync_to_cloud',
      payload: { v: 1, table, lookup: { kind: 'id', value } },
    });
  async function drain() {
    const worker = new OutboxWorker({
      db: local,
      dispatchHandler: createSyncDispatchHandler({ localDb: local, cloudDb: cloud }),
      queueFilter: ['sync_to_cloud'],
      tickMs: 60_000,
    });
    for (let i = 0; i < 20; i++) {
      const left = await local.db
        .select()
        .from(sqliteSchema.pendingJobs)
        .where(eq(sqliteSchema.pendingJobs.queue, 'sync_to_cloud'));
      if (left.every((j) => j.status === 'dead')) break;
      await worker.tick();
    }
    await worker.stop();
  }
  const cloudSnap = async () =>
    (await cloud.db.select().from(pg.checkpointSnapshots).where(eq(pg.checkpointSnapshots.id, SNAP)))[0];
  const cover = (projectId: string) => {
    const meta = JSON.stringify({ checkpoint: { snapshotId: SNAP, evidenceDigest: 'digest-1' } });
    local.raw
      .prepare(
        `INSERT INTO context_packs (id, run_id, project_id, title, content, content_excerpt, source, meta, created_at)
         VALUES ('cp_ck', ?, ?, 'Checkpoint', 'recap body', 'recap', 'agent', ?, unixepoch())`,
      )
      .run(RUN, projectId, meta);
    local.raw
      .prepare(
        `UPDATE checkpoint_snapshots SET status = 'covered', context_pack_id = 'cp_ck', pack_content_digest = 'pcd',
         author_run_id = ?, resolved_at = unixepoch() WHERE id = ?`,
      )
      .run(RUN, SNAP);
  };

  it('pushes an issued snapshot (with its Run and project), then its covered state and cited pack', async () => {
    const projectId = await seed();
    await enqueue('checkpoint_snapshots', SNAP, 'j1');
    await drain();
    expect(await cloudSnap()).toMatchObject({ status: 'issued', attempts: 1, evidenceDigest: 'digest-1' });
    expect((await cloud.db.select().from(pg.runs).where(eq(pg.runs.id, RUN))).length).toBe(1);

    cover(projectId);
    await enqueue('checkpoint_snapshots', SNAP, 'j2');
    await drain();
    expect(await cloudSnap()).toMatchObject({ status: 'covered', contextPackId: 'cp_ck', authorRunId: RUN });
    const pack = (await cloud.db.select().from(pg.contextPacks).where(eq(pg.contextPacks.id, 'cp_ck')))[0];
    expect(JSON.parse(pack?.meta ?? '{}').checkpoint).toEqual({ snapshotId: SNAP, evidenceDigest: 'digest-1' });
  });

  it('never regresses a covered cloud snapshot when a stale issued push arrives late; retries are idempotent', async () => {
    const projectId = await seed();
    cover(projectId);
    await enqueue('checkpoint_snapshots', SNAP, 'j1');
    await drain();
    // The local row is now (artificially) issued again, as a delayed job from before coverage would see it.
    local.raw
      .prepare("UPDATE checkpoint_snapshots SET status = 'issued', context_pack_id = NULL WHERE id = ?")
      .run(SNAP);
    await enqueue('checkpoint_snapshots', SNAP, 'j2');
    await enqueue('checkpoint_snapshots', SNAP, 'j3');
    await drain();
    expect(await cloudSnap()).toMatchObject({ status: 'covered', contextPackId: 'cp_ck' });
    expect((await cloud.db.select().from(pg.checkpointSnapshots)).length).toBe(1);
  });

  it('propagates an in-place bridge_auto upgrade to the cloud, but never overwrites an agent pack', async () => {
    const projectId = await seed();
    local.raw
      .prepare(
        `INSERT INTO context_packs (id, run_id, project_id, title, content, content_excerpt, source, meta, created_at)
         VALUES ('cp_auto', ?, ?, 'Auto', 'digest only', 'digest', 'bridge_auto', NULL, unixepoch())`,
      )
      .run(RUN, projectId);
    await enqueue('context_packs', 'cp_auto', 'p1');
    await drain();
    local.raw
      .prepare(
        "UPDATE context_packs SET source = 'agent', title = 'Real recap', content = 'agent body', meta = ? WHERE id = 'cp_auto'",
      )
      .run(JSON.stringify({ checkpoint: { snapshotId: SNAP, evidenceDigest: 'digest-1' } }));
    await enqueue('context_packs', 'cp_auto', 'p2');
    await drain();
    const upgraded = (await cloud.db.select().from(pg.contextPacks).where(eq(pg.contextPacks.id, 'cp_auto')))[0];
    expect(upgraded).toMatchObject({ source: 'agent', title: 'Real recap', content: 'agent body' });
    expect(JSON.parse(upgraded?.meta ?? '{}').checkpoint.snapshotId).toBe(SNAP);

    // An agent pack already in the cloud is immutable from this path.
    local.raw.prepare("UPDATE context_packs SET content = 'tampered' WHERE id = 'cp_auto'").run();
    await enqueue('context_packs', 'cp_auto', 'p3');
    await drain();
    expect((await cloud.db.select().from(pg.contextPacks).where(eq(pg.contextPacks.id, 'cp_auto')))[0]?.content).toBe(
      'agent body',
    );
  });

  it('keeps snapshots of local-only projects out of the cloud', async () => {
    await seed('__solo__');
    await enqueue('checkpoint_snapshots', SNAP, 'j1');
    await drain();
    expect(await cloudSnap()).toBeUndefined();
  });
});
