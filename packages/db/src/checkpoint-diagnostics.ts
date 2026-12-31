import { CHECKPOINT_LIFECYCLE_MARKERS, CHECKPOINT_MUTATING_TOOLS, lifecycleEvidenceSchema } from '@coodra/shared';

import type { DbHandle } from './client.js';

/**
 * COOD-117: read-only capture and checkpoint diagnostics for one Run.
 *
 * Reports what Coodra captured and what its checkpoint coordinator did, from canonical storage only:
 * evidence envelopes and their omission/execution states, queued and dead-lettered writes, Stop
 * continuation requests, and each server-issued snapshot with its outcome. It never advances coverage,
 * never infers success from a completed Run, and reports `supported: false` instead of zeros on stores
 * where checkpoints are not implemented (Postgres/team).
 *
 * The uncovered rule matches the coordinator (`apps/mcp-server/src/lib/checkpoint.ts`): privacy-reviewed v1
 * evidence for this Run's own source identity, excluding content-free lifecycle markers, whose id is not in
 * any covered snapshot. A consistency test pins the two together.
 */

export type EvidenceState = 'captured' | 'redacted' | 'omitted' | 'unavailable' | 'truncated';

export interface CheckpointAuthorView {
  readonly runId: string | null;
  readonly agentType: string | null;
  readonly identitySource: string | null;
}

/**
 * Native telemetry observed in a covered snapshot's authoring window: from snapshot issue to validated
 * coverage, in the authoring session (the source session, or the recovering session when another Run
 * saved it). It may include other activity in that session; it is not an exclusive checkpoint cost.
 */
export interface AuthoringWindowUsage {
  /** False when no native telemetry was stored for the window (export off, expired, or not supported). */
  readonly observed: boolean;
  readonly modelRequests: number;
  readonly apiErrors: number;
  /** Requests reported with attempt > 1 (harness-level retries). */
  readonly retriedRequests: number;
  /** Requests reported by a child agent (subagent), where the harness exposes agent identity. */
  readonly subagentRequests: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  /** Sum of provider-reported estimates; null when no request in the window carried one. */
  readonly estimatedCostUsdMicros: number | null;
  /** Requests whose cost the harness did not report (unknown, not zero). */
  readonly requestsWithoutCost: number;
  readonly models: readonly string[];
  readonly windowMs: number;
}

export interface CheckpointSnapshotView {
  readonly id: string;
  readonly status: 'issued' | 'covered' | 'bypassed';
  /** Continuation requests counted against this snapshot (0 = frozen by compaction/manual issue only). */
  readonly requests: number;
  readonly evidenceCount: number;
  /** Evidence ids of this snapshot still uncovered now (0 for covered or fully superseded snapshots). */
  readonly stillUncovered: number;
  readonly pendingAtIssue: number;
  readonly deadAtIssue: number;
  readonly remainingAtIssue: number;
  readonly predecessorId: string | null;
  readonly contextPackId: string | null;
  readonly contextPackTitle: string | null;
  /** Server-stamped author from the persisted pack; null when unknown (historical or not covered). */
  readonly author: CheckpointAuthorView | null;
  /** Covered by a different Run than the source (next-session recovery or a separate author). */
  readonly authoredElsewhere: boolean;
  /** Only for covered snapshots; null otherwise or when the store has no telemetry table. */
  readonly authoringUsage: AuthoringWindowUsage | null;
  readonly createdAt: Date;
  readonly resolvedAt: Date | null;
}

