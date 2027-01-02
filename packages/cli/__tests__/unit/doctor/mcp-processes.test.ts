import { type ChildProcess, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { summarizeMcpProcesses } from '../../../src/doctor/checks/41-mcp-process-build.js';
import { scanMcpProcesses } from '../../../src/lib/mcp-processes.js';

/** COOD-125 U1 — stale-process detection against real disposable processes. */

let root: string;
const children: ChildProcess[] = [];

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'mcp-processes-')));
});

afterEach(() => {
  for (const child of children.splice(0)) child.kill();
  rmSync(root, { recursive: true, force: true });
});

function install(name: string): string {
  const dir = join(root, name, 'runtime', 'mcp-server');
  mkdirSync(dir, { recursive: true });
  const entry = join(dir, 'index.js');
  writeFileSync(entry, 'setInterval(() => {}, 1000);\n');
  return entry;
}

function start(entry: string, args: string[] = []): number {
  const child = spawn(process.execPath, [entry, ...args], { stdio: 'ignore' });
  children.push(child);
  return child.pid as number;
}

/** Only the processes this test started; others on the machine are ignored. */
async function states(expectedEntry: string): Promise<Record<number, string>> {
  const mine = new Set(children.map((c) => c.pid));
  const scan = await scanMcpProcesses({ expectedEntry });
  return Object.fromEntries(
    scan.processes.filter((p) => mine.has(p.pid)).map((p) => [p.pid, `${p.state}/${p.transport}`]),
  );
}

/**
 * How long to wait after writing a build before a process must read as newer.
 * Linux derives start times from a boot time in whole seconds, so `ps` can put a
 * process up to about two seconds early, on top of the two-second window.
 */
const AFTER_WRITE_MS = 5000;

describe.skipIf(process.platform === 'win32')('MCP process build state', () => {
  it('reports a process as stale once its build is replaced, and the restarted one as current', async () => {
    const entry = install('one');
    const other = install('two');
    await sleep(AFTER_WRITE_MS);
    const old = start(entry, ['--transport', 'stdio']);
    const elsewhere = start(other);
    await sleep(500);
    expect(await states(entry)).toEqual({ [old]: 'current/stdio', [elsewhere]: 'unknown/http' });

    await sleep(2500);
    writeFileSync(entry, 'setInterval(() => {}, 1000); // upgraded\n');
    await sleep(AFTER_WRITE_MS);
    const fresh = start(entry, ['--transport', 'stdio']);
    await sleep(500);
    expect(await states(entry)).toEqual({
      [old]: 'stale/stdio',
      [elsewhere]: 'unknown/http',
      [fresh]: 'current/stdio',
    });
  }, 30_000);
});

describe('parsing and reporting', () => {
  const line = (command: string, uid = 501) => `  42 ${uid} Fri Jan  1 09:00:00 2021 ${command}`;
  const scan = (output: string) =>
    scanMcpProcesses({ platform: 'darwin', uid: 501, listProcesses: async () => output });

  it('ignores other users, other programs and editors that mention the file', async () => {
    const output = [
      line('node /x/runtime/mcp-server/index.js', 502),
      line('vim /x/runtime/mcp-server/index.js'),
      line('node /x/runtime/sync-daemon/index.js'),
      'garbage',
    ].join('\n');
    expect((await scan(output)).processes).toEqual([]);
  });

  it('treats a removed build as stale', async () => {
    const { processes } = await scan(line('/usr/local/bin/node /gone/runtime/mcp-server/index.js --transport stdio'));
    expect(processes).toMatchObject([{ pid: 42, state: 'stale' }]);
    expect(summarizeMcpProcesses(true, processes)).toMatchObject({ status: 'yellow' });
  });

  it('says unverified, with restart steps, where processes cannot be listed', async () => {
    const result = await scanMcpProcesses({ platform: 'win32' });
    expect(result.supported).toBe(false);
    const report = summarizeMcpProcesses(false, []);
    expect(report.detail).toContain('unverified');
    expect(report.remediation).toContain('quit and reopen');
  });
});
