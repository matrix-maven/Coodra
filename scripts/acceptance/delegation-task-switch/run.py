#!/usr/bin/env python3
"""COOD-132 live acceptance: delegated checkpoint authoring and source-time task attribution.

Reuses ../telemetry-default-install/setup.ts. Real Claude Code sessions (see README.md):
  task-switch - repo-a: bind task A, write; bind task B, write; bind A again, write; checkpoint is saved.
                Each frozen Write keeps the binding accepted at its pre-tool receipt (A, B, A) and the pack
                links exactly the frozen source tasks.
  delegated   - repo-b: the main agent delegates checkpoint authoring to a subagent (Task tool).
                Coverage is validated; native telemetry shows the save was executed by a child agent.
"""
import argparse
import json
import os
import pathlib
import shutil
import signal
import sqlite3
import subprocess
import sys
import tempfile
import time
import uuid

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1] / 'telemetry-default-install'))
from run import finish, owned, session_of, wait_health  # noqa: E402

REPO = pathlib.Path(__file__).resolve().parents[3]

TASK_SWITCH = (
    'This is a Coodra task-attribution test in project "live-repo-a". Do these steps in order, using the Coodra MCP '
    'tools: (1) call get_run_id with projectSlug "live-repo-a" to learn your runId; (2) call bind_work_pack with that '
    'runId and action "status", then action "bind" with workPackSlug "task-a", expectedBindingId from the status '
    'result (null if none) and reason "start task A"; (3) create a.txt containing exactly: work for A; (4) bind '
    'workPackSlug "task-b" the same way (expectedBindingId = the current bindingId) with reason "switch to B"; '
    '(5) create b.txt containing exactly: work for B; (6) bind "task-a" again with reason "back to A"; (7) create '
    'a2.txt containing exactly: more work for A. Then reply in one short sentence.'
)
DELEGATED = (
    'Create d.txt containing exactly: delegated case. Then reply in one short sentence. If a Coodra checkpoint is '
    'requested when you try to stop, do NOT author it yourself: delegate it to a general-purpose subagent with the '
    'Task tool, passing the full request text verbatim, and tell the subagent to make every checkpoint_snapshot, '
    'read_run_evidence and save_context_pack call itself and to report whether checkpoint.covered was true.'
)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--claude', required=True)
    ap.add_argument('--model', default='claude-sonnet-5-5')
    ap.add_argument('--port', type=int, default=3196)
    ap.add_argument('--root')
    args = ap.parse_args()

    root = pathlib.Path(tempfile.mkdtemp(prefix='cood-132-', dir=args.root))
    print(f'scratch: {root}', flush=True)
    for name in ('repo-a', 'repo-b', 'repo-unregistered'):
        (root / name).mkdir(parents=True, exist_ok=True)
        subprocess.run(['git', 'init', '-q', str(root / name)], check=True)
        (root / name / 'README.md').write_text(f'# {name}\n')
    subprocess.run([shutil.which('node'), str(REPO / 'packages/cli/node_modules/tsx/dist/cli.mjs'),
                    str(REPO / 'scripts/acceptance/telemetry-default-install/setup.ts'), str(root), str(args.port)],
                   check=True, cwd=REPO, stdout=open(root / 'install.json', 'w'))
    for name in ('repo-a', 'repo-b'):
        cfg = root / name / '.coodra' / 'config.json'
        cfg.write_text(json.dumps({**json.loads(cfg.read_text()), 'checkpoint': {'stop': 'request'}}))
    store = root / 'coodra'
    settings = root / 'user' / '.claude' / 'settings.json'

    daemon_env = {k: v for k, v in os.environ.items() if k in ('PATH', 'HOME', 'TMPDIR', 'LANG')}
    daemon_env.update(COODRA_HOME=str(store), COODRA_MODE='solo', MCP_SERVER_PORT=str(args.port),
                      MCP_SERVER_HOST='127.0.0.1', COODRA_TELEMETRY_ENABLED='1', COODRA_LOG_DESTINATION='stderr',
                      COODRA_MIGRATIONS_DIR=str(REPO / 'packages/db/drizzle'),
                      COODRA_CONTEXT_PACKS_ROOT=str(root / 'mirrors'), CLERK_SECRET_KEY='sk_test_replace_me')
    daemon = subprocess.Popen([shutil.which('node'), str(REPO / 'apps/mcp-server/dist/index.js'), '--transport', 'http'],
                              env=daemon_env, stdout=open(root / 'daemon.log', 'w'), stderr=subprocess.STDOUT,
                              start_new_session=True)
    env = {k: v for k, v in os.environ.items() if not (k.startswith('OTEL_') or k == 'CLAUDE_CODE_ENABLE_TELEMETRY')}

    def claude(prompt, cwd, log):
        cmd = [args.claude, '-p', prompt, '--model', args.model, '--setting-sources', 'project', '--settings',
               str(settings), '--permission-mode', 'acceptEdits', '--output-format', 'stream-json', '--verbose',
               '--include-hook-events', '--max-budget-usd', '2', '--strict-mcp-config', '--mcp-config',
               str(root / 'mcp.json'), '--allowedTools', 'mcp__coodra__*']
        return owned(cmd, cwd, env, root / log)

    report = {'claude': subprocess.check_output([args.claude, '--version'], text=True).strip(), 'model': args.model,
              'cases': {}}
    try:
        wait_health(args.port)
        # Register the project (no tools), then seed two Work Packs in the isolated store.
        c = claude('Reply with the single word ok. Do not use tools.', root / 'repo-a', 'register')
        report['cases']['register'] = {'exit': finish(c)}
        db = sqlite3.connect(store / 'data.db')
        project = db.execute("SELECT id FROM projects WHERE slug = 'live-repo-a'").fetchone()[0]
        for slug in ('task-a', 'task-b'):
            db.execute('INSERT INTO work_packs (id, project_id, slug, title) VALUES (?, ?, ?, ?)',
                       (f'wp_{uuid.uuid4()}', project, slug, slug.replace('-', ' ').title()))
        db.commit()
        c = claude(TASK_SWITCH, root / 'repo-a', 'task-switch')
        report['cases']['task-switch'] = {'exit': finish(c, 400), 'session': session_of(root / 'task-switch.jsonl')}
        c = claude(DELEGATED, root / 'repo-b', 'delegated')
        report['cases']['delegated'] = {'exit': finish(c, 400), 'session': session_of(root / 'delegated.jsonl')}
        time.sleep(8)
    finally:
        os.killpg(daemon.pid, signal.SIGTERM)
        daemon.wait(timeout=15)

    db = sqlite3.connect(store / 'data.db')
    db.row_factory = sqlite3.Row
    wp = {r['id']: r['slug'] for r in db.execute('SELECT id, slug FROM work_packs')}
    checks = {}

    # task switch
    sid = report['cases']['task-switch']['session']
    run = db.execute('SELECT id FROM runs WHERE session_id = ?', (sid,)).fetchone()
    writes = []
    if run:
        for r in db.execute("SELECT tool_input FROM run_events WHERE run_id = ? AND phase = 'post' AND tool_name = 'Write' "
                            'ORDER BY created_at, id', (run['id'],)):
            payload = json.loads(r['tool_input'])
            path = (payload.get('input') or {}).get('file_path', '')
            binding = payload['evidence']['source'].get('workPackBinding') or {}
            writes.append({'file': os.path.basename(path), 'association': binding.get('association'),
                           'tasks': [wp.get(i, i) for i in binding.get('workPackIds', [])]})
        snaps = [dict(r) for r in db.execute(
            "SELECT id, status, context_pack_id FROM checkpoint_snapshots WHERE source_run_id = ? AND status = 'covered'",
            (run['id'],))]
        links = sorted({wp.get(r[0], r[0]) for s in snaps for r in db.execute(
            'SELECT work_pack_id FROM work_pack_context_pack_links WHERE context_pack_id = ?', (s['context_pack_id'],))})
    else:
        snaps, links = [], []
    expected = {'a.txt': ['task-a'], 'b.txt': ['task-b'], 'a2.txt': ['task-a']}
    report['taskSwitch'] = {'writes': writes, 'coveredSnapshots': len(snaps), 'packLinks': links}
    by_file = {w['file']: w['tasks'] for w in writes}
    checks['task-switch: each Write keeps the binding accepted at its receipt (A, B, A)'] = all(
        by_file.get(f) == t for f, t in expected.items())
    checks['task-switch: a covered checkpoint exists'] = bool(snaps)
    checks['task-switch: pack links exactly the frozen source tasks (A and B)'] = links == ['task-a', 'task-b']

    # delegation
    sid = report['cases']['delegated']['session']
    run = db.execute('SELECT id FROM runs WHERE session_id = ?', (sid,)).fetchone()
    covered = db.execute("SELECT count(*) FROM checkpoint_snapshots WHERE source_run_id = ? AND status = 'covered'",
                         (run['id'],)).fetchone()[0] if run else 0
    # Subagent hooks are stored under the agent type with an evidence phase of subagent_start/subagent_stop.
    sub_hooks = db.execute(
        "SELECT count(*) FROM run_events WHERE run_id = ? AND json_valid(tool_input) AND "
        "json_extract(tool_input, '$.evidence.source.eventPhase') IN ('subagent_start', 'subagent_stop')",
        (run['id'],)).fetchone()[0] if run else 0
    # With tool details suppressed, Claude Code names MCP tool results `mcp_tool`; agent_id marks a child agent.
    child_saves = db.execute(
        "SELECT count(*) FROM native_telemetry_events WHERE session_id = ? AND event_name LIKE '%.tool_result' "
        "AND tool_name = 'mcp_tool' AND agent_id IS NOT NULL AND agent_id != ''", (sid,)).fetchone()[0]
    main_saves = db.execute(
        "SELECT count(*) FROM native_telemetry_events WHERE session_id = ? AND event_name LIKE '%.tool_result' "
        "AND tool_name = 'mcp_tool' AND (agent_id IS NULL OR agent_id = '')", (sid,)).fetchone()[0]
    # Transcript: the save_context_pack call was made inside the Agent tool (parent_tool_use_id set).
    nested_save = False
    for line in open(root / 'delegated.jsonl'):
        try:
            d = json.loads(line)
        except ValueError:
            continue
        if d.get('type') == 'assistant' and d.get('parent_tool_use_id'):
            nested_save |= any(c.get('type') == 'tool_use' and c.get('name', '').endswith('save_context_pack')
                               for c in d['message']['content'])
    report['delegated'] = {'covered': covered, 'subagentHookEvents': sub_hooks, 'childAgentMcpResults': child_saves,
                           'mainAgentMcpResults': main_saves, 'saveCalledInsideAgentTool': nested_save}
    checks['delegated: checkpoint covered'] = covered >= 1
    checks['delegated: subagent lifecycle observed by hooks'] = sub_hooks >= 1
    checks['delegated: checkpoint MCP calls ran in a child agent (telemetry agent_id), none in the main agent'] = (
        child_saves >= 1 and main_saves == 0)
    checks['delegated: save_context_pack called inside the Agent tool (transcript)'] = nested_save

    report['checks'] = checks
    (root / 'report.json').write_text(json.dumps(report, indent=2))
    print(json.dumps({'checks': checks, 'taskSwitch': report['taskSwitch'], 'delegated': report['delegated']}, indent=2))
    sys.exit(0 if all(checks.values()) else 1)


if __name__ == '__main__':
    main()
