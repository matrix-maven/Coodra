import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { rotateLogOnce } from '@coodra/shared/log-rotation';
import { afterEach, describe, expect, it } from 'vitest';

import { watchTail } from '../../../lib/log-tail';

/** A7 — the dashboard tail notices a replaced file even when it is not shorter. */

let dir: string | null = null;
afterEach(() => {
  if (dir !== null) rmSync(dir, { recursive: true, force: true });
});

describe('watchTail across rotation', () => {
  it.each([
    ['equal-size', 16384],
    ['larger', 20000],
  ])('delivers every line of an %s replacement', async (_name, count) => {
    dir = mkdtempSync(join(tmpdir(), 'log-tail-'));
    const path = join(dir, 'mcp-server.log');
    writeFileSync(path, 'old\n'.repeat(16384));
    const seen: string[] = [];
    const stop = watchTail({ path, fromOffset: 65536, pollMs: 20, onLines: (lines) => seen.push(...lines) });
    writeFileSync(path, 'new\n'.repeat(count));
    await new Promise((resolve) => setTimeout(resolve, 300));
    stop();
    expect(seen).toHaveLength(count);
  });
});

// Codex recheck A7-R2: the same header and the same bytes before the old position.
const settings = { maxBytes: 65536, maxFiles: 3, maxAgeDays: 7, compress: false };
const repeated = `${'old\n'.repeat(64)}${'new\n'.repeat(16304)}${'old\n'.repeat(16)}last\n`;
const settle = () => new Promise((resolve) => setTimeout(resolve, 200));

describe('watchTail after a managed rotation', () => {
  const start = () => {
    dir = mkdtempSync(join(tmpdir(), 'log-tail-'));
    const path = join(dir, 'mcp-server.log');
    writeFileSync(path, 'old\n'.repeat(16384));
    const seen: string[] = [];
    const stop = watchTail({ path, fromOffset: 65536, pollMs: 20, onLines: (lines) => seen.push(...lines) });
    return { path, seen, stop };
  };

  it.each([
    ['quick regrowth past the old position', repeated],
    ['an equal-size replacement', 'old\n'.repeat(16384)],
  ])('delivers every line after %s with repeated content', async (_name, content) => {
    const { path, seen, stop } = start();
    rotateLogOnce(path, settings);
    appendFileSync(path, content);
    await settle();
    stop();
    expect(seen.join('\n')).toBe(content.trimEnd());
  });

  it('does not repeat lines on ordinary appends', async () => {
    const { path, seen, stop } = start();
    appendFileSync(path, 'one\n');
    await settle();
    rotateLogOnce(path, settings);
    appendFileSync(path, 'two\n');
    await settle();
    appendFileSync(path, 'three\n');
    await settle();
    stop();
    expect(seen).toEqual(['one', 'two', 'three']);
  });
});
