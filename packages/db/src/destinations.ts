import { and, eq, sql } from 'drizzle-orm';

import type { DbHandle } from './client.js';
import { postgresSchema, sqliteSchema } from './schema/index.js';

/**
 * `packages/db/src/destinations` — pure async helpers that perform
 * the destination-table INSERT/UPDATE for the durable audit outbox
 * (Module 03.1). The OutboxWorker's dispatch handler routes by
 * `pending_jobs.queue` into one of these and lets the caller surface
 * the outcome.
 *
 * Each helper:
 *   - Uses `ON CONFLICT DO NOTHING` (or `WHERE status != 'completed'`
 *     for `closeRun`) so dispatch retries are idempotent at the
 *     destination, even when the worker times-out mid-write and
 *     reclaims the row.
 *   - Throws on transport failure (DB busy, FK violation). The
 *     dispatcher catches and maps to `transient_failure` /
 *     `permanent_failure` — the helper does not encode policy.
 *   - Mirrors the shapes that previously lived inline in
 *     `apps/{hooks-bridge,mcp-server}/src/lib/run-recorder.ts` so
 *     refactors are byte-equivalent at the destination level.
 */

export interface InsertRunEventRow {
  readonly id: string;
  readonly orgId?: string | null;
  readonly projectId?: string | null;
  readonly runId: string | null;
  readonly phase: string;
  readonly toolName: string;
  readonly toolUseId: string;
  readonly toolInput: string;
  readonly outcome: string | null;
  /** Source time for a recovered job. Omit to stamp the time of the write. */
  readonly createdAt?: Date;
}

export async function insertRunEvent(db: DbHandle, row: InsertRunEventRow): Promise<void> {
  if (db.kind === 'sqlite') {
    await db.db.insert(sqliteSchema.runEvents).values(row).onConflictDoNothing({ target: sqliteSchema.runEvents.id });
    return;
  }
  await db.db.insert(postgresSchema.runEvents).values(row).onConflictDoNothing({ target: postgresSchema.runEvents.id });
}

/**
 * COOD-78 — one surfacing of a Coodra memory item to an agent.
 *
 * `runId` is nullable by design: COOD-80's attribution chain
 * (projectSlug → projectId → `lookupRunId(db, projectId, sessionId)`)
 * writes NULL and increments a counter on a miss rather than guessing,
 * so attribution loss is observable instead of silent. `memoryId` is
 * nullable too — a search that returned nothing is still a real access
 * event and is what makes empty/low-signal answer rates measurable.
 */
export interface InsertMemoryAccessEventRow {
  readonly id: string;
  readonly orgId?: string | null;
  readonly projectId?: string | null;
  readonly runId: string | null;
  /** Source time for a recovered job. Omit to stamp the time of the write. */
  readonly createdAt?: Date;
  readonly sessionId?: string | null;
  readonly actorUserId?: string | null;
  readonly agentType?: string | null;
  readonly runEventId?: string | null;
  readonly channel: string;
  readonly site: string;
  readonly memoryType: string;
  readonly memoryId?: string | null;
  readonly position?: number | null;
  readonly bytes?: number | null;
  readonly latencyMs?: number | null;
  readonly triggerType: string;
  readonly queryHash?: string | null;
  readonly triggerTextHash?: string | null;
  readonly resultCount?: number | null;
  readonly freshnessStatusAtAccess?: string | null;
  readonly baselineGeneration?: number;
}

export async function insertMemoryAccessEvent(db: DbHandle, row: InsertMemoryAccessEventRow): Promise<void> {
  if (db.kind === 'sqlite') {
    await db.db
      .insert(sqliteSchema.memoryAccessEvents)
      .values(row)
      .onConflictDoNothing({ target: sqliteSchema.memoryAccessEvents.id });
    return;
  }
  await db.db
    .insert(postgresSchema.memoryAccessEvents)
    .values(row)
    .onConflictDoNothing({ target: postgresSchema.memoryAccessEvents.id });
}

