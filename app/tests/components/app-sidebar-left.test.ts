import { TASK_SOURCES, splitSourceRail, type TaskSource } from "@/lib/task-source";
/**
 * Grouping helpers and source-block hook/render replays in the node environment.
 */

import {
  createElement,
  cloneElement,
  Children,
  isValidElement,
  type ReactElement,
  type ReactNode,
} from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";

vi.mock("@tanstack/react-query", async (original) => ({
  ...(await original<typeof import("@tanstack/react-query")>()),
  useQueryClient: () => ({}),
}));
import {
  ProjectSourceBlock,
  SidebarTaskDescendants,
  ProjectNavBlock,
  TaskRow,
  createRelatedHighlight,
  groupSourceTasks,
  scheduleCountdownRowId,
} from "@/components/app-sidebar-left";
import { type ProjectRow } from "@/lib/sidebar-projects";
import { sortOrgGroups } from "@/lib/sidebar-projects";
import { groupProjectsByOrg } from "@/lib/sidebar-projects";
import { formatScheduleCountdown } from "@/lib/schedule-time";
import { relatedTaskChain } from "@/lib/related-task-chain";
import {
  isScrolledUnderPointer,
  notePointerMove,
  noteScroll,
  noteWheel,
  resetScrollActivity,
} from "@/lib/scroll-activity";
import {
  foreignProjectSlug,
  relatedChainTreeLines,
  tooltipLineIndentPx,
  treeLineIndentPx,
} from "@/components/related-task-chain";

const sourceBlock = vi.hoisted(() => ({
  entities: new Map<string, TaskItem>(),
  entityCalls: [] as { id: string; enabled: boolean }[],
  doneEnabled: false,
  scopeUserId: null as string | null,
  navigationPending: false,
  nextPending: false,
  tasks: [] as TaskItem[],
  /** Other sidebar projects' `task.list` rows, by project id. */
  foreign: new Map<string, TaskItem[]>(),
  /** Whether every sidebar `task.list` has answered. */
  listsSettled: true,
  /** `taskSeen.list` rows by project; absent → `[]`, present but undefined → loading. */
  seen: new Map<string, { taskId: string; seenSeq: number }[] | undefined>(),
  /** Project ids the pane read `taskSeen.list` for, in query order. */
  seenQueried: [] as string[],
  archived: [] as TaskItem[],
  fetching: false,
  routeTaskId: null as string | null,
  routeProjectId: "p1",
  /** A cached fold list is revalidating on mount (not yet fetched). */
  foldsRevalidating: false,
  /** `AppSidebarLeft`'s loop-group reveals for the current task route visit. */
  routeReveals: new Set<string>(),
  /** The archive session `useSidebarArchiveView` reads and writes, driven
   *  through the real reducer. */
  archiveView: {
    id: 0,
    visit: "/route",
    mode: "user",
    open: new Set<string>(),
    decisions: new Map<string, string>(),
    carry: null,
  } as ArchiveSession,
  /** Every `useRef` of one replay, in call order. */
  refs: [] as { current: string | null }[],
  refIndex: 0,
  /** Server group folds (`useSidebarGroupFolds`): stored values and writes. */
  folds: new Map<string, boolean>(),
  foldsLoaded: true,
  foldWrites: [] as [string, boolean][],
  /** The × archive mutation's wiring, observed. */
  archive: {
    mutationOptions: [] as {
      onSuccess?: (data: undefined, variables: { id: string }) => Promise<void>;
      onError?: (
        error: { message: string; data?: { code?: string } },
        variables: { id: string },
      ) => void;
    }[],
    settle: vi.fn(),
    heal: vi.fn(),
    listInvalidate: vi.fn(),
    countDoneInvalidate: vi.fn(),
    listDoneInvalidate: vi.fn(),
  },
  effects: [] as (() => void)[],
  metadata: {
    sources: ["webhook"] as TaskSource[],
    loops: [] as {
      id: string;
      name: string;
      nextFireAt: Date | null;
    }[],
  },
}));

// Replays preserve the blocks' refs and folds across reconciliation.
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useMemo: <T>(factory: () => T) => factory(),
  useCallback: <T>(callback: T) => callback,
  // Refs persist by call order across replays; a remount clears `refs`.
  useRef: (initial: string | null) => {
    const index = sourceBlock.refIndex++;
    sourceBlock.refs[index] ??= { current: initial };
    return sourceBlock.refs[index];
  },
  useSyncExternalStore: <T>(
    _subscribe: (onStoreChange: () => void) => () => void,
    getSnapshot: () => T,
  ) => getSnapshot(),
  useState: <T>(initial: T | (() => T)) => [
    typeof initial === "function" ? (initial as () => T)() : initial,
    vi.fn(),
  ],
  useEffect: (effect: () => void) => sourceBlock.effects.push(effect),
}));
vi.mock("@/hooks/use-now", () => ({ useNow: () => new Date("2026-11-30T09:00:00Z") }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/hooks/use-sidebar-fold", () => ({
  useSidebarFold: (_key: string, initial: boolean) => [initial, vi.fn()],
}));
vi.mock("@/contexts/sidebar-archive-view", async () => {
  const view = await import("@/lib/sidebar-task-view");
  return {
    useSidebarArchiveView: (key: string) => ({
      open: sourceBlock.archiveView.open.has(key),
      toggle: () => {
        sourceBlock.archiveView = view.toggleArchiveView(sourceBlock.archiveView, key);
      },
      decide: (value: string) => {
        sourceBlock.archiveView = view.decideArchive(sourceBlock.archiveView, key, value);
      },
      carry: (visit: string) => {
        sourceBlock.archiveView = view.carryArchiveView(sourceBlock.archiveView, key, visit);
      },
    }),
  };
});
vi.mock("@/contexts/sidebar-scope", () => ({
  useSidebarScope: () => ({ scopeUserId: () => sourceBlock.scopeUserId }),
  usePendingArchives: () => ({ ids: new Set(), hold: vi.fn(), settle: sourceBlock.archive.settle }),
}));
vi.mock("@/contexts/tenant-host", async (original) => {
  const { createEntityUrls } = await import("@/lib/entity-urls");
  const urls = createEntityUrls({
    policy: { canonicalOrigin: "", subdomains: false },
    tenantSlug: null,
  });
  return {
    ...(await original<typeof import("@/contexts/tenant-host")>()),
    useEntityUrls: () => urls,
  };
});
vi.mock("@/hooks/use-apply-task-entity-frame", () => ({
  useApplyTaskEntityFrame: () => ({ healTaskEntity: sourceBlock.archive.heal }),
}));
vi.mock("@/contexts/route-entities", () => ({
  useRouteEntities: () => ({
    projectId: sourceBlock.routeProjectId,
    taskId: sourceBlock.routeTaskId,
  }),
}));
vi.mock("@/hooks/use-task-entity-cache", () => ({
  useTaskEntity: ({ id }: { id: string }, { enabled }: { enabled: boolean }) => {
    sourceBlock.entityCalls.push({ id, enabled });
    return { data: sourceBlock.entities.get(id), isPending: false };
  },
  useNormalizedTaskList: ({ projectId }: { projectId: string }) => ({
    data: sourceBlock.foreign.get(projectId) ?? sourceBlock.tasks,
    isPending: false,
    isFetching: sourceBlock.fetching,
  }),
  useNormalizedTaskLists: (inputs: { projectId: string }[]) => ({
    lists: inputs.map(({ projectId }) => sourceBlock.foreign.get(projectId) ?? sourceBlock.tasks),
    settled: sourceBlock.listsSettled,
  }),
  useNormalizedTaskListDone: (_input: { projectId: string }, options: { enabled: boolean }) => {
    sourceBlock.doneEnabled = options.enabled;
    return { data: options.enabled ? sourceBlock.archived : undefined, isPending: false };
  },
}));
// The real tree owner, read as a hook: React is mocked to run it inline.
vi.mock("@/contexts/sidebar-task-tree", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/contexts/sidebar-task-tree")>();
  return { ...actual, useSidebarTaskTree: actual.useSidebarTaskTreeValue };
});
vi.mock("@/components/providers", () => ({
  trpc: {
    // The sidebar tree's per-project goal backlog loads (none untriaged) and
    // the pane's per-project seen rows.
    useQueries: <T, R extends { data?: object }>(
      queries: (t: {
        task: { goalBacklog: () => { data: { items: [] } } };
        taskSeen: {
          list: (input: { projectId: string }) => {
            data: { taskId: string; seenSeq: number }[] | undefined;
          };
        };
      }) => R[],
      options: { combine: (results: R[]) => T },
    ) =>
      options.combine(
        queries({
          task: { goalBacklog: () => ({ data: { items: [] } }) },
          taskSeen: {
            list: ({ projectId }) => {
              sourceBlock.seenQueried.push(projectId);
              return {
                data: sourceBlock.seen.has(projectId) ? sourceBlock.seen.get(projectId) : [],
              };
            },
          },
        }),
      ),
    useUtils: () => ({
      task: {
        list: { invalidate: sourceBlock.archive.listInvalidate },
        countDone: { invalidate: sourceBlock.archive.countDoneInvalidate },
        listDone: { invalidate: sourceBlock.archive.listDoneInvalidate },
      },
    }),
    project: {
      list: {
        useQuery: () => ({
          data: ["p1", ...sourceBlock.foreign.keys()].map((id) => ({ id })),
          isError: false,
        }),
      },
    },
    upNext: {
      list: { useQuery: () => ({ data: { taskIds: [] } }) },
      add: { useMutation: () => ({ mutate: vi.fn() }) },
      remove: { useMutation: () => ({ mutate: vi.fn() }) },
    },
    taskLabel: { list: { useQuery: () => ({ data: [] }) } },
    task: {
      goalBacklog: { useQuery: () => ({ data: { items: [] } }) },
      setLabel: { useMutation: () => ({ mutate: vi.fn() }) },
      updateStatus: {
        useMutation: (options: (typeof sourceBlock.archive.mutationOptions)[number]) => {
          sourceBlock.archive.mutationOptions.push(options);
          return { mutate: vi.fn(), mutateAsync: vi.fn() };
        },
      },
      createQuick: { useMutation: () => ({ mutateAsync: vi.fn() }) },
      update: { useMutation: () => ({ mutateAsync: vi.fn() }) },
      sidebarSources: { useQuery: () => ({ data: sourceBlock.metadata }) },
      countDone: { useQuery: () => ({ data: { total: 1, scoped: 1 } }) },
    },
  },
}));

vi.mock("@/contexts/project-slugs", () => ({ useProjectSlugs: () => new Map() }));
// `ProjectNavBlock` replays call the component as a function, outside React.
vi.mock("@/contexts/sidebar-viewer", async (original) => ({
  ...(await original<typeof import("@/contexts/sidebar-viewer")>()),
  useSidebarViewer: () => "",
}));
vi.mock("@/hooks/use-mark-task-seen", () => ({
  usePendingOwnTextSaves: () => new Set(),
  useNoteTaskSeen: () => vi.fn(),
  useAwaitOwnTextSaves: () => vi.fn(() => Promise.resolve()),
}));
vi.mock("@/hooks/use-sidebar-group-folds", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/hooks/use-sidebar-group-folds")>();
  return {
    ...actual,
    useSidebarGroupFolds: () => ({
      loaded:
        sourceBlock.foldsLoaded &&
        actual.sidebarFoldsReconciled({
          data: { folds: {} },
          isFetching: sourceBlock.foldsRevalidating,
          isFetchedAfterMount: false,
        }),
      isOpen: (key: string) => sourceBlock.folds.get(key) ?? true,
      setOpen: (key: string, open: boolean) => {
        sourceBlock.folds.set(key, open);
        sourceBlock.foldWrites.push([key, open]);
      },
    }),
  };
});
vi.mock("@/hooks/use-task-pane-dnd", () => ({
  useTaskPaneDnd: () => ({ draggingId: null, zoneProps: () => ({}), rowProps: () => ({}) }),
  useTaskPaneMoveTarget: () => false,
}));
vi.mock("@/hooks/use-submit-command", () => ({ useSubmitCommand: () => vi.fn() }));

vi.mock("next/link", () => ({ useLinkStatus: () => ({ pending: sourceBlock.nextPending }) }));
vi.mock("@/components/task-link", () => ({
  TaskLink: ({ children }: { children?: ReactNode }) => createElement("a", {}, children),
  useTaskNavigate: () => vi.fn(),
  useTaskLinkPending: () => sourceBlock.navigationPending,
}));
vi.mock("@/components/ui/tooltip", () => ({
  Tooltip: ({ children }: { children?: ReactNode }) => children,
  TooltipTrigger: ({
    render,
    children,
  }: {
    render: ReactElement<{ children?: ReactNode }>;
    children?: ReactNode;
  }) => cloneElement(render, {}, children),
  TooltipContent: () => null,
}));

const makeProject = (
  overrides: Partial<ProjectRow> & Pick<ProjectRow, "id" | "slug" | "accountId" | "accountSlug">,
): ProjectRow => overrides;

describe("groupProjectsByOrg", () => {
  it("groups projects by accountId", () => {
    const projects: ProjectRow[] = [
      makeProject({ id: "p1", slug: "alpha", accountId: "acc-1", accountSlug: "org-a" }),
      makeProject({ id: "p2", slug: "beta", accountId: "acc-2", accountSlug: "org-b" }),
      makeProject({ id: "p3", slug: "gamma", accountId: "acc-1", accountSlug: "org-a" }),
    ];

    const groups = groupProjectsByOrg(projects);
    expect(groups).toHaveLength(2);

    const groupA = groups.find((g) => g.accountId === "acc-1");
    expect(groupA?.projects.map((p) => p.id)).toEqual(["p1", "p3"]);

    const groupB = groups.find((g) => g.accountId === "acc-2");
    expect(groupB?.projects.map((p) => p.id)).toEqual(["p2"]);
  });

  // Solo-member accounts used to be relabelled "Personal"; there is no
  // personal-org concept in the schema, so every group carries its own slug.
  it("carries the account slug on every group, including solo-member accounts", () => {
    const projects: ProjectRow[] = [
      makeProject({ id: "p1", slug: "my-proj", accountId: "acc-solo", accountSlug: "alice" }),
      makeProject({ id: "p2", slug: "team-proj", accountId: "acc-team", accountSlug: "acme-corp" }),
    ];

    const groups = groupProjectsByOrg(projects);
    expect(groups.map((g) => g.accountSlug)).toEqual(["alice", "acme-corp"]);
  });

  it("returns an empty array for an empty project list", () => {
    expect(groupProjectsByOrg([])).toEqual([]);
  });
});

