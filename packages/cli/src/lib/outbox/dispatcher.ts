import {
  attachNativeTelemetryBySession,
  attachNativeTelemetryToRun,
  closeRun,
  type DbHandle,
  insertMemoryAccessEvent,
  insertNativeTelemetryEvent,
  insertRun,
  insertRunEvent,
  lookupRunId,
} from '@coodra/db';
import { buildPolicyDecisionIdempotencyKey, recordPolicyDecision } from '@coodra/policy';
import { createLogger, type Logger } from '@coodra/shared';
import { describeError } from '@coodra/shared/queue-safety';

import type { OutboxDispatchHandler, OutboxDispatchOutcome } from './types.js';

/**
 * `packages/cli/src/lib/outbox/dispatcher` — canonical dispatch
 * routing for the Module 03.1 durable audit outbox.
 *
 * The OutboxWorker (`./worker.ts`) calls this handler with each
 * claimed `pending_jobs` row. The handler validates the payload
 * shape per `pending_jobs.queue`, resolves a `runId` (lookup or
 * pre-supplied), and delegates the destination INSERT to the pure
 * helpers in `@coodra/db::destinations` (or
 * `@coodra/policy::recordPolicyDecision` for the audit row).
 *
 * Why central. Both `apps/hooks-bridge` and `apps/mcp-server` enqueue
 * into the same `pending_jobs` table; both run their own
 * OutboxWorker that drains it (OQ2). For the lease serialization to
 * be safe, the dispatch logic must be byte-identical across both
 * services — a shared central handler is the only way to guarantee
 * that. App-specific factories
 * (`apps/{hooks-bridge,mcp-server}/src/lib/outbox-dispatch.ts`) are
 * thin wrappers that inject the app-side logger.
 *
 * RunId resolution. The bridge enqueues with
 * `resolution: { kind: 'session_lookup' }` so the lookup happens at
 * dispatch (when the `runs` row is more likely to exist — closes
 * the SessionStart-vs-PreToolUse race within the worker tick
 * interval). The mcp-server enqueues with
 * `resolution: { kind: 'pre_resolved', runId }` because the caller
 * already knows the runId.
 *
 * Failure handling. Any thrown error is caught by the OutboxWorker
 * and treated as `transient_failure`. Payload-shape mismatches
 * (programming bug — payload schema drift) return
 * `permanent_failure` so a poisoned row is marked dead instead of
 * looping forever.
 */

export type RunIdResolution =
  | { readonly kind: 'pre_resolved'; readonly runId: string | null }
  | { readonly kind: 'session_lookup'; readonly sessionId: string; readonly projectId: string };

export interface RunEventPayloadV1 {
  readonly v: 1;
  readonly rowId: string;
  readonly resolution: RunIdResolution;
  readonly phase: string;
  readonly toolName: string;
  readonly toolUseId: string;
  readonly toolInput: string;
  readonly outcome: string | null;
}

export interface PolicyDecisionPayloadV1 {
  readonly v: 1;
  readonly resolution: RunIdResolution;
  readonly projectId: string;
  readonly sessionId: string;
  readonly agentType: string;
  readonly eventType: string;
  readonly toolName: string;
  readonly toolUseId?: string;
  readonly permissionMode?: string | null;
  readonly toolInputSnapshot: string;
  readonly permissionDecision: 'allow' | 'deny' | 'ask';
  readonly governanceVerdict?: 'pass' | 'record' | 'advise' | 'warn' | 'confirm' | 'escalate' | 'block' | null;
  readonly policyVersionId?: string | null;
  readonly matchedRuleId: string | null;
  readonly matchedExceptionId?: string | null;
  readonly matchedGrantId?: string | null;
  readonly baseDecision?: 'allow' | 'deny' | 'ask' | null;
  readonly effectiveDecision?: 'allow' | 'deny' | 'ask' | null;
  readonly askOutcome?: 'approved' | 'not_executed' | 'unresolved' | null;
  readonly askOutcomeAt?: string | null;
  readonly correlatedRunEventId?: string | null;
  readonly evidenceJson?: string | null;
  readonly resultLabelsJson?: string | null;
  readonly activeCapabilitiesJson?: string | null;
  readonly matchedCapability?: string | null;
  readonly reason: string;
}

