import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse as parseToml } from 'smol-toml';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  applyHarnessTelemetry,
  claudeManagedEnv,
  codexManagedBlock,
  configureClaudeTelemetry,
  configureCodexTelemetry,
  type HarnessConfigPaths,
  harnessConfigPaths,
  inspectHarnessTelemetry,
  unconfigureClaudeTelemetry,
  unconfigureCodexTelemetry,
} from '../../../src/lib/telemetry-harness-config.js';

// biome-ignore lint/suspicious/noExplicitAny: parsed JSON/TOML fixtures
type Json = Record<string, any>;

describe('COOD-124 managed harness telemetry config', () => {
  let root: string;
  let paths: HarnessConfigPaths;
  const port = 3100;
  const claude = () => JSON.parse(readFileSync(paths.claudeSettingsPath, 'utf8')) as Json;
  const writeClaude = (v: unknown) => {
    mkdirSync(join(root, 'home', '.claude'), { recursive: true });
    writeFileSync(paths.claudeSettingsPath, JSON.stringify(v, null, 2));
  };
  const writeCodex = (t: string) => {
    mkdirSync(join(root, 'home', '.codex'), { recursive: true });
    writeFileSync(paths.codexConfigPath, t);
  };
  const codex = () => readFileSync(paths.codexConfigPath, 'utf8');

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'coodra-telemetry-cfg-'));
    paths = {
      ...harnessConfigPaths(join(root, 'home'), join(root, 'coodra')),
      claudeManagedSettingsPaths: [join(root, 'managed-settings.json')],
    };
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  describe('Claude Code', () => {
    it('writes the neutral metadata-only exporter, preserves unrelated settings and is idempotent', () => {
      writeClaude({ theme: 'dark', env: { MY_VAR: 'x' }, enabledPlugins: { a: true } });
      expect(configureClaudeTelemetry(paths, port).action).toBe('wrote');
      const s = claude();
      expect(s.theme).toBe('dark');
      expect(s.enabledPlugins).toEqual({ a: true });
      expect(s.env.MY_VAR).toBe('x');
      expect(s.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT).toBe('http://127.0.0.1:3100/telemetry/claude_code/v1/logs');
      expect(s.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT).not.toMatch(/claude_code\/[^v]/); // never a project slug
      expect(s.env.OTEL_LOG_USER_PROMPTS).toBe('0');
      expect(configureClaudeTelemetry(paths, port).action).toBe('unchanged');
      expect(inspectHarnessTelemetry(paths, port).claude_code).toBe('configured');
    });

    it('creates settings when absent', () => {
      expect(configureClaudeTelemetry(paths, port).action).toBe('wrote');
      expect(claude().env.CLAUDE_CODE_ENABLE_TELEMETRY).toBe('1');
    });

    it('never redirects an existing exporter it did not write', () => {
      writeClaude({ env: { OTEL_EXPORTER_OTLP_ENDPOINT: 'https://collector.example' } });
      const before = readFileSync(paths.claudeSettingsPath, 'utf8');
      const out = configureClaudeTelemetry(paths, port);
      expect(out.action).toBe('conflict');
      expect(out.notes).toContain('OTEL_EXPORTER_OTLP_ENDPOINT');
      expect(readFileSync(paths.claudeSettingsPath, 'utf8')).toBe(before);
      expect(inspectHarnessTelemetry(paths, port).claude_code).toBe('other_exporter');
    });

    it.each([
      'OTEL_EXPORTER_OTLP_ENDPOINT',
      'OTEL_EXPORTER_OTLP_LOGS_ENDPOINT',
    ])('names a conflicting %s without printing its value', (key) => {
      writeClaude({ env: { [key]: 'https://user:QA_PRIVATE_MARKER@collector.invalid/?token=QA_PRIVATE_MARKER' } });
      const out = configureClaudeTelemetry(paths, port);
      expect(out.action).toBe('conflict');
      expect(out.notes).toContain(key);
      expect(out.notes).not.toContain('QA_PRIVATE_MARKER');
      expect(out.notes).not.toContain('collector.invalid');
    });

    it('does not echo settings content when the file cannot be parsed', () => {
      writeClaude({});
      writeFileSync(paths.claudeSettingsPath, '{"env": {"K": QA_PRIVATE_MARKER}}');
      for (const out of [configureClaudeTelemetry(paths, port), unconfigureClaudeTelemetry(paths, port)]) {
        expect(out.action).toBe('error');
        expect(out.notes).not.toContain('QA_PRIVATE');
      }
    });

    it('defers to managed settings that configure telemetry', () => {
      writeFileSync(
        paths.claudeManagedSettingsPaths[0] as string,
        JSON.stringify({ env: { CLAUDE_CODE_ENABLE_TELEMETRY: '0' } }),
      );
      expect(configureClaudeTelemetry(paths, port).action).toBe('conflict');
    });

    it('leaves an unparseable settings file untouched', () => {
      mkdirSync(join(root, 'home', '.claude'), { recursive: true });
      writeFileSync(paths.claudeSettingsPath, '{ not json');
      expect(configureClaudeTelemetry(paths, port).action).toBe('error');
      expect(readFileSync(paths.claudeSettingsPath, 'utf8')).toBe('{ not json');
    });

    it('removes only keys still holding Coodra values, keeping later user edits and other settings', () => {
      writeClaude({ env: { MY_VAR: 'x' } });
      configureClaudeTelemetry(paths, port);
      const s = claude();
      s.env.OTEL_LOGS_EXPORT_INTERVAL = '5000';
      writeClaude(s);
      const out = unconfigureClaudeTelemetry(paths, port);
      expect(out.action).toBe('removed');
      expect(out.notes).toContain('OTEL_LOGS_EXPORT_INTERVAL');
      expect(claude().env).toEqual({ MY_VAR: 'x', OTEL_LOGS_EXPORT_INTERVAL: '5000' });
      expect(unconfigureClaudeTelemetry(paths, port).action).toBe('absent');
    });

    it('removes exact generated values even if the ownership ledger was deleted', () => {
      configureClaudeTelemetry(paths, port);
      rmSync(paths.ledgerPath);
      expect(unconfigureClaudeTelemetry(paths, port).action).toBe('removed');
      expect(claude().env).toBeUndefined();
    });

    it('respects a user choice on a non-routing key', () => {
      writeClaude({ env: { OTEL_LOG_TOOL_DETAILS: '1' } });
      expect(configureClaudeTelemetry(paths, port).action).toBe('wrote');
      expect(claude().env.OTEL_LOG_TOOL_DETAILS).toBe('1');
      unconfigureClaudeTelemetry(paths, port);
      expect(claude().env).toEqual({ OTEL_LOG_TOOL_DETAILS: '1' });
    });
  });

  describe('Codex', () => {
    const original = 'model = "gpt-5"\n\n[projects."/x"]\ntrust_level = "trusted"\n';

    it('appends one marker block, keeps the file valid, is idempotent and removes cleanly', () => {
      writeCodex(original);
      expect(configureCodexTelemetry(paths, port).action).toBe('wrote');
      const parsed = parseToml(codex()) as Json;
      expect(parsed.model).toBe('gpt-5');
      expect(parsed.otel.exporter['otlp-http'].endpoint).toBe('http://127.0.0.1:3100/telemetry/codex/v1/logs');
      expect(parsed.otel.tool_result.max_bytes).toBe(0);
      expect(configureCodexTelemetry(paths, port).action).toBe('unchanged');
      expect(unconfigureCodexTelemetry(paths, port).action).toBe('removed');
      expect(codex()).toBe(original);
    });

    it('recognises the existing hand-installed neutral block as Coodra-owned', () => {
      writeCodex(`${original}\n${codexManagedBlock(port)}\n`);
      expect(configureCodexTelemetry(paths, port).action).toBe('unchanged');
      expect(inspectHarnessTelemetry(paths, port).codex).toBe('configured');
    });

    it('does not touch an [otel] table it did not write', () => {
      const other = `${original}\n[otel]\nexporter = { otlp-http = { endpoint = "https://collector.example" } }\n`;
      writeCodex(other);
      expect(configureCodexTelemetry(paths, port).action).toBe('conflict');
      expect(codex()).toBe(other);
      expect(inspectHarnessTelemetry(paths, port).codex).toBe('other_exporter');
    });

    it('keeps a hand-edited Coodra block on configure and on removal', () => {
      writeCodex(original);
      configureCodexTelemetry(paths, port);
      const edited = codex().replace('environment = "dev"', 'environment = "mine"');
      writeFileSync(paths.codexConfigPath, edited);
      expect(configureCodexTelemetry(paths, port).action).toBe('kept');
      expect(unconfigureCodexTelemetry(paths, port).action).toBe('kept');
      expect(codex()).toBe(edited);
    });

    it('regenerates its own block when the port changes', () => {
      writeCodex(original);
      configureCodexTelemetry(paths, 3100);
      expect(configureCodexTelemetry(paths, 3200).action).toBe('wrote');
      expect(codex()).toContain('127.0.0.1:3200/telemetry/codex/v1/logs');
      expect(codex().match(/BEGIN COODRA NEUTRAL TELEMETRY/g)).toHaveLength(1);
    });

    // What Codex does once the user approves hooks: it writes its tables before the trailing comment.
    const approvals =
      '\n[tui]\nscreen_reader_detection_done = true\n\n[hooks.state."a:b"]\ntrusted_hash = "sha256:0"\n';
    const withApprovals = () => {
      writeCodex('model = "x"\n');
      configureCodexTelemetry(paths, port);
      writeCodex(codex().replace('# END COODRA', `${approvals}# END COODRA`));
    };

    it('still owns its block after Codex writes tables inside the markers, and keeps them on removal', () => {
      withApprovals();
      expect(inspectHarnessTelemetry(paths, port).codex).toBe('configured');
      expect(configureCodexTelemetry(paths, port).action).toBe('unchanged');
      expect(unconfigureCodexTelemetry(paths, port).action).toBe('removed');
      expect(codex()).not.toMatch(/otel|COODRA/);
      expect(parseToml(codex())).toEqual({
        model: 'x',
        tui: { screen_reader_detection_done: true },
        hooks: { state: { 'a:b': { trusted_hash: 'sha256:0' } } },
      });
    });

    it('changes the port without losing what Codex added', () => {
      withApprovals();
      expect(configureCodexTelemetry(paths, 3999).action).toBe('wrote');
      expect(codex()).toContain('127.0.0.1:3999');
      expect((parseToml(codex()) as Json).hooks.state['a:b'].trusted_hash).toBe('sha256:0');
      expect(unconfigureCodexTelemetry(paths, 3999).action).toBe('removed');
      expect(codex()).not.toContain('otel');
    });

    it.each([
      ['a key added to [otel]', 'trace_exporter = "none"\n'],
      ['an added [otel.*] table', '\n[otel.metrics]\nenabled = true\n'],
    ])('treats %s as an edit and leaves the block', (_name, added) => {
      writeCodex('');
      configureCodexTelemetry(paths, port);
      writeCodex(codex().replace('# END COODRA', `${added}# END COODRA`));
      const before = codex();
      expect(unconfigureCodexTelemetry(paths, port).action).toBe('kept');
      expect(codex()).toBe(before);
    });

    // B1-5: an editor or a Windows checkout may rewrite the file with CRLF line endings.
    const toCrlf = () => writeFileSync(paths.codexConfigPath, codex().replace(/\r?\n/g, '\r\n'));

    it('removes its block from a CRLF file and keeps the tables Codex added', () => {
      withApprovals();
      toCrlf();
      expect(inspectHarnessTelemetry(paths, port).codex).toBe('configured');
      expect(configureCodexTelemetry(paths, port).action).toBe('unchanged');
      expect(unconfigureCodexTelemetry(paths, port).action).toBe('removed');
      expect(codex()).not.toMatch(/otel|COODRA/);
      expect(codex().replace(/\r\n/g, '')).not.toContain('\n');
      expect(parseToml(codex())).toEqual({
        model: 'x',
        tui: { screen_reader_detection_done: true },
        hooks: { state: { 'a:b': { trusted_hash: 'sha256:0' } } },
      });
    });

    it('changes the port in a CRLF file without mixing line endings', () => {
      withApprovals();
      toCrlf();
      expect(configureCodexTelemetry(paths, 3999).action).toBe('wrote');
      expect(codex()).toContain('127.0.0.1:3999');
      expect(codex().replace(/\r\n/g, '')).not.toMatch(/[\r\n]/);
      expect((parseToml(codex()) as Json).hooks.state['a:b'].trusted_hash).toBe('sha256:0');
      expect(unconfigureCodexTelemetry(paths, 3999).action).toBe('removed');
      expect(codex()).not.toContain('otel');
    });

    // B1-6: a child table is an edit wherever it sits between the markers.
    it.each([
      '[otel.extra]',
      '["otel".extra]',
      '[ \'otel\' . "my table" ]',
      '[[otel.extra]]',
    ])('treats %s after a hook approval as an edit', (header) => {
      withApprovals();
      writeCodex(codex().replace('# END COODRA', `\n${header}\nenabled = true\n# END COODRA`));
      const before = codex();
      expect(inspectHarnessTelemetry(paths, port).codex).toBe('edited');
      expect(unconfigureCodexTelemetry(paths, port).action).toBe('kept');
      expect(codex()).toBe(before);
    });

    it('treats [otel.extra] before a hook approval as an edit', () => {
      withApprovals();
      writeCodex(codex().replace(approvals, `\n[otel.extra]\nenabled = true\n${approvals}`));
      const before = codex();
      expect(unconfigureCodexTelemetry(paths, port).action).toBe('kept');
      expect(codex()).toBe(before);
    });

    // B1-7: parser errors quote the offending lines, which may hold a credential.
    it('does not echo file content when the config cannot be parsed', () => {
      writeCodex('endpoint = "https://collector.invalid/?token=QA_PRIVATE_MARKER" = =');
      const out = configureCodexTelemetry(paths, port);
      expect(out.action).toBe('error');
      expect(out.notes).not.toContain('QA_PRIVATE_MARKER');
    });

    // B1-8: text after a marker must not survive as a bare statement.
    it.each([' (managed)', ' # kept by me', '   '])('removes the whole annotated end marker line (%j)', (note) => {
      for (const eol of ['\n', '\r\n']) {
        for (const extra of ['', approvals]) {
          writeCodex('model = "x"\n');
          configureCodexTelemetry(paths, port);
          const annotated = codex().replace('# END COODRA NEUTRAL TELEMETRY', `${extra}$&${note}`);
          writeCodex(annotated.replace(/\n/g, eol));
          expect(configureCodexTelemetry(paths, 3999).action).toBe('wrote');
          expect(codex()).toContain(`# END COODRA NEUTRAL TELEMETRY${note}`);
          expect(() => parseToml(codex())).not.toThrow();
          expect(unconfigureCodexTelemetry(paths, 3999).action).toBe('removed');
          expect(codex()).not.toMatch(/otel|COODRA|managed|kept by me/);
          expect((parseToml(codex()) as Json).model).toBe('x');
        }
      }
    });

    it('does not write when the file would not parse afterwards, and keeps ownership for a retry', () => {
      writeCodex('');
      configureCodexTelemetry(paths, port);
      const broken = `${codex()}\n[broken\n`;
      writeCodex(broken);
      for (const out of [configureCodexTelemetry(paths, 3999), unconfigureCodexTelemetry(paths, port)]) {
        expect(out.action).toBe('error');
        expect(codex()).toBe(broken);
      }
      writeCodex(broken.replace('[broken\n', ''));
      expect(unconfigureCodexTelemetry(paths, port).action).toBe('removed');
    });

    it('treats a key added right after the end marker as part of [otel]', () => {
      writeCodex('model = "x"\n');
      configureCodexTelemetry(paths, port);
      writeCodex(`${codex()}trace_exporter = "none"\n`);
      const before = codex();
      expect(unconfigureCodexTelemetry(paths, port).action).toBe('kept');
      expect(codex()).toBe(before);
    });

    it('leaves unparseable TOML untouched', () => {
      writeCodex('this is = = not toml');
      expect(configureCodexTelemetry(paths, port).action).toBe('error');
      expect(codex()).toBe('this is = = not toml');
    });
  });

  it('applyHarnessTelemetry reports per harness and never throws', () => {
    const out = applyHarnessTelemetry('configure', ['claude_code', 'codex'], paths, port);
    expect(out.map((o) => [o.harness, o.action])).toEqual([
      ['claude_code', 'wrote'],
      ['codex', 'wrote'],
    ]);
    expect(Object.keys(claudeManagedEnv(port))).toContain('OTEL_LOG_RAW_API_BODIES');
  });
});
