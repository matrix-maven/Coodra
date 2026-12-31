import { applyPatchExecution, applyPatchPaths } from '../apply-patch.js';
import type { HookEvent } from '../event.js';
import { normalizeSessionId } from '../normalize-session-id.js';
import type { CodexHookPayload } from '../payloads/codex.js';

const PHASE_MAP: Readonly<Record<CodexHookPayload['hook_event_name'], HookEvent['eventPhase']>> = {
  PreToolUse: 'pre',
  PostToolUse: 'post',
  SessionStart: 'session_start',
  SessionEnd: 'session_end',
  Stop: 'turn_end',
  UserPromptSubmit: 'user_prompt',
  ConfigChange: 'config_change',
  PermissionRequest: 'permission_request',
  PreCompact: 'pre_compact',
  PostCompact: 'post_compact',
  SubagentStart: 'subagent_start',
  SubagentStop: 'subagent_stop',
};

function extractFilePath(input: unknown): string | undefined {
  if (!input || typeof input !== 'object') return undefined;
  const record = input as Record<string, unknown>;
  for (const key of ['file_path', 'filePath', 'path']) {
    const value = record[key];
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return undefined;
}

export interface AdaptCodexOptions {
  readonly now?: () => Date;
}

export function adaptCodex(payload: CodexHookPayload, options: AdaptCodexOptions = {}): HookEvent {
  const now = options.now ?? (() => new Date());
  const phase = PHASE_MAP[payload.hook_event_name];
  const isUserPrompt = payload.hook_event_name === 'UserPromptSubmit';

  const event: HookEvent = {
    agentType: 'codex',
    eventPhase: phase,
    sessionId: normalizeSessionId(payload.session_id),
    toolName: isUserPrompt ? 'user_prompt' : (payload.tool_name ?? ''),
    toolInput: isUserPrompt ? { prompt: payload.prompt ?? '' } : payload.tool_input,
    rawAt: now().toISOString(),
  };

  const turnId = payload.tool_use_id ?? payload.tool_call_id ?? payload.turn_id;
  if (turnId !== undefined) {
    (event as { turnId?: string }).turnId = turnId;
  }
  if (payload.hook_event_name === 'PostToolUse') {
    event.toolResult = payload.tool_response;
    // Only apply_patch has a verified success report; shell and other tools stay unknown (never proof).
    event.executionStatus =
      payload.tool_name === 'apply_patch' ? applyPatchExecution(payload.tool_response) : 'unknown';
  }
  if (payload.stop_hook_active !== undefined) event.stopHookActive = payload.stop_hook_active;
  if (typeof payload.last_assistant_message === 'string') {
    (event as { lastAssistantMessage?: string }).lastAssistantMessage = payload.last_assistant_message;
  }
  if (payload.permission_mode !== undefined) {
    (event as { permissionMode?: string }).permissionMode = payload.permission_mode;
  }
  const patchInput = payload.tool_input as { command?: unknown } | undefined;
  const filePath =
    extractFilePath(payload.tool_input) ??
    (payload.tool_name === 'apply_patch' ? applyPatchPaths(patchInput?.command)[0] : undefined);
  if (filePath !== undefined) {
    (event as { filePath?: string }).filePath = filePath;
  }
  if (payload.cwd !== undefined) {
    (event as { cwd?: string }).cwd = payload.cwd;
  }
  if (payload.agent_type !== undefined) {
    (event as { subagentType?: string }).subagentType = payload.agent_type;
  }
  if (payload.agent_id !== undefined) {
    (event as { subagentId?: string }).subagentId = payload.agent_id;
  }
  if (payload.trigger !== undefined) {
    (event as { compactTrigger?: string }).compactTrigger = payload.trigger;
  }
  return event;
}