export interface SessionOpenPayloadV1 {
  readonly v: 1;
  readonly rowId: string;
  readonly projectId: string;
  readonly sessionId: string;
  readonly agentType: string;
  readonly mode: string;
  readonly activeCapabilitiesJson?: string | null;
  /**
   * Module 04 Phase 4 — optional Clerk user id of the session owner.
   * Bridge populates from team config when COODRA_MODE=team. Solo
   * mode + pre-Phase-4 payloads omit the field (treated as null at
   * the destination).
   */
  readonly createdByUserId?: string | null;
}

export interface SessionClosePayloadV1 {
  readonly v: 1;
  readonly projectId: string;
  readonly sessionId: string;
}

/**
 * COOD-78 — one memory item surfaced to an agent.
 *
 * Required: the five fields that make a row interpretable at all
 * (`rowId`, `channel`, `site`, `memoryType`, `triggerType`) plus the
 * run `resolution`. Everything else is optional metadata that degrades
 * to NULL rather than failing the job — dropping a row would make
 * utilization metrics under-report, which is the blindness this log
 * exists to fix.
 *
 * `memoryId` is optional on purpose: a search that returned nothing is
 * still a real access event, and is what makes wiki empty-answer rate
 * and "recipes never invoked" measurable.
 */
export interface MemoryAccessPayloadV1 {
  readonly v: 1;
  readonly rowId: string;
  readonly resolution: RunIdResolution;
  /** `push` — Coodra injected it. `pull` — the agent asked for it. */
  readonly channel: 'push' | 'pull';
  /** Which door: `session_start_manifest`, `wiki_ask`, `get_recipe`, … */
  readonly site: string;
  /** `context_pack` | `decision` | `wiki_page` | `recipe` | `work_pack` | `manifest` */
  readonly memoryType: string;
  /** `session_start` | `user_prompt` | `post_compact` | `tool_call` */
  readonly triggerType: string;
  readonly orgId?: string | null;
  readonly projectId?: string | null;
  readonly sessionId?: string | null;
  readonly actorUserId?: string | null;
  readonly agentType?: string | null;
  readonly runEventId?: string | null;
  readonly memoryId?: string | null;
  readonly position?: number | null;
  readonly bytes?: number | null;
  readonly latencyMs?: number | null;
  readonly queryHash?: string | null;
  readonly triggerTextHash?: string | null;
  readonly resultCount?: number | null;
  readonly freshnessStatusAtAccess?: string | null;
  readonly baselineGeneration?: number;
}

/**
 * COOD-105 — native harness telemetry observation. Local-only; the
 * receiver has already validated project/Run/session identity and
 * stripped content, so the dispatcher only checks shape.
 */
export interface NativeTelemetryPayloadV1 {
  readonly v: 1;
  readonly rowId: string;
  /** NULL when received on the project-neutral route and not yet resolved (COOD-124). */
  readonly projectId: string | null;
  /** NULL when no Run existed at receipt; attached at dispatch or when the Run is created. */
  readonly runId: string | null;
  readonly harness: string;
  readonly source: string;
  readonly eventName: string;
  readonly sourceTimeUnixNano: string;
  readonly sourceTimeMs: number;
  readonly sessionId: string;
  readonly costKind: string;
  readonly attributesJson: string;
  /** ISO receipt time. */
  readonly receivedAt: string;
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
}

export interface CreateOutboxDispatchHandlerDeps {
  readonly db: DbHandle;
  /** Override the default child logger (`outbox.dispatcher`). */
  readonly logger?: Logger;
}

/**
 * COOD-78 helpers. The memory-access payload is mostly optional
 * metadata, and a malformed optional must degrade to NULL rather than
 * fail the whole job — losing the row would make utilization metrics
 * silently under-report, which is exactly the blindness the log exists
 * to fix. Required fields are still validated strictly at the callsite.
 */
function optionalString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function optionalInteger(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : null;
}

const PERMANENT = (error: string): OutboxDispatchOutcome => ({ status: 'permanent_failure', error });
const TRANSIENT = (error: string): OutboxDispatchOutcome => ({ status: 'transient_failure', error });
const SUCCESS: OutboxDispatchOutcome = { status: 'success' };

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Flat JSON object of scalars, which is all the receiver ever writes. */
function isAttributesJson(value: string): boolean {
  try {
    const parsed: unknown = JSON.parse(value);
    return (
      isObject(parsed) &&
      Object.values(parsed).every((v) => v === null || ['string', 'number', 'boolean'].includes(typeof v))
    );
  } catch {
    return false;
  }
}

