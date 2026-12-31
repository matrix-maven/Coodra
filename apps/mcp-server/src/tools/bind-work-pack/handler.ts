import type { DbHandle } from '@coodra/db';
import type { z } from 'zod';
import type { ToolContext } from '../../framework/tool-context.js';
import { checkpointRunAccess } from '../../lib/checkpoint-team.js';
import { bindWorkPacks, readWorkPackBinding } from '../../lib/work-pack-binding.js';
import type { bindWorkPackInputSchema, bindWorkPackOutputSchema } from './schema.js';
export function createBindWorkPackHandler({ db, mode }: { db: DbHandle; mode: 'solo' | 'team' }) {
  return async function bindWorkPack(
    input: z.infer<typeof bindWorkPackInputSchema>,
    ctx: ToolContext,
  ): Promise<z.infer<typeof bindWorkPackOutputSchema>> {
    if (db.kind !== 'sqlite')
      return {
        ok: false,
        error: 'unsupported_storage',
        howToFix: 'Explicit binding history uses the local SQLite store (solo or team mode); this store is not SQLite.',
      };
    const access = await checkpointRunAccess(db, mode, input.runId);
    if (access.kind === 'auth_required') return { ok: false, error: 'auth_required', howToFix: access.howToFix };
    if (access.kind === 'foreign_run')
      return { ok: false, error: 'run_not_found', howToFix: 'Use a registered source Run.' };
    const run = db.raw.prepare('SELECT project_id FROM runs WHERE id = ?').get(input.runId) as
      | { project_id: string }
      | undefined;
    if (run === undefined) return { ok: false, error: 'run_not_found', howToFix: 'Use a registered source Run.' };
    const current = readWorkPackBinding(db, input.runId);
    if (input.action === 'status') return { ok: true, binding: current, current, replayed: false };
    if (
      input.workPackSlug === undefined ||
      input.expectedBindingId === undefined ||
      input.reason === undefined ||
      (input.workPackSlug === null && input.alsoWorkPackSlugs.length > 0)
    ) {
      return {
        ok: false,
        error: 'invalid_request',
        howToFix:
          'bind requires workPackSlug (null to unbind), expectedBindingId from status (possibly null), and a reason.',
      };
    }
    const workPackIds: string[] = [];
    for (const slug of input.workPackSlug === null ? [] : [input.workPackSlug, ...input.alsoWorkPackSlugs]) {
      const pack = db.raw
        .prepare('SELECT id FROM work_packs WHERE project_id = ? AND slug = ?')
        .get(run.project_id, slug) as { id: string } | undefined;
      if (pack === undefined)
        return {
          ok: false,
          error: 'work_pack_not_found',
          howToFix: 'Every binding must name a Work Pack in the source project.',
        };
      workPackIds.push(pack.id);
    }
    const result = bindWorkPacks(db, {
      runId: input.runId,
      workPackIds,
      expectedBindingId: input.expectedBindingId,
      actionKey: ctx.idempotencyKey.key,
      reason: input.reason,
      actorSessionId: ctx.sessionId,
      now: ctx.now(),
    });
    return result.ok
      ? { ...result, current: readWorkPackBinding(db, input.runId) }
      : { ...result, howToFix: 'Read binding status and reconcile the current source Run binding before retrying.' };
  };
}
