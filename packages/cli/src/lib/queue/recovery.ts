import { insertAuditEvent, lookupRunId, type SqliteHandle } from '@coodra/db';

import { createOutboxDispatchHandler } from '../outbox/dispatcher.js';
import type { OutboxDispatchOutcome, OutboxJob } from '../outbox/types.js';
import { AUDIT_QUEUE_KINDS } from '../outbox/types.js';
import { LEASE_MS_DEFAULT, REPLAY_MARKER } from '../outbox/worker.js';

/**
 * Operator recovery for dead-lettered `pending_jobs` rows (COOD-125).
 *
 * One job at a time, chosen by id. Nothing here selects, replays or deletes
 * jobs in bulk. Payloads and raw error strings never leave this module: they
 * can carry prompt or tool content.
 */

export const LIST_LIMIT_DEFAULT = 50;
export const LIST_LIMIT_MAX = 500;

/** Queues whose destination writes are idempotent, so a replay is safe. */
const REPLAYABLE = new Set<string>(AUDIT_QUEUE_KINDS);

export type FailureCategory =
  | 'none'
  | 'invalid_payload'
  | 'unsupported_version'
  | 'unknown_queue'
  | 'missing_dependency'
  | 'constraint_violation'
  | 'database_busy'
  | 'storage_error'
  | 'other';

export type Eligibility =
  | 'eligible'
  | 'not_found'
  | 'not_dead'
  | 'unsupported_queue'
  | 'invalid_payload'
  | 'missing_dependency'
  | 'ownership_mismatch'
  | 'superseded'
  | 'rejected';

export interface JobView {
  readonly id: string;
  readonly queue: string;
  readonly state: 'pending' | 'processing' | 'processing_lease_expired' | 'dead';
  readonly attempts: number;
  readonly createdAt: string;
  readonly failedAt: string | null;
  readonly failure: FailureCategory;
}

export interface JobReport extends JobView {
  readonly eligibility: Eligibility;
  readonly detail: string;
  readonly nextAction: string;
}

export interface QueueStatusRow {
  readonly queue: string;
  readonly replaySupported: boolean;
  readonly pending: number;
  readonly processing: number;
  readonly processingLeaseExpired: number;
  readonly dead: number;
}

export type ReplayResult =
  | { readonly outcome: 'dry_run'; readonly report: JobReport }
  | { readonly outcome: 'refused'; readonly report: JobReport | null; readonly eligibility: Eligibility }
  | { readonly outcome: 'recovered'; readonly report: JobReport }
  | { readonly outcome: 'failed'; readonly report: JobReport; readonly failure: FailureCategory };

interface Row {
  readonly id: string;
  readonly org_id: string | null;
  readonly project_id: string | null;
  readonly run_id: string | null;
  readonly queue: string;
  readonly payload: string;
  readonly attempts: number;
  readonly status: string;
  readonly picked_at: number | null;
  readonly failed_at: number | null;
  readonly last_error: string | null;
  readonly created_at: number;
}

interface Verdict {
  readonly eligibility: Eligibility;
  readonly detail: string;
}

export interface RecoveryOptions {
  readonly now?: () => number;
  /** Test seam: runs after the destination write and before the job is removed. */
  readonly beforeAcknowledge?: () => void | Promise<void>;
}

export function categorizeFailure(lastError: string | null): FailureCategory {
  if (lastError === null || lastError === '') return 'none';
  const text = lastError.startsWith(REPLAY_MARKER) ? lastError.slice(REPLAY_MARKER.length) : lastError;
  if (/unsupported payload version/i.test(text)) return 'unsupported_version';
  if (/unknown queue|wrong_queue/i.test(text)) return 'unknown_queue';
  if (/payload (not|missing)|not valid JSON|missing required|unknown channel/i.test(text)) return 'invalid_payload';
  if (/FOREIGN KEY|row not found/i.test(text)) return 'missing_dependency';
  if (/constraint/i.test(text)) return 'constraint_violation';
  if (/SQLITE_BUSY|database is locked/i.test(text)) return 'database_busy';
  if (/SQLITE_FULL|SQLITE_IOERR|SQLITE_READONLY|ENOSPC|EACCES|EPERM/i.test(text)) return 'storage_error';
  return 'other';
}