describe("sortOrgGroups", () => {
  it("sorts org groups alphabetically by accountSlug", () => {
    const groups = [
      { accountId: "a", accountSlug: "zebra", projects: [] },
      { accountId: "b", accountSlug: "apple", projects: [] },
      { accountId: "c", accountSlug: "mango", projects: [] },
    ];

    const sorted = sortOrgGroups(groups);
    expect(sorted.map((g) => g.accountSlug)).toEqual(["apple", "mango", "zebra"]);
  });

  it("uses membership position before alphabetical ties", () => {
    const groups = groupProjectsByOrg([
      makeProject({
        id: "p1",
        slug: "a",
        accountId: "a",
        accountSlug: "alpha",
        accountPosition: 2,
      }),
      makeProject({ id: "p2", slug: "z", accountId: "z", accountSlug: "zulu", accountPosition: 0 }),
    ]);
    expect(sortOrgGroups(groups).map((group) => group.accountId)).toEqual(["z", "a"]);
  });

  it("does not mutate the original array", () => {
    const groups = [
      { accountId: "a", accountSlug: "z-org", projects: [] },
      { accountId: "b", accountSlug: "a-org", projects: [] },
    ];
    const original = [...groups];
    sortOrgGroups(groups);
    expect(groups).toEqual(original);
  });

  it("returns an empty array for an empty group list", () => {
    expect(sortOrgGroups([])).toEqual([]);
  });
});

import { orderSidebarMembers } from "@/lib/sidebar-members";
import {
  sidebarScopeLabel,
  desiredModeForTask,
  sidebarRouteReveal,
  pickArchiveNeighbor,
} from "@/components/app-sidebar-left";
import { type TaskItem } from "@/lib/task-status";
import { tasksPaneMembers } from "@/lib/sidebar-task-view";
import { splitTaskPane } from "@/lib/sidebar-task-view";
import { isAutoUpNext } from "@/lib/sidebar-task-view";
import { followUpParentId } from "@/lib/sidebar-task-view";
import { filterTasksByParticipant } from "@/lib/sidebar-task-view";
import { buildGoalChildTree, goalChildIndentPx } from "@/lib/goal-backlog";
import { foldInMessage, pendingFoldInIds } from "@/lib/fold-in";
import type { CommandOverlayEntry } from "@/lib/command-contract";
import { taskEntityFixture, taskEntityPreset } from "../helpers/task-entity";
import type { TaskEntity } from "@/lib/task-state/entity";
import { useSidebarTaskView } from "@/hooks/use-sidebar-task-view";
import {
  archiveDecisionValue,
  archiveRouteDecision,
  archiveSessionFor,
  buildSidebarTaskTree,
  carryArchiveView,
  decideArchive,
  initialArchiveSession,
  selectSidebarTaskRows,
  sourceTabMarks,
  toggleArchiveView,
  withTreeDescendants,
  type ArchiveSession,
} from "@/lib/sidebar-task-view";
import { dashboardTaskStateBucket } from "@/lib/task-state/dashboard";
import {
  dashboardFromSidebar,
  withProjectSnapshot,
  type DashboardEntry,
  type DashboardProject,
  type DashboardProjectSnapshot,
} from "@/lib/task-dashboard";

interface TaskOverrides extends Omit<Partial<TaskItem>, "id" | "number"> {
  id: string;
  number: number;
  state?: TaskEntity;
}

const makeTask = (over: TaskOverrides): TaskItem => {
  const { state = taskEntityPreset("review"), ...entityOverrides } = over;
  return taskEntityFixture(over.id, {
    ...state,
    projectId: "p1",
    slug: `task-${String(over.number)}`,
    ...entityOverrides,
    participantUserIds: over.participantUserIds ?? [over.createdBy ?? "u-1"],
  });
};

const TASKS_ARCHIVE = "done:tasks:p1";
const WEBHOOK_ARCHIVE = "done:source:webhook:p1";
/** A fresh archive session on the routed task's page. */
function resetArchiveView() {
  sourceBlock.archiveView = initialArchiveSession("/route", "user");
}
const archiveOpen = (key: string) => sourceBlock.archiveView.open.has(key);
const archiveDecisions = () => [...sourceBlock.archiveView.decisions];
/** The archive toggle, clicked. */
function toggleArchive(key: string) {
  sourceBlock.archiveView = toggleArchiveView(sourceBlock.archiveView, key);
}
/** A pane switch away and back (`AppSidebarLeft`): two new sessions. */
function switchPaneAndBack() {
  const { visit, mode } = sourceBlock.archiveView;
  sourceBlock.archiveView = archiveSessionFor(
    archiveSessionFor(sourceBlock.archiveView, visit, "docs"),
    visit,
    mode,
  );
}
/** Arrives on the routed task's page through a row of `key`'s open archive. */
function arriveThroughArchive(key: string) {
  const before = toggleArchiveView(initialArchiveSession("/before", "user"), key);
  sourceBlock.archiveView = archiveSessionFor(
    carryArchiveView(before, key, "/route"),
    "/route",
    "user",
  );
}

describe("ProjectSourceBlock reconciliation and loop groups", () => {
  beforeEach(() => {
    sourceBlock.foreign = new Map();
    sourceBlock.listsSettled = true;
    sourceBlock.tasks = [];
    sourceBlock.archived = [];
    sourceBlock.fetching = false;
    sourceBlock.routeTaskId = "hook";
    sourceBlock.routeProjectId = "p1";
    sourceBlock.routeReveals = new Set();
    resetArchiveView();
    sourceBlock.entities = new Map();
    sourceBlock.refs = [];
    sourceBlock.folds = new Map();
    sourceBlock.foldsLoaded = true;
    sourceBlock.foldsRevalidating = false;
    sourceBlock.foldWrites = [];
    sourceBlock.effects = [];
    sourceBlock.metadata = { sources: ["webhook"], loops: [] };
  });

  function replay(source: TaskSource = "webhook") {
    sourceBlock.effects = [];
    sourceBlock.refIndex = 0;
    const tree = ProjectSourceBlock({
      projectId: "p1",
      slug: "project",
      source,
      routeReveals: sourceBlock.routeReveals,
    });
    for (const effect of sourceBlock.effects) effect();
    return tree;
  }

  function elementWithTestId(
    tree: ReactNode,
    testId: string,
  ): ReactElement<{ children?: ReactNode; "data-testid"?: string }> | undefined {
    let found: ReactElement<{ children?: ReactNode; "data-testid"?: string }> | undefined;
    Children.forEach(tree, (node) => {
      if (!isValidElement<{ children?: ReactNode; "data-testid"?: string; testId?: string }>(node))
        return;
      // `LabelDivider` takes its test id as a prop, not as `data-testid`.
      if (node.props["data-testid"] === testId || node.props.testId === testId) found = node;
      found ??= elementWithTestId(node.props.children, testId);
    });
    return found;
  }

  /** The `trailing` slot of the `TaskRow` for `taskId` inside `tree`. */
  function rowTrailing(tree: ReactNode, taskId: string): ReactNode {
    let trailing: ReactNode;
    let seen = false;
    Children.forEach(tree, (node) => {
      if (seen || !isValidElement<{ children?: ReactNode }>(node)) return;
      if (node.type === TaskRow) {
        const props = node.props as { task: TaskItem; trailing?: ReactNode };
        if (props.task.id === taskId) {
          seen = true;
          trailing = props.trailing;
        }
        return;
      }
      const inner = rowTrailing(node.props.children, taskId);
      if (inner !== undefined) {
        seen = true;
        trailing = inner;
      }
    });
    return trailing;
  }

  it("draws a provider-sourced collab tree without adding its child to the root count", () => {
    const parent = makeTask({ id: "parent", number: 1, source: "webhook", kind: "collab" });
    const child = {
      ...makeTask({ id: "child", number: 2, source: "webhook", title: "Visible linked child" }),
      projectId: "p2",
      parentTaskId: parent.id,
    };
    sourceBlock.tasks = [parent];
    sourceBlock.foreign = new Map([["p2", [child]]]);
    const group = elementWithTestId(replay(), "sidebar-loop-group-p1-none");
    const html = renderToStaticMarkup(group);
    expect(html).toContain("sidebar-task-collab-icon-parent");
    expect(html.match(/Visible linked child/g)).toHaveLength(1);
    const divider = elementWithTestId(group, "sidebar-loop-divider-p1-none");
    expect(divider?.props).toMatchObject({ name: "No loop", count: 1, open: true });
  });

  it("groups live cards by loop head under label dividers", () => {
    const loops = [
      { id: "alert", name: "Alert triage", nextFireAt: null },
      { id: "other", name: "Other", nextFireAt: null },
    ];
    const cards = [
      makeTask({ id: "a", number: 1, source: "webhook", loopId: "alert" }),
      makeTask({ id: "b", number: 2, source: "webhook", loopId: "alert" }),
      makeTask({ id: "c", number: 3, source: "webhook", loopId: null }),
    ];
    expect(
      groupSourceTasks(cards, loops, "webhook").map((group) => ({
        name: group.name,
        ids: group.rows.map((task) => task.id),
        nextFireAt: group.nextFireAt,
      })),
    ).toEqual([
      { name: "Alert triage", ids: ["a", "b"], nextFireAt: null },
      { name: "No loop", ids: ["c"], nextFireAt: null },
    ]);
    sourceBlock.tasks = cards;
    sourceBlock.metadata.loops = loops;
    const tree = replay();
    const first = elementWithTestId(tree, "sidebar-loop-group-p1-alert");
    const second = elementWithTestId(tree, "sidebar-loop-group-p1-none");
    expect(first?.props).toHaveProperty("className", "flex flex-col");
    expect(second?.props).toHaveProperty("className", "flex flex-col");
    expect(elementWithTestId(first, "sidebar-loop-divider-p1-alert")?.props).toMatchObject({
      name: "Alert triage",
      count: 2,
      open: true,
    });
    expect(elementWithTestId(second, "sidebar-loop-divider-p1-none")?.props).toMatchObject({
      name: "No loop",
      count: 1,
    });
  });

  it("folds a loop group through the server folds and hides its rows", () => {
    sourceBlock.routeTaskId = null;
    sourceBlock.metadata.loops = [{ id: "alert", name: "Alert triage", nextFireAt: null }];
    sourceBlock.tasks = [
      makeTask({ id: "a", number: 1, source: "webhook", loopId: "alert", title: "Alert row" }),
      makeTask({ id: "c", number: 3, source: "webhook", loopId: null, title: "Loose row" }),
    ];
    sourceBlock.folds.set("loop:alert", false);
    const tree = replay();
    const closed = elementWithTestId(tree, "sidebar-loop-group-p1-alert");
    const divider = elementWithTestId(closed, "sidebar-loop-divider-p1-alert") as
      | ReactElement<{ open: boolean; onToggle: () => void }>
      | undefined;
    expect(divider?.props.open).toBe(false);
    expect(renderToStaticMarkup(closed)).not.toContain("Alert row");
    expect(renderToStaticMarkup(elementWithTestId(tree, "sidebar-loop-group-p1-none"))).toContain(
      "Loose row",
    );
    divider?.props.onToggle();
    expect(sourceBlock.foldWrites).toEqual([["loop:alert", true]]);
    (
      elementWithTestId(replay(), "sidebar-loop-divider-p1-none") as
        | ReactElement<{ onToggle: () => void }>
        | undefined
    )?.props.onToggle();
    expect(sourceBlock.foldWrites.at(-1)).toEqual(["loop-none:webhook", false]);
  });

  it("reopens a persisted-closed loop group once for the routed task", () => {
    sourceBlock.metadata.loops = [{ id: "alert", name: "Alert triage", nextFireAt: null }];
    sourceBlock.tasks = [makeTask({ id: "hook", number: 1, source: "webhook", loopId: "alert" })];
    sourceBlock.folds.set("loop:alert", false);
    sourceBlock.foldsLoaded = false;
    replay();
    expect(sourceBlock.foldWrites).toEqual([]);
    sourceBlock.foldsLoaded = true;
    replay();
    expect(sourceBlock.foldWrites).toEqual([["loop:alert", true]]);
    sourceBlock.folds.set("loop:alert", false);
    replay();
    expect(sourceBlock.foldWrites).toEqual([["loop:alert", true]]);
    // Leaving the task (Back through the project page) starts a new visit.
    sourceBlock.routeReveals = new Set();
    replay();
    expect(sourceBlock.foldWrites).toEqual([
      ["loop:alert", true],
      ["loop:alert", true],
    ]);
  });

  it("waits for a revalidating cached fold list before revealing", () => {
    sourceBlock.metadata.loops = [{ id: "alert", name: "Alert triage", nextFireAt: null }];
    sourceBlock.tasks = [makeTask({ id: "hook", number: 1, source: "webhook", loopId: "alert" })];
    // Cached open, while the mount's fetch is still in flight.
    sourceBlock.foldsRevalidating = true;
    replay();
    expect(sourceBlock.foldWrites).toEqual([]);
    // The server says another session closed it.
    sourceBlock.folds.set("loop:alert", false);
    sourceBlock.foldsRevalidating = false;
    replay();
    expect(sourceBlock.foldWrites).toEqual([["loop:alert", true]]);
  });

  it("keeps a manual collapse when the pane remounts on the same route", () => {
    sourceBlock.metadata.loops = [{ id: "alert", name: "Alert triage", nextFireAt: null }];
    sourceBlock.tasks = [makeTask({ id: "hook", number: 1, source: "webhook", loopId: "alert" })];
    replay();
    sourceBlock.folds.set("loop:alert", false);
    // A pane switch remounts the block with fresh refs; the visit's set stays.
    sourceBlock.refs = [];
    replay();
    expect(sourceBlock.foldWrites).toEqual([]);
  });

  it("reveals the parent's loop group for a linked-project child route", () => {
    sourceBlock.metadata.loops = [{ id: "alert", name: "Alert triage", nextFireAt: null }];
    const parent = makeTask({
      id: "parent",
      number: 1,
      source: "webhook",
      kind: "collab",
      loopId: "alert",
    });
    const child = {
      ...makeTask({ id: "child", number: 2, source: "webhook" }),
      projectId: "p2",
      parentTaskId: parent.id,
    };
    sourceBlock.tasks = [parent];
    sourceBlock.foreign = new Map([["p2", [child]]]);
    sourceBlock.folds.set("loop:alert", false);
    sourceBlock.routeProjectId = "p2";
    sourceBlock.routeTaskId = child.id;
    replay();
    expect(sourceBlock.foldWrites).toEqual([["loop:alert", true]]);
  });

  it("keeps a manual collapse of an initially open routed group", () => {
    sourceBlock.metadata.loops = [{ id: "alert", name: "Alert triage", nextFireAt: null }];
    sourceBlock.tasks = [makeTask({ id: "hook", number: 1, source: "webhook", loopId: "alert" })];
    replay();
    expect(sourceBlock.foldWrites).toEqual([]);
    sourceBlock.folds.set("loop:alert", false);
    replay();
    expect(sourceBlock.foldWrites).toEqual([]);
  });

  it("reveals again when the routed row lands in another closed group on the same route", () => {
    sourceBlock.metadata.loops = [
      { id: "alert", name: "Alert triage", nextFireAt: null },
      { id: "other", name: "Other", nextFireAt: null },
    ];
    sourceBlock.tasks = [makeTask({ id: "hook", number: 1, source: "webhook", loopId: "alert" })];
    replay();
    expect(sourceBlock.foldWrites).toEqual([]);
    sourceBlock.folds.set("loop:other", false);
    sourceBlock.tasks = [makeTask({ id: "hook", number: 1, source: "webhook", loopId: "other" })];
    replay();
    expect(sourceBlock.foldWrites).toEqual([["loop:other", true]]);
  });

  /** The routed `hook` as both its list card (absent when archived) and its entity. */
  function routeHook(
    state?: Parameters<typeof taskEntityPreset>[0],
    source: TaskSource = "webhook",
  ) {
    const hook = makeTask({
      id: "hook",
      number: 1,
      source,
      ...(state ? { state: taskEntityPreset(state) } : {}),
    });
    sourceBlock.tasks = [hook];
    sourceBlock.entities = new Map([["hook", hook]]);
    return hook;
  }

  it("reveals an archived deep link after a persisted active card reconciles", () => {
    routeHook();
    sourceBlock.fetching = true;
    replay();
    expect(archiveOpen(WEBHOOK_ARCHIVE)).toBe(false);
    expect(archiveDecisions()).toEqual([]);

    routeHook("completed");
    replay();
    expect(archiveOpen(WEBHOOK_ARCHIVE)).toBe(false);
    sourceBlock.fetching = false;
    replay();
    expect(archiveOpen(WEBHOOK_ARCHIVE)).toBe(true);

    toggleArchive(WEBHOOK_ARCHIVE);
    replay();
    expect(archiveOpen(WEBHOOK_ARCHIVE)).toBe(false);
  });

  it("turns a carried archive off for an active card, then still reveals it once archived", () => {
    arriveThroughArchive(WEBHOOK_ARCHIVE);
    routeHook();
    replay();
    expect(archiveOpen(WEBHOOK_ARCHIVE)).toBe(false);
    expect(archiveDecisions()).toEqual([[WEBHOOK_ARCHIVE, "hook:off"]]);
    // A manual re-open holds while the decision stays.
    toggleArchive(WEBHOOK_ARCHIVE);
    replay();
    expect(archiveOpen(WEBHOOK_ARCHIVE)).toBe(true);
    toggleArchive(WEBHOOK_ARCHIVE);
    routeHook("completed");
    replay();
    expect(archiveOpen(WEBHOOK_ARCHIVE)).toBe(true);
    expect(archiveDecisions()).toEqual([[WEBHOOK_ARCHIVE, "hook:on"]]);
  });

  it("keeps a manual archive choice across a remount, never across a pane switch", () => {
    routeHook();
    replay();
    toggleArchive(WEBHOOK_ARCHIVE);
    // A remount within the session (fresh refs) keeps the choice.
    sourceBlock.refs = [];
    replay();
    expect(archiveOpen(WEBHOOK_ARCHIVE)).toBe(true);
    // Switching panes away and back starts a new session: closed, and the
    // live routed card keeps it closed.
    switchPaneAndBack();
    sourceBlock.refs = [];
    replay();
    expect(archiveOpen(WEBHOOK_ARCHIVE)).toBe(false);
  });

  it("keeps a manual toggle made while a held refetch defers the first decision", () => {
    routeHook();
    sourceBlock.fetching = true;
    replay();
    toggleArchive(WEBHOOK_ARCHIVE);
    sourceBlock.fetching = false;
    replay();
    // The click came after arrival: the live card's decision records, nothing moves.
    expect(archiveOpen(WEBHOOK_ARCHIVE)).toBe(true);
    expect(sourceBlock.archiveView.decisions.get(WEBHOOK_ARCHIVE)).toBe("hook:off");
    // A later change still decides.
    routeHook("completed");
    replay();
    routeHook();
    replay();
    expect(archiveOpen(WEBHOOK_ARCHIVE)).toBe(false);
  });

  it("waits for an in-flight list before revealing an archived target", () => {
    sourceBlock.tasks = [];
    sourceBlock.entities = new Map([
      [
        "hook",
        makeTask({
          id: "hook",
          number: 1,
          source: "webhook",
          state: taskEntityPreset("completed"),
        }),
      ],
    ]);
    sourceBlock.fetching = true;
    replay();
    expect(archiveOpen(WEBHOOK_ARCHIVE)).toBe(false);
    expect(archiveDecisions()).toEqual([]);
    sourceBlock.fetching = false;
    replay();
    expect(archiveOpen(WEBHOOK_ARCHIVE)).toBe(true);
  });

  it("leaves another source's archive alone for an archived routed task", () => {
    // An archived Slack task stays open while the user picks the GitHub pane.
    const github = "done:source:github:p1";
    const slack = "done:source:slack:p1";
    sourceBlock.metadata = { sources: ["slack", "github"], loops: [] };
    routeHook("completed", "slack");
    replay("github");
    expect(archiveOpen(github)).toBe(false);
    expect(archiveDecisions()).toEqual([[github, "none"]]);
    toggleArchive(github);
    replay("github");
    expect(archiveOpen(github)).toBe(true);
    replay("slack");
    expect(archiveOpen(slack)).toBe(true);
    expect(archiveDecisions()).toEqual([
      [github, "none"],
      [slack, "hook:on"],
    ]);
  });

  it("lists only the archive while it is on", () => {
    sourceBlock.metadata.loops = [{ id: "alert", name: "Alert triage", nextFireAt: null }];
    sourceBlock.routeTaskId = null;
    sourceBlock.tasks = [makeTask({ id: "live", number: 2, source: "webhook", loopId: "alert" })];
    sourceBlock.archived = [
      makeTask({ id: "old", number: 1, source: "webhook", state: taskEntityPreset("completed") }),
    ];
    expect(elementWithTestId(replay(), "sidebar-loop-group-p1-alert")).toBeDefined();
    expect(elementWithTestId(replay(), "sidebar-source-done-list-webhook-p1")).toBeUndefined();
    toggleArchive(WEBHOOK_ARCHIVE);
    expect(elementWithTestId(replay(), "sidebar-loop-group-p1-alert")).toBeUndefined();
    expect(elementWithTestId(replay(), "sidebar-source-done-list-webhook-p1")).toBeDefined();
  });

  it("drops a Schedule loop whose runs are all archived, whatever its next fire", () => {
    sourceBlock.routeTaskId = null;
    sourceBlock.metadata = {
      sources: ["schedule"],
      loops: [
        { id: "report", name: "Recurring report", nextFireAt: new Date("2026-11-30T11:00:00Z") },
      ],
    };
    sourceBlock.tasks = [
      makeTask({ id: "hook", number: 1, source: "schedule", state: taskEntityPreset("completed") }),
    ];
    expect(elementWithTestId(replay("schedule"), "sidebar-loop-group-p1-report")).toBeUndefined();
  });

  it("trails the next fire on a failed-only group's newest row", () => {
    sourceBlock.routeTaskId = null;
    sourceBlock.metadata = {
      sources: ["schedule"],
      loops: [
        { id: "report", name: "Recurring report", nextFireAt: new Date("2026-11-30T11:00:00Z") },
      ],
    };
    sourceBlock.tasks = [
      makeTask({
        id: "f1",
        number: 1,
        source: "schedule",
        loopId: "report",
        state: taskEntityPreset("failed"),
      }),
      makeTask({
        id: "f2",
        number: 2,
        source: "schedule",
        loopId: "report",
        state: taskEntityPreset("failed"),
      }),
    ];
    const group = elementWithTestId(replay("schedule"), "sidebar-loop-group-p1-report");
    expect(renderToStaticMarkup(group).match(/sidebar-loop-next-fire/g)).toHaveLength(1);
    expect(renderToStaticMarkup(rowTrailing(group, "f2"))).toContain(">in 2h</span>");
    expect(rowTrailing(group, "f1")).toBeUndefined();
  });

  it("trails the next fire on the open run, not a newer failure beside it", () => {
    const open = makeTask({ id: "open", number: 1, source: "schedule", loopId: "report" });
    const failed = makeTask({
      id: "failed",
      number: 2,
      source: "schedule",
      loopId: "report",
      state: taskEntityPreset("failed"),
    });
    expect(scheduleCountdownRowId([])).toBeNull();
    sourceBlock.routeTaskId = null;
    sourceBlock.metadata = {
      sources: ["schedule"],
      loops: [
        { id: "report", name: "Recurring report", nextFireAt: new Date("2026-11-30T11:00:00Z") },
      ],
    };
    sourceBlock.tasks = [open, failed];
    const group = elementWithTestId(replay("schedule"), "sidebar-loop-group-p1-report");
    expect(renderToStaticMarkup(rowTrailing(group, "open"))).toContain(
      'data-testid="sidebar-loop-next-fire"',
    );
    expect(rowTrailing(group, "failed")).toBeUndefined();
  });
});

