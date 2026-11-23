import { createHash } from 'node:crypto';
import type { DbHandle } from '@coodra/db';
import { captureValue, lifecycleEvidenceSchema } from '@coodra/shared';
import { z } from 'zod';
import { type CheckpointAuthor, checkpointAuthorSchema } from './checkpoint-author.js';

const referenceSchema = z.discriminatedUnion('kind', [
  z
    .object({ kind: z.literal('run_event'), runId: z.string().min(1).max(512), eventId: z.string().min(1).max(256) })
    .strict(),
  z
    .object({
      kind: z.literal('conversation'),
      sessionId: z.string().min(1).max(256),
      messageId: z.string().min(1).max(256),
    })
    .strict(),
]);
const referencesSchema = z.array(referenceSchema).min(1).max(8);
export const decisionProvenanceInputSchema = z
  .object({
    selection: z.enum(['unknown', 'proposal', 'agent_choice', 'user_agreed']),
    evidence: z.array(referenceSchema).max(8).optional(),
    agreement: z
      .object({ actorRef: z.string().min(1).max(256), evidence: referencesSchema })
      .strict()
      .optional(),
    delegation: z
      .object({ scope: z.string().min(1).max(1024), evidence: referencesSchema })
      .strict()
      .optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.selection === 'user_agreed' && value.agreement === undefined)
      ctx.addIssue({
        code: 'custom',
        path: ['agreement'],
        message:
          'user_agreed requires the existing agreement actor reference and evidence; do not request agreement again.',
      });
    if (value.selection !== 'user_agreed' && value.agreement !== undefined)
      ctx.addIssue({ code: 'custom', path: ['agreement'], message: 'Only user_agreed may report agreement.' });
    if (value.selection !== 'agent_choice' && value.delegation !== undefined)
      ctx.addIssue({ code: 'custom', path: ['delegation'], message: 'Delegation scope belongs to an agent_choice.' });
  });
export type DecisionProvenanceInput = z.infer<typeof decisionProvenanceInputSchema>;
const storedSchema = z
  .object({
    v: z.literal(1),
    source: z.object({ runId: z.string(), sessionId: z.string() }).strict(),
    recorder: checkpointAuthorSchema,
    recordedAt: z.string().datetime(),
    contentDigest: z.string(),
    reported: decisionProvenanceInputSchema,
    evidenceChecks: z
      .array(
        z
          .object({
            reference: referenceSchema,
            status: z.enum(['captured_reference', 'unverified_reference']),
            digest: z.string().nullable(),
          })
          .strict(),
      )
      .max(24),
    agreementVerification: z.literal('unverified'),
    delegationVerification: z.literal('unverified'),
    capturePermission: z.literal('unknown'),
  })
  .strict();
export const decisionProvenanceViewSchema = z
  .object({
    status: z.enum(['recorded', 'legacy_unknown', 'content_changed', 'unavailable', 'unsupported_storage']),
    record: storedSchema.nullable(),
    limitation: z.string(),
  })
  .strict();
export type DecisionProvenanceView = z.infer<typeof decisionProvenanceViewSchema>;
const LIMITATION =
  'Selection, agreement and delegation are caller reports, not independently verified authority. Reference validation proves captured evidence identity only. Recorder identity does not identify who agreed; recording never grants action permission.';
const TOOL = 'coodra__decision_provenance';
const eventId = (key: string) => `decprov_${createHash('sha256').update(key).digest('hex')}`;
export const decisionContentDigest = (content: {
  description: string;
  rationale: string;
  alternatives?: string | null;
  context?: string | null;
  impact?: string | null;
  confidence?: string | null;
  reversible?: boolean | number | null;
}) =>
  createHash('sha256')
    .update(
      JSON.stringify([
        content.description,
        content.rationale,
        content.alternatives ?? null,
        content.context ?? null,
        content.impact ?? null,
        content.confidence ?? null,
        content.reversible == null ? null : Boolean(content.reversible),
      ]),
    )
    .digest('hex');

