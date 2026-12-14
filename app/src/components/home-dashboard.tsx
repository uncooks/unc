"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { TaskLink } from "@/components/task-link";
import { trpc } from "@/components/providers";
import { useEntityUrls } from "@/contexts/tenant-host";
import { useIsNarrow } from "@/hooks/use-mobile";
import { useSidebarTaskView } from "@/hooks/use-sidebar-task-view";
import { StatusDot } from "@/components/status-dot";
import { groupProjectsByOrg, sortOrgGroups } from "@/lib/sidebar-projects";
import {
  dashboardFromSidebar,
  withProjectSnapshot,
  type DashboardEntry,
  type DashboardProject,
  type DashboardProjectSnapshot,
} from "@/lib/task-dashboard";
import type { TaskItem } from "@/lib/task-status";
import { SkeletonRows } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";

function TaskQuickLink({
  task,
  project,
  pool,
  depth = 0,
}: {
  task: TaskItem;
  project: DashboardProject;
  pool: ReadonlyMap<string, TaskItem>;
  depth?: number;
}) {
  const { taskPath } = useEntityUrls();
  return (
    <TaskLink
      href={taskPath(project.accountSlug, project.slug, task.number)}
      style={depth > 1 ? { paddingInlineStart: 12 + 16 * depth } : undefined}
      className={cn("itm flex items-center gap-2 py-2 pr-2", depth ? "pl-7" : "pl-2")}
    >
      <StatusDot task={task} pool={pool} />
      <span className="min-w-0 flex-1 truncate text-sm">
        <span className="font-mono text-t3">#{task.number}</span>{" "}
        <span className={depth ? undefined : "font-medium"}>
          {task.title.length > 0 ? task.title : (task.briefExcerpt ?? "Untitled")}
        </span>
      </span>
      <span className="shrink-0 font-mono text-[10px] uppercase tracking-wider text-t3">
        {project.slug}
      </span>
    </TaskLink>
  );
}

function Section({ title, entries }: { title: string; entries: DashboardEntry[] }) {
  if (entries.length === 0) return null;
  return (
    <section className="flex flex-col gap-1">
      <h2 className="text-t3 px-2 font-mono text-[0.65rem] uppercase tracking-widest">{title}</h2>
      <div className="flex flex-col">
        {entries.map((entry) => (
          <div key={entry.task.id} className="flex flex-col">
            <TaskQuickLink task={entry.task} project={entry.project} pool={entry.pool} />
            {entry.children.map(({ task: child, project, depth }) => (
              <TaskQuickLink
                key={child.id}
                task={child}
                project={project}
                pool={entry.pool}
                depth={depth}
              />
            ))}
          </div>
        ))}
      </div>
    </section>
  );
}

/**
 * Reads one project's sidebar Tasks pane and reports it to the dashboard.
 * Reporting happens in an effect, never during render; the cleanup forgets the
 * snapshot when the project leaves the list, the scope changes the rows, or
 * the dashboard unmounts.
 */
function ProjectPaneCollector({
  project,
  onSnapshot,
}: {
  project: DashboardProject;
  onSnapshot: (projectId: string, snapshot: DashboardProjectSnapshot | undefined) => void;
}) {
  const { rows, taskById } = useSidebarTaskView(project.id);
  const { id, slug, accountSlug } = project;
  useEffect(() => {
    if (rows === undefined) return;
    onSnapshot(id, { project: { id, slug, accountSlug }, rows, taskById });
    return () => {
      onSnapshot(id, undefined);
    };
  }, [id, slug, accountSlug, rows, taskById, onSnapshot]);
  return null;
}

/**
 * Home (`/`) content. On desktop the landing page is intentionally sparse — a
 * simple "select a project" hint. On narrow (mobile/tablet) viewports it turns
 * into a useful entry point: what the left sidebar's Tasks pane holds across
 * every project, in the same person scope, bucketed into needs attention,
 * review and running. The two variants are toggled with CSS so there's no
 * hydration flash; the per-project pane reads only run on narrow viewports.
 */
export function HomeDashboard() {
  const isNarrow = useIsNarrow();
  const { data: projectRows } = trpc.project.list.useQuery();
  // The sidebar's own project eligibility and order.
  const projects = useMemo<DashboardProject[] | undefined>(
    () =>
      projectRows === undefined
        ? undefined
        : sortOrgGroups(groupProjectsByOrg(projectRows)).flatMap((group) =>
            group.projects.map(({ id, slug, accountSlug }) => ({ id, slug, accountSlug })),
          ),
    [projectRows],
  );
  const [registry, setRegistry] = useState<Readonly<Record<string, DashboardProjectSnapshot>>>({});
  const onSnapshot = useCallback(
    (projectId: string, snapshot: DashboardProjectSnapshot | undefined) => {
      setRegistry((current) => withProjectSnapshot(current, projectId, snapshot));
    },
    [],
  );
  const data = useMemo(
    () => (isNarrow ? dashboardFromSidebar(projects, registry) : undefined),
    [isNarrow, projects, registry],
  );
  // Key the skeleton off `data` presence, not a loading flag: on the first
  // mobile paint `isNarrow` is briefly false (useSyncExternalStore server
  // snapshot), so nothing is read yet while `data` is still undefined, and a
  // project still loading its pane keeps `data` undefined too — a loading flag
  // would flash the empty state before every project has reported.
  const hasData = data !== undefined;
  const isEmpty =
    hasData && data.attention.length === 0 && data.review.length === 0 && data.running.length === 0;

  return (
    <>
      {isNarrow
        ? projects?.map((project) => (
            <ProjectPaneCollector key={project.id} project={project} onSnapshot={onSnapshot} />
          ))
        : null}
      {/* Desktop: unchanged sparse placeholder */}
      <div className="hidden min-h-0 flex-1 items-center justify-center p-6 lg:flex">
        <p className="text-t3 text-sm">Select a project from the sidebar.</p>
      </div>

      {/* Mobile/tablet: quick links */}
      <div className="flex min-h-0 flex-1 flex-col overflow-auto p-3 lg:hidden">
        {!hasData ? (
          <SkeletonRows lead="dot" className="gap-2 p-2" rowClassName="h-4" />
        ) : isEmpty ? (
          <p className="text-t3 p-2 text-sm">
            Nothing going on. Pick a project from the sidebar to start a task.
          </p>
        ) : (
          <div className="flex flex-col gap-5">
            <Section title="Needs attention" entries={data.attention} />
            <Section title="Review" entries={data.review} />
            <Section title="Running" entries={data.running} />
          </div>
        )}
      </div>
    </>
  );
}
