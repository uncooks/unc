"use client";

import { getTaskEntityFrameQueue } from "@/lib/task-entity-frame-queue";

import { useCallback, useEffect, useMemo } from "react";
import {
  hashKey,
  useQueryClient,
  type InvalidateOptions,
  type QueryClient,
  type QueryKey,
} from "@tanstack/react-query";
import { queryPath } from "@/lib/client-cache/policy";
import {
  getTaskSliceInvalidationCoalescer,
  sliceTargetKey,
  type SliceInvalidationTarget,
} from "@/lib/task-slice-invalidation-coalescer";
import { getTaskSliceFreshness, taskDetailQueryKey } from "@/lib/task-slice-freshness";
import { applyTaskAgentSlicePatch, type PatchableAgentSlice } from "@/lib/task-agent-slice-patch";
import { trpc } from "@/components/providers";
import { useTaskEntityCache } from "@/contexts/task-entity-cache";
import type { TaskEntityChangeFrame, TaskEntityLazySlice } from "@/lib/task-entity-frame";
import { type TaskEntityFrameScope } from "@/lib/task-entity-frame-reconcile";
import { subscribeOnline } from "@/lib/server-reachability";
import { invalidateListedProjectDoneReads } from "@/lib/client-cache/done-reads-gate";

interface ScopedInvalidator<Input = TaskEntityFrameScope> {
  invalidate: (input: Input, filters?: undefined, options?: InvalidateOptions) => Promise<void>;
}
interface UnscopedInvalidator {
  invalidate: (
    input?: undefined,
    filters?: undefined,
    options?: InvalidateOptions,
  ) => Promise<void>;
}

interface TaskEntitySliceQueryInvalidators {
  task: {
    planSlice: ScopedInvalidator;
    todoSlice: ScopedInvalidator;
    resultSlice: ScopedInvalidator;
    artifactSlice: ScopedInvalidator;
    agentSlice: ScopedInvalidator;
    agentCommandAttempts: ScopedInvalidator;
    joinableRolesSlice: ScopedInvalidator;
    findingDecisionCards: ScopedInvalidator;
    validationSlice: ScopedInvalidator;
    getValidationTarget: UnscopedInvalidator;
    taskMetaSlice: ScopedInvalidator;
    runtimeSlice: ScopedInvalidator;
    goalSlice: ScopedInvalidator;
    documentsSlice: ScopedInvalidator;
    uncoverSlice: ScopedInvalidator;
    projectSetupSlice: ScopedInvalidator;
    childrenSlice: ScopedInvalidator;
    channels: { list: ScopedInvalidator<Pick<TaskEntityFrameScope, "taskId">> };
  };
  project: { getResultView: UnscopedInvalidator };
  memory: {
    taskChanges: ScopedInvalidator;
    taskChangeSummaries: ScopedInvalidator;
  };
}

type ScopedSliceQueryPath =
  | `task.${Exclude<keyof TaskEntitySliceQueryInvalidators["task"], "getValidationTarget" | "channels">}`
  | `memory.${keyof TaskEntitySliceQueryInvalidators["memory"]}`;
type UnscopedSliceQueryPath = "task.getValidationTarget" | "project.getResultView";
const CHANNEL_ROSTER_PATH = "task.channels.list";
type SliceQueryPath = ScopedSliceQueryPath | UnscopedSliceQueryPath | typeof CHANNEL_ROSTER_PATH;

const UNSCOPED_SLICE_QUERY_PATHS = new Set<SliceQueryPath>([
  "task.getValidationTarget",
  "project.getResultView",
]);

