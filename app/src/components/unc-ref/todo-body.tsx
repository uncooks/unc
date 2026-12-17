"use client";

import { useMemo } from "react";
import { CheckCircle2, Circle } from "lucide-react";
import { trpc } from "@/components/providers";
import { MarkdownView } from "@/components/markdown-view";
import { RefDrawerContent } from "@/components/ref-header/ref-drawer-content";
import { RefHeader } from "@/components/ref-header/ref-header";
import { ScrollArea } from "@/components/ui/scroll-area";
import { SenderTag, buildAgentColorMap, unknownSenderColor } from "@/components/agent-tag";
import {
  RefDrawerState,
  UNC_REF_DRAWER_CONTENT_CLASS,
  useRefQueryState,
} from "@/components/unc-ref-state";
import { useProjectSlug } from "@/contexts/project-slugs";
import { useUncLink } from "@/contexts/unc-link";
import { formatTodoRef } from "@/lib/unc-ref";
import { useNormalizedTaskSnapshot } from "@/hooks/use-task-entity-cache";
import { useTaskHeavySlices } from "@/hooks/use-task-heavy-slices";
import { cn } from "@/lib/utils";
import { todoKindTone } from "@/lib/status-tone";
import type { TodoKind } from "@/server/db/schema";

const TODO_DRAWER_SLICES = ["todos", "agents", "taskMeta"] as const;

/** Chip classes for a todo kind. Goes through `todoKindTone` so the drawer and
 *  the sidebar's kind badges cannot disagree about what a kind looks like. */
function kindBadgeClass(kind: TodoKind): string {
  return `chip ${todoKindTone(kind)}`;
}

