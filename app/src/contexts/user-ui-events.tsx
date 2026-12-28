"use client";

import { getTaskSliceInvalidationCoalescer } from "@/lib/task-slice-invalidation-coalescer";
import { observeClientWork } from "@/lib/client-work-observer";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import {
  useQueryClient,
  hashKey,
  partialMatchKey,
  type Query,
  type QueryClient,
  type QueryFilters,
  type QueryKey,
} from "@tanstack/react-query";
import {
  replaceColdRead,
  refreshEligibility,
  refreshBranchChecks,
  refreshProjectDefault,
  refreshRetirements,
  refreshWorkflowList,
} from "@/lib/project-remote-writes";
import { getQueryKey } from "@trpc/react-query";
import type { inferRouterInputs, inferRouterOutputs } from "@trpc/server";
import { trpc, type TrpcUtils } from "@/components/providers";
import { useUserUiEvents } from "@/hooks/use-user-ui-events";
import type { RequestJournalHeads } from "@/lib/journal-heads-client";
import type { MalformedTaskCardScope, TaskCardWire, UserSignal } from "@/lib/user-event-wire";
import {
  readTaskCardCursor,
  taskCardCacheInstanceId,
  writeTaskCardCursor,
} from "@/lib/client-db/db";
import {
  clientCacheGeneration,
  isClientCacheGeneration,
  onClientCacheReset,
} from "@/lib/client-cache/generation";
import { advanceAppliedCardCursor, getAppliedCardCursors } from "@/lib/client-cache/card-cursors";
import {
  installProjectMembershipDoneGate,
  invalidateListedProjectDoneReads,
  isProjectMembershipGatedQuery,
  markProjectMembershipChanged,
  refreshProjectMembershipThenDoneReads,
} from "@/lib/client-cache/done-reads-gate";
import {
  isArchivedCard,
  taskMatchesListInput,
  mergeTaskListDelta,
  type TaskListFilterInput,
} from "@/lib/task-card-patch";
import { isRealtimeShutdown, useRealtimeShutdown } from "@/contexts/realtime-shutdown";
import { RuntimeUsageStore } from "@/lib/runtime-usage-store";
import { RuntimeUsageContext } from "@/contexts/runtime-usage";
import { useNotificationCardsSink } from "@/contexts/notification-cards";
import { useNoticesSink } from "@/contexts/notices";
import { useTaskEntityCache } from "@/contexts/task-entity-cache";
import {
  isRefreshedSliceQuery,
  refreshTaskSliceQueries,
  useApplyTaskEntityFrame,
} from "@/hooks/use-apply-task-entity-frame";
import { existingTaskSliceFreshness, getTaskSliceFreshness } from "@/lib/task-slice-freshness";
import { taskEntitySchema } from "@/lib/task-state/entity";
import {
  cancelAllHistoricalBranchOpens,
  cancelHistoricalBranchOpensForProject,
} from "@/lib/historical-branch-open";
import type { TaskEntityCache, TaskCacheValue } from "@/lib/task-entity-cache";
import type { AppRouter } from "@/server/trpc/router";
import { invalidateTaskUploads, invalidateUploadLinks } from "@/lib/upload-link-authority";
import { bumpRepositorySignal } from "@/lib/repository-signal-generation";
export { getAppliedCardCursors, seedAppliedCardCursors } from "@/lib/client-cache/card-cursors";

export interface ProjectChange {
  projectId: string;
  slug: string;
}

const ProjectChangeContext = createContext<ProjectChange | null>(null);

const noJournalHeads: RequestJournalHeads = () => Promise.resolve(null);
const JournalHeadsContext = createContext<RequestJournalHeads>(noJournalHeads);

/** Asks `/ws/user` which journals have undelivered events; `null` outside the
 *  provider or when no answer came. */
export function useJournalHeads(): RequestJournalHeads {
  return useContext(JournalHeadsContext);
}

export function useLatestProjectChange(): ProjectChange | null {
  return useContext(ProjectChangeContext);
}

// ---------------------------------------------------------------------------
// Reconnect durable card-cursor reconcile. See `mergeTaskListDelta` /
// `taskMatchesListInput` in `task-card-patch.ts` for the pure merge logic;
// everything below is the react-query orchestration around it, scoped to the
// `task.list` variants that currently have observers.
// ---------------------------------------------------------------------------

/** The `task.list` procedure's full input, as recovered from a cached
 *  query's key (`getQueryKey`'s `{ input, type }` second element). */
type TaskListQueryInput = inferRouterInputs<AppRouter>["task"]["list"];
type SearchEverythingInput = inferRouterInputs<AppRouter>["search"]["everything"];
type SearchEverythingOutput = inferRouterOutputs<AppRouter>["search"]["everything"];
/** The slice of `trpc.useUtils()` the reconnect page loop needs. Narrow like
 *  {@link TaskListSignalUtils} so the merge can be driven from a test without
 *  standing up the whole utils tree. */
export interface TaskListReconcileUtils {
  task: {
    listCardChanges: Pick<TrpcUtils["task"]["listCardChanges"], "fetch">;
  };
  client: {
    task: {
      list: Pick<TrpcUtils["client"]["task"]["list"], "query">;
    };
  };
}

export interface TaskListSignalUtils {
  project: {
    managerHome: Pick<TrpcUtils["project"]["managerHome"], "invalidate">;
  };
  task: {
    sidebarSources: Pick<TrpcUtils["task"]["sidebarSources"], "invalidate">;
    goalBacklog: Pick<TrpcUtils["task"]["goalBacklog"], "invalidate">;
  };
  client: {
    search: {
      taskGroups: Pick<TrpcUtils["client"]["search"]["taskGroups"], "query">;
    };
  };
}

export interface LoopSignalUtils {
  loop: {
    get: Pick<TrpcUtils["loop"]["get"], "invalidate">;
    list: Pick<TrpcUtils["loop"]["list"], "invalidate">;
  };
  task: {
    sidebarSources: Pick<TrpcUtils["task"]["sidebarSources"], "invalidate">;
  };
}

/** Refresh the loop views a `loopChanged` burst names: settings lists and the sidebar's loop groups. */
export async function reconcileLoopSignal(
  utils: LoopSignalUtils,
  projectIds: readonly string[],
): Promise<void> {
  await Promise.all([
    utils.loop.get.invalidate(),
    ...projectIds.flatMap((projectId) => [
      utils.loop.list.invalidate({ projectId }),
      utils.task.sidebarSources.invalidate({ projectId }),
    ]),
  ]);
}

const TASK_LIST_QUERY_PATH_HEAD = getQueryKey(trpc.task.list); // [["task","list"]]
const MANAGER_HOME_QUERY_PATH_HEAD = getQueryKey(trpc.project.managerHome);
const SEARCH_EVERYTHING_QUERY_PATH_HEAD = getQueryKey(trpc.search.everything);
const MEMORY_DESCRIPTIONS_QUERY_PATH_HEAD = getQueryKey(trpc.memory.descriptionsBySeqs);

/** True for any `task.list` query key (any input) — used to EXCLUDE it from
 *  the broad `/ws/user` reconnect catch-up, since a mounted one gets its own
 *  precise cursor-page merge (`reconcileTaskLists`) instead of a blind refetch,
 *  and an unmounted one is marked stale there. */
function isTaskListQuery(queryKey: QueryKey): boolean {
  const head = queryKey[0];
  return Array.isArray(head) && (head as readonly string[]).join(".") === "task.list";
}