describe("sidebarFoldsReconciled", () => {
  it("holds a cached fold list until its mount fetch lands, then stays through refetches", async () => {
    const { sidebarFoldsReconciled } = await vi.importActual<
      typeof import("@/hooks/use-sidebar-group-folds")
    >("@/hooks/use-sidebar-group-folds");
    const folds = { folds: {} };
    expect(
      sidebarFoldsReconciled({ data: undefined, isFetching: true, isFetchedAfterMount: false }),
    ).toBe(false);
    expect(
      sidebarFoldsReconciled({ data: folds, isFetching: true, isFetchedAfterMount: false }),
    ).toBe(false);
    expect(
      sidebarFoldsReconciled({ data: folds, isFetching: false, isFetchedAfterMount: false }),
    ).toBe(true);
    expect(
      sidebarFoldsReconciled({ data: folds, isFetching: true, isFetchedAfterMount: true }),
    ).toBe(true);
  });
});

describe("formatScheduleCountdown", () => {
  const now = new Date("2026-11-30T12:00:00Z");
  const at = (iso: string) => formatScheduleCountdown(new Date(iso), now);

  it("counts down in minutes, hours, then days", () => {
    expect(at("2026-11-30T14:00:00Z")).toBe("in 2h");
    expect(at("2026-11-30T12:00:20Z")).toBe("in 1m");
    expect(at("2026-11-30T12:44:10Z")).toBe("in 45m");
    expect(at("2026-11-30T12:59:30Z")).toBe("in 60m");
    expect(at("2026-11-30T13:00:00Z")).toBe("in 1h");
    expect(at("2026-12-01T11:59:00Z")).toBe("in 23h");
    expect(at("2026-12-03T12:00:00Z")).toBe("in 3d");
  });

  it("reports an overdue fire as late", () => {
    expect(at("2026-11-30T11:59:50Z")).toBe("1m late");
    expect(at("2026-11-30T09:30:00Z")).toBe("2h late");
    expect(at("2026-11-28T12:00:00Z")).toBe("2d late");
  });
});

