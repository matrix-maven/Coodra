import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { migrateSqlite, type SqliteHandle } from '@coodra/db';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ToolRegistry } from '../../../src/framework/tool-registry.js';
import { createDbClient } from '../../../src/lib/db.js';
import { createRunRecorder } from '../../../src/lib/run-recorder.js';
import { createLifecycleEventToolRegistration } from '../../../src/tools/lifecycle-event/manifest.js';
import { createReadRunEvidenceToolRegistration } from '../../../src/tools/read-run-evidence/manifest.js';
import { makeFakeDeps } from '../../helpers/fake-deps.js';
import { drainOutbox } from '../_helpers/drain-outbox.js';

describe('native lifecycle evidence -> privacy -> durable queue -> exact readback', () => {
  let db: SqliteHandle;
  let close: () => Promise<void>;
  let cwd: string;
  let registry: ToolRegistry;
  let runId: string;
  const slug = 'fixture-evidence';
  async function fire(name: string, extra: Record<string, unknown> = {}) {
    const result = await registry.handleCall(
      'lifecycle_event',
      {
        agentType: 'claude_code',
        rawPayload: {
          session_id: 'native-fixture',
          hook_event_name: name,
          cwd,
          ...extra,
        },
      },
      'fixture-transport',
      { agentType: 'claude_code' },
    );
    return result.structuredContent as Record<string, unknown>;
  }
  async function read(extra = {}) {
    const result = await registry.handleCall(
      'read_run_evidence',
      { projectSlug: slug, sourceRunId: runId, ...extra },
      'author-session',
    );
    return result.structuredContent as Record<string, unknown>;
  }
  beforeEach(async () => {
    const client = createDbClient({ mode: 'solo', sqlite: { path: ':memory:', skipPragmas: true } });
    const handle = client.asInternalHandle();
    if (handle.kind !== 'sqlite') throw new Error('expected SQLite');
    db = handle;
    close = () => client.client.close();
    migrateSqlite(db.db);
    cwd = await mkdtemp(join(tmpdir(), 'coodra-evidence-'));
    await mkdir(join(cwd, '.coodra'));
    await writeFile(
      join(cwd, '.coodra', 'config.json'),
      JSON.stringify({ projectSlug: slug, capture: { toolResults: true, excludePaths: ['private'] } }),
    );
    registry = new ToolRegistry({ deps: makeFakeDeps({ runRecorder: createRunRecorder({ db }) }) });
    registry.register(createLifecycleEventToolRegistration({ db, mode: 'solo', contextPacksRoot: join(cwd, 'packs') }));
    registry.register(createReadRunEvidenceToolRegistration({ db, mode: 'solo' }));
    const started = await fire('SessionStart');
    runId = String(started.runId);
    await drainOutbox(db);
  });
  afterEach(async () => {
    await close();
    await rm(cwd, { recursive: true, force: true });
  });

  it('reports acceptance before drain and exposes result/source identity after drain', async () => {
    const response = await fire('PostToolUse', {
      tool_name: 'Write',
      tool_use_id: 'write-1',
      tool_input: { file_path: join(cwd, 'file.ts'), token: 'do-not-store' },
      tool_response: { type: 'create', filePath: join(cwd, 'file.ts'), secret: 'private-result' },
    });
    const capture = response.capture as { status: string; eventId: string };
    expect(capture.status).toBe('accepted');
    expect(JSON.stringify(db.raw.prepare('SELECT payload FROM pending_jobs').all())).not.toContain('private-result');
    expect(JSON.stringify(db.raw.prepare('SELECT payload FROM pending_jobs').all())).not.toContain('do-not-store');
    const before = await read({ eventIds: [capture.eventId] });
    expect(before.events).toEqual([]);
    expect((before.queue as { pending: number }).pending).toBeGreaterThan(0);
    await drainOutbox(db);
    const after = await read({ eventIds: [capture.eventId] });
    const events = after.events as Array<{
      output: Record<string, unknown>;
      evidence: { executionStatus: string; source: Record<string, unknown> };
    }>;
    expect(events).toHaveLength(1);
    expect(events[0]?.output.type).toBe('create');
    expect(events[0]?.evidence.executionStatus).toBe('succeeded');
    expect(events[0]?.evidence.source.sessionId).toBe('native-fixture');
    expect(events[0]?.evidence.source.workPackAssociation).toBe('unknown');
    expect(events[0]?.evidence.source.agentType).toBe('claude_code');
  });

  it('omits private path content from both policy and event queues', async () => {
    const input = { file_path: join(cwd, '.env'), content: 'unique-private-content' };
    await fire('PreToolUse', { tool_name: 'Write', tool_use_id: 'private-1', tool_input: input });
    await fire('PostToolUse', {
      tool_name: 'Write',
      tool_use_id: 'private-1',
      tool_input: input,
      tool_response: 'unique-private-result',
    });
    await drainOutbox(db);
    expect(JSON.stringify(db.raw.prepare('SELECT payload FROM pending_jobs').all())).not.toContain('unique-private');
    expect(JSON.stringify(db.raw.prepare('SELECT tool_input FROM run_events').all())).not.toContain('unique-private');
    expect(JSON.stringify(db.raw.prepare('SELECT tool_input_snapshot FROM policy_decisions').all())).not.toContain(
      'unique-private',
    );
  });

  it('preserves failed, empty and absent results and does not collapse separate Stop occurrences', async () => {
    await fire('PostToolUseFailure', { tool_name: 'Write', tool_use_id: 'failure', tool_error: 'fixture failed' });
    await fire('PostToolUse', { tool_name: 'Read', tool_use_id: 'empty', tool_response: '' });
    await fire('PostToolUse', { tool_name: 'Read', tool_use_id: 'missing' });
    await fire('Stop');
    await fire('Stop');
    await drainOutbox(db);
    const result = await read();
    const text = JSON.stringify(result.events);
    expect(text).toContain('fixture failed');
    expect(text).toContain('unavailable');
    const stops = db.raw.prepare("SELECT id FROM run_events WHERE tool_name = 'Stop'").all();
    expect(stops).toHaveLength(2);
  });

  it('keeps unreviewed legacy rows out and validates project scope', async () => {
    db.raw
      .prepare(
        "INSERT INTO run_events (id, run_id, phase, tool_name, tool_use_id, tool_input) VALUES ('legacy', ?, 'post', 'Write', 'old', ?)",
      )
      .run(runId, JSON.stringify({ output: 'legacy-private-content' }));
    expect(JSON.stringify(await read())).not.toContain('legacy-private-content');
    expect((await read({ projectSlug: 'other-project' })).error).toBe('run_not_found');
    await drainOutbox(db);
    expect(db.raw.prepare("SELECT id FROM run_events WHERE tool_name = 'coodra__read_run_evidence'").all()).toEqual([]);
  });

  it('reports dead evidence and exact-ID misses without calling them persisted', async () => {
    await fire('PostToolUse', {
      tool_name: 'Write',
      tool_use_id: 'dead',
      tool_response: { type: 'create', filePath: 'fixture.ts' },
    });
    db.raw.prepare("UPDATE pending_jobs SET status = 'dead' WHERE queue = 'run_event'").run();
    const result = await read({ eventIds: ['missing-id'] });
    expect(result.events).toEqual([]);
    expect((result.queue as { dead: number }).dead).toBeGreaterThan(0);
    expect(result.missingEventIds).toEqual(['missing-id']);
  });

  it('bounds reads and exposes empty exact selections; team mode reads the local store (COOD-133)', async () => {
    const limited = await read({ limit: 1 });
    expect((limited.events as unknown[]).length).toBeLessThanOrEqual(1);
    expect((await read({ eventIds: [] })).events).toEqual([]);
    const team = new ToolRegistry({ deps: makeFakeDeps() });
    team.register(createReadRunEvidenceToolRegistration({ db, mode: 'team' }));
    const result = await team.handleCall('read_run_evidence', { projectSlug: slug, sourceRunId: runId }, 'team-read');
    // Team mode runs on the same local SQLite store; identity and teammate-Run boundaries are covered in
    // checkpoint-team.test.ts. The result depends on this machine's team identity, so only storage is asserted.
    expect((result.structuredContent as { error?: string }).error).not.toBe('unsupported_storage');
  });

  it('returns failed acceptance to the hook caller if the evidence queue is unavailable', async () => {
    db.raw.prepare('DROP TABLE pending_jobs').run();
    const result = await fire('PostToolUse', {
      tool_name: 'Read',
      tool_use_id: 'enqueue-failed',
      tool_response: 'fixture',
    });
    expect(result.capture).toMatchObject({ status: 'rejected', reason: 'enqueue_failed' });
    expect(result.hookOutput).toBeDefined();
  });

  it('deduplicates stable native IDs without collapsing distinct long identities', async () => {
    const prefix = 'long-'.repeat(60);
    for (const id of [`${prefix}a`, `${prefix}a`, `${prefix}b`]) {
      await fire('PostToolUse', { tool_name: 'Read', tool_use_id: id, tool_response: 'fixture' });
    }
    await drainOutbox(db);
    const result = await read();
    const nativeIds = (result.events as Array<{ evidence: { source: { toolUseId: string } } }>)
      .map((event) => event.evidence.source.toolUseId)
      .filter((id) => id?.startsWith(prefix));
    expect(nativeIds).toHaveLength(2);
  });
});
