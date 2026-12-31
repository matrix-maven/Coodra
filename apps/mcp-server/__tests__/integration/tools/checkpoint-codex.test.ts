import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { migrateSqlite, type SqliteHandle } from '@coodra/db';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ToolRegistry } from '../../../src/framework/tool-registry.js';
import { createContextPackStore } from '../../../src/lib/context-pack.js';
import { createDbClient } from '../../../src/lib/db.js';
import { createRunRecorder } from '../../../src/lib/run-recorder.js';
import { createCheckpointSnapshotToolRegistration } from '../../../src/tools/checkpoint-snapshot/manifest.js';
import { createLifecycleEventToolRegistration } from '../../../src/tools/lifecycle-event/manifest.js';
import { createReadRunEvidenceToolRegistration } from '../../../src/tools/read-run-evidence/manifest.js';
import { createSaveContextPackToolRegistration } from '../../../src/tools/save-context-pack/manifest.js';
import { makeFakeDeps } from '../../helpers/fake-deps.js';
import { drainOutbox } from '../_helpers/drain-outbox.js';

// biome-ignore lint/suspicious/noExplicitAny: loosely-typed tool output fixture
type Out = Record<string, any>;

// COOD-134: Codex hook payload shapes as observed live on Codex 0.171.0-alpha.13.2.
const SUCCESS = 'Exit code: 0\nWall time: 0 seconds\nOutput:\nSuccess. Updated the following files:\nA notes.txt\n';
const ADD = '*** Begin Patch\n*** Add File: notes.txt\n+probe\n*** End Patch';

describe('COOD-134 Codex checkpoints through lifecycle_event', () => {
  let db: SqliteHandle;
  let close: () => Promise<void>;
  let cwd: string;
  let registry: ToolRegistry;
  let runId: string;
  const slug = 'codex-checkpoint';

  const fire = async (name: string, extra: Record<string, unknown> = {}) =>
    (
      await registry.handleCall(
        'lifecycle_event',
        {
          agentType: 'codex',
          rawPayload: {
            session_id: '01a23076-f764-74c1-88e9-296f3964a4d9',
            turn_id: 'turn-1',
            hook_event_name: name,
            cwd,
            model: 'gpt-6.2-sol',
            permission_mode: 'bypassPermissions',
            ...extra,
          },
        },
        'http-codex-hooks',
        { agentType: 'codex' },
      )
    ).structuredContent as Out;
  const call = async (tool: string, input: Record<string, unknown>) =>
    (await registry.handleCall(tool, input, 'stdio-codex-agent')).structuredContent as Out;
  const patch = (id: string, response: string = SUCCESS, command: string = ADD) =>
    fire('PostToolUse', {
      tool_name: 'apply_patch',
      tool_use_id: id,
      tool_input: { command },
      tool_response: response,
    });
  const configure = (checkpoint: Record<string, unknown>) =>
    writeFile(join(cwd, '.coodra', 'config.json'), JSON.stringify({ projectSlug: slug, checkpoint }));

  beforeEach(async () => {
    const client = createDbClient({ mode: 'solo', sqlite: { path: ':memory:', skipPragmas: true } });
    const handle = client.asInternalHandle();
    if (handle.kind !== 'sqlite') throw new Error('expected SQLite');
    db = handle;
    close = () => client.client.close();
    migrateSqlite(db.db);
    cwd = await mkdtemp(join(tmpdir(), 'coodra-ckpt-codex-'));
    await mkdir(join(cwd, '.coodra'));
    await configure({ stop: 'request' });
    const store = createContextPackStore({ db, contextPacksRoot: join(cwd, 'packs') });
    registry = new ToolRegistry({ deps: makeFakeDeps({ runRecorder: createRunRecorder({ db }), contextPack: store }) });
    registry.register(createLifecycleEventToolRegistration({ db, mode: 'solo', contextPacksRoot: join(cwd, 'packs') }));
    registry.register(createCheckpointSnapshotToolRegistration({ db, mode: 'solo' }));
    registry.register(createReadRunEvidenceToolRegistration({ db, mode: 'solo' }));
    registry.register(createSaveContextPackToolRegistration({ db }));
    runId = String((await fire('UserPromptSubmit', { prompt: 'x' })).runId);
    expect(runId).toContain(':01a23076-f764-74c1-88e9-296f3964a4d9:');
    await drainOutbox(db);
  });
  afterEach(async () => {
    await close();
    await rm(cwd, { recursive: true, force: true });
  });

  it('a successful apply_patch makes Stop request a checkpoint in the Codex wire shape, and the save covers it', async () => {
    await patch('exec-1');
    await drainOutbox(db);
    const stop = (await fire('Stop', { stop_hook_active: false, last_assistant_message: 'done' })).hookOutput as Out;
    expect(stop).toEqual({ decision: 'block', reason: expect.stringContaining(runId) });
    expect(stop.ok).toBeUndefined();

    const status = await call('checkpoint_snapshot', { projectSlug: slug, sourceRunId: runId, action: 'status' });
    expect(status.snapshot.evidence.map((e: Out) => [e.tool, e.execution])).toContainEqual([
      'apply_patch',
      'succeeded',
    ]);
    const evidence = await call('read_run_evidence', {
      projectSlug: slug,
      sourceRunId: runId,
      eventIds: status.snapshot.evidence.map((e: Out) => e.id),
    });
    expect(evidence.ok).toBe(true);
    const saved = await call('save_context_pack', {
      runId: status.saveWith.runId,
      title: 'Codex checkpoint',
      content: 'recap',
      meta: { checkpoint: status.saveWith.checkpoint },
    });
    expect(saved.checkpoint.covered).toBe(true);
    // Covered: the continued turn's Stop lets Codex stop.
    expect((await fire('Stop', { stop_hook_active: true })).hookOutput).toEqual({});
  });

  it('shell edits and failed patches are not proof, so Stop does not ask', async () => {
    await fire('PostToolUse', {
      tool_name: 'Bash',
      tool_use_id: 'exec-sh',
      tool_input: { command: 'printf x > notes.txt' },
      tool_response: '',
    });
    await patch('exec-bad', 'Exit code: 1\nWall time: 0 seconds\nOutput:\nerror: missing.txt not found\n');
    await drainOutbox(db);
    expect((await fire('Stop', { stop_hook_active: false })).hookOutput).toEqual({});
  });

  it('the request is bounded by the attempt budget even though Codex has no built-in Stop loop cap', async () => {
    await patch('exec-1');
    await drainOutbox(db);
    const outputs: Out[] = [];
    for (let i = 0; i < 4; i++) outputs.push((await fire('Stop', { stop_hook_active: i > 0 })).hookOutput as Out);
    const asks = outputs.filter((o) => o.decision === 'block').length;
    expect(asks).toBeGreaterThan(0);
    expect(asks).toBeLessThanOrEqual(2);
    expect(outputs.at(-1)).toEqual({});
  });

  it('PreCompact never vetoes Codex compaction while checkpoint requests are on; the pending state survives', async () => {
    await patch('exec-1');
    await drainOutbox(db);
    const out = (await fire('PreCompact', { trigger: 'auto' })).hookOutput as Out;
    expect(out.continue).toBeUndefined();
    const note = JSON.stringify((await fire('SessionStart', { source: 'compact' })).hookOutput);
    expect(note).toContain(runId);
  });

  it('checkpoint requests off: Stop never asks', async () => {
    await configure({ stop: 'off' });
    await patch('exec-1');
    await drainOutbox(db);
    expect((await fire('Stop', { stop_hook_active: false })).hookOutput).toEqual({});
  });
});
