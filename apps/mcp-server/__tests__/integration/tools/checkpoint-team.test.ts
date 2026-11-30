import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ensureProject, migrateSqlite, type SqliteHandle } from '@coodra/db';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Team identity is the only thing mocked: the actor a verified Clerk session would yield.
const actor = vi.hoisted(() => ({
  current: { kind: 'identity', actor: { userId: 'user_me', orgId: 'org_team', source: 'clerk' } } as unknown,
}));
vi.mock('../../../src/lib/actor-identity.js', async (orig) => ({
  ...(await orig<typeof import('../../../src/lib/actor-identity.js')>()),
  requireActorIdentityForTeamMode: async () => actor.current,
}));

import { ToolRegistry } from '../../../src/framework/tool-registry.js';
import { createContextPackStore } from '../../../src/lib/context-pack.js';
import { createDbClient } from '../../../src/lib/db.js';
import { createRunRecorder } from '../../../src/lib/run-recorder.js';
import { createBindWorkPackToolRegistration } from '../../../src/tools/bind-work-pack/manifest.js';
import { createCheckpointSnapshotToolRegistration } from '../../../src/tools/checkpoint-snapshot/manifest.js';
import { createLifecycleEventToolRegistration } from '../../../src/tools/lifecycle-event/manifest.js';
import { createReadRunEvidenceToolRegistration } from '../../../src/tools/read-run-evidence/manifest.js';
import { createSaveContextPackToolRegistration } from '../../../src/tools/save-context-pack/manifest.js';
import { makeFakeDeps } from '../../helpers/fake-deps.js';
import { drainOutbox } from '../_helpers/drain-outbox.js';

// biome-ignore lint/suspicious/noExplicitAny: loosely-typed tool output fixture
type Out = Record<string, any>;

