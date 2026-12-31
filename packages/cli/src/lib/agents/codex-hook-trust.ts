import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { VERSION } from '../../version.js';
import { CODEX_PLUGIN_KEY, type CodexCliRunner, createCodexCliRunner } from './codex-plugin.js';

/**
 * Read-only view of whether Codex will run Coodra's plugin hooks. Codex runs a plugin's hooks only
 * after the user trusts them; installing the plugin does not. The answer comes from the Codex app
 * server's `hooks/list`. Coodra never writes trust: approval stays with the user.
 */
export type CodexHookTrust =
  | { readonly state: 'unknown'; readonly reason: string }
  | {
      readonly state: 'listed';
      readonly total: number;
      /** Not trusted, or changed since they were trusted. Codex skips these. */
      readonly untrusted: number;
      readonly disabled: number;
    };

const DEFAULT_TIMEOUT_MS = 5_000;

export function summarizeHooksList(result: unknown): CodexHookTrust {
  const entries = (result as { data?: unknown } | null)?.data;
  if (!Array.isArray(entries)) return { state: 'unknown', reason: 'unrecognised hooks/list response' };
  const hooks = entries
    .flatMap((entry) => (entry as { hooks?: unknown }).hooks ?? [])
    .filter((hook) => (hook as { pluginId?: unknown }).pluginId === CODEX_PLUGIN_KEY) as Array<{
    enabled?: unknown;
    trustStatus?: unknown;
  }>;
  return {
    state: 'listed',
    total: hooks.length,
    untrusted: hooks.filter((h) => h.trustStatus !== 'trusted' && h.trustStatus !== 'managed').length,
    disabled: hooks.filter((h) => h.enabled !== true).length,
  };
}

export interface ReadCodexHookTrustArgs {
  readonly codexBin: string;
  readonly userHome: string;
  readonly cwd: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
}

export function readCodexHookTrust(args: ReadCodexHookTrustArgs): Promise<CodexHookTrust> {
  const env = args.env ?? process.env;
  return new Promise((resolve) => {
    const child = spawn(args.codexBin, ['app-server'], {
      cwd: args.cwd,
      env: { ...env, HOME: args.userHome, CODEX_HOME: env.CODEX_HOME || join(args.userHome, '.codex') },
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    let buffer = '';
    let done = false;
    const finish = (trust: CodexHookTrust): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.kill();
      resolve(trust);
    };
    const timer = setTimeout(
      () => finish({ state: 'unknown', reason: 'Codex did not answer in time' }),
      args.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    );
    const send = (message: unknown): void => {
      child.stdin.write(`${JSON.stringify(message)}\n`);
    };
    child.on('error', () => finish({ state: 'unknown', reason: 'Codex could not be started' }));
    child.on('exit', () => finish({ state: 'unknown', reason: 'Codex exited without answering' }));
    child.stdin.on('error', () => {});
    child.stdout.on('data', (chunk) => {
      buffer += String(chunk);
      let end = buffer.indexOf('\n');
      while (end >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        end = buffer.indexOf('\n');
        let message: { id?: unknown; result?: unknown; error?: unknown };
        try {
          message = JSON.parse(line);
        } catch {
          continue;
        }
        if (message.id === 1) {
          send({ method: 'initialized' });
          send({ id: 2, method: 'hooks/list', params: { cwds: [args.cwd] } });
        } else if (message.id === 2) {
          finish(
            message.error === undefined
              ? summarizeHooksList(message.result)
              : { state: 'unknown', reason: 'this Codex version does not list hooks' },
          );
        }
      }
    });
    send({
      id: 1,
      method: 'initialize',
      params: { clientInfo: { name: 'coodra', title: 'Coodra', version: VERSION } },
    });
  });
}

/** Null when the Coodra plugin is not registered with Codex on this machine, so there is nothing to ask. */
export async function readInstalledCodexHookTrust(
  args: Omit<ReadCodexHookTrustArgs, 'codexBin'>,
  runner: CodexCliRunner = createCodexCliRunner(),
): Promise<{ readonly codexBin: string; readonly trust: CodexHookTrust } | null> {
  const config = await readFile(join(args.userHome, '.codex', 'config.toml'), 'utf8').catch(() => '');
  if (!config.includes(CODEX_PLUGIN_KEY)) return null;
  const binary = await runner.detect(args.userHome);
  if (binary === null) return null;
  return { codexBin: binary.path, trust: await readCodexHookTrust({ ...args, codexBin: binary.path }) };
}

export function codexTrustSteps(codexBin: string): string {
  return (
    `In a terminal, run "${codexBin}" in your project folder, type /hooks, and review and trust the Coodra hooks. ` +
    'Then quit and reopen the Codex or ChatGPT app. Coodra never approves hooks for you.'
  );
}
