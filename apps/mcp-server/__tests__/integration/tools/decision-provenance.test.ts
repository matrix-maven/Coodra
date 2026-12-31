import { createHash } from 'node:crypto';
import { migrateSqlite, type SqliteHandle } from '@coodra/db';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ToolContext } from '../../../src/framework/tool-context.js';
import { ToolRegistry } from '../../../src/framework/tool-registry.js';
import { createDbClient } from '../../../src/lib/db.js';
import {
  decisionContentDigest,
  freezeDecisionProvenance,
  readDecisionProvenance,
} from '../../../src/lib/decision-provenance.js';
import { selectPromptRelevantContext } from '../../../src/lib/prompt-context.js';
import { createRunBindingRegistry } from '../../../src/lib/run-binding.js';
import { createQueryDecisionsToolRegistration } from '../../../src/tools/query-decisions/manifest.js';
import { createQueryDecisionsByFileToolRegistration } from '../../../src/tools/query-decisions-by-file/manifest.js';
import { createReadContextPackToolRegistration } from '../../../src/tools/read-context-pack/manifest.js';
import { createRecordDecisionToolRegistration } from '../../../src/tools/record-decision/manifest.js';
import type { RecordDecisionOutput } from '../../../src/tools/record-decision/schema.js';
import { makeFakeDeps } from '../../helpers/fake-deps.js';

const reference = { kind: 'conversation' as const, sessionId: 'existing-session', messageId: 'message-12' };
const agreement = {
  selection: 'user_agreed' as const,
  agreement: { actorRef: 'user-in-source-conversation', evidence: [reference] },
};
const base = { runId: 'source', description: 'Use idempotent checkpoint writes', rationale: 'Avoid duplicate capture' };
function unpack<T>(result: { content: ReadonlyArray<{ text: string }> }): T {
  const envelope = JSON.parse(result.content[0]?.text ?? '{}');
  if (!envelope.ok) throw new Error(JSON.stringify(envelope));
  return envelope.data as T;
}

