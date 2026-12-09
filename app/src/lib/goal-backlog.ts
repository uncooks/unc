import type { TaskItem } from "@/lib/task-status";

/** One row of a goal's child list: a child or a backlog task, with its depth. */
export interface GoalChildTreeRow {
  task: TaskItem;
  depth: number;
  /** True for an untriaged task returned by `task.goalBacklog`. */
  backlog: boolean;
}

/** Indent step per depth level — one 8px dot column plus the row's 8px gap, so
 *  a row's `└` lands under its parent's dot — and the depth at which indenting
 *  stops. */
const INDENT_PX = 16;
const MAX_INDENT_DEPTH = 3;

/** Left padding for a child-list row at `depth`, in px. */
export function goalChildIndentPx(depth: number): number {
  return Math.min(depth, MAX_INDENT_DEPTH) * INDENT_PX;
}

/**
 * The goal page's open child list with untriaged backlog nested in.
 *
 * `openChildren` keeps its order at depth 0. Each backlog task sits under its
 * parent (`parentTaskId`) when the parent is an open child or another listed
 * backlog task, siblings newest first. A backlog task whose parent is the goal
 * itself, or is not an open row here (a done child, an archived follow-up),
 * goes to the top level after the open children, newest first: open work must
 * not hide behind the done disclosure. Cycle-safe.
 */
export function buildGoalChildTree(
  openChildren: readonly TaskItem[],
  backlog: readonly { task: TaskItem; parentTaskId: string | null }[],
): GoalChildTreeRow[] {
  const listed = new Set<string>([
    ...openChildren.map((task) => task.id),
    ...backlog.map(({ task }) => task.id),
  ]);
  const byParent = new Map<string, TaskItem[]>();
  const roots: TaskItem[] = [];
  for (const { task, parentTaskId } of backlog) {
    if (parentTaskId !== null && parentTaskId !== task.id && listed.has(parentTaskId)) {
      const siblings = byParent.get(parentTaskId) ?? [];
      siblings.push(task);
      byParent.set(parentTaskId, siblings);
    } else {
      roots.push(task);
    }
  }
  const rows: GoalChildTreeRow[] = [];
  const visited = new Set<string>();
  const backlogIds = new Set(backlog.map(({ task }) => task.id));
  const visit = (task: TaskItem, depth: number): void => {
    if (visited.has(task.id)) return;
    visited.add(task.id);
    rows.push({ task, depth, backlog: backlogIds.has(task.id) });
    const children = [...(byParent.get(task.id) ?? [])].sort((a, b) => b.number - a.number);
    for (const child of children) visit(child, depth + 1);
  };
  for (const child of openChildren) visit(child, 0);
  for (const task of [...roots].sort((a, b) => b.number - a.number)) visit(task, 0);
  // A backlog cycle has no root; list what the walk could not reach.
  for (const { task } of backlog) visit(task, 0);
  return rows;
}
