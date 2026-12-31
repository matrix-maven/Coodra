import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { nativeTelemetryCheck } from '../../../src/doctor/checks/40-native-telemetry.js';
import type { CheckContext } from '../../../src/doctor/types.js';

describe('doctor check 40 — native telemetry (COOD-124)', () => {
  let root: string;
  const ctx = (): CheckContext => ({
    coodraHome: join(root, 'coodra'),
    dataDb: join(root, 'coodra', 'data.db'),
    cwd: root,
    env: { HOME: join(root, 'user') },
    mcpPort: 3100,
    webPort: 3001,
    now: () => new Date(),
    timeoutMs: 2000,
    platform: 'darwin',
    nodeVersion: '22.0.0',
  });
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'coodra-doctor-tel-'));
    mkdirSync(join(root, 'coodra'), { recursive: true });
    mkdirSync(join(root, 'user', '.claude'), { recursive: true });
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('is green when opted out, and yellow when enabled but another exporter is in place', async () => {
    writeFileSync(join(root, 'coodra', '.env'), 'COODRA_TELEMETRY_ENABLED=0\n');
    expect((await nativeTelemetryCheck.run(ctx())).status).toBe('green');
    writeFileSync(join(root, 'coodra', '.env'), 'COODRA_TELEMETRY_ENABLED=1\n');
    writeFileSync(
      join(root, 'user', '.claude', 'settings.json'),
      JSON.stringify({ env: { OTEL_EXPORTER_OTLP_ENDPOINT: 'https://collector.example' } }),
    );
    const r = await nativeTelemetryCheck.run(ctx());
    expect(r.status).toBe('yellow');
    expect(r.detail).toContain('other exporter');
  });

  it('is yellow when enabled with no exporter configured', async () => {
    writeFileSync(join(root, 'coodra', '.env'), 'COODRA_TELEMETRY_ENABLED=1\n');
    expect((await nativeTelemetryCheck.run(ctx())).status).toBe('yellow');
  });
});
