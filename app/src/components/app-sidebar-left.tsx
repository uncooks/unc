"use client";

import { useQueryClient } from "@tanstack/react-query";
import { readMoveDestination } from "@/lib/project-remote-writes";

import { isManagerKind } from "@/lib/manager-task";
import { TaskLink, useTaskNavigate } from "@/components/task-link";
import { NotificationCards } from "@/components/notification-cards";

import {
  useNormalizedTaskList,
  useNormalizedTaskListDone,
  useNormalizedTaskSnapshot,
} from "@/hooks/use-task-entity-cache";

import {
  createContext,
  Fragment,
  useCallback,
  useContext,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import Link from "next/link";
import { GithubIcon, GitlabMonoIcon } from "@/components/icons/forge";
import { usePathname } from "next/navigation";
import { toast } from "sonner";
import {
  Archive,
  ArrowUpToLine,
  CalendarClock,
  Check,
  ChevronDown,
  ChevronRight,
  FileText,
  ListChecks,
  Hash,
  MoreHorizontal,
  MessageCircle,
  FilePlus,
  Merge,
  Plus,
  Search,
  Settings,
  Target,
  BriefcaseBusiness,
  Users,
  Webhook,
  X,
} from "lucide-react";
import type { inferRouterOutputs } from "@trpc/server";
import { trpc } from "@/components/providers";
import type { AppRouter } from "@/server/trpc/router";
import { useEntityUrls } from "@/contexts/tenant-host";
import { useRouteEntities } from "@/contexts/route-entities";
import { DOCUMENT_PAGE_VIEW_ID, useDocumentView } from "@/contexts/document-view";
import { useSettingsModal } from "@/contexts/settings-modal";
import { useDndReorder, type DndItemProps } from "@/hooks/use-dnd-reorder";
import { useTaskPaneDnd, useTaskPaneMoveTarget } from "@/hooks/use-task-pane-dnd";
import { useAwaitOwnTextSaves, useNoteTaskSeen } from "@/hooks/use-mark-task-seen";
import {
  beginTaskMove,
  endTaskMove,
  isProviderConversation,
  isTaskMoving,
  moveCreatePlan,
  moveRequirePlanApproval,
  moveSourceEligible,
  pickMoveWorkflow,
  type TaskMoveKind,
} from "@/lib/task-move";
import { TRPCClientError } from "@trpc/client";
import {
  canCreateCodeDeliverable,
  codeDeliverableBlockedReason,
  type TaskDeliveryCode,
} from "@/lib/task-ui-capabilities";
import { type PointerDragSourceProps, type PointerDragZoneProps } from "@/hooks/use-pointer-drag";
import { LabelDivider } from "@/components/label-divider";
import { PromoteDocumentDialog } from "@/components/document-actions-menu";
import { TaskRowTooltipContent, TreeGlyph } from "@/components/related-task-chain";
import { isDraftUnseen } from "@/lib/task-unseen";
import { usePendingOwnTextSaves } from "@/hooks/use-mark-task-seen";
import {
  sameTaskPaneTarget,
  type TaskPaneDragSource,
  type TaskPaneDrop,
  type TaskPaneTarget,
  type TaskPaneZone,
} from "@/lib/task-pane-dnd";
import { QuickCreatePopover } from "@/components/quick-create-popover";
import { Tooltip, TooltipTrigger } from "@/components/ui/tooltip";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarResizeHandle,
  useSidebar,
} from "@/components/ui/sidebar";
import { SkeletonRows } from "@/components/ui/skeleton";
import { SidebarProjectsSkeleton } from "@/components/app-shell-skeleton";
import { cn } from "@/lib/utils";
import { splitSourceRail, type TaskSource } from "@/lib/task-source";
import { sidebarTaskListInput } from "@/lib/sidebar-task-list";
import {
  DOC_TASKS_FOLD_KEY,
  docKindFoldKey,
  labelFoldKey,
  loopFoldKey,
} from "@/lib/sidebar-fold-keys";
import { useSidebarGroupFolds } from "@/hooks/use-sidebar-group-folds";
import { stripMarkdownForDisplay, stripMarkdownToPlainText } from "@/lib/strip-markdown";
import { formatScheduleCountdown } from "@/lib/schedule-time";
import { StatusDot } from "@/components/status-dot";
import { LinkPendingDot } from "@/components/link-pending-dot";
import { UserAvatar } from "@/components/user-avatar";
import { SearchPalette } from "@/components/search-palette";
import { DarkModeToggle } from "@/components/dark-mode-toggle";
import {
  UncoverReportButton,
  UncoverReportDialog,
} from "@/components/uncover/uncover-report-dialog";
import { SidebarAccountMenu } from "@/components/sidebar-account-menu";
import { SidebarDiscussionsLink, SidebarHelpMenu } from "@/components/sidebar-help";
import { useModKey } from "@/hooks/use-mod-key";
import { useScrollOverflowEdges } from "@/hooks/use-scroll-overflow-edges";
import { useNow } from "@/hooks/use-now";
import { useSidebarFold } from "@/hooks/use-sidebar-fold";
import { hasPendingUserAttention, isArchivedSidebarTask, type TaskItem } from "@/lib/task-status";
import { markRank, type StatusMark } from "@/lib/status-tone";
import { taskStateClockDeadlines } from "@/lib/task-state/presentation";
import { useRedrawAt } from "@/hooks/use-redraw-at";
import { StatusMarkDot } from "@/components/status-mark-dot";
import { useProjectSlugs, type ProjectSlugInfo } from "@/contexts/project-slugs";
import { usePendingArchives, useSidebarScope } from "@/contexts/sidebar-scope";
import { SidebarArchiveViewProvider, useSidebarArchiveView } from "@/contexts/sidebar-archive-view";
import { useApplyTaskEntityFrame } from "@/hooks/use-apply-task-entity-frame";
import { useSubmitCommand } from "@/hooks/use-submit-command";
import { foldInMessage } from "@/lib/fold-in";
import {
  groupProjectsByOrg,
  sortOrgGroups,
  type OrgGroup,
  type ProjectRow,
} from "@/lib/sidebar-projects";
import {
  archiveDecisionValue,
  archiveRouteDecision,
  filterTasksByParticipant,
  selectSidebarDescendants,
  sidebarRootPane,
  sidebarTreeRootId,
  sidebarTaskPool,
  type SidebarDescendantInput,
  sourceTabMarks,
  splitTaskPane,
  tasksPaneMembers,
  upNextRenderOrder,
  withTreeDescendants,
  type TaskPaneGroups,
} from "@/lib/sidebar-task-view";
import {
  TASKS_PANE_KINDS,
  useArchiveNavigationExclusions,
  useCurrentTaskRoute,
  useGoalBacklogIds,
  useSidebarTaskView,
} from "@/hooks/use-sidebar-task-view";
import { useSidebarTaskTree } from "@/contexts/sidebar-task-tree";
import { SidebarViewerContext, useSidebarViewer } from "@/contexts/sidebar-viewer";

/** Task rows that have not loaded, on the real row's geometry (`min-h-9 py-2
 *  pr-2 pl-3`, status dot leading), so the list fills in without shifting. */
function SidebarTaskRowsSkeleton() {
  return <SkeletonRows widths={[68, 52, 74]} lead="dot" rowClassName="min-h-9 py-2 pr-2 pl-3" />;
}

// ---------------------------------------------------------------------------
// Pure helpers (exported for unit tests)
// ---------------------------------------------------------------------------

/** Build the task detail href for a row whose project's slugs are known. */
function useTaskHref(): (projectId: string, taskNumber: number) => string {
  const { taskPath } = useEntityUrls();
  const slugs = useProjectSlugs();
  return useCallback(
    (projectId: string, taskNumber: number) => {
      const info = slugs.get(projectId);
      return info ? taskPath(info.accountSlug, info.projectSlug, taskNumber) : "#";
    },
    [slugs, taskPath],
  );
}

// ---------------------------------------------------------------------------
// Task row
// ---------------------------------------------------------------------------

// `TaskItem` and `StatusDot` live in shared modules
// (`@/lib/task-status` + `@/components/status-dot`) so the home dashboard and
// the sidebar agree on status/attention semantics. Re-exported here for
// existing consumers/tests that import them from this module.
export type { TaskItem };
export { groupProjectsByOrg, sortOrgGroups, type ProjectRow } from "@/lib/sidebar-projects";
export {
  filterTasksByParticipant,
  followUpParentId,
  isAutoUpNext,
  splitTaskPane,
  tasksPaneMembers,
  type TaskPaneGroups,
} from "@/lib/sidebar-task-view";

/**
 * The task to open after archiving the open task `taskId`, or `null` when no
 * task is left and the project's manager view is next.
 *
 * Groups in pane order: Up next, unlabeled, then every label in `labelIds`
 * order, collapsed ones included. The archived row's group and row index are
 * read from these groups as they stand, and the search runs from there:
 * 1. the own group's nearest row, the one below before the one above at
 *    each distance;
 * 2. the last Up next row;
 * 3. the other groups outward, the following group before the preceding one,
 *    taking the row nearest the archived one (first row below, last row above).
 *
 * `exclude` holds tasks whose archive is still in flight. They are still in
 * the groups, so they keep every index, but none of them is ever returned.
 */
export function pickArchiveNeighbor(
  groups: TaskPaneGroups,
  labelIds: readonly string[],
  taskId: string,
  exclude: ReadonlySet<string>,
): TaskItem | null {
  const lists: TaskItem[][] = [
    upNextRenderOrder(groups),
    groups.unlabeled,
    ...labelIds.map((id) => groups.byLabel.get(id) ?? []),
  ];
  const live = (task: TaskItem) => task.id !== taskId && !exclude.has(task.id);
  const groupIndex = lists.findIndex((rows) => rows.some((task) => task.id === taskId));
  if (groupIndex === -1) return null;
  const own = lists[groupIndex] ?? [];
  const rowIndex = own.findIndex((task) => task.id === taskId);
  for (let distance = 1; distance < own.length; distance++) {
    const below = own[rowIndex + distance];
    if (below && live(below)) return below;
    const above = rowIndex - distance >= 0 ? own[rowIndex - distance] : undefined;
    if (above && live(above)) return above;
  }
  if (groupIndex !== 0) {
    const lastUpNext = (lists[0] ?? []).findLast(live);
    if (lastUpNext) return lastUpNext;
  }
  for (let distance = 1; distance < lists.length; distance++) {
    const next = (lists[groupIndex + distance] ?? []).find(live);
    if (next) return next;
    const previous = groupIndex - distance >= 0 ? lists[groupIndex - distance] : undefined;
    const last = previous?.findLast(live);
    if (last) return last;
  }
  return null;
}

/** Where archiving the open task `taskId` goes: the `pickArchiveNeighbor`
 *  task's page, else the project's manager view. */
function archiveTargetHref(
  { taskPath, projectPath }: ReturnType<typeof useEntityUrls>,
  slugInfo: ProjectSlugInfo,
  groups: TaskPaneGroups,
  labelIds: readonly string[],
  taskId: string,
  exclude: ReadonlySet<string>,
): string {
  const next = pickArchiveNeighbor(groups, labelIds, taskId, exclude);
  return next
    ? taskPath(slugInfo.accountSlug, slugInfo.projectSlug, next.number)
    : projectPath(slugInfo.accountSlug, slugInfo.projectSlug);
}

/**
 * The Tasks pane's archive target for pages outside the sidebar (the task
 * setup view's Archive), so they open the same task the pane's × would.
 * Builds the pane's groups from the same queries and person scope, and
 * excludes the shared in-flight archives and fold-ins. Returns `null` until the project's
 * slugs are known.
 *
 */
export function useTasksPaneArchiveTarget(projectId: string): (taskId: string) => string | null {
  const urls = useEntityUrls();
  const scopeUserId = useSidebarScope().scopeUserId(projectId);
  const { excluded } = useArchiveNavigationExclusions();
  const slugInfo = useProjectSlugs().get(projectId);
  const { data: allTasks } = useNormalizedTaskList(sidebarTaskListInput(projectId));
  const backlogIds = useGoalBacklogIds(projectId);
  const { tree } = useSidebarTaskTree();
  const { data: upNextData } = trpc.upNext.list.useQuery({ projectId });
  const { data: labels } = trpc.taskLabel.list.useQuery({ projectId });
  const labelIds = useMemo(() => (labels ?? []).map((label) => label.id), [labels]);
  const groups = useMemo(
    () =>
      splitTaskPane(
        filterTasksByParticipant(
          tasksPaneMembers(allTasks ?? [], backlogIds ?? new Set(), tree.nested),
          scopeUserId,
        ),
        upNextData?.taskIds ?? [],
        labelIds,
      ),
    [allTasks, backlogIds, scopeUserId, tree, upNextData, labelIds],
  );
  return useCallback(
    (taskId: string) =>
      slugInfo ? archiveTargetHref(urls, slugInfo, groups, labelIds, taskId, excluded) : null,
    [urls, slugInfo, groups, labelIds, excluded],
  );
}

// The one mutation a row carries is archiving a task that never started —
// throwing away a line you typed and changed your mind about, which is a
// tidying gesture rather than a decision. Everything else about a task is
// edited on the task page. A nav list is for finding a task, and a hover
// button on a 36px row is a poor place to decide anything.

/** The pane's hovered-row related task: a store, so a hover re-renders only the
 *  rows whose highlight flips instead of the whole pane. */
export interface RelatedHighlight {
  get: () => string | null;
  set: (taskId: string | null) => void;
  subscribe: (listener: () => void) => () => void;
}

