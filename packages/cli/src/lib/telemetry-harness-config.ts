import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parse as parseToml } from 'smol-toml';

/**
 * COOD-124 — installer-managed native telemetry exporters for Claude Code and Codex.
 *
 * Machine-wide exporters always use the project-neutral endpoint
 * (`/telemetry/<harness>/v1/logs`); Coodra attributes each session from its registered Run and keeps
 * unknown sessions unattributed. A fixed-project slug is never written into global settings.
 *
 * Ownership is explicit. Claude Code: Coodra records every `env` key/value it writes in
 * `<COODRA_HOME>/telemetry-managed.json` and removes a key only while it still holds that value, so a
 * later user edit survives. Codex: Coodra writes one marker-delimited `[otel]` block and removes it only
 * while it is byte-identical to what Coodra generates. An exporter Coodra did not write is never
 * overwritten or redirected; it is reported as a conflict.
 */

export type TelemetryHarness = 'claude_code' | 'codex';

export interface HarnessConfigOutcome {
  readonly harness: TelemetryHarness;
  readonly path: string;
  readonly action: 'wrote' | 'unchanged' | 'removed' | 'conflict' | 'kept' | 'absent' | 'error';
  readonly notes: string;
}

export interface HarnessConfigPaths {
  readonly claudeSettingsPath: string;
  readonly codexConfigPath: string;
  readonly ledgerPath: string;
  /** System-managed Claude Code settings; telemetry keys there win over user settings. */
  readonly claudeManagedSettingsPaths: readonly string[];
}

export function harnessConfigPaths(userHome: string, coodraHome: string): HarnessConfigPaths {
  return {
    claudeSettingsPath: join(userHome, '.claude', 'settings.json'),
    codexConfigPath: join(userHome, '.codex', 'config.toml'),
    ledgerPath: join(coodraHome, 'telemetry-managed.json'),
    claudeManagedSettingsPaths: [
      '/Library/Application Support/ClaudeCode/managed-settings.json',
      '/etc/claude-code/managed-settings.json',
    ],
  };
}

export const CODEX_BLOCK_BEGIN = '# BEGIN COODRA NEUTRAL TELEMETRY';
export const CODEX_BLOCK_END = '# END COODRA NEUTRAL TELEMETRY';

/** Claude Code env Coodra manages. Content is suppressed at the producer; the receiver allowlist applies regardless. */
export function claudeManagedEnv(port: number): Record<string, string> {
  return {
    CLAUDE_CODE_ENABLE_TELEMETRY: '1',
    OTEL_LOGS_EXPORTER: 'otlp',
    OTEL_EXPORTER_OTLP_LOGS_PROTOCOL: 'http/json',
    OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: `http://127.0.0.1:${port}/telemetry/claude_code/v1/logs`,
    OTEL_LOG_USER_PROMPTS: '0',
    OTEL_LOG_TOOL_DETAILS: '0',
    OTEL_LOG_TOOL_CONTENT: '0',
    OTEL_LOG_RAW_API_BODIES: '0',
    OTEL_LOG_ASSISTANT_RESPONSES: '0',
    OTEL_LOGS_EXPORT_INTERVAL: '1000',
    // Adds `app.version`, the Claude Code version. `service.version` is the desktop app's in Code tab sessions.
    OTEL_METRICS_INCLUDE_VERSION: 'true',
  };
}

/** Keys that route Claude Code's exporter. A different value Coodra did not write means another collector. */
const CLAUDE_ROUTING_KEYS = [
  'OTEL_LOGS_EXPORTER',
  'OTEL_EXPORTER_OTLP_LOGS_ENDPOINT',
  'OTEL_EXPORTER_OTLP_ENDPOINT',
  'OTEL_EXPORTER_OTLP_LOGS_PROTOCOL',
  'OTEL_EXPORTER_OTLP_PROTOCOL',
] as const;

/**
 * Codex block. `tool_result.max_bytes = 0`, `log_agent_responses` and `log_guardian_assessments` suppress
 * content at the producer (Codex otherwise exports tool arguments/output); Coodra's receiver discards
 * content regardless. Byte-identical to the block used for the 23 November 2026 desktop verification.
 */
export function codexManagedBlock(port: number): string {
  return [
    CODEX_BLOCK_BEGIN,
    '[otel]',
    'environment = "dev"',
    'log_user_prompt = false',
    'log_agent_responses = false',
    'log_guardian_assessments = false',
    'tool_result = { max_bytes = 0 }',
    `exporter = { otlp-http = { endpoint = "http://127.0.0.1:${port}/telemetry/codex/v1/logs", protocol = "json" } }`,
    CODEX_BLOCK_END,
  ].join('\n');
}