/** Recovers a cached `task.list` query's original input from its key.
 *  `undefined` for a key that doesn't carry one (shouldn't happen for a real
 *  `task.list` entry, but query keys are keyed the caller doesn't control). */
function taskListInputFromQueryKey(queryKey: QueryKey): TaskListQueryInput | undefined {
  const second = queryKey[1] as { input?: TaskListQueryInput } | undefined;
  return second?.input;
}

function searchInputFromQueryKey(queryKey: QueryKey): SearchEverythingInput | undefined {
  const second = queryKey[1] as { input?: SearchEverythingInput } | undefined;
  return second?.input;
}

/** Cancel before invalidating: cold readers otherwise join stale work and
 * unobserved warm reads can clear the invalidation after a dialog closes. */
function replaceCredentialRead(query: Query) {
  if (query.state.fetchStatus !== "idle") void query.cancel({ revert: true });
  return true;
}

function accountCredentialKey(key: QueryKey, keys: readonly QueryKey[]) {
  if (!keys.some((head) => partialMatchKey(key, head))) return false;
  const input = (key[1] as { input?: { projectId?: string } } | undefined)?.input;
  return !input?.projectId;
}

function refreshCredentialReads(
  client: QueryClient,
  signal: Extract<UserSignal, { type: "repositoryCoverageChanged" | "projectDeletionChanged" }>,
) {
  const account = { accountId: signal.accountId };
  if (signal.type === "projectDeletionChanged") {
    const id = signal.projectId;
    // Snapshot matches before cancellation reverts the in-flight query state.
    const affected = new Set(
      client.getQueryCache().findAll({
        queryKey: getQueryKey(trpc.accountGitPat.get, account, "query"),
        predicate(query) {
          const detail = query.state.data as
            | inferRouterOutputs<AppRouter>["accountGitPat"]["get"]
            | undefined;
          if (
            detail &&
            query.state.fetchStatus === "idle" &&
            !detail.grantedProjectIds.includes(id) &&
            !detail.unavailableGrants.some((row) => row.projectId === id) &&
            !detail.impact.some((row) => row.projectId === id)
          )
            return false;
          return true;
        },
      }),
    );
    return client.invalidateQueries({
      predicate: (query) => affected.has(query) && replaceCredentialRead(query),
    });
  }
  const keys = [getQueryKey(trpc.projectRemotes.coverage, account, "query")];
  if (signal.patId) {
    keys.push(
      getQueryKey(trpc.accountGitPat.list, account, "query"),
      getQueryKey(trpc.accountGitPat.get, { ...account, integrationId: signal.patId }, "query"),
    );
  }
  return client.invalidateQueries({
    predicate(query) {
      return accountCredentialKey(query.queryKey, keys) && replaceCredentialRead(query);
    },
  });
}

const REPOSITORY_READ_PATHS = new Set([
  "upload.viewer",
  "task.repositorySetup",
  "project.checkBranchExists",
  "project.listRepoFiles",
]);

function repositoryReadPath(queryKey: QueryKey): string | null {
  const head = queryKey[0];
  if (!Array.isArray(head)) return null;
  const path = head.join(".");
  return REPOSITORY_READ_PATHS.has(path) ? path : null;
}

/**
 * Reconnect catch-up for repository reads: a missed project or access change
 * may have retired a remote or revoked access, so every answer read before
 * the reconnect stops counting as confirmed now, and is read again.
 */
export function catchUpRepositoryReads(queryClient: QueryClient): Promise<void> {
  invalidateUploadLinks();
  bumpRepositorySignal();
  return resetRepositoryReads(queryClient);
}

/**
 * Drop every repository read of a project (all projects when none is named):
 * the task repository setup, branch checks and file trees at any ref.
 * A project change can retire a remote, move its default or revoke its
 * integration coverage, and a membership change can revoke access, so nothing
 * these reads cached may be shown again; mounted readers fetch anew.
 *
 * `keepBranchChecks` leaves the branch checks to the caller that already
 * refreshed them, so each is read once per change.
 */
export async function resetRepositoryReads(
  queryClient: QueryClient,
  projectId?: string,
  { keepBranchChecks = false } = {},
) {
  const filters: QueryFilters = {
    predicate: (query) => {
      const path = repositoryReadPath(query.queryKey);
      if (!path) return false;
      if (path === "upload.viewer") {
        // Upload keys carry only the file ID. Cancel unresolved reads too:
        // their first answer may still contain the retired destination.
        const owner = (query.state.data as { projectId: string } | undefined)?.projectId;
        return projectId === undefined || owner === undefined || owner === projectId;
      }
      const input = (query.queryKey[1] as { input?: { projectId?: string } } | undefined)?.input;
      if (keepBranchChecks && path === "project.checkBranchExists") return false;
      return projectId === undefined || input?.projectId === projectId;
    },
  };
  await queryClient.cancelQueries(filters);
  await queryClient.resetQueries(filters);
}

// Invalidation alone leaves inactive requests alive. Cancel before the scoped
// or broad refresh so a remount keeps cached rows but cannot join a stale read.
function cancelArtifactReads(queryClient: QueryClient, projectId?: string) {
  const scope = projectId === undefined ? undefined : { projectId };
  return queryClient.cancelQueries({
    queryKey: getQueryKey(trpc.task.artifactSlice, scope, "query"),
  });
}

/**
 * Result views and the task document sidebar carry refs formatted with the
 * project's slug. After a slug change an already-loaded view would send
 * old-slug refs, which the server no longer resolves, so each view keyed by
 * this project refetches.
 */
export function invalidateProjectSlugRefViews(queryClient: QueryClient, projectId: string) {
  return refreshTaskSliceQueries(queryClient, {
    paths: [
      "project.getResultView",
      "task.resultSlice",
      "task.validationSlice",
      "task.documentsSlice",
    ],
    projectId,
  });
}

/**
 * Re-reads the memory descriptions held for one project, or for all. Each query
 * queues on its own: a read that is still running may carry the old answer, so
 * it finishes first and one follow-up replaces it. Queries of closed
 * transcripts send no request and are read again when shown.
 */
function refreshMemoryDescriptions(queryClient: QueryClient, projectId?: string): Promise<void> {
  const coalescer = getTaskSliceInvalidationCoalescer(queryClient);
  const queries = queryClient.getQueryCache().findAll({
    queryKey:
      projectId === undefined
        ? MEMORY_DESCRIPTIONS_QUERY_PATH_HEAD
        : [...MEMORY_DESCRIPTIONS_QUERY_PATH_HEAD, { input: { projectId } }],
  });
  return Promise.all(
    queries.map(({ queryHash, queryKey }) =>
      coalescer.enqueue({
        key: `memory.descriptionsBySeqs:${queryHash}`,
        queryKey,
        invalidate: (options) => queryClient.invalidateQueries({ queryKey, exact: true }, options),
      }),
    ),
  ).then(() => undefined);
}

