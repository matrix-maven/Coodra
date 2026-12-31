import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { runInstallCommand } from '../../../packages/cli/src/commands/install.js';
import { installClaudePlugin } from '../../../packages/cli/src/lib/agents/claude-plugin.js';

// COOD-124 live fixture setup: the real installer writes the default exporters into an isolated user
// home; two registered repos get the current generated hooks projected to an isolated stdio server;
// a third repo is unregistered. Never touches the real ~/.claude, ~/.codex or ~/.coodra.
const root = resolve(process.argv[2] as string);
const port = process.argv[3] as string;
const repo = resolve(import.meta.dirname, '../../..');
const store = join(root, 'coodra');
const user = join(root, 'user');
await mkdir(join(user, '.claude'), { recursive: true });
await mkdir(join(user, '.codex'), { recursive: true });
await writeFile(join(user, '.codex', 'config.toml'), 'model_reasoning_effort = "low"\n');

const install = async (extra: Record<string, unknown> = {}) => {
  try {
    await runInstallCommand(
      {
        home: store,
        userHome: user,
        env: { MCP_SERVER_PORT: port },
        graphifyRunner: async () => ({ ok: true }),
        graphifyProbeUv: async () => true,
        graphifyVerify: async () => ({ ok: true }),
        json: true,
        ...extra,
      },
      {
        writeStdout: (c) => process.stdout.write(c),
        writeStderr: (c) => process.stderr.write(c),
        exit: (code) => {
          throw new Error(`__exit__:${code}`);
        },
      },
    );
  } catch (err) {
    if (!(err as Error).message.startsWith('__exit__:0')) throw err;
  }
};
await install();
await install(); // repeat install / upgrade must be idempotent

for (const name of ['repo-a', 'repo-b']) {
  const project = join(root, name);
  await mkdir(join(project, '.coodra'), { recursive: true });
  await mkdir(join(project, '.claude'), { recursive: true });
  await writeFile(join(project, '.coodra', 'config.json'), JSON.stringify({ projectSlug: `live-${name}` }));
  const result = await installClaudePlugin(
    {
      cwd: project,
      userHome: join(root, `installer-${name}`),
      projectSlug: `live-${name}`,
      bridgePort: 3101,
      force: true,
      dryRun: false,
      mcpEntryOptions: {
        mcpServerBin: join(repo, 'apps/mcp-server/dist/index.js'),
        clerkSecretKey: '',
        migrationsDir: join(repo, 'packages/db/drizzle'),
        coodraHome: store,
      },
    },
    {
      detect: async () => null,
      installMarketplaceAndPlugin: async () => {
        throw new Error('not allowed');
      },
      uninstallPlugin: async () => {
        throw new Error('not allowed');
      },
      isInstalled: async () => false,
    },
  );
  const generated = JSON.parse(await readFile(result.paths.hooksPath, 'utf8'));
  for (const groups of Object.values(generated.hooks) as Array<Array<{ hooks: Array<Record<string, unknown>> }>>)
    for (const group of groups) for (const hook of group.hooks) hook.server = 'coodra';
  await writeFile(join(project, '.claude', 'settings.json'), JSON.stringify(generated, null, 2));
}
await mkdir(join(root, 'repo-unregistered'), { recursive: true });
await writeFile(
  join(root, 'mcp.json'),
  JSON.stringify({
    mcpServers: {
      coodra: {
        command: process.execPath,
        args: [join(repo, 'apps/mcp-server/dist/index.js'), '--transport', 'stdio'],
        env: {
          COODRA_HOME: store,
          COODRA_CONTEXT_PACKS_ROOT: join(root, 'mirrors'),
          COODRA_MODE: 'solo',
          COODRA_AGENT_TYPE: 'claude_code',
          COODRA_MIGRATIONS_DIR: join(repo, 'packages/db/drizzle'),
        },
      },
    },
  }),
);
