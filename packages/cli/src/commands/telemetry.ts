import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { EXIT_OK, EXIT_USER_RECOVERABLE } from '../exit-codes.js';
import { resolveCoodraHome } from '../lib/coodra-home.js';
import { detectIDE } from '../lib/detect.js';
import { loadHomeEnv } from '../lib/load-home-env.js';
import { openLocalDb } from '../lib/open-local-db.js';
import {
  claudeCodeEnvSnippet,
  codexConfigSnippet,
  probeReceiver,
  type ReceiverProbe,
  readTelemetryChoice,
  setHomeEnvKey,
  TELEMETRY_FLAG,
} from '../lib/telemetry-env.js';
import {
  applyHarnessTelemetry,
  type HarnessConfigOutcome,
  harnessConfigPaths,
  inspectHarnessTelemetry,
  type TelemetryHarness,
  telemetryHarnessesFor,
} from '../lib/telemetry-harness-config.js';
import { pc } from '../ui/index.js';

/**
 * `coodra telemetry <enable|disable|status|env>` (COOD-105).
 *
 * Native harness telemetry is opt-in and local-only. `enable` records the choice in
 * `<COODRA_HOME>/.env` so it persists across `coodra start`, reinstall and reboot; the daemon
 * reads it at boot, so a restart applies it. `status` compares the persisted choice with what the
 * running daemon actually mounts, so a pending restart is visible instead of silent.
 */

export interface TelemetryOptions {
  readonly project?: string;
  /** `claude` | `codex`; both are printed when omitted. */
  readonly harness?: string;
  readonly json?: boolean;
}

export interface TelemetryIO {
  readonly writeStdout: (chunk: string) => void;
  readonly writeStderr: (chunk: string) => void;
  readonly exit: (code: number) => never;
  readonly coodraHome?: string;
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly probe?: (port: number) => Promise<ReceiverProbe>;
  /** User home holding `.claude/` and `.codex/` (tests use an isolated one). */
  readonly userHome?: string;
}

export const DEFAULT_TELEMETRY_IO: TelemetryIO = {
  writeStdout: (chunk) => {
    process.stdout.write(chunk);
  },
  writeStderr: (chunk) => {
    process.stderr.write(chunk);
  },
  exit: (code) => {
    process.exit(code);
  },
};

type Action = 'enable' | 'disable' | 'status' | 'env';

