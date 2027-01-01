/**
 * Queue failures described without their content.
 *
 * Parser and database errors quote the value they choked on ("Unexpected token
 * … is not valid JSON", "Failed query … params: …"), and job payloads can hold
 * prompt or tool content. Only a fixed phrase and an error code may be stored
 * in `pending_jobs.last_error`, logged or shown.
 */

export type FailureCategory =
  | 'none'
  | 'invalid_payload'
  | 'unsupported_version'
  | 'unknown_queue'
  | 'destination_conflict'
  | 'missing_dependency'
  | 'constraint_violation'
  | 'database_busy'
  | 'storage_error'
  | 'other';

const codeOf = (value: unknown): string | null => {
  const code = (value as { code?: unknown } | null | undefined)?.code;
  return typeof code === 'string' && /^[A-Z0-9_]{1,48}$/.test(code) ? code : null;
};

/** Safe text for a thrown error: a fixed phrase, plus the error code when there is one. */
export function describeError(error: unknown): string {
  const cause = (error as { cause?: unknown } | null | undefined)?.cause;
  const code = codeOf(cause) ?? codeOf(error);
  const message = [error, cause].map((e) => (e instanceof Error ? e.message : '')).join(' ');
  const seen = `${code ?? ''} ${message}`;
  const phrase = /FOREIGN.?KEY/i.test(seen)
    ? 'FOREIGN KEY constraint failed'
    : /UNIQUE|NOT.?NULL|CHECK constraint|CONSTRAINT/i.test(seen)
      ? 'constraint failed'
      : /SQLITE_BUSY|database is locked/i.test(seen)
        ? 'database is locked'
        : /SQLITE_FULL|SQLITE_IOERR|SQLITE_READONLY|ENOSPC|EACCES|EPERM/i.test(seen)
          ? 'storage error'
          : /row not found/i.test(seen)
            ? 'row not found'
            : 'unclassified error';
  return code === null ? phrase : `${phrase} (${code})`;
}

/** The category of a stored `last_error`, safe to show whatever the text holds. */
export function categorizeFailure(lastError: string | null): FailureCategory {
  if (lastError === null || lastError === '') return 'none';
  const text = lastError.replace(/^\[replay\] /, '');
  if (/unsupported payload version/i.test(text)) return 'unsupported_version';
  if (/unknown queue|wrong_queue/i.test(text)) return 'unknown_queue';
  if (/destination conflict/i.test(text)) return 'destination_conflict';
  if (/payload (not|missing)|not valid JSON|not a JSON object|missing required|unknown channel/i.test(text)) {
    return 'invalid_payload';
  }
  if (/FOREIGN KEY|row not found/i.test(text)) return 'missing_dependency';
  if (/constraint/i.test(text)) return 'constraint_violation';
  if (/SQLITE_BUSY|database is locked/i.test(text)) return 'database_busy';
  if (/SQLITE_FULL|SQLITE_IOERR|SQLITE_READONLY|ENOSPC|EACCES|EPERM|storage error/i.test(text)) return 'storage_error';
  return 'other';
}
