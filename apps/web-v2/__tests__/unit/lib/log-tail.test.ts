import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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
