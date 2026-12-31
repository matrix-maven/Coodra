import { mkdir, readdir, unlink, writeFile } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { type Options as ExecaOptions, execa, type ResultPromise } from 'execa';
import type { DaemonManager, DaemonStatus, DaemonUnit } from './types.js';

const TASK_FOLDER = '\\Coodra';

const KILL_LAUNCHER_TREE = [
  `Get-CimInstance Win32_Process -Filter "Name = 'powershell.exe'"`,
  'Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -and $_.CommandLine.Contains($env:COODRA_LAUNCHER) }',
  'ForEach-Object { taskkill.exe /PID $_.ProcessId /T /F }',
].join(' | ');

type ExecaLike = (file: string, args: readonly string[], options?: ExecaOptions) => ResultPromise<ExecaOptions>;

export interface TaskSchedulerManagerOptions {
  readonly coodraHome: string;
  readonly execa?: ExecaLike;
}

export type { ExecaLike };

/**
 * Windows Task Scheduler manager. It writes one launcher `.ps1` per Coodra
 * service under `~/.coodra/tasks/`, then registers `\Coodra\<name>` to run
 * at user logon and uses `schtasks /Run|/End|/Query` for lifecycle.
 */
export class TaskSchedulerDaemonManager implements DaemonManager {
  readonly kind = 'task-scheduler' as const;
  private readonly tasksDir: string;
  private readonly run: ExecaLike;

  constructor(options: TaskSchedulerManagerOptions) {
    this.tasksDir = join(options.coodraHome, 'tasks');
    this.run = options.execa ?? (execa as unknown as ExecaLike);
  }

  async isAvailable(): Promise<boolean> {
    try {
      const result = await this.run('schtasks.exe', ['/Query', '/?'], { reject: false, timeout: 1500 });
      return ((result as { exitCode?: number }).exitCode ?? 1) === 0;
    } catch {
      return false;
    }
  }

  async install(unit: DaemonUnit): Promise<void> {
    await mkdir(this.tasksDir, { recursive: true });
    const launcherPath = this.launcherPath(unit.name);
    await writeFile(launcherPath, renderLauncher(unit), 'utf8');
    // The task is defined in XML because `/SC ONLOGON` cannot change Windows' defaults (no start
    // on battery, stop on switching to battery, end after 72 hours) and registers a logon trigger
    // for every user rather than this one.
    const definitionPath = join(this.tasksDir, `${unit.name}.xml`);
    await writeFile(definitionPath, `\uFEFF${renderTaskDefinition(launcherPath, currentUser())}`, 'utf16le');
    await this.schtasks('create', ['/Create', '/TN', this.taskName(unit.name), '/XML', definitionPath, '/F']);
  }

  async uninstall(unitName: string): Promise<void> {
    await this.stop(unitName);
    await this.run('schtasks.exe', ['/Delete', '/TN', this.taskName(unitName), '/F'], { reject: false, timeout: 5000 });
    for (const path of [this.launcherPath(unitName), join(this.tasksDir, `${unitName}.xml`)]) {
      try {
        await unlink(path);
      } catch {
        /* ignore */
      }
    }
  }

  async start(unitName: string): Promise<void> {
    await this.stop(unitName);
    await this.schtasks('run', ['/Run', '/TN', this.taskName(unitName)]);
  }

