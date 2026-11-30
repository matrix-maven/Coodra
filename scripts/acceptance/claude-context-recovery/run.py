"""Pinned native-host fault injection; localhost scripted responses, no model calls/auth."""
import argparse
import gzip
import http.server
import json
import os
import pathlib
import shutil
import sqlite3
import subprocess
import tempfile
import threading
import time
import uuid

REPO = pathlib.Path(__file__).resolve().parents[3]
PIN = '2.1.330'


def store_state(root):
    path = root / 'store/data.db'
    if not path.exists():
        return {}
    with sqlite3.connect(path) as db:
        db.row_factory = sqlite3.Row
        return {
            'runs': [dict(row) for row in db.execute('select id, session_id, compaction_nudged_at from runs')],
            'snapshots': [dict(row) for row in db.execute(
                'select id,status,attempts,source_run_id,context_pack_id,omissions_json from checkpoint_snapshots')],
            'packs': [dict(row) for row in db.execute('select id,source from context_packs')],
            'queue': [dict(row) for row in db.execute('select queue,status,count(*) n from pending_jobs group by queue,status')],
            'decisions': db.execute('select count(*) from decisions').fetchone()[0],
            'events': [dict(row) for row in db.execute('select tool_name,phase,count(*) n from run_events group by tool_name,phase')],
        }