interface Ledger {
  claude_code?: { path: string; env: Record<string, string> };
  codex?: { path: string; blockSha256: string };
}

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

/** Why a file did not parse, without the parser's message: it quotes file content, which may hold credentials. */
function parseFailure(err: unknown): string {
  const line = (err as { line?: unknown } | null)?.line;
  return typeof line === 'number' ? `syntax error on line ${line}` : 'syntax error';
}

function readLedger(path: string): Ledger {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown;
    return parsed !== null && typeof parsed === 'object' ? (parsed as Ledger) : {};
  } catch {
    return {};
  }
}

function atomicWrite(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, content, 'utf8');
  renameSync(tmp, path);
}

function writeLedger(path: string, ledger: Ledger, dryRun: boolean): void {
  if (dryRun) return;
  if (ledger.claude_code === undefined && ledger.codex === undefined) {
    if (existsSync(path)) atomicWrite(path, '{}\n');
    return;
  }
  atomicWrite(path, `${JSON.stringify(ledger, null, 2)}\n`);
}

function readJsonObject(path: string): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  if (!existsSync(path)) return { ok: true, value: {} };
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown;
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed))
      return { ok: false, error: 'not a JSON object' };
    return { ok: true, value: parsed as Record<string, unknown> };
  } catch (err) {
    return { ok: false, error: err instanceof SyntaxError ? parseFailure(err) : String(err) };
  }
}

function envOf(settings: Record<string, unknown>): Record<string, unknown> {
  const env = settings.env;
  return env !== null && typeof env === 'object' && !Array.isArray(env) ? { ...(env as Record<string, unknown>) } : {};
}

/** Managed (system) settings that set any telemetry/exporter key: Coodra must not compete with them. */
function managedTelemetryOverride(paths: HarnessConfigPaths): string | null {
  for (const path of paths.claudeManagedSettingsPaths) {
    const read = readJsonObject(path);
    if (!read.ok) continue;
    const env = envOf(read.value);
    if (Object.keys(env).some((k) => k === 'CLAUDE_CODE_ENABLE_TELEMETRY' || k.startsWith('OTEL_'))) return path;
  }
  return null;
}

export function configureClaudeTelemetry(
  paths: HarnessConfigPaths,
  port: number,
  dryRun = false,
): HarnessConfigOutcome {
  const path = paths.claudeSettingsPath;
  const base = { harness: 'claude_code' as const, path };
  const managed = managedTelemetryOverride(paths);
  if (managed !== null)
    return {
      ...base,
      action: 'conflict',
      notes: `managed settings at ${managed} already configure telemetry; Coodra left Claude Code unchanged`,
    };
  const read = readJsonObject(path);
  if (!read.ok) return { ...base, action: 'error', notes: `could not parse ${path} (${read.error}); left unchanged` };
  const ledger = readLedger(paths.ledgerPath);
  const owned = ledger.claude_code?.env ?? {};
  const env = envOf(read.value);
  const wanted = claudeManagedEnv(port);

  for (const key of CLAUDE_ROUTING_KEYS) {
    const current = env[key];
    if (current === undefined || current === wanted[key] || current === owned[key]) continue;
    return {
      ...base,
      action: 'conflict',
      notes: `${key} is already set to a different value by another configuration; Coodra did not redirect it`,
    };
  }

  const nextOwned: Record<string, string> = {};
  let changed = false;
  for (const [key, value] of Object.entries(wanted)) {
    const current = env[key];
    // A key set by the user to another value (and not by Coodra) is respected, e.g. an explicit content opt-in
    // that the receiver discards anyway. Only routing keys are conflicts (checked above).
    if (current !== undefined && current !== value && current !== owned[key]) continue;
    if (current !== value) {
      env[key] = value;
      changed = true;
    }
    nextOwned[key] = value;
  }
  if (changed && !dryRun) atomicWrite(path, `${JSON.stringify({ ...read.value, env }, null, 2)}\n`);
  writeLedger(paths.ledgerPath, { ...ledger, claude_code: { path, env: nextOwned } }, dryRun);
  return {
    ...base,
    action: changed ? 'wrote' : 'unchanged',
    notes: changed ? 'set metadata-only OTLP log export to the local receiver' : 'already configured',
  };
}

