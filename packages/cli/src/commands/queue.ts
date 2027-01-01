import { access } from 'node:fs/promises';

import { EXIT_OK, EXIT_USER_ACTION_REQUIRED, EXIT_USER_RECOVERABLE } from '../exit-codes.js';
import { resolveCoodraDataDb, resolveCoodraHome } from '../lib/coodra-home.js';
import { openLocalDb } from '../lib/open-local-db.js';
import { inspectJob, type JobReport, listJobs, queueStatus, replayJob } from '../lib/queue/recovery.js';
import { pc } from '../ui/index.js';

/**
 * `coodra queue <status|list|inspect|replay>` — diagnose the local outbox and
 * recover one dead-lettered job at a time (COOD-125).
 */

export interface QueueOptions {
  readonly json?: boolean;
  readonly dead?: boolean;
  readonly limit?: string;
  readonly dryRun?: boolean;
}

export interface QueueIO {
  readonly writeStdout: (chunk: string) => void;
  readonly writeStderr: (chunk: string) => void;
  readonly exit: (code: number) => never;
  readonly coodraHome?: string;
}

export const DEFAULT_QUEUE_IO: QueueIO = {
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

export type QueueAction = 'status' | 'list' | 'inspect' | 'replay';

export async function runQueueCommand(
  action: QueueAction,
  jobId: string | undefined,
  options: QueueOptions,
  io: QueueIO = DEFAULT_QUEUE_IO,
): Promise<void> {
  const dbPath = resolveCoodraDataDb(io.coodraHome ?? resolveCoodraHome());
  const fail = (message: string, code: number): void => {
    if (options.json === true) io.writeStdout(`${JSON.stringify({ ok: false, error: message })}\n`);
    else io.writeStderr(`${pc.red('error')}: ${message}\n`);
    io.exit(code);
  };

  let limit: number | undefined;
  if (options.limit !== undefined) {
    limit = Number(options.limit);
    if (!Number.isInteger(limit) || limit < 1) return fail('--limit must be a positive integer', EXIT_USER_RECOVERABLE);
  }
  try {
    await access(dbPath);
  } catch {
    return fail(`no local database at ${dbPath}. Run \`coodra install\` first.`, EXIT_USER_ACTION_REQUIRED);
  }

  let db: Awaited<ReturnType<typeof openLocalDb>>;
  try {
    db = await openLocalDb(dbPath);
  } catch {
    return fail(`cannot open ${dbPath}. Run \`coodra doctor\`.`, EXIT_USER_ACTION_REQUIRED);
  }

  const emit = (body: unknown, human: () => string): void => {
    io.writeStdout(options.json === true ? `${JSON.stringify(body, null, 2)}\n` : human());
  };
  let code: number = EXIT_OK;
  try {
    if (action === 'status') {
      const queues = queueStatus(db);
      emit({ ok: true, queues }, () => {
        if (queues.length === 0) return 'The queue is empty.\n';
        return `${table(
          ['QUEUE', 'PENDING', 'PROCESSING', 'LEASE EXPIRED', 'DEAD', 'REPLAY'],
          queues.map((q) => [
            q.queue,
            String(q.pending),
            String(q.processing),
            String(q.processingLeaseExpired),
            String(q.dead),
            q.replaySupported ? 'supported' : 'unsupported',
          ]),
        )}`;
      });
    } else if (action === 'list') {
      const result = listJobs(db, { deadOnly: options.dead === true, ...(limit !== undefined ? { limit } : {}) });
      emit({ ok: true, ...result }, () => {
        if (result.jobs.length === 0) return options.dead === true ? 'No dead jobs.\n' : 'The queue is empty.\n';
        const rows = table(
          ['ID', 'QUEUE', 'STATE', 'ATTEMPTS', 'FAILED AT', 'FAILURE'],
          result.jobs.map((j) => [j.id, j.queue, j.state, String(j.attempts), j.failedAt ?? '-', j.failure]),
        );
        return `${rows}Showing ${result.jobs.length} of ${result.total}.\n`;
      });
    } else if (action === 'inspect') {
      const job = await inspectJob(db, jobId ?? '');
      if (job === null) {
        code = EXIT_USER_RECOVERABLE;
        emit({ ok: false, eligibility: 'not_found' }, () => 'No job with that id. Check `coodra queue list`.\n');
      } else {
        emit({ ok: true, job }, () => describe(job));
      }
    } else {
      const result = await replayJob(db, jobId ?? '', { dryRun: options.dryRun === true });
      if (result.outcome === 'refused') code = EXIT_USER_RECOVERABLE;
      else if (result.outcome === 'failed') code = EXIT_USER_ACTION_REQUIRED;
      else if (result.outcome === 'dry_run' && result.report.eligibility !== 'eligible') code = EXIT_USER_RECOVERABLE;
      const ok = code === EXIT_OK;
      emit({ ok, ...result }, () => {
        if (result.outcome === 'recovered') {
          return `${pc.green('✓')} Recovered ${result.report.id}. ${result.report.detail}\n`;
        }
        if (result.outcome === 'dry_run') return `Dry run: nothing was written.\n${describe(result.report)}`;
        if (result.outcome === 'failed') {
          return `${pc.red('✗')} Replay failed (${result.failure}). The job is dead-lettered again.\n${describe(result.report)}`;
        }
        return result.report === null
          ? `Refused: ${result.eligibility}. Check \`coodra queue list\`.\n`
          : `Refused: ${result.eligibility}.\n${describe(result.report)}`;
      });
    }
  } catch {
    // The underlying message can quote stored values, so it is not echoed.
    db.close();
    return fail(
      'the queue operation did not complete. Nothing was bulk-changed; run `coodra doctor`.',
      EXIT_USER_ACTION_REQUIRED,
    );
  }
  db.close();
  io.exit(code);
}

function describe(job: JobReport): string {
  return table(
    ['FIELD', 'VALUE'],
    [
      ['id', job.id],
      ['queue', job.queue],
      ['state', job.state],
      ['attempts', String(job.attempts)],
      ['queued at', job.createdAt],
      ['failed at', job.failedAt ?? '-'],
      ['failure', job.failure],
      ['eligibility', job.eligibility],
      ['detail', job.detail],
      ['next', job.nextAction],
    ],
  );
}

function table(head: readonly string[], rows: readonly (readonly string[])[]): string {
  const widths = head.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? '').length)));
  return `${[head, ...rows]
    .map((r) => r.map((cell, i) => (i === r.length - 1 ? cell : cell.padEnd(widths[i] ?? 0))).join('  '))
    .join('\n')}\n`;
}
