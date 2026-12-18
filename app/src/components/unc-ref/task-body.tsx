"use client";

import { useState } from "react";
import { ArrowUpRight } from "lucide-react";
import { trpc } from "@/components/providers";
import { MarkdownView } from "@/components/markdown-view";
import { MAX_TASK_NUMBER } from "@/lib/task-schemas";
import { ScrollArea } from "@/components/ui/scroll-area";
import { RefDrawerContent } from "@/components/ref-header/ref-drawer-content";
import { RefHeader, RefHeaderAction } from "@/components/ref-header/ref-header";
import {
  RefDrawerState,
  UNC_REF_DRAWER_CONTENT_CLASS,
  useRefQueryState,
} from "@/components/unc-ref-state";
import {
  RelatedChainLinks,
  TreeGlyph,
  boundedChainLines,
  treeLineIndentPx,
  useRelatedTaskChain,
  type ChainBounds,
} from "@/components/related-task-chain";
import { StatusDot } from "@/components/status-dot";
import { TaskAttachedDocuments } from "@/components/task-attached-documents";
import { useProjectSlug } from "@/contexts/project-slugs";
import { useTaskEntity } from "@/hooks/use-task-entity-cache";
import { taskStateCompactLabel } from "@/lib/task-state/presentation";
import { formatTaskRef } from "@/lib/unc-ref";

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

/** The drawer's chain: the nearest three ancestors until revealed, indent capped at four steps. */
const DRAWER_CHAIN_BOUNDS = { limit: 3, maxIndentDepth: 4 } as const satisfies ChainBounds;
const NO_RELATED_TASK = { id: "", relatedTaskId: null };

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
  contextNote,
}: {
  target: TaskBodyTarget;
  projectId: string;
  onClose: () => void;
  /** Why this task is shown here (a handoff row's "Source: …"), as a header fact. */
  contextNote?: string;
}) {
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

  const slug = useProjectSlug(projectId);
  const [chainExpanded, setChainExpanded] = useState(false);
  const chain = useRelatedTaskChain(projectId, entity ?? NO_RELATED_TASK);
  const shownChain = entity?.relatedTaskId == null ? [] : chain;
  const chainBounds = { ...DRAWER_CHAIN_BOUNDS, expanded: chainExpanded };
  const currentDepth = boundedChainLines(shownChain, chainBounds).current;

  const header = (
    <RefHeader
      surface="drawer"
      kind="task"
      kindLabel="Task"
      title={
        entity
          ? entity.title.length > 0
            ? entity.title
            : (entity.briefExcerpt ?? "Untitled")
          : undefined
      }
      lead={
        entity ? (
          <span
            className="flex items-center gap-1.5"
            style={
              shownChain.length > 0
                ? { paddingLeft: `${treeLineIndentPx(currentDepth).toFixed(0)}px` }
                : undefined
            }
          >
            {shownChain.length > 0 ? (
              <TreeGlyph className="shrink-0 font-mono text-xs text-t3" />
            ) : null}
            <StatusDot task={entity} />
          </span>
        ) : undefined
      }
      chain={
        entity && shownChain.length > 0 ? (
          <RelatedChainLinks
            taskId={entity.id}
            projectId={projectId}
            chain={shownChain}
            {...chainBounds}
            onExpandedChange={setChainExpanded}
          />
        ) : undefined
      }
      refValue={entity && slug ? formatTaskRef(slug, entity.number) : undefined}
      facts={
        entity || contextNote ? (
          <>
            {entity ? <span>{taskStateCompactLabel(entity, entity)}</span> : null}
            {contextNote ? <span data-testid="task-drawer-context">{contextNote}</span> : null}
          </>
        ) : undefined
      }
      actions={
        fullPagePath ? (
          <RefHeaderAction
            label={OPEN_FULL_PAGE_LABEL}
            icon={<ArrowUpRight className="size-3.5" aria-hidden="true" />}
            href={fullPagePath}
            onClick={onClose}
            data-testid="task-drawer-open-full-page"
          />
        ) : undefined
      }
    />
  );

  return (
    <RefDrawerContent className={UNC_REF_DRAWER_CONTENT_CLASS} header={header}>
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
    </RefDrawerContent>
  );
}