let projectPasses = new WeakMap<QueryClient, Map<string, Promise<void>>>();
let reconciledProjects = new WeakMap<QueryClient, Set<string>>();
let failedProjects = new WeakMap<QueryClient, Set<string>>();
onClientCacheReset(() => {
  projectPasses = new WeakMap();
  reconciledProjects = new WeakMap();
  failedProjects = new WeakMap();
});
function successfulProjects(queryClient: QueryClient): Set<string> {
  const existing = reconciledProjects.get(queryClient);
  if (existing) return existing;
  const projects = new Set<string>();
  reconciledProjects.set(queryClient, projects);
  return projects;
}
function failedProjectSet(queryClient: QueryClient): Set<string> {
  const existing = failedProjects.get(queryClient);
  if (existing) return existing;
  const projects = new Set<string>();
  failedProjects.set(queryClient, projects);
  return projects;
}
function projectPassMap(queryClient: QueryClient): Map<string, Promise<void>> {
  const existing = projectPasses.get(queryClient);
  if (existing) return existing;
  const passes = new Map<string, Promise<void>>();
  projectPasses.set(queryClient, passes);
  return passes;
}

/** Observe baselines as projects mount; failed projects have their own retry budget. */
export function startTaskListBootReconcile(
  queryClient: QueryClient,
  utils: TaskListReconcileUtils,
  cache: TaskEntityCache,
): () => void {
  const generation = clientCacheGeneration();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const failures = new Map<string, number>();
  const runningProjects = new Set<string>();
  const canonical = new Set<string>();
  const replayProjects = new Map<string, { revision: number; afterCursor: number }>();
  let scheduled = false;
  let stopped = false;
  const live = () => !stopped && isClientCacheGeneration(generation);
  const schedule = () => {
    if (!live() || scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      if (live()) scan();
    });
  };
  const scan = () => {
    const projects = new Set<string>();
    for (const query of queryClient
      .getQueryCache()
      .findAll({ queryKey: TASK_LIST_QUERY_PATH_HEAD })) {
      const input = taskListInputFromQueryKey(query.queryKey);
      if (!input?.projectId || !query.isActive() || query.state.data === undefined) continue;
      const projectId = input.projectId;
      if (!successfulProjects(queryClient).has(projectId) || replayProjects.has(projectId)) {
        projects.add(projectId);
        continue;
      }
      const applied = getAppliedCardCursors(queryClient).get(projectId) ?? 0;
      if (
        (cache.getCoveredCursor(query.queryKey) ?? -1) >= applied ||
        canonical.has(query.queryHash)
      )
        continue;
      canonical.add(query.queryHash);
      void queryClient
        .refetchQueries(
          { queryKey: query.queryKey, exact: true, type: "active" },
          { cancelRefetch: false, throwOnError: true },
        )
        .catch(() => {
          if (live())
            void queryClient.invalidateQueries({
              queryKey: query.queryKey,
              exact: true,
              refetchType: "none",
            });
        })
        .finally(() => {
          canonical.delete(query.queryHash);
        });
    }
    for (const projectId of projects) {
      if (
        timers.has(projectId) ||
        runningProjects.has(projectId) ||
        projectPassMap(queryClient).has(projectId) ||
        (failures.get(projectId) ?? 0) >= 4
      )
        continue;
      // Keep the boot pass reserved until its retry timer or success is installed.
      runningProjects.add(projectId);
      const replay = replayProjects.get(projectId);
      if (replay) {
        // An overlapping pass can advance coverage after the canonical response lands.
        // Replay from the read's baseline even if that pass has since committed.
        for (const query of queryClient
          .getQueryCache()
          .findAll({ queryKey: TASK_LIST_QUERY_PATH_HEAD })) {
          if (taskListInputFromQueryKey(query.queryKey)?.projectId !== projectId) continue;
          cache.setCoveredCursor(
            query.queryKey,
            Math.min(cache.getCoveredCursor(query.queryKey) ?? 0, replay.afterCursor),
            true,
          );
        }
      }
      void reconcileTaskLists(queryClient, utils, undefined, [projectId], cache)
        .then(() => {
          if (!live()) return;
          failures.delete(projectId);
          if (replayProjects.get(projectId)?.revision === replay?.revision)
            replayProjects.delete(projectId);
        })
        .catch(() => {
          if (!live()) return;
          const attempt = (failures.get(projectId) ?? 0) + 1;
          failures.set(projectId, attempt);
          const delay = [2000, 5000, 15000][attempt - 1];
          if (delay !== undefined)
            timers.set(
              projectId,
              setTimeout(() => {
                timers.delete(projectId);
                schedule();
              }, delay),
            );
        })
        .finally(() => {
          runningProjects.delete(projectId);
          if (live()) schedule();
        });
    }
  };
  const unsubscribe = queryClient.getQueryCache().subscribe((event) => {
    if (!isTaskListQuery(event.query.queryKey as QueryKey)) return;
    const input = taskListInputFromQueryKey(event.query.queryKey as QueryKey);
    if (input && event.type === "updated") {
      if (event.action.type === "fetch") {
        cache.captureCanonicalReadCursor(
          event.query.queryKey as QueryKey,
          getAppliedCardCursors(queryClient).get(input.projectId) ?? 0,
        );
      } else if (event.action.type === "success" && !event.action.manual) {
        // A read already in flight when this observer mounted has conservative coverage 0.
        const captured = cache.canonicalReadCursor(event.query.queryKey as QueryKey);
        cache.hydrateQuery(
          event.query.queryKey as QueryKey,
          event.query.state.data as TaskCacheValue,
        );
        cache.setCoveredCursor(event.query.queryKey as QueryKey, captured, true);
        const applied = getAppliedCardCursors(queryClient).get(input.projectId) ?? 0;
        advanceAppliedCardCursor(queryClient, input.projectId, captured, [
          event.query.queryKey as QueryKey,
        ]);
        if (captured < applied) {
          const replay = replayProjects.get(input.projectId);
          replayProjects.set(input.projectId, {
            revision: (replay?.revision ?? 0) + 1,
            afterCursor: Math.min(replay?.afterCursor ?? captured, captured),
          });
        }
      }
    }
    schedule();
  });
  const stop = () => {
    stopped = true;
    unsubscribe();
    unsubscribeReset();
    for (const timer of timers.values()) clearTimeout(timer);
  };
  const unsubscribeReset = onClientCacheReset(stop);
  schedule();
  return stop;
}

interface TaskListCacheEntry {
  queryKey: QueryKey;
  input: TaskListQueryInput;
  data: TaskCardWire[];
}

export interface TaskCardCursorStore {
  read(projectId: string): Promise<number>;
  write(projectId: string, cursor: number): Promise<void>;
}

const taskCardCacheId = taskCardCacheInstanceId();
const durableTaskCardCursorStore: TaskCardCursorStore = {
  read: (projectId) => readTaskCardCursor(taskCardCacheId, projectId),
  write: (projectId, cursor) => writeTaskCardCursor(taskCardCacheId, projectId, cursor),
};

/** Overlay cache mutations that landed while an exact canonical list fetch was
 * in flight. The fetch stays outside React Query so its response cannot replace
 * a newer websocket patch before this comparison runs.
 *
 * The fetch started after the page captured `coveredThrough`, so the fields of
 * a card at or below it are already reflected in `canonical`: an insertion of
 * such a card came from a read older than the page (a snapshot or search that
 * started before a close), and overlaying it would put the pre-page row back.
 *
 * Membership is not only the card's own: `task.list` keeps an archived task a
 * live one points at (`relatedTaskId`). So once the rows are decided, each live
 * row whose overlay won (a concurrent change that beats the response) brings
 * along the archived target it references, whatever the target's own version
 * and whether or not the target itself changed. A referencer the response
 * supersedes brings nothing: its newer server row decides the reference.
 *
 * A row gone from the list during the read is not by itself a removal: an
 * ordinary `task.list` response that started before the page replaces the
 * envelope with its older membership, whatever versions the cache has seen of
 * the task meanwhile. A version says which fields arrived, not why a row left,
 * so the response's row is dropped only on a removal witness: the task is no
 * longer known at all (a live `card: null` clears every trace), it was deleted
 * at or after the response's row, or it is resident at a newer version that
 * no longer belongs in the list. A task the cache merely collected keeps the
 * response's row; if that row is older than the collected version, the
 * envelope's release fence refetches the list. */
