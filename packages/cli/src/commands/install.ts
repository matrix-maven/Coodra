import { randomBytes } from 'node:crypto';
import { chmod, mkdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { ensureGlobalProject, migrateSqlite } from '@coodra/db';
import { EXIT_OK } from '../exit-codes.js';
import { codexTrustSteps, readInstalledCodexHookTrust } from '../lib/agents/codex-hook-trust.js';
import { resolveCoodraHome, resolveCoodraLogsDir, resolveCoodraPidsDir } from '../lib/coodra-home.js';
import { detectIDE, IDE_DISPLAY } from '../lib/detect.js';
import { ensureGraphifyLlmEnvTemplate } from '../lib/graphify/env-template.js';
import {
  ensureManagedGraphifyRuntime,
  type ManagedGraphifyRuntimeResult,
  managedGraphifyPythonPath,
  managedGraphifyRuntimeRoot,
} from '../lib/graphify/managed-runtime.js';
import type { InstallCommandRunner } from '../lib/init/graphify-install.js';
import type { VerifyResult } from '../lib/init/graphify-python.js';
import {
  classifyMachineRuntimePath,
  machineManifestPath,
  recordMachineManifest,
} from '../lib/machine-store/manifest.js';
import { openLocalDb } from '../lib/open-local-db.js';
import { readTeamConfig, writeTeamConfig } from '../lib/team-config.js';
import { upsertEnvKey } from '../lib/team-init/finalize-config.js';
import { readTelemetryChoice, setHomeEnvKey, TELEMETRY_FLAG } from '../lib/telemetry-env.js';
import {
  applyHarnessTelemetry,
  type HarnessConfigOutcome,
  harnessConfigPaths,
  telemetryHarnessesFor,
} from '../lib/telemetry-harness-config.js';
import { commandTitle, hintLine, pc, terminalWidth } from '../ui/index.js';
import { TELEMETRY_EXPLANATION } from './telemetry.js';

export interface InstallOptions {
  readonly dryRun?: boolean;
  readonly json?: boolean;
  readonly home?: string;
  readonly userHome?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly graphifyRunner?: InstallCommandRunner;
  readonly graphifyProbeUv?: () => Promise<boolean>;
  readonly graphifyVerify?: (pythonPath: string) => Promise<VerifyResult>;
  readonly platform?: NodeJS.Platform;
  /** Tests override; by default asks the installed Codex whether Coodra's hooks are trusted. */
  readonly readCodexHookTrust?: typeof readInstalledCodexHookTrust;
  /**
   * COOD-124: `false` (`--no-telemetry`) opts out of default native telemetry and records the choice so
   * later installs and upgrades keep it off. Omitted: enable unless the user opted out before.
   */
  readonly telemetry?: boolean;
}

export interface InstallIO {
  readonly writeStdout: (chunk: string) => void;
  readonly writeStderr: (chunk: string) => void;
  readonly exit: (code: number) => never;
}

export const DEFAULT_INSTALL_IO: InstallIO = {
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

function portFromEnv(env: NodeJS.ProcessEnv, name: string, fallback: string): string {
  const raw = env[name];
  if (raw === undefined) return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 && n < 65536 ? String(n) : fallback;
}

async function readOrCreateHookSecret(home: string): Promise<string> {
  try {
    const raw = await readFile(join(home, '.env'), 'utf8');
    const match = raw.match(/^LOCAL_HOOK_SECRET=(\S+)/m);
    if (match?.[1] !== undefined && match[1].length > 0) return match[1];
  } catch {
    // First install on this machine.
  }
  return randomBytes(32).toString('hex');
}

export async function runInstallCommand(
  options: InstallOptions = {},
  io: InstallIO = DEFAULT_INSTALL_IO,
): Promise<never> {
  const env = options.env ?? process.env;
  const dryRun = options.dryRun === true;
  const coodraHome = resolveCoodraHome({
    ...(options.home !== undefined ? { override: options.home } : {}),
    env,
  });
  const userHome = options.userHome ?? homedir();
  const detected = await detectIDE({ homeDir: userHome });
  const machineConfigPath = join(coodraHome, 'config.json');
  const homeEnvPath = join(coodraHome, '.env');
  const dataDbPath = join(coodraHome, 'data.db');
  const logsDir = resolveCoodraLogsDir(coodraHome);
  const pidsDir = resolveCoodraPidsDir(coodraHome);
  const manifestPath = machineManifestPath(coodraHome);
  const graphifyRuntimeRoot = managedGraphifyRuntimeRoot(coodraHome);

  if (options.json !== true) {
    io.writeStdout(`${commandTitle('Install', 'Coodra runtime', { width: terminalWidth(), indent: 0 })}\n`);
  }

  let graphifyRuntime: ManagedGraphifyRuntimeResult = {
    ok: true,
    python: managedGraphifyPythonPath(coodraHome, options.platform),
    runtimeRoot: graphifyRuntimeRoot,
    installed: false,
    tool: 'existing',
  };

  if (!dryRun) {
    await mkdir(coodraHome, { recursive: true, mode: 0o700 });
    try {
      await chmod(coodraHome, 0o700);
    } catch {
      // Doctor reports permission drift on platforms where chmod cannot apply.
    }
    await mkdir(logsDir, { recursive: true, mode: 0o700 });
    await mkdir(pidsDir, { recursive: true, mode: 0o700 });

    const machineCfg = readTeamConfig({ homeOverride: coodraHome });
    if (machineCfg.mode === 'solo') {
      writeTeamConfig({ mode: 'solo' }, { homeOverride: coodraHome });
    }

    const localHookSecret = await readOrCreateHookSecret(coodraHome);
    upsertEnvKey(homeEnvPath, 'LOCAL_HOOK_SECRET', localHookSecret);
    upsertEnvKey(homeEnvPath, 'MCP_SERVER_PORT', portFromEnv(env, 'MCP_SERVER_PORT', '3100'));
    ensureGraphifyLlmEnvTemplate(homeEnvPath);

    const handle = await openLocalDb(dataDbPath, { loadVecExtension: true });
    try {
      migrateSqlite(handle.db);
      await ensureGlobalProject(handle);
    } finally {
      handle.close();
    }

    graphifyRuntime = await ensureManagedGraphifyRuntime({
      coodraHome,
      dryRun,
      ...(options.graphifyRunner !== undefined ? { runner: options.graphifyRunner } : {}),
      ...(options.graphifyProbeUv !== undefined ? { probeUv: options.graphifyProbeUv } : {}),
      ...(options.graphifyVerify !== undefined ? { verify: options.graphifyVerify } : {}),
      ...(options.json === true ? {} : { writeStdout: io.writeStdout }),
      ...(options.platform !== undefined ? { platform: options.platform } : {}),
    });
  }

  // COOD-124: metadata-only native telemetry is on by default for supported installed harnesses, unless the
  // user opted out (now or earlier). The explicit choice is persisted so upgrades/reinstalls never re-enable it.
  const telemetryPort = Number(portFromEnv(env, 'MCP_SERVER_PORT', '3100'));
  const telemetryPaths = harnessConfigPaths(userHome, coodraHome);
  const priorChoice = readTelemetryChoice(coodraHome);
  let telemetryState: 'enabled' | 'opted_out' | 'kept_opted_out';
  let telemetryOutcomes: HarnessConfigOutcome[] = [];
  if (options.telemetry === false) {
    telemetryState = 'opted_out';
    if (!dryRun) setHomeEnvKey(coodraHome, TELEMETRY_FLAG, '0');
    telemetryOutcomes = applyHarnessTelemetry(
      'unconfigure',
      ['claude_code', 'codex'],
      telemetryPaths,
      telemetryPort,
      dryRun,
    ).filter((o) => o.action !== 'absent');
  } else if (priorChoice === 'disabled') {
    telemetryState = 'kept_opted_out';
  } else {
    telemetryState = 'enabled';
    if (!dryRun) setHomeEnvKey(coodraHome, TELEMETRY_FLAG, '1');
    telemetryOutcomes = applyHarnessTelemetry(
      'configure',
      telemetryHarnessesFor(detected),
      telemetryPaths,
      telemetryPort,
      dryRun,
    );
  }

  // Upgrades can leave the Codex plugin installed but its hooks untrusted, which fails silently.
  const codexHooks = dryRun
    ? null
    : await (options.readCodexHookTrust ?? readInstalledCodexHookTrust)({ userHome, cwd: process.cwd(), env });

  const manifest = await recordMachineManifest({
    home: coodraHome,
    entries: [
      ...[machineConfigPath, homeEnvPath, dataDbPath, logsDir, pidsDir, manifestPath].map((path) =>
        classifyMachineRuntimePath(coodraHome, path, 'coodra install'),
      ),
      {
        path: 'graphify-mcp',
        scope: 'machine' as const,
        owner: 'graphify',
        kind: 'managed-mcp-runtime',
        createdBy: 'coodra install',
        cleanup: 'ask' as const,
        safeToDelete: true,
      },
    ],
    detectedAgents: detected,
    dryRun,
  });

  if (options.json === true) {
    io.writeStdout(
      `${JSON.stringify(
        {
          ok: true,
          dryRun,
          coodraHome,
          runtime: {
            dirs: ['logs', 'pids'],
            sqlite: 'data.db',
            envKeys: ['LOCAL_HOOK_SECRET', 'MCP_SERVER_PORT'],
          },
          manifest: {
            path: manifestPath,
            entries: manifest.entries.length,
            agents: manifest.agents,
          },
          graphifyRuntime,
          telemetry: { state: telemetryState, harnesses: telemetryOutcomes },
          codexHookTrust: codexHooks?.trust ?? null,
          detectedAgents: detected,
          next: ['coodra start', 'coodra doctor', 'coodra agent add <agent>', 'coodra init'],
        },
        null,
        2,
      )}\n`,
    );
    return io.exit(EXIT_OK);
  }

  io.writeStdout(`${pc.green('✓')} Coodra home: ${coodraHome}${dryRun ? pc.gray(' (dry-run)') : ''}\n`);
  io.writeStdout(`${pc.green('✓')} Runtime directories: logs, pids\n`);
  io.writeStdout(`${pc.green('✓')} Local SQLite store: data.db + migrations + __global__ sentinel\n`);
  io.writeStdout(`${pc.green('✓')} Runtime env: LOCAL_HOOK_SECRET, MCP_SERVER_PORT\n`);
  io.writeStdout(`${pc.green('✓')} Graphify LLM backend placeholders: ~/.coodra/.env\n`);
  if (graphifyRuntime.ok) {
    io.writeStdout(
      `${pc.green('✓')} Graphify MCP runtime: ${graphifyRuntime.python}${graphifyRuntime.installed ? pc.gray(` (${graphifyRuntime.tool})`) : ''}\n`,
    );
  } else {
    io.writeStdout(`${pc.yellow('◌')} Graphify MCP runtime: ${graphifyRuntime.error}\n`);
  }
  io.writeStdout(`${pc.green('✓')} Machine manifest: ${manifestPath}\n`);

  if (detected.length > 0) {
    io.writeStdout(`\n${pc.bold('Detected agent CLIs/config homes')}\n`);
    for (const agent of detected) {
      io.writeStdout(`  ${pc.green('•')} ${IDE_DISPLAY[agent]}\n`);
    }
  } else {
    io.writeStdout(`\n${pc.gray('·')} No supported agent config homes detected yet.\n`);
  }

  io.writeStdout(`\n${pc.bold('Native telemetry')}\n`);
  if (telemetryState === 'enabled') {
    io.writeStdout(`  ${pc.green('✓')} On by default (metadata only, local only).\n`);
    io.writeStdout(`${TELEMETRY_EXPLANATION}\n`);
    for (const o of telemetryOutcomes) {
      const mark = ['conflict', 'error', 'kept'].includes(o.action) ? pc.yellow('!') : pc.green('✓');
      io.writeStdout(`  ${mark} ${o.harness === 'claude_code' ? 'Claude Code' : 'Codex'}: ${o.notes}\n`);
    }
    io.writeStdout(
      `  Restart Claude Code / Codex to apply. Turn it off: ${pc.cyan('coodra telemetry disable')} (or install with --no-telemetry).\n`,
    );
  } else if (telemetryState === 'opted_out') {
    io.writeStdout(
      `  ${pc.gray('·')} Off (--no-telemetry). Kept off on future installs; enable with coodra telemetry enable.\n`,
    );
  } else {
    io.writeStdout(
      `  ${pc.gray('·')} Off — you opted out earlier, so install left it off. Enable: coodra telemetry enable\n`,
    );
  }

  if (codexHooks?.trust.state === 'listed' && codexHooks.trust.untrusted > 0) {
    io.writeStdout(`\n${pc.bold('Codex hooks need your approval')}\n`);
    io.writeStdout(
      `  ${pc.yellow('!')} ${codexHooks.trust.untrusted} of ${codexHooks.trust.total} Coodra hooks are not trusted, so Codex is not recording anything.\n`,
    );
    io.writeStdout(`  ${codexTrustSteps(codexHooks.codexBin)}\n`);
  }

  io.writeStdout(`\n${hintLine('Next: run `coodra start` to launch the local Coodra services.')}\n`);
  io.writeStdout(`${hintLine('Then run `coodra doctor` to verify this machine runtime.')}\n`);
  io.writeStdout(`${hintLine('Wire your coding agent with `coodra agent add codex` or `coodra agent add claude`.')}\n`);
  io.writeStdout(
    `${hintLine('Then open a project and run `coodra init`, or ask the installed agent to use `/coodra init`.')}\n`,
  );

  return io.exit(EXIT_OK);
}