describe('COOD-133 checkpoint tools in team mode (local SQLite store)', () => {
  let db: SqliteHandle;
  let close: () => Promise<void>;
  let cwd: string;
  let registry: ToolRegistry;
  let runId: string;
  const slug = 'team-checkpoint';

  const fire = async (name: string, extra: Record<string, unknown> = {}) =>
    (
      await registry.handleCall(
        'lifecycle_event',
        { agentType: 'claude_code', rawPayload: { session_id: 'native-team', hook_event_name: name, cwd, ...extra } },
        'stdio-team',
        { agentType: 'claude_code' },
      )
    ).structuredContent as Out;
  const call = async (tool: string, input: Record<string, unknown>) =>
    (await registry.handleCall(tool, input, 'stdio-team')).structuredContent as Out;
  const write = (id: string) =>
    fire('PostToolUse', {
      tool_name: 'Write',
      tool_use_id: id,
      tool_input: { file_path: 'a.ts' },
      tool_response: { type: 'create', filePath: 'a.ts' },
    });
  const syncJobs = () =>
    db.raw
      .prepare(
        "SELECT id, payload FROM pending_jobs WHERE queue = 'sync_to_cloud' AND payload LIKE '%checkpoint_snapshots%'",
      )
      .all() as Array<{ id: string; payload: string }>;

  beforeEach(async () => {
    vi.stubEnv('COODRA_MODE', 'team');
    actor.current = { kind: 'identity', actor: { userId: 'user_me', orgId: 'org_team', source: 'clerk' } };
    const client = createDbClient({ mode: 'solo', sqlite: { path: ':memory:', skipPragmas: true } });
    const handle = client.asInternalHandle();
    if (handle.kind !== 'sqlite') throw new Error('expected SQLite');
    db = handle;
    close = () => client.client.close();
    migrateSqlite(db.db);
    cwd = await mkdtemp(join(tmpdir(), 'coodra-ckpt-team-'));
    await mkdir(join(cwd, '.coodra'));
    await writeFile(
      join(cwd, '.coodra', 'config.json'),
      JSON.stringify({ projectSlug: slug, capture: { toolResults: true }, checkpoint: { stop: 'request' } }),
    );
    const store = createContextPackStore({ db, contextPacksRoot: join(cwd, 'packs') });
    registry = new ToolRegistry({ deps: makeFakeDeps({ runRecorder: createRunRecorder({ db }), contextPack: store }) });
    registry.register(createLifecycleEventToolRegistration({ db, mode: 'team', contextPacksRoot: join(cwd, 'packs') }));
    registry.register(createCheckpointSnapshotToolRegistration({ db, mode: 'team' }));
    registry.register(createReadRunEvidenceToolRegistration({ db, mode: 'team' }));
    registry.register(createBindWorkPackToolRegistration({ db, mode: 'team' }));
    registry.register(createSaveContextPackToolRegistration({ db }));
    // Team mode never auto-registers: the project exists because the team registered (and synced) it.
    await ensureProject(db, { slug, orgId: 'org_team', name: slug, cwd });
    runId = String((await fire('UserPromptSubmit', { prompt: 'x' })).runId);
    expect(runId).toContain(':native-team:');
    await drainOutbox(db);
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await close();
    await rm(cwd, { recursive: true, force: true });
  });

  it('requests, saves and covers a checkpoint in team mode, and enqueues each snapshot state for sync', async () => {
    await write('w1');
    await drainOutbox(db);
    const stop = (await fire('Stop')).hookOutput as Out;
    expect(stop.decision).toBe('block');
    expect(syncJobs().length).toBe(1);
    const status = await call('checkpoint_snapshot', { projectSlug: slug, sourceRunId: runId, action: 'status' });
    const evidence = await call('read_run_evidence', {
      projectSlug: slug,
      sourceRunId: runId,
      eventIds: status.snapshot.evidence.map((e: Out) => e.id),
    });
    expect(evidence.ok).toBe(true);
    const saved = await call('save_context_pack', {
      runId: status.saveWith.runId,
      title: 'Team checkpoint',
      content: 'recap',
      meta: { checkpoint: status.saveWith.checkpoint },
    });
    expect(saved.checkpoint.covered).toBe(true);
    const jobs = syncJobs().map((j) => j.id);
    expect(jobs.some((id) => id.endsWith(':covered:1'))).toBe(true);
    expect(jobs.some((id) => id.endsWith(':issued:1'))).toBe(true);
  });

  it("refuses a teammate's pulled Run as not found in every tool and keeps it out of recovery notes", async () => {
    await write('w1');
    await drainOutbox(db);
    await call('checkpoint_snapshot', { projectSlug: slug, sourceRunId: runId, action: 'issue' });
    db.raw.prepare("UPDATE runs SET created_by_user_id = 'user_teammate' WHERE id = ?").run(runId);
    expect((await call('checkpoint_snapshot', { projectSlug: slug, sourceRunId: runId, action: 'status' })).error).toBe(
      'run_not_found',
    );
    expect((await call('read_run_evidence', { projectSlug: slug, sourceRunId: runId })).error).toBe('run_not_found');
    expect((await call('bind_work_pack', { runId, action: 'status' })).error).toBe('run_not_found');
    const note = JSON.stringify((await fire('SessionStart', { source: 'startup' })).hookOutput);
    expect(note).not.toContain('Interrupted checkpoint capture');
    // The caller's own Runs (created on this machine, no creator stamp, or stamped with the caller) still work.
    db.raw.prepare("UPDATE runs SET created_by_user_id = 'user_me' WHERE id = ?").run(runId);
    expect((await call('checkpoint_snapshot', { projectSlug: slug, sourceRunId: runId, action: 'status' })).ok).toBe(
      true,
    );
  });

  it('requires a verified identity in team mode', async () => {
    actor.current = { kind: 'auth_required', howToFix: 'Run `coodra login`.' };
    for (const out of [
      await call('checkpoint_snapshot', { projectSlug: slug, sourceRunId: runId, action: 'status' }),
      await call('read_run_evidence', { projectSlug: slug, sourceRunId: runId }),
      await call('bind_work_pack', { runId, action: 'status' }),
    ])
      expect(out).toMatchObject({ ok: false, error: 'auth_required' });
  });

  it('solo mode enqueues no sync jobs', async () => {
    vi.stubEnv('COODRA_MODE', 'solo');
    await write('w1');
    await drainOutbox(db);
    await call('checkpoint_snapshot', { projectSlug: slug, sourceRunId: runId, action: 'issue' });
    expect(syncJobs()).toEqual([]);
  });
});
