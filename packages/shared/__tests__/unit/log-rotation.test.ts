import { spawn } from 'node:child_process';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  LOG_ROTATION_DEFAULTS,
  type LogRotationSettings,
  readLogRotationSettings,
  rotateLogOnce,
  startLogRotation,
} from '../../src/log-rotation.js';

let dir: string;
let log: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'log-rotation-'));
  log = join(dir, 'mcp-server.log');
});

afterEach(() => {
  chmodSync(dir, 0o700);
  rmSync(dir, { recursive: true, force: true });
});

const settings = (over: Partial<LogRotationSettings> = {}): LogRotationSettings => ({
  maxBytes: 1000,
  maxFiles: 3,
  maxAgeDays: 7,
  compress: true,
  ...over,
});
const archives = () => readdirSync(dir).filter((name) => name.startsWith('mcp-server.log.'));
const readArchive = (name: string): string =>
  name.endsWith('.gz') ? gunzipSync(readFileSync(join(dir, name))).toString() : readFileSync(join(dir, name), 'utf8');
const at = (minute: number) => new Date(Date.UTC(2026, 0, 10, 0, minute));

describe('settings (L1)', () => {
  it('defaults to 10 MB, 5 files, 7 days, compressed', () => {
    expect(readLogRotationSettings({})).toEqual({ settings: LOG_ROTATION_DEFAULTS, warnings: [] });
    expect(LOG_ROTATION_DEFAULTS).toEqual({ maxBytes: 10485760, maxFiles: 5, maxAgeDays: 7, compress: true });
  });

  it.each(['-1', '1.5', 'abc', '1e12', 'Infinity'])('ignores the invalid value %s', (value) => {
    const result = readLogRotationSettings({
      COODRA_LOG_MAX_BYTES: value,
      COODRA_LOG_MAX_FILES: value,
      COODRA_LOG_MAX_AGE_DAYS: value,
      COODRA_LOG_COMPRESS: value,
    });
    expect(result.settings).toEqual(LOG_ROTATION_DEFAULTS);
    expect(result.warnings).toHaveLength(4);
  });

  it('accepts overrides', () => {
    expect(
      readLogRotationSettings({
        COODRA_LOG_MAX_BYTES: '65536',
        COODRA_LOG_MAX_FILES: '2',
        COODRA_LOG_MAX_AGE_DAYS: '30',
        COODRA_LOG_COMPRESS: '0',
      }).settings,
    ).toEqual({ maxBytes: 65536, maxFiles: 2, maxAgeDays: 30, compress: false });
  });
});

describe('rotation and retention (L1)', () => {
  it('leaves a file under the threshold alone', () => {
    writeFileSync(log, 'short\n');
    expect(rotateLogOnce(log, settings())).toEqual({ rotated: null, removed: [], error: null });
  });

  it('keeps at most maxFiles archives across repeated runs', () => {
    for (let i = 0; i < 8; i++) {
      writeFileSync(log, `${i}`.repeat(1200));
      expect(rotateLogOnce(log, settings(), at(i)).error).toBeNull();
    }
    expect(archives()).toHaveLength(3);
    expect(
      archives()
        .map((n) => readArchive(n)[0])
        .sort(),
    ).toEqual(['5', '6', '7']);
    expect(statSync(log).size).toBe(0);
  });

  it('removes archives older than the age limit, also with nothing to rotate', () => {
    writeFileSync(log, 'x'.repeat(1200));
    rotateLogOnce(log, settings(), at(0));
    expect(rotateLogOnce(log, settings(), new Date(Date.UTC(2026, 0, 18))).removed).toHaveLength(1);
    expect(archives()).toEqual([]);
  });

  it('does not collide when two rotations share a timestamp', () => {
    for (let i = 0; i < 2; i++) {
      writeFileSync(log, 'x'.repeat(1200));
      rotateLogOnce(log, settings(), at(0));
    }
    expect(archives()).toHaveLength(2);
  });

  it('moves an already huge log aside and never deletes or compresses it', () => {
    writeFileSync(log, 'h'.repeat(6000));
    const first = rotateLogOnce(log, settings({ maxFiles: 1 }), at(0));
    expect(first.rotated).toContain('.preserved-');
    for (let i = 1; i < 4; i++) {
      writeFileSync(log, 'x'.repeat(1200));
      rotateLogOnce(log, settings({ maxFiles: 1 }), new Date(Date.UTC(2026, 5, i)));
    }
    expect(readFileSync(first.rotated as string, 'utf8')).toBe('h'.repeat(6000));
  });
});

