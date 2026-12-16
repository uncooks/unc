"use client";

import { useMemo } from "react";
import { ContentModeSwitcher, type ContentMode } from "@/components/content-mode-switcher";
import { createTwoFilesPatch } from "diff";
import { trpc } from "@/components/providers";
import { ScrollArea } from "@/components/ui/scroll-area";
import { RefHeader } from "@/components/ref-header/ref-header";
import { useRouteEntities } from "@/contexts/route-entities";
import {
  FieldDiffSection,
  RenderedFieldDiffSection,
} from "@/components/diff-review/field-diff-section";
import { DiffSkeleton } from "@/components/diff-review/diff-skeleton";
import { TaskLink } from "@/components/task-link";
import { useIsNarrow } from "@/hooks/use-mobile";
import type { MemoryDiffDrawerEntry } from "@/contexts/document-diff-drawer";
import {
  groupTaskMemoryChanges,
  type StageMemoryChange,
  type TaskMemoryChange,
} from "@/lib/task-memory-changes";
import {
  combinedMemoryChangeSides,
  memoryChangeFields,
  memoryChangeLeavesShared,
} from "@/lib/memory-change-review";

/** The combined field diffs of a task's changes to one memory, newest first. */
export function MemoryChangeFieldDiffs({
  changes,
  expanded,
  mode = "changes",
  projectId,
  taskId,
}: {
  changes: readonly TaskMemoryChange[];
  expanded: boolean;
  mode?: ContentMode;
  projectId?: string;
  taskId?: string;
}) {
  const narrow = useIsNarrow();
  const fields = useMemo(
    () =>
      memoryChangeFields(combinedMemoryChangeSides(changes)).map((field) => {
        const patch = createTwoFilesPatch(
          `${field.field}.md`,
          `${field.field}.md`,
          field.before ?? "",
          field.after ?? "",
        );
        // DiffPane accepts the unified header, not jsdiff's Index preamble.
        return { ...field, patch: patch.slice(patch.indexOf("--- ")) };
      }),
    [changes],
  );
  return (
    <div className="min-w-0 space-y-5" data-testid="memory-change-diff">
      {fields.map(({ field, before, after, kind, patch }) =>
        // Expanded shows the line diff; collapsed renders the selected content mode.
        expanded ? (
          <FieldDiffSection
            key={field}
            label={field}
            testId={`memory-diff-field-${field}`}
            file={{ path: `${field}.md`, kind, diff: patch, binary: false, truncated: false }}
            oldSource={before ?? ""}
            viewType={narrow ? "unified" : "split"}
            onNeedOldSource={() => undefined}
          />
        ) : (
          <RenderedFieldDiffSection
            key={field}
            label={field}
            testId={`memory-diff-field-${field}`}
            before={before ?? ""}
            after={after ?? ""}
            view={mode === "old" ? "before" : mode === "new" ? "after" : "diff"}
            projectId={projectId}
            taskId={taskId}
          />
        ),
      )}
      {fields.length === 0 && <p className="text-12 text-t3">No content changes.</p>}
    </div>
  );
}