export function unconfigureClaudeTelemetry(
  paths: HarnessConfigPaths,
  port: number,
  dryRun = false,
): HarnessConfigOutcome {
  const path = paths.claudeSettingsPath;
  const base = { harness: 'claude_code' as const, path };
  const ledger = readLedger(paths.ledgerPath);
  const read = readJsonObject(path);
  if (!read.ok) return { ...base, action: 'error', notes: `could not parse ${path} (${read.error}); left unchanged` };
  const env = envOf(read.value);
  // Without a ledger (e.g. ~/.coodra deleted by hand), only an exact Coodra endpoint identifies our settings;
  // then remove just the keys still holding the values Coodra generates.
  const generated = claudeManagedEnv(port);
  const owned =
    ledger.claude_code?.env ??
    (env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT === generated.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT ? generated : undefined);
  if (owned === undefined)
    return { ...base, action: 'absent', notes: 'no Coodra-managed Claude Code telemetry settings' };
  const kept: string[] = [];
  let removed = 0;
  for (const [key, value] of Object.entries(owned)) {
    if (env[key] === value) {
      delete env[key];
      removed++;
    } else if (env[key] !== undefined) kept.push(key);
  }
  if (removed > 0 && !dryRun) {
    const next: Record<string, unknown> = { ...read.value, env };
    if (Object.keys(env).length === 0) delete next.env;
    atomicWrite(path, `${JSON.stringify(next, null, 2)}\n`);
  }
  const { claude_code: _dropped, ...rest } = ledger;
  writeLedger(paths.ledgerPath, rest, dryRun);
  return {
    ...base,
    action: removed > 0 ? 'removed' : 'unchanged',
    notes:
      kept.length > 0
        ? `removed Coodra telemetry settings; kept ${kept.join(', ')} because they were changed after Coodra set them`
        : removed > 0
          ? 'removed Coodra telemetry settings'
          : 'Coodra telemetry settings were already gone',
  };
}

interface CodexBlock {
  /**
   * The block as Coodra wrote it when nothing inside it was edited; otherwise everything between the markers.
   * Line endings are normalised to LF; the offsets below index the file as it is on disk.
   */
  readonly block: string;
  /** Character ranges Coodra owns in the file. */
  readonly start: number;
  readonly headEnd: number;
  readonly endMarker: { start: number; end: number } | null;
}

const lf = (s: string) => s.replace(/\r\n?/g, '\n');

const firstStatement = (text: string) =>
  text
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line !== '' && !line.startsWith('#'));

/** Why `next` must not be written, or null when it is valid TOML. */
function invalidToml(next: string): string | null {
  try {
    parseToml(next);
    return null;
  } catch (err) {
    return parseFailure(err);
  }
}

/**
 * Whether text following the generated `[otel]` lines changes `[otel]`: a key before the first table
 * header extends it, and so does any `otel.*` table, wherever it sits. Unparseable text counts as an edit.
 */
function editsOtel(tail: string): boolean {
  const first = firstStatement(tail);
  if (first === undefined) return false;
  if (!first.startsWith('[')) return true;
  try {
    return (parseToml(tail) as Record<string, unknown>).otel !== undefined;
  } catch {
    return true;
  }
}

/**
 * Codex appends its own tables (hook approvals, UI state) after the last table it knows about, which can
 * put them between Coodra's markers. Ownership therefore covers the begin marker with the generated
 * `[otel]` lines, plus the end marker, and nothing in between. Keys or tables added to `[otel]` count as
 * an edit.
 */
function findCodexBlock(text: string): CodexBlock | null {
  const start = text.indexOf(CODEX_BLOCK_BEGIN);
  if (start < 0) return null;
  // The whole marker line is Coodra's, so a note added after the marker goes with it.
  const marker = new RegExp(`^[ \\t]*${CODEX_BLOCK_END}[^\\r\\n]*`, 'm').exec(text.slice(start));
  const endMarker =
    marker === null ? null : { start: start + marker.index, end: start + marker.index + marker[0].length };

  const headLines = codexManagedBlock(0).split('\n').length - 1;
  const head = text.slice(start).split('\n').slice(0, headLines).join('\n');
  const headEnd = start + head.length;
  const between = lf(text.slice(headEnd, endMarker?.start));
  // With no table between the markers, a key just below the end marker still belongs to `[otel]`.
  const below = endMarker !== null && firstStatement(between) === undefined ? lf(text.slice(endMarker.end)) : '';
  const belowKey = firstStatement(below);
  if (belowKey !== undefined && !belowKey.startsWith('['))
    return { block: lf(text.slice(start)), start, headEnd, endMarker };
  if (!editsOtel(between)) return { block: lf(`${head}\n${CODEX_BLOCK_END}`), start, headEnd, endMarker };

  if (endMarker === null) return null;
  return { block: lf(text.slice(start, endMarker.end)), start, headEnd: endMarker.end, endMarker: null };
}

