import { createHash } from 'node:crypto';
import type { ToolRegistration } from '../../framework/tool-registry.js';
import { type CheckpointSnapshotDeps, createCheckpointSnapshotHandler } from './handler.js';
import { checkpointSnapshotInputSchema, checkpointSnapshotOutputSchema } from './schema.js';

export function createCheckpointSnapshotToolRegistration(
  deps: CheckpointSnapshotDeps,
): ToolRegistration<typeof checkpointSnapshotInputSchema, typeof checkpointSnapshotOutputSchema> {
  return {
    name: 'checkpoint_snapshot',
    title: 'Coodra: checkpoint_snapshot',
    description:
      'Call this before authoring a session checkpoint. action "issue" freezes the uncovered, privacy-reviewed evidence ' +
      'of a source Run into a server-issued snapshot (repeat calls with unchanged evidence return the same snapshot). ' +
      'Read its events with read_run_evidence eventIds, then save the recap with save_context_pack passing ' +
      'runId = saveWith.runId (the SOURCE Run, even when you are a different session) and meta.checkpoint ' +
      '{ snapshotId, evidenceDigest } exactly as returned in saveWith. "status" is read-only; "bypass" ' +
      'explicitly abandons an open snapshot and never counts as coverage. Local solo SQLite only.',
    inputSchema: checkpointSnapshotInputSchema,
    outputSchema: checkpointSnapshotOutputSchema,
    idempotencyKey: (input) => ({
      kind: 'readonly',
      key: `readonly:checkpoint_snapshot:${createHash('sha256')
        .update(JSON.stringify(input ?? {}))
        .digest('hex')}`,
    }),
    handler: createCheckpointSnapshotHandler(deps),
  };
}