/** The query families each lazy slice refreshes. */
const TASK_ENTITY_SLICE_QUERY_PATHS: Record<TaskEntityLazySlice, readonly SliceQueryPath[]> = {
  plans: ["task.planSlice"],
  todos: ["task.todoSlice"],
  // Memory application and repair effects are result effects.
  results: [
    "task.resultSlice",
    "project.getResultView",
    "memory.taskChanges",
    "memory.taskChangeSummaries",
  ],
  artifacts: ["task.artifactSlice"],
  // The attempts query is keyed by attempt ids as well; the scope-shaped
  // input matches every one of them for this task.
  agents: ["task.agentSlice", "task.agentCommandAttempts"],
  usage: ["task.agentSlice"],
  findings: ["task.findingDecisionCards"],
  validation: ["task.validationSlice"],
  // The query is keyed by a selector in addition to the task scope. A
  // scope-shaped input is a different tRPC key, so it does not reach an open
  // target drawer. The frame does not name a selector; stale every cached
  // target and let active observers refetch.
  validationTargets: ["task.getValidationTarget"],
  // Both reads depend on task_channels. The roster stays viewer-filtered and
  // uses its own tRPC query rather than exposing channel rows in the frame.
  taskMeta: ["task.taskMetaSlice", CHANNEL_ROSTER_PATH],
  rollover: ["task.taskMetaSlice"],
  runtime: ["task.runtimeSlice"],
  goal: ["task.goalSlice"],
  documents: ["task.documentsSlice"],
  uncover: ["task.uncoverSlice"],
  joinableRoles: ["task.joinableRolesSlice"],
  projectSetup: ["task.projectSetupSlice"],
  children: ["task.childrenSlice"],
};

const ACTIONS_PATH = "task.actions";
type RefreshedQueryPath = SliceQueryPath | typeof ACTIONS_PATH;

const REFRESHED_QUERY_PATHS: ReadonlySet<string> = new Set<RefreshedQueryPath>([
  ACTIONS_PATH,
  ...Object.values(TASK_ENTITY_SLICE_QUERY_PATHS).flat(),
]);

/**
 * Queries whose response carries the task version it was read at. The rest
 * depend on rows another task or a viewer owns, so no version of this task
 * proves them current.
 */
const VERSIONED_QUERY_PATHS: ReadonlySet<string> = new Set<RefreshedQueryPath>([
  ACTIONS_PATH,
  "task.planSlice",
  "task.todoSlice",
  "task.resultSlice",
  "task.artifactSlice",
  "task.agentSlice",
  "task.validationSlice",
  "task.taskMetaSlice",
  "task.runtimeSlice",
  "task.goalSlice",
  "task.documentsSlice",
  "task.uncoverSlice",
  "task.projectSetupSlice",
  "task.joinableRolesSlice",
]);

/** Identity of the query family `path` has for a task; one key for every source of refetches. */
function sliceQueryFamily(
  path: RefreshedQueryPath,
  { projectId, taskId }: TaskEntityFrameScope,
): Pick<SliceInvalidationTarget, "key" | "queryKey"> {
  if (UNSCOPED_SLICE_QUERY_PATHS.has(path as SliceQueryPath))
    return { key: path, queryKey: [path.split(".")] };
  const input = path === CHANNEL_ROSTER_PATH ? { taskId } : { projectId, taskId };
  return { key: sliceTargetKey(path, input), queryKey: [path.split("."), { input }] };
}

/** True for a query `refreshTaskSliceQueries` covers. */
export function isRefreshedSliceQuery(queryKey: QueryKey): boolean {
  const path = queryPath(queryKey);
  return path !== null && REFRESHED_QUERY_PATHS.has(path);
}

/**
 * Refreshes the cached task slices made stale by a change no task version
 * covers: a reconnect, or a memory, role, runtime or project signal. All of
 * them are marked stale at once, which revokes their confirmation. The mounted
 * ones are then refetched through the shared coalescer, where only a read
 * started after the change counts.
 */
export function refreshTaskSliceQueries(
  queryClient: QueryClient,
  {
    paths,
    projectId,
    taskId,
  }: { paths?: readonly RefreshedQueryPath[]; projectId?: string; taskId?: string } = {},
): Promise<void> {
  const wanted: ReadonlySet<string> = paths ? new Set(paths) : REFRESHED_QUERY_PATHS;
  const targets = new Map<string, SliceInvalidationTarget>();
  const stale = queryClient.getQueryCache().findAll({
    predicate: ({ queryKey }) => {
      const scope = querySliceScope(queryKey);
      return (
        wanted.has(queryPath(queryKey) ?? "") &&
        (projectId === undefined || scope.projectId === projectId) &&
        (taskId === undefined || scope.taskId === taskId)
      );
    },
  });
  const matched = new Set(stale);
  void queryClient
    .invalidateQueries({ predicate: (query) => matched.has(query), refetchType: "none" })
    .catch(() => undefined);
  for (const query of stale) {
    if (!query.isActive()) continue;
    const path = queryPath(query.queryKey) as RefreshedQueryPath;
    const input = querySliceScope(query.queryKey);
    // A family without a scope spans projects, so each of its queries is a target.
    const family = UNSCOPED_SLICE_QUERY_PATHS.has(path as SliceQueryPath)
      ? { key: `${path}:${query.queryHash}`, queryKey: query.queryKey }
      : sliceQueryFamily(path, { projectId: input.projectId ?? "", taskId: input.taskId ?? "" });
    targets.set(family.key, {
      ...family,
      invalidate: (options) =>
        queryClient.invalidateQueries({ queryKey: family.queryKey }, options),
    });
  }
  const coalescer = getTaskSliceInvalidationCoalescer(queryClient);
  return Promise.all([...targets.values()].map((target) => coalescer.enqueue(target))).then(
    () => undefined,
  );
}

