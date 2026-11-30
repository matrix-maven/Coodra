import type { DbHandle } from '@coodra/db';
import type { ToolContext } from '../../framework/tool-context.js';
import {
  bypassSnapshot,
  checkpointStatus,
  issueSnapshot,
  readSnapshot,
  type SnapshotRecord,
} from '../../lib/checkpoint.js';
import { checkpointRunAccess, enqueueCheckpointSync } from '../../lib/checkpoint-team.js';
import type { CheckpointSnapshotInput, CheckpointSnapshotOutput } from './schema.js';

export interface CheckpointSnapshotDeps {
  readonly db: DbHandle;
  readonly mode: 'solo' | 'team';
}

const LIMITATIONS = [
  'Coverage is by evidence identity in a server-issued snapshot, not by time. Later and late-arriving evidence stays uncovered.',
  'Coverage means the permitted evidence was presented and referenced by a persisted pack, not that it was understood.',
  'Pending/dead queue counts show evidence accepted but not yet readable; those events are not in the snapshot.',
];

function view(snapshot: SnapshotRecord) {
  return {
    author: snapshot.author,
    snapshotId: snapshot.id,
    evidenceDigest: snapshot.evidenceDigest,
    predecessorId: snapshot.predecessorId,
    status: snapshot.status,
    attempts: snapshot.attempts,
    evidence: [...snapshot.evidence],
    omissions: snapshot.omissions,
  };
}

export function createCheckpointSnapshotHandler({ db, mode }: CheckpointSnapshotDeps) {
  return async function checkpointSnapshot(
    input: CheckpointSnapshotInput,
    ctx: ToolContext,
  ): Promise<CheckpointSnapshotOutput> {
    if (db.kind !== 'sqlite')
      return {
        ok: false,
        error: 'unsupported_storage',
        howToFix: 'Checkpoint snapshots run on the local SQLite store (solo or team mode); this store is not SQLite.',
      };
    const access = await checkpointRunAccess(db, mode, input.sourceRunId);
    if (access.kind === 'auth_required') return { ok: false, error: 'auth_required', howToFix: access.howToFix };
    if (access.kind === 'foreign_run')
      return { ok: false, error: 'run_not_found', howToFix: 'Use a Run belonging to the requested project.' };
    const status = checkpointStatus(db, input.projectSlug, input.sourceRunId);
    if (status === null)
      return { ok: false, error: 'run_not_found', howToFix: 'Use a Run belonging to the requested project.' };
    const base = {
      ok: true as const,
      action: input.action,
      uncoveredCount: status.uncoveredCount,
      meaningful: status.meaningful,
      lastCoveredSnapshotId: status.lastCoveredSnapshotId,
      bypassed: [...status.bypassed],
      queuePending: status.queuePending,
      queueDead: status.queueDead,
      limitations: LIMITATIONS,
    };
    if (input.action === 'status') {
      const open = status.openSnapshot;
      return {
        ...base,
        snapshot: open === null ? null : view(open),
        reused: false,
        saveWith:
          open === null
            ? null
            : { runId: open.sourceRunId, checkpoint: { snapshotId: open.id, evidenceDigest: open.evidenceDigest } },
      };
    }
    if (input.action === 'bypass') {
      if (input.snapshotId === undefined || input.reason === undefined)
        return { ok: false, error: 'invalid_request', howToFix: 'bypass requires snapshotId and reason.' };
      const target = readSnapshot(db, input.snapshotId);
      if (target === null || target.sourceRunId !== input.sourceRunId || !bypassSnapshot(db, target.id, ctx.now()))
        return {
          ok: false,
          error: 'snapshot_not_open',
          howToFix: 'Only an open snapshot of this source Run can be bypassed.',
        };
      const after = readSnapshot(db, target.id);
      await enqueueCheckpointSync(db, input.sourceRunId);
      return { ...base, snapshot: after === null ? null : view(after), reused: false, saveWith: null };
    }
    const issued = issueSnapshot(db, input.projectSlug, input.sourceRunId, ctx.now());
    if (!issued.ok)
      return issued.error === 'run_not_found'
        ? { ok: false, error: 'run_not_found', howToFix: 'Use a Run belonging to the requested project.' }
        : { ok: false, error: 'nothing_uncovered', howToFix: 'All readable evidence is already covered.' };
    await enqueueCheckpointSync(db, input.sourceRunId);
    return {
      ...base,
      snapshot: view(issued.snapshot),
      reused: issued.reused,
      saveWith: {
        runId: issued.snapshot.sourceRunId,
        checkpoint: { snapshotId: issued.snapshot.id, evidenceDigest: issued.snapshot.evidenceDigest },
      },
    };
  };
}
