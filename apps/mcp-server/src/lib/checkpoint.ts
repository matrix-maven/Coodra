import { createHash, randomUUID } from 'node:crypto';
import type { DbHandle } from '@coodra/db';
import {
  CHECKPOINT_LIFECYCLE_MARKERS,
  CHECKPOINT_MUTATING_TOOLS,
  lifecycleEvidenceSchema,
  type WorkPackBinding,
} from '@coodra/shared';
import { type CheckpointAuthor, checkpointAuthorSchema } from './checkpoint-author.js';

/**
 * COOD-104 — server-issued checkpoint snapshots and coverage validation (local solo SQLite).
 *
 * Coverage is membership by evidence identity, never a timestamp or an agent-supplied cursor:
 * a snapshot freezes the ids + content fingerprints of uncovered evidence the server chose;
 * only a `covered` snapshot removes those ids from "uncovered". Late arrivals with old source
 * timestamps therefore stay uncovered until a later snapshot includes them.
 */

export const MAX_SNAPSHOT_EVENTS = 200;
/** Initial request plus one retry for a stable snapshot. */
export const MAX_CONTINUATION_REQUESTS = 2;
/** Tools whose proven-successful result is meaningful mutation evidence. Shell is deliberately absent. */
/** Content-free lifecycle markers: never evidence worth a checkpoint, so repeated Stops cannot self-trigger one. */
const LIFECYCLE_MARKERS = CHECKPOINT_LIFECYCLE_MARKERS;
const MUTATING_TOOLS = CHECKPOINT_MUTATING_TOOLS;

export interface SnapshotEvidenceItem {
  readonly workPackBinding?: WorkPackBinding;
  readonly id: string;
  readonly fingerprint: string;
  readonly tool: string;
  readonly execution: 'succeeded' | 'failed' | 'unknown';
  /** Hook receipt time of the source event (epoch ms), preserved through late delivery. */
  readonly observedAtMs?: number;
}

export interface SnapshotOmissions {
  readonly queuePending: number;
  readonly queueDead: number;
  /** Uncovered v1 evidence not included because the snapshot is bounded. */
  readonly remainingUncovered: number;
  /** Rows with a v1 envelope that failed validation or belonged to another source identity. */
  readonly invalidEnvelopes: number;
}

export interface SnapshotRecord {
  readonly author: CheckpointAuthor | null;
  readonly id: string;
  readonly projectId: string;
  readonly sourceRunId: string;
  readonly predecessorId: string | null;
  readonly evidence: readonly SnapshotEvidenceItem[];
  readonly evidenceDigest: string;
  readonly omissions: SnapshotOmissions;
  readonly status: 'issued' | 'covered' | 'bypassed';
  readonly attempts: number;
  readonly attemptId: string | null;
  readonly lastRequestAt: number | null;
  readonly contextPackId: string | null;
  readonly packContentDigest: string | null;
}

export interface CheckpointStatus {
  readonly uncoveredCount: number;
  /** True when uncovered evidence contains a proven-successful mutation by a known mutating tool. */
  readonly meaningful: boolean;
  readonly queuePending: number;
  readonly queueDead: number;
  readonly lastCoveredSnapshotId: string | null;
  readonly openSnapshot: SnapshotRecord | null;
  /** Bypassed (explicitly abandoned) snapshots: evidence remains uncovered and resumable via a new `issue`. */
  readonly bypassed: readonly { readonly snapshotId: string; readonly evidenceCount: number }[];
}

type SqliteDb = Extract<DbHandle, { kind: 'sqlite' }>;

const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');

/**
 * Run a checkpoint decision and its writes as one step for every connection to this database. Several processes
 * share data.db (hook transports, the MCP server), so anything decided from a read must be written before another
 * of them can read. `immediate` takes the write lock up front; others wait on SQLite's busy timeout.
 */
function atomically<T>(db: SqliteDb, work: () => T): T {
  return db.raw.transaction(work).immediate();
}

export function digestEvidence(items: readonly SnapshotEvidenceItem[]): string {
  return sha256(items.map((item) => `${item.id}:${item.fingerprint}`).join('\n'));
}

/**
 * `resumedIds` is stored beside the omissions but is not part of them: the abandoned evidence this open
 * snapshot was explicitly issued to resume (see `abandonedIds`).
 */
function parseOmissions(json: string): { omissions: SnapshotOmissions; resumedIds: string[] } {
  const { resumedIds, ...omissions } = JSON.parse(json) as SnapshotOmissions & { resumedIds?: string[] };
  return { omissions, resumedIds: resumedIds ?? [] };
}

