import { createHash } from 'node:crypto';
import type { DbHandle } from '@coodra/db';
import { captureValue, lifecycleEvidenceSchema, type WorkPackBinding, workPackBindingSchema } from '@coodra/shared';

type LocalDb = Extract<DbHandle, { kind: 'sqlite' }>;
const TOOL = 'coodra__work_pack_binding';
export const unknownWorkPackBinding = (): WorkPackBinding => ({
  association: 'unknown',
  bindingId: null,
  revision: 0,
  workPackIds: [],
});

/** Existing Run events supply immutable binding revisions; the Run pointer is current state only. */
export function readWorkPackBinding(db: LocalDb, runId: string): WorkPackBinding {
  const run = db.raw.prepare('SELECT work_pack_id FROM runs WHERE id = ?').get(runId) as
    | { work_pack_id: string | null }
    | undefined;
  const row = db.raw
    .prepare('SELECT tool_input FROM run_events WHERE run_id = ? AND tool_name = ? ORDER BY rowid DESC LIMIT 1')
    .get(runId, TOOL) as { tool_input: string } | undefined;
  if (run === undefined || row === undefined) return unknownWorkPackBinding();
  try {
    const parsed = workPackBindingSchema.safeParse(JSON.parse(row.tool_input).input?.binding);
    if (!parsed.success) return unknownWorkPackBinding();
    const binding = parsed.data;
    if ((binding.workPackIds[0] ?? null) !== run.work_pack_id)
      return { ...unknownWorkPackBinding(), bindingId: binding.bindingId, revision: binding.revision };
    return binding;
  } catch {
    return unknownWorkPackBinding();
  }
}

export type BindResult =
  | { ok: true; binding: WorkPackBinding; replayed: boolean }
  | { ok: false; error: 'run_not_found' | 'work_pack_not_found' | 'binding_conflict' };

export function bindWorkPacks(
  db: LocalDb,
  input: {
    runId: string;
    workPackIds: string[];
    actionKey: string;
    expectedBindingId?: string | null;
    reason: string;
    actorSessionId: string;
    now: Date;
  },
): BindResult {
  const id = `wpbind_${createHash('sha256').update(`${input.runId}:${input.actionKey}`).digest('hex')}`;
  // One SQLite transaction orders the pointer and its immutable history across processes.
  return db.raw.transaction((): BindResult => {
    const run = db.raw.prepare('SELECT project_id, session_id FROM runs WHERE id = ?').get(input.runId) as
      | { project_id: string; session_id: string }
      | undefined;
    if (run === undefined) return { ok: false, error: 'run_not_found' };
    const prior = db.raw
      .prepare('SELECT tool_input FROM run_events WHERE id = ? AND run_id = ?')
      .get(id, input.runId) as { tool_input: string } | undefined;
    if (prior !== undefined)
      return {
        ok: true,
        binding: workPackBindingSchema.parse(JSON.parse(prior.tool_input).input.binding),
        replayed: true,
      };
    const current = readWorkPackBinding(db, input.runId);
    if (input.expectedBindingId !== undefined && input.expectedBindingId !== current.bindingId)
      return { ok: false, error: 'binding_conflict' };
    const workPackIds = [...new Set(input.workPackIds)];
    if (
      workPackIds.length > 10 ||
      workPackIds.some(
        (workPackId) =>
          db.raw
            .prepare('SELECT id FROM work_packs WHERE id = ? AND project_id = ?')
            .get(workPackId, run.project_id) === undefined,
      )
    ) {
      return { ok: false, error: 'work_pack_not_found' };
    }
    const binding: WorkPackBinding = {
      bindingId: id,
      revision: current.revision + 1,
      association: workPackIds.length === 0 ? 'unbound' : 'bound',
      workPackIds,
    };
    const payload = {
      input: {
        v: 1,
        kind: 'work_pack_binding',
        binding,
        previousBindingId: current.bindingId,
        reason: captureValue(input.reason, 1024).value,
        actorSessionId: input.actorSessionId,
        sourceSessionId: run.session_id,
        observedAt: input.now.toISOString(),
      },
      output: null,
    };
    db.raw
      .prepare(`INSERT INTO run_events (id, run_id, project_id, phase, tool_name, tool_use_id, tool_input)
      VALUES (?, ?, ?, 'mcp_call', ?, ?, ?)`)
      .run(id, input.runId, run.project_id, TOOL, id, JSON.stringify(payload));
    db.raw.prepare('UPDATE runs SET work_pack_id = ? WHERE id = ?').run(workPackIds[0] ?? null, input.runId);
    return { ok: true, binding, replayed: false };
  })();
}

