"use client";

import { Pause, Play } from "lucide-react";
import { toast } from "sonner";
import type { useTaskCommand } from "@/hooks/use-task-command";
import { useTaskDetailReadiness } from "@/hooks/use-task-detail-readiness";
import { CommandRetryControl } from "@/components/command-retry-control";
import { PendingIcon } from "@/components/ui/pending-icon";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type { TaskStatePresentationInput } from "@/lib/task-state/presentation";

type ExecutionCommand = Pick<
  ReturnType<typeof useTaskCommand>,
  "pending" | "entries" | "enqueue" | "discard"
>;

/**
 * Pause/Resume, an icon-only `.sb-action` in the right sidebar footer.
 * `command` is the `execution:<taskId>` owner held by `TaskRightSidebar`.
 */
export function TaskExecutionControl({
  projectId,
  taskId,
  state,
  command,
}: {
  projectId: string;
  taskId: string;
  state: TaskStatePresentationInput;
  command: ExecutionCommand;
}) {
  const readiness = useTaskDetailReadiness(projectId, taskId);
  const executionPaused = state.pausedAt != null;
  const canPause = state.phase === "plan" || state.phase === "execute" || state.phase === "assess";
  if (!canPause) return null;
  const changeExecution = () => {
    if (!readiness.entityConfirmed || command.pending) return;
    void command
      .enqueue(
        executionPaused ? "resumeTask" : "pauseTask",
        { projectId, taskId },
        executionPaused ? "Resuming task…" : "Pausing task…",
      )
      .catch((error: Error) =>
        toast.error(error instanceof Error ? error.message : "Could not save task command"),
      );
  };
  const label = command.pending
    ? (command.entries[0]?.label ?? "Saving…")
    : executionPaused
      ? "Resume"
      : "Pause";
  return (
    <>
      <Tooltip>
        <TooltipTrigger
          render={
            <button
              type="button"
              aria-label={label}
              className="sb-action icon-only"
              onClick={changeExecution}
              disabled={!readiness.entityConfirmed || command.pending}
            />
          }
        >
          <PendingIcon
            pending={command.pending}
            icon={executionPaused ? Play : Pause}
            className="size-3.5"
          />
        </TooltipTrigger>
        <TooltipContent side="top">
          {executionPaused ? "Resume this task" : "Pausing stops all running agents on this task"}
        </TooltipContent>
      </Tooltip>
      <CommandRetryControl entries={command.entries} discard={command.discard} />
    </>
  );
}
