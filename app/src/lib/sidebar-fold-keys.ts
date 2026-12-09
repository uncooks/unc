import { TASK_SOURCES, type TaskSource } from "@/lib/task-source";

/**
 * Group keys of `user_sidebar_folds`, shared by the `sidebarFold` router and
 * the left sidebar. A document kind name matches `^[a-z][a-z-]*$`, so
 * `doc-kind:<name>` never collides with `doc-tasks`. Source panes group by
 * loop head: `loop:<loopId>`, and `loop-none:<source>` for the "No loop"
 * group of one source pane.
 */

/** The Docs pane's "From tasks" group (`placement = 'task'` documents). */
export const DOC_TASKS_FOLD_KEY = "doc-tasks";

export function labelFoldKey(labelId: string): string {
  return `label:${labelId}`;
}

export function docKindFoldKey(kindName: string): string {
  return `doc-kind:${kindName}`;
}

export function loopFoldKey(loopId: string | null, source: TaskSource): string {
  return loopId === null ? `loop-none:${source}` : `loop:${loopId}`;
}

const UUID_PATTERN = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;

export type SidebarFoldKey =
  | { kind: "label"; labelId: string }
  | { kind: "doc-kind"; kindName: string }
  | { kind: "doc-tasks" }
  | { kind: "loop"; loopId: string }
  | { kind: "loop-none"; source: TaskSource };

/** Parse a stored or submitted key; `null` for anything else. */
export function parseSidebarFoldKey(key: string): SidebarFoldKey | null {
  if (key === DOC_TASKS_FOLD_KEY) return { kind: "doc-tasks" };
  if (key.startsWith("label:")) {
    const labelId = key.slice("label:".length);
    return labelId.length > 0 ? { kind: "label", labelId } : null;
  }
  if (key.startsWith("doc-kind:")) {
    const kindName = key.slice("doc-kind:".length);
    return /^[a-z][a-z-]*$/.test(kindName) ? { kind: "doc-kind", kindName } : null;
  }
  if (key.startsWith("loop:")) {
    const loopId = key.slice("loop:".length);
    return UUID_PATTERN.test(loopId) ? { kind: "loop", loopId } : null;
  }
  if (key.startsWith("loop-none:")) {
    const source = TASK_SOURCES.find((value) => value === key.slice("loop-none:".length));
    return source ? { kind: "loop-none", source } : null;
  }
  return null;
}

/** A group with no stored row: everything is open except "From tasks". */
export function defaultFoldOpen(key: string): boolean {
  return key !== DOC_TASKS_FOLD_KEY;
}
