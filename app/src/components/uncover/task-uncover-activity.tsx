"use client";

import { ArrowUpRight } from "lucide-react";
import { trpc } from "@/components/providers";
import { sidebarSectionLabel } from "@/components/sidebar-change-row";
import { FoldedRows, SIDEBAR_SECTION_HEAD } from "@/components/sidebar-section-more-row";
import { useUncLink } from "@/contexts/unc-link";
import { isArchivedActivity, UncoverActivityRow } from "./uncover-activity-row";
import { uncoverDrawerItem, type UncoverTaskActivityItem } from "./uncover-ui";

export function TaskUncoverActivity({
  projectId,
  taskId,
  rows,
}: {
  projectId: string;
  taskId: string;
  rows?: readonly UncoverTaskActivityItem[];
}) {
  const link = useUncLink();
  const links = trpc.uncover.links.useQuery(undefined, { enabled: (rows?.length ?? 0) > 0 });
  if (!rows?.length) return null;
  const taskScope = { projectId, taskId };
  const renderRow = (row: UncoverTaskActivityItem, i: number) => (
    <UncoverActivityRow
      key={JSON.stringify([row.op, row.ref ?? i, row.feedback])}
      item={row}
      taskScope={taskScope}
      onOpen={
        link && !isArchivedActivity(row)
          ? () => {
              link.open({
                kind: "uncover",
                item: uncoverDrawerItem(row),
                taskScope,
              });
            }
          : undefined
      }
    />
  );
  return (
    <section data-testid="task-uncover-activity">
      <h3 className={sidebarSectionLabel}>Uncover</h3>
      <div className="flex flex-col gap-0.5">
        <FoldedRows testId="sidebar-uncover-more">{rows.map(renderRow)}</FoldedRows>
        {rows.length > SIDEBAR_SECTION_HEAD && links.data?.meUrl && (
          <a
            href={links.data.meUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="sb-row lid sect text-11"
            data-testid="sidebar-uncover-view-all"
          >
            <ArrowUpRight className="size-3.5 shrink-0" aria-hidden="true" />
            View all on unc.sh
          </a>
        )}
      </div>
    </section>
  );
}
