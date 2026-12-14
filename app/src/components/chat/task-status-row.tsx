"use client";

import { Activity } from "lucide-react";
import { transcriptEntityHref } from "@/lib/transcript-entity-navigation";
import type { ChatTranscriptEvent } from "@/lib/chat-transcript-events";
import { TranscriptMetaRow } from "@/components/chat/transcript-meta-row";

type TaskStatusTranscriptEvent = Extract<ChatTranscriptEvent, { kind: "task-status" }>;

function taskStatusCauseLabel(reason: NonNullable<TaskStatusTranscriptEvent["reason"]>): string {
  switch (reason) {
    case "goal_child_failed":
      return "Child task failed";
    case "goal_cancelled":
      return "Goal was cancelled";
    case "goal_completed":
      return "Goal completed";
    case "goal_failed":
      return "Goal failed";
    default: {
      const exhaustive: never = reason;
      return exhaustive;
    }
  }
}

/**
 * How far along the task's life each status sits. Only the ORDER matters: it is
 * what tells a first arrival from a step back, so `review → running` reads as
 * going back to work rather than starting it. The three terminal states share a
 * rank because nothing returns from them.
 */
const TASK_STAGE_RANK: Record<TaskStatusTranscriptEvent["to"], number> = {
  created: 0,
  planning: 1,
  running: 2,
  review: 3,
  completed: 4,
  cancelled: 4,
  failed: 4,
};

/**
 * What the status change DID, as a verb.
 *
 * The row used to be labelled `Task status` with `review → running` beside it —
 * a noun and a state-machine transition, which is how the event is stored and
 * not how anyone reads it.
 *
 * The destination is the news, but the ORIGIN still decides the verb for the
 * two stages a task can re-enter: arriving at `running` from `planning` is
 * starting work, and arriving from `review` is going back to it. Everything
 * else has one reading — you only reach `review` or a terminal state forwards,
 * and `created` is only ever a reopen.
 */
function taskStatusPhrase(
  from: TaskStatusTranscriptEvent["from"],
  to: TaskStatusTranscriptEvent["to"],
): string {
  const wentBack = TASK_STAGE_RANK[to] < TASK_STAGE_RANK[from];
  switch (to) {
    case "completed":
      return "finished the task";
    case "cancelled":
      return "cancelled the task";
    case "failed":
      return "failed the task";
    case "review":
      return "sent the task to review";
    case "planning":
      return wentBack ? "went back to planning" : "started planning";
    case "running":
      return wentBack ? "went back to work" : "started work";
    case "created":
      return "reopened the task";
  }
}

/**
 * Render a durable task-status milestone. Cascade rows prefer the in-app task
 * drawer and retain the id-based redirect when that context is unavailable.
 */
export function TaskStatusTranscriptRow({
  event,
  projectId,
  openTaskLink,
}: {
  event: TaskStatusTranscriptEvent;
  projectId: string;
  openTaskLink?: (taskDbId: string, scope?: { projectId?: string }) => void;
}) {
  const originTaskId = event.originTaskId;
  const cause = event.reason ? taskStatusCauseLabel(event.reason) : null;
  const href = originTaskId
    ? (transcriptEntityHref({ kind: "task", taskDbId: originTaskId }) ?? undefined)
    : undefined;
  const onClick =
    originTaskId && openTaskLink
      ? () => {
          openTaskLink(originTaskId, { projectId });
        }
      : undefined;

  return (
    <TranscriptMetaRow
      icon={<Activity className="size-3" />}
      label={taskStatusPhrase(event.from, event.to)}
      detail={cause ? `· ${cause}` : undefined}
      tier="outcome"
      onClick={onClick}
      href={onClick ? undefined : href}
      ariaLabel={originTaskId ? "Open originating task" : undefined}
    />
  );
}