describe('Decision provenance — local capture contract', () => {
  let db: SqliteHandle;
  let close: () => Promise<void>;
  let registry: ToolRegistry;
  beforeEach(() => {
    // Provenance is local-only, and CI runs this suite with COODRA_MODE=team.
    vi.stubEnv('COODRA_MODE', 'solo');
    const client = createDbClient({ mode: 'solo', sqlite: { path: ':memory:', skipPragmas: true } });
    const handle = client.asInternalHandle();
    if (handle.kind !== 'sqlite') throw new Error('SQLite required');
    db = handle;
    close = () => client.client.close();
    migrateSqlite(db.db);
    db.raw
      .prepare("INSERT INTO projects (id, slug, name, org_id) VALUES ('project', 'provenance', 'fixture', 'org')")
      .run();
    db.raw
      .prepare(
        "INSERT INTO runs (id, project_id, session_id, agent_type, mode) VALUES ('source', 'project', 'source-session', 'claude_code', 'solo')",
      )
      .run();
    registry = new ToolRegistry({ deps: makeFakeDeps() });
    registry.register(createRecordDecisionToolRegistration({ db }));
    registry.register(createQueryDecisionsToolRegistration({ db }));
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await close();
  });
  const record = async (input: object, caller = 'recorder') =>
    unpack<RecordDecisionOutput>(
      await registry.handleCall('record_decision', { ...base, ...input }, caller, { agentType: 'codex' }),
    );

  it('preserves reported prior agreement without inventing recorder endorsement or another prompt', async () => {
    const out = await record({ provenance: agreement });
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.provenance).toMatchObject({
      status: 'recorded',
      record: {
        source: { runId: 'source', sessionId: 'source-session' },
        recorder: { runId: null, transportSessionId: 'recorder', agentType: 'codex', identitySource: 'transport_only' },
        reported: agreement,
        agreementVerification: 'unverified',
        delegationVerification: 'unverified',
        capturePermission: 'unknown',
        evidenceChecks: [{ status: 'unverified_reference', digest: null }],
      },
    });
    expect(out.provenance?.limitation).toContain('not independently verified authority');
  });

  it('keeps scoped agent choice separate from human agreement and preserves unknown delegation', async () => {
    const delegated = await record({
      provenance: {
        selection: 'agent_choice',
        delegation: { scope: 'Choose a local serialization format', evidence: [reference] },
      },
    });
    expect(delegated.ok && delegated.provenance?.record?.reported).toMatchObject({
      selection: 'agent_choice',
      delegation: { scope: 'Choose a local serialization format' },
    });
    const unknown = await record({ description: 'Choose JSON locally', provenance: { selection: 'agent_choice' } });
    expect(unknown.ok && unknown.provenance?.record?.reported.delegation).toBeUndefined();
    expect(unknown.ok && unknown.provenance?.record?.agreementVerification).toBe('unverified');
  });

  it('cannot upgrade agreement or replace the original recorder on a retry', async () => {
    const first = await record({});
    const retry = await record({ provenance: agreement }, 'different-recorder');
    expect(first.ok && retry.ok).toBe(true);
    if (!first.ok || !retry.ok) return;
    expect(retry.decisionId).toBe(first.decisionId);
    expect(retry.provenance).toEqual(first.provenance);
    expect(retry.provenance?.record?.reported.selection).toBe('unknown');
  });

  it('does not silently transfer agreement to changed content or scope', async () => {
    const first = await record({ provenance: agreement, impact: ['src/a.ts'] });
    if (!first.ok) throw new Error('record failed');
    const retry = await record({ impact: ['src/b.ts'] });
    expect(retry.ok && retry.provenance?.status).toBe('content_changed');
    db.raw
      .prepare('UPDATE decisions SET rationale = ? WHERE id = ?')
      .run('Materially different rationale', first.decisionId);
    expect(readDecisionProvenance(db, first.decisionId).status).toBe('content_changed');
  });

  it('does not backfill historical agreement or demote historical Decisions on retry', async () => {
    const key = `dec:source:${createHash('sha256').update(base.description).digest('hex').slice(0, 32)}`;
    db.raw
      .prepare('INSERT INTO decisions (id, run_id, idempotency_key, description, rationale) VALUES (?, ?, ?, ?, ?)')
      .run('legacy', 'source', key, base.description, base.rationale);
    const retry = await record({ provenance: agreement });
    expect(retry.ok && retry.provenance).toMatchObject({ status: 'legacy_unknown', record: null });
    expect(
      db.raw.prepare("SELECT count(*) AS n FROM run_events WHERE tool_name = 'coodra__decision_provenance'").get(),
    ).toEqual({ n: 0 });
  });

  it('recovers the first content-bound intent after interruption before the Decision insert', async () => {
    const key = `dec:source:${createHash('sha256').update(base.description).digest('hex').slice(0, 32)}`;
    const prepared = freezeDecisionProvenance(db, {
      runId: 'source',
      projectId: 'project',
      key,
      recorder: {
        runId: null,
        transportSessionId: 'interrupted-recorder',
        agentType: 'claude_code',
        identitySource: 'transport_only',
      },
      now: new Date('2026-11-23T00:00:00Z'),
      contentDigest: decisionContentDigest(base),
      reported: { selection: 'proposal' },
    });
    expect(prepared.ok).toBe(true);
    const retry = await record({ provenance: agreement });
    expect(retry.ok && retry.provenance).toMatchObject({
      status: 'recorded',
      record: { reported: { selection: 'proposal' }, recorder: { transportSessionId: 'interrupted-recorder' } },
    });
  });

  it('rejects missing, cross-project and unreviewed raw evidence before inserting a Decision', async () => {
    db.raw
      .prepare("INSERT INTO projects (id, slug, name, org_id) VALUES ('other-project', 'other', 'other', 'org')")
      .run();
    db.raw
      .prepare(
        "INSERT INTO runs (id, project_id, session_id, agent_type, mode) VALUES ('other-run', 'other-project', 'other-session', 'codex', 'solo')",
      )
      .run();
    db.raw
      .prepare(
        "INSERT INTO run_events (id, run_id, phase, tool_name, tool_use_id, tool_input) VALUES ('other-event', 'other-run', 'post', 'Write', 'other-tool', '{}')",
      )
      .run();
    db.raw
      .prepare(
        "INSERT INTO run_events (id, run_id, phase, tool_name, tool_use_id, tool_input) VALUES ('raw-event', 'source', 'post', 'Write', 'raw-tool', '{}')",
      )
      .run();
    for (const ref of [
      { runId: 'source', eventId: 'missing' },
      { runId: 'other-run', eventId: 'other-event' },
      { runId: 'source', eventId: 'raw-event' },
    ]) {
      expect(
        await record({ provenance: { selection: 'unknown', evidence: [{ kind: 'run_event', ...ref }] } }),
      ).toMatchObject({ ok: false, error: 'invalid_provenance_evidence' });
    }
    expect(db.raw.prepare('SELECT count(*) AS n FROM decisions').get()).toEqual({ n: 0 });
  });

  it('validates captured reference identity without copying private evidence content or asserting semantic agreement', async () => {
    const payload = JSON.stringify({
      input: { content: '[REDACTED]' },
      evidence: {
        v: 1,
        source: {
          runId: 'source',
          sessionId: 'source-session',
          agentType: 'claude_code',
          eventPhase: 'post',
          toolUseId: 'tool',
          subagentId: null,
          subagentType: null,
          observedAt: '2026-11-23T00:00:00Z',
          workPackAssociation: 'unknown',
        },
        executionStatus: 'succeeded',
        inputState: 'redacted',
        outputState: 'omitted',
        exclusion: null,
      },
    });
    db.raw
      .prepare(
        "INSERT INTO run_events (id, run_id, phase, tool_name, tool_use_id, tool_input) VALUES ('captured', 'source', 'post', 'Write', 'captured-tool', ?)",
      )
      .run(payload);
    const out = await record({
      provenance: { selection: 'unknown', evidence: [{ kind: 'run_event', runId: 'source', eventId: 'captured' }] },
    });
    expect(out.ok && out.provenance?.record?.evidenceChecks).toEqual([
      {
        reference: { kind: 'run_event', runId: 'source', eventId: 'captured' },
        status: 'captured_reference',
        digest: createHash('sha256').update(payload).digest('hex'),
      },
    ]);
    expect(JSON.stringify(out)).not.toContain('[REDACTED]');
  });

  it('redacts sensitive reported metadata before policy and audit as well as canonical provenance', async () => {
    const audit = vi.fn(async (_args: unknown) => {});
    const policyCheck = vi.fn(async (_args: unknown) => ({
      decision: 'allow' as const,
      reason: 'fixture',
      matchedRuleId: null,
    }));
    registry = new ToolRegistry({ deps: makeFakeDeps({ runRecorder: { record: audit }, policyCheck }) });
    registry.register(createRecordDecisionToolRegistration({ db }));
    const secret = 'sk-example123456789012345678901234';
    const out = await record({
      provenance: {
        selection: 'agent_choice',
        delegation: { scope: `Choose a format token=${secret}`, evidence: [reference] },
      },
    });
    expect(out.ok).toBe(true);
    expect(JSON.stringify(out)).not.toContain(secret);
    const rows = db.raw.prepare('SELECT tool_input FROM run_events').all();
    expect(JSON.stringify(rows)).not.toContain(secret);
    expect(audit).toHaveBeenCalled();
    expect(policyCheck).toHaveBeenCalled();
    expect(JSON.stringify(audit.mock.calls)).not.toContain(secret);
    expect(JSON.stringify(policyCheck.mock.calls)).not.toContain(secret);
  });

  it('cannot use a proposal or unverified report to supersede reported user agreement', async () => {
    const agreed = await record({ provenance: agreement });
    if (!agreed.ok) throw new Error('record failed');
    for (const provenance of [{ selection: 'proposal' }, { selection: 'agent_choice' }, agreement]) {
      expect(
        await record({
          description: 'Replace prior constraint',
          provenance,
          supersedesDecisionIds: [agreed.decisionId],
        }),
      ).toMatchObject({ ok: false, error: 'provenance_conflict' });
    }
    expect(db.raw.prepare("SELECT count(*) AS n FROM decision_edges WHERE edge_type='supersedes'").get()).toEqual({
      n: 0,
    });
    expect(readDecisionProvenance(db, agreed.decisionId).status).toBe('recorded');
  });

  it('surfaces proposal and verification limits in explicit queries', async () => {
    const out = await record({ provenance: { selection: 'proposal' } });
    if (!out.ok) throw new Error('record failed');
    const query = unpack<{ ok: true; decisions: { provenance: unknown }[] }>(
      await registry.handleCall('query_decisions', { projectSlug: 'provenance' }, 'reader'),
    );
    expect(query.decisions[0]?.provenance).toMatchObject({
      status: 'recorded',
      record: { reported: { selection: 'proposal' }, agreementVerification: 'unverified' },
    });
  });
  it('rejects unsupported team provenance without inserting or silently dropping metadata', async () => {
    vi.stubEnv('COODRA_MODE', 'team');
    expect(await record({ provenance: agreement })).toMatchObject({ ok: false, error: 'provenance_unsupported' });
    expect(db.raw.prepare('SELECT count(*) AS n FROM decisions').get()).toEqual({ n: 0 });
  });

  it('leaves preventive policy denial in force before provenance or Decision writes', async () => {
    registry = new ToolRegistry({
      deps: makeFakeDeps({
        policyCheck: async () => ({ decision: 'deny', reason: 'existing preventive rule', matchedRuleId: 'rule' }),
      }),
    });
    registry.register(createRecordDecisionToolRegistration({ db }));
    const result = await registry.handleCall('record_decision', { ...base, provenance: agreement }, 'caller');
    expect(result.isError).toBe(true);
    expect(db.raw.prepare('SELECT count(*) AS n FROM decisions').get()).toEqual({ n: 0 });
    expect(db.raw.prepare('SELECT count(*) AS n FROM run_events').get()).toEqual({ n: 0 });
  });

  it('keeps provenance in pack/file reads and labels proposals in prompt context', async () => {
    const out = await record({
      description: 'Checkpoint serialization format',
      impact: ['src/checkpoint.ts'],
      provenance: { selection: 'proposal' },
    });
    if (!out.ok) throw new Error('record failed');
    registry.register(createReadContextPackToolRegistration({ db }));
    registry.register(createQueryDecisionsByFileToolRegistration({ db }));
    db.raw
      .prepare(
        "INSERT INTO context_packs (id, run_id, project_id, title, content) VALUES ('pack', 'source', 'project', 'Checkpoint', 'Fixture recap')",
      )
      .run();
    const pack = unpack<{ found: boolean; decisions: { provenance: unknown }[] }>(
      await registry.handleCall('read_context_pack', { packId: 'pack' }, 'reader'),
    );
    expect(pack.decisions[0]?.provenance).toEqual(out.provenance);
    const file = unpack<{ decisions: { provenance: unknown }[] }>(
      await registry.handleCall(
        'query_decisions_by_file',
        { projectSlug: 'provenance', filePath: 'src/checkpoint.ts' },
        'reader',
      ),
    );
    expect(file.decisions[0]?.provenance).toEqual(out.provenance);
    const ctx: ToolContext = {
      ...makeFakeDeps(),
      toolName: 'fixture',
      sessionId: 'reader',
      requestId: 'request',
      receivedAt: new Date('2026-11-23T00:00:00Z'),
      idempotencyKey: { kind: 'readonly', key: 'readonly:fixture' },
      agentType: 'codex',
      now: () => new Date('2026-11-23T00:00:00Z'),
    };
    const prompt = await selectPromptRelevantContext(
      { db },
      {
        projectSlug: 'provenance',
        prompt: 'Review src/checkpoint.ts for a serialization format',
        runId: 'source',
        ctx,
      },
    );
    expect(prompt.additionalContext).toContain('proposal; agreement/delegation unverified');
  });

  it('keeps the bound recorder Run distinct from the source across subsequent Decision calls', async () => {
    db.raw
      .prepare(
        "INSERT INTO runs (id, project_id, session_id, agent_type, mode) VALUES ('author', 'project', 'author-session', 'codex', 'solo')",
      )
      .run();
    const bindings = createRunBindingRegistry();
    bindings.observe({
      sessionId: 'recorder',
      toolName: 'get_run_id',
      input: {},
      output: { ok: true, runId: 'author' },
    });
    registry = new ToolRegistry({ deps: makeFakeDeps(), runBinding: bindings });
    registry.register(createRecordDecisionToolRegistration({ db }));
    for (const description of ['First source choice', 'Second source choice']) {
      const out = await record({ description, provenance: { selection: 'agent_choice' } });
      expect(out.ok && out.provenance?.record?.recorder).toMatchObject({
        runId: 'author',
        identitySource: 'transport_binding',
      });
      expect(out.ok && out.provenance?.record?.source.runId).toBe('source');
      expect(bindings.resolve('recorder')).toBe('author');
    }
  });

  it('requires source evidence for a reported agreement and rejects spoofed verification fields', async () => {
    for (const provenance of [{ selection: 'user_agreed' }, { ...agreement, agreementVerification: 'verified' }]) {
      const out = await registry.handleCall('record_decision', { ...base, provenance }, 'recorder');
      expect(out.isError).toBe(true);
    }
    expect(db.raw.prepare('SELECT count(*) AS n FROM decisions').get()).toEqual({ n: 0 });
  });
  it('keeps malformed provenance visibly unavailable and cannot use it to authorize replacement', async () => {
    const target = await record({ provenance: agreement });
    if (!target.ok) throw new Error('record failed');
    db.raw.prepare("UPDATE run_events SET tool_input = '{}' WHERE tool_name = 'coodra__decision_provenance'").run();
    expect(readDecisionProvenance(db, target.decisionId)).toMatchObject({ status: 'unavailable', record: null });
    expect(
      await record({ description: 'Replace unreadable authority', supersedesDecisionIds: [target.decisionId] }),
    ).toMatchObject({ ok: false, error: 'provenance_conflict' });
  });
});