export interface RunCheckpointDiagnostics {
  readonly supported: boolean;
  readonly runId: string;
  readonly capture: {
    /** All run_events rows for the Run, including legacy rows without an evidence envelope. */
    readonly events: number;
    /** Rows carrying a valid v1 evidence envelope for this Run's source identity. */
    readonly evidence: number;
    /** Rows without an envelope (legacy or non-lifecycle audit rows). Not evidence of capture failure. */
    readonly withoutEnvelope: number;
    /** Rows with an envelope that failed validation or names another source identity. */
    readonly invalidEnvelopes: number;
    readonly execution: { readonly succeeded: number; readonly failed: number; readonly unknown: number };
    readonly inputStates: Readonly<Record<EvidenceState, number>>;
    readonly outputStates: Readonly<Record<EvidenceState, number>>;
    /** Evidence whose content was withheld by a configured exclusion or invalid capture policy. */
    readonly excluded: number;
  };
  /** Run-event writes still in the outbox for this Run (pending = not yet persisted; dead = gave up). */
  readonly queue: { readonly pending: number; readonly dead: number };
  /** Stop hooks answered with a checkpoint continuation request. */
  readonly stopRequests: number;
  readonly coverage: {
    readonly uncovered: number;
    /** Whether the uncovered set contains a proven-successful mutation (what makes Stop ask). */
    readonly uncoveredMeaningful: boolean;
    readonly coveredEvents: number;
  };
  readonly snapshots: readonly CheckpointSnapshotView[];
}

const STATES: readonly EvidenceState[] = ['captured', 'redacted', 'omitted', 'unavailable', 'truncated'];
const zeroStates = (): Record<EvidenceState, number> =>
  Object.fromEntries(STATES.map((s) => [s, 0])) as Record<EvidenceState, number>;

function unsupported(runId: string): RunCheckpointDiagnostics {
  return {
    supported: false,
    runId,
    capture: {
      events: 0,
      evidence: 0,
      withoutEnvelope: 0,
      invalidEnvelopes: 0,
      execution: { succeeded: 0, failed: 0, unknown: 0 },
      inputStates: zeroStates(),
      outputStates: zeroStates(),
      excluded: 0,
    },
    queue: { pending: 0, dead: 0 },
    stopRequests: 0,
    coverage: { uncovered: 0, uncoveredMeaningful: false, coveredEvents: 0 },
    snapshots: [],
  };
}

function parseAuthor(meta: string | null): CheckpointAuthorView | null {
  if (meta === null) return null;
  try {
    const author = (JSON.parse(meta) as { checkpoint?: { author?: Record<string, unknown> } }).checkpoint?.author;
    if (author === undefined || author === null || typeof author !== 'object') return null;
    return {
      runId: typeof author.runId === 'string' ? author.runId : null,
      agentType: typeof author.agentType === 'string' ? author.agentType : null,
      identitySource: typeof author.identitySource === 'string' ? author.identitySource : null,
    };
  } catch {
    return null;
  }
}

const toDate = (sec: number | null): Date | null => (sec === null ? null : new Date(sec * 1000));

function authoringUsage(
  raw: import('better-sqlite3').Database,
  sessionId: string,
  fromSec: number,
  toSec: number,
): AuthoringWindowUsage | null {
  if (
    raw.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'native_telemetry_events'").get() ===
    undefined
  )
    return null;
  const row = raw
    .prepare(
      `SELECT
        coalesce(sum(CASE WHEN event_name LIKE '%.api_request' THEN 1 ELSE 0 END), 0) AS requests,
        coalesce(sum(CASE WHEN event_name LIKE '%.api_error' THEN 1 ELSE 0 END), 0) AS errors,
        coalesce(sum(CASE WHEN event_name LIKE '%.api_request' AND attempt > 1 THEN 1 ELSE 0 END), 0) AS retried,
        coalesce(sum(CASE WHEN event_name LIKE '%.api_request' AND agent_id IS NOT NULL AND agent_id != '' THEN 1 ELSE 0 END), 0) AS sub,
        coalesce(sum(CASE WHEN event_name LIKE '%.api_request' THEN coalesce(input_tokens, 0) ELSE 0 END), 0) AS input,
        coalesce(sum(CASE WHEN event_name LIKE '%.api_request' THEN coalesce(output_tokens, 0) ELSE 0 END), 0) AS output,
        sum(CASE WHEN event_name LIKE '%.api_request' AND cost_kind = 'provider_estimate' THEN cost_usd_micros END) AS cost,
        coalesce(sum(CASE WHEN event_name LIKE '%.api_request' AND cost_kind != 'provider_estimate' THEN 1 ELSE 0 END), 0) AS nocost,
        count(*) AS events,
        group_concat(DISTINCT CASE WHEN event_name LIKE '%.api_request' THEN model END) AS models
       FROM native_telemetry_events
       WHERE session_id = ? AND source_time_ms BETWEEN ? AND ?`,
    )
    .get(sessionId, fromSec * 1000, toSec * 1000 + 999) as {
    requests: number;
    errors: number;
    retried: number;
    sub: number;
    input: number;
    output: number;
    cost: number | null;
    nocost: number;
    events: number;
    models: string | null;
  };
  return {
    observed: row.events > 0,
    modelRequests: row.requests,
    apiErrors: row.errors,
    retriedRequests: row.retried,
    subagentRequests: row.sub,
    inputTokens: row.input,
    outputTokens: row.output,
    estimatedCostUsdMicros: row.cost,
    requestsWithoutCost: row.nocost,
    models:
      row.models === null
        ? []
        : row.models
            .split(',')
            .filter((m) => m.length > 0)
            .sort(),
    windowMs: Math.max(0, (toSec - fromSec) * 1000),
  };
}