export function queueStatus(db: SqliteHandle, options: RecoveryOptions = {}): QueueStatusRow[] {
  const expiry = leaseExpirySec(options);
  const rows = db.raw
    .prepare(
      `SELECT queue,
              sum(status = 'pending') AS pending,
              sum(status = 'picked' AND (picked_at IS NULL OR picked_at >= ?)) AS processing,
              sum(status = 'picked' AND picked_at < ?) AS expired,
              sum(status = 'dead') AS dead
         FROM pending_jobs GROUP BY queue ORDER BY queue`,
    )
    .all(expiry, expiry) as Array<{
    queue: string;
    pending: number;
    processing: number;
    expired: number | null;
    dead: number;
  }>;
  return rows.map((r) => ({
    queue: r.queue,
    replaySupported: REPLAYABLE.has(r.queue),
    pending: r.pending,
    processing: r.processing,
    processingLeaseExpired: r.expired ?? 0,
    dead: r.dead,
  }));
}

export function listJobs(
  db: SqliteHandle,
  filter: { readonly deadOnly: boolean; readonly limit?: number },
  options: RecoveryOptions = {},
): { readonly jobs: JobView[]; readonly total: number; readonly limit: number } {
  const limit = Math.min(Math.max(Math.trunc(filter.limit ?? LIST_LIMIT_DEFAULT), 1), LIST_LIMIT_MAX);
  const where = filter.deadOnly ? "WHERE status = 'dead'" : '';
  const total = (db.raw.prepare(`SELECT count(*) AS n FROM pending_jobs ${where}`).get() as { n: number }).n;
  const rows = db.raw
    .prepare(`SELECT * FROM pending_jobs ${where} ORDER BY coalesce(failed_at, created_at) DESC, id LIMIT ?`)
    .all(limit) as Row[];
  return { jobs: rows.map((row) => view(row, options)), total, limit };
}

export async function inspectJob(
  db: SqliteHandle,
  id: string,
  options: RecoveryOptions = {},
): Promise<JobReport | null> {
  const row = readRow(db, id);
  if (row === null) return null;
  return report(row, await evaluate(db, row, options), options);
}

async function applyReplay(
  db: SqliteHandle,
  id: string,
  args: { readonly dryRun: boolean },
  options: RecoveryOptions = {},
): Promise<ReplayResult> {
  const row = readRow(db, id);
  if (row === null) return { outcome: 'refused', report: null, eligibility: 'not_found' };
  const verdict = await evaluate(db, row, options);

  if (args.dryRun) {
    return { outcome: 'dry_run', report: report(row, verdict, options) };
  }
  if (verdict.eligibility !== 'eligible') {
    await audit(db, row, 'refused', verdict.eligibility);
    return { outcome: 'refused', report: report(row, verdict, options), eligibility: verdict.eligibility };
  }

  // Claim. Only one of two racing operators matches; a live worker never claims a fresh lease.
  const nowSec = Math.floor(clock(options) / 1000);
  const claimed = db.raw
    .prepare(
      `UPDATE pending_jobs
          SET status = 'picked', picked_at = ?, attempts = attempts + 1,
              last_error = CASE WHEN last_error LIKE '[replay] %' THEN last_error
                                ELSE '${REPLAY_MARKER}' || coalesce(last_error, '') END
        WHERE id = ?
          AND (status = 'dead' OR (status = 'picked' AND picked_at < ? AND last_error LIKE '[replay] %'))`,
    )
    .run(nowSec, id, leaseExpirySec(options)).changes;
  if (claimed !== 1) {
    const current = readRow(db, id);
    const late: Verdict =
      current === null
        ? { eligibility: 'not_found', detail: 'Another replay already completed this job.' }
        : { eligibility: 'not_dead', detail: 'Another replay or worker holds this job.' };
    return {
      outcome: 'refused',
      report: current === null ? null : report(current, late, options),
      eligibility: late.eligibility,
    };
  }
  await audit(db, row, 'selected', categorizeFailure(row.last_error));

  // Recheck after the claim: dependencies may have changed since the first read.
  const recheck = await evaluate(db, row, options);
  const outcome: OutboxDispatchOutcome =
    recheck.eligibility === 'eligible'
      ? await dispatch(db, row)
      : { status: 'permanent_failure', error: 'eligibility changed' };

  if (outcome.status === 'success') {
    await options.beforeAcknowledge?.();
    db.raw.prepare('DELETE FROM pending_jobs WHERE id = ?').run(id);
    await audit(db, row, 'recovered', 'none');
    return {
      outcome: 'recovered',
      report: {
        ...view(row, options),
        eligibility: 'eligible',
        detail: 'The record is stored and the job was removed.',
        nextAction: 'None.',
      },
    };
  }

  const failure = categorizeFailure(outcome.error);
  db.raw
    .prepare("UPDATE pending_jobs SET status = 'dead', failed_at = ?, last_error = ? WHERE id = ?")
    .run(nowSec, outcome.error, id);
  await audit(db, row, 'failed', failure);
  const after = readRow(db, id) ?? row;
  return { outcome: 'failed', failure, report: report(after, await evaluate(db, after, options), options) };
}

