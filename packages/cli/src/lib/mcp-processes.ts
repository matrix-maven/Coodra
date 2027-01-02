import { execFile } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { promisify } from 'node:util';

/**
 * Which Coodra MCP server processes are running, and whether each one loaded
 * the build that is installed now.
 *
 * A process keeps the code it started with, so one that started before its
 * entry file last changed on disk is running an older build. This works for
 * builds that predate the check, which report nothing about themselves.
 * Read only: nothing here signals or stops a process.
 */

export type McpBuildState = 'current' | 'stale' | 'unknown';

export interface McpProcess {
  readonly pid: number;
  readonly transport: 'stdio' | 'http';
  readonly startedAt: string | null;
  readonly state: McpBuildState;
  readonly reason: string;
}

export interface McpProcessScan {
  /** False when this platform or environment cannot list processes. */
  readonly supported: boolean;
  readonly processes: McpProcess[];
}

export interface ScanOptions {
  readonly platform?: NodeJS.Platform;
  /** The MCP entry the installed CLI would launch, when it can be resolved. */
  readonly expectedEntry?: string | null;
  /** Test seam: the raw output of `ps -o pid=,uid=,lstart=,command=`. */
  readonly listProcesses?: () => Promise<string>;
  readonly uid?: number | null;
}

const ENTRY = /\s(\/.*?(?:runtime\/mcp-server|apps\/mcp-server\/dist)\/index\.js)(?=\s|$)/;
const LINE = /^\s*(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+[\d:]{8}\s+\d{4})\s+(.*)$/;

const run = promisify(execFile);

async function listWithPs(): Promise<string> {
  const { stdout } = await run('ps', ['-axww', '-o', 'pid=,uid=,lstart=,command='], {
    env: { PATH: '/bin:/usr/bin', LC_ALL: 'C' },
    maxBuffer: 16 * 1024 * 1024,
    timeout: 5000,
  });
  return stdout;
}

export async function scanMcpProcesses(options: ScanOptions = {}): Promise<McpProcessScan> {
  const platform = options.platform ?? process.platform;
  if (platform === 'win32') return { supported: false, processes: [] };
  let output: string;
  try {
    output = await (options.listProcesses ?? listWithPs)();
  } catch {
    return { supported: false, processes: [] };
  }
  const uid = options.uid === undefined ? (process.getuid?.() ?? null) : options.uid;

  const processes: McpProcess[] = [];
  for (const line of output.split('\n')) {
    const match = LINE.exec(line);
    if (match === null) continue;
    const [, pid, owner, started, command] = match as unknown as [string, string, string, string, string];
    if (uid !== null && Number(owner) !== uid) continue;
    // Only a Node process running the entry, not an editor or shell that mentions it.
    const [executable] = command.split(' ');
    if (executable === undefined || !/(^|\/)node(js)?$/.test(executable)) continue;
    const entry = ENTRY.exec(command)?.[1];
    if (entry === undefined) continue;
    const transport = /--transport[ =]stdio(\s|$)/.test(command) ? ('stdio' as const) : ('http' as const);
    processes.push({ pid: Number(pid), transport, ...(await classify(entry, started, options.expectedEntry)) });
  }
  return { supported: true, processes };
}

async function classify(
  entry: string,
  started: string,
  expectedEntry: string | null | undefined,
): Promise<{ startedAt: string | null; state: McpBuildState; reason: string }> {
  const startedMs = Date.parse(started);
  if (Number.isNaN(startedMs)) return { startedAt: null, state: 'unknown', reason: 'start time unreadable' };
  const startedAt = new Date(startedMs).toISOString();
  let installedMs: number;
  try {
    const info = await stat(entry);
    // npm preserves a fixed 1985 mtime, so the inode change time is the install time.
    installedMs = Math.max(info.mtimeMs, info.ctimeMs);
  } catch {
    return { startedAt, state: 'stale', reason: 'the build it was started from is no longer on disk' };
  }
  // `ps` reports whole seconds, so a difference under two seconds proves nothing.
  if (startedMs + 2000 <= installedMs) {
    return { startedAt, state: 'stale', reason: 'started before the installed build was written' };
  }
  if (startedMs < installedMs + 2000) {
    return { startedAt, state: 'unknown', reason: 'started as the build was being written' };
  }
  if (expectedEntry !== undefined && expectedEntry !== null && entry !== expectedEntry) {
    return { startedAt, state: 'unknown', reason: 'runs from a different Coodra installation' };
  }
  return { startedAt, state: 'current', reason: 'started after the installed build was written' };
}
