import { isAbsolute, relative, resolve } from 'node:path';
import { z } from 'zod';
import { applyPatchPaths } from './hooks/apply-patch.js';
import type { HookEvent } from './hooks/event.js';

/** Content capture is deliberately separate from native metadata telemetry. */
export const capturePolicySchema = z
  .object({
    toolResults: z.boolean().default(false),
    excludeTools: z.array(z.string().min(1).max(256)).max(100).default([]),
    /** Project-relative paths/prefixes; no glob semantics. */
    excludePaths: z.array(z.string().min(1).max(1024)).max(100).default([]),
    maxBytes: z.number().int().min(256).max(65_536).default(16_384),
  })
  .strict();
export type CapturePolicy = z.infer<typeof capturePolicySchema>;

/** Explicit binding at source acceptance. Unknown historical membership is never backfilled. */
export const workPackBindingSchema = z
  .object({
    association: z.enum(['bound', 'unbound', 'unknown']),
    bindingId: z.string().nullable(),
    revision: z.number().int().nonnegative(),
    workPackIds: z.array(z.string()).max(10),
  })
  .strict();
export type WorkPackBinding = z.infer<typeof workPackBindingSchema>;

/** Checkpoint coordination is opt-in: `off` (default) never alters Stop behavior. */
export const checkpointPolicySchema = z.object({ stop: z.enum(['off', 'request']).default('off') }).strict();
export type CheckpointPolicy = z.infer<typeof checkpointPolicySchema>;
export function resolveCheckpointPolicy(raw: unknown): CheckpointPolicy {
  const parsed = checkpointPolicySchema.safeParse(raw ?? {});
  return parsed.success ? parsed.data : { stop: 'off' };
}

export const lifecycleEvidenceSchema = z
  .object({
    v: z.literal(1),
    source: z
      .object({
        runId: z.string(),
        sessionId: z.string(),
        agentType: z.string(),
        eventPhase: z.string(),
        toolUseId: z.string().nullable(),
        subagentId: z.string().nullable(),
        subagentType: z.string().nullable(),
        observedAt: z.string().datetime(),
        // The current Run pointer cannot establish source-time membership.
        workPackAssociation: z.enum(['unknown', 'bound', 'unbound']),
        workPackBinding: workPackBindingSchema.optional(),
      })
      .strict(),
    executionStatus: z.enum(['succeeded', 'failed', 'unknown']),
    inputState: z.enum(['captured', 'redacted', 'omitted', 'unavailable', 'truncated']),
    outputState: z.enum(['captured', 'redacted', 'omitted', 'unavailable', 'truncated']),
    exclusion: z.enum(['invalid_policy', 'excluded']).nullable(),
  })
  .strict();
export type LifecycleEvidence = z.infer<typeof lifecycleEvidenceSchema>;

/**
 * Content-free lifecycle markers: never evidence worth a checkpoint, so repeated Stops cannot self-trigger one.
 * Shared by the checkpoint coordinator and read-only diagnostics so both count uncovered evidence the same way.
 */
export const CHECKPOINT_LIFECYCLE_MARKERS: ReadonlySet<string> = new Set([
  'SessionStart',
  'Stop',
  'StopFailure',
  'SessionEnd',
  'PreCompact',
  'UserPromptSubmit',
  'Notification',
]);
/** Tools whose proven-successful result is meaningful mutation evidence. Shell is deliberately absent. */
export const CHECKPOINT_MUTATING_TOOLS: ReadonlySet<string> = new Set([
  'Write',
  'Edit',
  'MultiEdit',
  'NotebookEdit',
  // Codex reports every file edit (add, update, delete, move) as apply_patch.
  'apply_patch',
]);

function patchPathsOf(event: HookEvent): string[] {
  if (event.toolName !== 'apply_patch') return [];
  const input = event.toolInput;
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return [];
  return applyPatchPaths((input as Record<string, unknown>).command);
}

export interface CapturedValue {
  readonly state: 'captured' | 'redacted' | 'omitted' | 'unavailable' | 'truncated';
  readonly value: unknown;
}

const SENSITIVE_KEY = /password|secret|token|authorization|credential|api[_-]?key|private[_-]?key|cookie/i;
const PRIVATE_PATH = /(^|\/)(\.env(?:\.[^/]*)?|\.ssh|\.aws|\.gnupg|credentials|[^/]*\.(?:pem|key|p12|pfx))(\/|$)/i;