function storedOmissions(omissions: SnapshotOmissions, resumedIds: readonly string[]): string {
  return JSON.stringify(resumedIds.length > 0 ? { ...omissions, resumedIds } : omissions);
}

function rowToSnapshot(row: Record<string, unknown>): SnapshotRecord {
  return {
    author: null,
    id: row.id as string,
    projectId: row.project_id as string,
    sourceRunId: row.source_run_id as string,
    predecessorId: (row.predecessor_id as string | null) ?? null,
    evidence: JSON.parse(row.evidence_json as string) as SnapshotEvidenceItem[],
    evidenceDigest: row.evidence_digest as string,
    omissions: parseOmissions(row.omissions_json as string).omissions,
    status: row.status as SnapshotRecord['status'],
    attempts: row.attempts as number,
    attemptId: (row.attempt_id as string | null) ?? null,
    lastRequestAt: (row.last_request_at as number | null) ?? null,
    contextPackId: (row.context_pack_id as string | null) ?? null,
    packContentDigest: (row.pack_content_digest as string | null) ?? null,
  };
}

export function readSnapshot(db: SqliteDb, snapshotId: string): SnapshotRecord | null {
  const row = db.raw.prepare('SELECT * FROM checkpoint_snapshots WHERE id = ?').get(snapshotId) as
    | Record<string, unknown>
    | undefined;
  if (row === undefined) return null;
  const snapshot = rowToSnapshot(row);
  if (snapshot.contextPackId !== null) {
    const pack = db.raw.prepare('SELECT meta FROM context_packs WHERE id = ?').get(snapshot.contextPackId) as
      | { meta: string | null }
      | undefined;
    try {
      const author = checkpointAuthorSchema.safeParse(JSON.parse(pack?.meta ?? '{}').checkpoint?.author);
      if (author.success) return { ...snapshot, author: author.data };
    } catch {
      /* historical author identity remains unknown */
    }
  }
  return snapshot;
}

function coveredIds(db: SqliteDb, runId: string): Set<string> {
  const rows = db.raw
    .prepare("SELECT evidence_json FROM checkpoint_snapshots WHERE source_run_id = ? AND status = 'covered'")
    .all(runId) as Array<{ evidence_json: string }>;
  const ids = new Set<string>();
  for (const row of rows) for (const item of JSON.parse(row.evidence_json) as SnapshotEvidenceItem[]) ids.add(item.id);
  return ids;
}

interface UncoveredScan {
  readonly items: SnapshotEvidenceItem[];
  readonly invalidEnvelopes: number;
  readonly queuePending: number;
  readonly queueDead: number;
}

/** Uncovered privacy-reviewed v1 evidence for a source Run, oldest first, by identity. */
function scanUncovered(db: SqliteDb, run: { id: string; sessionId: string; agentType: string; projectId: string }) {
  const covered = coveredIds(db, run.id);
  const rows = db.raw
    .prepare(`SELECT id, phase, tool_name, tool_input FROM run_events
      WHERE run_id = ? AND CASE WHEN json_valid(tool_input) THEN json_extract(tool_input, '$.evidence.v') END = 1
      ORDER BY created_at ASC, id ASC`)
    .all(run.id) as Array<{ id: string; phase: string; tool_name: string; tool_input: string }>;
  const items: SnapshotEvidenceItem[] = [];
  let invalidEnvelopes = 0;
  for (const row of rows) {
    if (covered.has(row.id) || LIFECYCLE_MARKERS.has(row.tool_name)) continue;
    const parsed = lifecycleEvidenceSchema.safeParse((JSON.parse(row.tool_input) as { evidence?: unknown }).evidence);
    if (
      !parsed.success ||
      parsed.data.source.runId !== run.id ||
      parsed.data.source.sessionId !== run.sessionId ||
      parsed.data.source.agentType !== run.agentType
    ) {
      invalidEnvelopes++;
      continue;
    }
    items.push({
      ...(parsed.data.source.workPackBinding !== undefined
        ? { workPackBinding: parsed.data.source.workPackBinding }
        : {}),
      id: row.id,
      fingerprint: sha256(row.tool_input),
      tool: row.tool_name,
      // Only a post-tool receipt can carry a result; other phases cannot prove mutation.
      execution: row.phase === 'post' || row.phase === 'post_tool' ? parsed.data.executionStatus : 'unknown',
      observedAtMs: Date.parse(parsed.data.source.observedAt),
    });
  }
  const queue = db.raw
    .prepare(`SELECT
      coalesce(sum(CASE WHEN status != 'dead' THEN 1 ELSE 0 END), 0) AS pending,
      coalesce(sum(CASE WHEN status = 'dead' THEN 1 ELSE 0 END), 0) AS dead
      FROM pending_jobs WHERE queue = 'run_event' AND json_valid(payload) AND
      (json_extract(payload, '$.resolution.runId') = ? OR
       (json_extract(payload, '$.resolution.sessionId') = ? AND json_extract(payload, '$.resolution.projectId') = ?))`)
    .get(run.id, run.sessionId, run.projectId) as { pending: number; dead: number };
  return { items, invalidEnvelopes, queuePending: queue.pending, queueDead: queue.dead } satisfies UncoveredScan;
}

