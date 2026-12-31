import type { DbHandle } from '@coodra/db';
import { captureValue, lifecycleEvidenceSchema } from '@coodra/shared';
import type { ToolContext } from '../../framework/tool-context.js';
import { checkpointRunAccess } from '../../lib/checkpoint-team.js';
import type { ReadRunEvidenceInput, ReadRunEvidenceOutput } from './schema.js';

export interface ReadRunEvidenceDeps {
  readonly db: DbHandle;
  readonly mode: 'solo' | 'team';
}

export function createReadRunEvidenceHandler({ db, mode }: ReadRunEvidenceDeps) {
  return async function readRunEvidence(
    input: ReadRunEvidenceInput,
    _ctx: ToolContext,
  ): Promise<ReadRunEvidenceOutput> {
    // Local store only. In team mode the caller reads only their own Runs; a teammate's pulled Run is not found.
    if (db.kind !== 'sqlite')
      return {
        ok: false,
        error: 'unsupported_storage',
        howToFix: 'Run evidence reads use the local SQLite store (solo or team mode); this store is not SQLite.',
      };
    const access = await checkpointRunAccess(db, mode, input.sourceRunId);
    if (access.kind === 'auth_required') return { ok: false, error: 'auth_required', howToFix: access.howToFix };
    if (access.kind === 'foreign_run')
      return { ok: false, error: 'run_not_found', howToFix: 'Use a Run belonging to the requested project.' };
    const run = db.raw
      .prepare(`SELECT r.id, r.session_id, r.agent_type, r.project_id FROM runs r
      JOIN projects p ON p.id = r.project_id WHERE r.id = ? AND p.slug = ?`)
      .get(input.sourceRunId, input.projectSlug) as
      | { id: string; session_id: string; agent_type: string; project_id: string }
      | undefined;
    if (run === undefined)
      return { ok: false, error: 'run_not_found', howToFix: 'Use a Run belonging to the requested project.' };

    const ids = input.eventIds;
    const idFilter =
      ids === undefined ? '' : ids.length === 0 ? ' AND 0' : ` AND id IN (${ids.map(() => '?').join(',')})`;
    // Only privacy-reviewed v1 lifecycle envelopes. Never expose historical raw payloads.
    const rows = db.raw
      .prepare(`SELECT id, phase, tool_name, tool_input FROM run_events
      WHERE run_id = ? AND CASE WHEN json_valid(tool_input) THEN json_extract(tool_input, '$.evidence.v') END = 1
      ${idFilter} ORDER BY created_at DESC, id DESC LIMIT ?`)
      .all(run.id, ...(ids ?? []), input.limit + 1) as Array<{
      id: string;
      phase: string;
      tool_name: string;
      tool_input: string;
    }>;
    const events: Extract<ReadRunEvidenceOutput, { ok: true }>['events'] = [];
    let bytes = 0;
    let hasMore = rows.length > input.limit;
    let omittedEvents = 0;
    for (const row of rows.slice(0, input.limit)) {
      const payload = JSON.parse(row.tool_input) as Record<string, unknown>;
      const evidence = lifecycleEvidenceSchema.safeParse(payload.evidence);
      if (
        !evidence.success ||
        evidence.data.source.runId !== run.id ||
        evidence.data.source.sessionId !== run.session_id ||
        evidence.data.source.agentType !== run.agent_type
      ) {
        omittedEvents++;
        continue;
      }
      // Re-apply bounds/redaction as a defence against imported/edited database rows.
      const safeInput = captureValue(payload.input, 16_384);
      const safeOutput = captureValue(payload.output, 16_384);
      const event = {
        id: row.id,
        phase: row.phase,
        toolName: row.tool_name,
        input: safeInput.value,
        output: safeOutput.value,
        evidence: {
          ...evidence.data,
          inputState: safeInput.state === 'captured' ? evidence.data.inputState : safeInput.state,
          outputState: safeOutput.state === 'captured' ? evidence.data.outputState : safeOutput.state,
        },
      };
      bytes += Buffer.byteLength(JSON.stringify(event), 'utf8');
      if (bytes > 65_536) {
        hasMore = true;
        break;
      }
      events.push(event);
    }
    const queue = db.raw
      .prepare(`SELECT
      coalesce(sum(CASE WHEN status != 'dead' THEN 1 ELSE 0 END), 0) AS pending,
      coalesce(sum(CASE WHEN status = 'dead' THEN 1 ELSE 0 END), 0) AS dead
      FROM pending_jobs WHERE queue = 'run_event' AND json_valid(payload) AND
      (json_extract(payload, '$.resolution.runId') = ? OR
       (json_extract(payload, '$.resolution.sessionId') = ? AND json_extract(payload, '$.resolution.projectId') = ?))`)
      .get(run.id, run.session_id, run.project_id) as { pending: number; dead: number };
    return {
      ok: true,
      runId: run.id,
      sessionId: run.session_id,
      agentType: run.agent_type,
      events,
      queue,
      hasMore,
      omittedEvents,
      missingEventIds: (ids ?? []).filter((id) => !events.some((event) => event.id === id)),
      limitations: [
        'Bounded newest-first evidence window; this is not a checkpoint or coverage acknowledgement.',
        'Legacy unreviewed payloads are excluded. Source-time Work Pack membership and unavailable harness outputs remain unknown.',
        'Rescan for late evidence; event order and timestamps are not a covered-through cursor. Use eventIds for exact reads.',
      ],
    };
  };
}
