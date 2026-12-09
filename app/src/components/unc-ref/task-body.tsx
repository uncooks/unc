"use client";

import Link from "next/link";
import { ExternalLink } from "lucide-react";
import { trpc } from "@/components/providers";
import { MarkdownView } from "@/components/markdown-view";
import { MAX_TASK_NUMBER } from "@/lib/task-schemas";
import { DrawerContent, DrawerHeader, DrawerTitle } from "@/components/ui/drawer";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import {
  RefDrawerState,
  UNC_REF_DRAWER_CONTENT_CLASS,
  useRefQueryState,
} from "@/components/unc-ref-state";
import { StatusDot } from "@/components/status-dot";
import { TaskAttachedDocuments } from "@/components/task-attached-documents";
import { useTaskEntity } from "@/hooks/use-task-entity-cache";

export type TaskBodyTarget =
  | { taskId: string; number?: never }
  | { taskId?: never; number: number };

/**
 * The `/api/go/task/:id` fallback needs a task ULID. A number target has none
 * until the query resolves, so this returns null while unresolved — the
 * not-found branch then renders no link at all rather than
 * `/api/go/task/task_<n>`, which can never resolve. An id target keeps its link
 * even when the row is missing (deleted or cross-project): the redirect route
 * looks the id up globally and can still find its real project.
 */
export function taskLinkFullPagePath(
  target: TaskBodyTarget,
  task: { id: string } | null | undefined,
): string | null {
  const taskDbId = target.taskId ?? task?.id;
  return taskDbId ? `/api/go/task/${taskDbId}` : null;
}

const OPEN_FULL_PAGE_LABEL = "Open full task page";

function taskTextSections(
  brief: string,
  content: string,
): { label?: "Brief" | "Content"; value: string }[] {
  // Normalize only for comparison; render the original Markdown.
  const normalize = (text: string) => text.trim().replace(/\s+/g, " ");
  const normalizedBrief = normalize(brief);
  const normalizedContent = normalize(content);
  if (!normalizedBrief) return normalizedContent ? [{ value: content }] : [];
  if (!normalizedContent) return [{ value: brief }];
  if (normalizedBrief === normalizedContent) {
    return [{ value: brief.length >= content.length ? brief : content }];
  }
  if (normalizedBrief.includes(normalizedContent)) return [{ value: brief }];
  if (normalizedContent.includes(normalizedBrief)) return [{ value: content }];
  return [
    { label: "Brief", value: brief },
    { label: "Content", value: content },
  ];
}

export function TaskBody({
  target,
  projectId,
  onClose,
}: {
  target: TaskBodyTarget;
  projectId: string;
  onClose: () => void;
}) {
  // A number above the `integer` column cannot name a task, and the resolver
  // rejects it as malformed. Skipping the query (rather than declining to open
  // the drawer at all) is what keeps the WORSE reference from giving the user
  // LESS: it lands on the same not-found body a merely unknown number gets,
  // instead of a silent no-op that reads as "the app is broken".
  const storable = target.taskId !== undefined || target.number <= MAX_TASK_NUMBER;
  const queryInput =
    target.taskId === undefined
      ? { projectId, number: target.number }
      : { projectId, id: target.taskId };
  const entityQuery = useTaskEntity(queryInput, { enabled: storable });
  const { data: project } = trpc.project.get.useQuery({ id: projectId });
  const entity = entityQuery.data;
  const taskId = entity?.id;
  const taskMeta = trpc.task.taskMetaSlice.useQuery(
    { projectId, taskId: taskId ?? "" },
    { enabled: taskId !== undefined },
  );
  const task = taskMeta.data?.task;
  const fullPagePath = taskLinkFullPagePath(target, entity);
  // Name what was not found: several task links can sit in one paragraph, and a
  // bare "Task not found" leaves the reader unable to tell which is stale.
  const requestedNumber = target.number;
  const label = requestedNumber === undefined ? "Task" : `Task #${String(requestedNumber)}`;
  const utils = trpc.useUtils();
  const detailState = {
    isPending: entityQuery.isPending || (entity !== null && taskMeta.isPending),
    isError: entityQuery.isError || taskMeta.isError,
    data: entity === null ? null : entity && task ? { entity, task } : undefined,
  };
  const { state: queryState, retry: retryDetail } = useRefQueryState(detailState, {
    reset: () => {
      void entityQuery.reset();
      if (taskId) void utils.task.taskMetaSlice.reset({ projectId, taskId });
    },
  });
  // An unstorable number never runs the query, so it is a miss, not a wait.
  const state = storable ? queryState : ("missing" as const);

  return (
    <DrawerContent className={UNC_REF_DRAWER_CONTENT_CLASS}>
      <DrawerHeader className="shrink-0 border-b border-line px-4 py-4 text-left">
        {/* Reserve title space for the corner controls. DrawerHeader's p-4
            wins over a pr-* utility, so the reserve belongs on DrawerTitle. */}
        <DrawerTitle className={`flex items-center gap-2 ${fullPagePath ? "pr-14" : "pr-8"}`}>
          {entity ? (
            <>
              <StatusDot task={entity} />
              <span className="font-mono text-t3">#{String(entity.number)}</span>
              <span className="min-w-0 flex-1 truncate">
                {entity.title.length > 0 ? entity.title : (entity.briefExcerpt ?? "Untitled")}
              </span>
            </>
          ) : (
            <span>{label}</span>
          )}
        </DrawerTitle>
        {fullPagePath ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <Link
                  href={fullPagePath}
                  prefetch={false}
                  onClick={onClose}
                  className="iconbtn absolute top-2 right-10 z-10 size-6"
                  aria-label={OPEN_FULL_PAGE_LABEL}
                  data-testid="task-drawer-open-full-page"
                />
              }
            >
              <ExternalLink className="size-3.5" aria-hidden="true" />
            </TooltipTrigger>
            <TooltipContent>{OPEN_FULL_PAGE_LABEL}</TooltipContent>
          </Tooltip>
        ) : null}
      </DrawerHeader>
      {state === "loading" || state === "error" ? (
        <RefDrawerState state={state} label={label} onRetry={retryDetail} />
      ) : !task || !entity ? (
        <div className="flex flex-col gap-2 px-4 py-4 text-sm" data-testid="unc-ref-missing">
          <p className="text-xs text-t3">{`${label} not found`}</p>
        </div>
      ) : (
        <ScrollArea className="min-h-0 flex-1">
          <div className="flex flex-col gap-4 px-4 py-4 text-sm">
            {taskTextSections(task.brief, task.content).map(({ label, value }) => (
              <section key={label ?? "task-text"} className="flex flex-col gap-1">
                {label ? (
                  <div className="text-xs font-medium uppercase tracking-wider text-t3/70">
                    {label}
                  </div>
                ) : null}
                <MarkdownView
                  value={value}
                  projectId={projectId}
                  // The resolved row's id supplies the scope for agent links. A
                  // number target has no `target.taskId` and would otherwise
                  // inherit the route's task.
                  taskId={entity.id}
                  repoUrl={project?.repoUrl}
                  defaultBranch={task.baseBranch ?? project?.defaultBranch}
                />
              </section>
            ))}
            <TaskAttachedDocuments projectId={projectId} taskId={entity.id} />
          </div>
        </ScrollArea>
      )}
    </DrawerContent>
  );
}