function querySliceScope(queryKey: QueryKey): Partial<TaskEntityFrameScope> {
  return (queryKey[1] as { input?: Partial<TaskEntityFrameScope> } | undefined)?.input ?? {};
}

function invalidateSliceQuery(
  utils: TaskEntitySliceQueryInvalidators,
  path: SliceQueryPath,
  input: TaskEntityFrameScope,
  options?: InvalidateOptions,
): Promise<void> {
  if (path === CHANNEL_ROSTER_PATH) {
    const rosterScope = { taskId: input.taskId };
    const list = utils.task.channels.list;
    return options
      ? list.invalidate(rosterScope, undefined, options)
      : list.invalidate(rosterScope);
  }
  const [router, procedure] = path.split(".") as [keyof TaskEntitySliceQueryInvalidators, string];
  const invalidator = (utils[router] as Record<string, ScopedInvalidator | UnscopedInvalidator>)[
    procedure
  ];
  if (!invalidator) throw new Error(`missing invalidator for ${path}`);
  if (UNSCOPED_SLICE_QUERY_PATHS.has(path)) {
    const unscoped = invalidator as UnscopedInvalidator;
    return options ? unscoped.invalidate(undefined, undefined, options) : unscoped.invalidate();
  }
  const scoped = invalidator as ScopedInvalidator;
  return options ? scoped.invalidate(input, undefined, options) : scoped.invalidate(input);
}

/** One coalescer target per query family the slice refreshes for this task. */
export function taskEntitySliceInvalidationTargets(
  utils: TaskEntitySliceQueryInvalidators,
  { projectId, taskId }: TaskEntityFrameScope,
  slice: TaskEntityLazySlice,
  atVersion?: number,
): SliceInvalidationTarget[] {
  const input = { projectId, taskId };
  return TASK_ENTITY_SLICE_QUERY_PATHS[slice].map((path) => ({
    ...sliceQueryFamily(path, input),
    ...(VERSIONED_QUERY_PATHS.has(path) ? { atVersion } : {}),
    invalidate: (options) => invalidateSliceQuery(utils, path, input, options),
  }));
}

/**
 * Refetches every cached child list without the debounce window. Each list is
 * its own target, so a slow list of one goal cannot cause a second read of
 * another's.
 */
export function refreshChildLists(queryClient: QueryClient): Promise<void> {
  const coalescer = getTaskSliceInvalidationCoalescer(queryClient);
  return Promise.all(
    queryClient
      .getQueryCache()
      .findAll({ queryKey: [["task", "childrenSlice"]] })
      .map(({ queryKey }) => {
        const { projectId = "", taskId = "" } = querySliceScope(queryKey);
        const family = sliceQueryFamily("task.childrenSlice", { projectId, taskId });
        return coalescer.enqueue(
          {
            ...family,
            invalidate: (options) =>
              queryClient.invalidateQueries({ queryKey: family.queryKey }, options),
          },
          { immediate: true },
        );
      }),
  ).then(() => undefined);
}

export function invalidateTaskEntitySliceQueries(
  utils: TaskEntitySliceQueryInvalidators,
  { projectId, taskId }: TaskEntityFrameScope,
  slice: TaskEntityLazySlice,
  targets = new Set<string>(),
  options?: InvalidateOptions,
): Promise<void> {
  const input = { projectId, taskId };
  return Promise.all(
    TASK_ENTITY_SLICE_QUERY_PATHS[slice].map((path) => {
      if (targets.has(path)) return Promise.resolve();
      targets.add(path);
      return invalidateSliceQuery(utils, path, input, options);
    }),
  ).then(() => undefined);
}

interface AgentSliceCache<Slice> {
  getData(input: TaskEntityFrameScope): Slice | undefined;
  setData(input: TaskEntityFrameScope, data: Slice): void;
}

