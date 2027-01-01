import {
  chmodSync,
  copyFileSync,
  constants as fsConstants,
  lstatSync,
  readdirSync,
  readFileSync,
  renameSync,
  truncateSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { gzipSync } from 'node:zlib';

/**
 * Size, count and age limits for the log files Coodra services write.
 *
 * The operating system (launchd, systemd, Task Scheduler or the fallback
 * spawner) owns the open file handle, so rotation copies the file and
 * truncates it in place rather than renaming it. The service rotates its own
 * log with synchronous calls, so none of its own writes can land between the
 * copy and the truncate. A different process appending to the same file could
 * lose lines in that window, so a file must have exactly one writer, and that
 * writer rotates it. Output from another program goes through `coodra`'s log
 * relay, which owns the file on its behalf.
 *
 * This module deliberately does not use the logger: a failure to rotate must
 * not write into the file that is failing, recursively.
 */

export interface LogRotationSettings {
  readonly maxBytes: number;
  readonly maxFiles: number;
  readonly maxAgeDays: number;
  readonly compress: boolean;
}

export const LOG_ROTATION_DEFAULTS: LogRotationSettings = {
  maxBytes: 10 * 1024 * 1024,
  maxFiles: 5,
  maxAgeDays: 7,
  compress: true,
};

const LIMITS = {
  maxBytes: { env: 'COODRA_LOG_MAX_BYTES', min: 64 * 1024, max: 1024 * 1024 * 1024 },
  maxFiles: { env: 'COODRA_LOG_MAX_FILES', min: 1, max: 50 },
  maxAgeDays: { env: 'COODRA_LOG_MAX_AGE_DAYS', min: 1, max: 365 },
} as const;

/**
 * A file this many times over the limit the first time rotation sees it is
 * existing history and is never deleted. Later bursts get no such exemption.
 */
const PRESERVE_FACTOR = 5;
const CHECK_INTERVAL_MS = 30_000;
const DIAGNOSTIC_INTERVAL_MS = 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

export function readLogRotationSettings(env: NodeJS.ProcessEnv): {
  readonly settings: LogRotationSettings;
  readonly warnings: string[];
} {
  const warnings: string[] = [];
  const read = (key: keyof typeof LIMITS): number => {
    const { env: name, min, max } = LIMITS[key];
    const raw = env[name];
    if (raw === undefined || raw === '') return LOG_ROTATION_DEFAULTS[key];
    const value = Number(raw);
    if (!Number.isInteger(value) || value < min || value > max) {
      warnings.push(`${name} must be a whole number from ${min} to ${max}; using ${LOG_ROTATION_DEFAULTS[key]}`);
      return LOG_ROTATION_DEFAULTS[key];
    }
    return value;
  };
  const rawCompress = env.COODRA_LOG_COMPRESS;
  let compress = LOG_ROTATION_DEFAULTS.compress;
  if (rawCompress === '0' || rawCompress === 'false') compress = false;
  else if (rawCompress !== undefined && !['', '1', 'true'].includes(rawCompress)) {
    warnings.push('COODRA_LOG_COMPRESS must be 0, 1, true or false; using true');
  }
  return {
    settings: {
      maxBytes: read('maxBytes'),
      maxFiles: read('maxFiles'),
      maxAgeDays: read('maxAgeDays'),
      compress,
    },
    warnings,
  };
}

export interface RotationOutcome {
  readonly rotated: string | null;
  readonly removed: string[];
  /** A system error code such as `ENOSPC`. Never a message: messages carry paths. */
  readonly error: string | null;
}

export function rotateLogOnce(activePath: string, settings: LogRotationSettings, now = new Date()): RotationOutcome {
  let rotated: string | null = null;
  let error: string | null = null;
  try {
    rotated = rotateIfOversized(activePath, settings, now);
  } catch (err) {
    error = errorCode(err);
  }
  let removed: string[] = [];
  try {
    removed = removeExpired(activePath, settings, now);
  } catch (err) {
    error ??= errorCode(err);
  }
  return { rotated, removed, error };
}

function rotateIfOversized(activePath: string, settings: LogRotationSettings, now: Date): string | null {
  const stat = lstatIfPresent(activePath);
  // A link could point anywhere, so it is never copied or truncated.
  if (stat !== null && !stat.isFile()) return null;
  if (stat === null || stat.size < settings.maxBytes) {
    rememberSeen(activePath);
    return null;
  }

  const preserve = stat.size > settings.maxBytes * PRESERVE_FACTOR && !seenBefore(activePath);
  const stamp = now.toISOString().replace(/[-:.]/g, '');
  const prefix = preserve ? `${activePath}.preserved-${stamp}` : `${activePath}.${stamp}`;
  let archive = prefix;
  for (let n = 1; lstatIfPresent(archive) !== null || lstatIfPresent(`${archive}.gz`) !== null; n++) {
    archive = `${prefix}-${n}`;
  }

  const recorded = lstatIfPresent(rotationStatePath(activePath)) !== null;
  const { generation } = readRotationState(activePath);
  try {
    copyFileSync(activePath, archive, fsConstants.COPYFILE_EXCL);
    chmodSync(archive, 0o600);
    // Odd while the file is being emptied, then the next even number.
    publishGeneration(activePath, generation + 1);
    truncateSync(activePath, 0);
  } catch (err) {
    // The active file still has everything; drop the partial or duplicate copy.
    removeQuietly(archive);
    if (recorded) publishGeneration(activePath, generation);
    else removeQuietly(rotationStatePath(activePath));
    throw err;
  }
  publishGeneration(activePath, generation + 2);

  if (!settings.compress || preserve) return archive;
  try {
    writeFileSync(`${archive}.gz`, gzipSync(readFileSync(archive)), { flag: 'wx', mode: 0o600 });
  } catch (err) {
    removeQuietly(`${archive}.gz`);
    throw err;
  }
  removeQuietly(archive);
  return `${archive}.gz`;
}

/**
 * Beside each managed log: its existence records that rotation has seen the
 * file, and its number counts rotations so that followers can tell. The leading
 * dot keeps it apart from the archives. It survives restarts.
 */
const rotationStatePath = (activePath: string): string =>
  join(dirname(activePath), `.${basename(activePath)}.rotation-state`);

/** An odd number older than this was left by a process that died mid-rotation. */
const STALE_ROTATION_MS = 2000;

/** What followers read. Zero for a file that has never been rotated. */
export function readRotationState(activePath: string): { readonly generation: number; readonly rotating: boolean } {
  try {
    const path = rotationStatePath(activePath);
    const value = Number(readFileSync(path, 'utf8').trim());
    if (!Number.isSafeInteger(value) || value < 0) return { generation: 0, rotating: false };
    const rotating = value % 2 === 1 && Date.now() - lstatSync(path).mtimeMs < STALE_ROTATION_MS;
    // A stale odd number counts as finished.
    return { generation: value % 2 === 1 && !rotating ? value + 1 : value, rotating };
  } catch {
    return { generation: 0, rotating: false };
  }
}

function publishGeneration(activePath: string, generation: number): void {
  const path = rotationStatePath(activePath);
  try {
    removeQuietly(`${path}.tmp`);
    writeFileSync(`${path}.tmp`, `${generation}\n`, { flag: 'wx', mode: 0o600 });
    renameSync(`${path}.tmp`, path);
  } catch {
    // Followers fall back to comparing content; rotation must still happen.
  }
}

function rememberSeen(activePath: string): void {
  try {
    writeFileSync(rotationStatePath(activePath), '0\n', { flag: 'wx', mode: 0o600 });
  } catch {
    // Already recorded, or not writable; a preserved archive also counts as the record.
  }
}

function seenBefore(activePath: string): boolean {
  if (lstatIfPresent(rotationStatePath(activePath)) !== null) return true;
  const prefix = `${basename(activePath)}.preserved-`;
  return readdirSync(dirname(activePath)).some((name) => name.startsWith(prefix));
}

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Removes only this log's own rotated archives, by exact name, and never follows links. */
function removeExpired(activePath: string, settings: LogRotationSettings, now: Date): string[] {
  const dir = dirname(activePath);
  const pattern = new RegExp(
    `^${escapeRegExp(basename(activePath))}\\.(\\d{4})(\\d{2})(\\d{2})T(\\d{2})(\\d{2})(\\d{2})(\\d{3})Z(?:-\\d+)?(?:\\.gz)?$`,
  );
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (err) {
    if (errorCode(err) === 'ENOENT') return [];
    throw err;
  }
  const archives = names
    .map((name) => ({ name, match: pattern.exec(name) }))
    .filter((entry): entry is { name: string; match: RegExpExecArray } => entry.match !== null)
    .filter((entry) => lstatIfPresent(join(dir, entry.name))?.isFile() === true)
    .map(({ name, match }) => {
      const [, y, mo, d, h, mi, s, ms] = match;
      return {
        name,
        time: Date.UTC(+(y ?? 0), +(mo ?? 1) - 1, +(d ?? 1), +(h ?? 0), +(mi ?? 0), +(s ?? 0), +(ms ?? 0)),
      };
    })
    .sort((a, b) => b.time - a.time || b.name.localeCompare(a.name));

  const oldest = now.getTime() - settings.maxAgeDays * DAY_MS;
  const removed: string[] = [];
  archives.forEach((archive, index) => {
    if (index < settings.maxFiles && archive.time >= oldest) return;
    unlinkSync(join(dir, archive.name));
    removed.push(archive.name);
  });
  return removed;
}

function lstatIfPresent(path: string) {
  try {
    return lstatSync(path);
  } catch (err) {
    if (errorCode(err) === 'ENOENT') return null;
    throw err;
  }
}

function removeQuietly(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // Nothing to remove, or nothing we can do about it.
  }
}

