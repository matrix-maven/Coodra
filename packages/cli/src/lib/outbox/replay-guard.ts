import { insertAuditEventSync, lookupRunId, resolveNativeSessionRun, type SqliteHandle } from '@coodra/db';
import type { FailureCategory } from '@coodra/shared/queue-safety';

/**
 * Checks for a replayed job, shared by the operator's replay and by a worker
 * that takes over an interrupted one, so neither path can write somewhere the
 * job does not belong.
 */

export interface ReplayRow {
  readonly id: string;
  readonly queue: string;
  readonly org_id: string | null;
  readonly project_id: string | null;
  readonly run_id: string | null;
  readonly attempts: number;
  /** Unix seconds. */
  readonly created_at: number;
}

export type RefusalReason = 'missing_dependency' | 'ownership_mismatch' | 'superseded';

export interface Refusal {
  readonly eligibility: RefusalReason;
  readonly detail: string;
}

const text = (value: unknown): string | null => (typeof value === 'string' && value.length > 0 ? value : null);
const distinct = (...values: unknown[]): string[] => [
  ...new Set(values.map(text).filter((v): v is string => v !== null)),
];

const mismatch = (detail: string): Refusal => ({ eligibility: 'ownership_mismatch', detail });
const missing = (detail: string): Refusal => ({ eligibility: 'missing_dependency', detail });
const superseded = (detail: string): Refusal => ({ eligibility: 'superseded', detail });

/**
 * Work out the one project and Run the job would be written to, then hold every
 * identifier the job supplies against it. Nulls stay null; nothing is inferred
 * from the current directory. Returns null when there is no contradiction.
 */
export async function checkReplayTarget(
  db: SqliteHandle,
  row: ReplayRow,
  payload: Record<string, unknown>,
): Promise<Refusal | null> {
  const resolution = (payload.resolution ?? {}) as Record<string, unknown>;
  const projects = distinct(row.project_id, payload.projectId, resolution.projectId);
  const sessions = distinct(payload.sessionId, resolution.sessionId);
  const runs = distinct(row.run_id, payload.runId, resolution.runId);
  const harnesses = distinct(payload.harness, payload.agentType).filter((h) => h !== 'unknown');

  if (projects.length > 1) return mismatch('The job and its payload name different projects.');
  if (sessions.length > 1) return mismatch('The job and its payload name different sessions.');
  if (harnesses.length > 1) return mismatch('The payload names two different agents.');

  let [projectId] = projects;
  const [sessionId] = sessions;
  const [harness] = harnesses;

  // The Run the handler would choose, which is not always one the job names.
  const explicitRun = text(payload.runId) ?? text(resolution.runId);
  let derived: string | null = null;
  if (row.queue === 'session_close' || resolution.kind === 'session_lookup') {
    if (projectId !== undefined && sessionId !== undefined) derived = await lookupRunId(db, projectId, sessionId);
  } else if (row.queue === 'native_telemetry' && explicitRun === null && sessionId !== undefined && harness) {
    if (text(payload.projectId) === null) {
      derived = (await resolveNativeSessionRun(db, sessionId, harness))?.runId ?? null;
    } else {
      const found = db.raw
        .prepare('SELECT id FROM runs WHERE project_id = ? AND session_id = ? AND agent_type = ?')
        .get(payload.projectId, sessionId, harness) as { id: string } | undefined;
      derived = found?.id ?? null;
    }
  }

  const targets = distinct(...runs, derived);
  if (targets.length > 1) return mismatch('The job names one Run and would be written to another.');
  const [runId] = targets;
  if (row.run_id !== null && explicitRun === null && derived === null) {
    return mismatch('The job names a Run that its payload would not be written to.');
  }

  const orgs = distinct(row.org_id, payload.orgId, resolution.orgId);
  if (runId !== undefined) {
    const run = db.raw.prepare('SELECT project_id, session_id, agent_type FROM runs WHERE id = ?').get(runId) as
      | { project_id: string | null; session_id: string; agent_type: string }
      | undefined;
    if (run === undefined) return missing('The Run no longer exists.');
    if (projectId !== undefined && run.project_id !== projectId) return mismatch('The Run belongs to another project.');
    if (sessionId !== undefined && run.session_id !== sessionId) return mismatch('The Run belongs to another session.');
    if (harness !== undefined && run.agent_type !== 'unknown' && run.agent_type !== harness) {
      return mismatch('The Run belongs to another agent.');
    }
    projectId ??= run.project_id ?? undefined;
  }

  if (projectId !== undefined) {
    const project = db.raw.prepare('SELECT org_id FROM projects WHERE id = ?').get(projectId) as
      | { org_id: string | null }
      | undefined;
    if (project === undefined) return missing('The project no longer exists.');
    orgs.push(...distinct(project.org_id));
  }
  if (new Set(orgs).size > 1) return mismatch('The job belongs to a different organisation than its target.');

  return row.queue === 'session_close' ? checkClose(db, row, derived) : null;
}