/**
 * Patch a resident, settled `task.agentSlice` in place. A missing, invalidated
 * or fetching query is left to the invalidation the caller falls back to: its
 * next response may already be older than the patch.
 */
export function applyAgentPatchToQueryCache<Slice extends PatchableAgentSlice>(
  queryClient: QueryClient,
  agentSlice: AgentSliceCache<Slice>,
  frame: TaskEntityChangeFrame,
): boolean {
  const input = { projectId: frame.projectId, taskId: frame.taskId };
  const query = queryClient
    .getQueryCache()
    .get(hashKey(taskDetailQueryKey(input, "task.agentSlice")));
  if (!query || query.state.isInvalidated || query.state.fetchStatus !== "idle") return false;
  const data = agentSlice.getData(input);
  if (data === undefined) return false;
  const next = applyTaskAgentSlicePatch(data, frame);
  if (next === null) return false;
  agentSlice.setData(input, next);
  return true;
}

export function useApplyTaskEntityFrame() {
  const utils = trpc.useUtils();
  const queryClient = useQueryClient();
  const cache = useTaskEntityCache();
  const freshness = useMemo(
    () =>
      getTaskSliceFreshness(queryClient, cache, {
        fetchEntity: ({ projectId, taskId }) =>
          utils.client.task.entity.query({ projectId, id: taskId }),
      }),
    [queryClient, cache, utils],
  );

  const coalescer = useMemo(() => getTaskSliceInvalidationCoalescer(queryClient), [queryClient]);
  const dependencies = useMemo(
    () => ({
      cache,
      applyFrame: (frame: TaskEntityChangeFrame) => freshness.applyFrame(frame),
      // Observed so the task view reads as syncing while a heal or gap read
      // for its task is open; the read itself is unchanged.
      fetchEntity: ({ projectId, taskId }: TaskEntityFrameScope) =>
        freshness.trackHealRead(
          { projectId, taskId },
          utils.client.task.entity.query({ projectId, id: taskId }),
        ),
      confirmEntity: (scope: TaskEntityFrameScope) => {
        freshness.confirmTask(scope);
        freshness.healApplied(scope);
      },
      applyAgentPatch: (frame: TaskEntityChangeFrame) =>
        applyAgentPatchToQueryCache(
          queryClient,
          {
            getData: (input) => utils.task.agentSlice.getData(input),
            setData: (input, data) => {
              utils.task.agentSlice.setData(input, data);
            },
          },
          frame,
        ),
      invalidateActions: ({ projectId, taskId }: TaskEntityFrameScope, atVersion?: number) => {
        const input = { projectId, taskId };
        return coalescer.enqueue({
          ...sliceQueryFamily(ACTIONS_PATH, input),
          atVersion,
          invalidate: (options) => utils.task.actions.invalidate(input, undefined, options),
        });
      },
      invalidateSlice: (
        scope: TaskEntityFrameScope,
        slice: TaskEntityLazySlice,
        _targets?: Set<string>,
        atVersion?: number,
      ) =>
        Promise.all(
          taskEntitySliceInvalidationTargets(utils, scope, slice, atVersion).map((target) =>
            coalescer.enqueue(target),
          ),
        ).then(() => undefined),
      invalidateChildren: () => refreshChildLists(queryClient),
      whenSlicesIdle: () => coalescer.whenIdle(),
      invalidateDoneReads: () => invalidateListedProjectDoneReads(queryClient),
    }),
    [cache, coalescer, freshness, queryClient, utils],
  );

  const queue = useMemo(() => getTaskEntityFrameQueue(dependencies), [dependencies]);
  // A heal that failed while the server was down runs again once it answers.
  useEffect(() => queue.attach(document, subscribeOnline), [queue]);
  const applyTaskEntityFrame = useCallback(
    (frame: TaskEntityChangeFrame) => {
      queue.apply(frame);
    },
    [queue],
  );
  const heal = useCallback(
    (scope: TaskEntityFrameScope) => freshness.trackHeal(scope, queue.heal(scope)),
    [freshness, queue],
  );
  const reachTaskVersion = useCallback(
    (scope: TaskEntityFrameScope, version: number, onBehind: () => void) => {
      freshness.reachVersion(scope, version, onBehind);
    },
    [freshness],
  );
  return { applyTaskEntityFrame, healTaskEntity: heal, reachTaskVersion };
}
