"use client";

import { useMemo, useSyncExternalStore } from "react";
import type { inferRouterOutputs } from "@trpc/server";
import { trpc } from "@/components/providers";
import { useRouteEntities } from "@/contexts/route-entities";
import { usePendingArchives, useSidebarScope } from "@/contexts/sidebar-scope";
import { useSidebarTaskTree } from "@/contexts/sidebar-task-tree";
import { useNormalizedTaskList } from "@/hooks/use-task-entity-cache";
import { commandOverlay } from "@/lib/command-overlay";
import type { CommandOverlayEntry } from "@/lib/command-contract";
import { pendingFoldInIds } from "@/lib/fold-in";
import { sidebarTaskListInput } from "@/lib/sidebar-task-list";
import {
  filterTasksByParticipant,
  selectSidebarTaskRows,
  type SidebarTaskTree,
  sidebarTaskPool,
  withTreeDescendants,
  splitTaskPane,
  tasksPaneMembers,
  type SidebarTaskRow,
  type TaskPaneGroups,
} from "@/lib/sidebar-task-view";
import { isArchivedSidebarTask, type TaskItem } from "@/lib/task-status";
import type { AppRouter } from "@/server/trpc/router";

const emptyOverlay = (): readonly CommandOverlayEntry[] => [];

/** The kinds the Tasks pane lists. Module-level so the done count and rows
 *  hash to stable react-query keys. */
export const TASKS_PANE_KINDS: ("regular" | "goal" | "collab" | "manager")[] = [
  "regular",
  "goal",
  "collab",
  "manager",
];

/** The ids of every untriaged goal backlog task in the project, or `null`
 *  until `task.goalBacklog` has loaded. */
export function useGoalBacklogIds(projectId: string): ReadonlySet<string> | null {
  const { data } = trpc.task.goalBacklog.useQuery({ projectId });
  return useMemo(() => (data ? new Set(data.items.map((item) => item.taskId)) : null), [data]);
}

/**
 * Tasks on their way out that no archive may navigate to: in-flight archives
 * and fold-ins the outbox still holds (a refused fold-in drops out, so its row
 * shows again). `pendingFoldIns` alone is what hides nested follow-up rows.
 */
export function useArchiveNavigationExclusions(): {
  excluded: ReadonlySet<string>;
  pendingFoldIns: ReadonlySet<string>;
} {
  const pendingArchives = usePendingArchives();
  const overlayEntries = useSyncExternalStore(
    commandOverlay.subscribe,
    commandOverlay.getSnapshot,
    emptyOverlay,
  );
  const pendingFoldIns = useMemo(() => pendingFoldInIds(overlayEntries), [overlayEntries]);
  const excluded = useMemo(
    () => new Set([...pendingArchives.ids, ...pendingFoldIns]),
    [pendingArchives.ids, pendingFoldIns],
  );
  return { excluded, pendingFoldIns };
}

/** Resolved `{projectId, taskId}` (internal ids) for the currently-open task
 *  route, else `null`. Shared by every sidebar block that needs to know "is a
 *  task from my project the currently open one" — active-row highlight, one-shot
 *  reveal guards, and the mode-rail auto-switch all key off the same value.
 *  Backed by the slug→id route-entity resolver. */
export function useCurrentTaskRoute(): { projectId: string; taskId: string } | null {
  const { projectId, taskId } = useRouteEntities();
  return useMemo(() => (projectId && taskId ? { projectId, taskId } : null), [projectId, taskId]);
}
/** One project's Tasks pane, assembled from the sidebar's shared reads. */
export interface SidebarTaskView {
  /** Person scope for the project: one member's id, or `null` for everyone. */
  scopeUserId: string | null;
  /** Cross-project parent/child nesting (`SidebarTaskTreeProvider`). */
  taskTree: SidebarTaskTree;
  /** Done eligibility for the routed task waits while its pin can still appear. */
  pinPending: boolean;
  /** The project's `task.list` load, every kind. */
  allTasks: TaskItem[] | undefined;
  isPending: boolean;
  isFetching: boolean;
  /** Ids in `allTasks` that are not archived. */
  activeTaskIds: ReadonlySet<string>;
  /** The open task route's task id, any project. */
  currentTaskId: string | null;
  /** The open task route's task id when it belongs to this project. */
  activeTaskId: string | null;
  /** The routed task when it belongs to this project. */
  routedTask: TaskItem | undefined;
  /** Pane members before the person scope; empty until the goal backlog loads. */
  paneTasks: TaskItem[];
  /** True until the task list and goal backlog have answered. */
  rowsPending: boolean;
  /** Pane members in person scope. */
  visibleTasks: TaskItem[];
  /** The pinned route's parent shown as a route-context root, never a pane
   *  member: a closed parent, or one this pane's scope or source hides. */
  contextParent: TaskItem | null;
  /** Whether `upNext.list` (the manual half of Up next) has loaded. */
  upNextLoaded: boolean;
  labels: inferRouterOutputs<AppRouter>["taskLabel"]["list"] | undefined;
  labelIds: string[];
  groups: TaskPaneGroups;
  /** In-flight archives and fold-ins: never a navigation target. */
  navigationExcluded: ReadonlySet<string>;
  /** Follow-ups whose fold-in is in flight; their rows are hidden. */
  pendingFoldIns: ReadonlySet<string>;
  /** `allTasks` plus the tree's rows, the routed task and the context parent. */
  taskById: ReadonlyMap<string, TaskItem>;
  /** Rendered rows outside the Done fold, `undefined` while `rowsPending`. */
  rows: SidebarTaskRow[] | undefined;
}