const CONFLICT = PERMANENT('destination conflict: a different record is already stored under this id');

const MISATTRIBUTED = PERMANENT('destination conflict: the Run does not belong with this project, session or agent');

interface RunOwner {
  readonly project_id: string | null;
  readonly session_id: string;
  readonly agent_type: string;
}

const findRun = (db: DbHandle, runId: string): RunOwner | undefined =>
  db.kind === 'sqlite'
    ? (db.raw.prepare('SELECT project_id, session_id, agent_type FROM runs WHERE id = ?').get(runId) as
        | RunOwner
        | undefined)
    : undefined;

const known = (value: unknown): value is string => typeof value === 'string' && value.length > 0;

/** Whether anything known about a record contradicts the Run it names. Nulls contradict nothing. */
function contradictsRun(
  run: RunOwner,
  record: { projectId?: unknown; sessionId?: unknown; harness?: unknown; agentType?: unknown },
): boolean {
  return (
    (known(record.projectId) && run.project_id !== record.projectId) ||
    (known(record.sessionId) && run.session_id !== record.sessionId) ||
    // Telemetry binds a Run by its harness exactly; other records tolerate a Run of unknown agent.
    (known(record.harness) && run.agent_type !== record.harness) ||
    (known(record.agentType) &&
      record.agentType !== 'unknown' &&
      run.agent_type !== 'unknown' &&
      run.agent_type !== record.agentType)
  );
}

/** The project a job names must own the Run it names. Runs never change project. */
function pairsForeignRun(db: DbHandle, projectId: string | null, runId: string | null): boolean {
  const run = runId === null ? undefined : findRun(db, runId);
  return run !== undefined && contradictsRun(run, { projectId });
}

/**
 * Inserts ignore a clash on the key, so a job can "succeed" without its work
 * being stored. Read the row back: it must be the same event, or the job is
 * kept. Attribution the job has and the row lacks is filled in, so nothing is
 * dropped with the job, but only if the record as it would then stand, stored and
 * incoming values together, is consistent with its Run. The check and the write
 * share one write transaction.
 */
function holdsSameWork(
  db: DbHandle,
  target: { readonly table: string; readonly column: string; readonly key: ReadonlyArray<string> },
  expected: {
    readonly identity: Readonly<Record<string, unknown>>;
    readonly whenBothKnown?: Readonly<Record<string, unknown>>;
    readonly attribution?: Readonly<Record<string, string | null>>;
  },
): boolean {
  if (db.kind !== 'sqlite') return true;
  const sqlite = db;
  const where = target.column
    .split(',')
    .map((column) => `${column} = ?`)
    .join(' AND ');
  const compare = (): boolean => {
    const stored = sqlite.raw.prepare(`SELECT * FROM ${target.table} WHERE ${where}`).get(...target.key) as
      | Record<string, unknown>
      | undefined;
    if (stored === undefined) return true;
    const comparable = (value: unknown): unknown => (typeof value === 'boolean' ? Number(value) : (value ?? null));
    const same =
      Object.entries(expected.identity).every(([column, value]) => (stored[column] ?? null) === comparable(value)) &&
      Object.entries(expected.whenBothKnown ?? {}).every(
        ([column, value]) => value == null || stored[column] == null || stored[column] === value,
      );
    if (!same) return false;
    const missing: Array<[string, string]> = [];
    for (const [column, value] of Object.entries(expected.attribution ?? {})) {
      if (value === null) continue;
      if (stored[column] == null) missing.push([column, value]);
      else if (stored[column] !== value) return false;
    }
    if (missing.length === 0) return true;
    const combined: Record<string, unknown> = { ...stored, ...Object.fromEntries(missing) };
    if (known(combined.run_id)) {
      const run = findRun(sqlite, combined.run_id);
      const record = {
        projectId: combined.project_id,
        sessionId: combined.session_id,
        harness: combined.harness,
        agentType: combined.agent_type,
      };
      if (run === undefined || contradictsRun(run, record)) return false;
    }
    for (const [column, value] of missing) {
      sqlite.raw
        .prepare(`UPDATE ${target.table} SET ${column} = ? WHERE ${where} AND ${column} IS NULL`)
        .run(value, ...target.key);
    }
    return true;
  };
  return sqlite.raw.transaction(compare).immediate();
}

