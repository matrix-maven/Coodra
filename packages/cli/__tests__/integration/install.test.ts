import { mkdir, mkdtemp, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runInstallCommand } from '../../src/commands/install.js';
import type { InstallCommandRunner } from '../../src/lib/init/graphify-install.js';

function makeIO(): {
  io: { writeStdout(c: string): void; writeStderr(c: string): void; exit(code: number): never };
  stdout: string[];
} {
  const stdout: string[] = [];
  const io = {
    writeStdout(c: string) {
      stdout.push(c);
    },
    writeStderr(_c: string) {},
    exit(code: number): never {
      throw new Error(`__exit__:${code}`);
    },
  };
  return { io, stdout };
}

describe('runInstallCommand — integration', () => {
  it('creates machine runtime state and ~/.coodra/manifest.json', async () => {
    const home = await mkdtemp(join(tmpdir(), 'coodra-install-home-'));
    const userHome = await mkdtemp(join(tmpdir(), 'coodra-install-userhome-'));
    const { io, stdout } = makeIO();
    const graphifyRunner: InstallCommandRunner = async () => ({ ok: true });

    await expect(
      runInstallCommand(
        {
          home,
          userHome,
          env: {},
          graphifyRunner,
          graphifyProbeUv: async () => true,
          graphifyVerify: async () => ({ ok: true }),
        },
        io,
      ),
    ).rejects.toThrow('__exit__:0');

    expect((await stat(join(home, 'data.db'))).isFile()).toBe(true);
    expect((await stat(join(home, 'logs'))).isDirectory()).toBe(true);
    expect((await stat(join(home, 'pids'))).isDirectory()).toBe(true);
    expect((await stat(join(home, 'manifest.json'))).isFile()).toBe(true);
    const envBody = await readFile(join(home, '.env'), 'utf8');
    expect(envBody).toContain('# Graphify semantic build backend (optional)');
    expect(envBody).toContain('# GRAPHIFY_BACKEND selects the provider/client; the matching API key authenticates it.');
    expect(envBody).toContain('#   GRAPHIFY_BACKEND=claude   needs ANTHROPIC_API_KEY=...');
    expect(envBody).toContain('#   GRAPHIFY_BACKEND=ollama   needs a local Ollama server, usually no API key.');
    expect(envBody).toContain('# GRAPHIFY_BACKEND=claude');
    expect(envBody).toContain('# ANTHROPIC_API_KEY=');
    expect(envBody).not.toMatch(/^ANTHROPIC_API_KEY=/m);

    const manifest = JSON.parse(await readFile(join(home, 'manifest.json'), 'utf8'));
    expect(manifest.entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: 'config.json', scope: 'machine', kind: 'machine-config' }),
        expect.objectContaining({ path: '.env', scope: 'machine', kind: 'runtime-env' }),
        expect.objectContaining({ path: 'data.db', scope: 'machine', kind: 'sqlite-db' }),
        expect.objectContaining({ path: 'logs', scope: 'machine', kind: 'logs-dir' }),
        expect.objectContaining({ path: 'pids', scope: 'machine', kind: 'pids-dir' }),
        expect.objectContaining({ path: 'manifest.json', scope: 'machine', kind: 'machine-manifest' }),
        expect.objectContaining({ path: 'graphify-mcp', scope: 'machine', kind: 'managed-mcp-runtime' }),
      ]),
    );
    expect(manifest.agents).toEqual([]);
    expect(stdout.join('')).toContain('Machine manifest');
    expect(stdout.join('')).toContain('Graphify MCP runtime');
    expect(stdout.join('')).toContain('Graphify LLM backend placeholders');
    expect(stdout.join('')).toContain('Next: run `coodra start` to launch the local Coodra services.');
    expect(stdout.join('')).toContain('Then run `coodra doctor` to verify this machine runtime.');
    expect(stdout.join('')).toContain(
      'Wire your coding agent with `coodra agent add codex` or `coodra agent add claude`.',
    );
    expect(stdout.join('')).toContain(
      'Then open a project and run `coodra init`, or ask the installed agent to use `/coodra init`.',
    );
    expect(stdout.join('')).not.toContain('COOD-6 through COOD-9');
  });

  it('tells the user when Codex will not run the installed hooks', async () => {
    const home = await mkdtemp(join(tmpdir(), 'coodra-install-home-'));
    const userHome = await mkdtemp(join(tmpdir(), 'coodra-install-userhome-'));
    const { io, stdout } = makeIO();

    await expect(
      runInstallCommand(
        {
          home,
          userHome,
          env: {},
          graphifyRunner: async () => ({ ok: true }),
          graphifyProbeUv: async () => true,
          graphifyVerify: async () => ({ ok: true }),
          readCodexHookTrust: async () => ({
            codexBin: '/opt/codex',
            trust: { state: 'listed', total: 11, untrusted: 11, disabled: 0 },
          }),
        },
        io,
      ),
    ).rejects.toThrow('__exit__:0');

    expect(stdout.join('')).toContain('11 of 11 Coodra hooks are not trusted');
    expect(stdout.join('')).toContain('"/opt/codex" in your project folder, type /hooks');
  });

  it('records detected but not installed agents in the machine manifest', async () => {
    const home = await mkdtemp(join(tmpdir(), 'coodra-install-home-'));
    const userHome = await mkdtemp(join(tmpdir(), 'coodra-install-userhome-'));
    await mkdir(join(userHome, '.codex'), { recursive: true });
    const { io } = makeIO();
    const graphifyRunner: InstallCommandRunner = async () => ({ ok: true });

    await expect(
      runInstallCommand(
        {
          home,
          userHome,
          env: {},
          graphifyRunner,
          graphifyProbeUv: async () => false,
          graphifyVerify: async () => ({ ok: true }),
        },
        io,
      ),
    ).rejects.toThrow('__exit__:0');

    const manifest = JSON.parse(await readFile(join(home, 'manifest.json'), 'utf8'));
    expect(manifest.agents).toEqual([expect.objectContaining({ id: 'codex', status: 'detected', installed: false })]);
  });

  it('reports user-facing next steps in JSON output', async () => {
    const home = await mkdtemp(join(tmpdir(), 'coodra-install-home-'));
    const userHome = await mkdtemp(join(tmpdir(), 'coodra-install-userhome-'));
    const { io, stdout } = makeIO();
    const graphifyRunner: InstallCommandRunner = async () => ({ ok: true });

    await expect(
      runInstallCommand(
        {
          home,
          userHome,
          env: {},
          json: true,
          graphifyRunner,
          graphifyProbeUv: async () => false,
          graphifyVerify: async () => ({ ok: true }),
        },
        io,
      ),
    ).rejects.toThrow('__exit__:0');

    const parsed = JSON.parse(stdout.join('')) as { next: string[]; pluginInstallers?: string };
    expect(parsed.next).toEqual(['coodra start', 'coodra doctor', 'coodra agent add <agent>', 'coodra init']);
    expect(parsed.pluginInstallers).toBeUndefined();
  });

  describe('COOD-124 default telemetry', () => {
    const install = async (home: string, userHome: string, extra: Record<string, unknown> = {}) => {
      const { io, stdout } = makeIO();
      await expect(
        runInstallCommand(
          {
            home,
            userHome,
            env: {},
            graphifyRunner: async () => ({ ok: true }),
            graphifyProbeUv: async () => true,
            graphifyVerify: async () => ({ ok: true }),
            ...extra,
          },
          io,
        ),
      ).rejects.toThrow('__exit__:0');
      return stdout.join('');
    };
    const setup = async () => {
      const home = await mkdtemp(join(tmpdir(), 'coodra-install-home-'));
      const userHome = await mkdtemp(join(tmpdir(), 'coodra-install-userhome-'));
      await mkdir(join(userHome, '.claude'), { recursive: true });
      await mkdir(join(userHome, '.codex'), { recursive: true });
      return { home, userHome };
    };

    it('enables metadata-only collection for detected harnesses, explains it, and is idempotent', async () => {
      const { home, userHome } = await setup();
      const out = await install(home, userHome);
      expect(out).toContain('Native telemetry');
      expect(out).toContain('metadata only');
      expect(out).toContain('coodra telemetry disable');
      expect(await readFile(join(home, '.env'), 'utf8')).toMatch(/^COODRA_TELEMETRY_ENABLED=1$/m);
      const settings = JSON.parse(await readFile(join(userHome, '.claude', 'settings.json'), 'utf8'));
      expect(settings.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT).toBe('http://127.0.0.1:3100/telemetry/claude_code/v1/logs');
      const codex = await readFile(join(userHome, '.codex', 'config.toml'), 'utf8');
      expect(codex).toContain('/telemetry/codex/v1/logs');
      // Reinstall/upgrade: no duplicate block, settings unchanged.
      await install(home, userHome);
      expect(await readFile(join(userHome, '.codex', 'config.toml'), 'utf8')).toBe(codex);
    });

    it('--no-telemetry opts out, removes Coodra exporters, and later installs keep it off', async () => {
      const { home, userHome } = await setup();
      await install(home, userHome);
      const out = await install(home, userHome, { telemetry: false });
      expect(out).toContain('--no-telemetry');
      expect(await readFile(join(home, '.env'), 'utf8')).toMatch(/^COODRA_TELEMETRY_ENABLED=0$/m);
      const settings = JSON.parse(await readFile(join(userHome, '.claude', 'settings.json'), 'utf8'));
      expect(settings.env).toBeUndefined();
      expect(await readFile(join(userHome, '.codex', 'config.toml'), 'utf8')).not.toContain('COODRA NEUTRAL');
      // Upgrade/reinstall without the flag must not re-enable.
      const again = await install(home, userHome);
      expect(again).toContain('opted out earlier');
      expect(await readFile(join(home, '.env'), 'utf8')).toMatch(/^COODRA_TELEMETRY_ENABLED=0$/m);
      expect(await readFile(join(userHome, '.codex', 'config.toml'), 'utf8')).not.toContain('COODRA NEUTRAL');
    });

    it('reports a conflict instead of redirecting an existing exporter', async () => {
      const { home, userHome } = await setup();
      const { writeFile } = await import('node:fs/promises');
      await writeFile(
        join(userHome, '.claude', 'settings.json'),
        JSON.stringify({ env: { OTEL_EXPORTER_OTLP_ENDPOINT: 'https://collector.example' } }),
      );
      const out = await install(home, userHome);
      expect(out).toContain('did not redirect it');
      const settings = JSON.parse(await readFile(join(userHome, '.claude', 'settings.json'), 'utf8'));
      expect(settings.env).toEqual({ OTEL_EXPORTER_OTLP_ENDPOINT: 'https://collector.example' });
    });

    it('dry-run writes no harness settings', async () => {
      const { home, userHome } = await setup();
      await install(home, userHome, { dryRun: true });
      await expect(stat(join(userHome, '.claude', 'settings.json'))).rejects.toThrow();
      await expect(stat(join(userHome, '.codex', 'config.toml'))).rejects.toThrow();
    });
  });
});
