import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { runLogRelay } from '../../src/lib/log-relay.js';

/** A8 — an outside writer's log has one owner, so rotation cannot lose its lines. */

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'log-relay-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('runLogRelay', () => {
  it('keeps every line from both streams while rotating, and passes the exit code on', async () => {
    const script = join(dir, 'writer.mjs');
    writeFileSync(
      script,
      `for (let i = 0; i < 20000; i++) {
         (i % 2 ? process.stdout : process.stderr).write(String(i).padStart(8, '0') + ' ' + 'x'.repeat(90) + '\\n');
       }
       process.exitCode = 3;`,
    );
    const log = join(dir, 'cloudflared.log');
    const code = await runLogRelay(log, process.execPath, [script], {
      COODRA_LOG_MAX_BYTES: '65536',
      COODRA_LOG_MAX_FILES: '50',
      COODRA_LOG_COMPRESS: '0',
    });
    expect(code).toBe(3);
    const files = readdirSync(dir).filter((n) => n.startsWith('cloudflared.log') && !n.endsWith('state'));
    expect(files.length).toBeGreaterThan(5);
    const all = files.map((n) => readFileSync(join(dir, n), 'utf8')).join('');
    expect(new Set(all.match(/\d{8}/g)).size).toBe(20000);
  });
});
