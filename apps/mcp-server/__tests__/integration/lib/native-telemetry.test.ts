import { readFileSync } from 'node:fs';
import { deleteProject, getRunWithEverything, insertRun, migrateSqlite, type SqliteHandle } from '@coodra/db';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { __internal as envInternal } from '../../../src/config/env.js';
import { ToolRegistry } from '../../../src/framework/tool-registry.js';
import { createDbClient } from '../../../src/lib/db.js';
import {
  createNativeTelemetryReceiver,
  DEFAULT_MAX_RETAINED_EVENTS,
  DEFAULT_MAX_UNATTACHED_EVENTS,
  parseTelemetryLimit,
  pruneNativeTelemetry,
} from '../../../src/lib/native-telemetry.js';
import { createGetRunIdToolRegistration } from '../../../src/tools/get-run-id/manifest.js';
import { type HttpTransportHandle, startHttpTransport } from '../../../src/transports/http.js';
import { makeFakeDeps } from '../../helpers/fake-deps.js';
import { drainOutbox } from '../_helpers/drain-outbox.js';

const attr = (key: string, value: string) => ({ key, value: { stringValue: value } });
function batch(
  name = 'claude_code.api_request',
  extra: ReturnType<typeof attr>[] = [],
  time = String(BigInt(Date.now()) * 1_000_000n),
) {
  return {
    resourceLogs: [
      {
        resource: { attributes: [attr('service.name', 'claude-code')] },
        scopeLogs: [
          {
            logRecords: [
              {
                timeUnixNano: time,
                body: { stringValue: name },
                attributes: [
                  attr('session.id', 'native-session'),
                  attr('app.version', 'fixture-not-live'),
                  attr('event.sequence', '1'),
                  ...extra,
                ],
              },
            ],
          },
        ],
      },
    ],
  };
}