describe("closed goal child route context", () => {
  const goal = () => makeTask({ id: "goal", number: 10, kind: "goal", source: "user" });
  const child = (id: string, closed = true) =>
    makeTask({
      id,
      number: id === "a" ? 2 : 3,
      goalTaskId: "goal",
      parentTaskId: "goal",
      source: "user",
      state: taskEntityPreset(closed ? "completed" : "execute"),
    });
  beforeEach(() => {
    sourceBlock.tasks = [goal(), child("b", false)];
    sourceBlock.entities = new Map([
      ["goal", goal()],
      ["a", child("a")],
      ["b", child("b", false)],
    ]);
    sourceBlock.archived = [child("a")];
    sourceBlock.routeTaskId = "a";
    resetArchiveView();
    sourceBlock.scopeUserId = null;
    sourceBlock.fetching = false;
    sourceBlock.effects = [];
    sourceBlock.entityCalls = [];
    sourceBlock.foreign = new Map();
    sourceBlock.listsSettled = true;
  });
  function replay() {
    sourceBlock.effects = [];
    const tree = ProjectNavBlock({
      projectId: "p1",
      slug: "project",
      mode: "user",
      onSources: vi.fn(),
    });
    for (const effect of sourceBlock.effects) effect();
    const rows: ReactElement<Parameters<typeof TaskRow>[0]>[] = [];
    function visit(nodes: ReactNode) {
      Children.forEach(nodes, (node) => {
        if (!isValidElement<{ children?: ReactNode }>(node)) return;
        if (node.type === TaskRow) rows.push(node as ReactElement<Parameters<typeof TaskRow>[0]>);
        if (node.type === SidebarTaskDescendants) {
          visit(SidebarTaskDescendants(node.props as Parameters<typeof SidebarTaskDescendants>[0]));
        } else visit(node.props.children);
      });
    }
    visit(tree);
    return rows;
  }
  it("turns the archive on when the routed task is archived and off when it is reopened", () => {
    const solo = (state?: Parameters<typeof taskEntityPreset>[0]) =>
      makeTask({ id: "solo", number: 7, ...(state ? { state: taskEntityPreset(state) } : {}) });
    sourceBlock.routeTaskId = "solo";
    sourceBlock.tasks = [solo()];
    sourceBlock.entities.set("solo", solo());
    replay();
    expect(archiveOpen(TASKS_ARCHIVE)).toBe(false);
    // Its Result is accepted on the same visit.
    sourceBlock.tasks = [];
    sourceBlock.entities.set("solo", solo("completed"));
    sourceBlock.archived = [solo("completed")];
    replay();
    expect(archiveOpen(TASKS_ARCHIVE)).toBe(true);
    // A follow-up message reopens it: the live row must be on screen again.
    sourceBlock.tasks = [solo()];
    sourceBlock.entities.set("solo", solo());
    sourceBlock.archived = [];
    replay();
    expect(archiveOpen(TASKS_ARCHIVE)).toBe(false);
    expect(archiveDecisions()).toEqual([[TASKS_ARCHIVE, "solo:off"]]);
  });
  it("flips each time the row owning a closed child changes: parent, child, parent", () => {
    // The pin hangs under the live goal row.
    replay();
    expect(archiveDecisions()).toEqual([[TASKS_ARCHIVE, "goal:off"]]);
    // The child is detached from its goal: an archived root this archive lists.
    sourceBlock.entities.set("a", { ...child("a"), goalTaskId: null, parentTaskId: null });
    replay();
    expect(archiveOpen(TASKS_ARCHIVE)).toBe(true);
    // Back under its goal: the goal's row owns the route again.
    sourceBlock.entities.set("a", child("a"));
    replay();
    expect(archiveOpen(TASKS_ARCHIVE)).toBe(false);
    expect(archiveDecisions()).toEqual([[TASKS_ARCHIVE, "goal:off"]]);
  });
  it("pins and highlights a cold deep link without fetching Done", () => {
    const rows = replay();
    expect(rows.map((row) => row.props.task.id)).toEqual(["goal", "b", "a"]);
    expect(rows.at(-1)?.props).toMatchObject({ isActive: true, dim: true, variant: "goal-child" });
    expect(sourceBlock.doneEnabled).toBe(false);
    expect(archiveOpen(TASKS_ARCHIVE)).toBe(false);
  });
  it("renders a same-project goal and its closed grandchild once inside the collab tree", () => {
    const parent = makeTask({ id: "collab", number: 11, kind: "collab", source: "user" });
    const nestedGoal = { ...goal(), parentTaskId: parent.id };
    sourceBlock.tasks = [parent, nestedGoal, child("b", false)];
    sourceBlock.entities.set(nestedGoal.id, nestedGoal);
    const rows = replay();
    expect(rows.map((row) => row.props.task.id)).toEqual(["collab", "goal", "b", "a"]);
    expect(rows[1]?.props).toMatchObject({ depth: 1, variant: "goal-child" });
    expect(rows.at(-1)?.props).toMatchObject({ depth: 2, isActive: true, dim: true });
    expect(archiveOpen(TASKS_ARCHIVE)).toBe(false);
  });
  it("keeps rows on screen and Done shut until a linked parent's list answers, then pins", () => {
    const linked = makeTask({
      id: "linked",
      number: 5,
      parentTaskId: "remote-collab",
      source: "user",
      state: taskEntityPreset("completed"),
    });
    sourceBlock.entities.set(linked.id, linked);
    sourceBlock.routeTaskId = linked.id;
    sourceBlock.listsSettled = false;
    const pending = useSidebarTaskView("p1");
    expect(pending.pinPending).toBe(true);
    expect(pending.rowsPending).toBe(false);
    expect(pending.rows?.map(({ task }) => task.id)).toEqual(["goal", "b"]);
    replay();
    expect(archiveOpen(TASKS_ARCHIVE)).toBe(false);
    expect(archiveDecisions()).toEqual([]);

    const remote = {
      ...makeTask({ id: "remote-collab", number: 1, kind: "collab", source: "user" }),
      projectId: "p2",
    };
    sourceBlock.foreign = new Map([["p2", [remote]]]);
    sourceBlock.listsSettled = true;
    const settled = useSidebarTaskView("p1");
    expect(settled.pinPending).toBe(false);
    expect(settled.taskTree.pinned).toEqual({ parentTaskId: remote.id, childTaskId: linked.id });
    replay();
    expect(archiveOpen(TASKS_ARCHIVE)).toBe(false);
    // The child's own project decides nothing: its root holds it elsewhere.
    expect(archiveDecisions()).toEqual([[TASKS_ARCHIVE, "none"]]);
    // The root's project draws it live, so that project's archive turns off.
    sourceBlock.effects = [];
    ProjectNavBlock({
      projectId: "p2",
      slug: "remote",
      mode: "user",
      onSources: vi.fn(),
    });
    for (const effect of sourceBlock.effects) effect();
    expect(archiveDecisions()).toEqual([
      [TASKS_ARCHIVE, "none"],
      ["done:tasks:p2", "remote-collab:off"],
    ]);
    expect(useSidebarTaskView("p2").rows?.map(({ task, parentId }) => [task.id, parentId])).toEqual(
      [
        [remote.id, null],
        [linked.id, remote.id],
      ],
    );
  });
  it("bolds a linked collab draft until its own project's seen row reaches its text", () => {
    const parent = makeTask({ id: "collab", number: 11, kind: "collab", source: "user" });
    const linked = {
      ...makeTask({ id: "linked", number: 2418, source: "user", phase: "setup", textSeq: 3 }),
      projectId: "p2",
      parentTaskId: parent.id,
    };
    sourceBlock.tasks = [parent];
    // An independent root in a third project sits in the global tree, not this pane.
    const elsewhere = {
      ...makeTask({ id: "elsewhere", number: 9, source: "user" }),
      projectId: "p3",
    };
    sourceBlock.foreign = new Map([
      ["p2", [linked]],
      ["p3", [elsewhere]],
    ]);
    sourceBlock.routeTaskId = null;
    const unseenOf = () => {
      sourceBlock.seenQueried = [];
      return replay().find((row) => row.props.task.id === linked.id)?.props.unseen;
    };
    // Its project's rows are still loading: never bold on a guess.
    sourceBlock.seen = new Map([["p2", undefined]]);
    expect(unseenOf()).toBe(false);
    // Only the pane's own project and the projects its rows come from.
    expect([...new Set(sourceBlock.seenQueried)]).toEqual(["p1", "p2"]);
    // A row in the pane's own project list is not the linked task's.
    sourceBlock.seen = new Map([
      ["p1", [{ taskId: linked.id, seenSeq: 3 }]],
      ["p2", []],
    ]);
    expect(unseenOf()).toBe(true);
    sourceBlock.seen = new Map([["p2", [{ taskId: linked.id, seenSeq: 2 }]]]);
    expect(unseenOf()).toBe(true);
    sourceBlock.seen = new Map([["p2", [{ taskId: linked.id, seenSeq: 3 }]]]);
    expect(unseenOf()).toBe(false);
    sourceBlock.seen = new Map();
  });
  it("waits for route eligibility before deciding Done auto-reveal", () => {
    sourceBlock.entities.delete("a");
    replay();
    // An unresolved route decides none, which opens nothing.
    expect(archiveOpen(TASKS_ARCHIVE)).toBe(false);
    expect(archiveDecisions()).toEqual([[TASKS_ARCHIVE, "none"]]);
    sourceBlock.entities.set("a", child("a"));
    replay();
    expect(archiveOpen(TASKS_ARCHIVE)).toBe(false);
    expect(archiveDecisions()).toEqual([[TASKS_ARCHIVE, "goal:off"]]);
  });
  it("still reveals Done for an ordinary closed task once eligibility is known", () => {
    sourceBlock.entities.set(
      "a",
      makeTask({ id: "a", number: 2, state: taskEntityPreset("completed") }),
    );
    replay();
    expect(archiveOpen(TASKS_ARCHIVE)).toBe(true);
  });
  it("turns a carried archive off for a live routed task; a manual re-open holds for the session", () => {
    // The live goal is a root row of the pane.
    sourceBlock.routeTaskId = "goal";
    arriveThroughArchive(TASKS_ARCHIVE);
    replay();
    expect(archiveOpen(TASKS_ARCHIVE)).toBe(false);
    expect(archiveDecisions()).toEqual([[TASKS_ARCHIVE, "goal:off"]]);
    toggleArchive(TASKS_ARCHIVE);
    replay();
    expect(archiveOpen(TASKS_ARCHIVE)).toBe(true);
    // Switching panes away and back is a new session: closed again.
    switchPaneAndBack();
    replay();
    expect(archiveOpen(TASKS_ARCHIVE)).toBe(false);
  });
  it("leaves the Tasks archive alone for an archived task of another pane", () => {
    const slack = makeTask({
      id: "s",
      number: 7,
      source: "slack",
      state: taskEntityPreset("completed"),
    });
    sourceBlock.entities.set(slack.id, slack);
    sourceBlock.routeTaskId = slack.id;
    replay();
    expect(archiveOpen(TASKS_ARCHIVE)).toBe(false);
    toggleArchive(TASKS_ARCHIVE);
    replay();
    expect(archiveOpen(TASKS_ARCHIVE)).toBe(true);
    expect(archiveDecisions()).toEqual([[TASKS_ARCHIVE, "none"]]);
  });
  it("never highlights the pinned child's archive row, and turns the archive off for its pin", () => {
    arriveThroughArchive(TASKS_ARCHIVE);
    // Archive view: the done rows alone; the pinned child's own row is not the selection.
    const archiveRows = replay().filter((row) => row.props.task.id === "a");
    expect(archiveRows.map((row) => row.props.isActive)).toEqual([false]);
    // The pin hangs under the live goal row, so the session turns the archive off.
    expect(archiveOpen(TASKS_ARCHIVE)).toBe(false);
    expect(archiveDecisions()).toEqual([[TASKS_ARCHIVE, "goal:off"]]);
    const liveRows = replay().filter((row) => row.props.task.id === "a");
    expect(liveRows.map((row) => row.props.isActive)).toEqual([true]);
  });
  it("removes A when routing to B, and restores A on back navigation", () => {
    expect(replay().filter((row) => row.props.task.id === "a")).toHaveLength(1);
    sourceBlock.routeTaskId = "b";
    expect(replay().filter((row) => row.props.task.id === "a")).toHaveLength(0);
    sourceBlock.routeTaskId = "a";
    expect(replay().filter((row) => row.props.task.id === "a")).toHaveLength(1);
  });
  it("loads a closed parent as one context row, outside persisted groups", () => {
    sourceBlock.tasks = [child("b", false)];
    sourceBlock.entities.set(
      "goal",
      makeTask({
        id: "goal",
        number: 10,
        kind: "goal",
        source: "user",
        state: taskEntityPreset("completed"),
      }),
    );
    // The open child of a no longer active goal is a root of its own.
    const rows = replay();
    expect(rows.map((row) => row.props.task.id)).toEqual(["b", "goal", "a"]);
    expect(rows[1]?.props.dnd).toBeUndefined();
    expect(sourceBlock.entityCalls).toContainEqual({ id: "goal", enabled: true });
  });
  it("keeps the live view for an archived route-context parent, even with the archive on", () => {
    sourceBlock.tasks = [child("b", false)];
    sourceBlock.entities.set(
      "goal",
      makeTask({
        id: "goal",
        number: 10,
        kind: "goal",
        source: "user",
        state: taskEntityPreset("completed"),
      }),
    );
    arriveThroughArchive(TASKS_ARCHIVE);
    replay();
    expect(archiveOpen(TASKS_ARCHIVE)).toBe(false);
    expect(archiveDecisions()).toEqual([[TASKS_ARCHIVE, "goal:off"]]);
    expect(replay().map((row) => row.props.task.id)).toEqual(["b", "goal", "a"]);
  });
  it("routes an archived Slack collab's closed child to the Tasks pane's context row", () => {
    const collab = makeTask({
      id: "collab",
      number: 10,
      kind: "collab",
      source: "slack",
      state: taskEntityPreset("completed"),
    });
    // The open sibling keeps the archived collab in the active list response.
    const open = { ...child("b", false), goalTaskId: null, parentTaskId: collab.id };
    const closed = { ...child("a"), goalTaskId: null, parentTaskId: collab.id };
    sourceBlock.tasks = [collab, open];
    sourceBlock.entities = new Map([
      [collab.id, collab],
      [closed.id, closed],
      [open.id, open],
    ]);
    const onSources = vi.fn<Parameters<typeof ProjectNavBlock>[0]["onSources"]>();
    const nestedRoute = () => {
      sourceBlock.effects = [];
      ProjectNavBlock({
        projectId: "p1",
        slug: "project",
        mode: "user",
        onSources,
      });
      for (const effect of sourceBlock.effects) effect();
      return onSources.mock.calls.at(-1)?.[1].nestedRoute;
    };
    // While the collab is still unarchived the pin is drawn in its Slack pane.
    const live = makeTask({
      id: "collab",
      number: 10,
      kind: "collab",
      source: "slack",
      state: taskEntityPreset("failed"),
    });
    sourceBlock.tasks = [live, open];
    sourceBlock.entities.set(collab.id, live);
    expect(nestedRoute()).toMatchObject({ taskId: "a", rootId: collab.id, source: "slack" });
    // Archived on the same route: only the Tasks pane draws it now.
    sourceBlock.tasks = [collab, open];
    sourceBlock.entities.set(collab.id, collab);
    expect(nestedRoute()).toMatchObject({ taskId: "a", rootId: collab.id, source: "user" });
    expect(replay().map((row) => row.props.task.id)).toEqual(["b", "collab", "a"]);
  });
  it("renders a source-excluded parent once as route context", () => {
    const parent = makeTask({ id: "goal", number: 10, kind: "goal", source: "webhook" });
    sourceBlock.tasks[0] = parent;
    sourceBlock.entities.set("goal", parent);
    const rows = replay();
    expect(rows.map((row) => row.props.task.id)).toEqual(["goal", "b", "a"]);
    expect(rows[0]?.props.dnd).toBeUndefined();
  });
  it("does not duplicate an unarchived failed parent as an Up next root", () => {
    const parent = makeTask({
      id: "goal",
      number: 10,
      kind: "goal",
      source: "user",
      state: taskEntityPreset("failed"),
    });
    sourceBlock.tasks[0] = parent;
    sourceBlock.entities.set("goal", parent);
    const rows = replay();
    expect(rows.map((row) => row.props.task.id)).toEqual(["goal", "b", "a"]);
    expect(rows[0]?.props.dnd).toBeUndefined();
  });
  it("renders a scope-excluded parent as one route-context row", () => {
    sourceBlock.scopeUserId = "another-user";
    expect(replay().map((row) => row.props.task.id)).toEqual(["goal", "a"]);
  });
  it("pins an unarchived failed child by closed phase", () => {
    const failed = makeTask({
      id: "a",
      number: 2,
      goalTaskId: "goal",
      parentTaskId: "goal",
      state: taskEntityPreset("failed"),
    });
    sourceBlock.entities.set("a", failed);
    sourceBlock.tasks.push(failed);
    expect(replay().at(-1)?.props).toMatchObject({ task: { id: "a" }, dim: true, isActive: true });
  });
  it("disables entity reads with empty-safe inputs off a task route", () => {
    sourceBlock.routeTaskId = null;
    replay();
    expect(sourceBlock.entityCalls).toEqual([
      { id: "", enabled: false },
      { id: "", enabled: false },
    ]);
  });
});

describe("archiving a row from the Tasks pane", () => {
  const archive = sourceBlock.archive;
  const invalidations = () => [
    archive.listInvalidate,
    archive.countDoneInvalidate,
    archive.listDoneInvalidate,
  ];
  function archiveOptions() {
    sourceBlock.tasks = [];
    sourceBlock.entities = new Map();
    sourceBlock.archived = [];
    sourceBlock.foreign = new Map();
    sourceBlock.effects = [];
    archive.mutationOptions = [];
    ProjectNavBlock({
      projectId: "p1",
      slug: "project",
      mode: "user",
      onSources: vi.fn(),
    });
    const options = archive.mutationOptions.find((candidate) => candidate.onError);
    if (!options?.onError || !options.onSuccess) throw new Error("no archive mutation");
    return { onError: options.onError, onSuccess: options.onSuccess };
  }
  beforeEach(() => {
    vi.spyOn(toast, "error").mockImplementation(() => "toast");
    archive.settle.mockReset();
    archive.heal.mockReset().mockResolvedValue(undefined);
    for (const invalidate of invalidations()) invalidate.mockReset().mockResolvedValue(undefined);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    ["heals the row", undefined],
    ["refreshes the lists even when the heal fails", new Error("offline")],
  ])("a conflict on a task already closed elsewhere %s", async (_label, healFailure) => {
    if (healFailure) archive.heal.mockRejectedValue(healFailure);
    const message = "abandon is no longer offered: task is already closed (abandoned)";
    archiveOptions().onError({ message, data: { code: "CONFLICT" } }, { id: "x" });
    await Promise.resolve();
    expect(archive.settle).toHaveBeenCalledWith("x");
    expect(toast.error).toHaveBeenCalledWith(message);
    expect(archive.heal).toHaveBeenCalledWith({ projectId: "p1", taskId: "x" });
    for (const invalidate of invalidations()) {
      expect(invalidate).toHaveBeenCalledWith({ projectId: "p1" });
    }
  });

  it("only settles and reports any other failure", () => {
    archiveOptions().onError(
      { message: "boom", data: { code: "INTERNAL_SERVER_ERROR" } },
      { id: "x" },
    );
    expect(archive.settle).toHaveBeenCalledWith("x");
    expect(toast.error).toHaveBeenCalledWith("boom");
    expect(archive.heal).not.toHaveBeenCalled();
    for (const invalidate of invalidations()) expect(invalidate).not.toHaveBeenCalled();
  });

  it("refreshes the project's lists before settling a success", async () => {
    await archiveOptions().onSuccess(undefined, { id: "x" });
    for (const invalidate of invalidations()) {
      expect(invalidate).toHaveBeenCalledWith({ projectId: "p1" });
    }
    expect(archive.settle).toHaveBeenCalledWith("x");
  });
});

