import { access, readdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parse as parseToml } from 'smol-toml';
import { type CodexHookTrust, codexTrustSteps, readCodexHookTrust } from '../../lib/agents/codex-hook-trust.js';
import {
  CODEX_MARKETPLACE_NAME,
  CODEX_PLUGIN_NAME,
  createCodexCliRunner,
  LEGACY_CODEX_PERSONAL_PLUGIN_KEY,
  probeCodexPlugin,
} from '../../lib/agents/codex-plugin.js';
import { openLocalDb } from '../../lib/open-local-db.js';
import type { Check } from '../types.js';

/**
 * Mirrors check 28 (claude-hook-registration.ts) for the Codex native
 * plugin: doctor check 14 (mcp-config-validity.ts) only ever reads
 * probeCodexPlugin()'s `.mcp` field, so a Codex install with MCP wired but
 * hooks/skills/manifest missing has never had its own doctor signal — this
 * check closes that gap the same way 28 does for Claude.
 *
 * Found investigating a live report (2026-08-08): a user's Codex Desktop
 * task produced zero SessionStart/UserPromptSubmit/PreToolUse/PostToolUse
 * rows in run_events even though `coodra plugin list` showed coodra@coodra
 * installed and enabled, and manual smokes against the same MCP server
 * worked fine. Two independently confirmed root causes, in order of what
 * actually blocks hook execution:
 *
 * 1. Codex's matcher regex engine rejects look-around ("look-around,
 *    including look-ahead and look-behind, is not supported"), confirmed
 *    via a live `codex exec --dangerously-bypass-hook-trust` smoke. The
 *    original TOOL_MATCHER (copied from Claude's, whose engine DOES
 *    support look-around) used a negative lookahead to exclude Coodra's
 *    own two managed MCP servers, which made Codex reject the whole
 *    hooks.json at load — PreToolUse/PostToolUse/PermissionRequest never
 *    registered at all, silently, for every install made before this fix.
 *    installCodexPlugin now writes a look-around-free matcher (see
 *    codex-plugin.ts's TOOL_MATCHER docblock) and filters Coodra's own
 *    tool calls server-side instead — but a plugin installed before this
 *    fix has the broken matcher baked into Codex's OWN cache
 *    (~/.codex/plugins/cache/coodra/coodra/<version>/hooks/hooks.json, a
 *    version-pinned copy Codex itself owns) until reinstalled. This check
 *    scans that live cache directly — not just Coodra's own generated
 *    source, which will always look correct post-fix regardless of what
 *    Codex actually has cached.
 * 2. Codex runs a plugin's hooks only after the user trusts them, and installing the plugin does
 *    not. `codex plugin list` does not say; the app server's `hooks/list` does (see
 *    `lib/agents/codex-hook-trust.ts`).
 *
 * Read-only — never writes to config.toml or the plugin cache.
 */