/** Memory entries share the document drawer frame without document query or mutation authority. */
export function MemoryChangeReview({
  entry,
  mode = "changes",
  onModeChange,
}: {
  entry: MemoryDiffDrawerEntry;
  mode?: ContentMode;
  /** Switches Old/Changes/New. Offered collapsed only: expanded shows the line diff. */
  onModeChange?: (mode: ContentMode) => void;
}) {
  const { projectId: routeProjectId } = useRouteEntities();
  const query = trpc.memory.taskChanges.useQuery({
    projectId: entry.projectId,
    taskId: entry.taskId,
  });
  const changes = query.data?.changes;
  const seq = entry.target.seq;
  // Stable per query result, so the field diffs below are not re-patched every render.
  const group = useMemo(
    () => changes && groupTaskMemoryChanges(changes).find((candidate) => candidate.seq === seq),
    [changes, seq],
  );
  // A memory ref carries no project, so it only names a memory that exists in
  // the shared memory of the project the reader is in. The task's history says
  // whether its own change left one there; the read the ref resolves through
  // says whether it is still there, since anyone may have deleted it since.
  const newest = group?.changes[0];
  const sharedCandidate =
    newest !== undefined && memoryChangeLeavesShared(newest) && entry.projectId === routeProjectId;
  const live = trpc.memory.getBySeq.useQuery(
    { projectId: entry.projectId, seq },
    { enabled: sharedCandidate },
  );
  if (query.isPending)
    return (
      <>
        <RefHeader surface="drawer" kind="memory" kindLabel="Memory" />
        <DiffSkeleton />
      </>
    );
  if (!group)
    return (
      <>
        <RefHeader
          surface="drawer"
          kind="memory"
          kindLabel="Memory"
          description="This exact memory change cannot be read."
        />
        {query.isError && (
          <div className="flex flex-1 items-center justify-center px-6 text-center">
            <button
              type="button"
              className="btn btn-ghost"
              onClick={() => {
                void query.refetch();
              }}
            >
              Retry
            </button>
          </div>
        )}
      </>
    );
  const stages = group.changes.filter(
    (change): change is StageMemoryChange => change.source === "stage",
  );
  const stage = stages[0];
  const goalApplied = stage?.status === "applied" && stage.appliedVersion?.startsWith("s");
  const origins = [
    ...new Map(
      stages.flatMap((change) => change.origins).map((origin) => [origin.taskId, origin]),
    ).values(),
  ];
  const oldest = group.changes[group.changes.length - 1];
  const fromDestination = oldest?.source === "stage" && oldest.status === "conflict";
  const memoryRef = sharedCandidate && live.data ? `memory://${String(group.seq)}` : null;
  return (
    <>
      <RefHeader
        surface="drawer"
        kind="memory"
        kindLabel="Memory"
        title={group.title}
        refValue={memoryRef}
        facts={
          <>
            <span className="chip">{group.status}</span>
            {goalApplied && <span>Applied to goal staging.</span>}
            {query.data?.managerRepairRequired ? (
              <span role="status">
                Manager repair required. Ask the project manager to resolve this task’s memory
                conflict.
              </span>
            ) : query.data?.waitingForRuntime ? (
              <span role="status">Waiting for runtime…</span>
            ) : null}
            {query.data?.applying && <span role="status">Applying…</span>}
            <span>{fromDestination ? "current destination → proposal" : "base → proposal"}</span>
          </>
        }
        viewControls={
          onModeChange && !entry.expanded ? (
            <ContentModeSwitcher mode={mode} onModeChange={onModeChange} />
          ) : undefined
        }
      />
      <ScrollArea className="min-h-0 flex-1">
        <div className="space-y-5 p-4">
          <MemoryChangeFieldDiffs
            changes={group.changes}
            expanded={entry.expanded}
            mode={mode}
            projectId={entry.projectId}
            taskId={entry.taskId}
          />
          {stage?.status === "conflict" && stage.conflict && (
            <section className="space-y-2">
              <h3 className="text-12 font-medium text-t2">Conflict marker body</h3>
              <p className="text-12 text-t3">{stage.conflict.categories.join(" · ")}</p>
              <pre className="whitespace-pre-wrap break-words rounded-8 border border-line bg-content p-3 font-mono text-12">
                {stage.conflict.markerContent}
              </pre>
            </section>
          )}
          {origins.length > 0 && (
            <section className="space-y-1 text-12 text-t3">
              <h3 className="font-medium">Contributions</h3>
              {origins.map((origin) => (
                <p key={origin.taskId}>
                  <TaskLink href={`/api/go/task/${origin.taskId}`}>
                    Task #{String(origin.number)}
                  </TaskLink>{" "}
                  · {origin.title}
                </p>
              ))}
            </section>
          )}
        </div>
      </ScrollArea>
    </>
  );
}
