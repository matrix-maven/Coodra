import { type McpProcess, scanMcpProcesses } from '../../lib/mcp-processes.js';
import { resolveRuntimeBinary } from '../../lib/runtime-paths.js';
import type { Check, CheckResult } from '../types.js';

const RESTART =
  'Save your work, then quit and reopen each agent (Claude Code, Codex and any other MCP client) to restart its stdio server. ' +
  'Restart the background services with `coodra stop` then `coodra start`. Coodra never stops an agent for you.';

/** COOD-125 — after an upgrade, find MCP processes still running the old build. */
export function summarizeMcpProcesses(supported: boolean, processes: readonly McpProcess[]): CheckResult {
  if (!supported) {
    return {
      status: 'yellow',
      detail: 'unverified: this platform cannot list MCP processes, so an old build may still be running',
      remediation: RESTART,
    };
  }
  const list = (state: McpProcess['state']) =>
    processes
      .filter((p) => p.state === state)
      .map((p) => `pid ${p.pid} (${p.transport}, ${p.reason})`)
      .join('; ');
  const stale = list('stale');
  const unknown = list('unknown');
  if (stale !== '') {
    return {
      status: 'yellow',
      detail: `stale: ${stale}${unknown !== '' ? `. unknown: ${unknown}` : ''}`,
      remediation: RESTART,
    };
  }
  if (unknown !== '') return { status: 'yellow', detail: `unverified: ${unknown}`, remediation: RESTART };
  return {
    status: 'green',
    detail:
      processes.length === 0 ? 'no MCP server processes are running' : `${processes.length} MCP process(es) current`,
  };
}

export const mcpProcessBuildCheck: Check = {
  id: 41,
  name: 'MCP processes run the installed build',
  severity: 'yellow',
  async run(ctx) {
    let expectedEntry: string | null = null;
    try {
      expectedEntry = (await resolveRuntimeBinary('mcp-server')).path;
    } catch {
      expectedEntry = null;
    }
    const scan = await scanMcpProcesses({ platform: ctx.platform, expectedEntry });
    return summarizeMcpProcesses(scan.supported, scan.processes);
  },
};
