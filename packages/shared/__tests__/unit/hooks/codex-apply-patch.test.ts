import { describe, expect, it } from 'vitest';

import { CHECKPOINT_MUTATING_TOOLS, captureLifecycleEvidence } from '../../../src/capture.js';
import { adaptCodex } from '../../../src/hooks/adapters/codex.js';
import { applyPatchExecution, applyPatchPaths } from '../../../src/hooks/apply-patch.js';
import { CodexHookPayloadSchema } from '../../../src/hooks/payloads/codex.js';

// Payload shapes observed live on Codex 0.171.0-alpha.13.2 (COOD-134 probe, 1 December 2026).
const ADD = '*** Begin Patch\n*** Add File: notes.txt\n+probe\n*** End Patch';
const SUCCESS = 'Exit code: 0\nWall time: 0 seconds\nOutput:\nSuccess. Updated the following files:\nA notes.txt\n';

const post = (extra: Record<string, unknown> = {}) =>
  adaptCodex(
    CodexHookPayloadSchema.parse({
      session_id: '01a23076-f764-74c1-88e9-296f3964a4d9',
      turn_id: '01a23076-fd32-7092-ac5f-f0cb10ada10d',
      cwd: '/project',
      hook_event_name: 'PostToolUse',
      model: 'gpt-6.2-sol',
      permission_mode: 'bypassPermissions',
      tool_name: 'apply_patch',
      tool_input: { command: ADD },
      tool_response: SUCCESS,
      tool_use_id: 'exec-4ae75098-e31b-499b-932e-b4df751f7be1',
      ...extra,
    }),
  );

describe('Codex apply_patch (COOD-134)', () => {
  it('reads every touched path from the patch envelope', () => {
    expect(
      applyPatchPaths(
        '*** Begin Patch\n*** Update File: a.ts\n@@\n-x\n+y\n*** Move to: b.ts\n*** Delete File: c.ts\n' +
          '*** Add File: a.ts\n+z\n*** End Patch',
      ),
    ).toEqual(['a.ts', 'b.ts', 'c.ts']);
    expect(applyPatchPaths(undefined)).toEqual([]);
  });

  it('treats only the exact success report as proof', () => {
    expect(applyPatchExecution(SUCCESS)).toBe('succeeded');
    expect(applyPatchExecution('Exit code: 1\nWall time: 0 seconds\nOutput:\nerror: no such file\n')).toBe('failed');
    expect(applyPatchExecution('Exit code: 0\nOutput:\nsomething else\n')).toBe('unknown');
    expect(applyPatchExecution('Success. Updated the following files:\nA x\n')).toBe('unknown');
    expect(applyPatchExecution({ exit_code: 0 })).toBe('unknown');
  });

  it('adapts a successful apply_patch into proven mutation evidence', () => {
    const event = post();
    expect(event).toMatchObject({
      toolName: 'apply_patch',
      filePath: 'notes.txt',
      executionStatus: 'succeeded',
      toolResult: SUCCESS,
      turnId: 'exec-4ae75098-e31b-499b-932e-b4df751f7be1',
      permissionMode: 'bypassPermissions',
    });
    expect(CHECKPOINT_MUTATING_TOOLS.has(event.toolName)).toBe(true);
  });

  it('never treats shell output as proof, even when it says success', () => {
    const event = post({ tool_name: 'Bash', tool_input: { command: 'printf x > a' }, tool_response: SUCCESS });
    expect(event.executionStatus).toBe('unknown');
    expect(CHECKPOINT_MUTATING_TOOLS.has('Bash')).toBe(false);
  });

  it('carries the Stop loop guard and last message', () => {
    const event = adaptCodex(
      CodexHookPayloadSchema.parse({
        session_id: 's',
        hook_event_name: 'Stop',
        stop_hook_active: true,
        last_assistant_message: null,
      }),
    );
    expect(event.stopHookActive).toBe(true);
    expect(event.lastAssistantMessage).toBeUndefined();
  });

  it('excludes the whole patch when any touched file is private', () => {
    const patch = '*** Begin Patch\n*** Update File: src/a.ts\n@@\n-a\n+b\n*** Add File: .env\n+TOKEN=x\n*** End Patch';
    const captured = captureLifecycleEvidence(post({ tool_input: { command: patch } }), '/project', {
      toolResults: true,
    });
    expect(captured.exclusion).toBe('excluded');
    expect(captured.input.value).toBeNull();
    const fine = captureLifecycleEvidence(post(), '/project', { toolResults: true });
    expect(fine.exclusion).toBeNull();
    expect(fine.output.value).toBe(SUCCESS);
  });
});