/**
 * The left sidebar Tasks pane's data for one project: the normalized
 * `task.list` membership envelope, the goal backlog, Up next, labels, the
 * person scope and in-flight fold-ins, grouped and ordered exactly as the pane
 * renders them. `ProjectNavBlock` renders it; the mobile home dashboard
 * aggregates it across projects.
 */
export function useSidebarTaskView(projectId: string): SidebarTaskView {
  const scopeUserId = useSidebarScope().scopeUserId(projectId);
  const {
    data: allTasks,
    isPending,
    isFetching,
  } = useNormalizedTaskList(sidebarTaskListInput(projectId));
  const activeTaskIds = useMemo(
    () =>
      new Set(
        (allTasks ?? []).filter((task) => !isArchivedSidebarTask(task)).map((task) => task.id),
      ),
    [allTasks],
  );

  const currentRoute = useCurrentTaskRoute();
  const currentTaskId = currentRoute?.taskId ?? null;
  const activeTaskId = currentRoute?.projectId === projectId ? currentRoute.taskId : null;
  const {
    tree: taskTree,
    routedTask: anyRoutedTask,
    routedParent,
    pinPending,
  } = useSidebarTaskTree();
  const routedTask =
    activeTaskId !== null && anyRoutedTask?.id === activeTaskId ? anyRoutedTask : undefined;

  // Pane membership (`tasksPaneMembers`), computed BEFORE the creator filter so
  // the user-toggle helpers see exactly the population this pane can ever
  // render (a project whose only other-user rows have another source must not
  // offer a filter that reveals nothing). Empty until the goal backlog lands,
  // so an untriaged backlog row never flashes in.
  const backlogIds = useGoalBacklogIds(projectId);
  const paneTasks = useMemo(
    () =>
      backlogIds === null ? [] : tasksPaneMembers(allTasks ?? [], backlogIds, taskTree.nested),
    [allTasks, backlogIds, taskTree],
  );
  const rowsPending = isPending || backlogIds === null;
  const visibleTasks = useMemo(
    () => filterTasksByParticipant(paneTasks, scopeUserId),
    [paneTasks, scopeUserId],
  );

  // Up next's manual half is per user; labels and their order are the
  // project's. The automatic half of Up next is derived from the cards already
  // loaded (`isAutoUpNext`), so it moves the instant a card frame lands.
  const { data: upNextData } = trpc.upNext.list.useQuery({ projectId });
  const upNextIds = useMemo(() => upNextData?.taskIds ?? [], [upNextData]);
  const { data: labels } = trpc.taskLabel.list.useQuery({ projectId });
  const labelIds = useMemo(() => (labels ?? []).map((label) => label.id), [labels]);
  const groups = useMemo(
    () => splitTaskPane(visibleTasks, upNextIds, labelIds),
    [visibleTasks, upNextIds, labelIds],
  );
  const { excluded: navigationExcluded, pendingFoldIns } = useArchiveNavigationExclusions();

  const baseRows = useMemo(
    () =>
      rowsPending
        ? undefined
        : selectSidebarTaskRows({
            groups,
            labelIds,
            scopeUserId,
            pendingFoldIns,
            contextParent: null,
            tree: taskTree,
          }),
    [rowsPending, groups, labelIds, scopeUserId, pendingFoldIns, taskTree],
  );
  // A pin this pane owns but does not render (its parent is outside the scope
  // or source) keeps its parent as route context. A pin nested deeper, or
  // whose parent is still unresolved, belongs to another tree.
  const pinned = taskTree.pinned;
  const pinParent = pinned ? taskTree.byId.get(pinned.parentTaskId) : undefined;
  const contextParent =
    baseRows &&
    pinned &&
    pinParent &&
    routedTask?.id === pinned.childTaskId &&
    pinParent.projectId === projectId &&
    taskTree.pinOwnerId === pinParent.id &&
    !taskTree.nested.has(pinParent.id) &&
    !baseRows.some((row) => row.task.id === pinned.childTaskId)
      ? pinParent
      : null;
  const rows = useMemo(
    () =>
      baseRows && contextParent
        ? selectSidebarTaskRows({
            groups,
            labelIds,
            scopeUserId,
            pendingFoldIns,
            contextParent,
            tree: taskTree,
          })
        : baseRows,
    [baseRows, contextParent, groups, labelIds, scopeUserId, pendingFoldIns, taskTree],
  );

  // This project's cards plus the tree's descendants of them (linked children
  // live in other projects' lists), never the whole cross-project tree.
  const taskById = useMemo(
    () =>
      withTreeDescendants(
        sidebarTaskPool(allTasks ?? [], [], routedTask, contextParent ?? routedParent),
        taskTree,
      ),
    [taskTree, allTasks, routedTask, contextParent, routedParent],
  );

  return {
    scopeUserId,
    taskTree,
    pinPending,
    allTasks,
    isPending,
    isFetching,
    activeTaskIds,
    currentTaskId,
    activeTaskId,
    routedTask,
    paneTasks,
    rowsPending,
    visibleTasks,
    contextParent,
    upNextLoaded: upNextData !== undefined,
    labels,
    labelIds,
    groups,
    navigationExcluded,
    pendingFoldIns,
    taskById,
    rows,
  };
}
