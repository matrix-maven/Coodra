import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { migrateSqlite, readRunCheckpointDiagnostics, type SqliteHandle } from '@coodra/db';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ToolRegistry } from '../../../src/framework/tool-registry.js';
import {
  awaitPendingEvidence,
  MAX_CONTINUATION_REQUESTS,
  MAX_SNAPSHOT_EVENTS,
  recordContinuationRequest,
} from '../../../src/lib/checkpoint.js';
import { createContextPackStore } from '../../../src/lib/context-pack.js';
import { createDbClient } from '../../../src/lib/db.js';
import { createRunRecorder } from '../../../src/lib/run-recorder.js';
import { createBindWorkPackToolRegistration } from '../../../src/tools/bind-work-pack/manifest.js';
import { createCheckpointSnapshotToolRegistration } from '../../../src/tools/checkpoint-snapshot/manifest.js';
import { createGetRunIdToolRegistration } from '../../../src/tools/get-run-id/manifest.js';
import { createLifecycleEventToolRegistration } from '../../../src/tools/lifecycle-event/manifest.js';
import { createQueryDecisionsToolRegistration } from '../../../src/tools/query-decisions/manifest.js';
import { createReadContextPackToolRegistration } from '../../../src/tools/read-context-pack/manifest.js';
import { createRecordDecisionToolRegistration } from '../../../src/tools/record-decision/manifest.js';
import { createSaveContextPackToolRegistration } from '../../../src/tools/save-context-pack/manifest.js';
import { makeFakeDeps } from '../../helpers/fake-deps.js';
import { drainOutbox } from '../_helpers/drain-outbox.js';

// biome-ignore lint/suspicious/noExplicitAny: loosely-typed tool output fixture
type Out = Record<string, any>;