export function configureCodexTelemetry(paths: HarnessConfigPaths, port: number, dryRun = false): HarnessConfigOutcome {
  const path = paths.codexConfigPath;
  const base = { harness: 'codex' as const, path };
  const text = existsSync(path) ? readFileSync(path, 'utf8') : '';
  const wanted = codexManagedBlock(port);
  const ledger = readLedger(paths.ledgerPath);
  const existing = findCodexBlock(text);
  if (existing !== null) {
    if (existing.block === wanted) {
      writeLedger(paths.ledgerPath, { ...ledger, codex: { path, blockSha256: sha256(wanted) } }, dryRun);
      return { ...base, action: 'unchanged', notes: 'Coodra telemetry block already present' };
    }
    if (ledger.codex?.blockSha256 === sha256(existing.block)) {
      // Coodra wrote it (e.g. a different port); regenerate in place, keeping anything Codex added.
      // `headEnd` sits before the last line's `\n`, so a CRLF file keeps its `\r` inside the owned range.
      const crlf = text.slice(existing.start, existing.headEnd).endsWith('\r');
      const lines = wanted.slice(0, wanted.lastIndexOf('\n'));
      const head = crlf ? `${lines.replace(/\n/g, '\r\n')}\r` : lines;
      const next = text.slice(0, existing.start) + head + text.slice(existing.headEnd);
      const invalid = invalidToml(next);
      if (invalid !== null)
        return { ...base, action: 'error', notes: `updated config would not parse (${invalid}); left unchanged` };
      if (!dryRun) atomicWrite(path, next);
      writeLedger(paths.ledgerPath, { ...ledger, codex: { path, blockSha256: sha256(wanted) } }, dryRun);
      return { ...base, action: 'wrote', notes: 'updated the Coodra telemetry block' };
    }
    return {
      ...base,
      action: 'kept',
      notes: 'a Coodra telemetry block exists but was edited by hand; left as is (remove it to let Coodra manage it)',
    };
  }
  let parsed: Record<string, unknown>;
  try {
    parsed = parseToml(text) as Record<string, unknown>;
  } catch (err) {
    return {
      ...base,
      action: 'error',
      notes: `could not parse ${path} (${parseFailure(err)}); left unchanged`,
    };
  }
  if (parsed.otel !== undefined)
    return {
      ...base,
      action: 'conflict',
      notes: 'an [otel] table already configures Codex telemetry; Coodra did not redirect it',
    };
  const sep = text.length === 0 || text.endsWith('\n\n') ? '' : text.endsWith('\n') ? '\n' : '\n\n';
  const next = `${text}${sep}${wanted}\n`;
  const invalid = invalidToml(next);
  if (invalid !== null)
    return { ...base, action: 'error', notes: `generated config would not parse (${invalid}); left unchanged` };
  if (!dryRun) atomicWrite(path, next);
  writeLedger(paths.ledgerPath, { ...ledger, codex: { path, blockSha256: sha256(wanted) } }, dryRun);
  return { ...base, action: 'wrote', notes: 'added a metadata-only OTLP exporter block for the local receiver' };
}

