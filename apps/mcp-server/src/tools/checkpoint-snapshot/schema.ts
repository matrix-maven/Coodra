import { workPackBindingSchema } from '@coodra/shared';
import { z } from 'zod';
import { checkpointAuthorSchema } from '../../lib/checkpoint-author.js';

const evidenceItem = z
  .object({
    id: z.string(),
    fingerprint: z.string(),
    tool: z.string(),
    execution: z.enum(['succeeded', 'failed', 'unknown']),
    observedAtMs: z.number().optional(),
    workPackBinding: workPackBindingSchema.optional(),
  })
  .strict();

export const checkpointSnapshotInputSchema = z
  .object({
    projectSlug: z.string().min(1).max(256),
    sourceRunId: z.string().min(1).max(512),
    /** status: read-only. issue: freeze uncovered evidence. bypass: explicitly give up on an open snapshot. */
    action: z.enum(['status', 'issue', 'bypass']).default('issue'),
    /** Required for bypass. */
    snapshotId: z.string().min(1).max(256).optional(),
    reason: z.string().min(1).max(512).optional(),
  })
  .strict();

const snapshot = z
  .object({
    author: checkpointAuthorSchema.nullable(),
    snapshotId: z.string(),
    evidenceDigest: z.string(),
    predecessorId: z.string().nullable(),
    status: z.enum(['issued', 'covered', 'bypassed']),
    attempts: z.number().int(),
    evidence: z.array(evidenceItem),
    omissions: z
      .object({
        queuePending: z.number().int(),
        queueDead: z.number().int(),
        remainingUncovered: z.number().int(),
        invalidEnvelopes: z.number().int(),
      })
      .strict(),
  })
  .strict();

export const checkpointSnapshotOutputSchema = z.union([
  z
    .object({
      ok: z.literal(true),
      action: z.enum(['status', 'issue', 'bypass']),
      uncoveredCount: z.number().int(),
      meaningful: z.boolean(),
      lastCoveredSnapshotId: z.string().nullable(),
      bypassed: z.array(z.object({ snapshotId: z.string(), evidenceCount: z.number().int() }).strict()),
      queuePending: z.number().int(),
      queueDead: z.number().int(),
      snapshot: snapshot.nullable(),
      reused: z.boolean(),
      /**
       * How to save: pass `runId` (the SOURCE Run, not the author's own Run) and `meta.checkpoint` exactly.
       * Live finding (2026-11-30): a recovering session passed its own Run and was correctly refused.
       */
      saveWith: z
        .object({
          runId: z.string(),
          checkpoint: z.object({ snapshotId: z.string(), evidenceDigest: z.string() }).strict(),
        })
        .strict()
        .nullable(),
      limitations: z.array(z.string()),
    })
    .strict(),
  z
    .object({
      ok: z.literal(false),
      error: z.enum([
        'unsupported_storage',
        'auth_required',
        'run_not_found',
        'nothing_uncovered',
        'invalid_request',
        'snapshot_not_open',
      ]),
      howToFix: z.string(),
    })
    .strict(),
]);

export type CheckpointSnapshotInput = z.infer<typeof checkpointSnapshotInputSchema>;
export type CheckpointSnapshotOutput = z.infer<typeof checkpointSnapshotOutputSchema>;
