import { type DbHandle, scheduleDurableWrite } from '@coodra/db';
import { createLogger } from '@coodra/shared';

import { requireActorIdentityForTeamMode } from './actor-identity.js';

const log = createLogger('mcp-server.checkpoint-team');

type SqliteDb = Extract<DbHandle, { kind: 'sqlite' }>;

/**
 * COOD-133: checkpoint, evidence and binding tools run on the local SQLite store in both solo and team mode
 * (the MCP server never writes Postgres directly; the sync daemon carries rows to the cloud).
 *
 * Team mode boundary: the caller must hold a verified identity, and a Run created by another user (a
 * teammate's Run pulled from the cloud) is treated as not found, so nobody reads, freezes or binds a
 * teammate's evidence or invents authorship over it. Runs created on this machine carry no creator stamp and
 * are the caller's own.
 */
export type TeamRunAccess =
  | { readonly kind: 'ok' }
  | { readonly kind: 'auth_required'; readonly howToFix: string }
  | { readonly kind: 'foreign_run' };

export async function checkpointRunAccess(db: SqliteDb, mode: 'solo' | 'team', runId: string): Promise<TeamRunAccess> {
  if (mode !== 'team') return { kind: 'ok' };
  const auth = await requireActorIdentityForTeamMode();
  if (auth.kind === 'auth_required') return { kind: 'auth_required', howToFix: auth.howToFix };
  const row = db.raw.prepare('SELECT created_by_user_id FROM runs WHERE id = ?').get(runId) as
    | { created_by_user_id: string | null }
    | undefined;
  const creator = row?.created_by_user_id ?? null;
  if (creator !== null && auth.actor !== null && creator !== auth.actor.userId) return { kind: 'foreign_run' };
  return { kind: 'ok' };
}

/**
 * In team mode, enqueue a `sync_to_cloud` job for each snapshot of a source Run. The job id encodes the
 * snapshot's status and request count, so a retry of the same state collapses while every state change is
 * pushed. The cloud side never regresses a covered/bypassed snapshot. Failure is logged, not thrown: local
 * coverage stays authoritative and a later change re-enqueues.
 */
export async function enqueueCheckpointSync(db: SqliteDb, sourceRunId: string): Promise<void> {
  if (process.env.COODRA_MODE !== 'team') return;
  try {
    const rows = db.raw
      .prepare('SELECT id, status, attempts, project_id FROM checkpoint_snapshots WHERE source_run_id = ?')
      .all(sourceRunId) as Array<{ id: string; status: string; attempts: number; project_id: string }>;
    for (const row of rows) {
      await scheduleDurableWrite(db, {
        id: `ckpt_sync:${row.id}:${row.status}:${row.attempts}`,
        queue: 'sync_to_cloud',
        payload: { v: 1 as const, table: 'checkpoint_snapshots', lookup: { kind: 'id', value: row.id } },
        projectId: row.project_id,
        runId: sourceRunId,
      });
    }
  } catch (err) {
    log.warn(
      { event: 'checkpoint_sync_enqueue_failed', sourceRunId, err: err instanceof Error ? err.message : String(err) },
      'checkpoint snapshot sync enqueue failed; local coverage is unaffected and a later change re-enqueues',
    );
  }
}