describe('writers (L2)', () => {
  it('loses and duplicates nothing while the writing process rotates its own append handle', () => {
    const fd = openSync(log, 'a');
    const total = 3000;
    for (let i = 0; i < total; i++) {
      writeSync(fd, `record ${i}\n`);
      if (i % 50 === 0) rotateLogOnce(log, settings({ maxFiles: 50 }), at(i / 50));
    }
    const lines = [...archives().map(readArchive), readFileSync(log, 'utf8')].join('').split('\n').filter(Boolean);
    expect(lines.map((l) => Number(l.slice(7))).sort((a, b) => a - b)).toEqual([...Array(total).keys()]);
    // The same handle keeps writing into the active file, with no hole left by truncation.
    writeFileSync(log, '');
    writeSync(fd, 'after\n');
    expect(readFileSync(log, 'utf8')).toBe('after\n');
  });

  it('keeps a long-running child writing into the active file after rotation', async () => {
    const fd = openSync(log, 'a');
    const child = spawn(
      process.execPath,
      [
        '-e',
        "let i=0;const t=setInterval(()=>{process.stdout.write('n'.repeat(100)+'\\n');if(++i===60)clearInterval(t)},5)",
      ],
      { stdio: ['ignore', fd, fd] },
    );
    const timer = setInterval(() => rotateLogOnce(log, settings({ maxFiles: 50 })), 40);
    await new Promise((resolve) => child.on('exit', resolve));
    clearInterval(timer);
    appendFileSync(log, 'end\n');
    expect(readFileSync(log, 'utf8').endsWith('end\n')).toBe(true);
    expect(readFileSync(log).includes(0)).toBe(false);
    expect(archives().length).toBeGreaterThan(0);
  });
});

describe('failures (L3)', () => {
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'keeps the log, reports once and does not throw when the directory is read-only',
    () => {
      writeFileSync(log, 'x'.repeat(70_000));
      chmodSync(dir, 0o500);
      const reports: string[] = [];
      const handle = startLogRotation(log, { COODRA_LOG_MAX_BYTES: '65536' }, { report: (l) => reports.push(l) });
      handle.check();
      handle.check();
      handle.stop();
      expect(reports).toHaveLength(1);
      expect(reports[0]).toContain('EACCES');
      expect(reports[0]).not.toContain(dir);
      expect(statSync(log).size).toBe(70_000);
    },
  );

  it('survives a reporter that throws', () => {
    expect(() =>
      startLogRotation(
        log,
        { COODRA_LOG_MAX_BYTES: 'bad' },
        {
          report: () => {
            throw new Error('EPIPE');
          },
        },
      ).stop(),
    ).not.toThrow();
  });
});

describe('filesystem safety (L4)', () => {
  it('removes only its own archives and never follows a link', () => {
    const outside = mkdtempSync(join(tmpdir(), 'log-outside-'));
    const target = join(outside, 'keep.txt');
    writeFileSync(target, 'k'.repeat(5000));
    const unrelated = [
      'mcp-server.log.bak',
      'mcp-server.log.1',
      'web.log.20200101T000000000Z',
      'notes.txt',
      'mcp-server.log.20200101T000000000Z.old',
    ];
    for (const name of unrelated) writeFileSync(join(dir, name), 'u');
    mkdirSync(join(dir, 'mcp-server.log.20200102T000000000Z'));
    symlinkSync(target, join(dir, 'mcp-server.log.20200103T000000000Z'));
    symlinkSync(target, log);

    expect(rotateLogOnce(log, settings())).toEqual({ rotated: null, removed: [], error: null });
    expect(readFileSync(target, 'utf8')).toHaveLength(5000);
    for (const name of [...unrelated, 'mcp-server.log.20200103T000000000Z'])
      expect(existsSync(join(dir, name))).toBe(true);
    rmSync(outside, { recursive: true, force: true });
  });

  it.skipIf(process.platform === 'win32')('writes archives readable by the owner only (L6)', () => {
    writeFileSync(log, 'x'.repeat(1200), { mode: 0o644 });
    const rotated = rotateLogOnce(log, settings()).rotated as string;
    expect(statSync(rotated).mode & 0o777).toBe(0o600);
  });
});

describe('A6 — repeated bursts stay within retention', () => {
  const burst = () => appendFileSync(log, 'x'.repeat(6000));

  it('keeps only history that existed before rotation first ran', () => {
    burst();
    rotateLogOnce(log, settings({ maxFiles: 2, maxAgeDays: 1 }), at(0));
    expect(archives().filter((n) => n.includes('.preserved-'))).toHaveLength(1);
    for (let minute = 1; minute <= 7; minute++) {
      burst();
      rotateLogOnce(log, settings({ maxFiles: 2, maxAgeDays: 1 }), at(minute));
    }
    const dated = () => archives().filter((n) => /\.\d{8}T/.test(n) && !n.includes('preserved'));
    expect(archives().filter((n) => n.includes('.preserved-'))).toHaveLength(1);
    expect(dated()).toHaveLength(2);
    // Three days later every new archive has expired; the original history is still there.
    rotateLogOnce(log, settings({ maxFiles: 2, maxAgeDays: 1 }), new Date(Date.UTC(2026, 0, 13)));
    expect(dated()).toHaveLength(0);
    expect(archives().filter((n) => n.includes('.preserved-'))).toHaveLength(1);
  });

  it('preserves nothing for a log that started small, across restarts', () => {
    writeFileSync(log, 'small\n');
    rotateLogOnce(log, settings(), at(0));
    for (let minute = 1; minute <= 5; minute++) {
      burst();
      rotateLogOnce(log, { ...settings() }, at(minute));
    }
    expect(archives().filter((n) => n.includes('.preserved-'))).toHaveLength(0);
    expect(archives().filter((n) => /\.\d{8}T/.test(n))).toHaveLength(3);
  });
});