function removalWitnessed(
  fetched: TaskCardWire,
  input: TaskListFilterInput,
  canonical: readonly TaskCardWire[],
  knownTask?: TaskEntityCache["knownTask"],
): boolean {
  if (!knownTask || fetched.version === null) return true;
  const known = knownTask(fetched.id);
  switch (known.state) {
    case "unknown":
      return true;
    case "deleted":
      return known.version >= fetched.version;
    case "released":
      return false;
    case "resident": {
      const { entity } = known;
      if (entity.version === null || entity.version <= fetched.version) return false;
      if (taskMatchesListInput(entity, input)) return false;
      const referenced =
        isArchivedCard(entity) &&
        !input.includeArchived &&
        canonical.some((card) => card.relatedTaskId === entity.id && !isArchivedCard(card));
      return !referenced;
    }
  }
}

function preserveConcurrentTaskListChanges(
  beforeFetch: TaskCardWire[],
  afterFetch: TaskCardWire[],
  canonical: TaskCardWire[],
  coveredThrough: number,
  input: TaskListFilterInput,
  knownTask?: TaskEntityCache["knownTask"],
): TaskCardWire[] {
  const beforeById = new Map(beforeFetch.map((card) => [card.id, card]));
  const afterById = new Map(afterFetch.map((card) => [card.id, card]));
  const mergedById = new Map(canonical.map((card) => [card.id, card]));
  const changedIds = new Set([...beforeById.keys(), ...afterById.keys()]);
  const overlaid: TaskCardWire[] = [];

  for (const taskId of changedIds) {
    const before = beforeById.get(taskId);
    const after = afterById.get(taskId);
    if (
      before === after ||
      (before &&
        after &&
        ((before.version != null && before.version === after.version) ||
          hashKey([before]) === hashKey([after])))
    )
      continue;
    if (after === undefined) {
      const fetched = mergedById.get(taskId);
      if (fetched && removalWitnessed(fetched, input, canonical, knownTask))
        mergedById.delete(taskId);
    } else if (after.version === null || after.version > coveredThrough) {
      const fetched = mergedById.get(taskId);
      if (fetched?.version != null && after.version != null && fetched.version > after.version)
        continue;
      mergedById.set(taskId, after);
      overlaid.push(after);
    }
  }
  for (const referencer of overlaid) {
    if (referencer.relatedTaskId === null || isArchivedCard(referencer)) continue;
    const target = afterById.get(referencer.relatedTaskId);
    if (target && isArchivedCard(target) && !mergedById.has(target.id))
      mergedById.set(target.id, target);
  }
  return [...mergedById.values()].sort((a, b) => b.number - a.number);
}

/**
 * Reconcile the *mounted* `task.list` variants with bounded durable pages. Each
 * project captures one server high-water mark and carries it through the page
 * loop. A page watermark is written only after every merge and any exact N2
 * refetch succeeds, so a failed page is replayed rather than skipped.
 *
 * Expect one page loop per project in the sidebar, not one for the open
 * project. The Tasks pane is always mounted (CSS-hidden under another mode) and
 * renders a `ProjectNavBlock` per project, each mounting `useNormalizedTaskList`
 * — so every project the viewer can see has a live observer and rows on screen,
 * and all of them have to be reconciled. What the observer filter skips is an
 * entry whose pane actually unmounted, which the three-day `gcTime` leaves in
 * cache; that one is marked stale instead, keeping its durable cursor so the
 * next mount refetches and then replays from exactly where it left off.
 */