export function readDecisionProvenance(db: DbHandle, decisionId: string): DecisionProvenanceView {
  if (db.kind !== 'sqlite') return { status: 'unsupported_storage', record: null, limitation: LIMITATION };
  const row = db.raw.prepare('SELECT * FROM decisions WHERE id = ?').get(decisionId) as
    | {
        run_id: string | null;
        idempotency_key: string;
        description: string;
        rationale: string;
        alternatives: string | null;
        context: string | null;
        impact: string | null;
        confidence: string | null;
        reversible: number | null;
      }
    | undefined;
  const intent =
    row === undefined
      ? undefined
      : (db.raw
          .prepare('SELECT tool_input FROM run_events WHERE id = ? AND run_id = ? AND tool_name = ?')
          .get(eventId(row.idempotency_key), row.run_id, TOOL) as { tool_input: string } | undefined);
  if (intent === undefined)
    return {
      status: 'legacy_unknown',
      record: null,
      limitation: `Historical authority is unspecified; existing treatment is preserved. ${LIMITATION}`,
    };
  try {
    const record = storedSchema.parse(JSON.parse(intent.tool_input).input.provenance);
    if (record.source.runId !== row?.run_id) throw new Error('source mismatch');
    return {
      status: decisionContentDigest(row) === record.contentDigest ? 'recorded' : 'content_changed',
      record,
      limitation: LIMITATION,
    };
  } catch {
    return { status: 'unavailable', record: null, limitation: LIMITATION };
  }
}

/** An immutable first-write intent survives interruption before the Decision insert. */
export function freezeDecisionProvenance(
  db: Extract<DbHandle, { kind: 'sqlite' }>,
  input: {
    runId: string;
    projectId: string;
    key: string;
    recorder: CheckpointAuthor;
    now: Date;
    contentDigest: string;
    reported: DecisionProvenanceInput;
  },
): { ok: true; record: z.infer<typeof storedSchema> } | { ok: false; error: 'invalid_provenance_evidence' } {
  return db.raw.transaction(() => {
    const id = eventId(input.key);
    const prior = db.raw
      .prepare('SELECT tool_input FROM run_events WHERE id = ? AND run_id = ? AND tool_name = ?')
      .get(id, input.runId, TOOL) as { tool_input: string } | undefined;
    if (prior !== undefined)
      return { ok: true as const, record: storedSchema.parse(JSON.parse(prior.tool_input).input.provenance) };
    const run = db.raw
      .prepare('SELECT session_id FROM runs WHERE id = ? AND project_id = ?')
      .get(input.runId, input.projectId) as { session_id: string } | undefined;
    if (run === undefined) return { ok: false as const, error: 'invalid_provenance_evidence' as const };
    // Redact only bounded reported metadata. Never fetch or copy transcript contents.
    const reported = decisionProvenanceInputSchema.parse(captureValue(input.reported, 32768).value);
    const refs = [
      ...(reported.evidence ?? []),
      ...(reported.agreement?.evidence ?? []),
      ...(reported.delegation?.evidence ?? []),
    ];
    const evidenceChecks: z.infer<typeof storedSchema>['evidenceChecks'] = [];
    for (const reference of refs) {
      if (reference.kind === 'conversation') {
        evidenceChecks.push({ reference, status: 'unverified_reference', digest: null });
        continue;
      }
      const row = db.raw
        .prepare(`SELECT e.tool_input, r.session_id AS source_session_id FROM run_events e JOIN runs r ON r.id = e.run_id
        WHERE e.id = ? AND e.run_id = ? AND r.project_id = ?`)
        .get(reference.eventId, reference.runId, input.projectId) as
        | { tool_input: string; source_session_id: string }
        | undefined;
      try {
        const evidence = lifecycleEvidenceSchema.parse(JSON.parse(row?.tool_input ?? '{}').evidence);
        if (evidence.source.runId !== reference.runId || evidence.source.sessionId !== row?.source_session_id)
          throw new Error('source mismatch');
        evidenceChecks.push({
          reference,
          status: 'captured_reference',
          digest: createHash('sha256')
            .update(row?.tool_input ?? '')
            .digest('hex'),
        });
      } catch {
        return { ok: false as const, error: 'invalid_provenance_evidence' as const };
      }
    }
    const record = storedSchema.parse({
      v: 1,
      source: { runId: input.runId, sessionId: run.session_id },
      recorder: input.recorder,
      recordedAt: input.now.toISOString(),
      contentDigest: input.contentDigest,
      reported,
      evidenceChecks,
      agreementVerification: 'unverified',
      delegationVerification: 'unverified',
      capturePermission: 'unknown',
    });
    db.raw
      .prepare(`INSERT INTO run_events (id, run_id, project_id, phase, tool_name, tool_use_id, tool_input)
      VALUES (?, ?, ?, 'mcp_call', ?, ?, ?)`)
      .run(id, input.runId, input.projectId, TOOL, id, JSON.stringify({ input: { provenance: record }, output: null }));
    return { ok: true as const, record };
  })();
}

export function decisionAuthorityLabel(view: DecisionProvenanceView | undefined): string {
  if (view === undefined || view.status === 'legacy_unknown') return 'historical authority unspecified';
  if (view.status !== 'recorded' || view.record === null)
    return 'authority unknown; provenance unavailable or content changed';
  return `${view.record.reported.selection}; agreement/delegation unverified`;
}
