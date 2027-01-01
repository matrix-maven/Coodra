import { spawn } from 'node:child_process';
import { closeSync, fstatSync, mkdirSync, openSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

import { readLogRotationSettings, startLogRotation } from '@coodra/shared/log-rotation';

/** Hidden argv word that runs the relay from the CLI entry. */
export const LOG_RELAY_COMMAND = '__log-relay';

/**
 * Own the log of a program we did not write.
 *
 * Copy-and-truncate is lossless only when the process that rotates is the one
 * that writes. A program appending to its own log could write between the copy
 * and the truncate, so its output is piped here instead: this process appends
 * and rotates, in turn, and nothing else touches the file.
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
  child.stdout?.on('data', write);
  child.stderr?.on('data', write);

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
