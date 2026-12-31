import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { type ExecaLike, TaskSchedulerDaemonManager } from '../../../src/lib/daemon/task-scheduler.js';
import type { DaemonUnit } from '../../../src/lib/daemon/types.js';

describe('TaskSchedulerDaemonManager', () => {
  let coodraHome: string;
  let calls: Array<{ file: string; args: readonly string[] }>;

  beforeEach(async () => {
    coodraHome = await mkdtemp(join(tmpdir(), 'coodra-task-scheduler-'));
    calls = [];
  });

  function fakeRun(stdout = ''): ExecaLike {
    return vi.fn(async (file, args) => {
      calls.push({ file, args });
      return { exitCode: 0, stdout } as Awaited<ReturnType<ExecaLike>>;
    }) as unknown as ExecaLike;
  }

  function unit(overrides: Partial<DaemonUnit> = {}): DaemonUnit {
    return {
      name: 'web',
      command: 'C:\\Program Files\\nodejs\\node.exe',
      args: ['C:\\Users\\alice\\.coodra\\runtime\\web\\server.js'],
      env: { COODRA_HOME: 'C:\\Users\\alice\\.coodra', DATABASE_URL: 'postgres://x:y@h/db%40safe' },
      workingDir: 'C:\\Users\\alice\\project',
      stdoutPath: 'C:\\Users\\alice\\.coodra\\logs\\web.log',
      stderrPath: 'C:\\Users\\alice\\.coodra\\logs\\web.log',
      ...overrides,
    };
  }

  it('creates an ONLOGON scheduled task backed by a Coodra PowerShell launcher', async () => {
    const manager = new TaskSchedulerDaemonManager({ coodraHome, execa: fakeRun() });

    await manager.install(unit());

    const definitionPath = join(coodraHome, 'tasks', 'web.xml');
    expect(calls).toEqual([
      { file: 'schtasks.exe', args: ['/Create', '/TN', '\\Coodra\\web', '/XML', definitionPath, '/F'] },
    ]);
    const definition = await readFile(definitionPath, 'utf16le');
    expect(definition.charCodeAt(0)).toBe(0xfeff);
    expect(definition).toContain('<LogonTrigger>');
    expect(definition).toContain('<DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>');
    expect(definition).toContain('<StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>');
    expect(definition).toContain('<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>');
    expect(definition).toContain('<RunLevel>LeastPrivilege</RunLevel>');
    expect(definition).toContain(`-File &quot;${join(coodraHome, 'tasks', 'web.ps1')}&quot;`);
    const launcher = await readFile(join(coodraHome, 'tasks', 'web.ps1'), 'utf8');
    expect(launcher).toContain("$env:COODRA_HOME = 'C:\\Users\\alice\\.coodra'");
    expect(launcher).toContain("$env:DATABASE_URL = 'postgres://x:y@h/db%40safe'");
    expect(launcher).toContain("& 'C:\\Program Files\\nodejs\\node.exe'");
  });

  it('quotes env values and preserves non-path args verbatim', async () => {
    const manager = new TaskSchedulerDaemonManager({ coodraHome, execa: fakeRun() });

    await manager.install(
      unit({
        args: ['C:\\Users\\alice\\.coodra\\runtime\\web\\server.js', '--origin=https://example.com/api/v1'],
        env: {
          COODRA_HOME: 'C:\\Users\\alice\\.coodra',
          DATABASE_URL: 'postgres://user:p"ss@host/db%40safe',
          QUOTED_VALUE: "a'b",
        },
      }),
    );

    const launcher = await readFile(join(coodraHome, 'tasks', 'web.ps1'), 'utf8');
    expect(launcher).toContain("$env:DATABASE_URL = 'postgres://user:p\"ss@host/db%40safe'");
    expect(launcher).toContain("$env:QUOTED_VALUE = 'a''b'");
    expect(launcher).toContain("'--origin=https://example.com/api/v1'");
    expect(launcher).not.toContain('https:\\\\example.com\\\\api\\\\v1');
  });

  it('writes a shared log through one merged stream, so PowerShell opens the file once', async () => {
    const manager = new TaskSchedulerDaemonManager({ coodraHome, execa: fakeRun() });

    await manager.install(unit());

    const launcher = await readFile(join(coodraHome, 'tasks', 'web.ps1'), 'utf8');
    expect(launcher.match(/web\.log/g)).toHaveLength(1);
    expect(launcher).toContain('2>&1 | ForEach-Object');
    expect(launcher).toContain("$ErrorActionPreference = 'Continue'");
  });

  it('kills the launcher process tree before ending the task', async () => {
    const manager = new TaskSchedulerDaemonManager({ coodraHome, execa: fakeRun() });

    await manager.stop('web');

    expect(calls.map((c) => c.file)).toEqual(['powershell.exe', 'schtasks.exe']);
    expect(calls[0]?.args.at(-1)).toContain('taskkill.exe /PID $_.ProcessId /T /F');
    expect(calls[1]?.args).toEqual(['/End', '/TN', '\\Coodra\\web']);
  });

  it('reports a task that Windows refuses to create', async () => {
    const refused = vi.fn(async () => ({ exitCode: 1, stderr: 'ERROR: Access is denied.' })) as unknown as ExecaLike;
    const manager = new TaskSchedulerDaemonManager({ coodraHome, execa: refused });

    await expect(manager.install(unit())).rejects.toThrow('could not create the task: ERROR: Access is denied.');
  });

  it('maps running and ready task states to daemon status', async () => {
    const running = new TaskSchedulerDaemonManager({ coodraHome, execa: fakeRun('Status: Running\r\n') });
    await expect(running.status('web')).resolves.toEqual({ name: 'web', state: 'running' });

    const ready = new TaskSchedulerDaemonManager({ coodraHome, execa: fakeRun('Status: Ready\r\n') });
    await expect(ready.status('web')).resolves.toEqual({ name: 'web', state: 'stopped', detail: 'ready' });
  });
});
