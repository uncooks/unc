"use client";

import { useParams } from "next/navigation";
import { AppLoadingMark } from "@/components/app-loading-mark";
import { AppMainFrame } from "@/components/app-main-inset";
import { RightSidebarDock } from "@/components/right-sidebar-shell";
import { TaskPageSkeleton } from "@/components/task-page-skeleton";
import { Sidebar, SidebarContent, SidebarFooter } from "@/components/ui/sidebar";
import { Skeleton, SkeletonRows, SkeletonStatus } from "@/components/ui/skeleton";

/**
 * The signed-in shell while `ClientCacheBootstrap` holds the app tree back.
 * It is also the server render of every `(app)` route, because the bootstrap
 * only settles in an effect.
 *
 * Renders inside the real `SidebarProvider` and `RightSidebarProvider`, so the
 * sidebars sit at the cookie widths and collapse state the loaded shell uses,
 * and nothing at the shell level remounts when the gate opens. Each part is
 * drawn on the primitive its loaded counterpart uses:
 *
 * - left: `Sidebar`, the mode rail, the project list's pending bars and the
 *   account footer of `AppSidebarLeft`;
 * - main: `AppMainFrame`, holding `TaskPageSkeleton` on a task route and the
 *   brand mark on every other route;
 * - right, task routes only: `RightSidebarDock` with the rail's section bars.
 */
export function AppShellSkeleton() {
  const params = useParams();
  const onTaskRoute = typeof params.taskNumber === "string";
  return (
    <>
      <LeftSidebarSkeleton />
      <AppMainFrame data-testid="client-cache-loading">
        {onTaskRoute ? (
          <TaskPageSkeleton />
        ) : (
          <div className="surface-page flex min-h-0 flex-1">
            <AppLoadingMark />
          </div>
        )}
      </AppMainFrame>
      {onTaskRoute ? <RightSidebarSkeleton /> : null}
    </>
  );
}

/** The project list before `project.list` answers: full-width 28px rows. */
export function SidebarProjectsSkeleton() {
  return (
    <SkeletonStatus className="flex flex-col gap-1 px-2 py-1">
      {Array.from({ length: 5 }).map((_, i) => (
        <Skeleton key={i} className="h-7 rounded-8" />
      ))}
    </SkeletonStatus>
  );
}

/** Five task modes, the spacer, then Docs and search: 32px `.lsb-mode` squares. */
const RAIL_LEAD = 5;
const RAIL_TRAIL = 2;

function LeftSidebarSkeleton() {
  return (
    <Sidebar className="border-r-0">
      <div className="mb-[0.5em] flex shrink-0 items-center gap-1 px-3.5 pt-3.5 pb-1.5">
        {Array.from({ length: RAIL_LEAD }).map((_, i) => (
          <Skeleton key={i} className="size-8 rounded-8" />
        ))}
        <span className="flex-1" />
        {Array.from({ length: RAIL_TRAIL }).map((_, i) => (
          <Skeleton key={i} className="size-8 rounded-8" />
        ))}
      </div>
      <SidebarContent className="lside-body gap-0 pb-3">
        <SidebarProjectsSkeleton />
      </SidebarContent>
      <SidebarFooter className="gap-1 px-3.5 pt-2 pb-2.5">
        <div className="flex items-center gap-2 px-1 py-1">
          <Skeleton className="size-7 shrink-0 rounded-full" />
          <Skeleton className="h-3.5 w-28" />
        </div>
      </SidebarFooter>
    </Sidebar>
  );
}

const RIGHT_SECTIONS = [
  { label: "w-16", widths: [70, 48] },
  { label: "w-20", widths: [62] },
  { label: "w-14", widths: [70, 48] },
];

function RightSidebarSkeleton() {
  return (
    <RightSidebarDock>
      <SidebarContent>
        <div className="flex flex-col gap-6 rside-body">
          <div className="flex items-center justify-between gap-4">
            <Skeleton className="h-3 w-24" />
            <Skeleton className="h-3 w-16" />
          </div>
          {RIGHT_SECTIONS.map((section, i) => (
            <div key={i} className="flex flex-col gap-2">
              <Skeleton className={`h-3 ${section.label}`} />
              <SkeletonRows widths={section.widths} rowClassName="h-7" />
            </div>
          ))}
        </div>
      </SidebarContent>
    </RightSidebarDock>
  );
}
