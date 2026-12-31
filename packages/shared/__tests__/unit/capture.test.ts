import { describe, expect, it } from 'vitest';
import { captureLifecycleEvidence, captureValue } from '../../src/capture.js';
import { adaptClaudeCode } from '../../src/hooks/adapters/claude-code.js';

const event = (extra = {}) =>
  adaptClaudeCode({
    session_id: 'fixture-session',
    hook_event_name: 'PostToolUse',
    tool_name: 'Write',
    tool_use_id: 'fixture-write',
    cwd: '/project',
    tool_input: { file_path: '/project/src/example.ts', content: 'fixture' },
    tool_response: { type: 'create', filePath: '/project/src/example.ts' },
    ...extra,
  });

describe('lifecycle evidence capture', () => {
  it('keeps documented structured results separate from unknown/failed execution', () => {
    expect(event().executionStatus).toBe('succeeded');
    expect(event({ tool_response: { is_error: true } }).executionStatus).toBe('failed');
    expect(event({ tool_response: 'arbitrary text' }).executionStatus).toBe('unknown');
    expect(event({ tool_name: 'Bash', tool_response: { stdout: 'ok' } }).executionStatus).toBe('unknown');
    // Real Edit response shape (Claude Code 2.1.330): filePath without `type`.
    expect(event({ tool_name: 'Edit', tool_response: { filePath: '/project/src/example.ts' } }).executionStatus).toBe(
      'succeeded',
    );
    // An unresolved hook placeholder is not proof.
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal Claude Code hook placeholder
    expect(event({ tool_name: 'Edit', tool_response: { filePath: '${tool_response.filePath}' } }).executionStatus).toBe(
      'unknown',
    );
    expect(event({ tool_name: 'Edit', tool_response: { filePath: '' } }).executionStatus).toBe('unknown');
    expect(event({ tool_name: 'MultiEdit', tool_response: { filePath: '/project/a.ts' } }).executionStatus).toBe(
      'unknown',
    );
    const failed = event({ hook_event_name: 'PostToolUseFailure', tool_error: 'failed', tool_response: undefined });
    expect(failed.executionStatus).toBe('failed');
    expect(failed.toolResult).toBe('failed');
  });

  it('omits results by default and requires explicit result capture configuration', () => {
    expect(captureLifecycleEvidence(event(), '/project').output).toEqual({ state: 'omitted', value: null });
    expect(captureLifecycleEvidence(event(), '/project', { toolResults: true }).output.state).toBe('captured');
    expect(
      captureLifecycleEvidence(event({ tool_response: undefined }), '/project', { toolResults: true }).output.state,
    ).toBe('unavailable');
  });

  it('omits excluded tools, private paths, outside-root paths and invalid policies', () => {
    for (const path of ['/project/.env', '/project/.aws/credentials', '/project/key.pem', '/elsewhere/file']) {
      const result = captureLifecycleEvidence(
        event({ tool_input: { file_path: path, content: 'do-not-store' } }),
        '/project',
        { toolResults: true },
      );
      expect(result.input.value).toBeNull();
      expect(result.output.value).toBeNull();
    }
    expect(captureLifecycleEvidence(event(), '/project', { excludeTools: ['Write'] }).exclusion).toBe('excluded');
    expect(captureLifecycleEvidence(event(), '/project', { excludePaths: ['src'] }).exclusion).toBe('excluded');
    expect(captureLifecycleEvidence(event(), '/project', { toolResults: 'true' }).exclusion).toBe('invalid_policy');
  });

  it('redacts secrets in nested keys/text and bounds encoded bytes, depth and arrays', () => {
    const secret = 'sk-abcdefghijklmnopqrstuv';
    const safe = captureValue({ credentials: { password: 'private' }, result: `Bearer ${secret}` }, 2048);
    expect(safe.state).toBe('redacted');
    expect(JSON.stringify(safe)).not.toContain(secret);
    expect(JSON.stringify(safe)).not.toContain('private');
    expect(captureValue('{"password": "private word", "safe": true}', 2048).value).not.toContain('private');
    for (const value of [
      '漢'.repeat(50_000),
      Array.from({ length: 200 }, () => 'x'.repeat(500)),
      { ['a'.repeat(1000)]: 'x' },
    ]) {
      const bounded = captureValue(value, 256);
      expect(bounded.state).toBe('truncated');
      expect(Buffer.byteLength(JSON.stringify(bounded.value))).toBeLessThanOrEqual(256);
    }
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(captureValue(cyclic, 256).state).toBe('truncated');
  });

  it('checks excluded result paths even when the host omitted tool input', () => {
    const result = captureLifecycleEvidence(
      event({ tool_input: undefined, tool_response: { filePath: '/project/.env', content: 'private' } }),
      '/project',
      { toolResults: true },
    );
    expect(result.output.value).toBeNull();
    expect(result.exclusion).toBe('excluded');
  });

  it('preserves the native Stop recursion guard without claiming host enforcement', () => {
    const stop = adaptClaudeCode({ hook_event_name: 'Stop', session_id: 's', stop_hook_active: true });
    expect(stop.stopHookActive).toBe(true);
    expect(stop.toolResult).toBeUndefined();
  });
});
