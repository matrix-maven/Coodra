import { type DbHandle, type RunCheckpointDiagnostics, readRunCheckpointDiagnostics } from '@coodra/db';

import { createWebDb } from '@/lib/db';

/**
 * COOD-117: capture and checkpoint diagnostics for one Run (read-only). Local SQLite only; on Postgres the
 * result says `supported: false` rather than reporting zeros as if nothing happened.
 */
export async function getRunCheckpointDiagnostics(
  runId: string,
  db?: DbHandle,
): Promise<RunCheckpointDiagnostics | null> {
  return readRunCheckpointDiagnostics(db ?? createWebDb(), runId);
}