function loadRun(db: SqliteDb, projectSlug: string, runId: string) {
  const row = db.raw
    .prepare(`SELECT r.id, r.session_id, r.agent_type, r.project_id FROM runs r
      JOIN projects p ON p.id = r.project_id WHERE r.id = ? AND p.slug = ?`)
    .get(runId, projectSlug) as { id: string; session_id: string; agent_type: string; project_id: string } | undefined;
  return row === undefined
    ? null
    : { id: row.id, sessionId: row.session_id, agentType: row.agent_type, projectId: row.project_id };
}

export function isMeaningful(items: readonly SnapshotEvidenceItem[]): boolean {
  return items.some((item) => item.execution === 'succeeded' && MUTATING_TOOLS.has(item.tool));
}

/** Read-only: what is uncovered right now, and whether a snapshot is already open. Never advances anything. */
export function checkpointStatus(db: SqliteDb, projectSlug: string, sourceRunId: string): CheckpointStatus | null {
  const run = loadRun(db, projectSlug, sourceRunId);
  if (run === null) return null;
  const scan = scanUncovered(db, run);
  const last = db.raw
    .prepare(
      "SELECT id FROM checkpoint_snapshots WHERE source_run_id = ? AND status = 'covered' ORDER BY resolved_at DESC, created_at DESC LIMIT 1",
    )
    .get(run.id) as { id: string } | undefined;
  const covered = coveredIds(db, run.id);
  const open = (
    db.raw
      .prepare(
        "SELECT * FROM checkpoint_snapshots WHERE source_run_id = ? AND status = 'issued' ORDER BY created_at DESC, id DESC",
      )
      .all(run.id) as Array<Record<string, unknown>>
  ).find((row) => rowToSnapshot(row).evidence.some((item) => !covered.has(item.id)));
  return {
    uncoveredCount: scan.items.length,
    meaningful: isMeaningful(scan.items),
    queuePending: scan.queuePending,
    queueDead: scan.queueDead,
    lastCoveredSnapshotId: last?.id ?? null,
    openSnapshot: open === undefined ? null : rowToSnapshot(open),
    bypassed: (
      db.raw
        .prepare(
          "SELECT * FROM checkpoint_snapshots WHERE source_run_id = ? AND status = 'bypassed' ORDER BY created_at DESC, rowid DESC",
        )
        .all(run.id) as Array<Record<string, unknown>>
    ).map((row) => {
      const snap = rowToSnapshot(row);
      return { snapshotId: snap.id, evidenceCount: snap.evidence.length };
    }),
  };
}

/**
 * Evidence the automatic paths (Stop, PreCompact) treat as already decided: members of a bypassed snapshot,
 * unless an explicit `issue` made after that bypass resumed them. An open snapshot issued *before* the bypass
 * does not reopen anything, even when it overlaps. Abandoned evidence stays uncovered and resumable; it just
 * never drives another automatic request on its own.
 */
function abandonedIds(db: SqliteDb, runId: string): Set<string> {
  const rows = db.raw
    .prepare(
      "SELECT status, evidence_json, omissions_json FROM checkpoint_snapshots WHERE source_run_id = ? AND status != 'covered'",
    )
    .all(runId) as Array<{ status: string; evidence_json: string; omissions_json: string }>;
  const ids = new Set<string>();
  const resumed = new Set<string>();
  for (const row of rows) {
    if (row.status === 'bypassed')
      for (const item of JSON.parse(row.evidence_json) as SnapshotEvidenceItem[]) ids.add(item.id);
    else for (const id of parseOmissions(row.omissions_json).resumedIds) resumed.add(id);
  }
  for (const id of resumed) ids.delete(id);
  return ids;
}

/**
 * The bounded slice a snapshot freezes, kept in original order: the newest proven mutations first, then the
 * oldest remaining evidence. Mutations first, so a long read-only prefix cannot yield a request with nothing
 * meaningful in it; newest first, so work that opens a new attempt is always inside the snapshot (and the new
 * attempt gets its own snapshot and counter). Older mutations left out stay uncovered for a later snapshot.
 */