export function unconfigureCodexTelemetry(
  paths: HarnessConfigPaths,
  port: number,
  dryRun = false,
): HarnessConfigOutcome {
  const path = paths.codexConfigPath;
  const base = { harness: 'codex' as const, path };
  const ledger = readLedger(paths.ledgerPath);
  const text = existsSync(path) ? readFileSync(path, 'utf8') : '';
  const existing = findCodexBlock(text);
  const { codex: _dropped, ...rest } = ledger;
  if (existing === null) {
    writeLedger(paths.ledgerPath, rest, dryRun);
    return { ...base, action: 'absent', notes: 'no Coodra telemetry block in Codex config' };
  }
  const ours = existing.block === codexManagedBlock(port) || ledger.codex?.blockSha256 === sha256(existing.block);
  if (!ours) {
    writeLedger(paths.ledgerPath, rest, dryRun);
    return { ...base, action: 'kept', notes: 'the Coodra telemetry block was edited by hand; left in place' };
  }
  // Take out the end marker and the owned lines; whatever Codex put between them stays.
  const marker = existing.endMarker;
  const between = marker === null ? null : text.slice(existing.headEnd, marker.start);
  let after: string;
  if (marker === null) after = text.slice(0, existing.start) + text.slice(existing.headEnd);
  else if (between?.trim() === '') after = text.slice(0, existing.start) + text.slice(marker.end);
  else {
    const kept = between?.replace(/^(\r?\n)+/, '') ?? '';
    after = text.slice(0, existing.start) + kept + text.slice(marker.end).replace(/^\r?\n/, '');
  }
  after = after.replace(/(\r?\n){3,}$/, '$1').replace(/^(\r?\n)+$/, '');
  if (after.length > 0 && !after.endsWith('\n')) after += '\n';
  const invalid = invalidToml(after);
  if (invalid !== null)
    return {
      ...base,
      action: 'error',
      notes: `config would not parse without the Coodra block (${invalid}); left unchanged`,
    };
  if (!dryRun) atomicWrite(path, after);
  writeLedger(paths.ledgerPath, rest, dryRun);
  return { ...base, action: 'removed', notes: 'removed the Coodra telemetry block' };
}

/** What each harness config currently says, without writing. */
export function inspectHarnessTelemetry(
  paths: HarnessConfigPaths,
  port: number,
): Record<TelemetryHarness, 'configured' | 'not_configured' | 'other_exporter' | 'edited' | 'unreadable'> {
  let claude: 'configured' | 'not_configured' | 'other_exporter' | 'unreadable' = 'not_configured';
  const read = readJsonObject(paths.claudeSettingsPath);
  if (!read.ok) claude = 'unreadable';
  else {
    const env = envOf(read.value);
    const wanted = claudeManagedEnv(port);
    if (env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT === wanted.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT) claude = 'configured';
    else if (CLAUDE_ROUTING_KEYS.some((k) => env[k] !== undefined)) claude = 'other_exporter';
  }
  if (managedTelemetryOverride(paths) !== null) claude = 'other_exporter';

  let codex: 'configured' | 'not_configured' | 'other_exporter' | 'edited' | 'unreadable' = 'not_configured';
  const text = existsSync(paths.codexConfigPath) ? readFileSync(paths.codexConfigPath, 'utf8') : '';
  const block = findCodexBlock(text);
  if (block !== null) codex = block.block === codexManagedBlock(port) ? 'configured' : 'edited';
  else {
    try {
      if ((parseToml(text) as Record<string, unknown>).otel !== undefined) codex = 'other_exporter';
    } catch {
      codex = 'unreadable';
    }
  }
  return { claude_code: claude, codex };
}

export type TelemetryChoice = 'enabled' | 'disabled' | 'unset';

/**
 * Applies the machine telemetry choice to the harness exporters Coodra manages. Used by install,
 * `coodra agent add`, `coodra telemetry enable|disable` and uninstall so they cannot drift.
 */
export function applyHarnessTelemetry(
  mode: 'configure' | 'unconfigure',
  harnesses: readonly TelemetryHarness[],
  paths: HarnessConfigPaths,
  port: number,
  dryRun = false,
): HarnessConfigOutcome[] {
  return harnesses.map((harness) => {
    try {
      if (harness === 'claude_code')
        return mode === 'configure'
          ? configureClaudeTelemetry(paths, port, dryRun)
          : unconfigureClaudeTelemetry(paths, port, dryRun);
      return mode === 'configure'
        ? configureCodexTelemetry(paths, port, dryRun)
        : unconfigureCodexTelemetry(paths, port, dryRun);
    } catch (err) {
      return {
        harness,
        path: harness === 'claude_code' ? paths.claudeSettingsPath : paths.codexConfigPath,
        action: 'error' as const,
        notes: err instanceof Error ? err.message : String(err),
      };
    }
  });
}

/** Detected agent ids (`detectIDE`) that have a native telemetry exporter Coodra can manage. */
export function telemetryHarnessesFor(agents: readonly string[]): TelemetryHarness[] {
  const out: TelemetryHarness[] = [];
  if (agents.includes('claude')) out.push('claude_code');
  if (agents.includes('codex')) out.push('codex');
  return out;
}