describe("home dashboard parity with the Tasks pane", () => {
  const me = "u-me";
  const other = "u-other";
  const at = (
    id: string,
    number: number,
    state: TaskEntity,
    over: Omit<TaskOverrides, "id" | "number" | "state"> = {},
  ) => makeTask({ id, number, state, source: "user", createdBy: me, ...over });
  const fixture = (): TaskItem[] => [
    at("running", 1, taskEntityPreset("execute")),
    at("review", 2, taskEntityPreset("review")),
    at("dormant", 3, taskEntityPreset("dormant")),
    at("awaiting-plan", 4, taskEntityPreset("plan", { planGate: "awaiting_user" })),
    at("failed", 5, taskEntityPreset("failed")),
    at("failed-archived", 6, taskEntityPreset("failed", { errorArchived: true })),
    at("completed", 7, taskEntityPreset("completed")),
    at("setup", 8, taskEntityPreset("setup")),
    at("goal", 9, taskEntityPreset("execute"), { kind: "goal" }),
    at("goal-child", 10, taskEntityPreset("execute"), { goalTaskId: "goal", parentTaskId: "goal" }),
    at("goal-child-setup", 11, taskEntityPreset("setup"), {
      goalTaskId: "goal",
      parentTaskId: "goal",
    }),
    at("goal-child-done", 12, taskEntityPreset("completed"), {
      goalTaskId: "goal",
      parentTaskId: "goal",
    }),
    at("follow-up", 13, taskEntityPreset("setup"), { relatedTaskId: "running" }),
    at("manager", 14, taskEntityPreset("execute"), { kind: "manager" }),
    at("collab", 15, taskEntityPreset("review"), { kind: "collab" }),
    at("theirs", 16, taskEntityPreset("execute"), { createdBy: other }),
    at("webhook", 17, taskEntityPreset("execute"), { source: "webhook" }),
    at("theirs-setup", 18, taskEntityPreset("setup"), { createdBy: other }),
  ];
  const project = (id: string): DashboardProject => ({ id, slug: id, accountSlug: "acme" });
  beforeEach(() => {
    sourceBlock.tasks = fixture();
    sourceBlock.foreign = new Map();
    sourceBlock.listsSettled = true;
    sourceBlock.entities = new Map();
    sourceBlock.archived = [];
    sourceBlock.routeTaskId = null;
    resetArchiveView();
    sourceBlock.scopeUserId = me;
    sourceBlock.fetching = false;
    sourceBlock.effects = [];
  });

  /** The pane as rendered: each root row with the nested rows after it. */
  function paneTree(projectId = "p1", active?: string[]): { id: string; children: string[] }[] {
    sourceBlock.effects = [];
    const tree = ProjectNavBlock({
      projectId,
      slug: projectId,
      mode: "user",
      onSources: vi.fn(),
    });
    const roots: { id: string; children: string[] }[] = [];
    function visit(nodes: ReactNode) {
      Children.forEach(nodes, (node) => {
        if (!isValidElement<{ children?: ReactNode }>(node)) return;
        if (node.type === TaskRow) {
          const props = node.props as Parameters<typeof TaskRow>[0];
          if (props.isActive) active?.push(props.task.id);
          if (props.variant === "goal-child" || props.variant === "nested") {
            roots.at(-1)?.children.push(props.task.id);
          } else roots.push({ id: props.task.id, children: [] });
        }
        if (node.type === SidebarTaskDescendants) {
          visit(SidebarTaskDescendants(node.props as Parameters<typeof SidebarTaskDescendants>[0]));
        } else visit(node.props.children);
      });
    }
    visit(tree);
    return roots;
  }

  function useProjectSnapshot(projectId: string): DashboardProjectSnapshot {
    const view = useSidebarTaskView(projectId);
    if (!view.rows) throw new Error("pane rows pending");
    return { project: project(projectId), rows: view.rows, taskById: view.taskById };
  }

  function dashboardTree(
    projects: DashboardProject[],
    registry: Record<string, DashboardProjectSnapshot>,
  ) {
    const data = dashboardFromSidebar(projects, registry);
    if (!data) return undefined;
    const tree = (entries: DashboardEntry[]) =>
      entries.map((entry) => ({
        id: entry.task.id,
        children: entry.children.map((c) => c.task.id),
      }));
    return {
      attention: tree(data.attention),
      review: tree(data.review),
      running: tree(data.running),
    };
  }

  function useParityCheck() {
    const pane = paneTree();
    const dashboard = dashboardTree([project("p1")], { p1: useProjectSnapshot("p1") });
    if (!dashboard) throw new Error("dashboard pending");
    const byId = new Map(sourceBlock.tasks.map((task) => [task.id, task]));
    const expected = pane.filter((root) => {
      const task = byId.get(root.id);
      return task !== undefined && dashboardTaskStateBucket(task) !== null;
    });
    const actual = [...dashboard.attention, ...dashboard.review, ...dashboard.running];
    const sortById = (rows: { id: string; children: string[] }[]) =>
      [...rows].sort((a, b) => a.id.localeCompare(b.id));
    expect(sortById(actual)).toEqual(sortById(expected));
    return { pane, dashboard };
  }

  it("keeps the collab-to-goal tree ordered and routes the grandchild in its own project", () => {
    const parent = at("parent", 1, taskEntityPreset("failed"), { kind: "collab" });
    const goal = {
      ...at("nested-goal", 2, taskEntityPreset("execute"), { kind: "goal" }),
      projectId: "p2",
    };
    const leaf = {
      ...at("recovery", 3, taskEntityPreset("failed"), {
        goalTaskId: goal.id,
        parentTaskId: goal.id,
      }),
      projectId: "p2",
    };
    const pin = {
      ...at("pinned", 4, taskEntityPreset("completed"), { parentTaskId: goal.id }),
      projectId: "p2",
    };
    sourceBlock.tasks = [parent, { ...goal, parentTaskId: parent.id }, leaf];
    sourceBlock.entities = new Map([[pin.id, pin]]);
    sourceBlock.routeTaskId = pin.id;
    try {
      expect(paneTree()).toEqual([{ id: parent.id, children: [goal.id, leaf.id, pin.id] }]);
      const snapshot = useProjectSnapshot("p1");
      expect(
        snapshot.rows.map(({ task, parentId, contextOnly }) => [task.id, parentId, contextOnly]),
      ).toEqual([
        [parent.id, null, false],
        [goal.id, parent.id, false],
        [leaf.id, goal.id, false],
        [pin.id, goal.id, true],
      ]);
      const p2 = project("p2");
      const dashboard = dashboardFromSidebar([snapshot.project, p2], {
        p1: snapshot,
        p2: { project: p2, rows: [], taskById: new Map() },
      });
      expect(
        dashboard?.attention[0]?.children.map(({ task, depth, project }) => [
          task.id,
          depth,
          project.id,
        ]),
      ).toEqual([
        [goal.id, 1, "p2"],
        [leaf.id, 2, "p2"],
      ]);
    } finally {
      sourceBlock.entities = new Map();
    }
  });

  it("draws a linked goal's closed child once, under the foreign collab, whatever answers first", () => {
    const collab = {
      ...at("remote-collab", 1, taskEntityPreset("execute"), { kind: "collab" }),
      projectId: "pA",
    };
    const goal = at("linked-goal", 2, taskEntityPreset("execute"), {
      kind: "goal",
      parentTaskId: collab.id,
    });
    const done = at("goal-done-child", 3, taskEntityPreset("completed"), {
      goalTaskId: goal.id,
      parentTaskId: goal.id,
    });
    sourceBlock.tasks = [goal];
    sourceBlock.entities = new Map([[done.id, done]]);
    sourceBlock.routeTaskId = done.id;
    sourceBlock.scopeUserId = null;
    try {
      // The goal and its child answer before the collab's project list.
      sourceBlock.listsSettled = false;
      const early: string[] = [];
      expect(paneTree("p1", early)).toEqual([]);
      expect(early).toEqual([]);
      expect(archiveOpen(TASKS_ARCHIVE)).toBe(false);

      sourceBlock.foreign = new Map([["pA", [collab]]]);
      sourceBlock.listsSettled = true;
      const active: string[] = [];
      expect(paneTree("p1", active)).toEqual([]);
      expect(paneTree("pA", active)).toEqual([{ id: collab.id, children: [goal.id, done.id] }]);
      expect(active).toEqual([done.id]);
      expect(archiveOpen(TASKS_ARCHIVE)).toBe(false);
    } finally {
      sourceBlock.entities = new Map();
    }
  });

  it("lists exactly the pane's active roots that have a bucket, children nested", () => {
    const { pane, dashboard } = useParityCheck();
    // Null-bucket roots (never started, dormant) stay in the pane only.
    expect(pane.map((root) => root.id)).toEqual(
      expect.arrayContaining(["setup", "dormant", "running"]),
    );
    expect(dashboard).toEqual({
      attention: [
        { id: "failed", children: [] },
        { id: "awaiting-plan", children: [] },
      ],
      review: [
        { id: "collab", children: [] },
        { id: "review", children: [] },
      ],
      running: [
        { id: "manager", children: [] },
        { id: "goal", children: ["goal-child-setup", "goal-child"] },
        { id: "running", children: ["follow-up"] },
      ],
    });
  });

  it("follows a scope switch to a teammate and to everyone", () => {
    sourceBlock.scopeUserId = other;
    const { dashboard } = useParityCheck();
    expect(dashboard.running.map((row) => row.id)).toEqual(["theirs"]);
    expect([...dashboard.attention, ...dashboard.review]).toEqual([]);

    sourceBlock.scopeUserId = null;
    const everyone = useParityCheck().dashboard;
    expect(everyone.running.map((row) => row.id)).toEqual(["theirs", "manager", "goal", "running"]);
  });

  it("hides a follow-up whose fold-in is in flight, like the pane", () => {
    const view = useSidebarTaskView("p1");
    const rows = selectSidebarTaskRows({
      groups: view.groups,
      labelIds: view.labelIds,
      scopeUserId: me,
      pendingFoldIns: new Set(["follow-up"]),
      contextParent: null,
      tree: view.taskTree,
    });
    expect(rows.find((row) => row.task.id === "follow-up")).toBeUndefined();
    expect(rows.find((row) => row.task.id === "goal-child")).toMatchObject({ parentId: "goal" });
  });

  it("drops route context rows from the dashboard", () => {
    const goal = at("closed-goal", 30, taskEntityPreset("completed"), { kind: "goal" });
    const closedChild = at("closed-child", 31, taskEntityPreset("completed"), {
      goalTaskId: "closed-goal",
      parentTaskId: "closed-goal",
    });
    const rows = selectSidebarTaskRows({
      groups: useSidebarTaskView("p1").groups,
      labelIds: [],
      scopeUserId: me,
      pendingFoldIns: new Set(),
      contextParent: goal,
      tree: buildSidebarTaskTree({
        tasks: sourceBlock.tasks,
        routedTask: closedChild,
        routedParent: goal,
        settled: true,
      }),
    });
    expect(rows.slice(-2)).toEqual([
      { task: goal, parentId: null, contextOnly: true },
      { task: closedChild, parentId: "closed-goal", contextOnly: true, depth: 1 },
    ]);
    const data = dashboardFromSidebar([project("p1")], {
      p1: { project: project("p1"), rows, taskById: new Map() },
    });
    const ids = [...(data?.attention ?? []), ...(data?.running ?? [])].map((e) => e.task.id);
    expect(ids).not.toContain("closed-goal");
  });

  it("waits for every project, and forgets a removed project", () => {
    const p1 = useProjectSnapshot("p1");
    sourceBlock.tasks = [
      at("p2-running", 40, taskEntityPreset("execute"), { projectId: "p2" }),
      at("p2-setup", 41, taskEntityPreset("setup"), { projectId: "p2" }),
    ];
    const p2 = useProjectSnapshot("p2");
    const both = [project("p1"), project("p2")];
    let registry = withProjectSnapshot({}, "p1", p1);
    // A project still loading its pane keeps the skeleton.
    expect(dashboardFromSidebar(both, registry)).toBeUndefined();
    expect(dashboardFromSidebar(undefined, registry)).toBeUndefined();
    registry = withProjectSnapshot(registry, "p2", p2);
    expect(withProjectSnapshot(registry, "p2", p2)).toBe(registry);
    expect(dashboardTree(both, registry)?.running.map((row) => row.id)).toEqual([
      "p2-running",
      "manager",
      "goal",
      "running",
    ]);
    // Removed from `project.list` before its collector's cleanup ran.
    expect(dashboardTree([project("p1")], registry)?.running.map((row) => row.id)).toEqual([
      "manager",
      "goal",
      "running",
    ]);
    registry = withProjectSnapshot(registry, "p2", undefined);
    expect(Object.keys(registry)).toEqual(["p1"]);
    expect(withProjectSnapshot(registry, "p2", undefined)).toBe(registry);
    expect(dashboardFromSidebar([], {})).toEqual({ attention: [], review: [], running: [] });
  });
});

