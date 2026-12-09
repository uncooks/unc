"use client";

import { useState } from "react";
import { trpc } from "@/components/providers";
import { SIDEBAR_SECTION_HEAD, SectionMoreRow } from "@/components/sidebar-section-more-row";
import { SidebarChangeRowContent, sidebarSectionLabel } from "@/components/sidebar-change-row";
import { memoryChangeBadge } from "@/components/ui/kind-badge-map";
import { TooltipProvider } from "@/components/ui/tooltip";
import { useDocumentDiffDrawer } from "@/contexts/document-diff-drawer";
import {
  groupTaskMemoryChanges,
  type TaskMemoryChangeGroup,
  type TaskMemoryChangeSummary,
} from "@/lib/task-memory-changes";

export function SidebarMemoriesSection({
  projectId,
  taskId,
  changes,
  expanded,
  onToggleExpanded,
}: {
  projectId: string;
  taskId: string;
  changes: readonly TaskMemoryChangeSummary[] | undefined;
  /** Owned by the caller so this stays a pure render of its props. */
  expanded: boolean;
  onToggleExpanded: () => void;
}) {
  const drawer = useDocumentDiffDrawer();
  if (!changes?.length) return null;
  // One row per memory; it opens everything the task did to that memory.
  const groups = groupTaskMemoryChanges(changes);
  const renderRow = (group: TaskMemoryChangeGroup<TaskMemoryChangeSummary>) => (
    <button
      key={group.seq}
      type="button"
      className="sb-row text-left disabled:cursor-default"
      disabled={drawer === null}
      data-testid={`sidebar-memory-${String(group.seq)}`}
      data-memory-status={group.status}
      aria-label={`#${String(group.seq)} ${group.title} (${group.status})`}
      onClick={() => {
        drawer?.openMemoryDiff({
          projectId,
          taskId,
          target: { kind: "memory_diff", seq: group.seq },
        });
      }}
    >
      <SidebarChangeRowContent
        badge={memoryChangeBadge(group.op)}
        id={`#${String(group.seq)}`}
        title={group.title}
        discarded={group.status === "discarded"}
      />
    </button>
  );
  const tail = groups.slice(SIDEBAR_SECTION_HEAD);
  return (
    <section data-testid="task-memory-changes">
      <h3 className={sidebarSectionLabel}>Memories</h3>
      <TooltipProvider>
        <div className="flex flex-col gap-0.5">
          {groups.slice(0, SIDEBAR_SECTION_HEAD).map(renderRow)}
          {/* Between head and tail, like the commits section: expanding adds
              older rows below the row you clicked. */}
          <SectionMoreRow
            testId="sidebar-memories-more"
            noun="more"
            hiddenCount={tail.length}
            open={expanded}
            onToggle={onToggleExpanded}
          />
          {expanded && tail.map(renderRow)}
        </div>
      </TooltipProvider>
    </section>
  );
}

/** Task-owned stage and direct-write history is independent of the selected chat agent. */
export function TaskMemoryChanges({ projectId, taskId }: { projectId: string; taskId: string }) {
  // Memory writes and memory effects push `memoryChanged` or a results frame.
  const query = trpc.memory.taskChangeSummaries.useQuery({ projectId, taskId });
  const [expanded, setExpanded] = useState(false);
  return (
    <>
      {query.data?.managerRepairRequired ? (
        <p role="status" className="text-xs text-t3">
          Manager repair required. Open the project manager chat to resolve it.
        </p>
      ) : null}
      <SidebarMemoriesSection
        projectId={projectId}
        taskId={taskId}
        changes={query.data?.changes}
        expanded={expanded}
        onToggleExpanded={() => {
          setExpanded((v) => !v);
        }}
      />
    </>
  );
}