describe('native telemetry — HTTP/JSON to durable Run evidence', () => {
  let db: SqliteHandle;
  let closeDb: () => Promise<void>;
  const events = () =>
    db.raw.prepare('SELECT * FROM native_telemetry_events ORDER BY source_time_ms').all() as Record<string, unknown>[];
  let http: HttpTransportHandle | undefined;
  beforeEach(() => {
    const client = createDbClient({ mode: 'solo', sqlite: { path: ':memory:', skipPragmas: true } });
    const handle = client.asInternalHandle();
    if (handle.kind !== 'sqlite') throw new Error('sqlite required');
    db = handle;
    closeDb = () => client.client.close();
    migrateSqlite(db.db);
    db.raw
      .prepare("INSERT INTO projects (id, slug, org_id, name) VALUES ('project', 'fixture', 'org', 'Fixture')")
      .run();
    db.raw
      .prepare(
        "INSERT INTO runs (id, project_id, session_id, agent_type, mode) VALUES ('run', 'project', 'native-session', 'claude_code', 'solo')",
      )
      .run();
  });
  afterEach(async () => {
    await http?.close();
    http = undefined;
    await closeDb();
  });

  async function listen(enabled = true) {
    http = await startHttpTransport({
      registry: new ToolRegistry({ deps: makeFakeDeps() }),
      serverName: 'telemetry-test',
      serverVersion: '0',
      env: envInternal.schema.parse({
        NODE_ENV: 'test',
        LOG_LEVEL: 'error',
        COODRA_MODE: 'solo',
        COODRA_LOG_DESTINATION: 'stderr',
        MCP_SERVER_HOST: '127.0.0.1',
        MCP_SERVER_PORT: 0,
        CLERK_SECRET_KEY: 'sk_test_replace_me',
      }),
      ...(enabled ? { telemetryLogs: createNativeTelemetryReceiver({ db }) } : {}),
    });
    return `${http.url}/telemetry/claude_code/fixture/v1/logs`;
  }

  it('persists usage metadata once through HTTP, queue and dispatcher; strips content before the queue', async () => {
    const url = await listen();
    const input = batch('claude_code.api_request', [
      attr('input_tokens', '120'),
      attr('cost_usd', '0.002'),
      attr('prompt', 'PRIVATE_PROMPT'),
      attr('tool_input', 'PRIVATE_TOOL'),
      attr('error', 'PRIVATE_ERROR'),
    ]);
    const post = () =>
      fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input) });
    expect((await post()).status).toBe(200);
    const queued = db.raw.prepare('SELECT payload FROM pending_jobs').all();
    expect(queued).toHaveLength(1);
    expect(JSON.stringify(queued)).not.toContain('PRIVATE_');
    expect(events()).toHaveLength(0);
    await drainOutbox(db);
    expect((await post()).status).toBe(200);
    await drainOutbox(db);
    const rows = events();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      harness: 'claude_code',
      session_id: 'native-session',
      run_id: 'run',
      project_id: 'project',
      source: 'otlp_logs',
      event_name: 'claude_code.api_request',
      content_policy: 'excluded',
      cost_kind: 'provider_estimate',
      input_tokens: 120,
      cost_usd_micros: 2000,
      tool_use_id: null,
      success: null,
    });
    expect(JSON.parse(String(rows[0]?.attributes_json))).toMatchObject({ input_tokens: 120, cost_usd: 0.002 });
    expect(JSON.stringify(rows)).not.toContain('PRIVATE_');
    // Hook/MCP audit trail is untouched by native telemetry.
    expect(db.raw.prepare('SELECT id FROM run_events').all()).toHaveLength(0);
    expect((await getRunWithEverything(db, 'run'))?.events).toHaveLength(0);
  });

  it('records the Claude Code version from the service.version resource attribute', async () => {
    const receive = createNativeTelemetryReceiver({ db });
    const input = batch();
    input.resourceLogs[0]?.resource.attributes.push(attr('service.version', '2.1.358'));
    const records = input.resourceLogs[0]?.scopeLogs[0]?.logRecords[0];
    if (records) records.attributes = records.attributes.filter((a) => a.key !== 'app.version');
    await receive('fixture', input);
    await drainOutbox(db);
    expect(events()[0]).toMatchObject({ app_version: '2.1.358' });
  });

  const withVersions = (record: Record<string, string>, resource: Record<string, string>) => {
    const input = batch('claude_code.api_request', [attr('input_tokens', '120'), attr('cost_usd', '0.002')]);
    const log = input.resourceLogs[0]?.scopeLogs[0]?.logRecords[0];
    if (log) log.attributes = log.attributes.filter((a) => a.key !== 'app.version');
    log?.attributes.push(...Object.entries(record).map(([k, v]) => attr(k, v)));
    input.resourceLogs[0]?.resource.attributes.push(...Object.entries(resource).map(([k, v]) => attr(k, v)));
    return input;
  };

  it.each([
    ['without then with a version', {}, { 'service.version': '2.1.358' }],
    ['with then without a version', { 'service.version': '2.1.358' }, {}],
  ])('counts a re-delivered event once, %s', async (_name, first, second) => {
    const receive = createNativeTelemetryReceiver({ db });
    const input = withVersions({}, first);
    const again = structuredClone(input);
    again.resourceLogs[0] = {
      ...again.resourceLogs[0]!,
      resource: withVersions({}, second).resourceLogs[0]!.resource,
    };
    await receive('fixture', input);
    await receive('fixture', again); // while still queued
    await drainOutbox(db);
    await receive('fixture', again); // after it was persisted
    await drainOutbox(db);
    expect(events()).toHaveLength(1);
  });

  it('keeps only well-formed versions, from the resource, in the queue and the row', async () => {
    const receive = createNativeTelemetryReceiver({ db });
    await receive(
      'fixture',
      withVersions(
        { 'app.version': '/Users/PRIVATE_PATH', 'service.version': '9.9.9' },
        { 'service.version': 'PRIVATE_person@example.com' },
      ),
    );
    const queued = JSON.stringify(db.raw.prepare('SELECT payload FROM pending_jobs').all());
    expect(queued).not.toMatch(/PRIVATE_|9\.9\.9/);
    await drainOutbox(db);
    expect(events()).toHaveLength(1);
    expect(events()[0]).toMatchObject({ app_version: null, input_tokens: 120 });
    expect(JSON.stringify(events())).not.toMatch(/PRIVATE_|9\.9\.9/);
  });

  it('preserves native tool identity and execution failure independently of policy', async () => {
    const receive = createNativeTelemetryReceiver({ db });
    await receive(
      'fixture',
      batch('claude_code.tool_result', [attr('tool_use_id', 'tool-1'), attr('success', 'false')]),
    );
    await drainOutbox(db);
    const [row] = events();
    expect(row).toMatchObject({
      tool_use_id: 'tool-1',
      success: 0,
      cost_kind: 'unavailable',
      cost_usd_micros: null,
      event_name: 'claude_code.tool_result',
    });
  });

  it('does not collapse repeated sequence numbers after resume or reordered arrival', async () => {
    const receive = createNativeTelemetryReceiver({ db });
    const now = BigInt(Date.now()) * 1_000_000n;
    await receive('fixture', batch('claude_code.api_error', [], String(now)));
    await receive('fixture', batch('claude_code.api_error', [], String(now - 1_000_000n)));
    await drainOutbox(db);
    expect(events()).toHaveLength(2);
  });

  it('keeps evidence unattached when no Run exists, never creates a Run, and still validates the project', async () => {
    const url = await listen();
    db.raw.prepare("UPDATE runs SET agent_type = 'codex'").run();
    const input = JSON.stringify(batch());
    const post = () => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: input });
    expect((await post()).status).toBe(200);
    await drainOutbox(db);
    expect(events()).toMatchObject([{ run_id: null, session_id: 'native-session', project_id: 'project' }]);
    // A Run of another harness for the same session is not claimed by Claude Code telemetry.
    expect(db.raw.prepare("SELECT id, agent_type FROM runs WHERE id = 'run'").all()).toEqual([
      { id: 'run', agent_type: 'codex' },
    ]);
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM runs WHERE session_id = 'native-session'").get()).toEqual({
      n: 1,
    });
    await expect(createNativeTelemetryReceiver({ db })('unknown', batch())).rejects.toMatchObject({ status: 404 });
  });

  it('attaches unattached evidence when the Run is created later, without duplicating it', async () => {
    db.raw.exec("DELETE FROM runs WHERE id = 'run'");
    const receive = createNativeTelemetryReceiver({ db });
    const input = batch('claude_code.tool_result', [attr('tool_use_id', 'tool-late')]);
    await receive('fixture', input);
    await drainOutbox(db);
    expect(events()).toMatchObject([{ run_id: null, tool_use_id: 'tool-late' }]);
    await insertRun(db, {
      id: 'run-late',
      projectId: 'project',
      sessionId: 'native-session',
      agentType: 'claude_code',
      mode: 'solo',
    });
    expect(events()).toMatchObject([{ run_id: 'run-late', tool_use_id: 'tool-late' }]);
    // A replay after attachment is the same event (identity excludes the Run), not a second row.
    await receive('fixture', input);
    await drainOutbox(db);
    expect(events()).toHaveLength(1);
  });

  it('attaches at dispatch when the Run appears between receipt and drain', async () => {
    db.raw.exec("DELETE FROM runs WHERE id = 'run'");
    await createNativeTelemetryReceiver({ db })('fixture', batch());
    db.raw
      .prepare(
        "INSERT INTO runs (id, project_id, session_id, agent_type, mode) VALUES ('run-between', 'project', 'native-session', 'claude_code', 'solo')",
      )
      .run();
    await drainOutbox(db);
    expect(events()).toMatchObject([{ run_id: 'run-between' }]);
  });

  it('bounds unattached evidence separately from attached evidence', async () => {
    db.raw.exec("DELETE FROM runs WHERE id = 'run'");
    db.raw.exec(`WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x < 2000)
      INSERT INTO pending_jobs (id, queue, payload, run_after)
      SELECT 'native_telemetry_unattached_' || x, 'native_telemetry', '{"runId":null}', 1 FROM n`);
    await expect(
      createNativeTelemetryReceiver({ db, limits: { maxUnattached: 2_000 } })('fixture', batch()),
    ).rejects.toMatchObject({
      status: 503,
      message: 'telemetry_unattached_capacity_exceeded',
    });
    db.raw
      .prepare(
        "INSERT INTO runs (id, project_id, session_id, agent_type, mode) VALUES ('run', 'project', 'native-session', 'claude_code', 'solo')",
      )
      .run();
    await expect(createNativeTelemetryReceiver({ db })('fixture', batch())).resolves.toEqual({});
  });

  it('returns OTLP partial rejection for unsupported or expired evidence', async () => {
    const receive = createNativeTelemetryReceiver({ db });
    expect(await receive('fixture', batch('claude_code.api_request_body', [attr('prompt', 'PRIVATE')]))).toMatchObject({
      partialSuccess: { rejectedLogRecords: '1' },
    });
    expect(await receive('fixture', batch('claude_code.api_error', [], '1'))).toMatchObject({
      partialSuccess: { rejectedLogRecords: '1' },
    });
    expect(db.raw.prepare('SELECT id FROM pending_jobs').all()).toHaveLength(0);
  });

  it('keeps Claude Code approval decisions and prompt length, never the prompt', async () => {
    const receive = createNativeTelemetryReceiver({ db });
    await receive(
      'fixture',
      batch('claude_code.tool_decision', [
        attr('tool_name', 'Bash'),
        attr('tool_use_id', 'toolu_1'),
        attr('decision', 'accept'),
        attr('source', 'config'),
      ]),
    );
    await receive(
      'fixture',
      batch('claude_code.user_prompt', [attr('prompt', 'PRIVATE_PROMPT'), attr('prompt_length', '17')]),
    );
    await drainOutbox(db);
    const rows = events();
    expect(rows).toHaveLength(2);
    expect(
      JSON.parse(String(rows.find((e) => e.event_name === 'claude_code.tool_decision')?.attributes_json)),
    ).toMatchObject({
      decision: 'accept',
      decision_source: 'config',
      tool_name: 'Bash',
    });
    expect(JSON.stringify(rows)).not.toContain('PRIVATE_PROMPT');
  });

  it('does not acknowledge enqueue failure as durable acceptance', async () => {
    const url = await listen();
    db.raw.exec(
      "CREATE TRIGGER fail_telemetry BEFORE INSERT ON pending_jobs BEGIN SELECT RAISE(ABORT, 'fixture failure'); END",
    );
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(batch()),
    });
    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('5');
  });

  it('keeps the endpoint opt-in and rejects browser origins, unsupported protocols and malformed payloads', async () => {
    const url = await listen();
    const request = (headers: Record<string, string>, body = '{}') => fetch(url, { method: 'POST', headers, body });
    expect((await request({ origin: 'https://example.com', 'content-type': 'application/json' })).status).toBe(403);
    expect((await request({ 'content-type': 'application/x-protobuf' })).status).toBe(415);
    expect((await request({ 'content-type': 'application/json' }, '{')).status).toBe(400);
    expect((await request({ 'content-type': 'application/json' })).status).toBe(400);
    expect(
      (await request({ 'content-type': 'application/json' }, JSON.stringify({ padding: 'x'.repeat(1_048_576) })))
        .status,
    ).toBe(413);
    await http?.close();
    http = undefined;
    const disabledUrl = await listen(false);
    expect((await fetch(disabledUrl, { method: 'POST' })).status).toBe(404);
    expect((await fetch(disabledUrl.replace('claude_code', 'codex'), { method: 'POST' })).status).toBe(404);
  });

  it('bounds concurrent admission while allowing exact replay at capacity', async () => {
    db.raw.exec(`WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x < 9999)
      INSERT INTO pending_jobs (id, queue, payload, run_after)
      SELECT 'native_telemetry_budget_' || x, 'native_telemetry', '{"runId":"run"}', 1 FROM n`);
    const receive = createNativeTelemetryReceiver({ db, limits: { maxRetained: 10_000 } });
    const now = BigInt(Date.now()) * 1_000_000n;
    const first = batch('claude_code.api_request', [], String(now));
    const results = await Promise.allSettled([
      receive('fixture', first),
      receive('fixture', batch('claude_code.api_request', [], String(now + 1n))),
    ]);
    expect(results.map(({ status }) => status)).toEqual(['fulfilled', 'rejected']);
    await expect(receive('fixture', first)).resolves.toEqual({});
    expect(db.raw.prepare('SELECT COUNT(*) AS count FROM pending_jobs').get()).toEqual({ count: 10000 });
  });

  it('expires only native telemetry evidence and its retained queue payloads', async () => {
    await createNativeTelemetryReceiver({ db })('fixture', batch());
    await drainOutbox(db);
    db.raw.exec('UPDATE native_telemetry_events SET received_at = 1; UPDATE pending_jobs SET created_at = 1');
    const pruned = await pruneNativeTelemetry(db);
    expect(pruned).toBeGreaterThanOrEqual(1);
    expect(events()).toHaveLength(0);
    expect(db.raw.prepare("SELECT id FROM runs WHERE id = 'run'").all()).toHaveLength(1);
  });

  it('keeps telemetry as unattached evidence when its Run is deleted, leaving hook run_events alone', async () => {
    db.raw
      .prepare(
        "INSERT INTO run_events (id, run_id, phase, tool_name, tool_use_id, tool_input) VALUES ('hook', 'run', 'post', 'Read', 't', '{}')",
      )
      .run();
    await createNativeTelemetryReceiver({ db })('fixture', batch());
    await drainOutbox(db);
    expect(events()).toMatchObject([{ run_id: 'run' }]);
    db.raw.exec("DELETE FROM run_events; DELETE FROM runs WHERE id = 'run'");
    expect(events()).toMatchObject([{ run_id: null }]);
  });

  it('records an unreadable job as dead rather than writing a partial row', async () => {
    db.raw
      .prepare("INSERT INTO pending_jobs (id, queue, payload) VALUES ('native_telemetry_bad', 'native_telemetry', ?)")
      .run(JSON.stringify({ v: 1, rowId: 'native_telemetry_bad' }));
    await drainOutbox(db);
    expect(events()).toHaveLength(0);
    const job = db.raw.prepare("SELECT status FROM pending_jobs WHERE id = 'native_telemetry_bad'").get() as {
      status: string;
    };
    expect(job.status).not.toBe('pending');
  });

  it('stamps queued jobs with project and run so project deletion cannot strand them', async () => {
    await createNativeTelemetryReceiver({ db })('fixture', batch());
    expect(db.raw.prepare('SELECT project_id, run_id FROM pending_jobs').all()).toEqual([
      { project_id: 'project', run_id: 'run' },
    ]);
  });

  it('upgrades revision-1 run_events telemetry into the new table, preserving id and receipt time', async () => {
    const legacy = {
      input: {},
      output: {
        version: 1,
        harness: 'claude_code',
        source: 'otlp_logs',
        eventName: 'claude_code.api_request',
        sourceTimeUnixNano: '1794911514452000000',
        receivedAt: '2026-11-17T10:32:23.773Z',
        projectId: 'project',
        runId: 'run',
        sessionId: 'native-session',
        attributes: {
          'session.id': 'native-session',
          'prompt.id': 'p1',
          model: 'm',
          input_tokens: 5,
          cost_usd: 0.25,
          success: true,
        },
        content: 'excluded',
        costKind: 'provider_estimate',
      },
    };
    db.raw
      .prepare(
        "INSERT INTO run_events (id, run_id, phase, tool_name, tool_use_id, tool_input, created_at) VALUES ('native_telemetry_legacy', 'run', 'telemetry', 'claude_code.api_request', 'x', ?, 1794911543)",
      )
      .run(JSON.stringify(legacy));
    db.raw
      .prepare(
        "INSERT INTO run_events (id, run_id, phase, tool_name, tool_use_id, tool_input) VALUES ('hook', 'run', 'post', 'Read', 't', '{}')",
      )
      .run();
    db.raw.exec(
      readFileSync(
        new URL('../../../../../packages/db/drizzle/sqlite/0042_backfill_native_telemetry.sql', import.meta.url),
        'utf8',
      ),
    );
    expect(events()).toHaveLength(1);
    expect(events()[0]).toMatchObject({
      id: 'native_telemetry_legacy',
      project_id: 'project',
      run_id: 'run',
      session_id: 'native-session',
      source_time_unix_nano: '1794911514452000000',
      source_time_ms: 1794911514452,
      prompt_id: 'p1',
      model: 'm',
      input_tokens: 5,
      cost_usd_micros: 250000,
      cost_kind: 'provider_estimate',
      success: 1,
      received_at: 1794911543,
    });
    expect(db.raw.prepare('SELECT id FROM run_events').all()).toEqual([{ id: 'hook' }]);
  });

  it('routes a queued revision-1 telemetry run_event job to the new table', async () => {
    const output = {
      harness: 'claude_code',
      source: 'otlp_logs',
      eventName: 'claude_code.tool_result',
      sourceTimeUnixNano: String(BigInt(Date.now()) * 1_000_000n),
      receivedAt: new Date().toISOString(),
      projectId: 'project',
      sessionId: 'native-session',
      attributes: { 'session.id': 'native-session', tool_use_id: 'tool-9', success: false },
      costKind: 'unavailable',
    };
    const payload = {
      v: 1,
      rowId: 'native_telemetry_queued_legacy',
      resolution: { kind: 'pre_resolved', runId: 'run' },
      phase: 'telemetry',
      toolName: 'claude_code.tool_result',
      toolUseId: 'tool-9',
      toolInput: JSON.stringify({ input: {}, output }),
      outcome: null,
    };
    db.raw
      .prepare(
        "INSERT INTO pending_jobs (id, queue, payload) VALUES ('native_telemetry_queued_legacy', 'run_event', ?)",
      )
      .run(JSON.stringify(payload));
    await drainOutbox(db);
    expect(events()).toMatchObject([{ id: 'native_telemetry_queued_legacy', tool_use_id: 'tool-9', success: 0 }]);
    expect(db.raw.prepare('SELECT id FROM run_events').all()).toHaveLength(0);
  });

  it('expires unattached evidence after 24 hours but keeps attached evidence for 7 days', async () => {
    const day = 86_400;
    const now = Math.floor(Date.now() / 1000);
    const insert = db.raw.prepare(
      `INSERT INTO native_telemetry_events (id, project_id, run_id, harness, source, event_name,
         source_time_unix_nano, source_time_ms, session_id, cost_kind, received_at)
       VALUES (?, 'project', ?, 'claude_code', 'otlp_logs', 'claude_code.api_error', '1', 1, 's', 'unavailable', ?)`,
    );
    insert.run('native_telemetry_attached_2d', 'run', now - 2 * day);
    insert.run('native_telemetry_unattached_2d', null, now - 2 * day);
    insert.run('native_telemetry_unattached_1h', null, now - 3600);
    insert.run('native_telemetry_attached_8d', 'run', now - 8 * day);
    await pruneNativeTelemetry(db);
    expect(events().map((row) => row.id)).toEqual(['native_telemetry_attached_2d', 'native_telemetry_unattached_1h']);
  });

  it('stores Coodra hook execution metadata, which arrives before the SessionStart hook creates the Run', async () => {
    db.raw.exec("DELETE FROM runs WHERE id = 'run'");
    const receive = createNativeTelemetryReceiver({ db });
    // Shapes copied from a real Claude Code 2.1.330 export: numbers arrive as strings.
    await receive(
      'fixture',
      batch('claude_code.hook_execution_complete', [
        attr('hook_event', 'SessionStart'),
        attr('hook_name', 'SessionStart:startup'),
        attr('num_hooks', '2'),
        attr('num_success', '1'),
        attr('num_blocking', '0'),
        attr('num_non_blocking_error', '1'),
        attr('num_cancelled', '0'),
        attr('total_duration_ms', '86'),
        attr('stdout_chars', '69'),
        attr('hook_source', 'merged'),
        attr('safe_mode', 'false'),
        attr('hook_command', 'PRIVATE_COMMAND'),
        attr('user.email', 'PRIVATE@example.com'),
      ]),
    );
    await drainOutbox(db);
    expect(events()).toMatchObject([
      {
        event_name: 'claude_code.hook_execution_complete',
        run_id: null,
        hook_event: 'SessionStart',
        hook_name: 'SessionStart:startup',
        hook_count: 2,
        hook_success_count: 1,
        hook_blocking_count: 0,
        hook_error_count: 1,
        hook_cancelled_count: 0,
        duration_ms: 86,
        cost_kind: 'unavailable',
      },
    ]);
    const attrs = JSON.parse(String(events()[0]?.attributes_json));
    expect(attrs).toMatchObject({ stdout_chars: 69, hook_source: 'merged', safe_mode: false });
    expect(JSON.stringify(events())).not.toContain('PRIVATE');
    await insertRun(db, {
      id: 'run-session-start',
      projectId: 'project',
      sessionId: 'native-session',
      agentType: 'claude_code',
      mode: 'solo',
    });
    expect(events()).toMatchObject([{ run_id: 'run-session-start' }]);
  });

  it('stores MCP server connection metadata without naming the server or the plugin', async () => {
    await createNativeTelemetryReceiver({ db })(
      'fixture',
      batch('claude_code.mcp_server_connection', [
        attr('status', 'connected'),
        attr('transport_type', 'stdio'),
        attr('server_scope', 'dynamic'),
        attr('duration_ms', '167'),
        attr('is_plugin', 'true'),
        attr('plugin_id_hash', 'bbd0cba2f37d96ac'),
        attr('plugin.name', 'PRIVATE_PLUGIN'),
      ]),
    );
    await drainOutbox(db);
    expect(events()).toMatchObject([
      {
        event_name: 'claude_code.mcp_server_connection',
        connection_status: 'connected',
        transport_type: 'stdio',
        server_scope: 'dynamic',
        duration_ms: 167,
        plugin_id_hash: 'bbd0cba2f37d96ac',
        run_id: 'run',
      },
    ]);
    expect(JSON.stringify(events())).not.toContain('PRIVATE_PLUGIN');
    expect(JSON.parse(String(events()[0]?.attributes_json))).toMatchObject({ is_plugin: true });
  });

  it('still rejects other hook and plugin lifecycle events', async () => {
    const receive = createNativeTelemetryReceiver({ db });
    for (const name of [
      'claude_code.hook_execution_start',
      'claude_code.hook_registered',
      'claude_code.plugin_loaded',
      'claude_code.managed_settings_resolved',
    ]) {
      expect(await receive('fixture', batch(name))).toMatchObject({ partialSuccess: { rejectedLogRecords: '1' } });
    }
    expect(db.raw.prepare('SELECT id FROM pending_jobs').all()).toHaveLength(0);
  });

  it('uses measured default budgets and accepts only positive integer overrides', () => {
    expect(DEFAULT_MAX_RETAINED_EVENTS).toBe(50_000);
    expect(DEFAULT_MAX_UNATTACHED_EVENTS).toBe(5_000);
    expect(parseTelemetryLimit('120000', 1)).toBe(120_000);
    expect(parseTelemetryLimit(undefined, 7)).toBe(7);
    for (const bad of ['', '0', '-5', '1.5', 'abc', '1e6']) expect(parseTelemetryLimit(bad, 7)).toBe(7);
  });

  describe('Codex adapter', () => {
    const conv = 'codex-conversation';
    const nowNano = () => String(BigInt(Date.now()) * 1_000_000n);
    /** Shape copied from a real Codex 0.171.0-alpha.13 export: timeUnixNano is "0"; the instant is observed. */
    const codexBatch = (eventName: string, extra: ReturnType<typeof attr>[] = [], observed = nowNano()) => ({
      resourceLogs: [
        {
          resource: { attributes: [attr('service.name', 'codex_exec'), attr('host.name', 'PRIVATE_HOST')] },
          scopeLogs: [
            {
              logRecords: [
                {
                  timeUnixNano: '0',
                  observedTimeUnixNano: observed,
                  eventName: 'event otel/src/tool_result.rs:54',
                  body: {},
                  attributes: [
                    attr('event.name', eventName),
                    attr('conversation.id', conv),
                    attr('app.version', '0.171.0-alpha.13'),
                    attr('user.email', 'PRIVATE@example.com'),
                    attr('user.account_id', 'PRIVATE_ACCOUNT'),
                    attr('model', 'gpt-x'),
                    ...extra,
                  ],
                },
              ],
            },
          ],
        },
      ],
    });
    const post = async (b: unknown, harness: 'claude_code' | 'codex' = 'codex') =>
      createNativeTelemetryReceiver({ db })('fixture', b, harness);

    beforeEach(() => {
      db.raw
        .prepare(
          "INSERT INTO runs (id, project_id, session_id, agent_type, mode) VALUES ('codex-run', 'project', ?, 'codex', 'solo')",
        )
        .run(conv);
    });

    it('attaches startup evidence through MCP Run creation and repairs attachment on reuse, without claiming another harness', async () => {
      db.raw.prepare("DELETE FROM runs WHERE id = 'codex-run'").run();
      db.raw.prepare("UPDATE projects SET cwd = '/tmp/coodra-telemetry-fixture' WHERE id = 'project'").run();
      await post(codexBatch('codex.conversation_starts'));
      await drainOutbox(db);
      expect(events()[0]?.run_id).toBeNull();
      // Same project/session, different harness: never attach this row to the Codex Run.
      db.raw
        .prepare(`INSERT INTO native_telemetry_events
        (id,project_id,harness,source,event_name,source_time_unix_nano,source_time_ms,session_id,cost_kind)
        VALUES ('other-harness','project','claude_code','otlp_logs','claude_code.api_error','1',1,?,'unavailable')`)
        .run(conv);
      const registry = new ToolRegistry({ deps: makeFakeDeps() });
      registry.register(createGetRunIdToolRegistration({ db, mode: 'solo' }));
      const resolve = () =>
        registry.handleCall(
          'get_run_id',
          {
            projectSlug: 'fixture',
            agentSessionId: conv,
            agentType: 'codex',
          },
          'fixture-transport',
          { agentType: 'codex' },
        );
      await resolve();
      const run = db.raw.prepare("SELECT id FROM runs WHERE agent_type = 'codex'").get() as { id: string };
      expect(run).toBeDefined();
      const attached = () => db.raw.prepare("SELECT run_id FROM native_telemetry_events WHERE harness = 'codex'").get();
      expect(attached()).toEqual({ run_id: run.id });
      db.raw.prepare("UPDATE native_telemetry_events SET run_id = NULL WHERE harness = 'codex'").run();
      await resolve();
      expect(attached()).toEqual({ run_id: run.id });
      expect(db.raw.prepare("SELECT run_id FROM native_telemetry_events WHERE id = 'other-harness'").get()).toEqual({
        run_id: null,
      });
    });

    it('stores tool results as metadata only, dropping arguments, output and account data', async () => {
      await post(
        codexBatch('codex.tool_result', [
          attr('call_id', 'exec-1'),
          attr('tool_name', 'exec_command'),
          attr('tool_namespace', 'functions'),
          attr('duration_ms', '48'),
          attr('success', 'True'),
          attr('output_truncated', 'False'),
          attr('arguments', '{"cmd":"PRIVATE_ARGUMENTS"}'),
          attr('output', 'PRIVATE_OUTPUT'),
          attr('mcp_server', ''),
        ]),
      );
      await drainOutbox(db);
      expect(events()).toMatchObject([
        {
          harness: 'codex',
          run_id: 'codex-run',
          event_name: 'codex.tool_result',
          session_id: conv,
          tool_use_id: 'exec-1',
          tool_name: 'exec_command',
          duration_ms: 48,
          success: 1,
          model: 'gpt-x',
          app_version: '0.171.0-alpha.13',
          cost_kind: 'unavailable',
          cost_usd_micros: null,
        },
      ]);
      const dump = JSON.stringify(events());
      for (const secret of ['PRIVATE_ARGUMENTS', 'PRIVATE_OUTPUT', 'PRIVATE@', 'PRIVATE_ACCOUNT', 'PRIVATE_HOST']) {
        expect(dump).not.toContain(secret);
      }
      expect(JSON.parse(String(events()[0]?.attributes_json))).toMatchObject({
        tool_namespace: 'functions',
        output_truncated: false,
      });
    });

    it('takes the source time from observedTimeUnixNano and falls back to the ISO event.timestamp', async () => {
      const observed = String(BigInt(Date.now() - 1_000) * 1_000_000n);
      await post(codexBatch('codex.tool_result', [attr('call_id', 'a')], observed));
      const iso = new Date(Date.now() - 2_000).toISOString();
      const fallback = codexBatch('codex.tool_result', [attr('call_id', 'b'), attr('event.timestamp', iso)]);
      const record = fallback.resourceLogs[0]?.scopeLogs[0]?.logRecords[0] as Record<string, unknown>;
      record.observedTimeUnixNano = undefined;
      await post(fallback);
      await drainOutbox(db);
      const rows = events();
      expect(rows.map((r) => r.tool_use_id)).toEqual(['b', 'a']);
      expect(rows[1]?.source_time_ms).toBe(Number(BigInt(observed) / 1_000_000n));
      expect(rows[0]?.source_time_ms).toBe(Date.parse(iso));
    });

    it('maps the completed response to token usage and ignores streaming events', async () => {
      await post(
        codexBatch('codex.sse_event', [
          attr('event.kind', 'response.completed'),
          attr('input_token_count', '120'),
          attr('output_token_count', '30'),
          attr('cached_token_count', '100'),
          attr('cache_write_token_count', '5'),
          attr('reasoning_token_count', '7'),
        ]),
      );
      expect(
        await post(codexBatch('codex.sse_event', [attr('event.kind', 'response.output_text.delta')])),
      ).toMatchObject({ partialSuccess: { rejectedLogRecords: '1' } });
      await drainOutbox(db);
      expect(events()).toMatchObject([
        {
          event_name: 'codex.response_completed',
          input_tokens: 120,
          output_tokens: 30,
          cache_read_tokens: 100,
          cache_creation_tokens: 5,
          cost_kind: 'unavailable',
        },
      ]);
      expect(JSON.parse(String(events()[0]?.attributes_json))).toMatchObject({ reasoning_tokens: 7 });
    });

    it('keeps approval decisions and latency/connection health as metadata, and rejects what has no session', async () => {
      await post(
        codexBatch('codex.tool_decision', [
          attr('call_id', 'exec-9'),
          attr('tool_name', 'exec_command'),
          attr('decision', 'approved'),
          attr('source', 'Config'),
        ]),
      );
      await post(codexBatch('codex.user_prompt', [attr('prompt', 'PRIVATE_PROMPT'), attr('prompt_length', '42')]));
      await post(codexBatch('codex.turn_ttft', [attr('duration_ms', '812')]));
      await post(
        codexBatch('codex.startup_phase', [
          attr('startup.phase', 'mcp_startup'),
          attr('startup.status', 'ok'),
          attr('duration_ms', '30'),
        ]),
      );
      await post(
        codexBatch('codex.websocket_connect', [
          attr('duration_ms', '95'),
          attr('success', 'true'),
          attr('endpoint', 'wss://PRIVATE_HOST/path'),
        ]),
      );
      await post(
        codexBatch('codex.websocket_request', [
          attr('duration_ms', '120'),
          attr('success', 'true'),
          attr('auth.connection_reused', 'true'),
        ]),
      );
      // api_request is not collected (the real event carries no conversation id) so it is rejected.
      expect(await post(codexBatch('codex.api_request', [attr('prompt', 'PRIVATE_PROMPT')]))).toMatchObject({
        partialSuccess: { rejectedLogRecords: '1' },
      });
      await drainOutbox(db);
      const byName = (n: string) =>
        JSON.parse(String(events().find((e) => e.event_name === n)?.attributes_json ?? '{}'));
      expect(byName('codex.tool_decision')).toMatchObject({ decision: 'approved', decision_source: 'Config' });
      expect(byName('codex.user_prompt')).toMatchObject({ prompt_length: 42 });
      expect(byName('codex.turn_ttft')).toMatchObject({ duration_ms: 812 });
      expect(byName('codex.startup_phase')).toMatchObject({ startup_phase: 'mcp_startup', startup_status: 'ok' });
      expect(byName('codex.websocket_request')).toMatchObject({ connection_reused: true });
      expect(events()).toHaveLength(6);
      expect(JSON.stringify(events())).not.toMatch(/PRIVATE/);
    });

    it('keeps each harness on its own sessions and event names', async () => {
      // A Claude Code run sharing the id is not claimed by Codex telemetry, and vice versa.
      expect(await post(codexBatch('claude_code.tool_result', [attr('call_id', 'x')]))).toMatchObject({
        partialSuccess: { rejectedLogRecords: '1' },
      });
      expect(await post(batch('codex.tool_result'), 'claude_code')).toMatchObject({
        partialSuccess: { rejectedLogRecords: '1' },
      });
      db.raw
        .prepare(
          "INSERT INTO runs (id, project_id, session_id, agent_type, mode) VALUES ('claude-same-id', 'project', 'shared-id', 'claude_code', 'solo')",
        )
        .run();
      const b = codexBatch('codex.tool_result', [attr('call_id', 'y')]);
      (b.resourceLogs[0]?.scopeLogs[0]?.logRecords[0]?.attributes ?? []).find(
        (a) => a.key === 'conversation.id',
      )!.value = {
        stringValue: 'shared-id',
      };
      await post(b);
      await drainOutbox(db);
      expect(events()).toMatchObject([{ session_id: 'shared-id', run_id: null }]);
    });

    it('is served on /telemetry/codex/<slug>/v1/logs and not on unknown harness paths', async () => {
      const claudeUrl = await listen();
      const codexUrl = claudeUrl.replace('/claude_code/', '/codex/');
      const send = (url: string, body: unknown) =>
        fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      expect((await send(codexUrl, codexBatch('codex.tool_result', [attr('call_id', 'h1')]))).status).toBe(200);
      await drainOutbox(db);
      expect(events()).toMatchObject([{ harness: 'codex', tool_use_id: 'h1', run_id: 'codex-run' }]);
      expect((await send(claudeUrl.replace('/claude_code/', '/gemini/'), {})).status).toBe(404);
    });
  });

  describe('project-neutral route (COOD-124)', () => {
    const neutral = async (b: unknown) => createNativeTelemetryReceiver({ db })(null, b, 'claude_code');
    const slugged = async (b: unknown) => createNativeTelemetryReceiver({ db })('fixture', b, 'claude_code');

    it('resolves project and Run from the single registered Run for the session', async () => {
      await neutral(batch('claude_code.api_request', [attr('input_tokens', '5')]));
      await drainOutbox(db);
      expect(events()).toMatchObject([{ project_id: 'project', run_id: 'run' }]);
    });

    it('keeps an unknown session unattributed, then attaches it once, without changing the row id', async () => {
      const b = batch('claude_code.api_request', [attr('session.id', 'later-session')]);
      await neutral(b);
      await drainOutbox(db);
      const before = events();
      expect(before).toMatchObject([{ project_id: null, run_id: null }]);
      await insertRun(db, {
        id: 'later-run',
        projectId: 'project',
        sessionId: 'later-session',
        agentType: 'claude_code',
        mode: 'solo',
      });
      const after = events();
      expect(after).toMatchObject([{ project_id: 'project', run_id: 'later-run' }]);
      expect(after[0]?.id).toBe(before[0]?.id);
    });

    it('never guesses when two projects hold a Run for the same harness and session', async () => {
      db.raw
        .prepare("INSERT INTO projects (id, slug, org_id, name) VALUES ('project-b', 'fixture-b', 'org', 'B')")
        .run();
      db.raw
        .prepare(
          "INSERT INTO runs (id, project_id, session_id, agent_type, mode) VALUES ('run-b', 'project-b', 'native-session', 'claude_code', 'solo')",
        )
        .run();
      await neutral(batch());
      await drainOutbox(db);
      expect(events()).toMatchObject([{ project_id: null, run_id: null }]);
    });

    it('keeps one replay identity across the neutral and slug routes', async () => {
      const b = batch('claude_code.api_request', [attr('input_tokens', '9')]);
      await neutral(b);
      await slugged(b);
      await drainOutbox(db);
      expect(events()).toHaveLength(1);
    });

    it('deleting a project also removes its still-unattributed telemetry and queued writes', async () => {
      // Queued only, never dispatched: still unattributed when the project is deleted.
      await neutral(batch('claude_code.api_request', [attr('session.id', 'orphan')]));
      db.raw
        .prepare(
          "INSERT INTO runs (id, project_id, session_id, agent_type, mode) VALUES ('orphan-run', 'project', 'orphan', 'claude_code', 'solo')",
        )
        .run();
      await drainOutbox(db);
      db.raw.prepare('UPDATE native_telemetry_events SET project_id = NULL, run_id = NULL').run();
      db.raw
        .prepare(
          `INSERT INTO pending_jobs (id, queue, payload, status) VALUES ('native_telemetry_queued', 'native_telemetry', '{"projectId":null,"harness":"claude_code","sessionId":"orphan"}', 'pending')`,
        )
        .run();
      await deleteProject(db, 'project');
      expect(events()).toHaveLength(0);
      expect(db.raw.prepare("SELECT id FROM pending_jobs WHERE id = 'native_telemetry_queued'").all()).toHaveLength(0);
    });

    it('is served on /telemetry/<harness>/v1/logs', async () => {
      const slugUrl = await listen();
      const url = slugUrl.replace('/fixture/v1/logs', '/v1/logs');
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(batch()),
      });
      expect(res.status).toBe(200);
      await drainOutbox(db);
      expect(events()).toMatchObject([{ project_id: 'project', run_id: 'run' }]);
    });
  });
});