describe("buildSidebarTaskTree", () => {
  const task = (id: string, number: number, over: Omit<TaskOverrides, "id" | "number"> = {}) =>
    makeTask({ id, number, source: "user", ...over });
  const collab = task("collab", 1, { kind: "collab" });
  const goal = task("goal", 2, { kind: "goal" });
  const linked = { ...task("linked", 3, { parentTaskId: "collab" }), projectId: "p2" };
  const goalChild = task("goal-child", 4, { goalTaskId: "goal", parentTaskId: "goal" });
  const older = task("older", 5, { parentTaskId: "goal", createdBy: "me" });

  it("nests collab children across projects and goal children by parent, newest first", () => {
    const tree = buildSidebarTaskTree({
      tasks: [collab, goal, linked, goalChild, older],
      settled: true,
    });
    expect(tree.children.get("collab")?.map((t) => t.id)).toEqual(["linked"]);
    expect(tree.children.get("goal")?.map((t) => t.id)).toEqual(["older", "goal-child"]);
    expect([...tree.nested].sort()).toEqual(["goal-child", "linked", "older"]);
    expect(tree.byId.get("linked")).toBe(linked);
  });

  it("keeps an active child of an inactive parent a root, and holds an unresolved one until settled", () => {
    const closedGoal = task("goal", 2, { kind: "goal", state: taskEntityPreset("completed") });
    expect(
      buildSidebarTaskTree({ tasks: [closedGoal, goalChild], settled: true }).nested.size,
    ).toBe(0);
    expect([...buildSidebarTaskTree({ tasks: [linked], settled: false }).nested]).toEqual([
      "linked",
    ]);
    expect(buildSidebarTaskTree({ tasks: [linked], settled: true }).nested.size).toBe(0);
  });

  it("nests untriaged drafts under their creator, else their nearest active owner, once", () => {
    const outer = task("outer", 10, { kind: "collab" });
    const inner = task("inner", 11, { kind: "collab", parentTaskId: "outer" });
    const creator = task("creator", 12, { parentTaskId: "inner" });
    const draft = task("draft", 13, { relatedTaskId: "creator" });
    const plain = task("plain", 14, { relatedTaskId: "creator" });
    const backlog = [
      { taskId: "draft", parentTaskId: "creator", ownerTaskId: "outer", ownerDepth: 3 },
      { taskId: "draft", parentTaskId: "creator", ownerTaskId: "inner", ownerDepth: 2 },
    ];
    const tree = buildSidebarTaskTree({
      tasks: [outer, inner, creator, draft, plain],
      backlog,
      settled: true,
    });
    expect(tree.children.get("creator")?.map((t) => t.id)).toEqual(["draft"]);
    expect(tree.nested.has("draft")).toBe(true);
    expect(tree.nested.has("plain")).toBe(false);
    expect(tree.children.get("inner")?.map((t) => t.id)).toEqual(["creator"]);
    // The creator is gone: the inner owner holds the draft, exactly once.
    const orphaned = buildSidebarTaskTree({
      tasks: [outer, inner, draft],
      backlog,
      settled: true,
    });
    expect(orphaned.children.get("inner")?.map((t) => t.id)).toEqual(["draft"]);
    expect(orphaned.children.get("outer")?.map((t) => t.id)).toEqual(["inner"]);
    // No owner is active: the draft stays out of every tree.
    expect(
      buildSidebarTaskTree({ tasks: [draft], backlog, settled: true }).nested.has("draft"),
    ).toBe(false);
  });

  it("scopes a pane's pool to its own cards and their descendants", () => {
    const unrelated = { ...task("unrelated", 9), projectId: "p3" };
    const tree = buildSidebarTaskTree({ tasks: [collab, linked, unrelated], settled: true });
    const pool = withTreeDescendants(new Map([[collab.id, collab]]), tree);
    expect([...pool.keys()].sort()).toEqual(["collab", "linked"]);
  });

  it("keeps a listed archived parent's active child a root before other lists settle", () => {
    const archivedGoal = task("goal", 2, {
      kind: "goal",
      state: taskEntityPreset("failed"),
      errorArchived: true,
    });
    const failedChild = task("goal-child", 4, {
      parentTaskId: "goal",
      relatedTaskId: "goal",
      state: taskEntityPreset("failed"),
    });
    const tree = buildSidebarTaskTree({ tasks: [archivedGoal, failedChild], settled: false });
    expect(tree.nested.size).toBe(0);
    expect(tree.children.size).toBe(0);
  });

  it("nests only open and unarchived failed children", () => {
    const done = task("done", 6, { parentTaskId: "goal", state: taskEntityPreset("completed") });
    const failed = task("failed", 7, { parentTaskId: "goal", state: taskEntityPreset("failed") });
    const tree = buildSidebarTaskTree({ tasks: [goal, done, failed], settled: true });
    expect(tree.children.get("goal")?.map((t) => t.id)).toEqual(["failed"]);
  });

  it("pins a closed route under its active parent, owned by the topmost ancestor", () => {
    const nestedGoal = { ...goal, parentTaskId: "collab" };
    const routed = task("routed", 8, {
      parentTaskId: "goal",
      state: taskEntityPreset("completed"),
    });
    const tree = buildSidebarTaskTree({
      tasks: [collab, nestedGoal],
      routedTask: routed,
      settled: true,
    });
    expect(tree.pinned).toEqual({ parentTaskId: "goal", childTaskId: "routed" });
    expect(tree.pinOwnerId).toBe("collab");
    expect(tree.children.get("goal")?.map((t) => t.id)).toEqual(["routed"]);
    expect(tree.nested.has("routed")).toBe(true);
  });

  it("pins under a closed same-project parent, never a closed linked one", () => {
    const closedGoal = task("goal", 2, { kind: "goal", state: taskEntityPreset("completed") });
    const routed = task("routed", 8, {
      parentTaskId: "goal",
      state: taskEntityPreset("completed"),
    });
    const same = buildSidebarTaskTree({
      tasks: [],
      routedTask: routed,
      routedParent: closedGoal,
      settled: true,
    });
    expect(same.pinned).toEqual({ parentTaskId: "goal", childTaskId: "routed" });
    expect(same.pinOwnerId).toBe("goal");
    const remote = buildSidebarTaskTree({
      tasks: [],
      routedTask: routed,
      routedParent: { ...closedGoal, projectId: "p2" },
      settled: true,
    });
    expect(remote.pinned).toBeNull();
    expect(remote.nested.size).toBe(0);
  });
});

describe("archiveRouteDecision", () => {
  const archived = makeTask({ id: "x", number: 1, state: taskEntityPreset("completed") });
  const live = makeTask({ id: "y", number: 2 });
  const anywhere = () => true;
  it("decides a nested route by its root alone, never by the child", () => {
    // The root's project draws it live.
    expect(
      archiveRouteDecision({
        routed: undefined,
        nestedRootId: "root",
        liveRowIds: new Set(["root"]),
        inArchive: anywhere,
      }),
    ).toEqual({ rowId: "root", archived: false });
    // The child's own project: an archived child that the archive would list
    // still decides nothing while a root elsewhere holds it.
    expect(
      archiveRouteDecision({
        routed: archived,
        nestedRootId: "root",
        liveRowIds: new Set(),
        inArchive: anywhere,
      }),
    ).toBeNull();
  });
  it("prefers a live or route-context row over the archive", () => {
    expect(
      archiveRouteDecision({
        routed: archived,
        nestedRootId: null,
        liveRowIds: new Set(["x"]),
        inArchive: anywhere,
      }),
    ).toEqual({ rowId: "x", archived: false });
  });
  it("opens the archive only for an archived task it lists", () => {
    const input = { nestedRootId: null, liveRowIds: new Set<string>() };
    expect(archiveRouteDecision({ ...input, routed: archived, inArchive: anywhere })).toEqual({
      rowId: "x",
      archived: true,
    });
    expect(archiveRouteDecision({ ...input, routed: archived, inArchive: () => false })).toBeNull();
    expect(archiveRouteDecision({ ...input, routed: live, inArchive: anywhere })).toBeNull();
    expect(archiveRouteDecision({ ...input, routed: undefined, inArchive: anywhere })).toBeNull();
  });
  it("names a decision by row and direction, or none", () => {
    expect(archiveDecisionValue({ rowId: "x", archived: true })).toBe("x:on");
    expect(archiveDecisionValue({ rowId: "x", archived: false })).toBe("x:off");
    expect(archiveDecisionValue(null)).toBe("none");
  });
});

describe("archive session", () => {
  const tasks = TASKS_ARCHIVE;
  const slack = "done:source:slack:p1";
  const start = () => initialArchiveSession("/a", "user");
  /** Whether `tasks` is open after each decision in turn. */
  const openAfter = (session: ArchiveSession, values: string[]) =>
    values.map((value) => (session = decideArchive(session, tasks, value)).open.has(tasks));
  it("closes every archive for a new pathname or a new pane", () => {
    const open = toggleArchiveView(toggleArchiveView(start(), tasks), slack);
    expect(archiveSessionFor(open, "/a", "user")).toBe(open);
    for (const [visit, mode] of [
      ["/b", "user"],
      ["/a", "slack"],
    ] as const) {
      const next = archiveSessionFor(open, visit, mode);
      expect(next.id).toBe(open.id + 1);
      expect([...next.open]).toEqual([]);
      expect([...next.decisions]).toEqual([]);
    }
  });
  it("carries an archive only into the clicked pathname in the same pane", () => {
    const open = toggleArchiveView(start(), tasks);
    const carried = carryArchiveView(carryArchiveView(open, tasks, "/b"), slack, "/b");
    expect([...archiveSessionFor(carried, "/b", "user").open]).toEqual([tasks]);
    expect([...archiveSessionFor(carried, "/c", "user").open]).toEqual([]);
    expect([...archiveSessionFor(carried, "/b", "slack").open]).toEqual([]);
    // A carry is spent by the session it opens.
    const there = archiveSessionFor(carried, "/b", "user");
    expect([
      ...archiveSessionFor(archiveSessionFor(there, "/a", "user"), "/b", "user").open,
    ]).toEqual([]);
  });
  it("keeps a manual toggle made before the first decision, whatever it decides", () => {
    for (const value of ["x:off", "none", "x:on"]) {
      const decided = decideArchive(toggleArchiveView(start(), tasks), tasks, value);
      expect(decided.open.has(tasks)).toBe(true);
      expect(decided.decisions.get(tasks)).toBe(value);
    }
    // Closed by hand before an archived route decides: stays closed.
    const closed = toggleArchiveView(toggleArchiveView(start(), tasks), tasks);
    expect(decideArchive(closed, tasks, "x:on").open.has(tasks)).toBe(false);
    // The next change decides again.
    const manual = decideArchive(toggleArchiveView(start(), tasks), tasks, "none");
    expect(openAfter(manual, ["x:on", "none"])).toEqual([true, false]);
  });
  it("flips on each change of decision", () => {
    expect(openAfter(start(), ["x:on", "none", "x:on"])).toEqual([true, false, true]);
    expect(openAfter(start(), ["parent:off", "child:on", "parent:off"])).toEqual([
      false,
      true,
      false,
    ]);
    // A reconciling card, then a reopened task.
    expect(openAfter(start(), ["x:off", "x:on", "x:off"])).toEqual([false, true, false]);
  });
  it("leaves a manual flip alone while the decision repeats", () => {
    const decided = decideArchive(start(), tasks, "x:on");
    const flipped = toggleArchiveView(decided, tasks);
    expect(decideArchive(flipped, tasks, "x:on")).toBe(flipped);
    expect(flipped.decisions.get(tasks)).toBe("x:on");
  });
  it("opens nothing for a first none and closes a carried archive the route draws live", () => {
    const carried = archiveSessionFor(
      carryArchiveView(toggleArchiveView(start(), tasks), tasks, "/b"),
      "/b",
      "user",
    );
    expect(decideArchive(carried, tasks, "none").open.has(tasks)).toBe(true);
    expect(decideArchive(carried, tasks, "x:off").open.has(tasks)).toBe(false);
    expect(decideArchive(start(), tasks, "none").open.has(tasks)).toBe(false);
  });
});

describe("TaskRow draft number", () => {
  const draftNumber = (unseen: boolean) => {
    const html = renderToStaticMarkup(
      createElement(TaskRow, {
        projectId: "p1",
        task: makeTask({ id: "draft", number: 42 }),
        isActive: false,
        variant: "draft",
        unseen,
      }),
    );
    return /<span class="([^"]*)">#42<\/span>/.exec(html)?.[1];
  };

  it("steps up to t2 beside an unseen draft's bold title", () => {
    expect(draftNumber(true)).toContain("text-t2");
    expect(draftNumber(true)).not.toContain("text-t3");
  });

  it("rests at t3 on a seen draft", () => {
    expect(draftNumber(false)).toContain("text-t3");
  });
});

describe("tasksPaneMembers", () => {
  it("admits manager tasks beside ordinary tasks", () => {
    const manager = makeTask({ id: "manager", number: 99, kind: "manager" });
    expect(tasksPaneMembers([manager], new Set())).toEqual([manager]);
    const html = renderToStaticMarkup(
      createElement(TaskRow, {
        projectId: "p1",
        task: manager,
        isActive: false,
      }),
    );
    expect(html).toContain("sidebar-task-manager-icon-manager");
  });
  const goal = makeTask({ id: "goal", number: 1, kind: "goal" });
  const regular = makeTask({ id: "regular", number: 2 });
  const child = makeTask({ id: "child", number: 3, goalTaskId: "goal", relatedTaskId: "goal" });
  const backlog = makeTask({ id: "backlog", number: 4, relatedTaskId: "child" });
  const scheduled = makeTask({
    id: "scheduled",
    number: 5,
    source: "schedule",
  });
  const hook = makeTask({ id: "hook", number: 6, kind: "regular", source: "webhook" });
  const collab = makeTask({
    id: "collab",
    number: 7,
    kind: "collab",
    source: "slack",
  });
  const archived = makeTask({
    id: "archived",
    number: 8,
    state: taskEntityPreset("completed"),
  });
  const all = [goal, regular, child, backlog, scheduled, hook, collab, archived];

  it("legacy-transition: default-user regular and collab tasks remain in User until Legacy removal", () => {
    const legacy = [
      makeTask({ id: "legacy-regular", number: 11, kind: "regular", source: "user" }),
      makeTask({ id: "legacy-collab", number: 12, kind: "collab", source: "user" }),
    ];
    expect(tasksPaneMembers(legacy, new Set()).map((task) => task.id)).toEqual(
      legacy.map((task) => task.id),
    );
  });

  it("lists goals beside regular tasks", () => {
    expect(
      tasksPaneMembers(all, new Set(["backlog"]), new Set(["child"])).map((task) => task.id),
    ).toEqual(["goal", "regular"]);
  });

  it("leaves nested children to their parent and the untriaged goal backlog to the goal", () => {
    const ids = tasksPaneMembers(all, new Set(), new Set(["child"])).map((task) => task.id);
    expect(ids).not.toContain("child");
    expect(ids).toContain("backlog");
    expect(tasksPaneMembers(all, new Set(["backlog"])).map((task) => task.id)).not.toContain(
      "backlog",
    );
  });
});

describe("filterTasksByParticipant", () => {
  const mine1 = makeTask({ id: "m1", number: 1, createdBy: "u-me" });
  const mine2 = makeTask({ id: "m2", number: 2, createdBy: "u-me" });
  const theirs = makeTask({ id: "o1", number: 3, createdBy: "u-other" });
  const tasks: TaskItem[] = [mine1, theirs, mine2];

  it("keeps only the scoped user's tasks", () => {
    expect(filterTasksByParticipant(tasks, "u-me").map((t) => t.id)).toEqual(["m1", "m2"]);
  });

  it("scopes to a teammate, not just to self", () => {
    expect(filterTasksByParticipant(tasks, "u-other").map((t) => t.id)).toEqual(["o1"]);
  });

  it("keeps every creator's tasks when the scope is everyone (null)", () => {
    expect(filterTasksByParticipant(tasks, null)).toBe(tasks);
    expect(filterTasksByParticipant(tasks, null).map((t) => t.id)).toEqual(["m1", "o1", "m2"]);
  });

  it("returns an empty list when the scoped user has no tasks", () => {
    expect(filterTasksByParticipant([theirs], "u-me")).toEqual([]);
  });

  it("returns an empty array for an empty input", () => {
    expect(filterTasksByParticipant([], "u-me")).toEqual([]);
  });
});

