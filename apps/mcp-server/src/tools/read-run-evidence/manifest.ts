import { createHash } from 'node:crypto';
import type { ToolRegistration } from '../../framework/tool-registry.js';
import { createReadRunEvidenceHandler, type ReadRunEvidenceDeps } from './handler.js';
import { readRunEvidenceInputSchema, readRunEvidenceOutputSchema } from './schema.js';

export function createReadRunEvidenceToolRegistration(
  deps: ReadRunEvidenceDeps,
): ToolRegistration<typeof readRunEvidenceInputSchema, typeof readRunEvidenceOutputSchema> {
  return {
    name: 'read_run_evidence',
    title: 'Coodra: read_run_evidence',
    description:
      'Call this to inspect bounded, privacy-reviewed lifecycle evidence before authoring a session recap. ' +
      'Supply projectSlug and sourceRunId; optionally request exact eventIds. Returns permitted inputs/results, ' +
      'source identities, execution uncertainty and pending/dead queue counts. Local solo SQLite only; legacy raw ' +
      'payloads are excluded. This read does not validate checkpoint coverage or advance progress. ' +
      'Returns run_not_found or unsupported_storage when unavailable.',
    inputSchema: readRunEvidenceInputSchema,
    outputSchema: readRunEvidenceOutputSchema,
    idempotencyKey: (input) => ({
      kind: 'readonly',
      key: `readonly:read_run_evidence:${createHash('sha256')
        .update(JSON.stringify(input ?? {}))
        .digest('hex')}`,
    }),
    handler: createReadRunEvidenceHandler(deps),
  };
}
