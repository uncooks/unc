"use client";

import {
  taskStateClockDeadlines,
  taskStateDot,
  type TaskStatePresentationFacts,
  type TaskPresentationInput,
} from "@/lib/task-state/presentation";
import { StatusMarkDot } from "@/components/status-mark-dot";
import { useRedrawAt } from "@/hooks/use-redraw-at";

export function TaskStateDot({
  state,
  facts,
  className,
  decorative = false,
}: {
  state: TaskPresentationInput;
  facts?: TaskStatePresentationFacts;
  className?: string;
  decorative?: boolean;
}) {
  useRedrawAt(taskStateClockDeadlines(state));
  const dot = taskStateDot(state, facts);
  return (
    <StatusMarkDot
      mark={dot.mark}
      hollow={dot.hollow}
      label={decorative ? undefined : `Task phase: ${state.phase}`}
      className={className}
    />
  );
}