describe("sourceTabMarks", () => {
  const ME = "u-me";
  const task = (
    id: string,
    number: number,
    state: TaskEntity,
    over: Omit<TaskOverrides, "id" | "number" | "state"> = {},
  ) => makeTask({ id, number, state, source: "user", createdBy: ME, ...over });
  const marks = (tasks: TaskItem[], settled = true) =>
    sourceTabMarks(tasks, buildSidebarTaskTree({ tasks, settled }), ME);
  const working = () => taskEntityPreset("execute", { agentWorking: true });
  const asking = () => taskEntityPreset("execute", { openUserQuestion: true });

  it("counts only tasks the viewer owns or participates in", () => {
    const theirs = task("theirs", 1, asking(), { createdBy: "u-other" });
    const joined = task("joined", 2, working(), {
      createdBy: "u-other",
      participantUserIds: ["u-other", ME],
    });
    expect(marks([theirs])).toEqual({});
    expect(marks([theirs, joined])).toEqual({ user: "green" });
  });

  it("keeps the most urgent row mark per source and drops settled marks", () => {
    expect(
      marks([
        task("busy", 1, working()),
        task("ask", 2, asking()),
        task("hook", 3, working(), { source: "webhook" }),
        task("quiet", 4, taskEntityPreset("execute"), { source: "slack" }),
        task("paused", 5, taskEntityPreset("execute", { pausedAt: new Date(), pausedBy: ME }), {
          source: "schedule",
        }),
      ]),
    ).toEqual({ user: "amber-ping", webhook: "green" });
  });

  it("lights an unarchived failure and ignores an archived one", () => {
    const failed = task("failed", 1, taskEntityPreset("failed"));
    const archived = task("archived", 2, taskEntityPreset("failed", { errorArchived: true }), {
      source: "slack",
    });
    expect(marks([failed, archived])).toEqual({ user: "red" });
  });

  it("folds only the viewer's goal children into a quiet executing goal", () => {
    const goal = task("goal", 1, taskEntityPreset("execute"), { kind: "goal" });
    const child = (id: string, state: TaskEntity, createdBy = ME) =>
      task(id, 2, state, { goalTaskId: "goal", parentTaskId: "goal", createdBy });
    // A started quiet child draws pale green itself; the goal's fold is green.
    expect(marks([goal, child("mine", taskEntityPreset("execute"))])).toEqual({ user: "green" });
    expect(
      marks([
        goal,
        child("theirs-failed", taskEntityPreset("failed"), "u-other"),
        child("theirs-busy", working(), "u-other"),
      ]),
    ).toEqual({});
  });

  it("keeps a child's own row mark while its goal replans", () => {
    const goal = task("goal", 1, taskEntityPreset("plan"), { kind: "goal" });
    const child = (state: TaskEntity) =>
      task("child", 2, state, { goalTaskId: "goal", parentTaskId: "goal" });
    expect(marks([goal, child(working())])).toEqual({ user: "green" });
    expect(marks([goal, child(taskEntityPreset("failed"))])).toEqual({ user: "red" });
  });

  it("repeats a goal child's own retry and approval marks", () => {
    // Replanning, so the goal's own dot folds nothing in.
    const goal = task("goal", 1, taskEntityPreset("plan"), { kind: "goal" });
    const retrying = task(
      "retrying",
      2,
      taskEntityPreset("execute", { quotaPausedUntil: new Date("2999-01-01T00:00:00Z") }),
      { goalTaskId: "goal", parentTaskId: "goal" },
    );
    expect(marks([goal, retrying])).toEqual({ user: "gray-pulse" });
    const approval = task("approval", 3, taskEntityPreset("plan", { planGate: "awaiting_user" }), {
      goalTaskId: "goal",
      parentTaskId: "goal",
      userManaged: true,
    });
    expect(marks([goal, retrying, approval])).toEqual({ user: "amber-ping" });
  });

  it("puts a nested child on the pane that draws it", () => {
    const collab = task("collab", 1, taskEntityPreset("dormant"), {
      kind: "collab",
      source: "slack",
    });
    const child = task("child", 2, working(), { parentTaskId: "collab" });
    expect(marks([collab, child])).toEqual({ slack: "green" });
    expect(marks([task("asks", 3, asking(), { kind: "collab", source: "slack" })])).toEqual({
      slack: "amber-ping",
    });
    // The parent is not listed yet: the child keeps its own source.
    expect(marks([child], false)).toEqual({ user: "green" });
  });

  it("puts a failed child pinned under its archived parent on the Tasks pane", () => {
    const parent = task("parent", 1, taskEntityPreset("completed"), {
      kind: "collab",
      source: "slack",
    });
    const failed = task("failed", 2, taskEntityPreset("failed"), { parentTaskId: "parent" });
    const tree = buildSidebarTaskTree({
      tasks: [parent, failed],
      routedTask: failed,
      routedParent: parent,
      settled: true,
    });
    expect(tree.pinned).toEqual({ parentTaskId: "parent", childTaskId: "failed" });
    expect(sourceTabMarks([parent, failed], tree, ME)).toEqual({ user: "red" });
  });
});

describe("orderSidebarMembers", () => {
  const members = [
    { userId: "u-zed", name: "Zed", image: null },
    { userId: "u-viewer", name: "Viewer", image: null },
    { userId: "u-anna", name: "anna", image: null },
  ];

  it("puts the current user first, then sorts teammates alphabetically", () => {
    expect(orderSidebarMembers(members, "u-viewer").map((member) => member.userId)).toEqual([
      "u-viewer",
      "u-anna",
      "u-zed",
    ]);
  });

  it("does not mutate the membership response", () => {
    orderSidebarMembers(members, "u-viewer");
    expect(members.map((member) => member.userId)).toEqual(["u-zed", "u-viewer", "u-anna"]);
  });
});

describe("sidebarScopeLabel", () => {
  const members = [
    { userId: "u-viewer", name: "Joe", image: null },
    { userId: "u-other", name: "X", image: null },
  ];

  it("shows only the selected member name without an @ prefix", () => {
    expect(sidebarScopeLabel(members, "u-viewer")).toBe("Joe");
    expect(sidebarScopeLabel(members, "u-other")).toBe("X");
  });

  it("labels the unfiltered scope as everyone", () => {
    expect(sidebarScopeLabel(members, null)).toBe("everyone");
  });

  it("falls back safely while membership data changes", () => {
    expect(sidebarScopeLabel(members, "u-missing")).toBe("user");
  });
});

describe("sidebarRouteReveal", () => {
  it("re-reveals when the pin's pane changes on one route, keeping the scope identity", () => {
    const task = { id: "a", source: "slack" as const };
    const active = sidebarRouteReveal("a", task, { rootId: "collab", source: "slack" });
    const archived = sidebarRouteReveal("a", task, { rootId: "collab", source: "user" });
    expect(active.mode).toBe("slack");
    expect(archived.mode).toBe("user");
    expect(archived.modeKey).not.toBe(active.modeKey);
    expect(archived.scopeKey).toBe(active.scopeKey);
  });
});

describe("desiredModeForTask", () => {
  it("routes every source by persisted provenance", () => {
    for (const source of TASK_SOURCES) expect(desiredModeForTask({ source })).toBe(source);
  });
  it("does not infer source from kind or per-task schedule", () => {
    const task = makeTask({
      id: "legacy",
      number: 1,
      source: "user",
      kind: "collab",
    });
    expect(desiredModeForTask(task)).toBe("user");
    expect(tasksPaneMembers([task], new Set())).toEqual([task]);
  });
});

describe("source rail", () => {
  it("always shows User and orders sources independently of arrival", () => {
    expect(splitSourceRail(new Set())).toEqual({ visible: ["user"], overflow: [] });
    expect(splitSourceRail(new Set(["schedule", "slack", "webhook"]))).toEqual({
      visible: ["user", "slack", "webhook", "schedule"],
      overflow: [],
    });
  });
  it("keeps a fixed overflow order beyond five sources", () => {
    expect(splitSourceRail(new Set([...TASK_SOURCES].reverse()))).toEqual({
      visible: ["user", "slack", "github", "gitlab"],
      overflow: ["webhook", "schedule"],
    });
  });
});

describe("buildGoalChildTree", () => {
  const childA = makeTask({ id: "child-a", number: 3, goalTaskId: "goal" });
  const childB = makeTask({ id: "child-b", number: 2, goalTaskId: "goal" });
  const card = (id: string, number: number) => makeTask({ id, number });
  const rowsOf = (rows: ReturnType<typeof buildGoalChildTree>) =>
    rows.map(({ task, depth, backlog }) => [task.id, depth, backlog]);

  it("nests a backlog task under its open parent, and deeper backlog under that one", () => {
    const rows = buildGoalChildTree(
      [childA, childB],
      [
        { task: card("u1", 10), parentTaskId: "child-b" },
        { task: card("u2", 11), parentTaskId: "u1" },
      ],
    );
    expect(rowsOf(rows)).toEqual([
      ["child-a", 0, false],
      ["child-b", 0, false],
      ["u1", 1, true],
      ["u2", 2, true],
    ]);
  });

  it("lists siblings newest first", () => {
    const rows = buildGoalChildTree(
      [childA],
      [
        { task: card("old", 10), parentTaskId: "child-a" },
        { task: card("new", 12), parentTaskId: "child-a" },
      ],
    );
    expect(rowsOf(rows).map(([id]) => id)).toEqual(["child-a", "new", "old"]);
  });

  it("puts a backlog task whose parent is the goal or not an open row at the top level, after the children", () => {
    const rows = buildGoalChildTree(
      [childA],
      [
        { task: card("under-goal", 10), parentTaskId: "goal" },
        { task: card("under-done", 11), parentTaskId: "done-child" },
        { task: card("no-parent", 12), parentTaskId: null },
      ],
    );
    expect(rowsOf(rows)).toEqual([
      ["child-a", 0, false],
      ["no-parent", 0, true],
      ["under-done", 0, true],
      ["under-goal", 0, true],
    ]);
  });

  it("is cycle-safe", () => {
    const rows = buildGoalChildTree(
      [],
      [
        { task: card("a", 10), parentTaskId: "b" },
        { task: card("b", 11), parentTaskId: "a" },
      ],
    );
    expect(
      rowsOf(rows)
        .map(([id]) => id)
        .sort(),
    ).toEqual(["a", "b"]);
  });
});

describe("goalChildIndentPx", () => {
  it("steps 16px per depth and stops at depth 3", () => {
    expect([0, 1, 2, 3, 4, 40].map(goalChildIndentPx)).toEqual([0, 16, 32, 48, 48, 48]);
  });
});

describe("relatedTaskChain", () => {
  const poolOf = (...tasks: TaskItem[]) => new Map(tasks.map((task) => [task.id, task]));

  it("walks the chain nearest first", () => {
    const root = makeTask({ id: "root", number: 1 });
    const parent = makeTask({ id: "parent", number: 2, relatedTaskId: "root" });
    const current = makeTask({ id: "current", number: 3, relatedTaskId: "parent" });

    expect(relatedTaskChain(current, poolOf(current, parent, root))).toEqual({
      rows: [parent, root],
      complete: true,
    });
  });

  it("cuts a cycle without repeating the start", () => {
    const current = makeTask({ id: "current", number: 3, relatedTaskId: "parent" });
    const parent = makeTask({ id: "parent", number: 2, relatedTaskId: "current" });
    expect(relatedTaskChain(current, poolOf(current, parent))).toEqual({
      rows: [parent],
      complete: true,
    });
  });

  it("reports a chain the pool runs out of as incomplete", () => {
    const parent = makeTask({ id: "parent", number: 2, relatedTaskId: "archived" });
    const current = makeTask({ id: "current", number: 3, relatedTaskId: "parent" });
    expect(relatedTaskChain(current, poolOf(current, parent))).toEqual({
      rows: [parent],
      complete: false,
    });
    const orphan = makeTask({ id: "orphan", number: 4 });
    expect(relatedTaskChain(orphan, poolOf(orphan))).toEqual({ rows: [], complete: true });
  });
});

describe("relatedChainTreeLines", () => {
  it("lists the root first and the task itself last and deepest", () => {
    expect(relatedChainTreeLines("current", ["parent", "root"])).toEqual([
      { line: "root", depth: 0 },
      { line: "parent", depth: 1 },
      { line: "current", depth: 2 },
    ]);
    expect(relatedChainTreeLines("alone", [])).toEqual([{ line: "alone", depth: 0 }]);
  });

  it("keeps the root flush and steps every later line in", () => {
    expect([0, 1, 2, 3].map(treeLineIndentPx)).toEqual([0, 4, 22, 40]);
  });

  it("caps the row tooltip's indent at depth 4 so deep lines keep title room", () => {
    expect([0, 1, 2, 3, 4].map(tooltipLineIndentPx)).toEqual([0, 1, 2, 3, 4].map(treeLineIndentPx));
    expect([5, 16, 63].map(tooltipLineIndentPx)).toEqual([58, 58, 58]);
  });

  it("names the project only of a line from another, known project", () => {
    const slugs = new Map([
      ["p-go", { accountSlug: "acme", projectSlug: "go" }],
      ["p-hub", { accountSlug: "acme", projectSlug: "hub" }],
    ]);
    expect(foreignProjectSlug("p-hub", "p-go", slugs)).toBe("hub");
    expect(foreignProjectSlug("p-go", "p-go", slugs)).toBeNull();
    expect(foreignProjectSlug("p-gone", "p-go", slugs)).toBeNull();
  });
});

describe("isAutoUpNext", () => {
  it("leaves a plain created task in the backlog", () => {
    expect(isAutoUpNext(makeTask({ id: "t1", number: 1, state: taskEntityPreset("setup") }))).toBe(
      false,
    );
  });

  // A queued created task is about to run, but nobody has started it — the user
  // decided that one stays in the backlog.
  it("leaves a created task parked on a queue in the backlog", () => {
    const queued = makeTask({
      id: "t2",
      number: 2,
      state: taskEntityPreset("setup"),
    });
    expect(isAutoUpNext(queued)).toBe(false);
  });

  it("picks up every phase past setup", () => {
    for (const preset of ["plan", "execute", "review", "dormant"] as const) {
      expect(
        isAutoUpNext(makeTask({ id: preset, number: 3, state: taskEntityPreset(preset) })),
      ).toBe(true);
    }
  });

  it("picks up a failure the user has not archived, and drops it once archived", () => {
    const failed = makeTask({ id: "t4", number: 4, state: taskEntityPreset("failed") });
    expect(isAutoUpNext(failed)).toBe(true);
    expect(isAutoUpNext({ ...failed, errorArchived: true })).toBe(false);
  });

  it("drops completed and cancelled tasks", () => {
    expect(
      isAutoUpNext(makeTask({ id: "t5", number: 5, state: taskEntityPreset("completed") })),
    ).toBe(false);
    expect(
      isAutoUpNext(makeTask({ id: "t6", number: 6, state: taskEntityPreset("cancelled") })),
    ).toBe(false);
  });
});