/** Returns null when the Run does not exist. */
export function readRunCheckpointDiagnostics(handle: DbHandle, runId: string): RunCheckpointDiagnostics | null {
  if (handle.kind !== 'sqlite') return unsupported(runId);
  const raw = handle.raw;
  const run = raw.prepare('SELECT id, session_id, agent_type, project_id FROM runs WHERE id = ?').get(runId) as
    | { id: string; session_id: string; agent_type: string; project_id: string }
    | undefined;
  if (run === undefined) return null;
  // A dashboard can be newer than the store it reads (the daemon applies migrations). Before the checkpoint
  // migration there is nothing to report; say unsupported rather than fail the Run page.
  if (
    raw.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'checkpoint_snapshots'").get() ===
    undefined
  )
    return unsupported(runId);

  const snapshotRows = raw
    .prepare(
      `SELECT s.*, cp.title AS pack_title, cp.meta AS pack_meta FROM checkpoint_snapshots s
       LEFT JOIN context_packs cp ON cp.id = s.context_pack_id
       WHERE s.source_run_id = ? ORDER BY s.created_at ASC, s.rowid ASC`,
    )
    .all(runId) as Array<Record<string, unknown>>;
  const covered = new Set<string>();
  const membership = new Map<string, Array<{ id: string; tool: string; execution: string }>>();
  for (const row of snapshotRows) {
    let items: Array<{ id: string; tool: string; execution: string }> = [];
    try {
      items = JSON.parse(row.evidence_json as string);
    } catch {
      items = [];
    }
    membership.set(row.id as string, items);
    if (row.status === 'covered') for (const item of items) covered.add(item.id);
  }

  const rows = raw
    .prepare('SELECT id, phase, tool_name, tool_input FROM run_events WHERE run_id = ?')
    .all(runId) as Array<{ id: string; phase: string; tool_name: string; tool_input: string | null }>;
  const execution = { succeeded: 0, failed: 0, unknown: 0 };
  const inputStates = zeroStates();
  const outputStates = zeroStates();
  let evidence = 0;
  let withoutEnvelope = 0;
  let invalidEnvelopes = 0;
  let excluded = 0;
  let uncovered = 0;
  let uncoveredMeaningful = false;
  for (const row of rows) {
    let envelope: unknown;
    try {
      envelope = row.tool_input === null ? undefined : (JSON.parse(row.tool_input) as { evidence?: unknown }).evidence;
    } catch {
      envelope = undefined;
    }
    if (envelope === undefined || (envelope as { v?: unknown } | null)?.v !== 1) {
      withoutEnvelope++;
      continue;
    }
    const parsed = lifecycleEvidenceSchema.safeParse(envelope);
    if (
      !parsed.success ||
      parsed.data.source.runId !== run.id ||
      parsed.data.source.sessionId !== run.session_id ||
      parsed.data.source.agentType !== run.agent_type
    ) {
      invalidEnvelopes++;
      continue;
    }
    evidence++;
    const isPost = row.phase === 'post' || row.phase === 'post_tool';
    const status = isPost ? parsed.data.executionStatus : 'unknown';
    execution[status]++;
    inputStates[parsed.data.inputState]++;
    outputStates[parsed.data.outputState]++;
    if (parsed.data.exclusion !== null) excluded++;
    if (CHECKPOINT_LIFECYCLE_MARKERS.has(row.tool_name) || covered.has(row.id)) continue;
    uncovered++;
    if (status === 'succeeded' && CHECKPOINT_MUTATING_TOOLS.has(row.tool_name)) uncoveredMeaningful = true;
  }

  const queue = raw
    .prepare(`SELECT
      coalesce(sum(CASE WHEN status != 'dead' THEN 1 ELSE 0 END), 0) AS pending,
      coalesce(sum(CASE WHEN status = 'dead' THEN 1 ELSE 0 END), 0) AS dead
      FROM pending_jobs WHERE queue = 'run_event' AND json_valid(payload) AND
      (json_extract(payload, '$.resolution.runId') = ? OR
       (json_extract(payload, '$.resolution.sessionId') = ? AND json_extract(payload, '$.resolution.projectId') = ?))`)
    .get(run.id, run.session_id, run.project_id) as { pending: number; dead: number };

  const stopRequests = (
    raw
      .prepare(
        `SELECT count(*) AS n FROM run_events WHERE run_id = ? AND tool_name = 'Stop' AND outcome = 'deny'
         AND json_valid(tool_input) AND json_extract(tool_input, '$.reason') LIKE 'Coodra checkpoint%'`,
      )
      .get(runId) as { n: number }
  ).n;

  const snapshots: CheckpointSnapshotView[] = snapshotRows.map((row) => {
    const items = membership.get(row.id as string) ?? [];
    let omissions: Record<string, unknown> = {};
    try {
      omissions = JSON.parse((row.omissions_json as string | null) ?? '{}');
    } catch {
      omissions = {};
    }
    const num = (v: unknown) => (typeof v === 'number' ? v : 0);
    const author = row.status === 'covered' ? parseAuthor((row.pack_meta as string | null) ?? null) : null;
    let usage: AuthoringWindowUsage | null = null;
    if (row.status === 'covered' && typeof row.resolved_at === 'number') {
      const authorSession =
        author?.runId !== undefined && author.runId !== null && author.runId !== run.id
          ? ((
              raw.prepare('SELECT session_id FROM runs WHERE id = ?').get(author.runId) as
                | { session_id: string }
                | undefined
            )?.session_id ?? null)
          : run.session_id;
      if (authorSession !== null) usage = authoringUsage(raw, authorSession, row.created_at as number, row.resolved_at);
    }
    return {
      id: row.id as string,
      status: row.status as CheckpointSnapshotView['status'],
      requests: num(row.attempts),
      evidenceCount: items.length,
      stillUncovered: items.filter((item) => !covered.has(item.id)).length,
      pendingAtIssue: num(omissions.queuePending),
      deadAtIssue: num(omissions.queueDead),
      remainingAtIssue: num(omissions.remainingUncovered),
      predecessorId: (row.predecessor_id as string | null) ?? null,
      contextPackId: (row.context_pack_id as string | null) ?? null,
      contextPackTitle: (row.pack_title as string | null) ?? null,
      author,
      authoredElsewhere: author?.runId !== undefined && author.runId !== null && author.runId !== run.id,
      authoringUsage: usage,
      createdAt: toDate(row.created_at as number) ?? new Date(0),
      resolvedAt: toDate((row.resolved_at as number | null) ?? null),
    };
  });

  return {
    supported: true,
    runId,
    capture: {
      events: rows.length,
      evidence,
      withoutEnvelope,
      invalidEnvelopes,
      execution,
      inputStates,
      outputStates,
      excluded,
    },
    queue: { pending: queue.pending, dead: queue.dead },
    stopRequests,
    coverage: { uncovered, uncoveredMeaningful, coveredEvents: covered.size },
    snapshots,
  };
}
