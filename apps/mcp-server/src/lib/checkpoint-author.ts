import { type DbHandle, postgresSchema, sqliteSchema } from '@coodra/db';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import type { ToolContext } from '../framework/tool-context.js';

export const checkpointAuthorSchema = z
  .object({
    runId: z.string().nullable(),
    transportSessionId: z.string(),
    agentType: z.string(),
    identitySource: z.enum(['transport_binding', 'transport_only']),
  })
  .strict();
export type CheckpointAuthor = z.infer<typeof checkpointAuthorSchema>;

export async function resolveCheckpointAuthor(
  db: DbHandle,
  ctx: ToolContext,
  projectId: string,
): Promise<CheckpointAuthor> {
  let runId: string | null = null;
  if (ctx.boundRunId !== undefined && ctx.boundRunId !== null) {
    const runs = db.kind === 'sqlite' ? sqliteSchema.runs : postgresSchema.runs;
    const rows =
      db.kind === 'sqlite'
        ? await db.db
            .select({ projectId: sqliteSchema.runs.projectId })
            .from(sqliteSchema.runs)
            .where(eq(runs.id, ctx.boundRunId))
            .limit(1)
        : await db.db
            .select({ projectId: postgresSchema.runs.projectId })
            .from(postgresSchema.runs)
            .where(eq(runs.id, ctx.boundRunId))
            .limit(1);
    if (rows[0]?.projectId === projectId) runId = ctx.boundRunId;
  }
  return {
    runId,
    transportSessionId: ctx.sessionId,
    agentType: ctx.agentType,
    identitySource: runId === null ? 'transport_only' : 'transport_binding',
  };
}
