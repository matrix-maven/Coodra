import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type CodexCliRunner, installCodexPlugin } from '../../../src/lib/agents/codex-plugin.js';

/**
 * COOD-134: Codex clamps SessionEnd hooks to 3s (observed on 0.171.0-alpha.13.2) and kills the hook after that.
 * The generated hook runner must acknowledge immediately and finish finalization in a detached worker.
 * Runs the real generated hook-runner.mjs against a fake stdio MCP server that takes longer than the clamp.
 */
const noCli: CodexCliRunner = {
  detect: async () => null,
  installMarketplaceAndPlugin: async () => {
    throw new Error('unexpected');
  },
  uninstallPlugin: async () => {
    throw new Error('unexpected');
  },
  isInstalled: async () => false,
};

// Answers initialize, then records the lifecycle_event arguments after `delayMs` and replies.
const FAKE_SERVER = `
import { appendFileSync } from 'node:fs';
const [out, delayMs] = [process.env.FAKE_OUT, Number(process.env.FAKE_DELAY_MS)];
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.id === 1) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }) + '\\n');
    if (msg.id === 2) setTimeout(() => {
      appendFileSync(out, JSON.stringify(msg.params.arguments) + '\\n');
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 2, result: { structuredContent: { hookOutput: { done: true } } } }) + '\\n');
    }, delayMs);
  }
});
`;

describe('Codex hook runner SessionEnd (COOD-134)', () => {
  let root: string;
  let runner: string;
  let out: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'coodra-codex-session-end-'));
    const coodraHome = join(root, 'coodra');
    const { paths } = await installCodexPlugin(
      {
        cwd: root,
        userHome: join(root, 'home'),
        projectSlug: 'demo',
        bridgePort: 3101,
        mcpEntryOptions: { mcpServerBin: '/unused', clerkSecretKey: 'sk_test', migrationsDir: null, coodraHome },
        force: true,
        dryRun: false,
      },
      noCli,
    );
    const server = join(root, 'fake-server.mjs');
    out = join(root, 'calls.jsonl');
    await writeFile(server, FAKE_SERVER);
    await writeFile(
      paths.mcpPath,
      JSON.stringify({
        mcpServers: {
          coodra: { command: process.execPath, args: [server], env: { FAKE_OUT: out, FAKE_DELAY_MS: '1500' } },
        },
      }),
    );
    // No daemon secret: the runner uses the stdio path.
    await writeFile(join(coodraHome, '.env'), '');
    runner = paths.hookRunnerPath;
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const runHook = (payload: Record<string, unknown>) =>
    new Promise<{ stdout: string; ms: number }>((resolve, reject) => {
      const started = Date.now();
      const child = spawn(process.execPath, [runner], {
        env: { ...process.env, COODRA_HOME: join(root, 'coodra'), LOCAL_HOOK_SECRET: '' },
        stdio: ['pipe', 'pipe', 'ignore'],
      });
      let stdout = '';
      child.stdout.on('data', (c) => {
        stdout += c;
      });
      child.on('error', reject);
      child.on('exit', () => resolve({ stdout, ms: Date.now() - started }));
      child.stdin.end(JSON.stringify(payload));
    });
  const waitFor = async (path: string, ms: number) => {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      if (existsSync(path)) return readFile(path, 'utf8');
      await new Promise((r) => setTimeout(r, 100));
    }
    return null;
  };

  it('acknowledges SessionEnd at once and finishes finalization in a detached worker', async () => {
    const payload = { session_id: 's1', hook_event_name: 'SessionEnd', cwd: root, reason: 'other' };
    const hook = await runHook(payload);
    expect(hook.stdout).toBe('{}');
    // Well inside Codex's 3s clamp, although the server needs 1.5s.
    expect(hook.ms).toBeLessThan(1500);
    const recorded = await waitFor(out, 10_000);
    expect(recorded).not.toBeNull();
    expect(JSON.parse(String(recorded).trim())).toEqual({ agentType: 'codex', rawPayload: payload });
  }, 20_000);

  it('still answers other events in the foreground with the server reply', async () => {
    const hook = await runHook({ session_id: 's1', hook_event_name: 'Stop', cwd: root });
    expect(JSON.parse(hook.stdout)).toEqual({ done: true });
    expect(hook.ms).toBeGreaterThanOrEqual(1500);
  }, 20_000);
});
