import { createHash } from 'node:crypto';
import type { DbHandle } from '@coodra/db';
import type { ToolRegistration } from '../../framework/tool-registry.js';
import { createBindWorkPackHandler } from './handler.js';
import { bindWorkPackInputSchema, bindWorkPackOutputSchema } from './schema.js';
export function createBindWorkPackToolRegistration(deps: {
  db: DbHandle;
  mode: 'solo' | 'team';
}): ToolRegistration<typeof bindWorkPackInputSchema, typeof bindWorkPackOutputSchema> {
  return {
    name: 'bind_work_pack',
    title: 'Coodra: bind_work_pack',
    description:
      'Call this when an explicitly resolved task starts or changes in a source Run. Read status first, then bind with the expectedBindingId and a reason; workPackSlug null explicitly unbinds. Additional slugs preserve intentional shared work. Returns immutable binding history and current state, or binding_conflict for a concurrent change. Local solo SQLite only. Binding establishes task association, never agreement with a Decision or specification.',
    inputSchema: bindWorkPackInputSchema,
    outputSchema: bindWorkPackOutputSchema,
    idempotencyKey: (input) => ({
      kind: input?.action === 'bind' ? 'mutating' : 'readonly',
      key: `bind_work_pack:${createHash('sha256')
        .update(JSON.stringify(input ?? {}))
        .digest('hex')}`,
    }),
    handler: createBindWorkPackHandler(deps),
  };
}