/** A close applies only to the Run as it was when the close was queued. */
function checkClose(db: SqliteHandle, row: ReplayRow, runId: string | null): Refusal | null {
  if (runId === null) return missing('There is no Run for this session to close.');
  const run = db.raw.prepare('SELECT started_at, ended_at FROM runs WHERE id = ?').get(runId) as {
    started_at: number;
    ended_at: number | null;
  };
  if (row.created_at < run.started_at) return superseded('This close was queued before the Run started.');
  // Already applied by the interrupted attempt.
  if (run.ended_at === row.created_at) return null;
  if (run.ended_at !== null && run.ended_at > row.created_at) return superseded('The Run has since ended later.');
  const newer = db.raw
    .prepare('SELECT 1 FROM run_events WHERE run_id = ? AND created_at > ? LIMIT 1')
    .get(runId, row.created_at);
  return newer === undefined ? null : superseded('The session was active after this close was queued.');
}

export type ReplayAuditResult = 'selected' | 'recovered' | 'failed' | 'refused';

/** Selection, time, outcome and category only. */
export function auditReplay(
  db: SqliteHandle,
  subject: { readonly id: string; readonly queue?: string; readonly attempts?: number },
  result: ReplayAuditResult,
  category: FailureCategory | string,
): void {
  insertAuditEventSync(db, {
    eventType: 'queue.replay',
    subjectTable: 'pending_jobs',
    subjectId: subject.id.slice(0, 128),
    action: 'replay',
    result,
    reason: category,
    metadata: subject.queue === undefined ? {} : { queue: subject.queue, attempts: subject.attempts },
  });
}

/**
 * Finish a claimed replay. Every claim raises `attempts`, so the value taken at
 * claim time identifies the claimant: one whose lease was taken over changes
 * nothing and records nothing. The queue change and its audit outcome commit
 * together. Returns whether this claimant finished the job.
 */
export function finalizeReplay(
  db: SqliteHandle,
  claim: ReplayRow,
  end:
    | { readonly result: 'recovered' }
    | { readonly result: 'failed' | 'refused'; readonly category: string; readonly error: string; readonly at: number },
): boolean {
  const mine = "WHERE id = ? AND status = 'picked' AND attempts = ?";
  return db.raw.transaction(() => {
    const changed =
      end.result === 'recovered'
        ? db.raw.prepare(`DELETE FROM pending_jobs ${mine}`).run(claim.id, claim.attempts).changes
        : db.raw
            .prepare(`UPDATE pending_jobs SET status = 'dead', failed_at = ?, last_error = ? ${mine}`)
            .run(end.at, end.error, claim.id, claim.attempts).changes;
    if (changed !== 1) return false;
    auditReplay(db, claim, end.result, end.result === 'recovered' ? 'none' : end.category);
    return true;
  })();
}