export async function reconcileTaskLists(
  queryClient: QueryClient,
  utils: TaskListReconcileUtils,
  cursorStore?: TaskCardCursorStore,
  projectIds?: readonly string[],
  entityCache = existingTaskSliceFreshness(queryClient)?.cache,
): Promise<void> {
  const generation = clientCacheGeneration();
  const cursors = cursorStore ?? {
    read: (projectId: string) => {
      const applied = getAppliedCardCursors(queryClient).get(projectId);
      return applied === undefined
        ? durableTaskCardCursorStore.read(projectId)
        : Promise.resolve(applied);
    },
    write: (projectId: string, cursor: number) =>
      durableTaskCardCursorStore.write(projectId, cursor),
  };
  const entries: TaskListCacheEntry[] = [];
  for (const query of queryClient.getQueryCache().findAll({
    queryKey: TASK_LIST_QUERY_PATH_HEAD,
  })) {
    const input = taskListInputFromQueryKey(query.queryKey);
    if (projectIds && (!input || !projectIds.includes(input.projectId))) continue;
    // `""` shows up for a `useQuery(sidebarTaskListInput(currentRoute?.projectId
    // ?? ""), { enabled: Boolean(currentRoute) })` instance mounted with no
    // active route (see `app-sidebar-left.tsx`) — a real cache entry (`enabled:
    // false` still registers one) that's never actually fetched. Skip it: it
    // has nothing to reconcile and isn't a real project.
    if (!input?.projectId) continue;
    if (query.isActive() && query.state.data !== undefined) {
      entries.push({
        queryKey: query.queryKey,
        input,
        data: (query.state.data as TaskCardWire[] | undefined) ?? [],
      });
      continue;
    }
    // Released variants refetch canonically on remount. Active queries without
    // a baseline finish their ordinary initial fetch before boot reconciliation.
    if (query.isActive()) continue;
    void queryClient.invalidateQueries({ queryKey: query.queryKey, refetchType: "none" });
  }
  if (entries.length === 0) return;

  const byProject = new Map<string, TaskListCacheEntry[]>();
  for (const entry of entries) {
    const forProject = byProject.get(entry.input.projectId);
    if (forProject) forProject.push(entry);
    else byProject.set(entry.input.projectId, [entry]);
  }

  await Promise.all(
    Array.from(byProject.entries()).map(async ([projectId, projectEntries]) => {
      const passes = projectPassMap(queryClient);
      const existing = passes.get(projectId);
      if (existing) return existing;
      const run = (async () => {
        const cache = entityCache;
        const currentList = (entry: TaskListCacheEntry): TaskCardWire[] => {
          const normalized = taskEntitySchema
            .array()
            .safeParse(cache?.materialize(hashKey(entry.queryKey)));
          return normalized.success
            ? normalized.data
            : (queryClient.getQueryData<TaskCardWire[]>(entry.queryKey) ?? entry.data);
        };
        const coverage = projectEntries.map((entry) => cache?.getCoveredCursor(entry.queryKey));
        let afterCursor =
          cursorStore || !cache
            ? await cursors.read(projectId)
            : Math.min(...coverage.map((cursor) => cursor ?? 0));
        let throughCursor: number | undefined;
        for (;;) {
          // A page reads the journal as of now. The default staleTime would
          // serve an earlier pass's page for the same cursor from cache, and
          // a retry or reconnect would replay what was missed before it.
          const page = await utils.task.listCardChanges.fetch(
            {
              projectId,
              afterCursor,
              ...(throughCursor === undefined ? {} : { throughCursor }),
              limit: 128,
              resyncCapable: true,
            },
            { staleTime: 0 },
          );
          if (!isClientCacheGeneration(generation)) return;
          throughCursor = page.throughCursor;

          const refetchTargets: TaskListCacheEntry[] = [];
          for (const entry of projectEntries) {
            // The cursor is below the pruned journal floor: a delete may be
            // missing from this page, so every observed list refetches canonically.
            if (page.resync) {
              refetchTargets.push(entry);
              continue;
            }
            const current = currentList(entry);
            const deletedItems = page.deletedItems;
            const afterDeletes = deletedItems.reduce<TaskCardWire[]>((cards, deletion) => {
              return cards.filter((card) => {
                if (card.id !== deletion.taskId) return true;
                // An overlapping reconnect or live websocket patch may already
                // have recreated/updated this card after the tombstone. Stable
                // pages must not delete a card carrying a later project cursor.
                return card.version != null && card.version > deletion.cardChangeSeq;
              });
            }, current);
            const result = mergeTaskListDelta(afterDeletes, page.items, entry.input);
            if (result.needsRefetch || (deletedItems.length > 0 && !entry.input.includeArchived)) {
              refetchTargets.push(entry);
            } else {
              queryClient.setQueryData(entry.queryKey, result.list);
              entry.data = result.list;
            }
          }
          await Promise.all(
            refetchTargets.map(async (entry) => {
              const beforeFetch = currentList(entry);
              const canonical = await utils.client.task.list.query(entry.input);
              if (!isClientCacheGeneration(generation)) return;
              const afterFetch = currentList(entry);
              const merged = preserveConcurrentTaskListChanges(
                beforeFetch,
                afterFetch,
                canonical,
                page.throughCursor,
                entry.input,
                cache && ((taskId) => cache.knownTask(taskId)),
              );
              const previous = queryClient.getQueryData<TaskCardWire[]>(entry.queryKey);
              const stored = queryClient.setQueryData<TaskCardWire[]>(entry.queryKey, merged);
              // An equal response keeps the old array, which the cache skips as
              // unchanged; rows inserted during the read would then stay.
              if (stored !== undefined && stored === previous)
                cache?.rehydrateQuery(entry.queryKey, stored);
              entry.data = merged;
            }),
          );

          if (!isClientCacheGeneration(generation)) return;

          // The page's cards and deletions reach the entity cache as the live
          // frames they replay, resync pages included. A list merge or exact
          // read only decides membership: an entity another envelope still
          // holds would otherwise keep its pre-page version, and a read started
          // before the page could install that version again once the cursor
          // has moved past it.
          cache?.applyReplayedPage({
            cards: page.items,
            deletions: page.deletedItems,
            reconciledKeys: new Set(projectEntries.map((entry) => hashKey(entry.queryKey))),
          });

          // This is the commit point for a client page. Writing it any earlier
          // can permanently skip a failed merge/refetch on the next reconnect.
          advanceAppliedCardCursor(
            queryClient,
            projectId,
            page.nextCursor,
            projectEntries.map((entry) => entry.queryKey),
          );
          await cursors.write(projectId, page.nextCursor);
          if (!isClientCacheGeneration(generation)) return;
          afterCursor = page.nextCursor;
          if (!page.hasMore) {
            successfulProjects(queryClient).add(projectId);
            failedProjectSet(queryClient).delete(projectId);
            existingTaskSliceFreshness(queryClient)?.confirmProject(projectId);
            return;
          }
        }
      })();
      passes.set(projectId, run);
      try {
        await run;
      } catch (error) {
        if (isClientCacheGeneration(generation)) failedProjectSet(queryClient).add(projectId);
        throw error;
      } finally {
        if (passes.get(projectId) === run) passes.delete(projectId);
      }
    }),
  );
}

/** Refresh only the envelope-owned task groups of mounted search palettes. */
export async function reconcileActiveTaskSearches(
  queryClient: QueryClient,
  utils: TaskListSignalUtils,
  projectId: string,
): Promise<void> {
  const searches = queryClient.getQueryCache().findAll({
    queryKey: SEARCH_EVERYTHING_QUERY_PATH_HEAD,
  });
  await Promise.allSettled(
    searches.map(async (query) => {
      if (!query.isActive()) return;
      const input = searchInputFromQueryKey(query.queryKey);
      if (
        input === undefined ||
        input.query.trim() === "" ||
        (input.projectId !== undefined && input.projectId !== projectId)
      ) {
        return;
      }
      const taskGroups = await utils.client.search.taskGroups.query(input);
      queryClient.setQueryData<SearchEverythingOutput>(query.queryKey, (current) =>
        current === undefined
          ? current
          : {
              ...current,
              backlog: taskGroups.backlog,
              archive: taskGroups.archive,
              counts: { ...current.counts, ...taskGroups.counts },
            },
      );
    }),
  );
}

/**
 * A document change can add or remove search hits (a release hides one), so
 * refetch the palettes that can show this project's documents.
 */
export function invalidateDocumentSearches(queryClient: QueryClient, projectId: string) {
  return queryClient.invalidateQueries({
    queryKey: SEARCH_EVERYTHING_QUERY_PATH_HEAD,
    predicate: (query) => {
      const input = searchInputFromQueryKey(query.queryKey);
      return (
        input !== undefined &&
        input.query.trim() !== "" &&
        (input.projectId === undefined || input.projectId === projectId)
      );
    },
  });
}

/** Reconcile the durable envelopes a task entity frame cannot describe. */
export async function reconcileTaskListSignal(
  queryClient: QueryClient,
  utils: TaskListSignalUtils,
  projectId: string,
): Promise<void> {
  await Promise.allSettled([
    utils.task.sidebarSources.invalidate({ projectId }),
    // A parent-side change can move Done rows and counts in other projects.
    invalidateListedProjectDoneReads(queryClient),
    utils.task.goalBacklog.invalidate({ projectId }),
    reconcileActiveTaskSearches(queryClient, utils, projectId),
    // The "Tasks" setup step counts non-Manager tasks.
    utils.project.managerHome.invalidate({ projectId }, replaceColdRead),
  ]);
}

