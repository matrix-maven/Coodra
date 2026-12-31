#!/usr/bin/env python3
"""COOD-134 live acceptance: a real Codex CLI session gets a Coodra checkpoint request at Stop and covers it.

Isolated: scratch Coodra store and generated plugin (setup.ts); the repo opts in with checkpoint.stop=request.
Codex uses the user's existing sign-in (CODEX_HOME auth), but --ignore-user-config (no config.toml), --ephemeral
(no saved session), and hooks + MCP server passed as `-c` overrides, so nothing is registered or trusted in
~/.codex. --dangerously-bypass-hook-trust is required because Codex skips unreviewed hooks; every hook it runs
is the one this repository generates. Hooks reach Coodra through the generated hook-runner's stdio path (no
daemon). See README.md.
"""
import argparse
import hashlib
import json
import os
import pathlib
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import time

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1] / 'telemetry-default-install'))
from run import finish  # noqa: E402

REPO = pathlib.Path(__file__).resolve().parents[3]
PROMPT = ('Use ONLY the apply_patch tool for file changes, never the shell. Create notes.txt containing exactly: '
          'codex checkpoint demo. Then reply in one short sentence.')


def toml(value):
    if isinstance(value, bool):
        return 'true' if value else 'false'
    if isinstance(value, (int, float)):
        return str(value)
    if isinstance(value, str):
        return json.dumps(value)
    if isinstance(value, list):
        return '[' + ','.join(toml(v) for v in value) + ']'
    return '{' + ','.join(f'{json.dumps(k)}={toml(v)}' for k, v in value.items()) + '}'


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest() if path.exists() else None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--codex', required=True)
    ap.add_argument('--root')
    args = ap.parse_args()

    real_codex = pathlib.Path(os.environ.get('CODEX_HOME', pathlib.Path.home() / '.codex'))
    before = {name: digest(real_codex / name) for name in ('config.toml', 'hooks.json')}
    root = pathlib.Path(tempfile.mkdtemp(prefix='cood-134-', dir=args.root))
    print(f'scratch: {root}', flush=True)
    repo = root / 'repo'
    (repo / '.coodra').mkdir(parents=True)
    subprocess.run(['git', 'init', '-q', str(repo)], check=True)
    (repo / '.coodra' / 'config.json').write_text(json.dumps({
        'projectSlug': 'codex-live', 'checkpoint': {'stop': 'request'},
        # Codex's workspace-write sandbox keeps .git read-only, so a branch-first policy stops the agent before it
        # edits anything (observed). The manual profile removes branch/commit duties from this scratch repo.
        'workflowPolicy': {'profile': 'manual', 'requireBranch': False, 'requireCommit': False, 'requireTests': False},
    }))
    out = subprocess.check_output([shutil.which('node'), str(REPO / 'packages/cli/node_modules/tsx/dist/cli.mjs'),
                                   str(pathlib.Path(__file__).with_name('setup.ts')), str(root)], cwd=REPO, text=True)
    paths = json.loads(out)
    plugin_root = paths['pluginRoot']
    hooks = json.loads(pathlib.Path(paths['hooksPath']).read_text())['hooks']
    mcp = json.loads(pathlib.Path(paths['mcpPath']).read_text())['mcpServers']['coodra']
    # Codex asks before every MCP tool call; with approval_policy=never that becomes a refusal (observed). Pre-approve
    # only the Coodra server for this run, as the Claude harness does with --allowedTools mcp__coodra__*.
    mcp['default_tools_approval_mode'] = 'approve'

    overrides = ['-c', 'approval_policy="never"', '-c', 'model_reasoning_effort="low"',
                 '-c', f'mcp_servers.coodra={toml(mcp)}']
    for event, groups in hooks.items():
        for group in groups:
            for hook in group['hooks']:
                hook['command'] = hook['command'].replace('$PLUGIN_ROOT', plugin_root)
        overrides += ['-c', f'hooks.{event}={toml(groups)}']
    env = {k: v for k, v in os.environ.items() if not k.startswith('OTEL_')}
    env.update(COODRA_HOME=str(root / 'coodra'), PLUGIN_ROOT=plugin_root)
    cmd = [args.codex, 'exec', '--ignore-user-config', '--ephemeral', '--dangerously-bypass-hook-trust',
           '-s', 'workspace-write', '--json', *overrides, PROMPT]
    (root / 'codex-cmd.json').write_text(json.dumps(cmd))
    report = {'codex': subprocess.check_output([args.codex, '--version'], text=True).strip()}
    # stdin must be closed: `codex exec` appends piped stdin to the prompt and waits for EOF.
    child = subprocess.Popen(cmd, cwd=repo, env=env, stdin=subprocess.DEVNULL, stdout=open(root / 'codex.jsonl', 'w'),
                             stderr=open(root / 'codex.err', 'w'), start_new_session=True)
    report['exit'] = finish(child, 600)

    warnings = []
    # SessionEnd finalization runs in a detached worker after Codex exits; give it a moment to land.
    time.sleep(5)
    items = []
    for line in open(root / 'codex.jsonl'):
        try:
            d = json.loads(line)
        except ValueError:
            continue
        if d.get('type') == 'item.completed' and d['item'].get('type') == 'error':
            warnings.append(d['item'].get('message', ''))
        if d.get('type') == 'item.completed' and d['item'].get('type') in ('mcp_tool_call', 'file_change'):
            it = d['item']
            items.append({'type': it['type'], 'tool': it.get('tool'), 'status': it.get('status'),
                          'paths': [c.get('path', '').split('/')[-1] for c in it.get('changes', [])]})
    report['codexItems'] = items
    report['codexWarnings'] = warnings

    db = sqlite3.connect(root / 'coodra' / 'data.db')
    db.row_factory = sqlite3.Row
    runs = [dict(r) for r in db.execute(
        "SELECT id, agent_type, session_id, status, ended_at FROM runs WHERE agent_type = 'codex'")]
    snaps = [dict(r) for r in db.execute(
        'SELECT id, status, attempts, context_pack_id, evidence_json, source_run_id FROM checkpoint_snapshots')]
    covered = [s for s in snaps if s['status'] == 'covered']
    pack = db.execute('SELECT id, source, meta FROM context_packs WHERE id = ?',
                      (covered[0]['context_pack_id'],)).fetchone() if covered else None
    evidence = [(e['tool'], e['execution']) for s in covered for e in json.loads(s['evidence_json'])]
    report['local'] = {'runs': runs, 'snapshots': [{k: v for k, v in s.items() if k != 'evidence_json'} for s in snaps],
                       'coveredEvidence': evidence, 'pack': dict(pack) if pack else None}
    after = {name: digest(real_codex / name) for name in ('config.toml', 'hooks.json')}
    checks = {
        'codex exit 0': report['exit'] == 0,
        'codex wrote notes.txt through apply_patch': any(i['type'] == 'file_change' and 'notes.txt' in i['paths']
                                                         for i in items) and (repo / 'notes.txt').exists(),
        'one Codex Run captured through the hooks': len(runs) == 1,
        'a checkpoint was covered': bool(covered),
        'covered evidence includes a succeeded apply_patch': ('apply_patch', 'succeeded') in evidence,
        'cited pack carries the checkpoint manifest': bool(pack) and json.loads(pack['meta'] or '{}').get(
            'checkpoint', {}).get('snapshotId') == covered[0]['id'],
        'Codex made the checkpoint MCP calls': {'checkpoint_snapshot', 'save_context_pack'} <= {
            i['tool'] for i in items if i['type'] == 'mcp_tool_call' and i['status'] == 'completed'},
        'real ~/.codex config.toml and hooks.json unchanged': before == after,
        'SessionEnd finalized the Run (detached worker)': bool(runs) and runs[0]['status'] == 'completed'
        and runs[0]['ended_at'] is not None,
        'Codex reported no hook timeout clamp': not any('clamping' in w for w in warnings),
    }
    report['checks'] = checks
    (root / 'report.json').write_text(json.dumps(report, indent=2, default=str))
    print(json.dumps({'checks': checks, 'codexItems': items, 'local': report['local']}, indent=2, default=str))
    sys.exit(0 if all(checks.values()) else 1)


if __name__ == '__main__':
    main()
