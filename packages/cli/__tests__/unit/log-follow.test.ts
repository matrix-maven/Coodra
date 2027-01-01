import type { FSWatcher } from 'node:fs';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { rotateLogOnce } from '@coodra/shared/log-rotation';
import { afterEach, describe, expect, it } from 'vitest';

import { type LogsIO, runLogsCommand } from '../../src/commands/logs.js';

/** A7 — `coodra logs --follow` notices a replaced file even when it is not shorter. */

let home: string | null = null;
afterEach(() => {
  if (home !== null) rmSync(home, { recursive: true, force: true });
});

describe('logs --follow across rotation', () => {
  it.each([
    ['equal-size', 1000],
    ['larger', 4000],
  ])('prints the start of an %s replacement', async (_name, lines) => {
    home = mkdtempSync(join(tmpdir(), 'log-follow-'));
    mkdirSync(join(home, 'logs'));
    const log = join(home, 'logs', 'mcp-server.log');
    writeFileSync(log, 'old\n'.repeat(1000));
    let output = '';
    let notify: () => void = () => undefined;
    const io: LogsIO = {
      coodraHome: home,
      writeStdout: (chunk) => {
        output += chunk;
      },
      writeStderr: () => undefined,
      exit: (() => undefined) as never,
      watch: (_path, listener) => {
        notify = listener;
        return { close: () => undefined } as unknown as FSWatcher;
      },
    };
    void runLogsCommand('mcp-server', { follow: true, lines: '1' }, io);
    await new Promise((resolve) => setTimeout(resolve, 100));
    output = '';
    writeFileSync(log, 'new\n'.repeat(lines));
    notify();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(output).toBe('new\n'.repeat(lines));
  });
});

describe('logs --follow after a managed rotation with repeated content', () => {
  it('delivers every new line once', async () => {
    home = mkdtempSync(join(tmpdir(), 'log-follow-'));
    mkdirSync(join(home, 'logs'));
    const log = join(home, 'logs', 'mcp-server.log');
    writeFileSync(log, 'old\n'.repeat(16384));
    let output = '';
    let notify: () => void = () => undefined;
    const io: LogsIO = {
      coodraHome: home,
      writeStdout: (chunk) => {
        output += chunk;
      },
      writeStderr: () => undefined,
      exit: (() => undefined) as never,
      watch: (_path, listener) => {
        notify = listener;
        return { close: () => undefined } as unknown as FSWatcher;
      },
    };
    void runLogsCommand('mcp-server', { follow: true, lines: '1' }, io);
    const settle = () => new Promise((resolve) => setTimeout(resolve, 100));
    await settle();
    output = '';
    const content = `${'old\n'.repeat(64)}${'new\n'.repeat(16304)}${'old\n'.repeat(16)}last\n`;
    rotateLogOnce(log, { maxBytes: 65536, maxFiles: 3, maxAgeDays: 7, compress: false });
    appendFileSync(log, content);
    notify();
    await settle();
    appendFileSync(log, 'after\n');
    notify();
    await settle();
    expect(output).toBe(`${content}after\n`);
  });
});
