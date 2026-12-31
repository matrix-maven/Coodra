import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { knownCodexBundlePaths } from '../../../src/lib/agents/codex-plugin.js';

describe('knownCodexBundlePaths', () => {
  it('looks in current and older ChatGPT app layouts', () => {
    const paths = knownCodexBundlePaths('/Users/x');
    for (const applications of ['/Applications', join('/Users/x', 'Applications')]) {
      const resources = join(applications, 'ChatGPT.app', 'Contents', 'Resources');
      expect(paths).toContain(join(resources, 'codex-cli', 'bin', 'codex'));
      expect(paths).toContain(join(resources, 'codex'));
    }
  });
});
