"use client";

import { trpc } from "@/components/providers";
import { RefDrawerContent } from "@/components/ref-header/ref-drawer-content";
import { RefHeader } from "@/components/ref-header/ref-header";
import { TaskBody } from "@/components/unc-ref/task-body";
import {
  RefDrawerState,
  UNC_REF_DRAWER_CONTENT_CLASS,
  useRefQueryState,
} from "@/components/unc-ref-state";

export const HANDOFF_UNAVAILABLE_COPY =
  "Development task unavailable. Current project access is required.";

/**
 * The task a handoff row hands work to, read from the owner task's live
 * artifacts rather than resolved once: the row is projected for the viewer,
 * so a target lost with a project link reads as missing, a regained one as the
 * task, and a changed one remounts the task body instead of painting the old.
 */
export function HandoffBody({
  projectId,
  taskId,
  handoffId,
  onClose,
}: {
  /** The owner task's project. */
  projectId: string;
  /** The owner task: the one whose artifacts list the handoff. */
  taskId: string;
  handoffId: string;
  onClose: () => void;
}) {
  const input = { projectId, taskId };
  const slice = trpc.task.artifactSlice.useQuery(input);
  const utils = trpc.useUtils();
  const row = slice.data?.artifacts.find((artifact) => artifact.refData.handoff_id === handoffId);
  const targetTaskId = row?.refData.target_task_id;
  const targetProjectId = row?.refData.target_project_id;
  const target =
    row && typeof targetTaskId === "string" && typeof targetProjectId === "string"
      ? { taskId: targetTaskId, projectId: targetProjectId, title: row.title }
      : null;
  const { state, retry } = useRefQueryState(
    {
      isPending: slice.isPending,
      // A failed refresh keeps the target it already read.
      isError: slice.isError && slice.data === undefined,
      data: slice.data === undefined ? undefined : target,
    },
    {
      reset: () => {
        void utils.task.artifactSlice.reset(input);
      },
    },
  );
  if (state !== "ready" || !target) {
    return (
      <RefDrawerContent
        className={UNC_REF_DRAWER_CONTENT_CLASS}
        header={<RefHeader surface="drawer" kind="task" kindLabel="Task" />}
      >
        <RefDrawerState
          state={state === "ready" ? "missing" : state}
          label="Development task"
          missingText={HANDOFF_UNAVAILABLE_COPY}
          onRetry={retry}
        />
      </RefDrawerContent>
    );
  }
  return (
    <TaskBody
      key={target.taskId}
      target={{ taskId: target.taskId }}
      projectId={target.projectId}
      onClose={onClose}
      contextNote={target.title}
    />
  );
}
