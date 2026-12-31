import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { installClaudePlugin } from '../../../packages/cli/src/lib/agents/claude-plugin.js';

// Generate the actual current hook template without invoking a user-level installer.
const root = resolve(process.argv[2]);
const repo = resolve(import.meta.dirname, '../../..');
const result = await installClaudePlugin(
  {
    cwd: join(root, 'project'),
    userHome: join(root, 'installer-home'),
    projectSlug: 'context-recovery',
    bridgePort: 3101,
    force: true,
    dryRun: false,
    mcpEntryOptions: {
      mcpServerBin: join(repo, 'apps/mcp-server/dist/index.js'),
      clerkSecretKey: '',
      migrationsDir: join(repo, 'packages/db/drizzle'),
      coodraHome: join(root, 'store'),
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
// Bare stdio server projection, not a native plugin-install/upgrade acceptance claim.
for (const groups of Object.values(generated.hooks) as Array<Array<{ hooks: Array<Record<string, unknown>> }>>) {
  for (const group of groups) for (const hook of group.hooks) hook.server = 'coodra';
}
const recorder = {
  type: 'command',
  command: `python3 '${join(repo, 'scripts/acceptance/claude-context-recovery/record-hook.py').replaceAll("'", "'\\''")}'`,
  timeout: 3,
};
for (const groups of Object.values(generated.hooks) as Array<Array<{ hooks: Array<Record<string, unknown>> }>>) {
  groups.push({ hooks: [recorder] });
}
await writeFile(join(root, 'project/.claude/settings.json'), JSON.stringify(generated, null, 2));
await writeFile(
  join(root, 'mcp.json'),
  JSON.stringify(
    {
      mcpServers: {
        coodra: {
          command: process.execPath,
          args: [join(repo, 'apps/mcp-server/dist/index.js'), '--transport', 'stdio'],
          env: {
            COODRA_HOME: join(root, 'store'),
            COODRA_CONTEXT_PACKS_ROOT: join(root, 'mirrors'),
            COODRA_MODE: 'solo',
            COODRA_AGENT_TYPE: 'claude_code',
            COODRA_MIGRATIONS_DIR: join(repo, 'packages/db/drizzle'),
          },
        },
      },
    },
    null,
    2,
  ),
);
