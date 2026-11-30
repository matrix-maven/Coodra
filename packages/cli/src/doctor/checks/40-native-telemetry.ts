import { homedir } from 'node:os';

import { readTelemetryChoice } from '../../lib/telemetry-env.js';
import { harnessConfigPaths, inspectHarnessTelemetry } from '../../lib/telemetry-harness-config.js';
import type { Check } from '../types.js';

/**
 * COOD-124: native telemetry — the persisted choice against what the Claude Code / Codex exporter
 * settings actually say. Configuration is not proof of capture; `coodra telemetry status` reports what
 * the receiver stored. `--full` only (never an install gate): telemetry is optional evidence.
 */
export const nativeTelemetryCheck: Check = {
  id: 40,
  name: 'native-telemetry',
  severity: 'green-or-yellow',
  async run(ctx) {
    try {
      const choice = readTelemetryChoice(ctx.coodraHome);
      const state = inspectHarnessTelemetry(harnessConfigPaths(ctx.env.HOME ?? homedir(), ctx.coodraHome), ctx.mcpPort);
      const summary = `Claude Code exporter ${state.claude_code.replace(/_/g, ' ')}, Codex exporter ${state.codex.replace(/_/g, ' ')}`;
      if (choice === 'disabled') return { status: 'green', detail: `off by your choice; ${summary}` };
      const problems = Object.entries(state).filter(
        ([, s]) => s === 'other_exporter' || s === 'edited' || s === 'unreadable',
      );
      if (choice === 'enabled' && problems.length > 0)
        return {
          status: 'yellow',
          detail: `enabled; ${summary}`,
          remediation:
            'Another exporter or a hand-edited block is in place, so Coodra left it alone. Run `coodra telemetry status` for details.',
        };
      if (choice === 'enabled' && state.claude_code !== 'configured' && state.codex !== 'configured')
        return {
          status: 'yellow',
          detail: `enabled, but no harness exporter is configured; ${summary}`,
          remediation: 'Run `coodra telemetry enable` after installing Claude Code or Codex.',
        };
      return {
        status: 'green',
        detail: `${choice === 'enabled' ? 'enabled' : 'not chosen yet'}; ${summary}. Received events: coodra telemetry status`,
      };
    } catch (err) {
      return {
        status: 'yellow',
        detail: `could not inspect telemetry settings: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  },
};
