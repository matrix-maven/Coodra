import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { installCodexPlugin } from '../../../packages/cli/src/lib/agents/codex-plugin.js';

// COOD-134 live fixture: generate the current Codex plugin (hooks.json, hook-runner.mjs, .mcp.json) into an
// isolated user home and Coodra store. Codex never registers it: run.py passes hooks and the MCP server as `-c`
// overrides so the real ~/.codex is neither read for config nor written.
const root = resolve(process.argv[2] as string);
const repo = resolve(import.meta.dirname, '../../..');
const store = join(root, 'coodra');
await mkdir(store, { recursive: true });
await writeFile(join(store, '.env'), '');
const { paths } = await installCodexPlugin(
  {
    cwd: join(root, 'repo'),
    userHome: join(root, 'user'),
    projectSlug: 'codex-live',
    bridgePort: 3101,
    force: true,
    dryRun: false,
    mcpEntryOptions: {
      mcpServerBin: join(repo, 'apps/mcp-server/dist/index.js'),
      clerkSecretKey: 'sk_test_replace_me', // the solo local-development sentinel a real install writes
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
process.stdout.write(JSON.stringify(paths));
