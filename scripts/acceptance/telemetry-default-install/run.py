#!/usr/bin/env python3
"""COOD-124 live acceptance: installer-written default telemetry, attribution across repos.

Runs real Claude Code (and optionally Codex) sessions against an isolated Coodra receiver and store.
See README.md. Never writes the real ~/.claude, ~/.codex or ~/.coodra; Codex runs with
--ignore-user-config so the user's Coodra plugin hooks and exporter are not loaded.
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
import tomllib
import urllib.request

REPO = pathlib.Path(__file__).resolve().parents[3]
CONTENT_KEYS = ('prompt', 'tool_input', 'tool_parameters', 'arguments', 'output', 'response', 'user.email',
                'user.account_uuid', 'email', 'body', 'error.message', 'content')


def wait_health(port, timeout=30):
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(f'http://127.0.0.1:{port}/healthz', timeout=2) as r:
                if r.status == 200:
                    return
        except Exception:
            time.sleep(0.5)
    raise SystemExit('receiver did not become healthy')


def owned(cmd, cwd, env, log):
    out = open(log.with_suffix('.jsonl'), 'w')
    err = open(log.with_suffix('.err'), 'w')
    return subprocess.Popen(cmd, cwd=cwd, env=env, stdout=out, stderr=err, start_new_session=True)


def finish(child, timeout=240):
    try:
        return child.wait(timeout=timeout)
    except subprocess.TimeoutExpired:
        os.killpg(child.pid, signal.SIGTERM)
        return child.wait(timeout=10)


def session_of(path):
    for line in open(path):
        try:
            d = json.loads(line)
        except ValueError:
            continue
        if d.get('session_id'):
            return d['session_id']
    return None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--claude', required=True)
    ap.add_argument('--codex')
    ap.add_argument('--model', default='claude-haiku-5-5')
    ap.add_argument('--port', type=int, default=3199)
    ap.add_argument('--root', help='scratch parent directory (default: system temp)')
    args = ap.parse_args()

    root = pathlib.Path(tempfile.mkdtemp(prefix='cood-124-', dir=args.root))
    print(f'scratch: {root}', flush=True)
    for name in ('repo-a', 'repo-b', 'repo-unregistered'):
        (root / name).mkdir(parents=True, exist_ok=True)
        subprocess.run(['git', 'init', '-q', str(root / name)], check=True)
        (root / name / 'README.md').write_text(f'# {name}\n')
    subprocess.run([shutil.which('node'), str(REPO / 'packages/cli/node_modules/tsx/dist/cli.mjs'),
                    str(pathlib.Path(__file__).with_name('setup.ts')), str(root), str(args.port)],
                   check=True, cwd=REPO, stdout=open(root / 'install.json', 'w'))
    store = root / 'coodra'
    user = root / 'user'
    settings = user / '.claude' / 'settings.json'
    codex_toml = (user / '.codex' / 'config.toml').read_text()

    daemon_env = {k: v for k, v in os.environ.items() if k in ('PATH', 'HOME', 'TMPDIR', 'LANG')}
    daemon_env.update(COODRA_HOME=str(store), COODRA_MODE='solo', MCP_SERVER_PORT=str(args.port),
                      MCP_SERVER_HOST='127.0.0.1', COODRA_TELEMETRY_ENABLED='1', COODRA_LOG_DESTINATION='stderr',
                      COODRA_MIGRATIONS_DIR=str(REPO / 'packages/db/drizzle'),
                      COODRA_CONTEXT_PACKS_ROOT=str(root / 'mirrors'), CLERK_SECRET_KEY='sk_test_replace_me')
    daemon = subprocess.Popen([shutil.which('node'), str(REPO / 'apps/mcp-server/dist/index.js'), '--transport', 'http'],
                              env=daemon_env, stdout=open(root / 'daemon.log', 'w'), stderr=subprocess.STDOUT,
                              start_new_session=True)
    report = {'scratch': str(root), 'claude': subprocess.check_output([args.claude, '--version'], text=True).strip(),
              'model': args.model, 'port': args.port, 'cases': {}}
    try:
        wait_health(args.port)
        env = dict(os.environ)
        for k in [k for k in env if k.startswith('OTEL_') or k == 'CLAUDE_CODE_ENABLE_TELEMETRY']:
            del env[k]
        base = [args.claude, '-p', 'Read README.md, then create notes.txt containing exactly: telemetry check. '
                'Reply in one short sentence.', '--model', args.model, '--setting-sources', 'project',
                '--settings', str(settings), '--permission-mode', 'acceptEdits', '--output-format', 'stream-json',
                '--verbose', '--max-budget-usd', '1']
        mcp = ['--strict-mcp-config', '--mcp-config', str(root / 'mcp.json'), '--allowedTools', 'mcp__coodra__*']
        # Two registered repositories at the same time, plus an unregistered one.
        children = {
            'repo-a': owned(base + mcp, root / 'repo-a', env, root / 'claude-repo-a'),
            'repo-b': owned(base + mcp, root / 'repo-b', env, root / 'claude-repo-b'),
            'repo-unregistered': owned(base + ['--strict-mcp-config'], root / 'repo-unregistered', env,
                                       root / 'claude-repo-unregistered'),
        }
        for name, child in children.items():
            report['cases'][name] = {'exit': finish(child), 'session': session_of(root / f'claude-{name}.jsonl')}

        # Receiver unavailable: the exporter must not break the harness.
        down = json.loads(settings.read_text())
        down['env']['OTEL_EXPORTER_OTLP_LOGS_ENDPOINT'] = down['env']['OTEL_EXPORTER_OTLP_LOGS_ENDPOINT'].replace(
            str(args.port), str(args.port - 1))
        (root / 'settings-down.json').write_text(json.dumps(down))
        cmd = [c if c != str(settings) else str(root / 'settings-down.json') for c in base] + ['--strict-mcp-config']
        child = owned(cmd, root / 'repo-unregistered', env, root / 'claude-receiver-down')
        report['cases']['receiver-down'] = {'exit': finish(child),
                                            'session': session_of(root / 'claude-receiver-down.jsonl')}

        if args.codex:
            otel = tomllib.loads(codex_toml)['otel']
            overrides = []
            for key, value in otel.items():
                overrides += ['-c', f'otel.{key}={json.dumps(value) if not isinstance(value, dict) else toml_inline(value)}']
            cmd = [args.codex, 'exec', '--ignore-user-config', '--skip-git-repo-check', '--json', *overrides,
                   'List the files in the current directory with ls and reply in one sentence.']
            child = owned(cmd, root / 'repo-unregistered', env, root / 'codex-unregistered')
            report['cases']['codex-unregistered'] = {'exit': finish(child)}
            report['codexVersion'] = subprocess.check_output([args.codex, '--version'], text=True).strip()

        time.sleep(8)  # exporter flush interval plus outbox drain
    finally:
        os.killpg(daemon.pid, signal.SIGTERM)
        daemon.wait(timeout=15)

    db = sqlite3.connect(store / 'data.db')
    db.row_factory = sqlite3.Row
    slugs = {r['id']: r['slug'] for r in db.execute('SELECT id, slug FROM projects')}
    rows = [dict(r) for r in db.execute(
        'SELECT harness, session_id, project_id, run_id, event_name, attributes_json FROM native_telemetry_events')]
    by_session = {}
    for r in rows:
        s = by_session.setdefault(r['session_id'], {'harness': r['harness'], 'events': 0, 'projects': set(),
                                                    'runs': set()})
        s['events'] += 1
        s['projects'].add(slugs.get(r['project_id']) if r['project_id'] else None)
        s['runs'].add(r['run_id'])
    leaks = [r['event_name'] for r in rows if any(k in json.loads(r['attributes_json'] or '{}') for k in CONTENT_KEYS)]
    pending = db.execute("SELECT count(*) FROM pending_jobs WHERE queue = 'native_telemetry'").fetchone()[0]
    report['sessions'] = {k: {**v, 'projects': sorted(map(str, v['projects'])), 'runs': len(v['runs'])}
                          for k, v in by_session.items()}
    report['contentKeyHits'] = leaks
    report['nativeTelemetryQueued'] = pending

    checks = {}
    for name, expected in (('repo-a', 'live-repo-a'), ('repo-b', 'live-repo-b'), ('repo-unregistered', 'None')):
        sid = report['cases'][name]['session']
        got = report['sessions'].get(sid)
        checks[f'{name} exit 0'] = report['cases'][name]['exit'] == 0
        checks[f'{name} events received'] = bool(got and got['events'] > 0)
        checks[f'{name} attributed to {expected} only'] = bool(got and got['projects'] == [expected])
    checks['receiver down: session still exits 0'] = report['cases']['receiver-down']['exit'] == 0
    checks['no content attributes stored'] = not leaks
    if args.codex:
        codex_sessions = [v for v in report['sessions'].values() if v['harness'] == 'codex']
        checks['codex exit 0'] = report['cases']['codex-unregistered']['exit'] == 0
        checks['codex events received, unattributed'] = bool(codex_sessions) and all(
            v['projects'] == ['None'] for v in codex_sessions)
    report['checks'] = checks
    (root / 'report.json').write_text(json.dumps(report, indent=2))
    print(json.dumps(report, indent=2))
    sys.exit(0 if all(checks.values()) else 1)


def toml_inline(value):
    parts = []
    for k, v in value.items():
        key = json.dumps(k) if not k.replace('_', '').replace('-', '').isalnum() or '-' in k else k
        parts.append(f'{key} = {toml_inline(v) if isinstance(v, dict) else json.dumps(v)}')
    return '{ ' + ', '.join(parts) + ' }'


if __name__ == '__main__':
    main()