const LOOKAROUND_PATTERN = /\(\?[=!<]/;

const DOCTOR_CLI_PROBE_TIMEOUT_MS = 1200;

/**
 * Best-effort scan of every version Codex has cached for coodra@coodra —
 * `codex plugin add` refreshes this cache in place on reinstall, but never
 * prunes stale versions on its own, and Coodra doesn't manage this
 * directory (Codex owns its shape entirely). Missing directories (nothing
 * cached yet) are not an error here — `probe.hooks`'s file-presence check
 * already covers that case via the marketplace source.
 */
async function findLookaroundInCodexCache(userHome: string): Promise<string | null> {
  const cacheRoot = join(userHome, '.codex', 'plugins', 'cache', CODEX_MARKETPLACE_NAME, CODEX_PLUGIN_NAME);
  const versions = await readdir(cacheRoot).catch(() => []);
  for (const version of versions) {
    const hooksPath = join(cacheRoot, version, 'hooks', 'hooks.json');
    const content = await readFile(hooksPath, 'utf8').catch(() => null);
    if (content !== null && LOOKAROUND_PATTERN.test(content)) return hooksPath;
  }
  return null;
}

async function findDanglingCoodraPluginEntry(userHome: string): Promise<string | null> {
  const configPath = join(userHome, '.codex', 'config.toml');
  const raw = await readFile(configPath, 'utf8').catch(() => null);
  if (raw === null) return null;

  let parsed: Record<string, unknown>;
  try {
    parsed = parseToml(raw) as Record<string, unknown>;
  } catch {
    return null;
  }

  const plugins = asRecord(parsed.plugins);
  const marketplaces = asRecord(parsed.marketplaces);
  if (plugins === null) return null;

  for (const key of Object.keys(plugins)) {
    if (!key.startsWith(`${CODEX_PLUGIN_NAME}@`) || key === `${CODEX_PLUGIN_NAME}@${CODEX_MARKETPLACE_NAME}`) continue;
    const marketplaceName = key.slice(`${CODEX_PLUGIN_NAME}@`.length);
    if (marketplaces === null || !(marketplaceName in marketplaces)) return key;
  }
  return null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

async function lastCodexHookAt(dataDb: string): Promise<Date | null> {
  try {
    await access(dataDb);
    const handle = await openLocalDb(dataDb);
    try {
      const row = handle.raw
        .prepare(
          `SELECT max(e.created_at) AS at FROM run_events e JOIN runs r ON r.id = e.run_id
            WHERE r.agent_type = 'codex' AND e.phase IN ('pre', 'post')`,
        )
        .get() as { at: number | null } | undefined;
      return row?.at ? new Date(row.at * 1000) : null;
    } finally {
      handle.close();
    }
  } catch {
    return null;
  }
}

export const codexHookRegistrationCheck: Check = {
  id: 39,
  name: 'Codex native plugin (coodra@coodra) is installed with manifest, MCP, hooks, and skills wired',
  severity: 'yellow',
  async run(ctx) {
    const userHome = ctx.env.HOME || ctx.env.USERPROFILE || homedir();
    const runner = createCodexCliRunner(DOCTOR_CLI_PROBE_TIMEOUT_MS);
    const probe = await probeCodexPlugin({ cwd: ctx.cwd, userHome }, runner);

    const danglingPluginEntry = await findDanglingCoodraPluginEntry(userHome);
    if (danglingPluginEntry !== null) {
      return {
        status: 'yellow',
        detail:
          `Codex config.toml still enables ${danglingPluginEntry}, but no matching marketplace is registered. ` +
          `This is a legacy Coodra Codex plugin entry from the old personal-marketplace install path; the live plugin should be ` +
          `${CODEX_PLUGIN_NAME}@${CODEX_MARKETPLACE_NAME}.`,
        remediation:
          danglingPluginEntry === LEGACY_CODEX_PERSONAL_PLUGIN_KEY
            ? 'Run `coodra agent add codex --force` (or `coodra agent repair codex`) to refresh Coodra and remove the legacy personal-marketplace entry, then start a fresh Codex task.'
            : `Remove the dangling [plugins."${danglingPluginEntry}"] entry from ~/.codex/config.toml or restore its marketplace, then start a fresh Codex task.`,
      };
    }

    const staleCacheHooksPath = await findLookaroundInCodexCache(userHome);
    if (staleCacheHooksPath !== null) {
      return {
        status: 'red',
        detail:
          `Codex's own cached hooks.json at ${staleCacheHooksPath} contains a look-around regex ` +
          "(e.g. `(?!...)`), which Codex's matcher engine rejects outright — PreToolUse/PostToolUse/" +
          'PermissionRequest hooks silently never register, even though the plugin looks fully installed ' +
          "and Coodra's own generated source may already be fixed.",
        remediation:
          'Run `coodra agent add codex --force` (or `coodra agent repair codex`) to make Codex refresh its ' +
          'cached copy with the corrected matcher, then start a fresh Codex task.',
      };
    }

    const missing: string[] = [];
    if (!probe.manifest) missing.push('plugin manifest');
    if (!probe.marketplace) missing.push('marketplace registration');
    if (!probe.mcp) missing.push('MCP wiring');
    if (!probe.hooks) missing.push('lifecycle hooks (SessionStart/PreToolUse/PostToolUse/Stop/SessionEnd)');
    if (!probe.skills) missing.push('bundled skills (coodra-context)');

    if (missing.length > 0) {
      return {
        status: 'yellow',
        detail: `native Codex plugin (coodra@coodra) is not fully wired at ${probe.paths.pluginRoot} — missing: ${missing.join(', ')}.`,
        remediation:
          'Run `coodra agent add codex` (or `coodra agent repair codex`) to (re)install the native Codex plugin.',
      };
    }
    // Installed and wired. Codex still runs none of it until the user trusts the hooks, so report
    // trust and actual delivery separately and go green only once a hook record has arrived.
    const installed = 'native Codex plugin (coodra@coodra) is installed with manifest, MCP, hooks, and skills wired';
    const binary = await runner.detect(userHome);
    const trust: CodexHookTrust =
      binary === null
        ? { state: 'unknown', reason: 'the codex CLI was not found' }
        : await readCodexHookTrust({
            codexBin: binary.path,
            userHome,
            cwd: ctx.cwd,
            env: ctx.env,
            timeoutMs: DOCTOR_CLI_PROBE_TIMEOUT_MS,
          });
    const steps = codexTrustSteps(binary?.path ?? 'codex');

    if (trust.state === 'listed') {
      if (trust.total === 0) {
        return {
          status: 'yellow',
          detail: `${installed}, but Codex lists none of its hooks here.`,
          remediation: 'Run `coodra agent repair codex`, then reopen the Codex or ChatGPT app.',
        };
      }
      if (trust.untrusted > 0) {
        return {
          status: 'yellow',
          detail: `${installed}, but ${trust.untrusted} of ${trust.total} hooks are not trusted, so Codex will not run them.`,
          remediation: steps,
        };
      }
      if (trust.disabled > 0) {
        return {
          status: 'yellow',
          detail: `${installed}, but ${trust.disabled} of ${trust.total} hooks are disabled in Codex.`,
          remediation: steps,
        };
      }
    }

    const trusted =
      trust.state === 'listed' ? `all ${trust.total} hooks trusted` : `hook trust not checked (${trust.reason})`;
    const lastHookAt = await lastCodexHookAt(ctx.dataDb);
    if (lastHookAt === null) {
      return {
        status: 'yellow',
        detail: `${installed}; ${trusted}; no Codex hook record has arrived yet.`,
        remediation: `Send a message in Codex inside a Coodra project, then run doctor again. If none arrives: ${steps}`,
      };
    }
    return {
      status: 'green',
      detail: `${installed}; ${trusted}; last Codex hook record ${lastHookAt.toISOString()}.`,
    };
  },
};
