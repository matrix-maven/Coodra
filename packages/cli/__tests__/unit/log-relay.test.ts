import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { recordBuffer, runLogRelay } from '../../src/lib/log-relay.js';

/** A8 — an outside writer's log has one owner, so rotation cannot lose its lines. */

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'log-relay-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const SETTINGS = { COODRA_LOG_MAX_BYTES: '65536', COODRA_LOG_MAX_FILES: '50', COODRA_LOG_COMPRESS: '0' };

/** Archives oldest first (stamp, then the counter within one millisecond), the active file last. */
function logFiles(): string[] {
  const order = (name: string): [string, number] => {
    const [stamp = '', n = '0'] = name.slice('cloudflared.log.'.length).split('-');
    return [stamp, Number(n)];
  };
  const archives = readdirSync(dir)
    .filter((n) => n.startsWith('cloudflared.log.'))
    .sort((a, b) => order(a)[0].localeCompare(order(b)[0]) || order(a)[1] - order(b)[1]);
  return [...archives, 'cloudflared.log'].map((n) => readFileSync(join(dir, n), 'utf8'));
}

const relay = (source: string): Promise<number> => {
  const script = join(dir, 'writer.mjs');
  writeFileSync(script, source);
  return runLogRelay(join(dir, 'cloudflared.log'), process.execPath, [script], SETTINGS);
};

describe('runLogRelay', () => {
  it('keeps each record whole when one stream writes in the middle of the other', async () => {
    await relay(`import fs from 'node:fs';
      const pause = () => new Promise((r) => setTimeout(r, 100));
      fs.writeSync(1, '{"stream":"out",');
      await pause();
      fs.writeSync(2, '{"stream":"err","n":2}\\n');
      await pause();
      fs.writeSync(1, '"n":1}\\n');`);
    const records = logFiles()
      .join('')
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(records).toEqual([
      { stream: 'err', n: 2 },
      { stream: 'out', n: 1 },
    ]);
  });

  it('keeps every record of both streams complete and in order across rotation, and passes the exit code on', async () => {
    // Each record is written in two halves with the other stream's halves in between.
    const code = await relay(`import fs from 'node:fs';
      const send = (fd, text) => { for (;;) { try { fs.writeSync(fd, text); return; } catch (e) { if (e.code !== 'EAGAIN') throw e; } } };
      for (let i = 0; i < 5000; i++) {
        const n = String(i).padStart(8, '0');
        send(1, 'out ' + n + ' ');
        send(2, 'err ' + n + ' ');
        send(1, 'x'.repeat(90) + '\\n');
        send(2, 'x'.repeat(90) + '\\n');
      }
      process.exitCode = 3;`);
    expect(code).toBe(3);
    const files = logFiles();
    expect(files.length).toBeGreaterThan(5);
    const seen: Record<string, string[]> = { out: [], err: [] };
    for (const content of files) {
      // Every archive parses on its own: nothing is split across two files.
      expect(content === '' || content.endsWith('\n')).toBe(true);
      for (const line of content.split('\n').slice(0, -1)) {
        const match = /^(out|err) (\d{8}) x{90}$/.exec(line);
        expect(match, line).not.toBeNull();
        seen[match?.[1] ?? '']?.push(match?.[2] ?? '');
      }
    }
    const expected = Array.from({ length: 5000 }, (_, i) => String(i).padStart(8, '0'));
    expect(seen).toEqual({ out: expected, err: expected });
  }, 30_000);

  it('terminates a last line the program never finished, on both streams', async () => {
    const code = await relay(`import fs from 'node:fs';
      fs.writeSync(1, 'done\\nunfinished out');
      fs.writeSync(2, 'unfinished err');
      process.kill(process.pid, 'SIGKILL');`);
    expect(code).toBe(1);
    const content = logFiles().join('');
    expect(content.endsWith('\n')).toBe(true);
    expect(content.split('\n').slice(0, -1).sort()).toEqual(['done', 'unfinished err', 'unfinished out']);
  });
});

describe('recordBuffer', () => {
  const collect = (limit: number) => {
    const written: string[] = [];
    const buffer = recordBuffer((data) => written.push(data.toString('utf8')), limit);
    return { written, push: (text: string) => buffer.push(Buffer.from(text)), end: () => buffer.end() };
  };

  it('writes only whole records, holding back a partial one', () => {
    const { written, push, end } = collect(64);
    push('a');
    push('b\nc\nd');
    expect(written).toEqual(['ab\nc\n']);
    end();
    end();
    expect(written).toEqual(['ab\nc\n', 'd\n']);
  });

  it('splits a record over the limit into complete lines, holding no more than the limit', () => {
    const { written, push, end } = collect(8);
    push('12345678');
    expect(written).toEqual([]);
    push('9');
    expect(written).toEqual(['12345678\n']);
    push('0\n');
    push('abcdefghijklmnopqr\n12345678\n');
    end();
    expect(written.join('')).toBe('12345678\n90\nabcdefgh\nijklmnop\nqr\n12345678\n');
  });

  it('does not split inside a character', () => {
    const { written, push, end } = collect(4);
    push('abcé€\n');
    end();
    expect(written.join('')).toBe('abc\né\n€\n');
  });
});