def run_case(args):
    root = pathlib.Path(tempfile.mkdtemp(prefix='coodra-context-recovery-')).resolve()
    (root / 'project/.claude').mkdir(parents=True)
    (root / 'project/.coodra').mkdir()
    (root / 'project/.coodra/config.json').write_text(json.dumps({
        'version': 1, 'projectSlug': 'context-recovery', 'mode': 'solo',
        'checkpoint': {'stop': args.checkpoint},
    }))
    (root / 'project/ballast.txt').write_text('Synthetic context recovery history. No secret or external content.\n' * 1800)
    subprocess.run(['git', 'init', '-q', str(root / 'project')], check=True)
    subprocess.run([shutil.which('node'), str(REPO / 'packages/cli/node_modules/tsx/dist/cli.mjs'),
                    str(pathlib.Path(__file__).with_name('setup.ts')), str(root)], check=True, cwd=REPO)
    session = str(uuid.uuid4())
    state = {'mainRequests': 0, 'errorInjected': False, 'summaryRequests': 0}
    receipts = []

    class Handler(http.server.BaseHTTPRequestHandler):
        protocol_version = 'HTTP/1.1'

        def log_message(self, *_):
            pass

        def send_json(self, status, value):
            body = json.dumps(value).encode()
            self.send_response(status)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_POST(self):
            body = self.rfile.read(int(self.headers.get('Content-Length', 0)))
            if self.headers.get('Content-Encoding') == 'gzip':
                body = gzip.decompress(body)
            data = json.loads(body)
            if 'count_tokens' in self.path:
                self.send_json(200, {'input_tokens': 10000})
                return
            # Classify by independently recorded native hook boundaries, not a guessed prompt string.
            hooks = [json.loads(line) for line in (root / 'hooks.jsonl').read_text().splitlines()]
            compact = [event for event in hooks if event['hook_event_name'] in ('PreCompact', 'PostCompact')]
            summary = bool(compact and compact[-1]['hook_event_name'] == 'PreCompact')
            receipt = {'at': time.time(), 'path': self.path, 'messageCount': len(data.get('messages', [])),
                       'summary': summary, 'stream': data.get('stream', False), 'toolCount': len(data.get('tools', [])),
                       'recoveryNoteReceived': 'Interrupted checkpoint capture (Coodra)' in json.dumps(data.get('messages', []))}
            receipts.append(receipt)
            if state['errorInjected'] and summary:
                state['summaryRequests'] += 1
                receipt['action'] = 'scripted_summary'
                if not (root / 'at-compaction.json').exists():
                    (root / 'at-compaction.json').write_text(json.dumps(store_state(root), indent=2))
                content = [{'type': 'text', 'text': 'Synthetic summary: fixture Write succeeded; a fixture Decision exists. '
                            'Checkpoint coverage is unconfirmed. No model inference or endorsement occurred.'}]
            else:
                state['mainRequests'] += 1
                number = state['mainRequests']
                if number == 1:
                    content = self.tool('get_run_id', {'projectSlug': 'context-recovery', 'cwd': str(root / 'project'),
                                                      'agentSessionId': session, 'agentType': 'claude_code'})
                elif number == 2:
                    runs = store_state(root)['runs']
                    run_id = next(row['id'] for row in runs if row['session_id'] == session)
                    content = self.tool('record_decision', {'runId': run_id,
                        'description': 'Synthetic fixture choice, not user agreement.',
                        'rationale': 'Seed Decisions without a pack to exercise the retired compaction nudge.',
                        'alternatives': [], 'impact': [], 'confidence': 'low', 'reversible': True})
                elif number == 3:
                    content = self.tool('Write', {'file_path': str(root / 'project/proof.txt'), 'content': 'synthetic work\n'}, builtin=True)
                elif number == 4:
                    content = self.tool('Read', {'file_path': str(root / 'project/ballast.txt')}, builtin=True)
                elif number == 5:
                    state['errorInjected'] = True
                    receipt['action'] = 'injected_context_limit_400'
                    (root / 'before-error.json').write_text(json.dumps(store_state(root), indent=2))
                    self.send_json(400, {'type': 'error', 'error': {'type': 'invalid_request_error',
                        'message': 'prompt is too long: 1100000 tokens > 1000000 maximum'}})
                    return
                else:
                    content = [{'type': 'text', 'text': 'SYNTHETIC_DONE. Checkpoint remains unconfirmed; scripted control only.'}]
                receipt['action'] = content[0].get('name', 'scripted_final')
            stop = 'tool_use' if content[0]['type'] == 'tool_use' else 'end_turn'
            message = {'id': 'msg_fixture_' + uuid.uuid4().hex, 'type': 'message', 'role': 'assistant',
                       'model': data.get('model'), 'content': content, 'stop_reason': stop, 'stop_sequence': None,
                       'usage': {'input_tokens': 10000, 'output_tokens': 100}}
            if not data.get('stream'):
                self.send_json(200, message)
                return
            self.send_response(200)
            self.send_header('Content-Type', 'text/event-stream')
            self.send_header('Connection', 'close')
            self.end_headers()
            start = {**message, 'content': [], 'stop_reason': None}
            events = [('message_start', {'type': 'message_start', 'message': start})]
            for index, block in enumerate(content):
                empty = {**block, **({'input': {}} if block['type'] == 'tool_use' else {'text': ''})}
                events.append(('content_block_start', {'type': 'content_block_start', 'index': index, 'content_block': empty}))
                delta = {'type': 'input_json_delta', 'partial_json': json.dumps(block['input'])} if block['type'] == 'tool_use' else {'type': 'text_delta', 'text': block['text']}
                events.extend([('content_block_delta', {'type': 'content_block_delta', 'index': index, 'delta': delta}),
                               ('content_block_stop', {'type': 'content_block_stop', 'index': index})])
            events.extend([('message_delta', {'type': 'message_delta', 'delta': {'stop_reason': stop, 'stop_sequence': None},
                                             'usage': {'output_tokens': 100}}), ('message_stop', {'type': 'message_stop'})])
            for event, value in events:
                self.wfile.write(('event: ' + event + '\ndata: ' + json.dumps(value) + '\n\n').encode())
            self.wfile.flush()
            self.close_connection = True

        @staticmethod
        def tool(name, parameters, builtin=False):
            return [{'type': 'tool_use', 'id': 'toolu_fixture_' + uuid.uuid4().hex,
                     'name': name if builtin else 'mcp__coodra__' + name, 'input': parameters}]

    server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    # Allowlist environment: no real credentials, provider routing, telemetry exporters or user plugin settings.
    env = {key: os.environ[key] for key in ('PATH', 'TMPDIR', 'LANG', 'SYSTEMROOT') if key in os.environ}
    env.update({'HOME': str(root / 'home'), 'CLAUDE_CONFIG_DIR': str(root / 'claude-config'),
                'ANTHROPIC_API_KEY': 'synthetic-local-fixture-key',
                'ANTHROPIC_BASE_URL': 'http://127.0.0.1:' + str(server.server_port),
                'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC': '1', 'DISABLE_AUTOUPDATER': '1',
                'COODRA_HOME': str(root / 'store'), 'COODRA_CONTEXT_PACKS_ROOT': str(root / 'mirrors'),
                'COODRA_ACCEPTANCE_ROOT': str(root), 'COODRA_ACCEPTANCE_BLOCK': '1' if args.block else '0'})
    command = [args.claude, '-p', 'Synthetic local context-limit acceptance fixture. Execute only scripted fixture work.',
               '--model', 'claude-sonnet-5-5', '--effort', 'low', '--session-id', session,
               '--setting-sources', 'project', '--strict-mcp-config', '--mcp-config', str(root / 'mcp.json'),
               '--permission-mode', 'acceptEdits', '--allowedTools', 'Write', 'Read', 'mcp__coodra__*',
               '--output-format', 'stream-json', '--verbose', '--include-hook-events', '--max-budget-usd', '2']
    print(json.dumps({'scratch': str(root), 'sessionId': session}), flush=True)
    started = time.monotonic()
    try:
        with (root / 'native.jsonl').open('w') as stdout, (root / 'native.stderr').open('w') as stderr:
            child = subprocess.Popen(command, cwd=root / 'project', env=env, stdout=stdout, stderr=stderr,
                                     start_new_session=True)
            try:
                child.wait(timeout=90)
                timed_out = False
            except subprocess.TimeoutExpired:
                timed_out = True
                # Exact owned process group only; includes its stdio MCP/hook descendants.
                import signal
                os.killpg(child.pid, signal.SIGTERM)
                try:
                    child.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    os.killpg(child.pid, signal.SIGKILL)
                    child.wait(timeout=5)
    finally:
        server.shutdown()
        server.server_close()
    (root / 'api-receipts.json').write_text(json.dumps(receipts, indent=2))
    report = {'scope': 'Injected API error and scripted responses; native host execution, no model inference or natural provider error.',
              'version': PIN, 'configuredModel': 'claude-sonnet-5-5 (scripted; no inference)',
              'baseCommit': subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=REPO, text=True).strip(),
              'checkpoint': args.checkpoint, 'blockingControl': args.block,
              'sessionId': session, 'elapsedSeconds': round(time.monotonic() - started, 2),
              'timedOut': timed_out, 'exitCode': child.returncode, 'api': state, 'store': store_state(root)}
    hooks = [json.loads(line) for line in (root / 'hooks.jsonl').read_text().splitlines()]
    pre = [event for event in hooks if event['hook_event_name'] == 'PreCompact']
    post = [event for event in hooks if event['hook_event_name'] == 'PostCompact']
    before = json.loads((root / 'before-error.json').read_text()) if (root / 'before-error.json').exists() else {}
    frozen = json.loads((root / 'at-compaction.json').read_text()) if (root / 'at-compaction.json').exists() else {}
    checks = {
        'completedWithinBound': not timed_out,
        'seededDecisionWithoutPack': before.get('decisions') == 1 and before.get('packs') == [],
        'injectedErrorReachedNativeAutoPreCompact': bool(state['errorInjected'] and len(pre) == 1 and pre[0]['trigger'] == 'auto'),
        'noFalseCoverage': not report['store'].get('packs') and all(row['status'] != 'covered' for row in report['store'].get('snapshots', [])),
        'oldNudgeNotMarked': all(row['compaction_nudged_at'] is None for row in report['store'].get('runs', [])),
    }
    if args.block:
        checks['blockingControlFailedRequest'] = child.returncode != 0 and not post and state['summaryRequests'] == 0
    else:
        checks['nativeRecoveryCompleted'] = child.returncode == 0 and len(post) == 1 and state['summaryRequests'] > 0
        if args.checkpoint == 'request':
            checks['frozenBeforeSummaryWithoutRetrySpent'] = bool(frozen.get('snapshots')) and all(
                row['status'] == 'issued' and row['attempts'] == 0 for row in frozen.get('snapshots', []))
            checks['restoredNoteReachedNextMainRequest'] = any(
                row.get('recoveryNoteReceived') and not row['summary'] for row in receipts)
            checks['ignoredRequestsBoundedlyBypassed'] = bool(report['store'].get('snapshots')) and all(
                row['status'] == 'bypassed' for row in report['store']['snapshots']) and sum(
                row['attempts'] for row in report['store']['snapshots']) == 2
        else:
            checks['offDidNotRequestOrFreeze'] = report['store'].get('snapshots') == []
    report['checks'] = checks
    report['passed'] = all(checks.values())
    report['nativeHookOrder'] = [{key: event[key] for key in ('hook_event_name', 'trigger', 'source')}
                                 for event in hooks if event['hook_event_name'] in ('PreCompact', 'PostCompact', 'SessionStart', 'Stop')]
    (root / 'report.json').write_text(json.dumps(report, indent=2))
    print(json.dumps(report), flush=True)
    if not report['passed']:
        raise SystemExit(1)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--claude', required=True, help='Absolute path to Claude Code 2.1.330')
    parser.add_argument('--checkpoint', choices=['request', 'off'], default='request')
    parser.add_argument('--block', action='store_true', help='Test-only blocking control, never a product setting')
    args = parser.parse_args()
    version = subprocess.check_output([args.claude, '--version'], text=True).strip()
    if not version.startswith(PIN + ' '):
        raise SystemExit('Expected pinned Claude Code ' + PIN + ', got ' + version)
    run_case(args)