export function UserUiEventsProvider({ children }: { children: ReactNode }) {
  const utils = trpc.useUtils();
  const queryClient = useQueryClient();
  const taskEntities = useTaskEntityCache();
  const { applyTaskEntityFrame, healTaskEntity } = useApplyTaskEntityFrame();
  const freshness = useMemo(
    () =>
      getTaskSliceFreshness(queryClient, taskEntities, {
        fetchEntity: ({ projectId, taskId }) =>
          utils.client.task.entity.query({ projectId, id: taskId }),
      }),
    [queryClient, taskEntities, utils],
  );
  useEffect(() => {
    installProjectMembershipDoneGate(queryClient);
  }, [queryClient]);
  useEffect(
    () => startTaskListBootReconcile(queryClient, utils, taskEntities),
    [queryClient, utils, taskEntities, freshness],
  );
  // Setter-only context: its identity is stable across notice changes, so
  // routing frames here never re-renders this provider's subtree (the app).
  const noticesSink = useNoticesSink();
  const notificationCardsSink = useNotificationCardsSink();
  const [runtimeUsage] = useState(() => new RuntimeUsageStore());
  const [latestProjectChange, setLatestProjectChange] = useState<ProjectChange | null>(null);

  const shutdown = useRealtimeShutdown();

  // ---------------------------------------------------------------------------
  // Coalesced account-scoped invalidations.
  //
  // Task entity frames update the shared record directly. Coarse account and
  // project signals still refetch low-frequency lists, so buffer each burst.
  // ---------------------------------------------------------------------------
  const pendingRef = useRef({
    projectList: false,
    runtime: false,
    workflowProjects: new Set<string>(),
    roleProjects: new Set<string>(),
    taskLabelProjects: new Set<string>(),
    loopProjects: new Set<string>(),
    promptRuleProjects: new Set<string>(),
    projectModelProjects: new Set<string>(),
    projectProjects: new Set<string>(),
  });
  const flushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const finishFlushRef = useRef<(() => void) | null>(null);
  const taskListReconcileRef = useRef<Promise<void>>(Promise.resolve());
  const resourceReads = useRef(new Set<Promise<void>>());
  const trackResourceRead = useCallback((work: Promise<void>) => {
    const active = resourceReads.current;
    active.add(work);
    void work.then(() => active.delete(work));
    return work;
  }, []);

  const flushNow = useCallback((): Promise<void> => {
    if (flushTimerRef.current !== null) clearTimeout(flushTimerRef.current);
    flushTimerRef.current = null;
    finishFlushRef.current?.();
    finishFlushRef.current = null;
    if (isRealtimeShutdown()) return Promise.resolve();
    const reads: Promise<void>[] = [];
    const add = <T,>(read: Promise<T>) => {
      reads.push(observeClientWork(read).then(() => undefined));
    };
    const p = pendingRef.current;
    const resetAllRepositories = p.projectList;
    if (resetAllRepositories) {
      p.projectList = false;
      add(refreshProjectMembershipThenDoneReads(queryClient));
      add(resetRepositoryReads(queryClient));
      add(utils.user.listProjectGitEmails.invalidate());
      add(utils.project.listForAccount.invalidate());
      add(utils.account.listMine.invalidate());
      add(utils.project.listDeletionOutcomes.invalidate());
      add(utils.account.listDeletionOutcomes.invalidate());
      // Membership and credential coverage affect every derived validity projection.
      add(utils.projectRemotes.hookStatus.invalidate(undefined, replaceColdRead));
      add(utils.projectRemotes.forgeAutomation.invalidate(undefined, replaceColdRead));
      add(utils.loop.list.invalidate());
      add(utils.loop.get.invalidate());
      // A deleted link target leaves every source's link list.
      add(utils.project.listLinks.invalidate());
      // Project creation and membership change which remotes, and which grants, apply.
      add(utils.projectRemotes.list.invalidate());
      add(utils.projectRemotes.get.invalidate());
      add(refreshRetirements(queryClient));
      add(utils.projectRemotes.coverage.invalidate());
    }
    if (p.runtime) {
      p.runtime = false;
      add(utils.runtime.list.invalidate());
      add(utils.runtime.listForProject.invalidate());
      add(utils.runtime.listForAccount.invalidate());
      add(utils.runtime.listDedicatedToMe.invalidate());
      add(utils.runtime.listAgents.invalidate());
      add(utils.runtime.slotUsage.invalidate());
      add(refreshTaskSliceQueries(queryClient, { paths: ["task.runtimeSlice"] }));
      // Slack routing projections join the runtime name.
      add(utils.directory.listProjectIntegrations.invalidate());
      add(utils.directory.getAccountIntegration.invalidate());
      add(utils.projectRemotes.hookStatus.invalidate(undefined, replaceColdRead));
      add(utils.projectRemotes.forgeAutomation.invalidate(undefined, replaceColdRead));
      add(utils.loop.list.invalidate());
      add(utils.loop.get.invalidate());
    }
    const workflowProjects = new Set([...p.workflowProjects, ...p.roleProjects]);
    p.workflowProjects.clear();
    if (p.roleProjects.size > 0) {
      const roleProjects = [...p.roleProjects];
      p.roleProjects.clear();
      for (const projectId of roleProjects) {
        add(utils.role.list.invalidate({ projectId }));
        add(utils.role.get.invalidate({ projectId }));
      }
    }
    if (p.taskLabelProjects.size > 0) {
      const taskLabelProjects = [...p.taskLabelProjects];
      p.taskLabelProjects.clear();
      for (const projectId of taskLabelProjects) {
        add(utils.taskLabel.list.invalidate({ projectId }));
        add(utils.sidebarFold.list.invalidate({ projectId }));
      }
    }
    if (p.loopProjects.size > 0) {
      const loopProjects = [...p.loopProjects];
      p.loopProjects.clear();
      add(reconcileLoopSignal(utils, loopProjects));
    }
    if (p.projectModelProjects.size > 0) {
      const projectModelProjects = [...p.projectModelProjects];
      p.projectModelProjects.clear();
      for (const projectId of projectModelProjects) {
        add(utils.rules.listProjectModels.invalidate({ projectId }));
      }
    }
    if (p.promptRuleProjects.size > 0) {
      const promptRuleProjects = [...p.promptRuleProjects];
      p.promptRuleProjects.clear();
      for (const projectId of promptRuleProjects) {
        add(utils.rules.listPromptRules.invalidate({ projectId }));
      }
    }
    if (workflowProjects.size > 0) {
      add(utils.loop.get.invalidate());
      for (const projectId of workflowProjects) {
        add(utils.loop.list.invalidate({ projectId }));
        add(utils.projectRemotes.hookStatus.invalidate({ projectId }, replaceColdRead));
        add(utils.projectRemotes.forgeAutomation.invalidate({ projectId }, replaceColdRead));
        add(utils.workflow.matrix.invalidate({ projectId }));
        add(utils.workflow.get.invalidate({ projectId }));
        add(utils.workflow.childConfigs.invalidate({ projectId }, replaceColdRead));
        add(
          refreshTaskSliceQueries(queryClient, {
            paths: [
              "task.projectSetupSlice",
              "task.validationSlice",
              "task.taskMetaSlice",
              "task.agentSlice",
              "task.joinableRolesSlice",
            ],
            projectId,
          }),
        );
        add(utils.project.managerHome.invalidate({ projectId }));
      }
    }
    if (p.projectProjects.size > 0) {
      const projectIds = [...p.projectProjects];
      p.projectProjects.clear();
      add(utils.project.list.invalidate(undefined, replaceColdRead));
      add(utils.project.listForAccount.invalidate(undefined, replaceColdRead));
      add(utils.project.artifactViewer.invalidate());
      add(utils.loop.get.invalidate());
      // Every source lists its link targets' slugs, and the changed project
      // may be one of them (rename) or a source (link added or removed).
      add(utils.project.listLinks.invalidate());
      add(utils.projectRemotes.list.invalidate(undefined, replaceColdRead));
      for (const projectId of projectIds) {
        // The signal's receipt already refreshed the default branch checks.
        if (!resetAllRepositories)
          add(resetRepositoryReads(queryClient, projectId, { keepBranchChecks: true }));
        add(utils.projectRemotes.get.invalidate({ projectId }, replaceColdRead));
        add(refreshEligibility(utils, projectId));
        add(utils.projectRemotes.hookStatus.invalidate({ projectId }, replaceColdRead));
        add(utils.projectRemotes.forgeAutomation.invalidate({ projectId }, replaceColdRead));
        add(utils.loop.list.invalidate({ projectId }));
        add(
          refreshTaskSliceQueries(queryClient, {
            paths: ["task.agentSlice", "task.joinableRolesSlice", "task.getValidationTarget"],
            projectId,
          }),
        );
        add(utils.project.managerHome.invalidate({ projectId }));
        // Memory edits and deletes in project settings publish this signal
        // rather than memoryChanged; an open memory header asks this read
        // whether its ref still resolves.
        add(utils.memory.getBySeq.invalidate({ projectId }));
        add(invalidateProjectSlugRefViews(queryClient, projectId));
      }
    }
    if (reads.length === 0) return Promise.resolve();
    return trackResourceRead(Promise.allSettled(reads).then(() => undefined));
  }, [queryClient, trackResourceRead, utils]);

  const inFlight = useCallback((): Promise<void> | undefined => {
    if (resourceReads.current.size === 0) return;
    return Promise.all(resourceReads.current).then(() => undefined);
  }, []);

  const onVisible = useCallback(() => {
    const active = inFlight();
    const queued = flushTimerRef.current === null ? undefined : flushNow();
    if (!active && !queued) return;
    return Promise.all([active, queued].filter((work) => work !== undefined)).then(() => undefined);
  }, [flushNow, inFlight]);

  const scheduleFlush = useCallback(() => {
    if (flushTimerRef.current !== null) return;
    void observeClientWork(
      new Promise<void>((resolve) => {
        finishFlushRef.current = resolve;
      }),
    );
    flushTimerRef.current = setTimeout(() => {
      void flushNow();
    }, 200);
  }, [flushNow]);

  /** Apply one task update to the canonical entity. List, search and
   * detail consumers subscribe to this same record. */
  const patchTaskCard = useCallback(
    (_projectId: string, taskId: string, card: TaskCardWire | null) => {
      taskEntities.apply(taskId, card);
    },
    [taskEntities],
  );

  const dispatch = useCallback(
    (signal: UserSignal) => {
      // Synchronous read, not the rendered value: a frame already in flight
      // must be dropped now, not one render later.
      if (isRealtimeShutdown()) return;
      switch (signal.type) {
        case "repositoryCoverageChanged":
        case "projectDeletionChanged":
          void trackResourceRead(observeClientWork(refreshCredentialReads(queryClient, signal)));
          break;
        case "projectListChanged":
          // Before the batch: a read answered after this point may predate it.
          invalidateUploadLinks();
          bumpRepositorySignal();
          cancelAllHistoricalBranchOpens();
          void trackResourceRead(
            observeClientWork(
              utils.directory.integrationCapabilities.invalidate(undefined, replaceColdRead),
            ),
          );
          void markProjectMembershipChanged(queryClient);
          pendingRef.current.projectList = true;
          scheduleFlush();
          break;

        case "memoryChanged":
          void utils.memory.taskChanges.invalidate({
            projectId: signal.projectId,
            taskId: signal.taskId,
          });
          void utils.memory.taskChangeSummaries.invalidate({
            projectId: signal.projectId,
            taskId: signal.taskId,
          });
          void utils.memory.changelog.invalidate({ projectId: signal.projectId });
          void utils.memory.getBySeq.invalidate({ projectId: signal.projectId });
          void utils.memory.getStage.invalidate({ projectId: signal.projectId });
          void utils.memory.list.invalidate({ projectId: signal.projectId });
          void utils.project.managerHome.invalidate({ projectId: signal.projectId });
          break;

        case "projectMemoryChanged":
          void refreshMemoryDescriptions(queryClient, signal.projectId);
          break;

        case "documentChanged":
          // Partial tRPC input matching targets every page/detail query for
          // this project without disturbing another project's document cache.
          // Revisions too: a write from an agent or a Slack edit adds one, and
          // the metadata panel lists them from its own query.
          void utils.document.list.invalidate({ projectId: signal.projectId });
          void utils.document.groupCounts.invalidate({ projectId: signal.projectId });
          void utils.document.get.invalidate({ projectId: signal.projectId });
          void utils.document.revisions.invalidate({ projectId: signal.projectId });
          // An exact revision's body never changes, but whether it is still the
          // head does: the drawer badges it "Historical revision" once it is not.
          void utils.document.revision.invalidate({ projectId: signal.projectId });
          void utils.document.kinds.invalidate({ projectId: signal.projectId });
          // Discovery: mention pickers are keyed by task, in any project of the account.
          void utils.document.listAttachable.invalidate();
          void invalidateDocumentSearches(queryClient, signal.projectId);
          void utils.project.managerHome.invalidate({ projectId: signal.projectId });
          break;

        case "taskListChanged":
          // Visible tasks have a preceding entity frame for task.list membership.
          // Counts and done rows remain durable envelopes, while search needs
          // a task-group-only refresh for ranking and text membership. Run
          // signals in arrival order instead of merging separate versions in
          // the coarse 200 ms invalidation window.
          taskListReconcileRef.current = taskListReconcileRef.current
            .then(() => reconcileTaskListSignal(queryClient, utils, signal.projectId))
            .catch(() => undefined);
          void trackResourceRead(observeClientWork(taskListReconcileRef.current));
          break;

        case "runtimeUsageChanged":
          runtimeUsage.apply(signal.runtimeId, { [signal.adapter]: signal.snapshot });
          break;

        case "notificationsChanged":
          notificationCardsSink?.({
            accountId: signal.accountId,
            issuedAt: signal.issuedAt,
            cards: signal.cards,
          });
          break;

        case "noticesChanged":
          void utils.externalFailure.listForProject.invalidate();
          void utils.externalFailure.listForIntegration.invalidate();
          // Data, not an invalidation: the frame carries the viewer's complete
          // current set, so the store replaces wholesale (like `taskCardChanged`
          // patches rather than refetching). The account and ordering checks
          // live in the store — see contexts/notices.tsx.
          noticesSink?.({
            accountId: signal.accountId,
            issuedAt: signal.issuedAt,
            notices: signal.notices,
          });
          break;

        case "taskCardChanged":
          patchTaskCard(signal.projectId, signal.taskId, signal.card);
          break;

        case "TaskEntityChanged":
          if (
            signal.fromVersion === null ||
            signal.entity === null ||
            signal.lazySlices.includes("taskMeta")
          )
            invalidateTaskUploads(signal.projectId, signal.taskId, signal.fromVersion === null);
          // Finding decision cards ride the frame's `findings` lazy slice,
          // which only a validation write names — so a title, phase, agent or
          // usage change costs nothing here.
          applyTaskEntityFrame(signal);
          break;

        case "runtimeChanged":
          pendingRef.current.runtime = true;
          scheduleFlush();
          break;

        case "workflowChanged":
        case "roleChanged":
          // A move may commit before the coalesced refresh, even without
          // an observer. Retire each superseded decision input on receipt.
          void trackResourceRead(
            observeClientWork(refreshWorkflowList(utils, signal.projectId).then(() => undefined)),
          );
          if (signal.type === "roleChanged") pendingRef.current.roleProjects.add(signal.projectId);
          else pendingRef.current.workflowProjects.add(signal.projectId);
          scheduleFlush();
          break;

        case "taskLabelChanged":
          pendingRef.current.taskLabelProjects.add(signal.projectId);
          scheduleFlush();
          break;

        case "loopChanged":
          pendingRef.current.loopProjects.add(signal.projectId);
          scheduleFlush();
          break;

        case "promptRuleChanged":
          pendingRef.current.promptRuleProjects.add(signal.projectId);
          scheduleFlush();
          break;

        case "projectModelChanged":
          pendingRef.current.projectModelProjects.add(signal.projectId);
          scheduleFlush();
          break;

        case "projectChanged":
          void trackResourceRead(
            observeClientWork(
              refreshTaskSliceQueries(queryClient, {
                paths: ["task.taskMetaSlice"],
                projectId: signal.projectId,
              }),
            ),
          );
          invalidateUploadLinks(signal.projectId);
          cancelHistoricalBranchOpensForProject(signal.projectId);
          if (signal.repositoryConflict) {
            // An observation changes local eligibility, not branch names.
            // Rechecking the project default could probe a healthy sibling.
            void trackResourceRead(
              observeClientWork(
                Promise.allSettled([
                  refreshProjectDefault(utils, signal.projectId),
                  utils.task.repositorySetup.invalidate(
                    { projectId: signal.projectId },
                    replaceColdRead,
                  ),
                  utils.projectRemotes.list.invalidate(undefined, replaceColdRead),
                  utils.projectRemotes.get.invalidate(
                    { projectId: signal.projectId },
                    replaceColdRead,
                  ),
                  cancelArtifactReads(queryClient, signal.projectId),
                  refreshTaskSliceQueries(queryClient, {
                    paths: ["task.artifactSlice"],
                    projectId: signal.projectId,
                  }),
                ]).then(() => undefined),
              ),
            );
            break;
          }
          bumpRepositorySignal(signal.projectId);
          // Fence branch verdicts before publishing the replacement default.
          void trackResourceRead(
            observeClientWork(
              Promise.allSettled([
                refreshBranchChecks(utils, signal.projectId),
                refreshProjectDefault(utils, signal.projectId),
                refreshRetirements(queryClient, signal.projectId),
                cancelArtifactReads(queryClient, signal.projectId),
                refreshTaskSliceQueries(queryClient, {
                  paths: ["task.artifactSlice"],
                  projectId: signal.projectId,
                }),
              ]).then(() => undefined),
            ),
          );
          void trackResourceRead(observeClientWork(invalidateListedProjectDoneReads(queryClient)));
          setLatestProjectChange({ projectId: signal.projectId, slug: signal.slug });
          pendingRef.current.projectProjects.add(signal.projectId);
          scheduleFlush();
          break;

        // Keep the legacy detail tags as no-ops for wire compatibility.
        case "taskChanged":
        case "todoChanged":
        case "agentChanged":
        case "planChanged":
        case "userQuestionChanged":
          break;
      }
    },
    [
      scheduleFlush,
      patchTaskCard,
      noticesSink,
      notificationCardsSink,
      runtimeUsage,
      applyTaskEntityFrame,
      queryClient,
      trackResourceRead,
      utils,
    ],
  );

  useEffect(() => {
    return () => {
      if (flushTimerRef.current !== null) clearTimeout(flushTimerRef.current);
      finishFlushRef.current?.();
    };
  }, []);

  // On `/ws/user` reconnect, reconcile state missed while disconnected.
  // `/ws/user` has no `?after=` replay, so catch-up splits four ways:
  // - repository reads reset once: a broad refetch between cancellation and
  //   reset can spend the open file picker's only recovery on a canceled read;
  // - `task.list` (every task in every open project) takes precise
  //   per-project cursor pages + a membership-aware merge for the projects on
  //   screen (`reconcileTaskLists`);
  // - `project.list` refreshes before the Done reads, which then refetch only
  //   for listed projects: a project deleted while disconnected may still be
  //   rendered, and its Done reads would 404;
  // - everything else `/ws/user` drives (search.everything,
  //   role/workflow/runtime lists, goal children, …) has no delta mechanism
  //   and is invalidated broadly.
  // Transport open precedes membership registration. Wait for a hub frame
  // before reading state whose only notification can fall in that gap.
  const credentialReads = useMemo(
    () => [
      getQueryKey(trpc.projectRemotes.coverage),
      getQueryKey(trpc.accountGitPat.list),
      getQueryKey(trpc.accountGitPat.get),
    ],
    [],
  );
  const onSubscribed = useCallback(async () => {
    await Promise.allSettled([
      observeClientWork(refreshRetirements(queryClient)),
      observeClientWork(refreshMemoryDescriptions(queryClient)),
      observeClientWork(
        queryClient.invalidateQueries({
          predicate: (query) =>
            accountCredentialKey(query.queryKey, credentialReads) && replaceCredentialRead(query),
        }),
      ),
    ]);
  }, [queryClient, credentialReads]);

  const onResync = useCallback(async () => {
    const generation = clientCacheGeneration();
    // A failure in one family must not stop waiting for the other.
    await Promise.allSettled([
      observeClientWork(catchUpRepositoryReads(queryClient)),
      observeClientWork(reconcileTaskLists(queryClient, utils)),
      // A missed retirement changes commit eligibility without a task update.
      observeClientWork(cancelArtifactReads(queryClient)),
      observeClientWork(refreshTaskSliceQueries(queryClient)),
      observeClientWork(
        utils.invalidate(undefined, {
          predicate: (query) => {
            if (accountCredentialKey(query.queryKey, credentialReads)) return false;
            // A change committed before registration sends no signal, so these
            // are read in `onSubscribed`.
            if (partialMatchKey(query.queryKey, MEMORY_DESCRIPTIONS_QUERY_PATH_HEAD)) return false;
            // Reconnect also consumes deferred task-list notices.
            if (partialMatchKey(query.queryKey, MANAGER_HOME_QUERY_PATH_HEAD))
              return replaceColdRead.predicate(query);
            return (
              !isRefreshedSliceQuery(query.queryKey) &&
              !isTaskListQuery(query.queryKey) &&
              !isProjectMembershipGatedQuery(query.queryKey) &&
              !repositoryReadPath(query.queryKey)
            );
          },
        }),
      ),
      observeClientWork(refreshProjectMembershipThenDoneReads(queryClient)),
    ]);
    if (isClientCacheGeneration(generation))
      await getTaskSliceInvalidationCoalescer(queryClient).whenIdle();
  }, [queryClient, utils, credentialReads]);

  const recoverTaskCard = useCallback(
    async (scope: MalformedTaskCardScope) => {
      const generation = clientCacheGeneration();
      await healTaskEntity(scope);
      if (isClientCacheGeneration(generation))
        await getTaskSliceInvalidationCoalescer(queryClient).whenIdle();
    },
    [healTaskEntity, queryClient],
  );

  // No auth gate here: this provider mounts only under the `(app)` layout,
  // which redirects to `/login` when there is no session, so reaching this
  // point means authenticated. The socket stays open until sign-out latches
  // `shutdownRealtime` or the layout unmounts.
  const { connectionState, requestJournalHeads } = useUserUiEvents(
    dispatch,
    !shutdown,
    onResync,
    recoverTaskCard,
    onVisible,
    onSubscribed,
  );
  useEffect(() => {
    if (connectionState !== "open" || shutdown) return;
    const projectIds = [...failedProjectSet(queryClient)];
    if (projectIds.length > 0)
      void reconcileTaskLists(queryClient, utils, undefined, projectIds).catch(() => undefined);
  }, [connectionState, shutdown, queryClient, utils]);

  return (
    <RuntimeUsageContext.Provider value={runtimeUsage}>
      <ProjectChangeContext value={latestProjectChange}>
        <JournalHeadsContext value={requestJournalHeads}>{children}</JournalHeadsContext>
      </ProjectChangeContext>
    </RuntimeUsageContext.Provider>
  );
}
