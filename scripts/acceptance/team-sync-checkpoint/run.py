#!/usr/bin/env python3
"""COOD-133 runtime demonstration: a real Claude Code checkpoint in team mode reaches Postgres through the
real sync daemon, verified by Postgres readback (not HTTP success).

Isolated: scratch store, user home and mirrors; a dedicated Postgres database you supply (--pg-admin-url
points at a server where the script may create and drop one database). Team identity is NOT exercised: the
isolated store has no Clerk session, so the identity check passes with no actor. See README.md.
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
from run import finish, owned, session_of  # noqa: E402

REPO = pathlib.Path(__file__).resolve().parents[3]


def psql(admin_url, db, sql):
    script = ("const postgres = (await import(process.argv[1])).default;"
              "const sql = postgres(process.argv[2], { max: 1 });"
              "try { const r = await sql.unsafe(process.argv[3]); console.log(JSON.stringify(r)); } finally { await sql.end(); }")
    url = admin_url.rsplit('/', 1)[0] + '/' + db
    pg_module = REPO / 'packages/db/node_modules/postgres/src/index.js'
    out = subprocess.check_output([shutil.which('node'), '--input-type=module', '-e', script, str(pg_module), url, sql],
                                  text=True)
    return json.loads(out)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--claude', required=True)
    ap.add_argument('--pg-admin-url', required=True, help='e.g. postgres://user:pass@127.0.0.1:55432/postgres')
    ap.add_argument('--model', default='claude-sonnet-5-5')
    ap.add_argument('--root')
    args = ap.parse_args()

    root = pathlib.Path(tempfile.mkdtemp(prefix='cood-133-', dir=args.root))
    print(f'scratch: {root}', flush=True)
    dbname = f'coodra_demo_{uuid.uuid4().hex[:8]}'
    psql(args.pg_admin_url, 'postgres', f'CREATE DATABASE {dbname}')
    cloud_url = args.pg_admin_url.rsplit('/', 1)[0] + '/' + dbname
    migrate = ("const db = await import(process.argv[1]);"
               "const h = db.createPostgresDb({ databaseUrl: process.argv[2] });"
               "await h.raw.unsafe('CREATE EXTENSION IF NOT EXISTS vector');"
               "await db.migratePostgres(h.db); await db.ensureGlobalProject(h); await h.close();")
    subprocess.run([shutil.which('node'), '--input-type=module', '-e', migrate, str(REPO / 'packages/db/dist/index.js'),
                    cloud_url], check=True)

    for name in ('repo-a', 'repo-b', 'repo-unregistered'):
        (root / name).mkdir(parents=True, exist_ok=True)
        subprocess.run(['git', 'init', '-q', str(root / name)], check=True)
    subprocess.run([shutil.which('node'), str(REPO / 'packages/cli/node_modules/tsx/dist/cli.mjs'),
                    str(REPO / 'scripts/acceptance/telemetry-default-install/setup.ts'), str(root), '3195'],
                   check=True, cwd=REPO, stdout=open(root / 'install.json', 'w'))
    repo = root / 'repo-a'
    (repo / '.coodra' / 'config.json').write_text(json.dumps({'projectSlug': 'team-demo', 'checkpoint': {'stop': 'request'}}))
    store = root / 'coodra'
    # Team mode never auto-registers a project: register it under a team org, as a synced team project would be.
    db = sqlite3.connect(store / 'data.db')
    db.execute("INSERT INTO projects (id, slug, org_id, name, cwd) VALUES (?, 'team-demo', 'org_demo', 'team-demo', ?)",
               (str(uuid.uuid4()), str(repo)))
    db.commit()
    mcp = json.loads((root / 'mcp.json').read_text())
    mcp['mcpServers']['coodra']['env']['COODRA_MODE'] = 'team'
    # Team mode requires Clerk keys at boot; the documented local-development sentinel keeps this a no-identity demo.
    mcp['mcpServers']['coodra']['env']['CLERK_SECRET_KEY'] = 'sk_test_replace_me'
    (root / 'mcp.json').write_text(json.dumps(mcp))

    env = {k: v for k, v in os.environ.items() if not (k.startswith('OTEL_') or k == 'CLAUDE_CODE_ENABLE_TELEMETRY')}
    cmd = [args.claude, '-p', 'Create notes.txt containing exactly: team sync demo. Then reply in one short sentence.',
           '--model', args.model, '--setting-sources', 'project', '--permission-mode', 'acceptEdits',
           '--output-format', 'stream-json', '--verbose', '--include-hook-events', '--max-budget-usd', '1',
           '--strict-mcp-config', '--mcp-config', str(root / 'mcp.json'), '--allowedTools', 'mcp__coodra__*']
    report = {'claude': subprocess.check_output([args.claude, '--version'], text=True).strip(), 'model': args.model}
    report['session'] = {'exit': finish(owned(cmd, repo, env, root / 'claude')), 'id': session_of(root / 'claude.jsonl')}

    local = sqlite3.connect(store / 'data.db')
    local.row_factory = sqlite3.Row
    snaps = [dict(r) for r in local.execute('SELECT id, status, evidence_digest, context_pack_id FROM checkpoint_snapshots')]
    queued = local.execute("SELECT count(*) FROM pending_jobs WHERE queue = 'sync_to_cloud'").fetchone()[0]
    report['local'] = {'snapshots': snaps, 'syncJobsQueued': queued}

    daemon_env = {k: v for k, v in os.environ.items() if k in ('PATH', 'HOME', 'TMPDIR', 'LANG')}
    daemon_env.update(DATABASE_URL=cloud_url, COODRA_HOME=str(store), COODRA_MODE='team', COODRA_SYNC_TICK_MS='500',
                      COODRA_LOG_DESTINATION='stderr', COODRA_MIGRATIONS_DIR=str(REPO / 'packages/db/drizzle'))
    sync = subprocess.Popen([shutil.which('node'), str(REPO / 'apps/sync-daemon/dist/index.js')], env=daemon_env,
                            stdout=open(root / 'sync.log', 'w'), stderr=subprocess.STDOUT, start_new_session=True)
    try:
        deadline = time.time() + 60
        while time.time() < deadline:
            left = local.execute("SELECT count(*) FROM pending_jobs WHERE queue = 'sync_to_cloud' AND status != 'dead'").fetchone()[0]
            if left == 0:
                break
            time.sleep(1)
    finally:
        os.killpg(sync.pid, signal.SIGTERM)
        sync.wait(timeout=15)
    dead = local.execute("SELECT count(*) FROM pending_jobs WHERE queue = 'sync_to_cloud' AND status = 'dead'").fetchone()[0]
    remaining = local.execute("SELECT count(*) FROM pending_jobs WHERE queue = 'sync_to_cloud'").fetchone()[0]

    cloud_snaps = psql(args.pg_admin_url, dbname, 'SELECT id, status, evidence_digest, context_pack_id FROM checkpoint_snapshots')
    covered = [s for s in snaps if s['status'] == 'covered']
    cloud_pack = psql(args.pg_admin_url, dbname,
                      f"SELECT id, meta FROM context_packs WHERE id = '{covered[0]['context_pack_id']}'") if covered else []
    report['cloud'] = {'snapshots': cloud_snaps, 'pack': cloud_pack, 'syncJobsRemaining': remaining, 'dead': dead}
    checks = {
        'local: a covered checkpoint exists': bool(covered),
        'local: sync jobs were enqueued in team mode': queued > 0,
        'sync: queue drained with no dead letters': remaining == 0 and dead == 0,
        'cloud: snapshots match local id/status/digest': sorted((s['id'], s['status'], s['evidence_digest']) for s in snaps)
        == sorted((s['id'], s['status'], s['evidence_digest']) for s in cloud_snaps),
        'cloud: cited pack carries the same checkpoint manifest': bool(cloud_pack) and json.loads(
            cloud_pack[0]['meta'] or '{}').get('checkpoint', {}).get('snapshotId') == covered[0]['id'],
    }
    report['checks'] = checks
    report['postgresDatabase'] = dbname
    (root / 'report.json').write_text(json.dumps(report, indent=2, default=str))
    print(json.dumps({'checks': checks, 'local': report['local'], 'cloudSnapshots': cloud_snaps}, indent=2, default=str))
    sys.exit(0 if all(checks.values()) else 1)


if __name__ == '__main__':
    main()
