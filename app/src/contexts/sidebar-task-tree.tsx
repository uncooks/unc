"use client";

import { createContext, useContext, useMemo, type ReactNode } from "react";
import { trpc } from "@/components/providers";
import { useRouteEntities } from "@/contexts/route-entities";
import { useNormalizedTaskLists, useTaskEntity } from "@/hooks/use-task-entity-cache";
import { sidebarTaskListInput } from "@/lib/sidebar-task-list";
import {
  buildSidebarTaskTree,
  EMPTY_SIDEBAR_TASK_TREE,
  type SidebarBacklogItem,
  type SidebarTaskTree,
} from "@/lib/sidebar-task-view";
import type { TaskItem } from "@/lib/task-status";

export interface SidebarTaskTreeValue {
  tree: SidebarTaskTree;
  /** The open task route's task, any project. */
  routedTask: TaskItem | undefined;
  /** The routed task's same-project parent entity, when read. */
  routedParent: TaskItem | undefined;
  /** True while the routed task's pin can still appear: Done eligibility waits on it. */
  pinPending: boolean;
}

const SidebarTaskTreeContext = createContext<SidebarTaskTreeValue>({
  tree: EMPTY_SIDEBAR_TASK_TREE,
  routedTask: undefined,
  routedParent: undefined,
  pinPending: false,
});

/**
 * The one owner of the sidebar's cross-project task tree: it observes every
 * sidebar project's normalized `task.list` (the same loads each project block
 * issues, so restored checkpoint rows answer at once) plus the routed task,
 * and builds `SidebarTaskTree` once for the sidebar, dashboard and archive
 * navigation.
 */
export function SidebarTaskTreeProvider({ children }: { children: ReactNode }) {
  const value = useSidebarTaskTreeValue();
  return (
    <SidebarTaskTreeContext.Provider value={value}>{children}</SidebarTaskTreeContext.Provider>
  );
}

/** The provider's value, computed from the reads it owns. */
export function useSidebarTaskTreeValue(): SidebarTaskTreeValue {
  const { data: projects, isError: projectsFailed } = trpc.project.list.useQuery();
  const projectIds = useMemo(() => (projects ?? []).map((project) => project.id), [projects]);
  const inputs = useMemo(() => projectIds.map((id) => sidebarTaskListInput(id)), [projectIds]);
  const { lists, settled: listsSettled } = useNormalizedTaskLists(inputs);
  const settled = (projects !== undefined || projectsFailed) && listsSettled;
  const tasks = useMemo(() => lists.flatMap((list) => list ?? []), [lists]);
  // `combine` output is structurally shared, so it keeps one reference while
  // no backlog changes.
  const backlog: readonly SidebarBacklogItem[] = trpc.useQueries(
    (t) => projectIds.map((projectId) => t.task.goalBacklog({ projectId })),
    { combine: (results) => results.flatMap((result) => result.data?.items ?? []) },
  );

  const route = useRouteEntities();
  const routeTaskId = route.projectId && route.taskId ? route.taskId : null;
  const routedEntity = useTaskEntity(
    { projectId: route.projectId ?? "", id: routeTaskId ?? "" },
    { enabled: routeTaskId !== null },
  );
  const routedTask =
    routeTaskId !== null && routedEntity.data?.id === routeTaskId ? routedEntity.data : undefined;

  const parentId = routedTask?.phase === "closed" ? routedTask.parentTaskId : null;
  const listedParent = useMemo(
    () => (parentId === null ? undefined : tasks.find((task) => task.id === parentId)),
    [parentId, tasks],
  );
  // `task.entity` answers within the routed task's project only; a linked
  // parent resolves through its own project's list.
  const parentEntity = useTaskEntity(
    { projectId: routedTask?.projectId ?? "", id: parentId ?? "" },
    { enabled: parentId !== null && listedParent === undefined },
  );
  const routedParent =
    listedParent ??
    (parentId !== null && parentEntity.data?.id === parentId ? parentEntity.data : undefined);

  const tree = useMemo(
    () => buildSidebarTaskTree({ tasks, backlog, routedTask, routedParent, settled }),
    [tasks, backlog, routedTask, routedParent, settled],
  );
  const routedPending = routeTaskId !== null && routedTask === undefined && routedEntity.isPending;
  // An unlisted parent may still arrive with a list that has not answered.
  const parentPending =
    parentId !== null && listedParent === undefined && (!settled || parentEntity.isPending);
  const pinPending = routedPending || parentPending;

  return useMemo(
    () => ({ tree, routedTask, routedParent, pinPending }),
    [tree, routedTask, routedParent, pinPending],
  );
}

export function useSidebarTaskTree(): SidebarTaskTreeValue {
  return useContext(SidebarTaskTreeContext);
}