export function TodoBody({
  projectId,
  taskId,
  seq,
}: {
  projectId: string;
  taskId: string;
  seq: number;
}) {
  const uncLink = useUncLink();
  const snapshotQuery = useNormalizedTaskSnapshot({ projectId, taskId });
  const heavySlices = useTaskHeavySlices({
    projectId,
    taskId,
    snapshot: snapshotQuery.data,
    slices: TODO_DRAWER_SLICES,
  });
  const snapshot = heavySlices.data;
  const { data: project } = trpc.project.get.useQuery({ id: projectId });
  const agentList = snapshot?.agents;

  // Map agentId → wire name / dot color for "Created by" / "For" attribution,
  // mirroring the same maps `task-chat-view.tsx` builds for the transcript.
  const agentRoleMap = useMemo(() => {
    const map = new Map<number, string>();
    if (!agentList) return map;
    for (const agent of agentList) map.set(agent.id, agent.wireName);
    return map;
  }, [agentList]);
  const coordinatorAgentId = useMemo(() => {
    if (!agentList) return null;
    return agentList.find((agent) => agent.wireName === "coordinator")?.id ?? null;
  }, [agentList]);
  const agentColorMap = useMemo(
    () => buildAgentColorMap(agentRoleMap, coordinatorAgentId),
    [agentRoleMap, coordinatorAgentId],
  );

  const { state: sliceState, retry } = useRefQueryState(
    {
      isPending: heavySlices.isPending,
      isError: heavySlices.error != null,
      data: snapshot,
    },
    {
      reset: () => {
        void heavySlices.refetch();
      },
    },
  );
  const todo = snapshot?.todos.find((row) => row.seq === seq);
  const label = `Todo #${String(seq)}`;

  const slug = useProjectSlug(projectId);
  const taskNumber = snapshotQuery.data?.task.number;
  const header = (
    <RefHeader
      surface="drawer"
      kind="todo"
      kindLabel="Todo"
      refValue={
        todo && slug && taskNumber !== undefined ? formatTodoRef(slug, taskNumber, seq) : undefined
      }
      facts={
        todo ? (
          <>
            <span className={cn("font-mono", kindBadgeClass(todo.kind))}>{todo.kind}</span>
            <span>{todo.completed ? "Completed" : "Open"}</span>
          </>
        ) : undefined
      }
    />
  );

  return (
    <RefDrawerContent className={UNC_REF_DRAWER_CONTENT_CLASS} header={header}>
      {sliceState !== "ready" || !todo ? (
        <RefDrawerState
          state={sliceState === "ready" ? "missing" : sliceState}
          label={label}
          missingText="Todo not found"
          onRetry={retry}
        />
      ) : (
        <ScrollArea className="min-h-0 flex-1 px-4 py-4">
          <div className="flex flex-col gap-3 text-sm">
            <div className="flex items-center gap-2">
              {todo.completed ? (
                <CheckCircle2 className="size-4 text-emerald-500" />
              ) : (
                <Circle className="size-4 text-t3/50" />
              )}
              <span className="text-xs text-t3">
                {todo.completed ? "Completed" : "Open"}
                {todo.completedAt ? ` · ${todo.completedAt.toLocaleString()}` : ""}
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-t3">
              <span className="flex items-center gap-1.5">
                Created by
                {todo.createdByAgentId != null && agentRoleMap.get(todo.createdByAgentId) ? (
                  <SenderTag
                    name={agentRoleMap.get(todo.createdByAgentId) ?? ""}
                    dotColor={agentColorMap.get(todo.createdByAgentId) ?? unknownSenderColor}
                  />
                ) : (
                  <span className="text-t1/70">Unknown</span>
                )}
              </span>
              <span className="flex items-center gap-1.5">
                For
                {todo.targetType === "user" ? (
                  <span className="text-t1/70">{todo.targetUser ?? "user"}</span>
                ) : todo.targetAgentId != null && agentRoleMap.get(todo.targetAgentId) ? (
                  <SenderTag
                    name={agentRoleMap.get(todo.targetAgentId) ?? ""}
                    dotColor={agentColorMap.get(todo.targetAgentId) ?? unknownSenderColor}
                  />
                ) : (
                  <span className="text-t1/70">Unknown</span>
                )}
              </span>
            </div>

            <div>
              <div className="text-xs font-medium text-t3 mb-1">Content</div>
              <MarkdownView
                value={todo.content}
                projectId={projectId}
                taskId={taskId}
                repoUrl={project?.repoUrl}
                defaultBranch={
                  heavySlices.slices.taskMeta?.task.baseBranch ?? project?.defaultBranch
                }
              />
            </div>

            {todo.kind === "question" && todo.questions && todo.questions.length > 0 && (
              <div className="flex flex-col gap-3">
                <div className="text-xs font-medium text-t3">Questions</div>
                {todo.questions.map((question, index) => (
                  <div
                    key={index}
                    className="flex flex-col gap-1.5 rounded-lg border border-line/50 px-3 py-2"
                  >
                    <div className="text-xs font-medium text-t3/70">Q{index + 1}</div>
                    <MarkdownView
                      value={question.content}
                      projectId={projectId}
                      taskId={taskId}
                      repoUrl={project?.repoUrl}
                      defaultBranch={
                        heavySlices.slices.taskMeta?.task.baseBranch ?? project?.defaultBranch
                      }
                    />
                    {question.choices && question.choices.length > 0 && (
                      <div className="flex flex-wrap gap-1.5 mt-1">
                        {question.choices.map((choice, choiceIndex) => (
                          <span
                            key={choiceIndex}
                            className="rounded-md border border-line/50 bg-bubble/40 px-2 py-0.5 text-xs text-t1/70"
                          >
                            {choice}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}

            {todo.resolution && (
              <div>
                <div className="text-xs font-medium text-t3 mb-1">Resolution</div>
                <MarkdownView
                  value={todo.resolution}
                  projectId={projectId}
                  taskId={taskId}
                  repoUrl={project?.repoUrl}
                  defaultBranch={
                    heavySlices.slices.taskMeta?.task.baseBranch ?? project?.defaultBranch
                  }
                />
              </div>
            )}

            {todo.parentSeq != null && (
              <button
                type="button"
                onClick={() => {
                  if (todo.parentSeq != null) {
                    uncLink?.open({ kind: "todo", taskId, seq: todo.parentSeq }, { projectId });
                  }
                }}
                className="self-start text-xs text-t3 underline underline-offset-4 hover:text-t1 transition-colors cursor-pointer"
              >
                ↑ Parent #{todo.parentSeq}
              </button>
            )}
          </div>
        </ScrollArea>
      )}
    </RefDrawerContent>
  );
}
