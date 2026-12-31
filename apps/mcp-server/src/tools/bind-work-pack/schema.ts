import { workPackBindingSchema } from '@coodra/shared';
import { z } from 'zod';
export const bindWorkPackInputSchema = z
  .object({
    runId: z.string().min(1).max(512),
    action: z.enum(['status', 'bind']).default('status'),
    workPackSlug: z.string().min(1).max(128).nullable().optional(),
    alsoWorkPackSlugs: z.array(z.string().min(1).max(128)).max(9).default([]),
    expectedBindingId: z.string().min(1).max(256).nullable().optional(),
    reason: z.string().min(1).max(512).optional(),
  })
  .strict();
export const bindWorkPackOutputSchema = z.union([
  z
    .object({
      ok: z.literal(true),
      binding: workPackBindingSchema,
      current: workPackBindingSchema,
      replayed: z.boolean(),
    })
    .strict(),
  z
    .object({
      ok: z.literal(false),
      error: z.enum([
        'unsupported_storage',
        'auth_required',
        'invalid_request',
        'run_not_found',
        'work_pack_not_found',
        'binding_conflict',
      ]),
      howToFix: z.string(),
    })
    .strict(),
]);