/**
 * COOD-105 — one native harness telemetry observation. Append-only and
 * idempotent on `id` (a replay-identity hash), so exact replays and
 * outbox retries are no-ops. Throws on FK violation (Run not present),
 * which the dispatcher maps to a transient failure.
 */
export interface InsertNativeTelemetryEventRow {
  readonly id: string;
  readonly orgId?: string | null;
  /** NULL = project unknown (project-neutral route); resolved later with the Run, see `resolveNativeSessionRun`. */
  readonly projectId: string | null;
  /** NULL = unattached (no Run known yet); attached later by `attachNativeTelemetryToRun`. */
  readonly runId: string | null;
  readonly harness: string;
  readonly source: string;
  readonly eventName: string;
  readonly sourceTimeUnixNano: string;
  readonly sourceTimeMs: number;
  readonly sessionId: string;
  readonly appVersion?: string | null;
  readonly toolUseId?: string | null;
  readonly toolName?: string | null;
  readonly requestId?: string | null;
  readonly clientRequestId?: string | null;
  readonly promptId?: string | null;
  readonly agentId?: string | null;
  readonly parentAgentId?: string | null;
  readonly model?: string | null;
  readonly success?: boolean | null;
  readonly eventSequence?: number | null;
  readonly durationMs?: number | null;
  readonly statusCode?: number | null;
  readonly attempt?: number | null;
  readonly inputTokens?: number | null;
  readonly outputTokens?: number | null;
  readonly cacheReadTokens?: number | null;
  readonly cacheCreationTokens?: number | null;
  readonly toolInputSizeBytes?: number | null;
  readonly toolResultSizeBytes?: number | null;
  readonly hookEvent?: string | null;
  readonly hookName?: string | null;
  readonly hookCount?: number | null;
  readonly hookSuccessCount?: number | null;
  readonly hookBlockingCount?: number | null;
  readonly hookErrorCount?: number | null;
  readonly hookCancelledCount?: number | null;
  readonly connectionStatus?: string | null;
  readonly transportType?: string | null;
  readonly serverScope?: string | null;
  readonly pluginIdHash?: string | null;
  readonly costUsdMicros?: number | null;
  readonly costKind: string;
  readonly contentPolicy?: string;
  readonly attributesJson: string;
  /** Receipt time; defaults to now. */
  readonly receivedAt?: Date;
}

export async function insertNativeTelemetryEvent(db: DbHandle, row: InsertNativeTelemetryEventRow): Promise<void> {
  if (db.kind === 'sqlite') {
    await db.db
      .insert(sqliteSchema.nativeTelemetryEvents)
      .values(row)
      .onConflictDoNothing({ target: sqliteSchema.nativeTelemetryEvents.id });
    return;
  }
  await db.db
    .insert(postgresSchema.nativeTelemetryEvents)
    .values(row)
    .onConflictDoNothing({ target: postgresSchema.nativeTelemetryEvents.id });
}

export interface InsertRunRow {
  readonly id: string;
  readonly orgId?: string | null;
  readonly projectId: string;
  readonly sessionId: string;
  readonly agentType: string;
  readonly mode: string;
  readonly status?: string;
  readonly activeCapabilitiesJson?: string | null;
  /**
   * Module 04 Phase 4 — Clerk user id of the human owning the session.
   * NULL on solo mode + pre-Phase-4 rows. Stamped by the bridge from
   * `~/.coodra/config.json::team.clerkUserId` at SessionStart.
   */
  readonly createdByUserId?: string | null;
  /** Source time for a recovered job. Omit to stamp the time of the write. */
  readonly startedAt?: Date;
}