function errorCode(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^[A-Z0-9_]{1,32}$/.test(code) ? code : 'UNKNOWN';
}

export interface LogRotationHandle {
  readonly check: () => RotationOutcome;
  readonly stop: () => void;
}

/**
 * Rotate `activePath` now and every 30 seconds. Failures are reported on
 * stderr at most once an hour per error code, and never thrown.
 */
export function startLogRotation(
  activePath: string,
  env: NodeJS.ProcessEnv = process.env,
  options: { readonly intervalMs?: number; readonly report?: (line: string) => void } = {},
): LogRotationHandle {
  const { settings, warnings } = readLogRotationSettings(env);
  const report = options.report ?? ((line: string) => void process.stderr.write(line));
  const lastReported = new Map<string, number>();
  const say = (event: string, detail: string): void => {
    try {
      report(`${JSON.stringify({ level: 'warn', time: new Date().toISOString(), event, detail })}\n`);
    } catch {
      // A broken stderr must not take the service down.
    }
  };
  for (const warning of warnings) say('log_rotation_setting_ignored', warning);

  const check = (): RotationOutcome => {
    const outcome = rotateLogOnce(activePath, settings);
    if (outcome.error !== null) {
      const now = Date.now();
      if (now - (lastReported.get(outcome.error) ?? 0) >= DIAGNOSTIC_INTERVAL_MS) {
        lastReported.set(outcome.error, now);
        say('log_rotation_failed', outcome.error);
      }
    }
    return outcome;
  };
  check();
  const timer = setInterval(check, options.intervalMs ?? CHECK_INTERVAL_MS);
  timer.unref();
  return { check, stop: () => clearInterval(timer) };
}

/** Start rotating the file the service manager redirects this process into, when it told us which. */
export function startServiceLogRotation(env: NodeJS.ProcessEnv = process.env): LogRotationHandle | null {
  const path = env.COODRA_LOG_FILE;
  return path === undefined || path === '' ? null : startLogRotation(path, env);
}