describe('checkpoint snapshot -> persisted pack -> validated coverage (synthetic fixtures)', () => {
  let db: SqliteHandle;
  let close: () => Promise<void>;
  let cwd: string;
  let registry: ToolRegistry;
  let runId: string;
  const slug = 'fixture-checkpoint';

  async function fire(name: string, extra: Record<string, unknown> = {}) {
    const r = await registry.handleCall(
      'lifecycle_event',
      { agentType: 'claude_code', rawPayload: { session_id: 'native-ckpt', hook_event_name: name, cwd, ...extra } },
      'fixture-transport',
      { agentType: 'claude_code' },
    );
    return r.structuredContent as Out;
  }
  const write = (id: string, response: unknown = { type: 'create', filePath: 'a.ts' }) =>
    fire('PostToolUse', {
      tool_name: 'Write',
      tool_use_id: id,
      tool_input: { file_path: 'a.ts' },
      tool_response: response,
    });
  async function call(tool: string, input: Record<string, unknown>) {
    const r = await registry.handleCall(tool, input, 'author-session');
    return r.structuredContent as Out;
  }
  const snapshot = (action: string, extra = {}) =>
    call('checkpoint_snapshot', { projectSlug: slug, sourceRunId: runId, action, ...extra });
  const save = (content: string, checkpoint?: unknown, title = 'Checkpoint') =>
    call('save_context_pack', {
      runId,
      title,
      content,
      ...(checkpoint === undefined ? {} : { meta: { checkpoint } }),
    });
  const runStatus = () =>
    (db.raw.prepare('SELECT status FROM runs WHERE id = ?').get(runId) as { status: string }).status;

  const checkpointConfig: unknown = { stop: 'request' };
  function seedPack(slug: string) {
    const source = db.raw.prepare('SELECT project_id FROM runs WHERE id = ?').get(runId) as { project_id: string };
    const id = `wp_${slug}`;
    db.raw
      .prepare(`INSERT INTO work_packs (id, project_id, slug, title, pack_type, status,
      spec_markdown, implementation_markdown, sync_markdown, metadata_json) VALUES (?, ?, ?, ?, 'task', 'draft', '', '', '', '{}')`)
      .run(id, source.project_id, slug, slug);
    return id;
  }
  async function bind(slug: string | null, extra = {}) {
    const status = await call('bind_work_pack', { runId, action: 'status' });
    return call('bind_work_pack', {
      runId,
      action: 'bind',
      workPackSlug: slug,
      expectedBindingId: status.current.bindingId,
      reason: 'Fixture explicit task switch',
      ...extra,
    });
  }
  beforeEach(async () => {
    const client = createDbClient({ mode: 'solo', sqlite: { path: ':memory:', skipPragmas: true } });
    const handle = client.asInternalHandle();
    if (handle.kind !== 'sqlite') throw new Error('expected SQLite');
    db = handle;
    close = () => client.client.close();
    migrateSqlite(db.db);
    cwd = await mkdtemp(join(tmpdir(), 'coodra-ckpt-'));
    await mkdir(join(cwd, '.coodra'));
    await writeFile(
      join(cwd, '.coodra', 'config.json'),
      JSON.stringify({ projectSlug: slug, capture: { toolResults: true }, checkpoint: checkpointConfig }),
    );
    const store = createContextPackStore({ db, contextPacksRoot: join(cwd, 'packs') });
    registry = new ToolRegistry({ deps: makeFakeDeps({ runRecorder: createRunRecorder({ db }), contextPack: store }) });
    registry.register(createLifecycleEventToolRegistration({ db, mode: 'solo', contextPacksRoot: join(cwd, 'packs') }));
    registry.register(createCheckpointSnapshotToolRegistration({ db, mode: 'solo' }));
    registry.register(createSaveContextPackToolRegistration({ db }));
    registry.register(createReadContextPackToolRegistration({ db }));
    registry.register(createBindWorkPackToolRegistration({ db, mode: 'solo' }));
    registry.register(createGetRunIdToolRegistration({ db, mode: 'solo' }));
    registry.register(createRecordDecisionToolRegistration({ db }));
    registry.register(createQueryDecisionsToolRegistration({ db }));
    runId = String((await fire('SessionStart')).runId);
    await drainOutbox(db);
  });
  afterEach(async () => {
    await close();
    await rm(cwd, { recursive: true, force: true });
  });

  describe('source and author attribution', () => {
    it('records the bound author Run separately and a retry cannot replace the original author', async () => {
      await write('author-source');
      await drainOutbox(db);
      const issued = await snapshot('issue');
      const author = await call('get_run_id', {
        projectSlug: slug,
        agentSessionId: 'author-native',
        agentType: 'codex',
      });
      expect(author.runId).not.toBe(runId);
      const saved = await save('Authored from another Run', issued.saveWith.checkpoint);
      expect(saved.checkpoint.author.runId).toBe(author.runId);
      const row = db.raw
        .prepare('SELECT source_run_id, author_run_id FROM checkpoint_snapshots WHERE id = ?')
        .get(issued.snapshot.snapshotId) as { source_run_id: string; author_run_id: string };
      expect(row).toEqual({ source_run_id: runId, author_run_id: author.runId });
      const again = await registry.handleCall(
        'save_context_pack',
        {
          runId,
          title: 'Checkpoint',
          content: 'Authored from another Run',
          meta: { checkpoint: issued.saveWith.checkpoint },
        },
        'different-author',
      );
      expect((again.structuredContent as Out).checkpoint.author.runId).toBe(author.runId);
      const next = await save('Another checkpoint', undefined, 'ordinary-after-recovery');
      expect(next.ok).toBe(true);
      const pack = await call('read_context_pack', { packId: saved.contextPackId });
      expect(pack.meta.checkpoint.author.runId).toBe(author.runId);
    });

    it('saveWith names the SOURCE runId; an author citing its own Run is refused, the source Run works (live finding)', async () => {
      await write('w1');
      await drainOutbox(db);
      const issued = await snapshot('issue');
      expect(issued.saveWith.runId).toBe(runId);
      const author = await call('get_run_id', {
        projectSlug: slug,
        agentSessionId: 'recovering-native',
        agentType: 'claude_code',
      });
      const wrong = await call('save_context_pack', {
        runId: author.runId,
        title: 'Recovered',
        content: 'recap',
        meta: { checkpoint: issued.saveWith.checkpoint },
      });
      expect(wrong.checkpoint).toMatchObject({ covered: false, reason: 'snapshot_not_found' });
      const right = await call('save_context_pack', {
        runId: issued.saveWith.runId,
        title: 'Recovered',
        content: 'recap',
        meta: { checkpoint: issued.saveWith.checkpoint },
      });
      expect(right.checkpoint.covered).toBe(true);
      const note = JSON.stringify((await fire('SessionStart')).hookOutput);
      expect(note).not.toContain('Interrupted checkpoint capture');
    });

    it('inherits the accepted pre-tool binding across a delayed queue drain and later task switch', async () => {
      const a = seedPack('a');
      const b = seedPack('b');
      expect((await bind('a')).binding.workPackIds).toEqual([a]);
      await fire('PreToolUse', { tool_name: 'Write', tool_use_id: 'delayed-a', tool_input: { file_path: 'a.ts' } });
      await bind('b');
      await write('delayed-a');
      await drainOutbox(db);
      const issued = await snapshot('issue');
      const post = issued.snapshot.evidence.find((item: Out) => item.execution === 'succeeded');
      expect(post.workPackBinding.workPackIds).toEqual([a]);
      const saved = await call('save_context_pack', {
        runId,
        title: 'A evidence',
        content: 'A work after B became current',
        meta: { checkpoint: issued.saveWith.checkpoint },
        workPackSlug: 'b',
        alsoLinkWorkPackSlugs: ['b'],
      });
      expect(saved.checkpoint.covered).toBe(true);
      expect(
        (db.raw.prepare('SELECT work_pack_id FROM runs WHERE id = ?').get(runId) as { work_pack_id: string })
          .work_pack_id,
      ).toBe(b);
      const links = db.raw
        .prepare('SELECT work_pack_id FROM work_pack_context_pack_links WHERE context_pack_id = ?')
        .all(saved.contextPackId) as { work_pack_id: string }[];
      expect(links.map((link) => link.work_pack_id)).toEqual([a]);
    });

    it('preserves A -> B -> A, shared and explicitly unbound evidence without using the latest pointer', async () => {
      const a = seedPack('a');
      const b = seedPack('b');
      const expected: Record<string, string[]> = { a1: [a], b1: [b], a2: [a], shared: [a, b], unbound: [] };
      for (const [id, task, extra] of [
        ['a1', 'a', {}],
        ['b1', 'b', {}],
        ['a2', 'a', {}],
        ['shared', 'a', { alsoWorkPackSlugs: ['b'] }],
        ['unbound', null, {}],
      ] as const) {
        await bind(task, extra);
        await fire('PreToolUse', { tool_name: 'Write', tool_use_id: id, tool_input: { file_path: 'a.ts' } });
        await write(id);
        await drainOutbox(db);
      }
      for (const [id, ids] of Object.entries(expected)) {
        const row = db.raw
          .prepare(
            "SELECT tool_input FROM run_events WHERE run_id = ? AND phase = 'post' AND json_extract(tool_input, '$.evidence.source.toolUseId') = ?",
          )
          .get(runId, id) as { tool_input: string };
        const binding = JSON.parse(row.tool_input).evidence.source.workPackBinding;
        expect(binding.workPackIds).toEqual(ids);
        expect(binding.association).toBe(ids.length === 0 ? 'unbound' : 'bound');
      }
    });

    it('rejects a concurrent stale binding and an old retry cannot rebind the current task', async () => {
      const a = seedPack('a');
      const b = seedPack('b');
      const firstInput = { runId, action: 'bind', workPackSlug: 'a', expectedBindingId: null, reason: 'first' };
      await call('bind_work_pack', firstInput);
      const stale = await call('bind_work_pack', { ...firstInput, workPackSlug: 'b' });
      expect(stale.error).toBe('binding_conflict');
      await bind('b');
      const retry = await call('bind_work_pack', firstInput);
      expect(retry.replayed).toBe(true);
      expect(retry.binding.workPackIds).toEqual([a]);
      expect(retry.current.workPackIds).toEqual([b]);
    });

    it('freezes Decision links across retry and task-scoped queries cannot borrow Run membership', async () => {
      const a = seedPack('a');
      const b = seedPack('b');
      await bind('a');
      const choice = { runId, description: 'Fixture choice on A', rationale: 'Fixture rationale' };
      const first = await call('record_decision', choice);
      await bind('b');
      await call('record_decision', choice);
      const second = await call('record_decision', { ...choice, description: 'Fixture choice on B' });
      const onA = await call('query_decisions', { projectSlug: slug, workPackId: a });
      const onB = await call('query_decisions', { projectSlug: slug, workPackId: b });
      expect(onA.decisions.map((row: Out) => row.id)).toEqual([first.decisionId]);
      expect(onB.decisions.map((row: Out) => row.id)).toEqual([second.decisionId]);
      expect(onB.associationScope).toBe('explicit_artifact_links');
      const source = db.raw.prepare('SELECT project_id FROM runs WHERE id = ?').get(runId) as { project_id: string };
      db.raw
        .prepare(`INSERT INTO external_work_items (id, project_id, provider, external_key, issue_type, title, status)
        VALUES ('jira-a', ?, 'atlassian', 'PROJ-412', 'Task', 'A', 'Open')`)
        .run(source.project_id);
      db.raw
        .prepare(
          "INSERT INTO work_pack_external_links (id, work_pack_id, external_work_item_id) VALUES ('link-a', ?, 'jira-a')",
        )
        .run(a);
      db.raw.prepare("UPDATE runs SET issue_ref = 'PROJ-999' WHERE id = ?").run(runId);
      const forIssue = await call('query_decisions', { projectSlug: slug, issueRef: 'proj-412' });
      expect(forIssue.decisions.map((row: Out) => row.id)).toEqual([first.decisionId]);
    });

    it('keeps unbound/legacy source membership unknown even if a current pointer exists', async () => {
      const a = seedPack('a');
      db.raw.prepare('UPDATE runs SET work_pack_id = ? WHERE id = ?').run(a, runId);
      await write('legacy-without-pre');
      await drainOutbox(db);
      const issued = await snapshot('issue');
      expect(issued.snapshot.evidence[0].workPackBinding.association).toBe('unknown');
      const saved = await save('Unknown historical membership', issued.saveWith.checkpoint);
      expect(
        db.raw
          .prepare('SELECT id FROM work_pack_context_pack_links WHERE context_pack_id = ?')
          .all(saved.contextPackId),
      ).toEqual([]);
    });
  });

  it('covers exactly the frozen evidence, keeps the Run active, and round-trips the manifest by exact pack id', async () => {
    await write('w1');
    await drainOutbox(db);
    const issued = await snapshot('issue');
    expect(issued.ok).toBe(true);
    expect(issued.meaningful).toBe(true);
    expect(issued.snapshot.evidence).toHaveLength(1);
    const saved = await save('narrative 1', issued.saveWith.checkpoint);
    expect(saved.checkpoint).toMatchObject({ covered: true, coveredEvents: 1 });
    expect(runStatus()).toBe('in_progress');
    const read = await call('read_context_pack', { packId: saved.contextPackId });
    expect(read.meta.checkpoint).toMatchObject(issued.saveWith.checkpoint);
    expect(read.meta.checkpoint.author.runId).toBeNull();
    expect(read.meta.checkpoint.author.transportSessionId).toBe('author-session');
    expect((await snapshot('status')).uncoveredCount).toBe(0);
    expect((await snapshot('issue')).error).toBe('nothing_uncovered');
  });

  it('keeps later work and late-arriving older evidence uncovered; a new snapshot covers only the rest', async () => {
    await write('w1');
    await drainOutbox(db);
    const first = await snapshot('issue');
    // A delayed accepted write that arrives after the snapshot with an older source timestamp.
    await write('late');
    db.raw.prepare("UPDATE run_events SET created_at = 1 WHERE tool_use_id LIKE '%late%'").run();
    await drainOutbox(db);
    await save('first narrative', first.saveWith.checkpoint);
    const status = await snapshot('status');
    expect(status.uncoveredCount).toBe(1);
    const second = await snapshot('issue');
    expect(second.snapshot.predecessorId).toBe(first.snapshot.snapshotId);
    // Identical prose for a distinct snapshot must not reuse the old pack's coverage.
    const same = await save('first narrative', second.saveWith.checkpoint);
    expect(same.checkpoint).toMatchObject({ covered: false, reason: 'manifest_mismatch' });
    expect((await snapshot('status')).uncoveredCount).toBe(1);
    const fresh = await save('second narrative', second.saveWith.checkpoint, 'Checkpoint 2');
    expect(fresh.checkpoint.covered).toBe(true);
    expect((await snapshot('status')).uncoveredCount).toBe(0);
  });

  it('reuses the same open snapshot for unchanged evidence and bounds continuation requests', async () => {
    await write('w1');
    await drainOutbox(db);
    const a = await snapshot('issue');
    const b = await snapshot('issue');
    expect(b.reused).toBe(true);
    expect(b.snapshot.snapshotId).toBe(a.snapshot.snapshotId);
    const id = a.snapshot.snapshotId as string;
    for (let i = 1; i <= MAX_CONTINUATION_REQUESTS; i++) {
      expect(recordContinuationRequest(db, id)).toEqual({ allowed: true, attempt: i });
    }
    expect(recordContinuationRequest(db, id)).toEqual({ allowed: false, reason: 'exhausted' });
  });

  it('does not treat failed, shell or read-only activity as meaningful and keeps a bypass uncovered', async () => {
    await fire('PostToolUseFailure', { tool_name: 'Write', tool_use_id: 'f1', tool_error: 'nope' });
    await fire('PostToolUse', { tool_name: 'Bash', tool_use_id: 'b1', tool_response: { stdout: 'ok' } });
    await fire('PostToolUse', { tool_name: 'Read', tool_use_id: 'r1', tool_response: 'x' });
    await drainOutbox(db);
    const issued = await snapshot('issue');
    expect(issued.meaningful).toBe(false);
    expect(issued.uncoveredCount).toBeGreaterThan(0);
    const bypassed = await snapshot('bypass', { snapshotId: issued.snapshot.snapshotId, reason: 'retries exhausted' });
    expect(bypassed.snapshot.status).toBe('bypassed');
    expect((await snapshot('status')).uncoveredCount).toBe(issued.uncoveredCount);
    expect((await save('late recap', issued.saveWith.checkpoint)).checkpoint).toMatchObject({
      covered: false,
      reason: 'snapshot_not_open',
    });
  });

  it('rejects unknown, cross-project and tampered references without advancing coverage', async () => {
    await write('w1');
    await drainOutbox(db);
    const issued = await snapshot('issue');
    const unknown = await save('n', { snapshotId: 'ckpt_missing', evidenceDigest: 'x' });
    expect(unknown.checkpoint).toMatchObject({ covered: false, reason: 'snapshot_not_found' });
    const wrongDigest = await save('n2', { snapshotId: issued.snapshot.snapshotId, evidenceDigest: 'bad' }, 'T2');
    expect(wrongDigest.checkpoint).toMatchObject({ covered: false, reason: 'manifest_mismatch' });
    // Evidence mutated after the snapshot is frozen.
    db.raw
      .prepare("UPDATE run_events SET tool_input = tool_input || ' ' WHERE id = ?")
      .run(issued.snapshot.evidence[0].id);
    const tampered = await save('n3', issued.saveWith.checkpoint, 'T3');
    expect(tampered.checkpoint).toMatchObject({ covered: false });
    expect((await snapshot('status')).uncoveredCount).toBe(1);
    expect(
      (await registry.handleCall('checkpoint_snapshot', { projectSlug: 'other', sourceRunId: runId }, 's'))
        .structuredContent,
    ).toMatchObject({ ok: false, error: 'run_not_found' });
  });

  it('a retry after persistence but before acknowledgement recovers the same save without a duplicate pack', async () => {
    await write('w1');
    await drainOutbox(db);
    const issued = await snapshot('issue');
    const first = await save('recap', issued.saveWith.checkpoint);
    // Simulate a crash between pack persistence and acknowledgement.
    db.raw
      .prepare(
        "UPDATE checkpoint_snapshots SET status = 'issued', context_pack_id = NULL, pack_content_digest = NULL, resolved_at = NULL",
      )
      .run();
    const retry = await save('recap', issued.saveWith.checkpoint);
    expect(retry.contextPackId).toBe(first.contextPackId);
    expect(retry.status).toBe('idempotent_hit');
    expect(retry.checkpoint.covered).toBe(true);
    expect(db.raw.prepare('SELECT count(*) AS n FROM context_packs WHERE run_id = ?').get(runId)).toEqual({ n: 1 });
  });

  it('ordinary saves still complete the Run', async () => {
    await save('plain recap');
    expect(runStatus()).toBe('completed');
  });

  describe('opt-in Stop coordinator', () => {
    const stopOut = async () => (await fire('Stop')).hookOutput as Out | undefined;

    it('requests a checkpoint once per stable snapshot, then bypasses explicitly and does not re-request', async () => {
      await write('w1');
      await drainOutbox(db);
      const first = await stopOut();
      expect(first?.decision).toBe('block');
      expect(first?.reason).toContain('request 1 of 2');
      const status = await snapshot('status');
      expect(first?.reason).toContain(status.snapshot.snapshotId);
      expect((await stopOut())?.reason).toContain('request 2 of 2');
      // Budget exhausted: allow the stop, record an explicit bypass, keep evidence uncovered.
      expect((await stopOut())?.decision).toBeUndefined();
      const statuses = db.raw.prepare('SELECT status FROM checkpoint_snapshots').all() as Array<{ status: string }>;
      expect(statuses.map((r) => r.status)).toEqual(['bypassed']);
      // Further Stops with the same evidence never mint a new budget.
      expect((await stopOut())?.decision).toBeUndefined();
      expect((await stopOut())?.decision).toBeUndefined();
      expect((await snapshot('status')).uncoveredCount).toBe(1);
      // New meaningful work changes the membership and starts a fresh stable attempt.
      await new Promise((resolve) => setTimeout(resolve, 5));
      await write('w2');
      await drainOutbox(db);
      expect((await stopOut())?.reason).toContain('request 1 of 2');
    });

    it('waits for queued evidence so a Stop right after a PostToolUse is not silently quiet (observed live)', async () => {
      await write('w1');
      // Not drained yet: the proof is still in the outbox when Stop arrives.
      setTimeout(() => void drainOutbox(db), 150);
      const out = await stopOut();
      expect(out?.decision).toBe('block');
      expect(out?.reason).toContain('request 1 of 2');
    });

    it('bounds the wait: evidence that never drains stays pending and the Stop is allowed', async () => {
      await write('w1');
      const waited = await awaitPendingEvidence(db, slug, runId, { maxMs: 200, intervalMs: 50 });
      expect(waited.waitedMs).toBe(200);
      expect(waited.stillPending).toBeGreaterThan(0);
      await drainOutbox(db);
      expect(await awaitPendingEvidence(db, slug, runId, { maxMs: 200, intervalMs: 50 })).toEqual({
        waitedMs: 0,
        stillPending: 0,
      });
    });

    it('stays quiet without meaningful work, after coverage, and for repeated Stops', async () => {
      await fire('PostToolUse', { tool_name: 'Read', tool_use_id: 'r1', tool_response: 'x' });
      await drainOutbox(db);
      expect((await stopOut())?.decision).toBeUndefined();
      expect((await stopOut())?.decision).toBeUndefined();
      await write('w1');
      await drainOutbox(db);
      expect((await stopOut())?.decision).toBe('block');
      const status = await snapshot('status');
      await save('recap', status.saveWith.checkpoint);
      expect((await stopOut())?.decision).toBeUndefined();
      // Checkpoint tooling activity alone cannot self-trigger.
      await snapshot('status');
      expect((await stopOut())?.decision).toBeUndefined();
      expect(runStatus()).toBe('in_progress');
    });
  });

  describe('attempt identity, compaction and recovery', () => {
    const stopOut = async () => (await fire('Stop')).hookOutput as Out | undefined;
    const readOnly = (id: string) => fire('PostToolUse', { tool_name: 'Read', tool_use_id: id, tool_response: 'x' });

    it('read-only events and the authoring activity itself cannot reset the retry budget', async () => {
      await write('w1');
      await drainOutbox(db);
      expect((await stopOut())?.reason).toContain('request 1 of 2');
      await readOnly('r1');
      await drainOutbox(db);
      expect((await stopOut())?.reason).toContain('request 2 of 2');
      await readOnly('r2');
      await drainOutbox(db);
      // Third Stop: budget is shared across the changed snapshots, so the stop is allowed and bypassed.
      expect((await stopOut())?.decision).toBeUndefined();
      await readOnly('r3');
      await drainOutbox(db);
      expect((await stopOut())?.decision).toBeUndefined();
      const statuses = db.raw.prepare('SELECT status FROM checkpoint_snapshots').all() as Array<{ status: string }>;
      expect(statuses.every((r) => r.status === 'bypassed')).toBe(true);
      // Only a genuinely new mutation opens a new automatic attempt.
      await new Promise((resolve) => setTimeout(resolve, 5));
      await write('w2');
      await drainOutbox(db);
      expect((await stopOut())?.reason).toContain('request 1 of 2');
    });

    it('PreCompact waits for queued successful work before freezing recovery state (observed live)', async () => {
      await write('queued-before-compact');
      const drain = new Promise<void>((resolve, reject) => {
        setTimeout(() => void drainOutbox(db).then(resolve, reject), 150);
      });
      try {
        const pre = (await fire('PreCompact', { trigger: 'auto' })).hookOutput as Out;
        expect(pre.decision).toBeUndefined();
        expect(db.raw.prepare('SELECT status, attempts FROM checkpoint_snapshots').all()).toEqual([
          { status: 'issued', attempts: 0 },
        ]);
        const start = (await fire('SessionStart', { source: 'compact' })).hookOutput as Out;
        expect(JSON.stringify(start)).toContain('Interrupted checkpoint capture');
        expect(JSON.stringify(start)).toContain(runId);
      } finally {
        await drain;
      }
    });

    it('PreCompact remains nonblocking when its bounded persistence wait expires', async () => {
      await write('stalled-before-compact');
      const pre = await fire('PreCompact', { trigger: 'auto' });
      expect(pre.permissionDecision).toBe('allow');
      expect((pre.hookOutput as Out).decision).toBeUndefined();
      expect(db.raw.prepare('SELECT id FROM checkpoint_snapshots').all()).toEqual([]);
      expect((await snapshot('status')).queuePending).toBeGreaterThan(0);
      // Late persistence is still eligible; timeout never marks it covered.
      await drainOutbox(db);
      const status = await snapshot('status');
      expect(status.meaningful).toBe(true);
      expect(status.uncoveredCount).toBeGreaterThan(0);
    });

    it('PreCompact allows compaction and freezes pending state; SessionStart restores it', async () => {
      await write('w1');
      await drainOutbox(db);
      const pre = (await fire('PreCompact', { trigger: 'auto' })).hookOutput as Out;
      expect(pre.decision).toBeUndefined();
      const open = db.raw.prepare("SELECT attempts FROM checkpoint_snapshots WHERE status = 'issued'").all();
      expect(open).toEqual([{ attempts: 0 }]);
      const start = (await fire('SessionStart', { source: 'compact' })).hookOutput as Out;
      expect(JSON.stringify(start)).toContain('Interrupted checkpoint capture');
      expect(JSON.stringify(start)).toContain(runId);
      // Once covered, the note disappears.
      const status = await snapshot('status');
      await save('recap', status.saveWith.checkpoint);
      expect(JSON.stringify((await fire('SessionStart', { source: 'compact' })).hookOutput)).not.toContain(
        'Interrupted checkpoint capture',
      );
    });

    it('retry exhaustion bypasses the earlier compaction snapshot when later evidence supersedes it', async () => {
      await write('before-compact');
      await drainOutbox(db);
      await fire('PreCompact', { trigger: 'auto' });
      const frozen = await snapshot('status');
      await readOnly('after-compact');
      await drainOutbox(db);
      expect((await stopOut())?.reason).toContain('request 1 of 2');
      expect((await stopOut())?.reason).toContain('request 2 of 2');
      expect((await stopOut())?.decision).toBeUndefined();
      const older = db.raw
        .prepare('SELECT status FROM checkpoint_snapshots WHERE id = ?')
        .get(frozen.snapshot.snapshotId) as { status: string };
      expect(older.status).toBe('bypassed');
      expect(JSON.stringify((await fire('SessionStart', { source: 'compact' })).hookOutput)).not.toContain(
        'Interrupted checkpoint capture',
      );
      expect((await snapshot('status')).uncoveredCount).toBeGreaterThan(0);
    });

    it('an older open snapshot fully covered by a later one is not recovery work (observed live)', async () => {
      await write('w1');
      await drainOutbox(db);
      const older = await snapshot('issue');
      // Interrupted: never saved. The resumed session adds work, so a larger snapshot is issued and covered.
      await new Promise((resolve) => setTimeout(resolve, 5));
      await write('w2');
      await drainOutbox(db);
      const newer = await snapshot('issue');
      expect(newer.snapshot.snapshotId).not.toBe(older.snapshot.snapshotId);
      expect((await save('superset recap', newer.saveWith.checkpoint)).checkpoint.covered).toBe(true);
      const leftover = db.raw
        .prepare('SELECT status FROM checkpoint_snapshots WHERE id = ?')
        .get(older.snapshot.snapshotId) as { status: string };
      expect(leftover.status).toBe('issued');
      expect(JSON.stringify((await fire('SessionStart')).hookOutput)).not.toContain('Interrupted checkpoint capture');
      expect((await snapshot('status')).openSnapshot ?? null).toBeNull();
    });

    it('a late-delivered, already-accepted mutation does not renew the budget', async () => {
      await write('w1');
      await drainOutbox(db);
      expect((await stopOut())?.reason).toContain('request 1 of 2');
      // Accepted before the request but delivered after it: older hook receipt time.
      await write('late-w0');
      await drainOutbox(db);
      db.raw
        .prepare(
          "UPDATE run_events SET tool_input = json_set(tool_input, '$.evidence.source.observedAt', '2000-01-01T00:00:00.000Z') WHERE tool_use_id LIKE '%late-w0%'",
        )
        .run();
      expect((await stopOut())?.reason).toContain('request 2 of 2');
      expect((await stopOut())?.decision).toBeUndefined();
      expect((await stopOut())?.decision).toBeUndefined();
    });

    // Third verification pass: saving a snapshot dropped its requests from the attempt total.
    const lateWrite = async (id: string) => {
      await write(id);
      await drainOutbox(db);
      db.raw
        .prepare(
          "UPDATE run_events SET tool_input = json_set(tool_input, '$.evidence.source.observedAt', '2000-01-01T00:00:00.000Z') WHERE tool_use_id LIKE ?",
        )
        .run(`%${id}%`);
    };

    it('saving an older snapshot keeps its request in the attempt total', async () => {
      await write('w1');
      await drainOutbox(db);
      expect((await stopOut())?.reason).toContain('request 1 of 2');
      const older = (await snapshot('status')).saveWith.checkpoint;
      await lateWrite('late-a');
      expect((await stopOut())?.reason).toContain('request 2 of 2');
      expect((await save('older recap', older)).checkpoint.covered).toBe(true);
      await lateWrite('late-b');
      expect((await stopOut())?.decision).toBeUndefined();
      expect((await stopOut())?.decision).toBeUndefined();
    });

    it('a saved snapshot does not hand late-delivered work a fresh budget', async () => {
      await write('w1');
      await drainOutbox(db);
      await stopOut();
      expect((await stopOut())?.reason).toContain('request 2 of 2');
      expect((await save('recap', (await snapshot('status')).saveWith.checkpoint)).checkpoint.covered).toBe(true);
      await lateWrite('late-a');
      expect((await stopOut())?.decision).toBeUndefined();
      // Genuinely new work still opens a new attempt.
      await new Promise((resolve) => setTimeout(resolve, 5));
      await write('w2');
      await drainOutbox(db);
      expect((await stopOut())?.reason).toContain('request 1 of 2');
    });

    it('bypassed evidence stays uncovered, inspectable, and can be explicitly resumed', async () => {
      await write('w1');
      await drainOutbox(db);
      await stopOut();
      await stopOut();
      expect((await stopOut())?.decision).toBeUndefined();
      // Gone from automatic reminders...
      expect(JSON.stringify((await fire('SessionStart')).hookOutput)).not.toContain('Interrupted checkpoint capture');
      // ...but still uncovered and listed.
      const status = await snapshot('status');
      expect(status.uncoveredCount).toBe(1);
      expect(status.bypassed).toHaveLength(1);
      // Explicit resume mints a new snapshot chained to the bypassed one and can be covered.
      const resumed = await snapshot('issue');
      expect(resumed.snapshot.predecessorId).toBe(status.bypassed[0].snapshotId);
      expect((await save('resumed recap', resumed.saveWith.checkpoint)).checkpoint.covered).toBe(true);
      expect((await snapshot('status')).uncoveredCount).toBe(0);
    });

    // Verification finding F1 (1 December 2026): a long read-only prefix filled the 200-event bound, so the
    // request carried no mutation and new work after the bypass could not open a new attempt.
    it('a long read-only prefix cannot hide the mutation or block new work after a bypass', async () => {
      for (let i = 0; i < MAX_SNAPSHOT_EVENTS; i++) {
        await fire('PostToolUse', { tool_name: 'Bash', tool_use_id: `b${i}`, tool_input: { command: 'ls' } });
        // The test drain is bounded per call; keep the queue short.
        if (i % 25 === 24) await drainOutbox(db);
      }
      await write('w1');
      await drainOutbox(db);
      const first = await stopOut();
      expect(first?.reason).toContain('request 1 of 2');
      const frozen = (await snapshot('status')).snapshot;
      expect(frozen.evidence).toHaveLength(MAX_SNAPSHOT_EVENTS);
      const members = (
        db.raw.prepare("SELECT evidence_json FROM checkpoint_snapshots WHERE status = 'issued'").get() as {
          evidence_json: string;
        }
      ).evidence_json;
      expect(members).toContain('"tool":"Write"');
      expect((await stopOut())?.reason).toContain('request 2 of 2');
      expect((await stopOut())?.decision).toBeUndefined();
      // Repeated Stops with no new work neither re-request nor pile up bypass rows.
      expect((await stopOut())?.decision).toBeUndefined();
      expect((await stopOut())?.decision).toBeUndefined();
      expect(db.raw.prepare('SELECT status FROM checkpoint_snapshots').all()).toEqual([{ status: 'bypassed' }]);
      // New meaningful work after the last request opens a new attempt that carries it.
      await new Promise((resolve) => setTimeout(resolve, 5));
      await write('w2');
      await drainOutbox(db);
      expect((await stopOut())?.reason).toContain('request 1 of 2');
      const fresh = db.raw.prepare("SELECT evidence_json FROM checkpoint_snapshots WHERE status = 'issued'").get() as {
        evidence_json: string;
      };
      expect(fresh.evidence_json).toContain('w2');
      expect(fresh.evidence_json).not.toContain('w1');
    }, 30_000);

    // Re-verification finding R1: an open snapshot issued before a bypass reopened the bypassed evidence.
    it('an older open snapshot does not reopen a later bypass, in either bypass order', async () => {
      for (const bypassNewer of [true, false]) {
        await write(`w-${bypassNewer}`);
        await drainOutbox(db);
        const older = await snapshot('issue');
        await fire('PostToolUse', { tool_name: 'Read', tool_use_id: `r-${bypassNewer}`, tool_response: 'x' });
        await drainOutbox(db);
        const newer = await snapshot('issue');
        expect(newer.snapshot.snapshotId).not.toBe(older.snapshot.snapshotId);
        const target = bypassNewer ? newer : older;
        await snapshot('bypass', { snapshotId: target.snapshot.snapshotId, reason: 'user skipped' });
        expect((await stopOut())?.decision).toBeUndefined();
        expect((await stopOut())?.decision).toBeUndefined();
      }
    });

    // Re-verification finding R2: with a full snapshot of mutations, new work fell outside it and the new
    // attempt reused the old row's request counter.
    it('new work beyond a full snapshot of mutations is included and gets both of its requests', async () => {
      for (let i = 0; i <= MAX_SNAPSHOT_EVENTS; i++) {
        await write(`m${i}`);
        if (i % 25 === 24) await drainOutbox(db);
      }
      await drainOutbox(db);
      expect((await stopOut())?.reason).toContain('request 1 of 2');
      await new Promise((resolve) => setTimeout(resolve, 5));
      await write('zz-after-first-request');
      await drainOutbox(db);
      expect((await stopOut())?.reason).toContain('request 1 of 2');
      const rows = db.raw.prepare('SELECT evidence_json, attempts FROM checkpoint_snapshots').all() as Array<{
        evidence_json: string;
        attempts: number;
      }>;
      expect(rows.map((r) => r.attempts)).toEqual([1, 1]);
      expect(rows[1]?.evidence_json).toContain('zz-after-first-request');
      expect((await stopOut())?.reason).toContain('request 2 of 2');
      expect((await stopOut())?.decision).toBeUndefined();
      expect((await stopOut())?.decision).toBeUndefined();
      expect((await stopOut())?.decision).toBeUndefined();
    }, 60_000);

    // Verification finding F2 (1 December 2026): an explicit bypass before any request left attempt_id null,
    // so the next Stop requested authoring again for the same evidence.
    it('an explicit bypass before any request is honored by later Stops until new work arrives', async () => {
      await write('w1');
      await drainOutbox(db);
      await fire('PreCompact', { trigger: 'auto' });
      const frozen = await snapshot('status');
      expect(frozen.snapshot.attempts).toBe(0);
      await snapshot('bypass', { snapshotId: frozen.snapshot.snapshotId, reason: 'user skipped' });
      expect((await stopOut())?.decision).toBeUndefined();
      expect((await stopOut())?.decision).toBeUndefined();
      await fire('PreCompact', { trigger: 'auto' });
      expect(db.raw.prepare('SELECT status FROM checkpoint_snapshots').all()).toEqual([{ status: 'bypassed' }]);
      // Explicit resume still works...
      const resumed = await snapshot('issue');
      expect(resumed.snapshot.predecessorId).toBe(frozen.snapshot.snapshotId);
      // ...and genuinely new work still gets an automatic request.
      await snapshot('bypass', { snapshotId: resumed.snapshot.snapshotId, reason: 'still skipped' });
      await new Promise((resolve) => setTimeout(resolve, 5));
      await write('w2');
      await drainOutbox(db);
      expect((await stopOut())?.reason).toContain('request 1 of 2');
    });

    it('re-emits the pending note on the first prompt after PostCompact (host event sequence PostCompact -> UserPromptSubmit)', async () => {
      await write('w1');
      await drainOutbox(db);
      await fire('PreCompact', { trigger: 'auto' });
      await fire('PostCompact', { trigger: 'auto' });
      const prompt = (await fire('UserPromptSubmit', { prompt: 'continue please' })).hookOutput as Out;
      expect(JSON.stringify(prompt)).toContain('Interrupted checkpoint capture');
    });
  });

  describe('COOD-132 hook-bound stdio transports', () => {
    it('get_run_id without agentSessionId returns the Run the transport hooks already resolved (live finding)', async () => {
      const hookOut = await registry.handleCall(
        'lifecycle_event',
        {
          agentType: 'claude_code',
          rawPayload: { session_id: 'native-stdio', hook_event_name: 'UserPromptSubmit', cwd, prompt: 'x' },
        },
        'stdio-live',
        { agentType: 'claude_code' },
      );
      const nativeRun = (hookOut.structuredContent as Out).runId;
      expect(nativeRun).toContain(':native-stdio:');
      const got = await registry.handleCall(
        'get_run_id',
        { projectSlug: slug, agentType: 'claude_code' },
        'stdio-live',
        {
          agentType: 'claude_code',
        },
      );
      expect((got.structuredContent as Out).runId).toBe(nativeRun);
      // A transport with no hook binding keeps the legacy transport-keyed behaviour.
      const other = await registry.handleCall(
        'get_run_id',
        { projectSlug: slug, agentType: 'claude_code' },
        'stdio-other',
        {
          agentType: 'claude_code',
        },
      );
      expect((other.structuredContent as Out).runId).toContain(':stdio-other:');
    });
  });

  describe('COOD-117 read-only checkpoint diagnostics', () => {
    const stopOut = async () => (await fire('Stop')).hookOutput as Out | undefined;
    const diag = () => {
      const d = readRunCheckpointDiagnostics(db, runId);
      if (d === null) throw new Error('run missing');
      return d;
    };
    const agrees = async () => {
      const status = await snapshot('status');
      expect(diag().coverage.uncovered).toBe(status.uncoveredCount);
      expect(diag().coverage.uncoveredMeaningful).toBe(status.meaningful);
    };

    it('reports capture, requests, coverage and bypass consistently with the coordinator', async () => {
      await agrees();
      await write('w1');
      // Queued, not yet persisted: visible as pending, never as covered or meaningful.
      expect(diag().queue.pending).toBeGreaterThan(0);
      expect(diag().coverage.uncoveredMeaningful).toBe(false);
      await drainOutbox(db);
      await agrees();
      expect(diag().capture.execution.succeeded).toBe(1);
      expect(diag().coverage.uncoveredMeaningful).toBe(true);

      expect((await stopOut())?.decision).toBe('block');
      await drainOutbox(db);
      expect(diag().stopRequests).toBe(1);
      const status = await snapshot('status');
      expect((await save('recap', status.saveWith.checkpoint)).checkpoint.covered).toBe(true);
      await drainOutbox(db);
      await agrees();
      const covered = diag();
      expect(covered.coverage.uncovered).toBe(0);
      expect(covered.snapshots).toHaveLength(1);
      expect(covered.snapshots[0]).toMatchObject({ status: 'covered', requests: 1, stillUncovered: 0 });
      expect(covered.snapshots[0]?.contextPackId).not.toBeNull();
      expect(covered.snapshots[0]?.contextPackTitle).toBe('Checkpoint');

      // Later work is uncovered again; an ignored request becomes an explicit bypass that stays uncovered.
      await new Promise((resolve) => setTimeout(resolve, 5));
      await write('w2');
      await drainOutbox(db);
      await stopOut();
      await stopOut();
      expect((await stopOut())?.decision).toBeUndefined();
      await drainOutbox(db);
      await agrees();
      const bypassed = diag();
      expect(bypassed.stopRequests).toBe(3);
      expect(bypassed.snapshots.map((s) => s.status)).toEqual(['covered', 'bypassed']);
      expect(bypassed.snapshots[1]?.stillUncovered).toBeGreaterThan(0);
      expect(bypassed.coverage.uncovered).toBeGreaterThan(0);
    });

    it('is null for an unknown Run and never writes', async () => {
      expect(readRunCheckpointDiagnostics(db, 'run:missing')).toBeNull();
      await write('w1');
      await drainOutbox(db);
      const before = db.raw.prepare('SELECT count(*) AS n FROM checkpoint_snapshots').get();
      diag();
      expect(db.raw.prepare('SELECT count(*) AS n FROM checkpoint_snapshots').get()).toEqual(before);
    });
  });
});
