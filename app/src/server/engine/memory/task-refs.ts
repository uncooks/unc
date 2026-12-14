import { McpToolError } from "@/server/engine/mcp-tool-error";
import { maskCode } from "@/server/engine/memory/mask-code";

/**
 * Detects task-number references in memory field content. Memories must hold
 * timeless knowledge and never couple themselves to ephemeral task identifiers
 * like `task #299`, `task_200`, or prose `task 261`. Agent memory writes
 * (`save_memory` / `update_memory` / `patch_memory`) reject any field whose
 * value matches this pattern via `findTaskReference`.
 *
 * The pattern matches the literal word `task` (case-insensitive, on a word
 * boundary) followed — optionally via any run of whitespace, `#`, `_`, or `-`
 * — by one or more digits. This catches every delimiter form:
 *   - `task #299`, `task#299`
 *   - `task_200`
 *   - `task-300`
 *   - `task299` (no delimiter)
 *   - `task 261` (plain prose)
 *
 * It does NOT match when `task` is part of a larger word (`subtask 3`,
 * `multitask`, `tasks 5`) or when no digits follow (`task done`), since the
 * separator run is bounded and the trailing `\d+` is required.
 *
 * NOTE: this raw pattern also matches inside backticked code spans. Callers must
 * go through `findTaskReference`, which masks fenced/inline code first so a
 * memory that legitimately *quotes* a task-ref spelling stays writable while
 * prose refs remain rejected.
 */
export const TASK_REF_PATTERN = /\btask[\s#_-]*\d+/i;

/**
 * Returns the first task-number reference found in `text` (the matched
 * substring, e.g. `"task #299"`), or `null` when none is present. Used to build
 * a precise rejection message naming the offending text.
 *
 * Fenced code blocks and inline backtick spans are excluded (the same masking
 * the memory reference parser uses), so a task-ref that appears only inside
 * backticks is treated as documentation rather than a coupling. The returned
 * substring is sliced from the original text so the rejection message quotes the
 * real characters, not the whitespace-masked copy.
 */
export function findTaskReference(text: string): string | null {
  const m = TASK_REF_PATTERN.exec(maskCode(text));
  return m ? text.slice(m.index, m.index + m[0].length) : null;
}

/**
 * Hard-rejects any memory field that references a specific task number (e.g.
 * `task #299`, `task_200`, prose `task 261`). Memories must hold timeless
 * knowledge, not couple themselves to ephemeral task identifiers. Checks each
 * named field's value and throws a descriptive `McpToolError` on the first hit.
 * Called before any DB write so the tool fails atomically.
 */
export function assertNoTaskRefs(fields: readonly { field: string; value: string }[]): void {
  for (const { field, value } of fields) {
    const match = findTaskReference(value);
    if (match !== null) {
      throw new McpToolError(
        `Memory ${field} must not reference a specific task number (found "${match}"). ` +
          "Memories hold timeless knowledge — describe the change without coupling it to an ephemeral task id.",
      );
    }
  }
}
