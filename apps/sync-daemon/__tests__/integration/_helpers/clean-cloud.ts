import type { PostgresHandle } from '@coodra/db';

/**
 * Reset the cloud test database between tests: empty every table except `projects` (and drizzle's own
 * bookkeeping), then remove all projects but the `__global__` sentinel. Introspecting the schema keeps this
 * correct when a migration adds a table that references projects or runs; a fixed DELETE list went stale
 * (memory_access_daily, policies, ...) and made cleanup itself fail.
 */
export async function cleanCloud(cloud: PostgresHandle): Promise<void> {
  const rows = (await cloud.raw.unsafe(
    `SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> 'projects' AND tablename NOT LIKE '%drizzle%'`,
  )) as unknown as Array<{ tablename: string }>;
  if (rows.length > 0) {
    await cloud.raw.unsafe(`TRUNCATE TABLE ${rows.map((r) => `"${r.tablename}"`).join(', ')} CASCADE`);
  }
  await cloud.raw.unsafe(`DELETE FROM projects WHERE id <> '__global__'`);
}