function mcpPort(home: string, env: NodeJS.ProcessEnv, cwd: string): number {
  const layered = { ...loadHomeEnv(home, cwd), ...env };
  const parsed = Number.parseInt(layered.MCP_SERVER_PORT ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 && parsed <= 65535 ? parsed : 3100;
}

export async function runTelemetryCommand(
  action: string,
  options: TelemetryOptions = {},
  ioOverride?: TelemetryIO,
): Promise<void> {
  const io = ioOverride ?? DEFAULT_TELEMETRY_IO;
  const home = io.coodraHome ?? resolveCoodraHome();
  const cwd = io.cwd ?? process.cwd();
  const env = io.env ?? process.env;
  const out = (s: string) => io.writeStdout(`${s}\n`);

  if (!['enable', 'disable', 'status', 'env'].includes(action)) {
    io.writeStderr(`${pc.red('✗')} unknown telemetry action "${action}". Use enable, disable, status or env.\n`);
    return io.exit(EXIT_USER_RECOVERABLE);
  }
  const act = action as Action;
  const port = mcpPort(home, env, cwd);

  if (act === 'enable' || act === 'disable') {
    const userHome = io.userHome ?? homedir();
    const paths = harnessConfigPaths(userHome, home);
    // `0` is an explicit opt-out that install/upgrade will not override; enabling records `1`.
    const { changed } = setHomeEnvKey(home, TELEMETRY_FLAG, act === 'enable' ? '1' : '0');
    out(
      `${pc.green('✓')} Native telemetry ${act === 'enable' ? 'enabled' : 'disabled'} in ${home}/.env${
        changed ? '' : ' (already set)'
      }.`,
    );
    const harnesses: TelemetryHarness[] =
      act === 'enable' ? telemetryHarnessesFor(await detectIDE({ homeDir: userHome })) : ['claude_code', 'codex'];
    printHarnessOutcomes(
      out,
      applyHarnessTelemetry(act === 'enable' ? 'configure' : 'unconfigure', harnesses, paths, port),
    );
    out('  Restart the daemon to apply it:  coodra stop && coodra start');
    out('  Restart Claude Code and Codex (CLI sessions and desktop apps) so they read the new settings.');
    if (act === 'enable') {
      out(TELEMETRY_EXPLANATION);
      out('  Opt out any time:  coodra telemetry disable');
    }
    return io.exit(EXIT_OK);
  }

  if (act === 'env') {
    // Neutral by default; `--project <slug>` pins every event to that project instead.
    const slug = options.project !== undefined && options.project.trim() !== '' ? options.project.trim() : null;
    const harness = options.harness?.trim().toLowerCase();
    if (harness !== undefined && harness !== '' && harness !== 'claude' && harness !== 'codex') {
      io.writeStderr(`${pc.red('✗')} unknown --harness "${options.harness}". Use claude or codex.\n`);
      return io.exit(EXIT_USER_RECOVERABLE);
    }
    const both = harness === undefined || harness === '';
    if (both || harness === 'claude') {
      out('# Claude Code — add to the shell that launches it. Metadata only; content is never stored.');
      out(claudeCodeEnvSnippet({ port, projectSlug: slug }));
    }
    if (both) out('');
    if (both || harness === 'codex') {
      out('# Codex — add to ~/.codex/config.toml. Coodra discards the tool arguments and outputs Codex exports.');
      out(codexConfigSnippet({ port, projectSlug: slug }));
    }
    return io.exit(EXIT_OK);
  }

  // status
  const choice = readTelemetryChoice(home);
  const persisted = choice === 'enabled' || (choice === 'unset' && env[TELEMETRY_FLAG] === '1');
  const live = await (io.probe ?? ((p: number) => probeReceiver(p)))(port);
  const configured = inspectHarnessTelemetry(harnessConfigPaths(io.userHome ?? homedir(), home), port);
  const received = await lastReceived(home);
  const state =
    live === 'unreachable'
      ? 'daemon not reachable'
      : live === 'enabled'
        ? persisted
          ? 'enabled and running'
          : 'running with telemetry on, but not persisted (set by hand); run `coodra telemetry enable` to keep it'
        : persisted
          ? 'enabled in config, daemon needs a restart (coodra stop && coodra start)'
          : choice === 'disabled'
            ? 'disabled (your choice; install and upgrade keep it off)'
            : 'disabled';
  if (options.json === true) {
    out(JSON.stringify({ persisted, choice, receiver: live, port, state, harnesses: configured, received }));
  } else {
    out(`Native telemetry: ${state}`);
    out(`  persisted in ${home}/.env : ${persisted ? 'yes' : choice === 'disabled' ? 'no (opted out)' : 'no'}`);
    out(`  receiver on :${port}     : ${live}`);
    for (const harness of ['claude_code', 'codex'] as const) {
      const last = received[harness];
      out(
        `  ${harness === 'claude_code' ? 'Claude Code' : 'Codex      '}              : exporter ${configured[harness].replace(/_/g, ' ')}; ${
          last === null ? 'nothing received yet' : `last event ${last.lastReceivedAt} (${last.events} stored)`
        }`,
      );
    }
    out('  scope                    : local only, SQLite, never synced; metadata only, no content');
    out('  Configuration is not proof of capture: "last event" is what the receiver actually stored.');
  }
  return io.exit(EXIT_OK);
}

export const TELEMETRY_EXPLANATION = [
  '  What is collected: metadata only — tool names, success/failure, durations, token counts, model ids and cost',
  '  estimates reported by Claude Code and Codex. Prompts, tool arguments/output, responses and account identifiers',
  '  are suppressed by the exporter where supported and discarded by Coodra regardless. Stored locally in SQLite',
  '  (7 days attributed, 24 hours unattributed), never synced. Sessions are attributed to a project only from a',
  '  registered Coodra Run; others stay unattributed.',
].join('\n');

export function printHarnessOutcomes(out: (s: string) => void, outcomes: readonly HarnessConfigOutcome[]): void {
  for (const o of outcomes) {
    const name = o.harness === 'claude_code' ? 'Claude Code' : 'Codex';
    const mark =
      o.action === 'conflict' || o.action === 'error' || o.action === 'kept' ? pc.yellow('!') : pc.green('✓');
    out(`  ${mark} ${name}: ${o.notes} (${o.path})`);
  }
}

async function lastReceived(
  home: string,
): Promise<Record<TelemetryHarness, { lastReceivedAt: string; events: number } | null>> {
  const empty = { claude_code: null, codex: null };
  const path = join(home, 'data.db');
  if (!existsSync(path)) return empty;
  try {
    const handle = await openLocalDb(path);
    try {
      const rows = handle.raw
        .prepare(
          'SELECT harness, max(received_at) AS last, count(*) AS n FROM native_telemetry_events GROUP BY harness',
        )
        .all() as Array<{ harness: string; last: number; n: number }>;
      const out: Record<TelemetryHarness, { lastReceivedAt: string; events: number } | null> = { ...empty };
      for (const row of rows)
        if (row.harness === 'claude_code' || row.harness === 'codex')
          out[row.harness] = { lastReceivedAt: new Date(row.last * 1000).toISOString(), events: row.n };
      return out;
    } finally {
      handle.close();
    }
  } catch {
    return empty;
  }
}
