import { StatusMarkDot } from "@/components/status-mark-dot";
import { useMemo } from "react";
import { useRedrawAt } from "@/hooks/use-redraw-at";
import {
  GOAL_CHILD_SIGNAL_LABELS,
  goalStateDot,
  taskStateClockDeadlines,
  taskStateCompactLabel,
  taskStateDot,
} from "@/lib/task-state/presentation";
import type { TaskItem } from "@/lib/task-status";

/** The "blocked on you" mark, for surfaces that assert it directly rather than
 *  deriving it from a task — the chat's "Review plan" button, and the plan dot
 *  whose approval is pending. One attention vocabulary across the app.
 *
 *  Hollow, because every surface that asserts this mark directly is asserting
 *  it about a PLAN awaiting approval — the same ring the sidebar draws for that
 *  task, so nav and chat cannot disagree about one fact. */
export function PendingPingDot({ className }: { className?: string }) {
  return <StatusMarkDot mark="amber-ping" hollow className={className} />;
}

/** A task's status dot, named for screen readers by its full composite status.
 *  Shared by the left sidebar, the right sidebar's child list, and the home
 *  dashboard. Given the loaded `pool`, a goal's dot folds in its children
 *  (`goalStateDot`). */
export function StatusDot({
  task,
  pool,
}: {
  task: TaskItem;
  pool?: ReadonlyMap<string, TaskItem>;
}) {
  const children = useMemo(() => {
    if (task.kind !== "goal" || !pool) return null;
    const found: TaskItem[] = [];
    for (const candidate of pool.values()) {
      if (candidate.goalTaskId === task.id) found.push(candidate);
    }
    return found;
  }, [task.kind, task.id, pool]);
  useRedrawAt(taskStateClockDeadlines(task));
  const own = taskStateCompactLabel(task, task);
  if (!children) {
    const dot = taskStateDot(task, task);
    return <StatusMarkDot mark={dot.mark} hollow={dot.hollow} label={own} />;
  }
  // The label names what the dot shows, including a state taken from children.
  const dot = goalStateDot(task, children);
  const label = dot.childSignal ? `${own} · ${GOAL_CHILD_SIGNAL_LABELS[dot.childSignal]}` : own;
  return <StatusMarkDot mark={dot.mark} hollow={dot.hollow} label={label} />;
}
