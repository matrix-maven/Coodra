import { spawn } from 'node:child_process';
import { closeSync, fstatSync, mkdirSync, openSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

import { readLogRotationSettings, startLogRotation } from '@coodra/shared/log-rotation';

/** Hidden argv word that runs the relay from the CLI entry. */
export const LOG_RELAY_COMMAND = '__log-relay';

/** The most one stream holds while waiting for the end of a line. */
const MAX_RECORD_BYTES = 64 * 1024;
const NEWLINE = Buffer.from('\n');

/**
 * Collect one stream into whole lines, so that another stream sharing the file
 * can never write inside one of them. A line longer than `maxBytes` is written
 * as several lines; `end` terminates a last line the program never finished.
 */
export function recordBuffer(
  write: (records: Buffer) => void,
  maxBytes: number = MAX_RECORD_BYTES,
): { readonly push: (chunk: Buffer) => void; readonly end: () => void } {
  let pending = Buffer.alloc(0);
  return {
    push(chunk) {
      const data = Buffer.concat([pending, chunk]);
      const records: Buffer[] = [];
      let start = 0;
      for (;;) {
        const newline = data.indexOf(NEWLINE, start);
        const end = newline === -1 ? data.length : newline;
        while (end - start > maxBytes) {
          // Step back over UTF-8 continuation bytes so a character stays whole.
          let cut = start + maxBytes;
          while (cut > start + 1 && ((data[cut] ?? 0) & 0xc0) === 0x80) cut--;
          records.push(data.subarray(start, cut), NEWLINE);
          start = cut;
        }
        if (newline === -1) break;
        records.push(data.subarray(start, newline + 1));
        start = newline + 1;
      }
      // Copied, so a large chunk is not kept alive by its tail.
      pending = Buffer.from(data.subarray(start));
      if (records.length > 0) write(Buffer.concat(records));
    },
    end() {
      if (pending.length === 0) return;
      const last = Buffer.concat([pending, NEWLINE]);
      pending = Buffer.alloc(0);
      write(last);
    },
  };
}

/**
 * Own the log of a program we did not write.
 *
 * Copy-and-truncate is lossless only when the process that rotates is the one
 * that writes. A program appending to its own log could write between the copy
 * and the truncate, so its output is piped here instead: this process appends
 * and rotates, in turn, and nothing else touches the file. Only whole lines are
 * appended, so stdout and stderr do not mix within one and each archive ends at
 * the end of a record.
 */
export function runLogRelay(
  logPath: string,
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  mkdirSync(dirname(logPath), { recursive: true });
  const fd = openSync(logPath, 'a', 0o600);
  const { maxBytes } = readLogRotationSettings(env).settings;
  const rotation = startLogRotation(logPath, env);
  const write = (chunk: Buffer | string): void => {
    try {
      writeFileSync(fd, chunk);
      if (fstatSync(fd).size >= maxBytes) rotation.check();
    } catch {
      // A full disk must not stop the program being relayed.
    }
  };

  const child = spawn(command, [...args], { stdio: ['ignore', 'pipe', 'pipe'], env: process.env });
  const streams = [child.stdout, child.stderr].map((stream) => {
    const records = recordBuffer(write);
    stream?.on('data', records.push);
    stream?.on('end', records.end);
    return records;
  });

  const signals = ['SIGTERM', 'SIGINT', 'SIGHUP'] as const;
  const forward = (signal: NodeJS.Signals): void => {
    child.kill(signal);
  };
  for (const signal of signals) process.on(signal, forward);

  return new Promise<number>((resolve) => {
    let done = false;
    const finish = (code: number): void => {
      if (done) return;
      done = true;
      for (const signal of signals) process.off(signal, forward);
      for (const records of streams) records.end();
      rotation.stop();
      closeSync(fd);
      resolve(code);
    };
    child.on('error', (err: NodeJS.ErrnoException) => {
      write(`${command} could not be started (${err.code ?? 'UNKNOWN'})\n`);
      finish(127);
    });
    child.on('close', (code) => finish(code ?? 1));
  });
}