describe("splitTaskPane", () => {
  const created = (id: string, number: number, labelId: string | null = null) =>
    makeTask({ id, number, labelId, state: taskEntityPreset("setup") });
  const running = (id: string, number: number) =>
    makeTask({ id, number, state: taskEntityPreset("execute") });
  const ids = (tasks: TaskItem[]) => tasks.map((task) => task.id);

  it("merges auto and manual Up next rows by number, newest first", () => {
    const tasks = [created("c3", 3), running("r2", 2), created("c1", 1), running("r4", 4)];
    const { upNext, unlabeled } = splitTaskPane(tasks, ["c1", "c3"], []);
    expect(upNext.map(({ task, manual }) => [task.id, manual])).toEqual([
      ["r4", false],
      ["c3", true],
      ["r2", false],
      ["c1", true],
    ]);
    expect(unlabeled).toEqual([]);
  });

  it("lists a started task that is also saved once, as an auto row", () => {
    const { upNext } = splitTaskPane([running("r1", 1)], ["r1"], []);
    expect(upNext.map(({ task, manual }) => [task.id, manual])).toEqual([["r1", false]]);
  });

  it("skips a saved id with no row", () => {
    const { upNext } = splitTaskPane([created("c1", 1)], ["gone", "c1"], []);
    expect(upNext.map(({ task }) => task.id)).toEqual(["c1"]);
  });

  it("files the backlog by label, newest first", () => {
    const tasks = [
      created("a1", 1, "infra"),
      created("b5", 5),
      created("a4", 4, "infra"),
      created("u3", 3, "ui"),
      created("b2", 2),
    ];
    const { unlabeled, byLabel } = splitTaskPane(tasks, [], ["infra", "ui", "empty"]);
    expect(ids(unlabeled)).toEqual(["b5", "b2"]);
    expect(ids(byLabel.get("infra") ?? [])).toEqual(["a4", "a1"]);
    expect(ids(byLabel.get("ui") ?? [])).toEqual(["u3"]);
    expect(byLabel.has("empty")).toBe(false);
  });

  it("reads a label the list does not hold as unlabeled", () => {
    const { unlabeled, byLabel } = splitTaskPane([created("x1", 1, "deleted")], [], ["infra"]);
    expect(ids(unlabeled)).toEqual(["x1"]);
    expect(byLabel.size).toBe(0);
  });

  it("keeps a labeled task saved in Up next out of its label", () => {
    const { upNext, byLabel } = splitTaskPane([created("a1", 1, "infra")], ["a1"], ["infra"]);
    expect(upNext.map(({ task }) => task.id)).toEqual(["a1"]);
    expect(byLabel.size).toBe(0);
  });

  describe("follow-ups", () => {
    const followUp = (id: string, number: number, parent: string, labelId: string | null = null) =>
      makeTask({
        id,
        number,
        labelId,
        relatedTaskId: parent,
        state: taskEntityPreset("setup"),
      });

    it("lists never-started follow-ups under their running parent only", () => {
      const tasks = [
        running("p1", 1),
        followUp("f3", 3, "p1"),
        followUp("f4", 4, "p1", "infra"),
        followUp("f5", 5, "p1"),
      ];
      const { upNext, unlabeled, byLabel, followUps } = splitTaskPane(tasks, ["f5"], ["infra"]);
      expect(upNext.map(({ task }) => task.id)).toEqual(["p1"]);
      expect(ids(followUps.get("p1") ?? [])).toEqual(["f5", "f4", "f3"]);
      expect(unlabeled).toEqual([]);
      expect(byLabel.size).toBe(0);
    });

    it("nests under a parent in planning and in review", () => {
      for (const preset of ["plan", "review"] as const) {
        const parent = makeTask({ id: "p", number: 1, state: taskEntityPreset(preset) });
        const { followUps } = splitTaskPane([parent, followUp("f", 2, "p")], [], []);
        expect(ids(followUps.get("p") ?? [])).toEqual(["f"]);
      }
    });

    it("leaves follow-ups of a parent that is not running where they were", () => {
      for (const preset of ["setup", "failed"] as const) {
        const parent = makeTask({ id: "p", number: 1, state: taskEntityPreset(preset) });
        const { followUps, unlabeled } = splitTaskPane([parent, followUp("f", 2, "p")], [], []);
        expect(followUps.size).toBe(0);
        expect(ids(unlabeled)).toContain("f");
      }
    });

    it("leaves follow-ups of a goal or of a parent outside the rows alone", () => {
      const goal = makeTask({
        id: "g",
        number: 1,
        kind: "goal",
        state: taskEntityPreset("execute"),
      });
      const fromGoal = splitTaskPane([goal, followUp("f", 2, "g")], [], []);
      expect(fromGoal.followUps.size).toBe(0);
      const orphan = splitTaskPane([followUp("f", 2, "elsewhere")], [], []);
      expect(ids(orphan.unlabeled)).toEqual(["f"]);
    });

    it("lets a started follow-up go its own way", () => {
      const started = makeTask({
        id: "f",
        number: 2,
        relatedTaskId: "p1",
        state: taskEntityPreset("plan"),
      });
      const byId = new Map([running("p1", 1), started].map((task) => [task.id, task]));
      expect(followUpParentId(started, byId)).toBeNull();
      const { upNext, followUps } = splitTaskPane([...byId.values()], [], []);
      expect(upNext.map(({ task }) => task.id)).toEqual(["f", "p1"]);
      expect(followUps.size).toBe(0);
    });

    it("leaves a promoted follow-up in the backlog", () => {
      const promoted = makeTask({
        id: "f",
        number: 2,
        relatedTaskId: "p1",
        promotedToBacklogAt: new Date(),
        state: taskEntityPreset("setup"),
      });
      const byId = new Map([running("p1", 1), promoted].map((task) => [task.id, task]));
      expect(followUpParentId(promoted, byId)).toBeNull();
      const { followUps, unlabeled } = splitTaskPane([...byId.values()], [], []);
      expect(followUps.size).toBe(0);
      expect(ids(unlabeled)).toEqual(["f"]);
    });
  });
});

describe("fold-in helpers", () => {
  const entry = (over: Partial<CommandOverlayEntry>): CommandOverlayEntry => ({
    commandId: "c",
    userId: "u",
    authGeneration: 1,
    kind: "sendCoordinatorInput",
    ownerRef: "p",
    payload: {},
    requestHash: "h",
    createdAt: 0,
    state: "queued",
    attempts: 0,
    outcome: null,
    error: null,
    surface: "chat",
    label: "",
    ...over,
  });

  it("names the follow-up by ref and says it is archived", () => {
    expect(foldInMessage("unc", 1268, "MCP OAuth")).toBe(
      'Fold unc://unc/task/1268 ("MCP OAuth") into your current work. I archived it, so it will not run separately.',
    );
  });

  it("hides follow-ups whose fold-in is queued, sending, unknown or accepted", () => {
    const states = ["queued", "sending", "unknown", "accepted", "refused"] as const;
    const entries = states.map((state) =>
      entry({ commandId: state, state, payload: { foldInTaskId: `f-${state}` } }),
    );
    entries.push(entry({ commandId: "plain", payload: { text: "hi" } }));
    entries.push(
      entry({ commandId: "other", kind: "approvePlan", payload: { foldInTaskId: "x" } }),
    );
    expect([...pendingFoldInIds(entries)].sort()).toEqual([
      "f-accepted",
      "f-queued",
      "f-sending",
      "f-unknown",
    ]);
  });
});

describe("pickArchiveNeighbor", () => {
  const draft = (id: string, number: number, labelId: string | null = null) =>
    makeTask({ id, number, labelId, state: taskEntityPreset("setup") });
  const running = (id: string, number: number) =>
    makeTask({ id, number, state: taskEntityPreset("execute") });
  const pick = (
    tasks: TaskItem[],
    taskId: string,
    options: { manual?: string[]; labels?: string[]; exclude?: string[] } = {},
  ) => {
    const labels = options.labels ?? [];
    const groups = splitTaskPane(tasks, options.manual ?? [], labels);
    return pickArchiveNeighbor(groups, labels, taskId, new Set(options.exclude ?? []))?.id ?? null;
  };

  it("takes the row below in the own group", () => {
    expect(pick([draft("a", 3), draft("b", 2), draft("c", 1)], "b")).toBe("c");
  });

  it("takes the row above when the archived row is last", () => {
    expect(pick([draft("a", 3), draft("b", 2), draft("c", 1)], "c")).toBe("b");
  });

  it("falls back to the last Up next row", () => {
    const tasks = [running("r9", 9), running("r8", 8), draft("a", 3), draft("x", 2, "infra")];
    expect(pick(tasks, "a", { labels: ["infra"] })).toBe("r8");
  });

  it("goes to the following group before the preceding one", () => {
    const tasks = [
      draft("u", 5),
      draft("i1", 4, "infra"),
      draft("i2", 3, "infra"),
      draft("z", 2, "ui"),
    ];
    expect(pick(tasks, "u", { labels: ["infra", "ui"] })).toBe("i1");
    expect(pick([draft("u", 5), draft("z", 2, "ui")], "z", { labels: ["infra", "ui"] })).toBe("u");
  });

  it("takes the last row of a preceding group", () => {
    const tasks = [draft("i1", 4, "infra"), draft("i2", 3, "infra"), draft("z", 2, "ui")];
    expect(pick(tasks, "z", { labels: ["infra", "ui"] })).toBe("i2");
  });

  it("uses rows of a collapsed label, which the groups still hold", () => {
    // Collapse is a render concern; the groups list every label's rows.
    expect(pick([draft("u", 5), draft("i1", 4, "infra")], "u", { labels: ["infra"] })).toBe("i1");
  });

  it("keeps the source position when its neighbours are excluded", () => {
    const tasks = [running("r9", 9), draft("a", 3), draft("b", 2), draft("c", 1)];
    expect(pick(tasks, "b", { exclude: ["a", "c"] })).toBe("r9");
  });

  it("takes the nearer row above over a farther row below a pending one", () => {
    // Rows [a, b, c, d]; c's archive is in flight when open b is archived.
    const tasks = [draft("a", 4), draft("b", 3), draft("c", 2), draft("d", 1)];
    expect(pick(tasks, "b", { exclude: ["c"] })).toBe("a");
  });

  it("never returns a task whose archive is in flight", () => {
    // A was archived and its response has not landed; B goes next.
    expect(pick([draft("a", 2), draft("b", 1)], "b", { exclude: ["a"] })).toBeNull();
  });

  it("returns null when no task is left", () => {
    expect(pick([draft("a", 1)], "a")).toBeNull();
  });

  it("walks follow-ups in their place under the parent", () => {
    const follow = (id: string, number: number) =>
      makeTask({ id, number, relatedTaskId: "r9", state: taskEntityPreset("setup") });
    const tasks = [running("r9", 9), follow("f2", 2), follow("f1", 1), running("r5", 5)];
    // Rendered: r9, f2, f1, r5.
    expect(pick(tasks, "f2")).toBe("f1");
    expect(pick(tasks, "f1")).toBe("r5");
    expect(pick(tasks, "r5")).toBe("f1");
  });
});

describe("sidebar task navigation feedback", () => {
  it.each(["task", "next"] as const)(
    "renders only one trailing spinner for pending %s navigation",
    (source) => {
      sourceBlock.navigationPending = source === "task";
      sourceBlock.nextPending = source === "next";
      try {
        const html = renderToStaticMarkup(
          createElement(TaskRow, {
            projectId: "p1",
            task: makeTask({ id: "pending", number: 42, title: "Destination title" }),
            isActive: false,
          }),
        );
        expect(html.match(/aria-label="Loading"/g)).toHaveLength(1);
        expect(html.indexOf('aria-label="Loading"')).toBeGreaterThan(
          html.indexOf("Destination title"),
        );
        expect(html.match(/data-link-pending=""/g)).toHaveLength(1);
      } finally {
        sourceBlock.navigationPending = false;
        sourceBlock.nextPending = false;
      }
    },
  );
});

describe("related-row highlight store", () => {
  it("notifies subscribers only when the highlighted task changes", () => {
    const highlight = createRelatedHighlight();
    const listener = vi.fn();
    const unsubscribe = highlight.subscribe(listener);
    expect(highlight.get()).toBeNull();

    highlight.set(null);
    expect(listener).not.toHaveBeenCalled();

    highlight.set("parent");
    expect(highlight.get()).toBe("parent");
    expect(listener).toHaveBeenCalledTimes(1);

    // Hovering another row related to the same task is not a change.
    highlight.set("parent");
    expect(listener).toHaveBeenCalledTimes(1);

    highlight.set(null);
    expect(listener).toHaveBeenCalledTimes(2);

    unsubscribe();
    highlight.set("other");
    expect(listener).toHaveBeenCalledTimes(2);
  });
});

describe("tooltip hover suppression for content scrolled under a resting pointer", () => {
  // Node has `Event` but no `MouseEvent`.
  class FakeMouseEvent extends Event {
    constructor(
      readonly clientX: number,
      readonly clientY: number,
    ) {
      super("mouseenter");
    }
  }

  beforeEach(() => {
    resetScrollActivity();
    vi.stubGlobal("MouseEvent", FakeMouseEvent);
    return () => {
      vi.unstubAllGlobals();
    };
  });

  async function shouldCancel() {
    const tooltip =
      await vi.importActual<typeof import("@/components/ui/tooltip")>("@/components/ui/tooltip");
    return tooltip.shouldCancelTooltipOpen;
  }

  it("tracks a scroll under the pointer until the pointer moves", () => {
    expect(isScrolledUnderPointer(10, 20)).toBe(false);
    notePointerMove(10.5, 20.25);
    noteScroll();
    // A mouse event reports the same resting position in whole pixels.
    expect(isScrolledUnderPointer(10, 20)).toBe(true);
    // A synthetic move at the same position after the scroll keeps it.
    notePointerMove(10.5, 20.25);
    expect(isScrolledUnderPointer(10, 20)).toBe(true);
    notePointerMove(12, 20);
    expect(isScrolledUnderPointer(10, 20)).toBe(false);
    expect(isScrolledUnderPointer(12, 20)).toBe(false);
  });

  it("marks the wheel position as scrolled under before the scroll event", () => {
    noteWheel(40, 50);
    expect(isScrolledUnderPointer(40, 50)).toBe(true);
    noteScroll();
    expect(isScrolledUnderPointer(40, 50)).toBe(true);
    notePointerMove(44, 50);
    expect(isScrolledUnderPointer(40, 50)).toBe(false);
  });

  it("does not suppress before any pointer position is known", () => {
    noteScroll();
    expect(isScrolledUnderPointer(0, 0)).toBe(false);
  });

  it("cancels only hover opens at the scrolled-under position", async () => {
    const cancel = await shouldCancel();
    notePointerMove(10, 20);
    noteScroll();
    const resting = new FakeMouseEvent(10, 20);
    expect(cancel(true, "trigger-hover", resting)).toBe(true);
    expect(cancel(true, "trigger-focus", resting)).toBe(false);
    expect(cancel(false, "trigger-hover", resting)).toBe(false);
    expect(cancel(true, "trigger-hover", new FakeMouseEvent(30, 20))).toBe(false);
    expect(cancel(true, "trigger-hover", undefined)).toBe(false);

    notePointerMove(12, 24);
    expect(cancel(true, "trigger-hover", new FakeMouseEvent(12, 24))).toBe(false);
  });
});
