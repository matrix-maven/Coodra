import { describe, expect, it } from 'vitest';
import { extractHookOutput } from '../../../src/doctor/checks/29-pre-tool-use-loop.js';

const envelope = {
  ok: true,
  hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'no .env' },
};

describe('doctor check 29 hook output', () => {
  it.each([
    ['structuredContent', { structuredContent: { hookOutput: envelope } }],
    ['text content', { content: [{ type: 'text', text: JSON.stringify({ hookOutput: envelope }) }] }],
  ])('reads the decision from %s', (_name, result) => {
    expect(extractHookOutput({ result })?.permissionDecision).toBe('deny');
  });
});