/** Attributes without the one value a newer receiver may fill in, in a stable order. */
function canonicalAttributes(json: unknown): string {
  const parsed: unknown = typeof json === 'string' ? JSON.parse(json) : {};
  const entries = Object.entries(isObject(parsed) ? parsed : {}).filter(([key]) => key !== 'app.version');
  return JSON.stringify(entries.sort(([a], [b]) => a.localeCompare(b)));
}

/** Not part of what happened: assigned on receipt, attributed or enriched later. */
const NOT_CONTENT = new Set([
  'id',
  'orgId',
  'projectId',
  'runId',
  'appVersion',
  'attributesJson',
  'contentPolicy',
  'receivedAt',
]);

function sameTelemetry(db: DbHandle, row: Parameters<typeof insertNativeTelemetryEvent>[1]): boolean {
  if (db.kind !== 'sqlite') return true;
  const stored = db.raw.prepare('SELECT attributes_json FROM native_telemetry_events WHERE id = ?').get(row.id) as
    | { attributes_json: string | null }
    | undefined;
  if (stored === undefined) return true;
  if (canonicalAttributes(stored.attributes_json ?? '{}') !== canonicalAttributes(row.attributesJson)) return false;
  const content = Object.entries(row)
    .filter(([key]) => !NOT_CONTENT.has(key))
    .map(([key, value]) => [key.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`), value] as const);
  return holdsSameWork(
    db,
    { table: 'native_telemetry_events', column: 'id', key: [row.id] },
    {
      identity: Object.fromEntries(content),
      whenBothKnown: { app_version: row.appVersion },
      attribution: { project_id: row.projectId ?? null, run_id: row.runId ?? null },
    },
  );
}

function readResolution(value: unknown): RunIdResolution | null {
  if (!isObject(value)) return null;
  const kind = value.kind;
  if (kind === 'pre_resolved') {
    const runId = value.runId;
    if (runId === null || typeof runId === 'string') return { kind, runId };
    return null;
  }
  if (kind === 'session_lookup') {
    const sessionId = value.sessionId;
    const projectId = value.projectId;
    if (typeof sessionId === 'string' && typeof projectId === 'string') {
      return { kind, sessionId, projectId };
    }
  }
  return null;
}

async function resolveRunId(db: DbHandle, resolution: RunIdResolution): Promise<string | null> {
  if (resolution.kind === 'pre_resolved') return resolution.runId;
  return lookupRunId(db, resolution.projectId, resolution.sessionId);
}

export function createOutboxDispatchHandler(deps: CreateOutboxDispatchHandlerDeps): OutboxDispatchHandler {
  if (!deps?.db || typeof deps.db !== 'object' || !('kind' in deps.db)) {
    throw new TypeError('createOutboxDispatchHandler: deps.db must be a DbHandle from @coodra/db');
  }
  const log = deps.logger ?? createLogger('outbox.dispatcher');

  return async function dispatchOutboxJob(job): Promise<OutboxDispatchOutcome> {
    const payload = job.payload;
    if (!isObject(payload)) {
      return PERMANENT(`payload not an object for queue=${job.queue}`);
    }
    if (payload.v !== 1) {
      return PERMANENT(`unsupported payload version for queue=${job.queue}`);
    }

    try {
      switch (job.queue) {
        case 'run_event': {
          const rowId = payload.rowId;
          const phase = payload.phase;
          const toolName = payload.toolName;
          const toolUseId = payload.toolUseId;
          const toolInput = payload.toolInput;
          const resolution = readResolution(payload.resolution);
          if (
            typeof rowId !== 'string' ||
            typeof phase !== 'string' ||
            typeof toolName !== 'string' ||
            typeof toolUseId !== 'string' ||
            typeof toolInput !== 'string' ||
            resolution === null
          ) {
            return PERMANENT('run_event payload missing required fields');
          }
          // 0.6.0 queued native telemetry as a `run_event` with its own target inside
          // `toolInput`. Unsupported: refused so the job is kept for diagnosis.
          if (phase === 'telemetry') {
            return PERMANENT('unsupported payload version: legacy telemetry run_event job');
          }
          const outcome = payload.outcome === null || typeof payload.outcome === 'string' ? payload.outcome : null;
          const runId = await resolveRunId(deps.db, resolution);
          await insertRunEvent(deps.db, {
            id: rowId,
            runId,
            phase,
            toolName,
            toolUseId,
            toolInput,
            outcome,
            ...(job.sourceTime !== undefined ? { createdAt: job.sourceTime } : {}),
          });
          const sameEvent = holdsSameWork(
            deps.db,
            { table: 'run_events', column: 'id', key: [rowId] },
            {
              identity: {
                phase,
                tool_name: toolName,
                tool_use_id: toolUseId,
                ...(job.sourceTime !== undefined ? { tool_input: toolInput, outcome } : {}),
              },
              attribution: { run_id: runId },
            },
          );
          if (!sameEvent) return CONFLICT;
          log.debug(
            {
              event: 'outbox_dispatch_run_event',
              jobId: job.id,
              rowId,
              runId: runId ?? 'unresolved',
              phase,
              toolName,
            },
            'run_events row dispatched',
          );
          return SUCCESS;
        }

        case 'policy_decision': {
          const projectId = payload.projectId;
          const sessionId = payload.sessionId;
          const agentType = payload.agentType;
          const eventType = payload.eventType;
          const toolName = payload.toolName;
          const toolInputSnapshot = payload.toolInputSnapshot;
          const permissionDecision = payload.permissionDecision;
          const governanceVerdict =
            payload.governanceVerdict === 'pass' ||
            payload.governanceVerdict === 'record' ||
            payload.governanceVerdict === 'advise' ||
            payload.governanceVerdict === 'warn' ||
            payload.governanceVerdict === 'confirm' ||
            payload.governanceVerdict === 'escalate' ||
            payload.governanceVerdict === 'block'
              ? payload.governanceVerdict
              : null;
          const reason = payload.reason;
          const matchedRuleId =
            payload.matchedRuleId === null || typeof payload.matchedRuleId === 'string' ? payload.matchedRuleId : null;
          const policyVersionId =
            payload.policyVersionId === null || typeof payload.policyVersionId === 'string'
              ? payload.policyVersionId
              : null;
          const matchedExceptionId =
            payload.matchedExceptionId === null || typeof payload.matchedExceptionId === 'string'
              ? payload.matchedExceptionId
              : null;
          const matchedGrantId =
            payload.matchedGrantId === null || typeof payload.matchedGrantId === 'string'
              ? payload.matchedGrantId
              : null;
          const baseDecision =
            payload.baseDecision === 'allow' || payload.baseDecision === 'deny' || payload.baseDecision === 'ask'
              ? payload.baseDecision
              : permissionDecision;
          const effectiveDecision =
            payload.effectiveDecision === 'allow' ||
            payload.effectiveDecision === 'deny' ||
            payload.effectiveDecision === 'ask'
              ? payload.effectiveDecision
              : permissionDecision;
          const askOutcome =
            payload.askOutcome === 'approved' ||
            payload.askOutcome === 'not_executed' ||
            payload.askOutcome === 'unresolved'
              ? payload.askOutcome
              : null;
          const askOutcomeAt = typeof payload.askOutcomeAt === 'string' ? new Date(payload.askOutcomeAt) : null;
          const correlatedRunEventId =
            payload.correlatedRunEventId === null || typeof payload.correlatedRunEventId === 'string'
              ? payload.correlatedRunEventId
              : null;
          const evidenceJson =
            payload.evidenceJson === null || typeof payload.evidenceJson === 'string' ? payload.evidenceJson : null;
          const resultLabelsJson =
            payload.resultLabelsJson === null || typeof payload.resultLabelsJson === 'string'
              ? payload.resultLabelsJson
              : null;
          const activeCapabilitiesJson =
            payload.activeCapabilitiesJson === null || typeof payload.activeCapabilitiesJson === 'string'
              ? payload.activeCapabilitiesJson
              : null;
          const matchedCapability =
            payload.matchedCapability === null || typeof payload.matchedCapability === 'string'
              ? payload.matchedCapability
              : null;
          const resolution = readResolution(payload.resolution);
          if (
            typeof projectId !== 'string' ||
            typeof sessionId !== 'string' ||
            typeof agentType !== 'string' ||
            typeof eventType !== 'string' ||
            typeof toolName !== 'string' ||
            typeof toolInputSnapshot !== 'string' ||
            (permissionDecision !== 'allow' && permissionDecision !== 'deny' && permissionDecision !== 'ask') ||
            typeof reason !== 'string' ||
            resolution === null
          ) {
            return PERMANENT('policy_decision payload missing required fields');
          }
          const parsedPermissionDecision = permissionDecision as 'allow' | 'deny' | 'ask';
          const runId = await resolveRunId(deps.db, resolution);
          if (pairsForeignRun(deps.db, projectId, runId)) return MISATTRIBUTED;
          const toolUseId = typeof payload.toolUseId === 'string' ? payload.toolUseId : undefined;
          const permissionMode =
            payload.permissionMode === null || typeof payload.permissionMode === 'string'
              ? payload.permissionMode
              : null;
          await recordPolicyDecision(deps.db, {
            projectId,
            sessionId,
            agentType,
            eventType,
            toolName,
            ...(toolUseId !== undefined ? { toolUseId } : {}),
            permissionMode,
            toolInputSnapshot,
            permissionDecision: parsedPermissionDecision,
            governanceVerdict,
            policyVersionId,
            reason,
            matchedRuleId,
            matchedExceptionId,
            matchedGrantId,
            baseDecision: baseDecision as 'allow' | 'deny' | 'ask',
            effectiveDecision: effectiveDecision as 'allow' | 'deny' | 'ask',
            askOutcome,
            askOutcomeAt,
            correlatedRunEventId,
            evidenceJson,
            resultLabelsJson,
            activeCapabilitiesJson,
            matchedCapability,
            runId,
            ...(job.sourceTime !== undefined ? { createdAt: job.sourceTime } : {}),
          });
          const idempotencyKey = buildPolicyDecisionIdempotencyKey({
            sessionId,
            ...(toolUseId !== undefined ? { toolUseId } : {}),
            toolName,
            eventType,
            toolInputSnapshot,
          });
          const sameDecision = holdsSameWork(
            deps.db,
            { table: 'policy_decisions', column: 'idempotency_key', key: [idempotencyKey] },
            {
              identity: {
                project_id: projectId,
                tool_input_snapshot: toolInputSnapshot,
                ...(job.sourceTime !== undefined
                  ? { permission_decision: parsedPermissionDecision, agent_type: agentType }
                  : {}),
              },
              attribution: { run_id: runId },
            },
          );
          if (!sameDecision) return CONFLICT;
          log.debug(
            {
              event: 'outbox_dispatch_policy_decision',
              jobId: job.id,
              sessionId,
              toolName,
              eventType,
              runId: runId ?? 'unresolved',
            },
            'policy_decisions row dispatched',
          );
          return SUCCESS;
        }

        /**
         * COOD-78 — memory access log. One row per memory item surfaced
         * to an agent, on the `push` or `pull` channel.
         *
         * `runId` resolves the same way `run_event` does, and stays
         * NULL on a miss rather than failing the job: an unattributed
         * surfacing is still worth recording (and COOD-80 counts the
         * misses separately), whereas dropping the row would make the
         * telemetry quietly under-report.
         */
        case 'native_telemetry': {
          const rowId = payload.rowId;
          const projectId = payload.projectId;
          const runId = payload.runId === null || typeof payload.runId === 'string' ? payload.runId : undefined;
          const harness = payload.harness;
          const source = payload.source;
          const eventName = payload.eventName;
          const sourceTimeUnixNano = payload.sourceTimeUnixNano;
          const sourceTimeMs = payload.sourceTimeMs;
          const sessionId = payload.sessionId;
          const costKind = payload.costKind;
          const attributesJson = payload.attributesJson;
          const receivedAt = typeof payload.receivedAt === 'string' ? new Date(payload.receivedAt) : null;
          if (
            typeof rowId !== 'string' ||
            (projectId !== null && typeof projectId !== 'string') ||
            runId === undefined ||
            typeof harness !== 'string' ||
            typeof source !== 'string' ||
            typeof eventName !== 'string' ||
            typeof sourceTimeUnixNano !== 'string' ||
            typeof sourceTimeMs !== 'number' ||
            !Number.isFinite(sourceTimeMs) ||
            typeof sessionId !== 'string' ||
            typeof costKind !== 'string' ||
            typeof attributesJson !== 'string' ||
            receivedAt === null ||
            Number.isNaN(receivedAt.getTime())
          ) {
            return PERMANENT('native_telemetry payload missing required fields');
          }
          if (!isAttributesJson(attributesJson)) {
            return PERMANENT('native_telemetry payload attributes are not a JSON object of scalar values');
          }
          const telemetryRow = {
            id: rowId,
            projectId,
            runId,
            harness,
            source,
            eventName,
            sourceTimeUnixNano,
            sourceTimeMs: Math.trunc(sourceTimeMs),
            sessionId,
            appVersion: optionalString(payload.appVersion),
            toolUseId: optionalString(payload.toolUseId),
            toolName: optionalString(payload.toolName),
            requestId: optionalString(payload.requestId),
            clientRequestId: optionalString(payload.clientRequestId),
            promptId: optionalString(payload.promptId),
            agentId: optionalString(payload.agentId),
            parentAgentId: optionalString(payload.parentAgentId),
            model: optionalString(payload.model),
            success: typeof payload.success === 'boolean' ? payload.success : null,
            eventSequence: optionalInteger(payload.eventSequence),
            durationMs: optionalInteger(payload.durationMs),
            statusCode: optionalInteger(payload.statusCode),
            attempt: optionalInteger(payload.attempt),
            inputTokens: optionalInteger(payload.inputTokens),
            outputTokens: optionalInteger(payload.outputTokens),
            cacheReadTokens: optionalInteger(payload.cacheReadTokens),
            cacheCreationTokens: optionalInteger(payload.cacheCreationTokens),
            toolInputSizeBytes: optionalInteger(payload.toolInputSizeBytes),
            toolResultSizeBytes: optionalInteger(payload.toolResultSizeBytes),
            hookEvent: optionalString(payload.hookEvent),
            hookName: optionalString(payload.hookName),
            hookCount: optionalInteger(payload.hookCount),
            hookSuccessCount: optionalInteger(payload.hookSuccessCount),
            hookBlockingCount: optionalInteger(payload.hookBlockingCount),
            hookErrorCount: optionalInteger(payload.hookErrorCount),
            hookCancelledCount: optionalInteger(payload.hookCancelledCount),
            connectionStatus: optionalString(payload.connectionStatus),
            transportType: optionalString(payload.transportType),
            serverScope: optionalString(payload.serverScope),
            pluginIdHash: optionalString(payload.pluginIdHash),
            costUsdMicros: optionalInteger(payload.costUsdMicros),
            costKind,
            attributesJson,
            receivedAt,
          };
          const named = runId === null ? undefined : findRun(deps.db, runId);
          if (named !== undefined && contradictsRun(named, { projectId, sessionId, harness })) return MISATTRIBUTED;
          // A Run determines its project, so a job that names only the Run is not stored half attributed.
          const attributed = { ...telemetryRow, projectId: projectId ?? named?.project_id ?? null };
          await insertNativeTelemetryEvent(deps.db, attributed);
          if (!sameTelemetry(deps.db, attributed)) return CONFLICT;
          // The Run may have been created between receipt and dispatch.
          if (attributed.projectId === null) await attachNativeTelemetryBySession(deps.db, sessionId, harness);
          else if (runId === null) {
            await attachNativeTelemetryToRun(deps.db, attributed.projectId, sessionId, harness);
          }
          log.debug({ event: 'native_telemetry_dispatched', rowId, eventName }, 'native_telemetry row dispatched');
          return SUCCESS;
        }

        case 'memory_access': {
          const rowId = payload.rowId;
          const channel = payload.channel;
          const site = payload.site;
          const memoryType = payload.memoryType;
          const triggerType = payload.triggerType;
          const resolution = readResolution(payload.resolution);
          if (
            typeof rowId !== 'string' ||
            typeof channel !== 'string' ||
            typeof site !== 'string' ||
            typeof memoryType !== 'string' ||
            typeof triggerType !== 'string' ||
            resolution === null
          ) {
            return PERMANENT('memory_access payload missing required fields');
          }
          if (channel !== 'push' && channel !== 'pull') {
            return PERMANENT('memory_access unknown channel');
          }
          const runId = await resolveRunId(deps.db, resolution);
          if (pairsForeignRun(deps.db, optionalString(payload.projectId), runId)) return MISATTRIBUTED;
          await insertMemoryAccessEvent(deps.db, {
            id: rowId,
            orgId: optionalString(payload.orgId),
            projectId: optionalString(payload.projectId),
            runId,
            sessionId: optionalString(payload.sessionId),
            actorUserId: optionalString(payload.actorUserId),
            agentType: optionalString(payload.agentType),
            runEventId: optionalString(payload.runEventId),
            channel,
            site,
            memoryType,
            memoryId: optionalString(payload.memoryId),
            position: optionalInteger(payload.position),
            bytes: optionalInteger(payload.bytes),
            latencyMs: optionalInteger(payload.latencyMs),
            triggerType,
            queryHash: optionalString(payload.queryHash),
            triggerTextHash: optionalString(payload.triggerTextHash),
            resultCount: optionalInteger(payload.resultCount),
            freshnessStatusAtAccess: optionalString(payload.freshnessStatusAtAccess),
            baselineGeneration: optionalInteger(payload.baselineGeneration) ?? 0,
            ...(job.sourceTime !== undefined ? { createdAt: job.sourceTime } : {}),
          });
          const sameAccess = holdsSameWork(
            deps.db,
            { table: 'memory_access_events', column: 'id', key: [rowId] },
            {
              identity: {
                channel,
                site,
                memory_type: memoryType,
                trigger_type: triggerType,
                memory_id: optionalString(payload.memoryId),
                session_id: optionalString(payload.sessionId),
                actor_user_id: optionalString(payload.actorUserId),
                agent_type: optionalString(payload.agentType),
                run_event_id: optionalString(payload.runEventId),
                position: optionalInteger(payload.position),
                bytes: optionalInteger(payload.bytes),
                latency_ms: optionalInteger(payload.latencyMs),
                query_hash: optionalString(payload.queryHash),
                trigger_text_hash: optionalString(payload.triggerTextHash),
                result_count: optionalInteger(payload.resultCount),
                freshness_status_at_access: optionalString(payload.freshnessStatusAtAccess),
                baseline_generation: optionalInteger(payload.baselineGeneration) ?? 0,
              },
              attribution: { run_id: runId, project_id: optionalString(payload.projectId) },
            },
          );
          if (!sameAccess) return CONFLICT;
          log.debug(
            {
              event: 'outbox_dispatch_memory_access',
              jobId: job.id,
              rowId,
              runId: runId ?? 'unresolved',
              channel,
              site,
              memoryType,
            },
            'memory_access_events row dispatched',
          );
          return SUCCESS;
        }

        case 'session_open': {
          const rowId = payload.rowId;
          const projectId = payload.projectId;
          const sessionId = payload.sessionId;
          const agentType = payload.agentType;
          const mode = payload.mode;
          if (
            typeof rowId !== 'string' ||
            typeof projectId !== 'string' ||
            typeof sessionId !== 'string' ||
            typeof agentType !== 'string' ||
            typeof mode !== 'string'
          ) {
            return PERMANENT('session_open payload missing required fields');
          }
          const createdByUserId =
            typeof payload.createdByUserId === 'string' && payload.createdByUserId.length > 0
              ? payload.createdByUserId
              : null;
          const activeCapabilitiesJson =
            payload.activeCapabilitiesJson === null || typeof payload.activeCapabilitiesJson === 'string'
              ? payload.activeCapabilitiesJson
              : null;
          await insertRun(deps.db, {
            id: rowId,
            projectId,
            sessionId,
            agentType,
            mode,
            createdByUserId,
            activeCapabilitiesJson,
            ...(job.sourceTime !== undefined ? { startedAt: job.sourceTime } : {}),
          });
          const sameRun = holdsSameWork(
            deps.db,
            { table: 'runs', column: 'project_id,session_id', key: [projectId, sessionId] },
            { identity: { agent_type: agentType } },
          );
          if (!sameRun) return CONFLICT;
          log.debug(
            { event: 'outbox_dispatch_session_open', jobId: job.id, sessionId, projectId, createdByUserId },
            'runs row dispatched (SessionStart)',
          );
          return SUCCESS;
        }

        case 'session_close': {
          const projectId = payload.projectId;
          const sessionId = payload.sessionId;
          if (typeof projectId !== 'string' || typeof sessionId !== 'string') {
            return PERMANENT('session_close payload missing required fields');
          }
          await closeRun(deps.db, {
            projectId,
            sessionId,
            ...(job.sourceTime !== undefined ? { endedAt: job.sourceTime } : {}),
          });
          log.debug(
            { event: 'outbox_dispatch_session_close', jobId: job.id, sessionId, projectId },
            'runs row closed (SessionEnd)',
          );
          return SUCCESS;
        }

        default:
          return PERMANENT(`unknown queue '${job.queue}'`);
      }
    } catch (err) {
      // FK violation on the destination INSERT can be permanent in a sense,
      // but we treat all transport errors as transient — by the time a retry
      // fires (1s later), an in-flight session_open from the same outbox
      // tick may have landed and made the FK satisfied. The maxAttempts
      // give-up is the safety net for genuinely permanent FK issues.
      return TRANSIENT(describeError(err));
    }
  };
}