function redactText(value: string): string {
  return value
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/g, '[REDACTED]')
    .replace(/\b(?:sk-[\w-]{12,}|gh[pousr]_[\w]{16,}|AKIA[A-Z0-9]{16})\b/g, '[REDACTED]')
    .replace(/\b(Bearer\s+)[\w.\-+/=]+/gi, '$1[REDACTED]')
    .replace(/((?:password|secret|token|api[_-]?key)["']?\s*[=:]\s*)(["'])(.*?)\2/gi, '$1$2[REDACTED]$2')
    .replace(/((?:password|secret|token|api[_-]?key)\s*[=:]\s*)[^\s,;"']+/gi, '$1[REDACTED]');
}

/** Never serialize an unbounded/raw value into the outbox, including on error. */
export function captureValue(value: unknown, maxBytes: number): CapturedValue {
  if (value === undefined) return { state: 'unavailable', value: null };
  let truncated = false;
  let redacted = false;
  let budget = maxBytes;
  const seen = new WeakSet<object>();
  function visit(item: unknown, depth: number): unknown {
    if (budget <= 0 || depth > 8) {
      truncated = true;
      return null;
    }
    budget -= 8;
    if (typeof item === 'string') {
      if (Buffer.byteLength(item, 'utf8') > Math.max(0, budget)) {
        truncated = true;
        return null;
      }
      const safe = redactText(item);
      redacted ||= safe !== item;
      // Bound strings before serialization; final encoded-size guard below is authoritative.
      const text = safe.slice(0, Math.max(0, budget));
      truncated ||= text.length < safe.length;
      budget -= Buffer.byteLength(text, 'utf8');
      return text;
    }
    if (item === null || typeof item === 'boolean' || typeof item === 'number') return item;
    if (typeof item !== 'object') return null;
    if (seen.has(item)) {
      truncated = true;
      return null;
    }
    seen.add(item);
    if (Array.isArray(item)) {
      const result: unknown[] = [];
      for (const entry of item) {
        if (result.length >= 64 || budget <= 0) {
          truncated = true;
          break;
        }
        result.push(visit(entry, depth + 1));
      }
      return result;
    }
    const result: Record<string, unknown> = Object.create(null);
    let keys = 0;
    for (const [key, entry] of Object.entries(item)) {
      if (++keys > 64 || budget <= 0 || key.length > 256) {
        truncated = true;
        break;
      }
      const safeKey = redactText(key);
      redacted ||= safeKey !== key;
      budget -= Buffer.byteLength(safeKey, 'utf8');
      if (SENSITIVE_KEY.test(key)) {
        result[safeKey] = '[REDACTED]';
        redacted = true;
      } else result[safeKey] = visit(entry, depth + 1);
    }
    return result;
  }
  try {
    const safe = visit(value, 0);
    if (Buffer.byteLength(JSON.stringify(safe), 'utf8') > maxBytes) {
      return { state: 'truncated', value: null };
    }
    return { state: truncated ? 'truncated' : redacted ? 'redacted' : 'captured', value: safe };
  } catch {
    // Host payloads are JSON, but embedded callers may supply getters/cycles.
    return { state: 'omitted', value: null };
  }
}

export function captureLifecycleEvidence(
  event: HookEvent,
  root: string,
  policyInput?: unknown,
): {
  input: CapturedValue;
  output: CapturedValue;
  exclusion: 'invalid_policy' | 'excluded' | null;
} {
  const parsed = capturePolicySchema.safeParse(policyInput ?? {});
  const policy = parsed.success ? parsed.data : null;
  let excluded = policy === null || policy.excludeTools.includes(event.toolName);
  const result =
    event.toolResult !== null && typeof event.toolResult === 'object' && !Array.isArray(event.toolResult)
      ? (event.toolResult as Record<string, unknown>)
      : {};
  // A patch can touch several files: every one of them must pass the privacy and scope checks.
  const paths = [event.filePath, result.filePath, result.file_path, ...patchPathsOf(event)].filter(
    (path): path is string => typeof path === 'string',
  );
  for (const filePath of paths) {
    const absolute = resolve(root, filePath);
    const path = relative(root, absolute).replaceAll('\\', '/');
    excluded ||= isAbsolute(path) || path === '..' || path.startsWith('../') || PRIVATE_PATH.test(path);
    excluded ||=
      policy?.excludePaths.some((prefix) => {
        const normalized = relative(root, resolve(root, prefix)).replaceAll('\\', '/').replace(/\/$/, '');
        return path === normalized || path.startsWith(`${normalized}/`);
      }) ?? false;
  }
  const omitted: CapturedValue = { state: 'omitted', value: null };
  const input = excluded ? omitted : captureValue(event.toolInput, policy?.maxBytes ?? 16_384);
  const output = excluded || !policy?.toolResults ? omitted : captureValue(event.toolResult, policy.maxBytes);
  return { input, output, exclusion: policy === null ? 'invalid_policy' : excluded ? 'excluded' : null };
}