export async function insertRun(db: DbHandle, row: InsertRunRow): Promise<void> {
  const values = {
    ...row,
    status: row.status ?? 'in_progress',
    activeCapabilitiesJson: row.activeCapabilitiesJson ?? '[]',
  };
  if (db.kind === 'sqlite') {
    await db.db
      .insert(sqliteSchema.runs)
      .values(values)
      .onConflictDoNothing({ target: [sqliteSchema.runs.projectId, sqliteSchema.runs.sessionId] });
    // A Run may arrive after its session's native telemetry; bind what is already stored.
    await attachNativeTelemetryToRun(db, row.projectId, row.sessionId, row.agentType);
    return;
  }
  await db.db
    .insert(postgresSchema.runs)
    .values(values)
    .onConflictDoNothing({ target: [postgresSchema.runs.projectId, postgresSchema.runs.sessionId] });
}

export interface CloseRunArgs {
  readonly projectId: string;
  readonly sessionId: string;
  /** Defaults to `new Date()`. Exposed for test injection. */
  readonly endedAt?: Date;
}

export async function closeRun(db: DbHandle, args: CloseRunArgs): Promise<void> {
  const endedAt = args.endedAt ?? new Date();
  if (db.kind === 'sqlite') {
    await db.db
      .update(sqliteSchema.runs)
      .set({ status: 'completed', endedAt })
      .where(and(eq(sqliteSchema.runs.projectId, args.projectId), eq(sqliteSchema.runs.sessionId, args.sessionId)));
    return;
  }
  await db.db
    .update(postgresSchema.runs)
    .set({ status: 'completed', endedAt })
    .where(and(eq(postgresSchema.runs.projectId, args.projectId), eq(postgresSchema.runs.sessionId, args.sessionId)));
}

/**
 * COOD-105 — bind unattached native telemetry (run_id NULL) to the Run that now exists for
 * the same project + native session + harness. Idempotent; never overwrites an existing
 * association and never creates a Run. SQLite only: telemetry is not written to Postgres.
 * Returns the number of rows attached.
 */
export async function attachNativeTelemetryToRun(
  db: DbHandle,
  projectId: string,
  sessionId: string,
  harness: string,
): Promise<number> {
  if (db.kind !== 'sqlite') return 0;
  const result = await db.db.run(sql`UPDATE native_telemetry_events
    SET run_id = (SELECT id FROM runs WHERE project_id = ${projectId} AND session_id = ${sessionId} AND agent_type = ${harness})
    WHERE project_id = ${projectId} AND session_id = ${sessionId} AND harness = ${harness} AND run_id IS NULL
      AND EXISTS (SELECT 1 FROM runs WHERE project_id = ${projectId} AND session_id = ${sessionId} AND agent_type = ${harness})`);
  // COOD-124: rows received on the project-neutral route have no project yet. They bind only
  // when exactly one Run, in any project, matches this harness and native session; an ambiguous
  // session stays unattributed. The row id (replay identity) never changes.
  const neutral = await attachNativeTelemetryBySession(db, sessionId, harness);
  return result.changes + neutral;
}

/**
 * COOD-124 — the single Run a native session belongs to, across all projects, or null when
 * there is none or more than one. Ambiguity is never resolved by guessing.
 */
export async function resolveNativeSessionRun(
  db: DbHandle,
  sessionId: string,
  harness: string,
): Promise<{ readonly runId: string; readonly projectId: string } | null> {
  if (db.kind !== 'sqlite') return null;
  const rows = await db.db.all<{ id: string; project_id: string }>(
    sql`SELECT id, project_id FROM runs WHERE session_id = ${sessionId} AND agent_type = ${harness} LIMIT 2`,
  );
  const only = rows.length === 1 ? rows[0] : undefined;
  return only === undefined ? null : { runId: only.id, projectId: only.project_id };
}

/** Bind project-less rows of one native session to its single Run. Returns rows changed. */
export async function attachNativeTelemetryBySession(
  db: DbHandle,
  sessionId: string,
  harness: string,
): Promise<number> {
  const run = await resolveNativeSessionRun(db, sessionId, harness);
  if (run === null || db.kind !== 'sqlite') return 0;
  const result = await db.db.run(sql`UPDATE native_telemetry_events
    SET project_id = ${run.projectId}, run_id = ${run.runId}
    WHERE project_id IS NULL AND session_id = ${sessionId} AND harness = ${harness}`);
  return result.changes;
}