function boundedSelection(items: readonly SnapshotEvidenceItem[]): SnapshotEvidenceItem[] {
  if (items.length <= MAX_SNAPSHOT_EVENTS) return [...items];
  const newestFirst = meaningfulItems(items).sort((a, b) => (b.observedAtMs ?? 0) - (a.observedAtMs ?? 0));
  const keep = new Set(newestFirst.slice(0, MAX_SNAPSHOT_EVENTS));
  for (const item of items) {
    if (keep.size >= MAX_SNAPSHOT_EVENTS) break;
    keep.add(item);
  }
  return items.filter((item) => keep.has(item));
}

export type IssueResult =
  | { readonly ok: true; readonly snapshot: SnapshotRecord; readonly reused: boolean }
  | { readonly ok: false; readonly error: 'run_not_found' | 'nothing_uncovered' };

/**
 * Freeze a bounded slice of uncovered evidence (see `boundedSelection`). Re-issuing with identical membership
 * returns the same open snapshot (a stable authoring attempt), so repeated Stops cannot mint fresh retry budgets.
 * `automatic` (Stop, PreCompact) leaves out abandoned evidence; an explicit `issue` includes it, which resumes it.
 */
export function issueSnapshot(
  db: SqliteDb,
  projectSlug: string,
  sourceRunId: string,
  now: Date,
  options: { readonly automatic?: boolean } = {},
): IssueResult {
  return atomically(db, () => {
    const run = loadRun(db, projectSlug, sourceRunId);
    if (run === null) return { ok: false, error: 'run_not_found' };
    const scan = scanUncovered(db, run);
    const abandoned = abandonedIds(db, run.id);
    const automatic = options.automatic === true;
    const candidates = automatic ? scan.items.filter((item) => !abandoned.has(item.id)) : scan.items;
    if (candidates.length === 0) return { ok: false, error: 'nothing_uncovered' };
    const included = boundedSelection(candidates);
    const digest = digestEvidence(included);
    // Only an explicit issue resumes abandoned evidence; automatic candidates contain none by construction.
    const resumedIds = included.filter((item) => abandoned.has(item.id)).map((item) => item.id);
    const open = db.raw
      .prepare(
        "SELECT * FROM checkpoint_snapshots WHERE source_run_id = ? AND status = 'issued' AND evidence_digest = ?",
      )
      .get(run.id, digest) as Record<string, unknown> | undefined;
    if (open !== undefined) {
      if (resumedIds.length > 0) {
        const stored = parseOmissions(open.omissions_json as string);
        db.raw
          .prepare('UPDATE checkpoint_snapshots SET omissions_json = ? WHERE id = ?')
          .run(storedOmissions(stored.omissions, [...new Set([...stored.resumedIds, ...resumedIds])]), open.id);
      }
      return { ok: true, snapshot: rowToSnapshot(open), reused: true };
    }
    const predecessor = db.raw
      .prepare(
        'SELECT id FROM checkpoint_snapshots WHERE source_run_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1',
      )
      .get(run.id) as { id: string } | undefined;
    const omissions: SnapshotOmissions = {
      queuePending: scan.queuePending,
      queueDead: scan.queueDead,
      remainingUncovered: scan.items.length - included.length,
      invalidEnvelopes: scan.invalidEnvelopes,
    };
    const id = `ckpt_${randomUUID()}`;
    db.raw
      .prepare(`INSERT INTO checkpoint_snapshots
        (id, project_id, source_run_id, predecessor_id, evidence_json, evidence_digest, omissions_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(
        id,
        run.projectId,
        run.id,
        predecessor?.id ?? null,
        JSON.stringify(included),
        digest,
        storedOmissions(omissions, resumedIds),
        Math.floor(now.getTime() / 1000),
      );
    const snapshot = readSnapshot(db, id);
    if (snapshot === null) throw new Error('checkpoint snapshot was not readable after insert');
    return { ok: true, snapshot, reused: false };
  });
}

export type RequestResult =
  | { readonly allowed: true; readonly attempt: number }
  | { readonly allowed: false; readonly reason: 'exhausted' };

function meaningfulItems(items: readonly SnapshotEvidenceItem[]) {
  return items.filter((item) => item.execution === 'succeeded' && MUTATING_TOOLS.has(item.tool));
}

export interface AttemptState {
  /** Snapshot id that opened this automatic-request attempt. */
  readonly attemptId: string;
  readonly used: number;
  /** Latest request time recorded for the run; work observed up to it is not new. */
  readonly lastRequestAt: number | null;
  readonly bypassed: boolean;
  readonly members: readonly SnapshotRecord[];
}

/**
 * Attempt identity (automatic-request budget). A snapshot continues the previous attempt unless the uncovered
 * work contains a proven-successful mutation *observed after the previous request*. Read-only events, the
 * author's own reads, and a late-delivered mutation (older hook receipt time, already accepted before that
 * request) therefore cannot renew the budget; only genuinely new meaningful work opens a new attempt. Novelty is
 * judged on `candidates` (the full uncovered set the Stop considered), not only on the bounded snapshot, so
 * new work outside the snapshot bound is still seen. A request stays spent after its snapshot is covered, so
 * saving a snapshot never refunds the attempt. Applies per source Run.
 */
export function resolveAttempt(
  db: SqliteDb,
  snapshot: SnapshotRecord,
  candidates: readonly SnapshotEvidenceItem[] = snapshot.evidence,
): AttemptState {
  const rows = (
    db.raw
      .prepare('SELECT * FROM checkpoint_snapshots WHERE source_run_id = ? AND attempt_id IS NOT NULL')
      .all(snapshot.sourceRunId) as Array<Record<string, unknown>>
  ).map(rowToSnapshot);
  const previous = rows.reduce<SnapshotRecord | null>(
    (best, row) => (best === null || (row.lastRequestAt ?? 0) > (best.lastRequestAt ?? 0) ? row : best),
    null,
  );
  const threshold = previous?.lastRequestAt ?? null;
  const hasNewMeaningfulWork =
    threshold === null || meaningfulItems(candidates).some((item) => (item.observedAtMs ?? 0) > threshold);
  if (previous === null || previous.attemptId === null || hasNewMeaningfulWork)
    return { attemptId: snapshot.id, used: 0, lastRequestAt: threshold, bypassed: false, members: [] };
  const members = rows.filter((row) => row.attemptId === previous.attemptId);
  return {
    attemptId: previous.attemptId,
    used: members.reduce((sum, row) => sum + row.attempts, 0),
    lastRequestAt: threshold,
    bypassed: members.some((row) => row.status === 'bypassed'),
    members,
  };
}

/** Count one continuation request against the attempt this snapshot belongs to. */
export function recordContinuationRequest(
  db: SqliteDb,
  snapshotId: string,
  clock: () => Date = () => new Date(),
  candidates?: readonly SnapshotEvidenceItem[],
): RequestResult {
  return atomically(db, () => {
    const snapshot = readSnapshot(db, snapshotId);
    if (snapshot === null || snapshot.status !== 'issued') return { allowed: false, reason: 'exhausted' };
    const attempt = resolveAttempt(db, snapshot, candidates);
    const stamp = db.raw.prepare('UPDATE checkpoint_snapshots SET attempt_id = ? WHERE id = ? AND attempt_id IS NULL');
    if (attempt.bypassed || attempt.used >= MAX_CONTINUATION_REQUESTS) {
      stamp.run(attempt.attemptId, snapshotId);
      return { allowed: false, reason: 'exhausted' };
    }
    // Read the clock here, under the write lock: work observed while this Stop waited but delivered afterwards must
    // not look newer than the request. Also never earlier than anything considered or than a previous request.
    const requestedAt = (candidates ?? snapshot.evidence).reduce(
      (latest, item) => Math.max(latest, item.observedAtMs ?? 0),
      Math.max(clock().getTime(), attempt.lastRequestAt ?? 0),
    );
    db.raw
      .prepare(
        'UPDATE checkpoint_snapshots SET attempts = attempts + 1, attempt_id = ?, last_request_at = ? WHERE id = ?',
      )
      .run(attempt.attemptId, requestedAt, snapshotId);
    return { allowed: true, attempt: attempt.used + 1 };
  });
}

/**
 * Explicit, inspectable bypass (retry exhaustion or an authorized skip). Never counts as coverage. It also
 * settles the Run's other open snapshots: one holding only bypassed evidence is bypassed with it, and one that
 * had resumed some of this evidence no longer does.
 */
export function bypassSnapshot(db: SqliteDb, snapshotId: string, now: Date): boolean {
  return atomically(db, () => {
    const at = Math.floor(now.getTime() / 1000);
    const close = db.raw.prepare(
      "UPDATE checkpoint_snapshots SET status = 'bypassed', resolved_at = ? WHERE id = ? AND status = 'issued'",
    );
    const target = readSnapshot(db, snapshotId);
    if (target === null || close.run(at, snapshotId).changes === 0) return false;
    const bypassed = new Set(target.evidence.map((item) => item.id));
    const others = db.raw
      .prepare("SELECT * FROM checkpoint_snapshots WHERE source_run_id = ? AND status = 'issued'")
      .all(target.sourceRunId) as Array<Record<string, unknown>>;
    for (const row of others) {
      const other = rowToSnapshot(row);
      if (other.evidence.every((item) => bypassed.has(item.id))) {
        close.run(at, other.id);
        continue;
      }
      const stored = parseOmissions(row.omissions_json as string);
      const still = stored.resumedIds.filter((id) => !bypassed.has(id));
      if (still.length !== stored.resumedIds.length)
        db.raw
          .prepare('UPDATE checkpoint_snapshots SET omissions_json = ? WHERE id = ?')
          .run(storedOmissions(stored.omissions, still), other.id);
    }
    return true;
  });
}

export type AcknowledgeResult =
  | { readonly ok: true; readonly snapshot: SnapshotRecord; readonly packContentDigest: string }
  | {
      readonly ok: false;
      readonly reason:
        | 'snapshot_not_found'
        | 'snapshot_not_open'
        | 'pack_not_found'
        | 'run_mismatch'
        | 'manifest_mismatch'
        | 'digest_mismatch'
        | 'evidence_changed';
    };

/**
 * Read the exact persisted pack back by id and acknowledge coverage only if it is this snapshot's pack:
 * same source Run and project, a manifest naming this snapshot id and evidence digest, and every frozen
 * evidence row still present with its frozen fingerprint. A returned pack id, HTTP 200 or an
 * idempotent content hit does not satisfy this — the manifest must be in the persisted row.
 */
export function acknowledgeSnapshot(
  db: SqliteDb,
  input: { snapshotId: string; contextPackId: string; authorRunId?: string | null },
  now: Date,
): AcknowledgeResult {
  const snapshot = readSnapshot(db, input.snapshotId);
  if (snapshot === null) return { ok: false, reason: 'snapshot_not_found' };
  if (snapshot.status !== 'issued') {
    // Retry after a crash between persist and acknowledgement lands here with the same pack: idempotent.
    if (
      snapshot.status === 'covered' &&
      snapshot.contextPackId === input.contextPackId &&
      snapshot.packContentDigest !== null
    )
      return { ok: true, snapshot, packContentDigest: snapshot.packContentDigest };
    return { ok: false, reason: 'snapshot_not_open' };
  }
  const pack = db.raw
    .prepare('SELECT id, run_id, project_id, content, meta FROM context_packs WHERE id = ?')
    .get(input.contextPackId) as
    | { id: string; run_id: string; project_id: string; content: string; meta: string | null }
    | undefined;
  if (pack === undefined) return { ok: false, reason: 'pack_not_found' };
  if (pack.run_id !== snapshot.sourceRunId || pack.project_id !== snapshot.projectId)
    return { ok: false, reason: 'run_mismatch' };
  let manifest: { snapshotId?: unknown; evidenceDigest?: unknown; author?: unknown } | undefined;
  try {
    manifest = (JSON.parse(pack.meta ?? '{}') as { checkpoint?: typeof manifest }).checkpoint;
  } catch {
    manifest = undefined;
  }
  if (manifest?.snapshotId !== snapshot.id || manifest.evidenceDigest !== snapshot.evidenceDigest)
    return { ok: false, reason: 'manifest_mismatch' };
  const current = db.raw
    .prepare(
      `SELECT id, tool_input FROM run_events WHERE run_id = ? AND id IN (${snapshot.evidence.map(() => '?').join(',')})`,
    )
    .all(snapshot.sourceRunId, ...snapshot.evidence.map((item) => item.id)) as Array<{
    id: string;
    tool_input: string;
  }>;
  const byId = new Map(current.map((row) => [row.id, sha256(row.tool_input)]));
  if (snapshot.evidence.some((item) => byId.get(item.id) !== item.fingerprint))
    return { ok: false, reason: 'evidence_changed' };
  const packContentDigest = sha256(pack.content);
  // The author belongs to the persisted pack, not the source argument or this retrying caller.
  const parsedAuthor = checkpointAuthorSchema.safeParse(manifest.author);
  const authorRunId = parsedAuthor.success ? parsedAuthor.data.runId : null;
  const changed = db.raw
    .prepare(`UPDATE checkpoint_snapshots
      SET status = 'covered', context_pack_id = ?, pack_content_digest = ?, author_run_id = ?, resolved_at = ?
      WHERE id = ? AND status = 'issued'`)
    .run(pack.id, packContentDigest, authorRunId, Math.floor(now.getTime() / 1000), snapshot.id).changes;
  if (changed === 0) return { ok: false, reason: 'snapshot_not_open' };
  const covered = readSnapshot(db, snapshot.id);
  if (covered === null) return { ok: false, reason: 'snapshot_not_found' };
  return { ok: true, snapshot: covered, packContentDigest };
}

export type StopPlan =
  | { readonly action: 'none'; readonly why: 'not_meaningful' | 'nothing_uncovered' | 'bypassed' | 'run_not_found' }
  | { readonly action: 'request'; readonly snapshot: SnapshotRecord; readonly attempt: number }
  | { readonly action: 'bypass'; readonly snapshot: SnapshotRecord };

/**
 * Decide what a normal Stop should do for a source Run. Never waits on inference and never trusts the
 * host's recursion flag: the per-snapshot request budget is the bound. A snapshot that exhausts it is
 * explicitly bypassed, and the same evidence membership is not re-requested (the budget is keyed to the attempt identity (meaningful mutations), so unrelated evidence cannot reset it.
 */
/**
 * Evidence is persisted by an asynchronous outbox, so a Stop that follows a PostToolUse by milliseconds can see
 * "nothing meaningful" while the proof is still queued (observed live on Claude Code 2.1.330: a quiet Stop right
 * after a successful Write). Wait, bounded, for this Run's queued evidence to land before deciding. Never waits
 * on inference; on timeout the evidence stays queued and is picked up by a later snapshot.
 */
export async function awaitPendingEvidence(
  db: SqliteDb,
  projectSlug: string,
  sourceRunId: string,
  options: {
    readonly maxMs?: number;
    readonly intervalMs?: number;
    readonly sleep?: (ms: number) => Promise<void>;
  } = {},
): Promise<{ readonly waitedMs: number; readonly stillPending: number }> {
  const maxMs = options.maxMs ?? 3000;
  const intervalMs = options.intervalMs ?? 100;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let waited = 0;
  for (;;) {
    const pending = checkpointStatus(db, projectSlug, sourceRunId)?.queuePending ?? 0;
    if (pending === 0 || waited >= maxMs) return { waitedMs: waited, stillPending: pending };
    await sleep(intervalMs);
    waited += intervalMs;
  }
}

export function planStopCheckpoint(
  db: SqliteDb,
  projectSlug: string,
  sourceRunId: string,
  clock: () => Date,
): StopPlan {
  return atomically(db, () => {
    // A clock rather than a time, so it cannot be read before the lock is held.
    const now = clock();
    const run = loadRun(db, projectSlug, sourceRunId);
    if (run === null) return { action: 'none', why: 'run_not_found' };
    const uncovered = scanUncovered(db, run).items;
    if (uncovered.length === 0) return { action: 'none', why: 'nothing_uncovered' };
    if (!isMeaningful(uncovered)) return { action: 'none', why: 'not_meaningful' };
    // Abandoned (bypassed, including an explicit zero-request bypass) evidence never drives another request.
    const abandoned = abandonedIds(db, run.id);
    const candidates = uncovered.filter((item) => !abandoned.has(item.id));
    if (!isMeaningful(candidates)) return { action: 'none', why: 'bypassed' };
    const issued = issueSnapshot(db, projectSlug, sourceRunId, now, { automatic: true });
    if (!issued.ok)
      return { action: 'none', why: issued.error === 'run_not_found' ? 'run_not_found' : 'nothing_uncovered' };
    const before = resolveAttempt(db, issued.snapshot, candidates);
    const requested = recordContinuationRequest(db, issued.snapshot.id, () => now, candidates);
    if (!requested.allowed) {
      // Close every open snapshot of this attempt so none can be asked again; evidence stays uncovered,
      // inspectable via checkpoint_snapshot status and explicitly resumable via action "issue".
      const members = [...before.members.filter((row) => row.status !== 'covered'), issued.snapshot];
      const abandonedIds = new Set(members.flatMap((row) => row.evidence.map((item) => item.id)));
      // PreCompact may have frozen a smaller, zero-request snapshot before authoring/compaction added evidence.
      // Retire that reminder only when its exact membership is included in this exhausted attempt. Unrelated or
      // bounded-out evidence stays open, and bypass never contributes to validated coverage.
      const older = db.raw
        .prepare("SELECT * FROM checkpoint_snapshots WHERE source_run_id = ? AND status = 'issued'")
        .all(sourceRunId) as Array<Record<string, unknown>>;
      for (const row of [...members, ...older.map(rowToSnapshot)])
        if (row.status === 'issued' && row.evidence.every((item) => abandonedIds.has(item.id)))
          bypassSnapshot(db, row.id, now);
      return before.bypassed ? { action: 'none', why: 'bypassed' } : { action: 'bypass', snapshot: issued.snapshot };
    }
    return { action: 'request', snapshot: issued.snapshot, attempt: requested.attempt };
  });
}

export function stopContinuationReason(snapshot: SnapshotRecord, attempt: number): string {
  return (
    `Coodra checkpoint (request ${attempt} of ${MAX_CONTINUATION_REQUESTS}): ${snapshot.evidence.length} item(s) of ` +
    'session work are not yet covered by a saved Context Pack. Before stopping: (1) call coodra__checkpoint_snapshot ' +
    `with action "status" for this Run to get the frozen event ids; (2) read them with coodra__read_run_evidence ` +
    '(eventIds, up to 50 per call); (3) write a recap that preserves findings, failed attempts, verification and ' +
    'unfinished work, and label unconfirmed choices as candidates; (4) call coodra__save_context_pack with ' +
    `runId "${snapshot.sourceRunId}" and ` +
    `meta.checkpoint { snapshotId: "${snapshot.id}", evidenceDigest: "${snapshot.evidenceDigest}" }. ` +
    'Do not claim coverage unless the save response reports checkpoint.covered true.'
  );
}

/**
 * PreCompact is nonblocking: it never requires model authoring (a blocked compaction during context-limit
 * recovery fails the user's request). It only freezes the pending state so it stays discoverable afterwards.
 */
export function freezeForCompaction(
  db: SqliteDb,
  projectSlug: string,
  sourceRunId: string,
  clock: () => Date,
): SnapshotRecord | null {
  return atomically(db, () => {
    const now = clock();
    const run = loadRun(db, projectSlug, sourceRunId);
    if (run === null) return null;
    const abandoned = abandonedIds(db, run.id);
    if (!isMeaningful(scanUncovered(db, run).items.filter((item) => !abandoned.has(item.id)))) return null;
    const issued = issueSnapshot(db, projectSlug, sourceRunId, now, { automatic: true });
    return issued.ok ? issued.snapshot : null;
  });
}

/** Text for SessionStart / post-compaction restore: open (neither covered nor bypassed) snapshots in this project. */
export function pendingCheckpointNote(db: SqliteDb, projectSlug: string): string | null {
  const rows = db.raw
    // Team mode: a teammate's Run pulled from the cloud carries its creator; only this machine's own Runs
    // (no creator stamp) are recovery work here.
    .prepare(`SELECT s.* FROM checkpoint_snapshots s JOIN projects p ON p.id = s.project_id
      JOIN runs r ON r.id = s.source_run_id
      WHERE p.slug = ? AND s.status = 'issued' AND r.created_by_user_id IS NULL
      ORDER BY s.created_at DESC, s.rowid DESC LIMIT 20`)
    .all(projectSlug) as Array<Record<string, unknown>>;
  // Newest open snapshot per source Run only.
  const seen = new Set<string>();
  const lines: string[] = [];
  const coveredByRun = new Map<string, Set<string>>();
  for (const row of rows.map(rowToSnapshot)) {
    if (seen.has(row.sourceRunId)) continue;
    let covered = coveredByRun.get(row.sourceRunId);
    if (covered === undefined) {
      covered = coveredIds(db, row.sourceRunId);
      coveredByRun.set(row.sourceRunId, covered);
    }
    // A later snapshot can cover a superset of an older open one (observed live after an interruption plus a
    // resumed session). Only evidence that is still uncovered counts; a fully covered leftover is not recovery work.
    const remaining = row.evidence.filter((item) => !covered.has(item.id)).length;
    if (remaining === 0) continue;
    seen.add(row.sourceRunId);
    if (lines.length >= 3) break;
    lines.push(`- Run \`${row.sourceRunId}\`: ${remaining} evidence item(s) not yet covered by a saved checkpoint.`);
  }
  if (lines.length === 0) return null;
  return [
    'Interrupted checkpoint capture (Coodra). Work from these earlier Runs has no validated checkpoint Context Pack:',
    ...lines,
    'To finish one: call coodra__checkpoint_snapshot (action "issue", sourceRunId = that Run), read the events with',
    'coodra__read_run_evidence, then coodra__save_context_pack with runId = that SOURCE Run (not your own Run) and',
    'meta.checkpoint exactly as returned in saveWith (saveWith.runId names the Run to use).',
    'Do not treat this as covered until the save response reports checkpoint.covered true. Ignore it if unrelated.',
  ].join('\n');
}
