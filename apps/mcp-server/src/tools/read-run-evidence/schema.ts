import { lifecycleEvidenceSchema } from '@coodra/shared';
import { z } from 'zod';

export const readRunEvidenceInputSchema = z
  .object({
    projectSlug: z.string().min(1).max(256),
    sourceRunId: z.string().min(1).max(512),
    limit: z.number().int().min(1).max(50).default(20),
    eventIds: z.array(z.string().min(1).max(1024)).max(50).optional(),
  })
  .strict();

export const readRunEvidenceOutputSchema = z.union([
  z
    .object({
      ok: z.literal(true),
      runId: z.string(),
      sessionId: z.string(),
      agentType: z.string(),
      events: z.array(
        z
          .object({
            id: z.string(),
            phase: z.string(),
            toolName: z.string(),
            input: z.unknown(),
            output: z.unknown(),
            evidence: lifecycleEvidenceSchema,
          })
          .strict(),
      ),
      queue: z.object({ pending: z.number().int(), dead: z.number().int() }).strict(),
      hasMore: z.boolean(),
      omittedEvents: z.number().int().nonnegative(),
      missingEventIds: z.array(z.string()),
      limitations: z.array(z.string()),
    })
    .strict(),
  z
    .object({
      ok: z.literal(false),
      error: z.enum(['unsupported_storage', 'auth_required', 'run_not_found']),
      howToFix: z.string(),
    })
    .strict(),
]);

export type ReadRunEvidenceInput = z.infer<typeof readRunEvidenceInputSchema>;
export type ReadRunEvidenceOutput = z.infer<typeof readRunEvidenceOutputSchema>;