  async stop(unitName: string): Promise<void> {
    // `/End` kills only the launcher's PowerShell and leaves the daemon running, so the
    // whole tree goes first, while the daemon can still be found through its parent. The
    // launcher path is per Coodra home, and travels by env so this query cannot match itself.
    await this.run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', KILL_LAUNCHER_TREE], {
      reject: false,
      timeout: 20_000,
      env: { COODRA_LAUNCHER: this.launcherPath(unitName) },
    });
    await this.run('schtasks.exe', ['/End', '/TN', this.taskName(unitName)], { reject: false, timeout: 5000 });
  }

  async status(unitName: string): Promise<DaemonStatus> {
    const result = await this.run('schtasks.exe', ['/Query', '/TN', this.taskName(unitName), '/FO', 'LIST', '/V'], {
      reject: false,
      timeout: 5000,
    });
    const exitCode = (result as { exitCode?: number }).exitCode ?? 1;
    if (exitCode !== 0) return { name: unitName, state: 'stopped' };
    const out = String((result as { stdout?: unknown }).stdout ?? '');
    const status = /^Status:\s*(.+)$/im.exec(out)?.[1]?.trim().toLowerCase();
    if (status === 'running') return { name: unitName, state: 'running' };
    if (status === 'ready' || status === 'queued' || status === 'disabled') {
      return { name: unitName, state: 'stopped', detail: status };
    }
    return { name: unitName, state: 'unknown', detail: status ?? out.slice(0, 200) };
  }

  async list(): Promise<DaemonStatus[]> {
    let entries: string[];
    try {
      entries = await readdir(this.tasksDir);
    } catch {
      return [];
    }
    const names = entries.filter((e) => e.endsWith('.ps1')).map((e) => e.replace(/\.ps1$/, ''));
    return Promise.all(names.map((name) => this.status(name)));
  }

  /** Run a schtasks call whose failure means the daemon will not run, so it must be reported. */
  private async schtasks(action: string, args: readonly string[]): Promise<void> {
    const result = (await this.run('schtasks.exe', args, { reject: false, timeout: 15_000 })) as {
      exitCode?: number;
      stderr?: unknown;
    };
    if (result.exitCode !== 0) {
      const reason = String(result.stderr ?? '').trim() || `exit code ${result.exitCode ?? 'unknown'}`;
      throw new Error(`Task Scheduler could not ${action} the task: ${reason}`);
    }
  }

  private taskName(unitName: string): string {
    return `${TASK_FOLDER}\\${unitName}`;
  }

  private launcherPath(unitName: string): string {
    return join(this.tasksDir, `${unitName}.ps1`);
  }
}

function renderLauncher(unit: DaemonUnit): string {
  const lines = ["$ErrorActionPreference = 'Stop'"];
  for (const [key, value] of Object.entries(unit.env)) {
    lines.push(`$env:${key} = ${quotePowerShellLiteral(value)}`);
  }
  if (unit.workingDir !== undefined) lines.push(`Set-Location -LiteralPath ${quotePowerShellLiteral(unit.workingDir)}`);

  const command = ['&', quotePowerShellLiteral(unit.command), ...unit.args.map(quotePowerShellLiteral)].join(' ');
  // Windows PowerShell turns each line a program writes to stderr into an error record, which
  // under 'Stop' ends the launcher and the daemon with it.
  lines.push("$ErrorActionPreference = 'Continue'");
  if (unit.stdoutPath !== undefined && unit.stdoutPath === unit.stderrPath) {
    // Two redirects cannot share a file: PowerShell fails the second open and never runs the
    // program. Merge the streams and write them once, as plain UTF-8 lines.
    lines.push('try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}');
    const log = quotePowerShellLiteral(unit.stdoutPath);
    lines.push(`${command} 2>&1 | ForEach-Object { "$_" } | Out-File -LiteralPath ${log} -Append -Encoding utf8`);
  } else {
    const stdout = unit.stdoutPath !== undefined ? `>> ${quotePowerShellLiteral(unit.stdoutPath)}` : '> $null';
    const stderr = unit.stderrPath !== undefined ? `2>> ${quotePowerShellLiteral(unit.stderrPath)}` : '2> $null';
    lines.push(`${command} ${stdout} ${stderr}`);
  }
  lines.push('exit $LASTEXITCODE');
  return `${lines.join('\r\n')}\r\n`;
}

function quotePowerShellLiteral(value: string): string {
  return `'${value.replace(/\r?\n/g, ' ').replace(/'/g, "''")}'`;
}

function currentUser(env: NodeJS.ProcessEnv = process.env): string {
  const name = env.USERNAME ?? userInfo().username;
  return env.USERDOMAIN ? `${env.USERDOMAIN}\\${name}` : name;
}

function escapeXml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function renderTaskDefinition(launcherPath: string, user: string): string {
  const args = `-NoProfile -ExecutionPolicy Bypass -File "${launcherPath}"`;
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <Triggers>
    <LogonTrigger>
      <Enabled>true</Enabled>
      <UserId>${escapeXml(user)}</UserId>
    </LogonTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>${escapeXml(user)}</UserId>
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Enabled>true</Enabled>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>powershell.exe</Command>
      <Arguments>${escapeXml(args)}</Arguments>
    </Exec>
  </Actions>
</Task>
`;
}