/**
 * The rehearsal holds a write transaction across awaits, so two replays in one
 * process would block each other. Separate processes are serialized by SQLite.
 */
let turn: Promise<unknown> = Promise.resolve();

/**
 * Replay one dead job. A dry run applies the real handler inside a transaction
 * that is always rolled back, so it validates exactly what a replay would do
 * and writes nothing.
 */
export function replayJob(
  db: SqliteHandle,
  id: string,
  args: { readonly dryRun: boolean },
  options: RecoveryOptions = {},
): Promise<ReplayResult> {
  const result = turn.then(() => applyReplay(db, id, args, options));
  turn = result.catch(() => undefined);
  return result;
}

function clock(options: RecoveryOptions): number {
  return (options.now ?? Date.now)();
}

function leaseExpirySec(options: RecoveryOptions): number {
  return Math.floor((clock(options) - LEASE_MS_DEFAULT) / 1000);
}

function readRow(db: SqliteHandle, id: string): Row | null {
  return (db.raw.prepare('SELECT * FROM pending_jobs WHERE id = ?').get(id) as Row | undefined) ?? null;
}

function view(row: Row, options: RecoveryOptions): JobView {
  const state =
    row.status === 'picked'
      ? row.picked_at !== null && row.picked_at < leaseExpirySec(options)
        ? 'processing_lease_expired'
        : 'processing'
      : row.status === 'dead'
        ? 'dead'
        : 'pending';
  return {
    id: row.id,
    queue: row.queue,
    state,
    attempts: row.attempts,
    createdAt: new Date(row.created_at * 1000).toISOString(),
    failedAt: row.failed_at === null ? null : new Date(row.failed_at * 1000).toISOString(),
    failure: categorizeFailure(row.last_error),
  };
}

function report(row: Row, verdict: Verdict, options: RecoveryOptions): JobReport {
  return { ...view(row, options), ...verdict, nextAction: nextAction(row, verdict.eligibility) };
}

function nextAction(row: Row, eligibility: Eligibility): string {
  switch (eligibility) {
    case 'eligible':
      return `Review, then run \`coodra queue replay ${row.id}\`.`;
    case 'not_found':
      return 'Check the id with `coodra queue list`.';
    case 'not_dead':
      return row.status === 'pending'
        ? 'No replay needed. A running service will process it (`coodra status`).'
        : 'Wait. If the lease has expired, start the services with `coodra start`.';
    case 'unsupported_queue':
      return 'Replay is not supported for this queue. Keep the job for diagnosis.';
    case 'missing_dependency':
      return 'Restore or recreate the missing project or Run first, then inspect again.';
    default:
      return 'Do not replay. Keep the job for diagnosis.';
  }
}

async function evaluate(db: SqliteHandle, row: Row, options: RecoveryOptions): Promise<Verdict> {
  const interrupted =
    row.status === 'picked' &&
    row.last_error?.startsWith(REPLAY_MARKER) === true &&
    row.picked_at !== null &&
    row.picked_at < leaseExpirySec(options);
  // A row this process just claimed is 'picked' only in the database; `row` still reads 'dead'.
  if (row.status !== 'dead' && !interrupted) {
    return { eligibility: 'not_dead', detail: 'Only dead-lettered jobs can be replayed.' };
  }
  if (!REPLAYABLE.has(row.queue)) {
    return { eligibility: 'unsupported_queue', detail: 'This queue has no supported replay.' };
  }

  let payload: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(row.payload);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('shape');
    payload = parsed as Record<string, unknown>;
  } catch {
    return { eligibility: 'invalid_payload', detail: 'The stored payload is not a JSON object.' };
  }

  const association = await checkAssociation(db, row, payload);
  if (association !== null) return association;

  const trial = await rehearse(db, row);
  if (trial.status === 'success') return { eligibility: 'eligible', detail: describeEffect(db, row, payload) };
  const category = categorizeFailure(trial.error);
  if (category === 'invalid_payload' || category === 'unsupported_version') {
    return { eligibility: 'invalid_payload', detail: 'The handler rejects this payload.' };
  }
  if (category === 'missing_dependency') {
    return { eligibility: 'missing_dependency', detail: 'A record this job refers to does not exist.' };
  }
  return { eligibility: 'rejected', detail: `The handler could not apply it (${category}).` };
}