/** Freeze association before the first Decision insert. Retry after rebinding reuses the same intent. */
export function decisionSourceBinding(
  db: LocalDb,
  input: {
    runId: string;
    decisionKey: string;
    binding: WorkPackBinding;
    actorSessionId: string;
    now: Date;
  },
): WorkPackBinding {
  const id = `decbind_${createHash('sha256').update(input.decisionKey).digest('hex')}`;
  return db.raw.transaction(() => {
    const old = db.raw.prepare('SELECT tool_input FROM run_events WHERE id = ? AND run_id = ?').get(id, input.runId) as
      | { tool_input: string }
      | undefined;
    if (old !== undefined) {
      try {
        return workPackBindingSchema.parse(JSON.parse(old.tool_input).input.binding);
      } catch {
        return unknownWorkPackBinding();
      }
    }
    const payload = {
      input: {
        v: 1,
        kind: 'decision_binding',
        decisionKey: input.decisionKey,
        binding: input.binding,
        actorSessionId: input.actorSessionId,
        observedAt: input.now.toISOString(),
      },
      output: null,
    };
    db.raw
      .prepare(`INSERT INTO run_events (id, run_id, phase, tool_name, tool_use_id, tool_input)
      VALUES (?, ?, 'mcp_call', 'coodra__decision_binding', ?, ?)`)
      .run(id, input.runId, id, JSON.stringify(payload));
    return input.binding;
  })();
}

/** A delayed post result inherits the accepted pre-tool binding, never today's Run pointer. */
export function toolSourceBinding(
  db: LocalDb,
  runId: string,
  toolUseId: string | undefined,
  toolName: string,
): WorkPackBinding {
  try {
    if (toolUseId === undefined) return unknownWorkPackBinding();
    const rows = db.raw
      .prepare(`SELECT tool_input FROM run_events WHERE run_id = ? AND phase = 'pre' AND tool_name = ?
    AND CASE WHEN json_valid(tool_input) THEN json_extract(tool_input, '$.evidence.source.toolUseId') END = ? LIMIT 2`)
      .all(runId, toolName, toolUseId) as { tool_input: string }[];
    const queued = db.raw
      .prepare(`SELECT json_extract(payload, '$.toolInput') AS tool_input FROM pending_jobs
    WHERE queue = 'run_event' AND json_valid(payload) AND json_extract(payload, '$.resolution.runId') = ?
    AND json_extract(payload, '$.phase') = 'pre' AND json_extract(payload, '$.toolName') = ?
    AND json_extract(json_extract(payload, '$.toolInput'), '$.evidence.source.toolUseId') = ? LIMIT 2`)
      .all(runId, toolName, toolUseId) as { tool_input: string }[];
    const bindings: WorkPackBinding[] = [];
    for (const row of [...rows, ...queued]) {
      try {
        const evidence = lifecycleEvidenceSchema.safeParse(JSON.parse(row.tool_input).evidence);
        if (
          !evidence.success ||
          evidence.data.source.runId !== runId ||
          evidence.data.source.workPackBinding === undefined
        )
          return unknownWorkPackBinding();
        bindings.push(evidence.data.source.workPackBinding);
      } catch {
        return unknownWorkPackBinding();
      }
    }
    const first = bindings[0];
    return first !== undefined && bindings.every((binding) => JSON.stringify(binding) === JSON.stringify(first))
      ? first
      : unknownWorkPackBinding();
  } catch {
    return unknownWorkPackBinding();
  }
}