export function createRelatedHighlight(): RelatedHighlight {
  let current: string | null = null;
  const listeners = new Set<() => void>();
  return {
    get: () => current,
    set: (taskId) => {
      if (taskId === current) return;
      current = taskId;
      for (const listener of listeners) listener();
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

const NO_HIGHLIGHT_SUBSCRIBE = () => () => undefined;

export function TaskRow({
  projectId,
  task,
  pool,
  highlight,
  isActive,
  onNavigate,
  dim,
  variant = "row",
  depth = 1,
  unseen = false,
  onQuickArchive,
  onFoldIn,
  parentNumber,
  dnd,
  trailing,
}: {
  projectId: string;
  task: TaskItem;
  /** The pane's loaded tasks by id. The tooltip walks the related chain
   *  through it and fetches `task.relatedChain` only past its end. */
  pool?: ReadonlyMap<string, TaskItem>;
  /** The pane's related-row highlight; absent where rows have no hover link. */
  highlight?: RelatedHighlight;
  isActive: boolean;
  onNavigate?: () => void;
  dim?: boolean;
  /** `draft`: a Tasks pane backlog row. A blank dot column keeps its `#N`
   *  (t3, t2 when unseen) and title on the live rows' edges; the title rests
   *  at t2 and steps up to t1 when hovered, selected or unseen. The quick-archive × sits at
   *  the right end.
   *  `nested`: a never-started follow-up under its running parent — a `└`
   *  in the dot column, then `#N` and the title; fold-in and × at the right
   *  end. */
  variant?: "row" | "draft" | "nested" | "goal-child";
  depth?: number;
  /** A draft whose text changed since the viewer last opened it. */
  unseen?: boolean;
  onQuickArchive?: () => void;
  /** Nested rows: fold this follow-up into its parent (`parentNumber`). */
  onFoldIn?: () => void;
  parentNumber?: number;
  /** Tasks pane drag source props, spread on the row's link. */
  dnd?: PointerDragSourceProps;
  /** Muted text after the title: a Schedule row's next-fire countdown. */
  trailing?: React.ReactNode;
}) {
  const isDraft = variant === "draft";
  const isNested = variant === "nested";
  const isHighlighted = useSyncExternalStore(
    highlight?.subscribe ?? NO_HIGHLIGHT_SUBSCRIBE,
    () => highlight?.get() === task.id,
    () => false,
  );
  // A draft's × (and a nested row's fold-in + ×) lies over the end of its
  // title (see `.row-title-cover`).
  const coversTitle =
    (isDraft || isNested) && onQuickArchive !== undefined && task.phase === "setup";
  // `isPending` also tints the row; the dot itself (its mark and animation) is
  // rendered by <StatusDot>.
  const isPending = hasPendingUserAttention(task);
  // A bold title; a draft's `#N` steps up with it.
  const boldTitle = !dim && (isPending || unseen);
  const taskHref = useTaskHref();
  // Creator avatar, shown ONLY while the scope is "everyone" — that is exactly
  // when the list is mixed and the question "whose is this?" arises. Scoped to
  // one person the answer is already in the org header's chip, and a badge on
  // every row would be noise.
  const viewerId = useSidebarViewer();
  const { members } = useSidebarOrg();
  const scope = useSidebarScope();
  const creator =
    scope.scopeUserId(projectId) === null && task.createdBy !== viewerId
      ? (members.find((m) => m.userId === task.createdBy) ?? null)
      : null;
  return (
    <div
      className="row-host relative"
      onMouseEnter={() => {
        if (task.relatedTaskId) highlight?.set(task.relatedTaskId);
      }}
      onMouseLeave={() => {
        highlight?.set(null);
      }}
    >
      <Tooltip>
        <TooltipTrigger
          render={
            <TaskLink
              href={taskHref(projectId, task.number)}
              prefetch={false}
              data-testid={`sidebar-task-link-${task.id}`}
              onClick={onNavigate}
              {...dnd}
              style={
                variant === "goal-child" && depth > 1
                  ? { paddingInlineStart: 12 + 16 * depth }
                  : undefined
              }
              className={cn(
                // Artifact `.task`: padding 8px 8px 8px 12px — the 12px indent
                // lives on the row itself (not a wrapper), so the hover/selected
                // fill spans the pane's full content width.
                "itm relative flex min-h-9 items-center gap-2 py-2 pr-2 pl-3",
                // The row being dragged fades, matching the project row's
                // `isDragging` treatment above.
                "data-[dragging]:opacity-50",
                // A long press lifts this row, and iOS answers a long press on
                // a link with its own callout unless told otherwise.
                dnd && "dnd-src",
                variant === "goal-child" && "pl-7",
                isActive && "task-sel",
                isHighlighted && !isActive && "bg-bubble",
              )}
            />
          }
        >
          {isDraft ? (
            <>
              <span aria-hidden className="size-2 shrink-0" />
              <span className={cn("shrink-0 font-mono text-xs", boldTitle ? "text-t2" : "text-t3")}>
                #{task.number}
              </span>
            </>
          ) : isNested ? (
            <>
              {/* The `└` sits in the dot column, under the parent's dot. */}
              <span className="flex w-2 shrink-0 justify-center">
                <TreeGlyph className="font-mono text-xs leading-none text-t3" />
              </span>
              <span className="shrink-0 font-mono text-xs text-t2">#{task.number}</span>
            </>
          ) : (
            <>
              <StatusDot task={task} pool={pool} />
              <span className="shrink-0 font-mono text-xs text-t2">#{task.number}</span>
            </>
          )}
          {isManagerKind(task) ? (
            <BriefcaseBusiness
              data-testid={`sidebar-task-manager-icon-${task.id}`}
              aria-label="Manager"
              role="img"
              className="-mr-1 size-3.5 shrink-0 text-t3"
            />
          ) : null}
          {task.kind === "collab" ? (
            <MessageCircle
              data-testid={`sidebar-task-collab-icon-${task.id}`}
              aria-label="Collab"
              role="img"
              className="-mr-1 size-3.5 shrink-0 text-t3"
            />
          ) : null}
          {task.kind === "goal" ? (
            <Target
              data-testid={`sidebar-task-goal-icon-${task.id}`}
              aria-label="Goal"
              role="img"
              // 4px to the title, half the row's gap.
              className="-mr-1 size-3.5 shrink-0 text-t3"
            />
          ) : null}
          <span
            data-unseen={unseen ? "" : undefined}
            className={cn(
              "min-w-0 flex-1 truncate text-sm",
              coversTitle && (isNested ? "row-title-cover-wide" : "row-title-cover"),
              dim
                ? "text-t2"
                : boldTitle
                  ? "font-medium text-t1"
                  : isDraft && !isActive
                    ? "draft-title"
                    : "text-t1",
            )}
          >
            {/* Both are Markdown-authored — a brief especially, since it is
                what the user typed into the composer — and this row is one
                truncated line, so the syntax would show as literal `#`, `**`
                and `|` characters. */}
            {stripMarkdownForDisplay(
              task.title.length > 0 ? task.title : (task.briefExcerpt ?? "Untitled"),
            )}
          </span>
          {trailing}
          {/* Trails the title. On draft and nested rows the hover overlay lies over
              the title end, so `.row-host:has([data-link-pending])` takes that
              overlay out of layout while this shows. */}
          <LinkPendingDot className="shrink-0" />
          {creator && (
            <UserAvatar
              name={creator.name}
              image={creator.image}
              className={cn("size-4 shrink-0", coversTitle && "row-cover-hide")}
            />
          )}
        </TooltipTrigger>
        {/* The body mounts only while the tooltip is open, so a chain the pane
            does not hold is fetched on hover and never for the whole list. */}
        <TaskRowTooltipContent side="right" projectId={projectId} task={task} pool={pool} />
      </Tooltip>
      {/* Quick archive. On a regular row it lies over the dot column, the one
          column a never-started row leaves blank; the 6px offset centres the
          20px button on x=16, the dot's own axis. On a draft row it sits at the
          right end, over the title, which reserves no room for it: while it
          shows, the title end fades out under it (`.row-title-cover`). `.reveal` keeps it
          out of the resting list and out of the way of a drag
          (`body.dnd-dragging .row-overlay`). */}
      {isNested && onQuickArchive && task.phase === "setup" ? (
        <span className="row-overlay absolute top-1/2 right-2 z-10 flex -translate-y-1/2 gap-1.5">
          {onFoldIn ? (
            <button
              type="button"
              data-testid={`sidebar-task-fold-in-${task.id}`}
              title={parentNumber === undefined ? "Fold in" : `Fold into #${String(parentNumber)}`}
              aria-label={
                parentNumber === undefined
                  ? `Fold task #${String(task.number)} in`
                  : `Fold task #${String(task.number)} into #${String(parentNumber)}`
              }
              onClick={onFoldIn}
              className="reveal iconbtn size-5 rounded bg-bubble hover:bg-sel"
            >
              <Merge className="size-3.5" />
            </button>
          ) : null}
          <button
            type="button"
            data-testid={`sidebar-task-archive-${task.id}`}
            title={`Archive task #${String(task.number)}`}
            aria-label={`Archive task #${String(task.number)}`}
            onClick={onQuickArchive}
            className="reveal iconbtn size-5 rounded bg-bubble hover:bg-sel"
          >
            <X className="size-3.5" />
          </button>
        </span>
      ) : onQuickArchive && task.phase === "setup" ? (
        <span
          className={cn("row-overlay absolute top-1/2 z-10 -translate-y-1/2", isDraft && "right-2")}
          style={isDraft ? undefined : { left: "0.375rem" }}
        >
          <button
            type="button"
            data-testid={`sidebar-task-archive-${task.id}`}
            title={`Archive task #${String(task.number)}`}
            aria-label={`Archive task #${String(task.number)}`}
            onClick={onQuickArchive}
            className={cn(
              "reveal iconbtn size-5 rounded",
              isDraft ? "bg-bubble hover:bg-sel" : "text-t3 hover:text-t1",
            )}
          >
            <X className="size-3.5" />
          </button>
        </span>
      ) : null}
    </div>
  );
}

// Membership in up next is the DRAG, and only the drag: a row goes in by being
// carried into the group and comes out by being carried into the backlog. The
// pin button that used to sit on every row said the same thing a second way and
// bought a permanent control on a 36px row for it.

/** The org CAPS label + its projects, shared by EVERY mode-rail pane — the
 *  sibling of `ProjectSection` one level up. The panes had drifted: only Tasks
 *  drew the org link with its hover-revealed settings action and only Tasks
 *  skipped the 16px separation on the FIRST group, so every other pane pushed
 *  its first project row ~6px lower on a taller, action-less header. Switching
 *  modes must not move the rows.
 *
 *  The 16px top padding is the only separation between org groups, so the
 *  wrapper carries no bottom margin. `first:` (not an index) because Goals,
 *  and API drop empty groups entirely — the first RENDERED group is the
 *  one with no preceding group to separate from, and 16px there reads as a void
 *  under the search field rather than as separation.
 *
 *  The label row carries 4px below it and 12px at its sides, so the org name
 *  starts on the project names' edge. Projects stack 14px apart, the first
 *  2px under the label: the spacing lives on the project list's direct
 *  children, and a pane block that renders nothing (Docs, source panes) adds
 *  no DOM, so `:first-child` is always the first rendered project. */
function OrgSection({
  group,
  onNavigate,
  scopeControl = true,
  children,
}: {
  group: OrgGroup;
  onNavigate?: () => void;
  /**
   * Docs sets this false. Person scope answers "whose TASKS am I looking at",
   * and documents carry no creator, so the menu would sit there filtering
   * nothing — an inert control reads as a broken one.
   */
  scopeControl?: boolean;
  children: React.ReactNode;
}) {
  // One membership load per rendered org. Keyed only by `accountId`, so the
  // always-mounted Tasks pane and whichever pane is active share a single
  // request; it also backs the creator names/avatars on rows below.
  const { data: memberRows } = trpc.member.list.useQuery({ accountId: group.accountId });
  const members = useMemo<SidebarMember[]>(
    () => (memberRows ?? []).map((m) => ({ userId: m.userId, name: m.name, image: m.image })),
    [memberRows],
  );
  const org = useMemo(() => ({ accountId: group.accountId, members }), [group.accountId, members]);
  const { openOrgSettings } = useSettingsModal();

  return (
    <SidebarOrgContext.Provider value={org}>
      <div className="pt-4 first:pt-0.5">
        {/* The org label opens the org settings modal (Projects / Members /
            Runtimes / Settings). The scope menu trigger sits at the row's right edge:
            it is state, not navigation, so it is always visible rather than
            hover-revealed. */}
        <div className="row-host flex items-center gap-1 px-3 pb-1">
          {/* Hover is the t2→t1 step alone. A fill is wrong here: the label
              takes `flex-1` so the chip can sit at the row's right edge, so any
              background stretches the full row width rather than hugging the
              few caps of the org name. */}
          <button
            type="button"
            onClick={() => {
              onNavigate?.();
              openOrgSettings(group.accountSlug);
            }}
            data-testid={`sidebar-org-settings-${group.accountSlug}`}
            className="sect min-w-0 flex-1 cursor-pointer truncate rounded-6 text-left outline-none transition-colors hover:text-[var(--t1)] focus-visible:[outline:var(--focus-ring)] focus-visible:outline-offset-1"
          >
            {group.accountSlug}
          </button>
          {scopeControl ? <OrgScopeMenu /> : null}
        </div>
        <div className="flex flex-col *:mt-3.5 [&>:first-child]:mt-0.5">{children}</div>
      </div>
    </SidebarOrgContext.Provider>
  );
}

/**
 * "Whose tasks am I looking at" for one org — the replacement for the old
 * per-project, hover-revealed Users toggle.
 *
 * On the org header because membership is per-account: one control per team
 * instead of one per project, and it can say WHO rather than just on/off.
 *
 * Renders nothing in a single-member org: with no one else to switch to, the
 * control is a no-op and repeating the only member's name adds no information.
 */
function OrgScopeMenu() {
  const { accountId, members } = useSidebarOrg();
  const viewerId = useSidebarViewer();
  const scope = useSidebarScope();
  const current = scope.scopeUserIdForAccount(accountId);
  if (members.length <= 1) return null;

  const currentLabel = sidebarScopeLabel(members, current);
  return (
    <div data-testid={`sidebar-scope-rail-${accountId}`} className="min-w-0 shrink-0">
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <button
              type="button"
              data-testid={`sidebar-scope-trigger-${accountId}`}
              aria-label={`Filter tasks by user: ${currentLabel}`}
              // `.sect`, like the org label it shares the row with: a filled
              // lowercase pill next to 11px caps read as a tag ON the org
              // rather than a filter OF it, and its fill made the control
              // heavier than the section it modifies. No background here —
              // hover is the t2→t1 step plus `--bubble`, matching the label.
              className="sect flex h-4 max-w-28 min-w-0 cursor-pointer items-center gap-0.5 rounded-6 px-1 outline-none transition-colors hover:bg-bubble hover:text-[var(--t1)] focus-visible:[outline:var(--focus-ring)] focus-visible:outline-offset-1"
            >
              <span className="truncate">{currentLabel}</span>
              <ChevronDown className="size-2.5 shrink-0" />
            </button>
          }
        />
        <DropdownMenuContent side="bottom" align="end" minWidth="11rem">
          <DropdownMenuItem
            data-testid={`sidebar-scope-option-everyone-${accountId}`}
            onClick={() => {
              scope.setScopeForAccount(accountId, null);
            }}
            className={cn("cursor-pointer", current === null && "sel")}
          >
            <span className="flex size-5 shrink-0 items-center justify-center">
              <Users className="size-4" />
            </span>
            <span className="min-w-0 flex-1 truncate">Everyone</span>
            {current === null ? <Check className="ml-auto size-4" /> : null}
          </DropdownMenuItem>
          {orderSidebarMembers(members, viewerId).map((member) => {
            const selected = current === member.userId;
            return (
              <DropdownMenuItem
                key={member.userId}
                data-testid={`sidebar-scope-option-${accountId}-${member.userId}`}
                onClick={() => {
                  scope.setScopeForAccount(accountId, member.userId);
                }}
                className={cn("cursor-pointer", selected && "sel")}
              >
                <UserAvatar name={member.name} image={member.image} className="size-5 shrink-0" />
                <span className="min-w-0 flex-1 truncate">
                  {member.userId === viewerId ? `${member.name} (you)` : member.name}
                </span>
                {selected ? <Check className="ml-auto size-4" /> : null}
              </DropdownMenuItem>
            );
          })}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

/** The project row + collapsible body, shared by EVERY mode-rail pane. One
 *  primitive so every pane is visually identical above its rows: the gutter
 *  chevron, the project name, and the actions (the pane's archive toggle,
 *  quick-create, settings). Panes differ only in the rows they pass as
 *  `children`.
 *
 *  The person filter used to live here as a hover-revealed Users toggle; it now
 *  sits on the org header (`OrgScopeMenu`), because membership is per-account
 *  and one control per team beats one per project.
 *
 *  Drag-to-reorder is Tasks-pane-only: `dnd` is simply absent elsewhere. */
function ProjectSection({
  projectId,
  slug,
  onNavigate,
  dnd,
  isDragging,
  createAction,
  archiveAction,
  nestedRouteTaskId,
  children,
}: {
  projectId: string;
  slug: string;
  onNavigate?: () => void;
  dnd?: DndItemProps;
  isDragging?: boolean;
  nestedRouteTaskId?: string | null;
  /** The task panes' archive toggle (`ArchiveToggle`), first of the actions. */
  archiveAction?: React.ReactNode;
  /**
   * Replaces the row's `+` for panes whose creation is not a task at all —
   * Docs makes a document. The `+` means "add one of what this pane lists", so
   * a pane that lists documents must not offer a control that makes a task and
   * files it somewhere you are not looking.
   */
  createAction?: React.ReactNode;
  children: React.ReactNode;
}) {
  const slugInfo = useProjectSlugs().get(projectId);
  const { projectPath } = useEntityUrls();
  const projectHref = slugInfo ? projectPath(slugInfo.accountSlug, slugInfo.projectSlug) : "#";
  const { openProjectSettings } = useSettingsModal();
  // One fold per project, shared by every pane and remembered in this browser.
  const [open, setOpen] = useSidebarFold(`project:${projectId}`, true);
  // Opening a task of a collapsed project expands it, or the open row would sit
  // inside a folded project. One-shot per task route and per mount, so a
  // collapse after it holds until the route changes or the pane remounts.
  // Leaving the project clears the guard: coming back to the same task (Back)
  // is a new arrival.
  const currentRoute = useCurrentTaskRoute();
  const routeTaskId =
    nestedRouteTaskId ?? (currentRoute?.projectId === projectId ? currentRoute.taskId : null);
  const revealedFor = useRef<string | null>(null);
  useEffect(() => {
    if (routeTaskId === null) {
      revealedFor.current = null;
      return;
    }
    if (revealedFor.current === routeTaskId) return;
    revealedFor.current = routeTaskId;
    setOpen(true);
  }, [routeTaskId, setOpen]);

  const settingsLink = (
    <button
      type="button"
      onClick={() => {
        onNavigate?.();
        openProjectSettings(projectId);
      }}
      className="iconbtn size-7"
      title="Project settings"
      data-testid={`sidebar-project-settings-${projectId}`}
    >
      <Settings className="size-4" />
      <span className="sr-only">Project settings</span>
    </button>
  );

  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <div
        className={cn(
          // No hover fill and no selected state: a project row is a
          // container/label, not a target (only its name links). The open
          // task's row carries selection. `.proj-row` reveals the gutter
          // chevron and the archive toggle on hover or keyboard focus.
          // 32px, a step under the 36px task rows: the header labels the list
          // rather than being one more entry in it. `pl-3` starts the name on
          // the task rows' status-dot axis.
          "proj-row relative flex h-8 w-full min-w-0 items-center gap-1.5 rounded-8 pr-2 pl-3",
          isDragging && "opacity-50",
          // The row itself is the drag source: a long press lifts it on touch,
          // a small move lifts it with a mouse. A separate grip would be one
          // more thing to aim at for reach the row already has, and it could
          // not be aimed at with a finger anyway.
          dnd && "cursor-grab active:cursor-grabbing",
        )}
        {...dnd}
      >
        {/* The chevron hangs in the gutter left of the row, revealed with the
            row's hover or focus (and always shown on touch, `.reveal`), so the
            resting pane is names and rows only. */}
        <CollapsibleTrigger
          type="button"
          className="reveal iconbtn absolute top-1/2 -left-2 h-5 w-4 -translate-y-1/2 rounded text-t3 hover:text-t1 [&[data-panel-open]>svg]:rotate-90"
          title={`Toggle tasks for ${slug}`}
          data-testid={`sidebar-project-toggle-${projectId}`}
        >
          <ChevronRight className="size-3 transition-transform motion-reduce:transition-none" />
          <span className="sr-only">Toggle tasks for {slug}</span>
        </CollapsibleTrigger>
        <Link
          href={projectHref}
          onClick={onNavigate}
          // The row owns the gesture; a browser would otherwise start its own
          // link drag on top of it.
          draggable={false}
          data-testid={`sidebar-project-link-${projectId}`}
          // Sans at the rows' 14px, weighted 600 like the other section
          // headers (`.shead-sub`): weight is what sets the project over its
          // task titles. Reserve the optically smaller mono face for
          // identifiers such as task numbers, dependencies and branch names.
          className="min-w-0 flex-1 truncate rounded-6 text-sm font-semibold tracking-[-0.005em] text-t1 outline-none focus-visible:[outline:var(--focus-ring)] focus-visible:outline-offset-1"
        >
          {slug}
        </Link>
        <div
          data-testid={`sidebar-row-actions-${projectId}`}
          className="row-actions flex items-center gap-0.5"
        >
          {archiveAction}
          {/* Always visible: the project row is the only place that reaches
              project creation and settings, so neither hides behind hover. */}
          {createAction ?? <QuickCreatePopover projectId={projectId} onNavigate={onNavigate} />}
          {settingsLink}
        </div>
      </div>
      <CollapsibleContent>
        <div className="flex flex-col">{children}</div>
      </CollapsibleContent>
    </Collapsible>
  );
}

// ---------------------------------------------------------------------------
// Archive toggle (shared by every task pane)
// ---------------------------------------------------------------------------

/**
 * The project header's archive toggle, shared by every task pane. Pressed, it
 * turns the project's list into its archive: the live rows and drafts give way
 * to the done rows, newest first. Other projects are unaffected.
 *
 * `count` is what the archive will list under the current person scope. The
 * button only exists while there is something to show, while it is on (so it
 * can be turned off), or while a row of this project is carried: in the Tasks
 * pane it is where a dragged row goes to be archived, so it shows for the
 * length of the drag even before the project's first archived task.
 *
 * Off, it is revealed with the row's hover or focus; on, it stays lit.
 */
function ArchiveToggle({
  testId,
  on,
  onToggle,
  count,
  dragging = false,
  dnd,
  isDropTarget = false,
}: {
  testId: string;
  on: boolean;
  onToggle: () => void;
  count: number;
  /** A row of this project is being carried. */
  dragging?: boolean;
  /** Makes the button the Tasks pane's archive drop zone. */
  dnd?: PointerDragZoneProps;
  /** A carried row is over the button right now. */
  isDropTarget?: boolean;
}) {
  if (count === 0 && !on && !dragging) return null;
  const label = `Archive (${String(count)} done)`;
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-pressed={on}
      aria-label={label}
      title={label}
      data-testid={testId}
      {...dnd}
      className={cn(
        "iconbtn flex h-7 items-center gap-1 px-[7px] text-12 tabular-nums",
        !on && !dragging && "reveal",
        on && "bg-sel text-t1",
        isDropTarget && "dnd-group-drop text-t1",
      )}
    >
      <Archive className="size-3.5 shrink-0" />
      {count > 0 ? count : null}
    </button>
  );
}

// ---------------------------------------------------------------------------
// Project nav block
// ---------------------------------------------------------------------------

/** Use the same descendant selector for desktop rows and dashboard ordering. */
export function SidebarTaskDescendants({
  root,
  input,
  pool,
  currentTaskId,
  highlight,
  onNavigate,
  isUnseen,
}: {
  root: TaskItem;
  input: SidebarDescendantInput;
  pool: ReadonlyMap<string, TaskItem>;
  currentTaskId: string | null;
  highlight?: RelatedHighlight;
  onNavigate?: () => void;
  isUnseen?: (task: TaskItem) => boolean;
}) {
  return selectSidebarDescendants(root, input).map(({ task, depth }) => (
    <TaskRow
      key={task.id}
      projectId={task.projectId}
      task={task}
      pool={pool}
      isActive={currentTaskId === task.id}
      highlight={highlight}
      onNavigate={onNavigate}
      variant="goal-child"
      depth={depth}
      dim={task.id === input.tree.pinned?.childTaskId}
      unseen={isUnseen?.(task)}
    />
  ));
}

/** Regular, goal and collab drafts move to another project; Manager tasks stay. */
const MOVE_KIND_LABELS: Record<TaskMoveKind, string> = {
  regular: "regular",
  goal: "goal",
  collab: "collab",
};

function isTrpcConflict(error: Error): boolean {
  return (
    error instanceof TRPCClientError &&
    (error as TRPCClientError<AppRouter>).data?.code === "CONFLICT"
  );
}

function isMovableKind(kind: TaskItem["kind"]): boolean {
  return kind === "regular" || kind === "goal" || kind === "collab";
}

export function ProjectNavBlock({
  projectId,
  slug,
  onNavigate,
  mode,
  dnd,
  isDragging,
  onSources,
}: {
  projectId: string;
  slug: string;
  onNavigate?: () => void;
  mode: SidebarMode;
  dnd?: DndItemProps;
  isDragging?: boolean;
  onSources: (projectId: string, summary: SourceSummary) => void;
}) {
  // Pane data — person scope, task.list, goal backlog, Up next, labels and
  // in-flight fold-ins, grouped as rendered — is shared with the home
  // dashboard (`useSidebarTaskView`).
  const view = useSidebarTaskView(projectId);
  const {
    scopeUserId,
    taskTree,
    pinPending,
    allTasks,
    isFetching,
    activeTaskIds,
    currentTaskId,
    routedTask,
    paneTasks,
    rowsPending,
    visibleTasks,
    contextParent,
    labels,
    labelIds,
    groups,
    navigationExcluded,
    pendingFoldIns,
  } = view;
  const routeRootId = sidebarTreeRootId(taskTree, currentTaskId);
  // A closed same-project parent is never a pane root: it is the route
  // context row this pane draws.
  const routeRoot =
    allTasks?.find((task) => task.id === routeRootId) ??
    (contextParent?.id === routeRootId ? contextParent : undefined);
  // Archive view — off by default and for each new archive session; on, the
  // project lists its done rows in place of its live ones. The count is always
  // fetched (cheap `task.countDone`); the done rows (`task.listDone`) are only
  // fetched once the archive is on, so a project with a long archive doesn't
  // pay for it on every mount.
  const {
    open: doneOpen,
    toggle: toggleDone,
    decide: decideDone,
    carry: carryDone,
  } = useSidebarArchiveView(`done:tasks:${projectId}`);
  const taskHref = useTaskHref();
  const [highlight] = useState(createRelatedHighlight);

  const { data: sourceData } = trpc.task.sidebarSources.useQuery({ projectId });
  // A related task that is archived is only in `listDone`. Loading it keeps
  // the row tooltips' chains local instead of asking the server per hover.
  const needsArchivedRelations = (allTasks ?? []).some(
    (task) =>
      (task.kind === "regular" || task.kind === "goal") &&
      task.relatedTaskId != null &&
      !activeTaskIds.has(task.relatedTaskId),
  );
  // Archive population matches User source and creator scope.
  const { data: doneCount } = trpc.task.countDone.useQuery({
    projectId,
    kinds: TASKS_PANE_KINDS,
    participantUserId: scopeUserId ?? undefined,
    tasksPaneOnly: true,
  });
  const { data: doneTasksRaw, isPending: doneTasksPending } = useNormalizedTaskListDone(
    { projectId, kinds: TASKS_PANE_KINDS, tasksPaneOnly: true },
    { enabled: doneOpen || needsArchivedRelations },
  );
  const doneTasks = useMemo(() => doneTasksRaw ?? [], [doneTasksRaw]);
  // `listDone` is unscoped (see its server doc) so `taskById` below can resolve
  // related tasks through rows the scope hides; the RENDERED archive is scoped
  // here, matching `doneCount.scoped`.
  const visibleDoneTasks = useMemo(
    () => filterTasksByParticipant(doneTasks, scopeUserId),
    [doneTasks, scopeUserId],
  );

  // The rail's tab dots: this project's share of each source's most urgent
  // viewer-scoped row mark. Recomputed every render so clock-driven marks
  // (CI dwell, provider retry) move when `useRedrawAt` fires; the effect below
  // republishes only when the serialized marks change.
  const viewerId = useSidebarViewer();
  useRedrawAt((allTasks ?? []).flatMap((task) => taskStateClockDeadlines(task)));
  const tabMarksKey = JSON.stringify(allTasks ? sourceTabMarks(allTasks, taskTree, viewerId) : {});
  useEffect(() => {
    if (!allTasks || !sourceData) return;
    onSources(projectId, {
      sources: [...new Set([...sourceData.sources, ...allTasks.map((task) => task.source)])],
      marks: JSON.parse(tabMarksKey) as SourceSummary["marks"],
      nestedRoute:
        currentTaskId && routeRoot
          ? {
              taskId: currentTaskId,
              rootId: routeRoot.id,
              source: sidebarRootPane(routeRoot),
              projectId: routeRoot.projectId,
              participantUserIds: routeRoot.participantUserIds,
            }
          : null,
    });
  }, [allTasks, sourceData, onSources, projectId, currentTaskId, routeRoot, tabMarksKey]);

  // Built from the flat load PLUS the (lazily loaded) done rows, so a row
  // tooltip's related chain resolves whether an ancestor is active or done.
  const taskById = useMemo(
    () => new Map([...sidebarTaskPool([], doneTasks, undefined, undefined), ...view.taskById]),
    [doneTasks, view.taskById],
  );

  // The routed row decides the archive whenever its decision changes within
  // the archive session (`decideArchive`): an archived task this pane lists
  // turns it on, a row drawn in the live list (its root, for a nested route)
  // turns it off. Only once the list has settled, with the Tasks pane selected
  // and the tree's pin resolved: a cold closed-child deep link belongs under
  // its parent, even when no archive rows are loaded.
  const archiveDecision =
    allTasks && !isFetching && mode === "user" && !pinPending
      ? archiveDecisionValue(
          archiveRouteDecision({
            routed: routedTask,
            nestedRootId: routeRootId,
            liveRowIds: new Set([
              ...paneTasks.map((task) => task.id),
              ...(contextParent ? [contextParent.id] : []),
            ]),
            inArchive: (task) =>
              task.projectId === projectId &&
              task.source === "user" &&
              task.goalTaskId == null &&
              (TASKS_PANE_KINDS as string[]).includes(task.kind),
          }),
        )
      : null;
  useEffect(() => {
    if (archiveDecision !== null) decideDone(archiveDecision);
  }, [archiveDecision, decideDone]);

  // Up next membership writes and label folds are per user.
  const utils = trpc.useUtils();
  const queryClient = useQueryClient();
  const groupFolds = useSidebarGroupFolds(projectId);
  // Seen rows are per project, and a linked collab child drawn in this pane
  // lives in another one: its row is in its own project's list, the key
  // `useMarkTaskSeen` writes. So read the list of every project this pane's
  // rows come from — its own tasks and their tree descendants, never the whole
  // cross-project tree. Each key is shared with that project's own pane.
  const seenProjectKey = [
    ...new Set([projectId, ...[...view.taskById.values()].map((task) => task.projectId)]),
  ]
    .sort()
    .join("\n");
  const seenProjectIds = useMemo(() => seenProjectKey.split("\n"), [seenProjectKey]);
  const seenByProject: ReadonlyMap<string, ReadonlyMap<string, number>> = trpc.useQueries(
    (t) => seenProjectIds.map((id) => t.taskSeen.list({ projectId: id })),
    {
      combine: (results) =>
        new Map(
          results.flatMap((result, i) => {
            const id = seenProjectIds[i];
            return result.data && id !== undefined
              ? [[id, new Map(result.data.map((row) => [row.taskId, row.seenSeq]))] as const]
              : [];
          }),
        ),
    },
  );
  const pendingOwnTextSaves = usePendingOwnTextSaves();
  // Bold only once the task's project's seen rows are in: before that every
  // draft would flash unseen. A draft with the viewer's own text save in flight
  // is theirs to have seen, even after its new `textSeq` frame beats the save
  // response.
  const isUnseen = (task: TaskItem) => {
    const seen = seenByProject.get(task.projectId);
    return (
      seen !== undefined &&
      !pendingOwnTextSaves.has(task.id) &&
      isDraftUnseen(task, seen.get(task.id))
    );
  };

  // Every membership write updates `upNext.list` at once and refetches on
  // settle. The per-query IndexedDB persister writes around FETCHES, not
  // around `setData`, so the refetch is also what makes the change survive a
  // reload.
  const patchUpNext = async (update: (ids: string[]) => string[]) => {
    await utils.upNext.list.cancel({ projectId });
    const previous = utils.upNext.list.getData({ projectId });
    utils.upNext.list.setData({ projectId }, (data) =>
      data ? { taskIds: update(data.taskIds) } : data,
    );
    return { previous };
  };
  const membershipCallbacks = {
    onError: (
      error: { message: string },
      _variables: { taskId: string },
      context: { previous: { taskIds: string[] } | undefined } | undefined,
    ) => {
      utils.upNext.list.setData({ projectId }, context?.previous);
      toast.error(error.message);
    },
    onSettled: async () => {
      await utils.upNext.list.invalidate({ projectId });
    },
  };
  const addUpNext = trpc.upNext.add.useMutation({
    onMutate: (variables) =>
      patchUpNext((ids) => (ids.includes(variables.taskId) ? ids : [...ids, variables.taskId])),
    ...membershipCallbacks,
  });
  const removeUpNext = trpc.upNext.remove.useMutation({
    onMutate: (variables) => patchUpNext((ids) => ids.filter((id) => id !== variables.taskId)),
    ...membershipCallbacks,
  });
  // The label lands with the task's card frame; only the Up next half is
  // written ahead of the server.
  const setLabel = trpc.task.setLabel.useMutation({
    onMutate: (variables) =>
      patchUpNext((ids) =>
        variables.leaveUpNext ? ids.filter((id) => id !== variables.taskId) : ids,
      ),
    ...membershipCallbacks,
  });
  // Archiving from the pane: the same `abandoned` close the task page's Archive
  // button writes — "done ≡ archived", there is no separate archive bucket.
  // Every row it can reach is a task that never started (a drag source is
  // always one, and the × is drawn on nothing else), and `abandon` is offered
  // in every phase but `closed`. The server re-derives that anyway, so a task
  // that started between the hover and the click answers CONFLICT instead of
  // losing its run.
  //
  // Archiving the OPEN task moves to the closest task left (`pickArchiveNeighbor`)
  // on the press, before the server answers. A row stays in the groups until the
  // `task.list` refetch drops it, so every archive in flight sits in
  // the shared `usePendingArchives` set (the setup view's Archive holds there
  // too) and is never a navigation target: archiving A and then B
  // before A's response lands must not open A.
  //
  // A CONFLICT means the row showed a task the server has already moved on
  // (closed elsewhere, or started): the toast says why, and the task's entity
  // and this project's lists are read again so the row shows what is true.
  const pendingArchives = usePendingArchives();
  const { healTaskEntity } = useApplyTaskEntityFrame();
  const refreshProjectTaskLists = () =>
    Promise.all([
      utils.task.list.invalidate({ projectId }),
      utils.task.countDone.invalidate({ projectId }),
      utils.task.listDone.invalidate({ projectId }),
    ]);
  const archiveTaskMut = trpc.task.updateStatus.useMutation({
    onSuccess: async (_data, variables) => {
      await refreshProjectTaskLists();
      pendingArchives.settle(variables.id);
    },
    onError: (error, variables) => {
      pendingArchives.settle(variables.id);
      toast.error(error.message);
      if (error.data?.code === "CONFLICT") {
        void Promise.allSettled([
          healTaskEntity({ projectId, taskId: variables.id }),
          refreshProjectTaskLists(),
        ]);
      }
    },
  });
  const navigateTask = useTaskNavigate();
  const urls = useEntityUrls();
  const projectSlugs = useProjectSlugs();
  const slugInfo = projectSlugs.get(projectId);
  const archiveTask = (taskId: string, leaveUpNext: boolean) => {
    if (taskId === currentTaskId && slugInfo) {
      navigateTask(archiveTargetHref(urls, slugInfo, groups, labelIds, taskId, navigationExcluded));
    }
    pendingArchives.hold(taskId);
    archiveTaskMut.mutate({
      projectId,
      id: taskId,
      // One command per press. Nothing retries this call, so there is no
      // second attempt for an identity to keep stable across; a replay of
      // this one is what the id is for.
      commandId: crypto.randomUUID(),
      action: { kind: "abandon", ownerKind: "task", ownerId: null },
    });
    if (leaveUpNext) removeUpNext.mutate({ projectId, taskId });
  };

  // Fold in: one durable chat command to the parent. The server closes the
  // follow-up in the same commit, so there is no separate archive call. The
  // empty draft snapshot keeps the parent composer's unsent text untouched when
  // the command settles or is refused.
  const submitCommand = useSubmitCommand();
  const foldIn = (task: TaskItem, parent: TaskItem) => {
    if (!slugInfo) return;
    if (task.id === currentTaskId) {
      navigateTask(
        archiveTargetHref(urls, slugInfo, groups, labelIds, task.id, navigationExcluded),
      );
    }
    const text = foldInMessage(
      slugInfo.projectSlug,
      task.number,
      stripMarkdownToPlainText(
        task.title.length > 0 ? task.title : (task.briefExcerpt ?? "Untitled"),
      ),
    );
    const failed = (description?: string) => {
      toast.error("Could not fold in", { description });
    };
    submitCommand({
      kind: "sendCoordinatorInput",
      projectId,
      taskId: parent.id,
      ownerRef: parent.id,
      surface: "chat",
      label: text,
      draft: { values: { text: "", documentRefs: [] } },
      input: {
        projectId,
        taskId: parent.id,
        text,
        commandId: crypto.randomUUID(),
        foldInTaskId: task.id,
      },
    }).then(
      (result) => {
        if (!result.ok) failed(result.error);
      },
      (error: Error) => {
        failed(error.message);
      },
    );
  };

  // Moving to another project creates a fresh setup task there with the
  // destination's default workflow (`pickMoveWorkflow`), then cancels this one
  // with the setup-only abandon, so a run someone started meanwhile is never
  // stopped. The text travels; label, Up next, related task and base branch
  // stay behind.
  const noteTaskSeen = useNoteTaskSeen();
  const awaitOwnTextSaves = useAwaitOwnTextSaves();
  const createQuickMut = trpc.task.createQuick.useMutation();
  const updateMut = trpc.task.update.useMutation();
  const setupCancelMut = trpc.task.updateStatus.useMutation();
  const cancelSetupTask = (
    targetProjectId: string,
    id: string,
    expectedSource?: {
      kind: string;
      workflowId: string | null;
      deliveryCode: TaskDeliveryCode;
      textSeq: number;
      requirePlanApproval: boolean;
    },
  ) =>
    setupCancelMut.mutateAsync({
      projectId: targetProjectId,
      id,
      commandId: crypto.randomUUID(),
      action: { kind: "abandon", ownerKind: "task", ownerId: null },
      expectedPhase: "setup",
      ...(expectedSource ? { expectedSource } : {}),
    });
  const moveTask = async (taskId: string, destinationProjectId: string, leaveUpNext: boolean) => {
    // A second drop of the same row while its move is in flight does nothing.
    if (!beginTaskMove(taskId)) return;
    pendingArchives.hold(taskId);
    // The page the user was on, when it is the source; the move follows the
    // copy only from that same page. Read from the location, since this block
    // can unmount (the mobile drawer) before the move finishes.
    const sourcePage = taskId === currentTaskId ? window.location.pathname : null;
    try {
      await moveHeldTask(taskId, destinationProjectId, leaveUpNext, sourcePage);
    } finally {
      endTaskMove(taskId);
      pendingArchives.settle(taskId);
      await Promise.all([
        utils.task.list.invalidate({ projectId }),
        utils.task.countDone.invalidate({ projectId }),
        utils.task.listDone.invalidate({ projectId }),
      ]);
    }
  };
  const moveHeldTask = async (
    taskId: string,
    destinationProjectId: string,
    leaveUpNext: boolean,
    sourcePage: string | null,
  ) => {
    const destination = projectSlugs.get(destinationProjectId);
    const destinationName = destination?.projectSlug ?? "the other project";
    const failed = (description: string) => {
      toast.error("Could not move task", { description });
    };
    if (!(await awaitOwnTextSaves(taskId))) {
      failed("Your edit to it was not saved; fix or undo it first");
      return;
    }
    let source;
    try {
      source = await utils.task.get.fetch({ projectId, id: taskId }, { staleTime: 0 });
    } catch (error) {
      failed((error as Error).message);
      return;
    }
    if (!moveSourceEligible(source)) {
      failed(source ? "It already started" : "Task not found");
      return;
    }
    if (isProviderConversation(source)) {
      failed("It is a conversation bound to its channel");
      return;
    }
    const text = moveCreatePlan(source);
    if (text === "empty") {
      failed("It has no text yet");
      return;
    }
    if (text === "inexact") {
      failed("Its text has a non-breaking space that would not be copied exactly");
      return;
    }
    let moved;
    try {
      moved = await readMoveDestination(
        utils,
        queryClient,
        destinationProjectId,
        async ({ workflows, destinationProject }) => {
          const pick = pickMoveWorkflow({
            sourceKind: source.kind,
            sourceDeliveryCode: source.deliveryCode,
            destinationHasRepo: destinationProject.repoUrl !== null,
            destinationCodeReady: canCreateCodeDeliverable(destinationProject),
            workflows,
          });
          if ("refused" in pick) {
            failed(
              pick.refused === "no_workflow"
                ? `${destinationName} has no workflow`
                : `${destinationName} has no workflow this task can use`,
            );
            return;
          }
          const { choice } = pick;
          // Code on a repository whose connection is not ready stays Code and is
          // refused with the connection problem.
          const connectionBlocked =
            choice.deliverable === "code" ? codeDeliverableBlockedReason(destinationProject) : null;
          if (connectionBlocked) {
            failed(connectionBlocked);
            return;
          }

          const created = await createQuickMut.mutateAsync({
            projectId: destinationProjectId,
            brief: text.seedBrief,
            workflowId: choice.workflowId,
            // Exact: a destination workflow whose kind changed since it was read
            // refuses the copy instead of landing as another kind.
            kind: choice.kind,
            deliverable: choice.deliverable,
            requirePlanApproval: moveRequirePlanApproval(
              source.kind,
              choice.kind,
              source.requirePlanApproval,
            ),
          });
          return { choice, created };
        },
      );
    } catch (error) {
      failed((error as Error).message);
      return;
    }
    if (!moved) return;
    const { choice, created } = moved;
    noteTaskSeen(destinationProjectId, created);
    try {
      if (text.update) {
        const updated = await updateMut.mutateAsync({
          projectId: destinationProjectId,
          taskId: created.id,
          ...text.update,
        });
        if (updated.seenSeq !== null) {
          noteTaskSeen(destinationProjectId, { id: created.id, seenSeq: updated.seenSeq });
        }
      }
    } catch (error) {
      // A setup-only abandon cancels the partial destination draft; it is
      // refused when that draft has started.
      try {
        await cancelSetupTask(destinationProjectId, created.id);
        failed((error as Error).message);
      } catch {
        failed(
          `Its partial copy #${String(created.number)} in ${destinationName} may remain; check it`,
        );
      }
      return;
    } finally {
      await Promise.all([
        utils.task.list.invalidate({ projectId: destinationProjectId }),
        utils.task.countDone.invalidate({ projectId: destinationProjectId }),
        utils.task.listDone.invalidate({ projectId: destinationProjectId }),
      ]);
    }

    try {
      // The source is abandoned only if nothing the copy took changed since it was read.
      await cancelSetupTask(projectId, taskId, {
        kind: source.kind,
        workflowId: source.workflowId,
        deliveryCode: source.deliveryCode,
        textSeq: source.textSeq,
        requirePlanApproval: source.requirePlanApproval,
      });
    } catch (error) {
      if (isTrpcConflict(error as Error)) {
        try {
          await cancelSetupTask(destinationProjectId, created.id);
          failed("It changed during the move");
        } catch {
          failed(
            `Its partial copy #${String(created.number)} in ${destinationName} may remain; check it`,
          );
        }
        return;
      }
      toast.error(
        `Task #${String(source.number)} was copied to ${destinationName} but could not be cancelled`,
        { description: (error as Error).message },
      );
      return;
    }
    if (choice.kind !== source.kind) {
      toast.success(`Moved to ${destinationName} as a ${MOVE_KIND_LABELS[choice.kind]} task`);
    }
    if (leaveUpNext) removeUpNext.mutate({ projectId, taskId });
    // Follow the task only from the page the drop left: a navigation made while
    // the move ran wins.
    if (sourcePage !== null && window.location.pathname === sourcePage && destination) {
      navigateTask(urls.taskPath(destination.accountSlug, destination.projectSlug, created.number));
    }
  };

  const onDrop = (drop: TaskPaneDrop) => {
    switch (drop.kind) {
      case "add_up_next":
        addUpNext.mutate({ projectId, taskId: drop.taskId });
        return;
      case "set_label":
        setLabel.mutate({
          projectId,
          taskId: drop.taskId,
          labelId: drop.labelId,
          leaveUpNext: drop.leaveUpNext,
        });
        return;
      case "archive":
        archiveTask(drop.taskId, drop.leaveUpNext);
        return;
      case "move_project":
        void moveTask(drop.taskId, drop.projectId, drop.leaveUpNext);
        return;
    }
  };
  const sourceOf = (id: string): TaskPaneDragSource | undefined => {
    if (isTaskMoving(id)) return undefined;
    const inUpNext = groups.upNext.find((row) => row.task.id === id);
    if (inUpNext) {
      return inUpNext.manual
        ? { id, inUpNext: true, labelId: null, movable: isMovableKind(inUpNext.task.kind) }
        : undefined;
    }
    const task = visibleTasks.find((candidate) => candidate.id === id);
    if (!task) return undefined;
    const labelId = task.labelId != null && labelIds.includes(task.labelId) ? task.labelId : null;
    return { id, inUpNext: false, labelId, movable: isMovableKind(task.kind) };
  };
  const paneDnd = useTaskPaneDnd({
    projectId,
    // Membership must be known before a row can say where it came from.
    enabled: view.upNextLoaded,
    sourceOf,
    onDrop,
  });
  const rowDragging = paneDnd.draggingId !== null;
  const isMoveTarget = useTaskPaneMoveTarget(projectId);
  const isTarget = (target: TaskPaneTarget) =>
    rowDragging && sameTaskPaneTarget(paneDnd.target, target);
  // The dashed area stands in for an EMPTY Up next. It is the one thing a drag
  // may grow; every other group only lights up.
  const dropAreaOpen = rowDragging && groups.upNext.length === 0;

  const rowFor = (
    task: TaskItem,
    options: { group?: TaskPaneZone; draft: boolean; leaveUpNext: boolean },
  ) => (
    <Fragment key={task.id}>
      <TaskRow
        projectId={projectId}
        task={task}
        pool={taskById}
        isActive={currentTaskId === task.id}
        highlight={highlight}
        onNavigate={onNavigate}
        variant={options.draft ? "draft" : "row"}
        unseen={isUnseen(task)}
        onQuickArchive={() => {
          archiveTask(task.id, options.leaveUpNext);
        }}
        dnd={
          options.group && view.upNextLoaded ? paneDnd.rowProps(task.id, options.group) : undefined
        }
      />
      <SidebarTaskDescendants
        root={task}
        input={{ scopeUserId, tree: taskTree }}
        pool={taskById}
        currentTaskId={currentTaskId}
        highlight={highlight}
        onNavigate={onNavigate}
        isUnseen={isUnseen}
      />
    </Fragment>
  );

  const upNextTarget: TaskPaneTarget = { kind: "upnext" };
  const unlabeledTarget: TaskPaneTarget = { kind: "unlabeled" };
  const archiveTarget: TaskPaneTarget = { kind: "archive" };

  return (
    // The whole block, header included and folded or not, is where a row from
    // another project lands.
    <div
      data-testid={`sidebar-project-drop-${projectId}`}
      data-drop-target={isMoveTarget ? "" : undefined}
      className={cn(isMoveTarget && "dnd-group-drop")}
      {...paneDnd.zoneProps({ kind: "block" })}
    >
      <ProjectSection
        projectId={projectId}
        slug={slug}
        onNavigate={onNavigate}
        nestedRouteTaskId={routeRoot ? currentTaskId : null}
        dnd={dnd}
        isDragging={isDragging}
        archiveAction={
          // Also where a dragged row goes to be archived: the archive is the
          // group it would join, so this is the one place in the pane that can
          // mean "close this" without inventing a control for it.
          <ArchiveToggle
            testId={`sidebar-done-toggle-${projectId}`}
            on={doneOpen}
            onToggle={toggleDone}
            count={doneCount?.scoped ?? 0}
            dragging={rowDragging}
            dnd={paneDnd.zoneProps(archiveTarget)}
            isDropTarget={isTarget(archiveTarget)}
          />
        }
      >
        {doneOpen ? (
          <div data-testid={`sidebar-done-list-${projectId}`} className="flex flex-col">
            {doneTasksPending ? (
              <SidebarTaskRowsSkeleton />
            ) : visibleDoneTasks.length === 0 ? (
              <div className="py-1 pr-2 pl-7 text-13 text-t3">Nothing done yet</div>
            ) : (
              visibleDoneTasks.map((task) => (
                <TaskRow
                  key={task.id}
                  projectId={projectId}
                  task={task}
                  pool={taskById}
                  isActive={currentTaskId === task.id && task.id !== taskTree.pinned?.childTaskId}
                  highlight={highlight}
                  onNavigate={() => {
                    carryDone(taskHref(projectId, task.number));
                    onNavigate?.();
                  }}
                />
              ))
            )}
          </div>
        ) : (
          <>
            {rowsPending ? <SidebarTaskRowsSkeleton /> : null}
            <div
              data-testid={`sidebar-upnext-group-${projectId}`}
              {...paneDnd.zoneProps(upNextTarget)}
              className={cn(
                "flex flex-col",
                groups.upNext.length > 0 && isTarget(upNextTarget) && "dnd-group-drop",
              )}
            >
              <div
                aria-hidden={!dropAreaOpen}
                inert={!dropAreaOpen}
                className={cn(
                  "grid transition-[grid-template-rows,opacity] duration-200 motion-reduce:transition-none",
                  dropAreaOpen ? "grid-rows-[1fr] opacity-100" : "grid-rows-[0fr] opacity-0",
                )}
              >
                <div className="min-h-0 overflow-hidden">
                  <div
                    data-testid={`sidebar-upnext-drop-${projectId}`}
                    className={cn(
                      "upnext-drop relative my-1 min-h-9",
                      isTarget(upNextTarget) && "bg-bubble",
                    )}
                  >
                    <span className="upnext-drop-label sect">Up next</span>
                  </div>
                </div>
              </div>
              {/* Auto rows are derived from task state, so there is nothing to pick
              up; a drop on one still lands in the group around it. */}
              {groups.upNext.map(({ task, manual }) => (
                <Fragment key={task.id}>
                  {rowFor(task, {
                    group: manual ? upNextTarget : undefined,
                    draft: false,
                    leaveUpNext: manual,
                  })}
                  {(groups.followUps.get(task.id) ?? [])
                    .filter((followUp) => !pendingFoldIns.has(followUp.id))
                    .map((followUp) => (
                      <TaskRow
                        key={followUp.id}
                        projectId={projectId}
                        task={followUp}
                        pool={taskById}
                        isActive={currentTaskId === followUp.id}
                        highlight={highlight}
                        onNavigate={onNavigate}
                        variant="nested"
                        unseen={isUnseen(followUp)}
                        parentNumber={task.number}
                        onQuickArchive={() => {
                          archiveTask(followUp.id, false);
                        }}
                        onFoldIn={() => {
                          foldIn(followUp, task);
                        }}
                      />
                    ))}
                </Fragment>
              ))}
            </div>
            {/* The plain rule splits Up next from the unlabeled drafts. With no
            unlabeled drafts the first label's divider does that job. */}
            {groups.upNext.length > 0 && groups.unlabeled.length > 0 ? (
              <div
                data-testid={`sidebar-upnext-divider-${projectId}`}
                className="upnext-div"
                aria-hidden
              />
            ) : null}
            {groups.unlabeled.length > 0 ? (
              <div
                data-testid={`sidebar-unlabeled-group-${projectId}`}
                {...paneDnd.zoneProps(unlabeledTarget)}
                className={cn("flex flex-col", isTarget(unlabeledTarget) && "dnd-group-drop")}
              >
                {groups.unlabeled.map((task) =>
                  rowFor(task, { group: unlabeledTarget, draft: true, leaveUpNext: false }),
                )}
              </div>
            ) : null}
            {(labels ?? []).map((label) => {
              const rows = groups.byLabel.get(label.id) ?? [];
              // A label with nothing in the person scope takes no space.
              if (rows.length === 0) return null;
              const target: TaskPaneTarget = { kind: "label", labelId: label.id };
              const foldKey = labelFoldKey(label.id);
              const open = groupFolds.isOpen(foldKey);
              const divider = (
                <LabelDivider
                  name={label.name}
                  count={rows.length}
                  open={open}
                  testId={`sidebar-label-divider-${label.id}`}
                  onToggle={() => {
                    groupFolds.setOpen(foldKey, !open);
                  }}
                  dnd={open ? undefined : paneDnd.zoneProps(target)}
                  isDropTarget={!open && isTarget(target)}
                />
              );
              if (!open) return <div key={label.id}>{divider}</div>;
              return (
                <div
                  key={label.id}
                  data-testid={`sidebar-label-group-${label.id}`}
                  {...paneDnd.zoneProps(target)}
                  className={cn("flex flex-col", isTarget(target) && "dnd-group-drop")}
                >
                  {divider}
                  {rows.map((task) =>
                    rowFor(task, { group: target, draft: true, leaveUpNext: false }),
                  )}
                </div>
              );
            })}
            {contextParent ? rowFor(contextParent, { draft: false, leaveUpNext: false }) : null}
            {!rowsPending && paneTasks.length === 0 && !contextParent ? (
              /* Artifact `.panes .empty { padding: 4px 8px 4px 28px }` — the 28px
                 indent clears the status-dot column so the text lines up with
                 task titles. */
              <div className="py-1 pr-2 pl-7 text-13 text-t3">No tasks yet</div>
            ) : null}
          </>
        )}
      </ProjectSection>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Per-org project list with drag-and-drop reordering
// ---------------------------------------------------------------------------

function ProjectGroupMenu({
  group,
  onNavigate,
  mode,
  onSources,
}: {
  group: OrgGroup;
  onNavigate?: () => void;
  mode: SidebarMode;
  onSources: (projectId: string, summary: SourceSummary) => void;
}) {
  const utils = trpc.useUtils();
  const reorderMut = trpc.project.reorder.useMutation({
    onSuccess: async () => {
      await utils.project.list.invalidate();
    },
    onError: async (e) => {
      toast.error(e.message);
      await utils.project.list.invalidate();
    },
  });

  const { order, getItemProps, draggingId } = useDndReorder({
    items: group.projects,
    getId: (p) => p.id,
    onReorder: (orderedIds) => {
      reorderMut.mutate({ accountId: group.accountId, orderedIds });
    },
  });

  const byId = useMemo(() => new Map(group.projects.map((p) => [p.id, p])), [group.projects]);
  const ordered = order.map((id) => byId.get(id)).filter((p): p is ProjectRow => p != null);
  const dndEnabled = group.projects.length > 1;

  // A fragment: every project block is a direct child of `OrgSection`'s list,
  // which spaces them.
  return (
    <>
      {ordered.map((p) => (
        <ProjectNavBlock
          key={p.id}
          projectId={p.id}
          slug={p.slug}
          onNavigate={onNavigate}
          mode={mode}
          dnd={dndEnabled ? getItemProps(p.id) : undefined}
          isDragging={draggingId === p.id}
          onSources={onSources}
        />
      ))}
    </>
  );
}

// ---------------------------------------------------------------------------
// Shared person scope + org membership
// ---------------------------------------------------------------------------

/** One org's members, as the sidebar needs them: enough to draw an avatar and
 *  name a creator. */
export interface SidebarMember {
  userId: string;
  name: string;
  image: string | null;
}

/** Compact org-header label for the active person scope. Avatars and the
 * fuller identity treatment belong in the dropdown, not in the 11px label
 * line itself. */
export function sidebarScopeLabel(
  members: readonly SidebarMember[],
  scopeUserId: string | null,
): string {
  if (scopeUserId === null) return "everyone";
  return members.find((member) => member.userId === scopeUserId)?.name ?? "user";
}

/** Provided by `OrgSection` (one `member.list` per rendered org, deduped by
 *  react-query across panes) and consumed by everything inside it: the scope
 *  menu's options, and the creator names/avatars on rows. Empty until the query
 *  lands — consumers must degrade to ids/counts rather than wait for it. */
const SidebarOrgContext = createContext<{ accountId: string; members: SidebarMember[] }>({
  accountId: "",
  members: [],
});
function useSidebarOrg(): { accountId: string; members: SidebarMember[] } {
  return useContext(SidebarOrgContext);
}

/** Viewer first, then teammates alphabetically. The all-users control is
 * rendered separately immediately before this array. */
export function orderSidebarMembers(
  members: readonly SidebarMember[],
  viewerId: string,
): SidebarMember[] {
  return [...members].sort((a, b) => {
    if (a.userId === viewerId) return b.userId === viewerId ? 0 : -1;
    if (b.userId === viewerId) return 1;
    return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
  });
}

// Documents

function ProjectDocsBlock({
  projectId,
  slug,
  onNavigate,
  onContent,
}: {
  projectId: string;
  slug: string;
  onNavigate?: () => void;
  onContent: (projectId: string, hasContent: boolean) => void;
}) {
  const { documentCreatePath, documentPath } = useEntityUrls();
  const slugInfo = useProjectSlugs().get(projectId);
  const taskHref = useTaskHref();
  // `documentSeq` is PROJECT-LOCAL — every project has a doc_1 — so the route's
  // project has to agree before a row here is the open one. Comparing the seq
  // alone lit up one row per project and opened every project's fold.
  const { documentSeq: routeDocumentSeq, projectId: routeProjectId } = useRouteEntities();
  const documentSeq = routeProjectId === projectId ? routeDocumentSeq : undefined;
  const { data: counts, isPending } = trpc.document.groupCounts.useQuery({ projectId });
  const folds = useSidebarGroupFolds(projectId);
  // The row whose hover Promote opened the dialog. Kept after close so the
  // dialog can animate out; `promoteOpen` drives visibility.
  const [promoteTarget, setPromoteTarget] = useState<DocsListRow | null>(null);
  const [promoteOpen, setPromoteOpen] = useState(false);
  // Kinds in name order, then "From tasks". A group with no live documents is
  // not listed.
  const groups = useMemo<DocsGroupDef[]>(() => {
    if (!counts) return [];
    const byKind: DocsGroupDef[] = counts.library
      .filter((row) => row.count > 0)
      .map((row) => ({
        slot: `kind-${row.kind}`,
        name: row.kind,
        foldKey: docKindFoldKey(row.kind),
        count: row.count,
        filter: { placement: "library", kind: row.kind },
      }));
    const fromTasks: DocsGroupDef[] =
      counts.task > 0
        ? [
            {
              slot: "from-tasks",
              name: "From tasks",
              foldKey: DOC_TASKS_FOLD_KEY,
              count: counts.task,
              filter: { placement: "task" },
            },
          ]
        : [];
    return [...byKind, ...fromTasks];
  }, [counts]);
  const hasContent = groups.length > 0;

  useEffect(() => {
    if (isPending) return;
    onContent(projectId, hasContent);
  }, [isPending, hasContent, onContent, projectId]);

  // Deep link into a document of a closed group: the rail has already switched
  // to this pane, so open the group or it highlights a row nobody can see.
  // The group comes from the document the page editor publishes: a query of
  // our own would be a second `document.get`, and every one forces a Slack
  // Canvas pull. One-shot per document route, so a collapse afterwards holds.
  const openDocument = useDocumentView(DOCUMENT_PAGE_VIEW_ID)?.document;
  const openDocumentKey =
    documentSeq !== undefined &&
    openDocument?.projectId === projectId &&
    openDocument.seq === documentSeq
      ? openDocument.placement === "task"
        ? DOC_TASKS_FOLD_KEY
        : openDocument.kind
          ? docKindFoldKey(openDocument.kind)
          : null
      : null;
  const revealedFor = useRef<number | null>(null);
  const { loaded: foldsLoaded, isOpen, setOpen } = folds;
  useEffect(() => {
    if (documentSeq === undefined) {
      revealedFor.current = null;
      return;
    }
    if (revealedFor.current === documentSeq || openDocumentKey === null || !foldsLoaded) return;
    revealedFor.current = documentSeq;
    if (!isOpen(openDocumentKey)) setOpen(openDocumentKey, true);
  }, [documentSeq, openDocumentKey, foldsLoaded, isOpen, setOpen]);

  // Navigates to the unsaved-document editor; nothing is written until Save
  // there. `+` opening a blank page is the same promise the quick-create
  // popover makes for a task — the control offers a place to write, it does not
  // quietly leave an empty row behind if you change your mind.
  const createButton = slugInfo ? (
    <Link
      href={documentCreatePath(slugInfo.accountSlug, slugInfo.projectSlug)}
      onClick={onNavigate}
      data-testid={`sidebar-docs-create-${projectId}`}
      className="iconbtn size-7"
      title={`New document in ${slug}`}
    >
      <Plus className="size-4" />
      <span className="sr-only">New document in {slug}</span>
    </Link>
  ) : null;

  // Empty document projects are omitted: a project with no documents is not listed,
  // and the pane drops org groups whose projects all report nothing.
  if (isPending || !hasContent) return null;

  const renderRow = (row: DocsListRow) => {
    const isActive = documentSeq === row.seq;
    const sourceTask = row.task;
    // The document page's menu gate: a native task document, not yet promoted.
    const canPromote = row.placement === "task" && row.backing.kind !== "provider";
    return (
      // Same shape as `TaskRow`'s related-task control: the row link fills the
      // host and the trailing controls sit beside it as SIBLINGS, not nested —
      // an anchor inside an anchor is invalid, and they go to different places.
      <div key={row.id} className="row-host relative">
        <Link
          href={slugInfo ? documentPath(slugInfo.accountSlug, slugInfo.projectSlug, row.seq) : "#"}
          onClick={onNavigate}
          data-testid={`sidebar-document-link-${row.id}`}
          title={`${row.title} · ${row.kind}`}
          className={cn(
            // The task rows' own geometry: 36px, 12px indent, so switching modes
            // does not shift the list under the pointer.
            "itm relative flex min-h-9 items-center gap-2 py-2 pr-2 pl-3",
            // Room for the controls overlaid at the right edge: the source-task
            // link and the hover Promote, reserved at rest so a title does not
            // reflow when Promote reveals.
            sourceTask && (canPromote ? "pr-20" : "pr-14"),
            !sourceTask && canPromote && "pr-9",
            isActive && "task-sel",
          )}
        >
          <span className="shrink-0 font-mono text-xs text-t2">#{row.seq}</span>
          <span
            data-testid={`sidebar-document-title-${row.id}`}
            className="min-w-0 flex-1 truncate text-sm text-t1"
          >
            {row.title}
          </span>
        </Link>
        {sourceTask || canPromote ? (
          <span className="row-overlay absolute top-1/2 right-2 z-10 flex -translate-y-1/2 items-center gap-1">
            {canPromote ? (
              <button
                type="button"
                data-testid={`sidebar-document-promote-${row.id}`}
                title={`Promote doc_${String(row.seq)} to Library`}
                aria-label={`Promote doc_${String(row.seq)} to Library`}
                onClick={() => {
                  setPromoteTarget(row);
                  setPromoteOpen(true);
                }}
                className="reveal iconbtn size-5 rounded hover:bg-sel"
              >
                <ArrowUpToLine className="size-3.5" />
              </button>
            ) : null}
            {sourceTask ? (
              <TaskLink
                href={taskHref(projectId, sourceTask.number)}
                onClick={onNavigate}
                data-testid={`sidebar-document-source-${row.id}`}
                title={`Open #${String(sourceTask.number)} ${sourceTask.title}`}
                className="rounded px-1.5 py-1 font-mono text-xs text-t3 hover:bg-bubble hover:text-t2"
              >
                →#{String(sourceTask.number)}
              </TaskLink>
            ) : null}
          </span>
        ) : null}
      </div>
    );
  };

  return (
    <ProjectSection
      projectId={projectId}
      slug={slug}
      onNavigate={onNavigate}
      createAction={createButton}
    >
      {groups.map((group) => {
        const open = isOpen(group.foldKey);
        return (
          <DocsGroup
            key={group.slot}
            projectId={projectId}
            group={group}
            open={open}
            onToggle={() => {
              setOpen(group.foldKey, !open);
            }}
            renderRow={renderRow}
          />
        );
      })}
      {promoteTarget ? (
        <PromoteDocumentDialog
          key={promoteTarget.id}
          open={promoteOpen}
          onOpenChange={setPromoteOpen}
          projectId={projectId}
          documentId={promoteTarget.id}
          seq={promoteTarget.seq}
          version={promoteTarget.version}
          actingTaskId={promoteTarget.task?.id ?? null}
        />
      ) : null}
    </ProjectSection>
  );
}

type DocsListRow = inferRouterOutputs<AppRouter>["document"]["list"]["items"][number];

/** One Docs pane group: a document kind's library documents, or every
 *  task-produced document ("From tasks"). */
interface DocsGroupDef {
  /** Testid suffix: `kind-<name>` or `from-tasks`. */
  slot: string;
  name: string;
  foldKey: string;
  /** Exact live count, from `document.groupCounts`. */
  count: number;
  filter: { placement: "library"; kind: string } | { placement: "task" };
}

/**
 * A Docs group's divider and rows. Rows are paged from `document.list` 20 at
 * a time and only while the group is open, so a closed group costs its count.
 */
function DocsGroup({
  projectId,
  group,
  open,
  onToggle,
  renderRow,
}: {
  projectId: string;
  group: DocsGroupDef;
  open: boolean;
  onToggle: () => void;
  renderRow: (row: DocsListRow) => React.ReactNode;
}) {
  const rows = trpc.document.list.useInfiniteQuery(
    { projectId, ...group.filter, limit: 20 },
    { getNextPageParam: (page) => page.nextCursor ?? undefined, enabled: open },
  );
  const items = rows.data?.pages.flatMap((page) => page.items) ?? [];
  const slotId = `${projectId}-${group.slot}`;
  return (
    <div data-testid={`sidebar-docs-group-${slotId}`} className="flex flex-col">
      <LabelDivider
        name={group.name}
        count={group.count}
        unit="documents"
        open={open}
        testId={`sidebar-docs-divider-${slotId}`}
        onToggle={onToggle}
      />
      {open ? rows.isPending ? <SidebarTaskRowsSkeleton /> : items.map(renderRow) : null}
      {open && rows.hasNextPage ? (
        <button
          type="button"
          data-testid={`sidebar-docs-more-${slotId}`}
          className="itm sect lid flex min-h-[26px] items-center py-1 pr-2 pl-3 text-left"
          disabled={rows.isFetchingNextPage}
          onClick={() => {
            void rows.fetchNextPage();
          }}
        >
          Load more
        </button>
      ) : null}
    </div>
  );
}

/**
 * The Docs pane.
 *
 * The first mode-rail pane that is not a filter over `task.list` — it owns no
 * tasks, so `desiredModeForTask` says nothing about it and opening a task never
 * switches here. `OrgScopeMenu` is off: documents have no creator to scope by.
 */
function DocsPane({ orgGroups, onNavigate }: { orgGroups: OrgGroup[]; onNavigate?: () => void }) {
  const [content, setContent] = useState<Record<string, boolean>>({});
  const setContentFor = useCallback((projectId: string, hasContent: boolean) => {
    setContent((prev) =>
      prev[projectId] === hasContent ? prev : { ...prev, [projectId]: hasContent },
    );
  }, []);

  const allProjectIds = useMemo(
    () => orgGroups.flatMap((g) => g.projects.map((p) => p.id)),
    [orgGroups],
  );
  const allReported = allProjectIds.length === 0 || allProjectIds.every((id) => id in content);
  const anyContent = allProjectIds.some((id) => content[id]);
  const projects = useMemo(() => orgGroups.flatMap((g) => g.projects), [orgGroups]);

  return (
    <div data-testid="sidebar-docs-pane" className="flex flex-1 flex-col">
      {orgGroups.map((group) => {
        const groupProjectIds = group.projects.map((p) => p.id);
        const groupHasContent = groupProjectIds.some((id) => content[id]);
        // An org with nothing under it is hidden, not unmounted — an org label
        // over no rows is a heading for an empty room, but the blocks inside
        // are what run the document queries. Unmounting them once they report
        // nothing leaves nobody listening: the first document created in the
        // project invalidates a query with no observer, so the pane keeps
        // saying "No documents yet" until it is remounted. Hidden while loading
        // too, or every org label flashes and is then taken away.
        return (
          <div key={group.accountId} className={cn("flex flex-col", !groupHasContent && "hidden")}>
            <OrgSection group={group} onNavigate={onNavigate} scopeControl={false}>
              {group.projects.map((p) => (
                <ProjectDocsBlock
                  key={p.id}
                  projectId={p.id}
                  slug={p.slug}
                  onNavigate={onNavigate}
                  onContent={setContentFor}
                />
              ))}
            </OrgSection>
          </div>
        );
      })}
      {allReported && !anyContent ? (
        <div data-testid="sidebar-docs-empty" className="px-2 text-13 text-t3">
          No documents yet
        </div>
      ) : null}
      {projects.length > 0 ? (
        <DocsCreateRow
          projects={projects}
          labelWithOrg={orgGroups.length > 1}
          onNavigate={onNavigate}
        />
      ) : null}
    </div>
  );
}

/**
 * The pane's own way to start a document, pinned under the list. A project
 * with no documents is not listed above (the empty-room rule), and a project's
 * row is where its `+` lives, so without this the first document of a project
 * — or of a fresh install — has no entry point at all. One project links
 * straight to its create page; several open a picker, since the document has
 * to belong somewhere before there is anything to write.
 */
function DocsCreateRow({
  projects,
  labelWithOrg,
  onNavigate,
}: {
  projects: ProjectRow[];
  // Prefix each project with its org when the picker spans more than one, so
  // two projects sharing a slug across orgs stay distinguishable.
  labelWithOrg: boolean;
  onNavigate?: () => void;
}) {
  const { documentCreatePath } = useEntityUrls();
  // The same `+` a project row carries, centered under the list.
  const only = projects.length === 1 ? projects[0] : null;
  const control = only ? (
    <Link
      href={documentCreatePath(only.accountSlug, only.slug)}
      onClick={onNavigate}
      data-testid="sidebar-docs-new"
      className="iconbtn size-7"
      title="New document"
    >
      <Plus className="size-4" />
      <span className="sr-only">New document</span>
    </Link>
  ) : (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <button
            type="button"
            data-testid="sidebar-docs-new"
            className="iconbtn size-7"
            title="New document"
          >
            <Plus className="size-4" />
            <span className="sr-only">New document</span>
          </button>
        }
      />
      <DropdownMenuContent side="top" align="center" minWidth="11rem">
        {projects.map((project) => (
          <DropdownMenuItem
            key={project.id}
            data-testid={`sidebar-docs-new-${project.id}`}
            className="cursor-pointer"
            render={
              <Link
                href={documentCreatePath(project.accountSlug, project.slug)}
                onClick={onNavigate}
              />
            }
          >
            <FilePlus />
            <span className="min-w-0 flex-1 truncate">
              {labelWithOrg ? `${project.accountSlug}/${project.slug}` : project.slug}
            </span>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
  return <div className="mt-auto flex justify-center pt-2">{control}</div>;
}

/** A source tab's status dot: the most urgent mark among the rows its pane
 *  draws for the viewer, or nothing. Decorative for assistive tech — the rows
 *  carry the named status. */
function RailMark({
  id,
  mark,
  inline = false,
}: {
  id: TaskSource | "more";
  mark: StatusMark | null;
  inline?: boolean;
}) {
  if (mark === null) return null;
  return (
    <span
      data-testid={`sidebar-rail-mark-${id}`}
      data-mark={mark}
      className={cn("lsb-mode-mark", inline && "inline")}
    >
      <StatusMarkDot mark={mark} />
    </span>
  );
}

interface SourceSummary {
  sources: TaskSource[];
  /** Most urgent viewer-scoped row mark per source pane (`sourceTabMarks`). */
  marks: Partial<Record<TaskSource, StatusMark>>;
  nestedRoute: {
    taskId: string;
    rootId: string;
    source: TaskSource;
    projectId: string;
    participantUserIds: string[];
  } | null;
}

type SidebarLoop = inferRouterOutputs<AppRouter>["task"]["sidebarSources"]["loops"][number];

export function groupSourceTasks(
  tasks: readonly TaskItem[],
  loops: readonly SidebarLoop[],
  source: TaskSource,
) {
  const loopById = new Map(loops.map((loop) => [loop.id, loop]));
  const groups = new Map<
    string | null,
    {
      loopId: string | null;
      name: string;
      nextFireAt: Date | null;
      rows: TaskItem[];
    }
  >();
  const ensureGroup = (loopId: string | null) => {
    let group = groups.get(loopId);
    if (!group) {
      const loop = loopId ? loopById.get(loopId) : undefined;
      group = {
        loopId,
        name: loop?.name ?? "No loop",
        nextFireAt: source === "schedule" ? (loop?.nextFireAt ?? null) : null,
        rows: [],
      };
      groups.set(loopId, group);
    }
    return group;
  };
  // A group exists only with rows: a Schedule loop between runs, with every
  // run archived, takes no space.
  for (const task of tasks) ensureGroup(task.loopId).rows.push(task);
  return [...groups.values()].sort((a, b) =>
    a.loopId === null
      ? 1
      : b.loopId === null
        ? -1
        : a.name.localeCompare(b.name) || a.loopId.localeCompare(b.loopId),
  );
}

/**
 * The row of a Schedule loop group that carries the next-fire countdown: the
 * newest run still in flight, else the newest row (a group of failed runs
 * still says when the next one comes).
 */
export function scheduleCountdownRowId(rows: readonly TaskItem[]): string | null {
  let newestOpen: TaskItem | null = null;
  let newest: TaskItem | null = null;
  for (const task of rows) {
    if (!newest || task.number > newest.number) newest = task;
    if (task.phase !== "closed" && (!newestOpen || task.number > newestOpen.number))
      newestOpen = task;
  }
  return (newestOpen ?? newest)?.id ?? null;
}

export function ProjectSourceBlock({
  projectId,
  slug,
  source,
  routeReveals,
  onNavigate,
}: {
  projectId: string;
  slug: string;
  source: TaskSource;
  /** Loop-group reveals already taken during this task route visit
   *  (`AppSidebarLeft`). */
  routeReveals: Set<string>;
  onNavigate?: () => void;
}) {
  const scopeUserId = useSidebarScope().scopeUserId(projectId);
  const now = useNow(60_000);
  const { data: metadata } = trpc.task.sidebarSources.useQuery({ projectId });
  const {
    data: allTasks,
    isPending,
    isFetching,
  } = useNormalizedTaskList(sidebarTaskListInput(projectId));
  const {
    open: doneOpen,
    toggle: toggleDone,
    decide: decideDone,
    carry: carryDone,
  } = useSidebarArchiveView(`done:source:${source}:${projectId}`);
  const taskHref = useTaskHref();
  const { data: doneCount } = trpc.task.countDone.useQuery({
    projectId,
    kinds: SOURCE_PANE_KINDS,
    source,
    participantUserId: scopeUserId ?? undefined,
  });
  const { data: doneTasks, isPending: donePending } = useNormalizedTaskListDone(
    { projectId, kinds: SOURCE_PANE_KINDS, source },
    { enabled: doneOpen },
  );
  const { tree, routedTask: anyRoutedTask, pinPending } = useSidebarTaskTree();
  const currentRoute = useCurrentTaskRoute();
  const currentTaskId = currentRoute?.taskId ?? null;
  const activeTaskId = currentRoute?.projectId === projectId ? currentTaskId : null;
  // This project's own routed entity, never another project's.
  const routedTask =
    activeTaskId !== null && anyRoutedTask?.id === activeTaskId ? anyRoutedTask : undefined;
  const [highlight] = useState(createRelatedHighlight);
  const pool = useMemo(
    () =>
      withTreeDescendants(
        sidebarTaskPool(allTasks ?? [], doneTasks ?? [], undefined, undefined),
        tree,
      ),
    [allTasks, doneTasks, tree],
  );
  const visible = filterTasksByParticipant(
    (allTasks ?? []).filter(
      (task) => task.source === source && !isArchivedSidebarTask(task) && !tree.nested.has(task.id),
    ),
    scopeUserId,
  );
  const groups = isPending ? [] : groupSourceTasks(visible, metadata?.loops ?? [], source);
  const routeRootId = sidebarTreeRootId(tree, currentTaskId);
  // The routed row decides the archive whenever its decision changes within
  // the archive session (see `archiveRouteDecision` and `decideArchive`),
  // after the list settles and the pin resolves, so a restored active card
  // that reconciles to an archived one still reveals the archive.
  const archiveDecision =
    allTasks && !isFetching && !pinPending
      ? archiveDecisionValue(
          archiveRouteDecision({
            routed: routedTask,
            nestedRootId: routeRootId,
            liveRowIds: new Set(visible.map((task) => task.id)),
            inArchive: (task) =>
              task.projectId === projectId &&
              task.source === source &&
              (SOURCE_PANE_KINDS as string[]).includes(task.kind),
          }),
        )
      : null;
  useEffect(() => {
    if (archiveDecision !== null) decideDone(archiveDecision);
  }, [archiveDecision, decideDone]);
  const groupFolds = useSidebarGroupFolds(projectId);
  // Reveal the loop group holding the routed row: the task, or the root its
  // nested route hangs under, which may sit in this project while the routed
  // task lives in a linked one. Once per route visit and target: the visit's
  // set outlives pane switches, so a manual collapse holds; a new target on
  // the same route (a nested child surfacing as a root after its parent is
  // archived) opens again.
  const routedRowId = routeRootId ?? currentTaskId;
  const routedGroup = routedRowId
    ? groups.find((group) => group.rows.some((task) => task.id === routedRowId))
    : undefined;
  const routedFoldKey = routedGroup ? loopFoldKey(routedGroup.loopId, source) : null;
  const { loaded: foldsLoaded, isOpen: isGroupOpen, setOpen: setGroupOpen } = groupFolds;
  useEffect(() => {
    if (routedFoldKey === null || !foldsLoaded) return;
    const revealKey = `${projectId}:${routedFoldKey}`;
    if (routeReveals.has(revealKey)) return;
    routeReveals.add(revealKey);
    if (!isGroupOpen(routedFoldKey)) setGroupOpen(routedFoldKey, true);
  }, [projectId, routedFoldKey, foldsLoaded, isGroupOpen, setGroupOpen, routeReveals]);
  const archived = filterTasksByParticipant(doneTasks ?? [], scopeUserId);
  const renderTask = (
    task: TaskItem,
    trailing?: React.ReactNode,
    navigate: (() => void) | undefined = onNavigate,
  ) => (
    <TaskRow
      key={task.id}
      projectId={projectId}
      task={task}
      pool={pool}
      isActive={currentTaskId === task.id && task.id !== tree.pinned?.childTaskId}
      highlight={highlight}
      onNavigate={navigate}
      trailing={trailing}
    />
  );
  if (!metadata?.sources.includes(source)) return null;
  const nestedRouteTaskId = visible.some((task) => task.id === routeRootId) ? currentTaskId : null;
  return (
    <ProjectSection
      projectId={projectId}
      slug={slug}
      onNavigate={onNavigate}
      nestedRouteTaskId={nestedRouteTaskId}
      archiveAction={
        <ArchiveToggle
          testId={`sidebar-source-done-toggle-${source}-${projectId}`}
          on={doneOpen}
          onToggle={toggleDone}
          count={doneCount?.scoped ?? 0}
        />
      }
    >
      {doneOpen ? (
        <div
          data-testid={`sidebar-source-done-list-${source}-${projectId}`}
          className="flex flex-col"
        >
          {donePending ? (
            <SidebarTaskRowsSkeleton />
          ) : archived.length ? (
            archived.map((task) =>
              renderTask(task, undefined, () => {
                carryDone(taskHref(projectId, task.number));
                onNavigate?.();
              }),
            )
          ) : (
            <div className="py-1 pr-2 pl-7 text-13 text-t3">Nothing done yet</div>
          )}
        </div>
      ) : isPending ? (
        <SidebarTaskRowsSkeleton />
      ) : (
        groups.map((group) => {
          const rows = group.rows;
          const slot = `${projectId}-${group.loopId ?? "none"}`;
          const foldKey = loopFoldKey(group.loopId, source);
          const open = isGroupOpen(foldKey);
          const nextFireAt = group.nextFireAt;
          const countdownRowId = nextFireAt ? scheduleCountdownRowId(rows) : null;
          return (
            <div
              key={group.loopId ?? "none"}
              data-testid={`sidebar-loop-group-${slot}`}
              className="flex flex-col"
            >
              <LabelDivider
                name={group.name}
                count={rows.length}
                open={open}
                testId={`sidebar-loop-divider-${slot}`}
                onToggle={() => {
                  setGroupOpen(foldKey, !open);
                }}
              />
              {open
                ? rows.map((task) => (
                    <Fragment key={task.id}>
                      {renderTask(
                        task,
                        nextFireAt && task.id === countdownRowId ? (
                          <span
                            className="shrink-0 text-11 text-t3"
                            title={`Next run ${nextFireAt.toLocaleString()}`}
                            data-testid="sidebar-loop-next-fire"
                          >
                            {formatScheduleCountdown(nextFireAt, now)}
                          </span>
                        ) : undefined,
                      )}
                      <SidebarTaskDescendants
                        root={task}
                        input={{ scopeUserId, tree }}
                        pool={pool}
                        currentTaskId={currentTaskId}
                        highlight={highlight}
                        onNavigate={onNavigate}
                      />
                    </Fragment>
                  ))
                : null}
            </div>
          );
        })
      )}
    </ProjectSection>
  );
}

function SourcePane({
  orgGroups,
  source,
  routeReveals,
  onNavigate,
}: {
  orgGroups: OrgGroup[];
  source: TaskSource;
  routeReveals: Set<string>;
  onNavigate?: () => void;
}) {
  return (
    <div data-testid={`sidebar-source-pane-${source}`} className="flex flex-col">
      {orgGroups.map((group) => (
        <OrgSection key={group.accountId} group={group} onNavigate={onNavigate}>
          {group.projects.map((project) => (
            <ProjectSourceBlock
              key={project.id}
              projectId={project.id}
              slug={project.slug}
              source={source}
              routeReveals={routeReveals}
              onNavigate={onNavigate}
            />
          ))}
        </OrgSection>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Source rail
// ---------------------------------------------------------------------------

type SidebarMode = TaskSource | "docs";
interface SidebarModeDef {
  id: SidebarMode;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
}
const SOURCE_PANE_KINDS: ("regular" | "goal" | "collab")[] = ["regular", "goal", "collab"];
const SIDEBAR_MODES: SidebarModeDef[] = [
  { id: "user", label: "Tasks", icon: ListChecks },
  { id: "slack", label: "Slack", icon: Hash },
  { id: "github", label: "GitHub", icon: GithubIcon },
  { id: "gitlab", label: "GitLab", icon: GitlabMonoIcon },
  { id: "webhook", label: "Webhook", icon: Webhook },
  { id: "schedule", label: "Schedule", icon: CalendarClock },
  { id: "docs", label: "Docs", icon: FileText },
];

/** A task's persisted source determines its pane. */
export function desiredModeForTask(task: { source: TaskSource }): SidebarMode {
  return task.source;
}

/**
 * The rail's automatic reveal for a task route: the pane to show, the
 * identity of that reveal (route, root and pane), and the route-and-root
 * identity a person-scope widening follows.
 */
export function sidebarRouteReveal(
  taskId: string,
  task: { id: string; source: TaskSource },
  nestedRoute: { rootId: string; source: TaskSource } | null | undefined,
): { mode: SidebarMode; modeKey: string; scopeKey: string } {
  const mode = desiredModeForTask(nestedRoute ?? task);
  const scopeKey = `${taskId}:${nestedRoute?.rootId ?? task.id}`;
  return { mode, modeKey: `${scopeKey}:${mode}`, scopeKey };
}

// ---------------------------------------------------------------------------
// Main sidebar
// ---------------------------------------------------------------------------

export function AppSidebarLeft({
  userName,
  userId,
  userImage,
}: {
  userName: string;
  userId: string;
  userImage?: string | null;
}) {
  const { toggleSidebar, widthPx, setWidthPx, isMobile, setOpenMobile } = useSidebar();
  const { data: projects, isPending } = trpc.project.list.useQuery();

  const closeOnMobile = useMemo(
    () =>
      isMobile
        ? () => {
            setOpenMobile(false);
          }
        : undefined,
    [isMobile, setOpenMobile],
  );
  const orgGroups = useMemo(() => {
    const groups = groupProjectsByOrg(projects ?? []);
    return sortOrgGroups(groups).filter((g) => g.projects.length > 0);
  }, [projects]);

  // ---- Global (⌘K) search ----
  // The field here is only a TRIGGER now. Results outgrew a 280px sidebar the
  // moment search stopped meaning "tasks" — memory and message hits need a
  // snippet line to be judgeable at all, which does not fit at this width. The
  // field keeps its place (it is where people look for search) but opens the
  // centred palette, which owns the query, the results and the keyboard model.
  const [reportOpen, setReportOpen] = useState(false);
  const reportButton = useRef<HTMLButtonElement>(null);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const listEdges = useScrollOverflowEdges<HTMLDivElement>();
  const mod = useModKey();

  useEffect(() => {
    function onKeyDown(e: KeyboardEvent): void {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        // Toggle, not open: ⌘K is how the palette is summoned, so it is the
        // key people press to dismiss it too.
        e.preventDefault();
        setPaletteOpen((v) => !v);
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
    };
  }, []);

  // ---- Mode rail ----
  const [mode, setMode] = useState<SidebarMode>("user");
  const [sourcesByProject, setSourcesByProject] = useState<Record<string, SourceSummary>>({});
  const setSourcesFor = useCallback((projectId: string, summary: SourceSummary) => {
    setSourcesByProject((previous) =>
      JSON.stringify(previous[projectId]) === JSON.stringify(summary)
        ? previous
        : { ...previous, [projectId]: summary },
    );
  }, []);
  const summaries = orgGroups.flatMap((group) =>
    group.projects.map((project) => sourcesByProject[project.id]),
  );
  const presentSources = new Set<TaskSource>(
    summaries.flatMap((summary) => summary?.sources ?? []),
  );
  // Most urgent mark per source across every project, and the More button's
  // over its overflow sources.
  const railMark = (sources: readonly TaskSource[]): StatusMark | null => {
    let best: StatusMark | null = null;
    for (const summary of summaries) {
      for (const source of sources) {
        const mark = summary?.marks[source];
        if (mark !== undefined && (best === null || markRank(mark) > markRank(best))) best = mark;
      }
    }
    return best;
  };
  const { visible, overflow } = splitSourceRail(presentSources);
  const overflowMode = SIDEBAR_MODES.find(
    (candidate) =>
      candidate.id === mode && candidate.id !== "docs" && overflow.includes(candidate.id),
  );
  const MoreIcon = overflowMode?.icon ?? MoreHorizontal;
  const moreLabel = overflowMode?.label ?? "More";
  // Exactly one label is expanded at a time: whichever mode the pointer (or
  // keyboard focus) is on, falling back to the selected one. Two simultaneous
  // labels would not fit, and expanding a second on hover would reflow the rail
  // under the pointer.
  const [hoveredMode, setHoveredMode] = useState<SidebarMode | "more" | null>(null);
  const labelledMode = hoveredMode ?? (mode !== "docs" && overflow.includes(mode) ? "more" : mode);
  const currentRoute = useCurrentTaskRoute();
  const [manualModeForTask, setManualModeForTask] = useState<string | null>(null);
  // The rail's automatic pane reveal already taken for this route (see below).
  const [autoRevealedFor, setAutoRevealedFor] = useState<string | null>(null);
  // Loop groups the source panes opened during this visit to a task route. The
  // set spans pane switches (source panes remount with their mode), so a
  // manual collapse holds; leaving the task (even for its project page) starts
  // a new visit. The rail's own reveal guard and manual override end with the
  // visit too, so coming back to the task is a fresh arrival that selects its
  // pane again. Archive views are per pathname AND pane instead
  // (`SidebarArchiveViewProvider`).
  const routeTaskId = currentRoute?.taskId ?? null;
  const [routeReveals, setRouteReveals] = useState(() => ({
    taskId: routeTaskId,
    handled: new Set<string>(),
  }));
  if (routeReveals.taskId !== routeTaskId) {
    setRouteReveals({ taskId: routeTaskId, handled: new Set<string>() });
    setAutoRevealedFor(null);
    setManualModeForTask(null);
  }
  const chooseMode = (value: SidebarMode) => {
    setMode(value);
    setManualModeForTask(currentRoute?.taskId ?? null);
  };

  // One renderer for both sides of the rail's spacer — the leading set and the
  // trailing Docs button are the same control in two positions, and a second
  // copy of this markup is how the two would drift apart.
  const renderModeButton = (m: SidebarModeDef) => (
    <button
      key={m.id}
      type="button"
      data-testid={`sidebar-mode-${m.id}`}
      aria-pressed={mode === m.id}
      onClick={() => {
        chooseMode(m.id);
      }}
      onMouseEnter={() => {
        setHoveredMode(m.id);
      }}
      onFocus={() => {
        setHoveredMode(m.id);
      }}
      title={m.label}
      className={cn("iconbtn lsb-mode relative", mode === m.id && "on")}
    >
      <m.icon className="size-4 shrink-0" />
      {m.id === "docs" ? null : <RailMark id={m.id} mark={railMark([m.id])} />}
      {/* Rendered for every mode but expanded for only one — animating an
          always-present node is what makes the label slide rather than pop, and
          keeps the accessible name stable whether or not it is currently
          visible. The inner span is required by the 0fr→1fr grid transition: it
          is the element that clips. */}
      <span className={cn("lsb-mode-label", labelledMode === m.id && "shown")}>
        <span>{m.label}</span>
      </span>
    </button>
  );

  const scope = useSidebarScope();

  // Auto-select the task source once per navigation; later manual choices hold.
  const { onDocumentRoute } = useRouteEntities();
  const documentRoutePath = usePathname();
  const { data: activeSnap } = useNormalizedTaskSnapshot(
    { projectId: currentRoute?.projectId ?? "", taskId: currentRoute?.taskId ?? "" },
    { enabled: Boolean(currentRoute) },
  );
  const nestedRoute = summaries
    .map((summary) => summary?.nestedRoute)
    .find((route) => route?.taskId === currentRoute?.taskId);
  const reveal =
    currentRoute && activeSnap?.task
      ? sidebarRouteReveal(currentRoute.taskId, activeSnap.task, nestedRoute)
      : null;
  // A nested route owner can answer after the task itself, and the pane that
  // draws a pin can change on the same route (its parent archived). Accept
  // either reveal too, unless the user has explicitly changed panes on this
  // route.
  if (reveal && autoRevealedFor !== reveal.modeKey) {
    if (manualModeForTask !== currentRoute?.taskId) {
      setMode(reveal.mode);
      setManualModeForTask(null);
    }
    setAutoRevealedFor(reveal.modeKey);
  }

  // Landing on someone else's task (a shared link, a ⌘K result) widens the
  // scope to everyone so the row it just navigated to actually exists in the
  // sidebar — the pane would otherwise highlight nothing. The scope is the
  // provider's state, so the write waits for commit: only a component's own
  // state may be adjusted during its render. Once per reveal, through an
  // effect event, so a narrowing the reviewer picks afterwards stands.
  const revealed = reveal?.modeKey === autoRevealedFor ? reveal : null;
  const revealedTask = revealed ? activeSnap?.task : null;
  const widenScopeProjectId =
    revealedTask &&
    (!revealedTask.participantUserIds.includes(userId) ||
      (nestedRoute && !nestedRoute.participantUserIds.includes(userId)))
      ? (nestedRoute ?? revealedTask).projectId
      : null;
  const widenScope = useEffectEvent((projectId: string) => {
    scope.setScopeForProject(projectId, null);
  });
  // Keyed on the route and its root, not the pane, so a pane change on the
  // same route keeps a scope the user narrowed.
  const revealedScopeKey = revealed?.scopeKey ?? null;
  useEffect(() => {
    if (widenScopeProjectId) widenScope(widenScopeProjectId);
  }, [revealedScopeKey, widenScopeProjectId]);

  // Same rule for every document route — a document, one of its revisions, and
  // the unsaved editor at `documents/new`: the rail switches to the pane that
  // owns what you navigated to. Docs is outside `desiredModeForTask` because no
  // TASK belongs to it, so the switch is by route rather than by row.
  //
  // Keyed on the PATH, not the document seq: `documents/new` has no seq, and
  // keying on one left the new-document page sitting behind the Tasks pane.
  // One-shot per path, like the task reveal above, so a later manual rail click
  // stands.
  const [autoRevealedDocPath, setAutoRevealedDocPath] = useState<string | null>(null);
  if (onDocumentRoute && autoRevealedDocPath !== documentRoutePath) {
    setMode("docs");
    setAutoRevealedDocPath(documentRoutePath);
  }

  return (
    <SidebarViewerContext.Provider value={userId}>
      <SidebarArchiveViewProvider visit={documentRoutePath} mode={mode}>
        <Sidebar className="border-r-0">
          <NotificationCards />
          {/* The mode rail owns the sidebar's top strip; search is the trailing
          icon on it. Search opens a centred palette, so it needs no anchor
          here — a full-width field would spend the most valuable strip in the
          sidebar advertising a shortcut. */}
          <nav
            className="lsb-rail mb-[0.5em] flex shrink-0 items-center gap-1 px-3.5 pt-3.5 pb-1.5"
            aria-label="Sidebar modes"
            // Clearing on leave returns the label to the SELECTED mode, so the rail
            // always shows where you are once the pointer is away.
            onMouseLeave={() => {
              setHoveredMode(null);
            }}
          >
            {SIDEBAR_MODES.filter((m) => m.id !== "docs" && visible.includes(m.id)).map(
              renderModeButton,
            )}
            {overflow.length ? (
              <DropdownMenu>
                <DropdownMenuTrigger
                  render={
                    <button
                      type="button"
                      data-testid="sidebar-mode-more"
                      aria-label={overflowMode ? `${moreLabel} — More sources` : "More sources"}
                      aria-pressed={mode !== "docs" && overflow.includes(mode)}
                      onMouseEnter={() => {
                        setHoveredMode("more");
                      }}
                      onFocus={() => {
                        setHoveredMode("more");
                      }}
                      className={cn(
                        "iconbtn lsb-mode relative",
                        mode !== "docs" && overflow.includes(mode) && "on",
                      )}
                    />
                  }
                >
                  <RailMark id="more" mark={railMark(overflow)} />
                  <span
                    className="relative shrink-0"
                    data-testid={`sidebar-more-icon-${overflowMode?.id ?? "more"}`}
                  >
                    <MoreIcon className="size-4" />
                    <ChevronDown className="absolute -right-1 -bottom-1 size-2" />
                  </span>
                  <span className={cn("lsb-mode-label", labelledMode === "more" && "shown")}>
                    <span>{moreLabel}</span>
                  </span>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start">
                  {SIDEBAR_MODES.filter((m) => m.id !== "docs" && overflow.includes(m.id)).map(
                    (m) => (
                      <DropdownMenuItem
                        key={m.id}
                        data-testid={`sidebar-mode-${m.id}`}
                        aria-pressed={mode === m.id}
                        onClick={() => {
                          chooseMode(m.id);
                        }}
                      >
                        <m.icon className="size-4" />
                        {m.label}
                        <span className="ml-auto flex items-center gap-1.5">
                          {m.id === "docs" ? null : (
                            <RailMark id={m.id} mark={railMark([m.id])} inline />
                          )}
                          {mode === m.id ? <Check className="size-3" /> : null}
                        </span>
                      </DropdownMenuItem>
                    ),
                  )}
                </DropdownMenuContent>
              </DropdownMenu>
            ) : null}
            <span className="flex-1" />
            {SIDEBAR_MODES.filter((m) => m.id === "docs").map(renderModeButton)}
            {/* Separated from the modes by the spacer: search is an ACTION, not a
            pane the rail switches between, so it must not read as another mode
            (it never takes the pressed `on` state either). */}
            <button
              type="button"
              onClick={() => {
                setPaletteOpen(true);
              }}
              title={`Search everything — ${mod}K`}
              aria-label="Search everything"
              data-testid="sidebar-global-search-trigger"
              className="iconbtn lsb-mode"
            >
              <Search className="size-4 shrink-0" />
            </button>
          </nav>
          <SearchPalette open={paletteOpen} onOpenChange={setPaletteOpen} userId={userId} />

          <SidebarContent className="lside-body scroll-fade gap-0 pb-3" {...listEdges}>
            {/* The one always-mounted pane (the others mount with their mode),
                so it needs a container testid for specs to scope against —
                whole-DOM locators otherwise match its rows while another pane
                is active. */}
            <section
              data-testid="sidebar-tasks-pane"
              className={cn("flex flex-col", mode !== "user" && "hidden")}
            >
              {isPending ? <SidebarProjectsSkeleton /> : null}
              {orgGroups.map((group) => (
                <OrgSection key={group.accountId} group={group} onNavigate={closeOnMobile}>
                  <ProjectGroupMenu
                    group={group}
                    onNavigate={closeOnMobile}
                    mode={mode}
                    onSources={setSourcesFor}
                  />
                </OrgSection>
              ))}
              {!isPending && orgGroups.length === 0 ? (
                <span className="px-2 text-13 text-t3">No projects yet</span>
              ) : null}
            </section>

            {mode !== "user" && mode !== "docs" ? (
              <SourcePane
                key={mode}
                orgGroups={orgGroups
                  .map((group) => ({
                    ...group,
                    projects: group.projects.filter((project) =>
                      sourcesByProject[project.id]?.sources.includes(mode),
                    ),
                  }))
                  .filter((group) => group.projects.length > 0)}
                source={mode}
                routeReveals={routeReveals.handled}
                onNavigate={closeOnMobile}
              />
            ) : null}
            {/* `flex-1`: the Docs pane pins its create row to the bottom, so
                its section has to take the height the list leaves over. */}
            <section className={cn("flex flex-1 flex-col", mode !== "docs" && "hidden")}>
              {mode === "docs" ? (
                <DocsPane orgGroups={orgGroups} onNavigate={closeOnMobile} />
              ) : null}
            </section>
          </SidebarContent>

          {/* No top border; the sidebar is transparent chrome, so a divider here
          reads as the same unwanted seam removed from the content edges. The
          account dropup's trigger shrinks to leave room for the icon cluster:
          bug report, Discussions, Help, and the theme toggle at the row's far
          end. */}
          <SidebarFooter className="gap-1 px-3 pt-2 pb-2.5">
            <div className="flex items-center gap-1">
              <SidebarAccountMenu
                userName={userName}
                userImage={userImage}
                onNavigate={closeOnMobile}
              />
              <div className="ml-auto flex shrink-0 items-center gap-1">
                <UncoverReportButton
                  buttonRef={reportButton}
                  onClick={() => {
                    closeOnMobile?.();
                    setReportOpen(true);
                  }}
                />
                <SidebarDiscussionsLink />
                <SidebarHelpMenu />
                <DarkModeToggle />
              </div>
            </div>
          </SidebarFooter>
          <SidebarResizeHandle
            side="left"
            onToggle={toggleSidebar}
            widthPx={widthPx}
            onResize={setWidthPx}
          />
        </Sidebar>
      </SidebarArchiveViewProvider>
      {/* The mobile rail unmounts after closing; the report owns its own modal. */}
      <UncoverReportDialog open={reportOpen} onOpenChange={setReportOpen} trigger={reportButton} />
    </SidebarViewerContext.Provider>
  );
}
