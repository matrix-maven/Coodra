import { closeSync, type FSWatcher, openSync, readSync, statSync, watch } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { LogCursor } from '@coodra/shared/log-follow';

/**
 * `apps/web/lib/log-tail.ts` — server-only helpers for the M04 Phase 2
 * S11 logs surface.
 *
 * `readLastLines(path, n)` reads the last `n` lines of a file without
 * loading the whole file into memory — important for `mcp-server.log`
 * which can grow into the tens of megabytes (216k lines on the dev
 * box already). Strategy: open the file, seek to end, read backwards
 * in 16KB chunks, count newlines until `n` are seen, slice off the
 * last partial line, and return the joined slice.
 *
 * `watchTail(opts)` is the SSE workhorse: from a starting byte offset it
 * delivers new lines, restarting at the top when the file is rotated.
 *
 * Service whitelist + log path mapping is centralised in
 * `LOG_FILES`. Only files in this map are reachable from the web UI;
 * any other slug returns null.
 */

export const LOG_SERVICES = ['mcp-server', 'web', 'sync-daemon'] as const;
export type LogService = (typeof LOG_SERVICES)[number];

export function isLogService(s: string): s is LogService {
  return (LOG_SERVICES as ReadonlyArray<string>).includes(s);
}

/**
 * Resolves the on-disk log path for a service. Honors
 * `COODRA_LOGS_DIR` (test override); else `~/.coodra/logs/`.
 */
export function logPathFor(service: LogService): string {
  const root = process.env.COODRA_LOGS_DIR ?? join(homedir(), '.coodra', 'logs');
  return join(root, `${service}.log`);
}

const READ_CHUNK = 16 * 1024;

export interface ReadLastLinesResult {
  /** Lines in chronological order (oldest first). */
  readonly lines: ReadonlyArray<string>;
  /** Byte offset to use as the starting point for tailing. */
  readonly endOffset: number;
  /** Set when the file does not exist or is unreadable. */
  readonly missing?: boolean;
}

export function readLastLines(path: string, n: number): ReadLastLinesResult {
  let size = 0;
  try {
    size = statSync(path).size;
  } catch {
    return { lines: [], endOffset: 0, missing: true };
  }
  if (n <= 0 || size === 0) return { lines: [], endOffset: size };

  const fd = openSync(path, 'r');
  try {
    let position = size;
    let collected = '';
    let newlineCount = 0;
    const buf = Buffer.alloc(READ_CHUNK);
    // Walk backwards in READ_CHUNK chunks until we have n+1 newlines (so
    // we can drop the partial first line) or until we hit BOF.
    while (position > 0 && newlineCount <= n) {
      const readBytes = Math.min(READ_CHUNK, position);
      position -= readBytes;
      readSync(fd, buf, 0, readBytes, position);
      const chunk = buf.subarray(0, readBytes).toString('utf8');
      collected = chunk + collected;
      newlineCount = (collected.match(/\n/g) ?? []).length;
    }
    // Strip a trailing newline if present so the split doesn't yield an
    // empty tail entry.
    if (collected.endsWith('\n')) collected = collected.slice(0, -1);
    const allLines = collected.split('\n');
    const lines = allLines.slice(-n);
    return { lines, endOffset: size };
  } finally {
    closeSync(fd);
  }
}

/** Complete new lines at the cursor; a partial last line waits for the next read. */
function takeLines(cursor: LogCursor): string[] {
  const data = cursor.pending();
  const end = data.lastIndexOf('\n');
  if (end < 0) return [];
  const lines = data
    .subarray(0, end)
    .toString('utf8')
    .split('\n')
    .filter((line) => line.length > 0);
  cursor.consume(data, end + 1);
  return lines;
}

/**
 * Watches the log file for changes and invokes `onChange` with the
 * appended lines. Returns a teardown function the caller MUST invoke
 * to release the watcher when the SSE connection closes.
 *
 * Falls back to a 1000ms polling interval when fs.watch isn't
 * supported on the platform / filesystem (NFS, WSL2 sometimes).
 */
export interface WatchOptions {
  readonly path: string;
  readonly fromOffset: number;
  readonly onLines: (lines: ReadonlyArray<string>, newOffset: number) => void;
  readonly pollMs?: number;
}

export function watchTail(opts: WatchOptions): () => void {
  const cursor = new LogCursor(opts.path, opts.fromOffset);
  let watcher: FSWatcher | null = null;
  let pollTimer: NodeJS.Timeout | null = null;
  let closed = false;
  const debounce = setTimeoutDebounce(60);

  function pump() {
    if (closed) return;
    const lines = takeLines(cursor);
    if (lines.length > 0) opts.onLines(lines, cursor.offset);
  }

  try {
    watcher = watch(opts.path, () => {
      debounce(pump);
    });
    // fs.watch doesn't fire for files that don't yet exist; if the
    // log file appears later we'll catch it on the parent dir's
    // watcher fallback. Skipped here for simplicity — log paths
    // typically already exist in solo mode.
  } catch {
    watcher = null;
  }

  // Always run a low-frequency safety poll so missed fs.watch events
  // (and the rotation detection in LogCursor) eventually
  // surface.
  pollTimer = setInterval(pump, opts.pollMs ?? 1500);

  // Initial pump in case lines have already accumulated since the
  // caller computed `fromOffset`.
  pump();

  return () => {
    closed = true;
    if (pollTimer !== null) clearInterval(pollTimer);
    if (watcher !== null) watcher.close();
  };
}

function setTimeoutDebounce(ms: number): (fn: () => void) => void {
  let pending: NodeJS.Timeout | null = null;
  return (fn: () => void) => {
    if (pending !== null) clearTimeout(pending);
    pending = setTimeout(() => {
      pending = null;
      fn();
    }, ms);
  };
}
