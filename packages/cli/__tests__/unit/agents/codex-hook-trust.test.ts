import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  readCodexHookTrust,
  readInstalledCodexHookTrust,
  summarizeHooksList,
} from '../../../src/lib/agents/codex-hook-trust.js';
import type { CodexCliRunner } from '../../../src/lib/agents/codex-plugin.js';

const hook = (trustStatus: string, pluginId = 'coodra@coodra', enabled = true) => ({ pluginId, trustStatus, enabled });

describe('Codex hook trust', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'codex-trust-'));
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  /** A stand-in for `codex app-server` that answers the two requests. */
  async function fakeCodex(reply: string): Promise<string> {
    const bin = join(dir, 'codex');
    await writeFile(
      bin,
      `#!${process.execPath}
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.id === 1) console.log(JSON.stringify({ id: 1, result: {} }));
  if (m.id === 2 && m.method === 'hooks/list') console.log(JSON.stringify({ id: 2, ${reply} }));
});
`,
    );
    await chmod(bin, 0o755);
    return bin;
  }

  const read = (codexBin: string, timeoutMs = 4000) =>
    readCodexHookTrust({ codexBin, userHome: dir, cwd: dir, timeoutMs });

  it('counts only Coodra hooks, and treats changed hooks as untrusted', () => {
    const hooks = [hook('trusted'), hook('untrusted'), hook('modified'), hook('untrusted', 'other@x')];
    expect(summarizeHooksList({ data: [{ hooks }] })).toEqual({
      state: 'listed',
      total: 3,
      untrusted: 2,
      disabled: 0,
    });
    expect(summarizeHooksList({})).toMatchObject({ state: 'unknown' });
  });

  it.skipIf(process.platform === 'win32')('asks the app server, and reports unknown when it cannot', async () => {
    const hooks = JSON.stringify([hook('trusted'), hook('untrusted', 'coodra@coodra', false)]);
    expect(await read(await fakeCodex(`result: { data: [{ hooks: ${hooks} }] }`))).toEqual({
      state: 'listed',
      total: 2,
      untrusted: 1,
      disabled: 1,
    });
    expect(await read(await fakeCodex("error: { message: 'no such method' }"))).toMatchObject({ state: 'unknown' });
    expect(await read(join(dir, 'missing'))).toMatchObject({ state: 'unknown' });
  });

  it('does not start Codex when the plugin is not registered', async () => {
    const runner = {
      detect: async () => {
        throw new Error('should not look for codex');
      },
    } as unknown as CodexCliRunner;
    await mkdir(join(dir, '.codex'), { recursive: true });
    await writeFile(join(dir, '.codex', 'config.toml'), 'model = "x"\n');
    expect(await readInstalledCodexHookTrust({ userHome: dir, cwd: dir }, runner)).toBeNull();
  });
});
