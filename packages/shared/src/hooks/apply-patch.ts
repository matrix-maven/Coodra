/**
 * Codex apply_patch envelopes (COOD-134). Codex reports every file edit as `apply_patch` with the patch text in
 * `tool_input.command`, and its successful result as model-facing text. Shapes observed live on Codex
 * 0.171.0-alpha.13.2; a patch Codex rejects before applying fires no PostToolUse at all.
 */
const PATCH_FILE_HEADER = /^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gm;

/** Every file path an apply_patch envelope touches, in order, de-duplicated. */
export function applyPatchPaths(patch: unknown): string[] {
  if (typeof patch !== 'string') return [];
  const paths: string[] = [];
  for (const match of patch.matchAll(PATCH_FILE_HEADER)) {
    const path = (match[1] ?? '').trim();
    if (path.length > 0 && !paths.includes(path)) paths.push(path);
  }
  return paths;
}

/**
 * Execution status of an apply_patch result. Only Codex's exact success report counts as proof
 * (`Exit code: 0` first, then `Success. Updated the following files:`); a non-zero exit code is a failure;
 * anything else (truncated, reworded, structured) stays unknown and is never treated as a proven mutation.
 */
export function applyPatchExecution(response: unknown): 'succeeded' | 'failed' | 'unknown' {
  if (typeof response !== 'string') return 'unknown';
  const exit = /^Exit code: (-?\d+)\r?\n/.exec(response);
  if (exit === null) return 'unknown';
  if (exit[1] !== '0') return 'failed';
  return /^Success\. Updated the following files:\r?$/m.test(response) ? 'succeeded' : 'unknown';
}