const text = (value: unknown): string | null => (typeof value === 'string' && value.length > 0 ? value : null);

/** The job may only be applied to the project and Run it names. Nothing is inferred from the current directory. */
async function checkAssociation(db: SqliteHandle, row: Row, payload: Record<string, unknown>): Promise<Verdict | null> {
  const resolution = (payload.resolution ?? {}) as Record<string, unknown>;
  const projectId = text(payload.projectId) ?? text(resolution.projectId);
  const sessionId = text(payload.sessionId) ?? text(resolution.sessionId);
  const runId = text(payload.runId) ?? text(resolution.runId);
  const mismatch = (detail: string): Verdict => ({ eligibility: 'ownership_mismatch', detail });

  if (row.project_id !== null && projectId !== null && row.project_id !== projectId) {
    return mismatch('The job and its payload name different projects.');
  }
  if (row.run_id !== null && runId !== null && row.run_id !== runId) {
    return mismatch('The job and its payload name different Runs.');
  }

  if (projectId !== null) {
    const project = db.raw.prepare('SELECT org_id FROM projects WHERE id = ?').get(projectId) as
      | { org_id: string | null }
      | undefined;
    if (project === undefined) return { eligibility: 'missing_dependency', detail: 'The project no longer exists.' };
    if (row.org_id !== null && project.org_id !== null && row.org_id !== project.org_id) {
      return mismatch('The job belongs to a different organisation than the project.');
    }
  }

  if (runId !== null) {
    const run = db.raw.prepare('SELECT project_id, session_id FROM runs WHERE id = ?').get(runId) as
      | { project_id: string | null; session_id: string }
      | undefined;
    if (run === undefined) return { eligibility: 'missing_dependency', detail: 'The Run no longer exists.' };
    if (projectId !== null && run.project_id !== projectId) return mismatch('The Run belongs to another project.');
    if (sessionId !== null && run.session_id !== sessionId) return mismatch('The Run belongs to another session.');
  }

  if (row.queue === 'session_close' && projectId !== null && sessionId !== null) {
    const sessionRun = await lookupRunId(db, projectId, sessionId);
    if (sessionRun === null) {
      return { eligibility: 'missing_dependency', detail: 'There is no Run for this session to close.' };
    }
    const newer = db.raw
      .prepare('SELECT 1 FROM run_events WHERE run_id = ? AND created_at > ? LIMIT 1')
      .get(sessionRun, row.created_at);
    if (newer !== undefined) {
      return { eligibility: 'superseded', detail: 'The session was active after this close was queued.' };
    }
  }
  return null;
}

/** What a successful replay will do, in words that carry no payload content. */
function describeEffect(db: SqliteHandle, row: Row, payload: Record<string, unknown>): string {
  const resolution = (payload.resolution ?? {}) as Record<string, unknown>;
  if (resolution.kind === 'session_lookup') {
    const found = db.raw
      .prepare('SELECT 1 FROM runs WHERE project_id = ? AND session_id = ?')
      .get(text(resolution.projectId), text(resolution.sessionId));
    if (found === undefined) return 'Valid. No Run exists for its session, so it will be stored without one.';
  }
  return `Valid. Replaying applies one ${row.queue} record with its original time.`;
}

function toJob(row: Row): OutboxJob {
  return {
    id: row.id,
    queue: row.queue,
    payload: JSON.parse(row.payload) as unknown,
    attempts: row.attempts + 1,
    sourceTime: new Date(row.created_at * 1000),
  };
}

async function dispatch(db: SqliteHandle, row: Row): Promise<OutboxDispatchOutcome> {
  try {
    return await createOutboxDispatchHandler({ db })(toJob(row));
  } catch (err) {
    return { status: 'transient_failure', error: err instanceof Error ? err.message : String(err) };
  }
}

async function rehearse(db: SqliteHandle, row: Row): Promise<OutboxDispatchOutcome> {
  db.raw.exec('SAVEPOINT queue_rehearsal');
  try {
    return await dispatch(db, row);
  } finally {
    db.raw.exec('ROLLBACK TO queue_rehearsal');
    db.raw.exec('RELEASE queue_rehearsal');
  }
}

/** Selection, time, outcome and category only. */
async function audit(
  db: SqliteHandle,
  row: Row,
  result: 'selected' | 'recovered' | 'failed' | 'refused',
  category: string,
): Promise<void> {
  await insertAuditEvent(db, {
    eventType: 'queue.replay',
    subjectTable: 'pending_jobs',
    subjectId: row.id,
    action: 'replay',
    result,
    reason: category,
    metadata: { queue: row.queue, attempts: row.attempts },
  });
}
