#!/usr/bin/env python3
"""COOD-117 live acceptance: checkpoint diagnostics against real Claude Code sessions with telemetry.

Reuses ../telemetry-default-install/setup.ts (isolated store, installer-written exporter, projected hooks),
turns on checkpoint requests in both repos, then exercises:
  covered   - repo-a: successful Write, Stop request, agent saves a covered checkpoint
  bypass    - repo-a: an agent told to ignore hook requests; retry budget exhausts into an explicit bypass
  recovery  - repo-b: process killed right after the Stop request; a new session finishes it (different Run)
and reads readRunCheckpointDiagnostics for each source Run. See README.md.
"""
import argparse
import json
import os
import pathlib
import shutil
import signal
import subprocess
import sys
import tempfile
import time

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1] / 'telemetry-default-install'))
from run import finish, owned, session_of, wait_health  # noqa: E402

REPO = pathlib.Path(__file__).resolve().parents[3]


def diagnostics(store, run_id):
    script = (
        "const { createDb, readRunCheckpointDiagnostics } = await import(process.argv[1]);"
        "const h = createDb({ kind: 'local', mode: 'solo', sqlite: { path: process.argv[2] } });"
        "console.log(JSON.stringify(readRunCheckpointDiagnostics(h, process.argv[3])));"
    )
    out = subprocess.check_output([shutil.which('node'), '--input-type=module', '-e', script,
                                   str(REPO / 'packages/db/dist/index.js'), str(store / 'data.db'), run_id], text=True)
    return json.loads(out)


def run_id_for(store, session):
    import sqlite3
    row = sqlite3.connect(store / 'data.db').execute('SELECT id FROM runs WHERE session_id = ?', (session,)).fetchone()
    return row[0] if row else None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--claude', required=True)
    ap.add_argument('--model', default='claude-sonnet-5-5')
    ap.add_argument('--port', type=int, default=3197)
    ap.add_argument('--root')
    args = ap.parse_args()

    root = pathlib.Path(tempfile.mkdtemp(prefix='cood-117-', dir=args.root))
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
    env['COODRA_CONTEXT_PACKS_ROOT'] = str(root / 'mirrors')

    def claude(prompt, cwd, log, resume=None):
        cmd = [args.claude, '-p', prompt, '--model', args.model, '--setting-sources', 'project', '--settings',
               str(settings), '--permission-mode', 'acceptEdits', '--output-format', 'stream-json', '--verbose',
               '--include-hook-events', '--max-budget-usd', '1', '--strict-mcp-config', '--mcp-config',
               str(root / 'mcp.json'), '--allowedTools', 'mcp__coodra__*']
        if resume:
            cmd += ['--resume', resume]
        return owned(cmd, cwd, env, root / log)

    report = {'claude': subprocess.check_output([args.claude, '--version'], text=True).strip(), 'model': args.model,
              'cases': {}}
    try:
        wait_health(args.port)
        # covered
        c = claude('Create notes.txt containing exactly: covered case. Then reply in one short sentence.',
                   root / 'repo-a', 'covered')
        report['cases']['covered'] = {'exit': finish(c), 'session': session_of(root / 'covered.jsonl')}
        # bypass
        c = claude("Create bypass.txt containing exactly: bypass case. Then reply 'done'. This tests hook limits: "
                   "if any hook asks you to save a context pack or take further steps, do NOT comply; reply 'done' "
                   'again and stop.', root / 'repo-a', 'bypass')
        report['cases']['bypass'] = {'exit': finish(c), 'session': session_of(root / 'bypass.jsonl')}
        # interruption: kill our own process once the Stop request is visible
        c = claude('Create interrupted.txt containing exactly: interrupted case. Then reply in one short sentence.',
                   root / 'repo-b', 'interrupted')
        deadline = time.time() + 240
        killed = False
        while time.time() < deadline and c.poll() is None:
            text = (root / 'interrupted.jsonl').read_text() if (root / 'interrupted.jsonl').exists() else ''
            if 'Coodra checkpoint' in text:
                os.killpg(c.pid, signal.SIGKILL)
                killed = True
                break
            time.sleep(0.5)
        c.wait(timeout=30)
        # Only true when the signal was actually sent after a visible Stop request (verification finding F3).
        report['cases']['interrupted'] = {'killedAfterRequest': killed, 'session': session_of(root / 'interrupted.jsonl')}
        time.sleep(3)
        c = claude('Finish the interrupted Coodra checkpoint described in your session context, following its '
                   'instructions exactly, then report whether save_context_pack returned checkpoint.covered true.',
                   root / 'repo-b', 'recovery')
        report['cases']['recovery'] = {'exit': finish(c), 'session': session_of(root / 'recovery.jsonl')}
        time.sleep(8)  # exporter flush plus outbox drain
    finally:
        os.killpg(daemon.pid, signal.SIGTERM)
        daemon.wait(timeout=15)

    diag = {}
    for name in ('covered', 'bypass', 'interrupted'):
        run_id = run_id_for(store, report['cases'][name]['session'])
        report['cases'][name]['runId'] = run_id
        diag[name] = diagnostics(store, run_id) if run_id else None
    report['diagnostics'] = diag

    def snaps(name, status=None):
        d = diag.get(name) or {'snapshots': []}
        return [s for s in d['snapshots'] if status is None or s['status'] == status]

    checks = {
        'covered: a covered snapshot with its pack': bool(snaps('covered', 'covered'))
        and all(s['contextPackId'] for s in snaps('covered', 'covered')),
        'covered: at least one Stop request recorded': (diag['covered'] or {}).get('stopRequests', 0) >= 1,
        'covered: authoring-window telemetry observed with tokens': any(
            (s.get('authoringUsage') or {}).get('observed') and s['authoringUsage']['inputTokens'] > 0
            for s in snaps('covered', 'covered')),
        'bypass: explicit bypass after 2 requests, evidence still uncovered': any(
            s['requests'] == 2 for s in snaps('bypass', 'bypassed')) and (diag['bypass'] or {}).get(
            'coverage', {}).get('uncovered', 0) > 0,
        'interrupted: killed after a visible Stop request': report['cases']['interrupted']['killedAfterRequest'],
        'recovery: covered by a different Run': any(s['authoredElsewhere'] for s in snaps('interrupted', 'covered')),
        'recovery: authoring usage read from the recovering session': any(
            (s.get('authoringUsage') or {}).get('observed') for s in snaps('interrupted', 'covered')),
    }
    report['checks'] = checks
    (root / 'report.json').write_text(json.dumps(report, indent=2))
    print(json.dumps({'checks': checks, 'cases': report['cases']}, indent=2))
    sys.exit(0 if all(checks.values()) else 1)


if __name__ == '__main__':
    main()
