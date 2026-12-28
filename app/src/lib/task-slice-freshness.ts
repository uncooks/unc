import { hashKey, type QueryClient, type QueryKey } from "@tanstack/react-query";
import {
  RESOURCE_JOINED_TASK_SLICE_PATHS,
  TASK_DETAIL_QUERY_PATHS,
  isTaskDetailQueryPath,
  queryPath,
  type TaskDetailQueryPath,
} from "@/lib/client-cache/policy";
import { detailKeySchema } from "@/lib/client-cache/schema";
import {
  clientCacheGeneration,
  isClientCacheGeneration,
  onClientCacheReset,
} from "@/lib/client-cache/generation";
import { isTaskCacheRecord } from "@/lib/task-entity-cache-checkpoint";
import { taskEntitySchema, type TaskEntity } from "@/lib/task-state/entity";
import type {
  TaskEntityCache,
  TaskEntityFrameResult,
  TaskCacheValue,
} from "@/lib/task-entity-cache";
import type { TaskEntityChangeFrame } from "@/lib/task-entity-frame";
import {
  getTaskSliceInvalidationCoalescer,
  sliceTargetKey,
} from "@/lib/task-slice-invalidation-coalescer";
import { responseViewVersion } from "@/lib/task-view-version";
import { subscribeWhileAlive } from "@/lib/owned-subscription";

export interface TaskFreshnessScope {
  projectId: string;
  taskId: string;
}
export interface TaskSliceFreshnessDependencies {
  fetchEntity(scope: TaskFreshnessScope): Promise<TaskEntity | null>;
}
interface SliceState {
  path: TaskDetailQueryPath;
  queryKey: QueryKey;
  /** `hashKey(queryKey)`, computed once: reconcile runs after every query-cache event. */
  queryHash: string;
  confirmed: boolean;
  /** Confirmed at least once in this document. Invalidation keeps it; removal clears it. */
  everConfirmed: boolean;
  fetched: boolean;
  bootRequested: boolean;
  behindRetries: number;
  inFlight?: Promise<void>;
}
interface TaskState extends TaskFreshnessScope {
  confirmed: boolean;
  version?: number;
  entityRequested: boolean;
  /** Mounted views watching this task; only watched tasks get an entity read. */
  watchers: number;
  /** `task.entity` reads in flight for this task, from boot confirmation and frame heals alike. */
  entityReads: number;
  /** An entity heal was requested and no read started after it has been applied yet. */
  healRequested: boolean;
  /** Bumped on every heal request, so a settling older heal leaves a newer request pending. */
  healGeneration: number;
  /** The newest heal generation a fulfilled entity read covers; applying it settles that heal. */
  healAnswered: number;
  /** A socket replay's version, kept until a settled entity can be compared with it. */
  replayed?: { version: number; heal: () => void };
  slices: Map<TaskDetailQueryPath, SliceState>;
}
/**
 * What `reconcile` does for one slice this pass. `fetching` also marks the
 * slice boot-requested; `skip` and `none` do nothing.
 */
type SliceAction = "skip" | "fetching" | "none" | "boot" | "confirm" | "retry";
let controllers = new WeakMap<QueryClient, TaskSliceFreshnessController>();
const backgroundPaths = new Set<TaskDetailQueryPath>([
  ...RESOURCE_JOINED_TASK_SLICE_PATHS,
  "task.snapshot",
  "task.actions",
]);
/**
 * Queries whose version-tracked fields are materialized from the resident
 * entity: an entity advance already reaches them, so a behind `viewVersion`
 * never revokes or refetches them.
 */
function entityMaterialized(path: TaskDetailQueryPath): boolean {
  return path === "task.snapshot";
}
export function taskDetailQueryKey(scope: TaskFreshnessScope, path: TaskDetailQueryPath): QueryKey {
  return [path.split("."), { input: scope, type: "query" }];
}

/**
 * Task queries outside the freshness policy that the Syncing line still waits
 * on while a view keeps them active. Observed only: their fetch behaviour is
 * their own.
 */
export const TASK_SYNC_OBSERVED_PATHS = ["task.findingDecisionCards"] as const;
export type TaskSyncPath = TaskDetailQueryPath | (typeof TASK_SYNC_OBSERVED_PATHS)[number];

const NO_PENDING: readonly TaskSyncPath[] = [];

/** One document's confirmation latches and refetch budget, shared by all observers. */
export class TaskSliceFreshnessController {
  private readonly tasks = new Map<string, TaskState>();
  private readonly projects = new Set<string>();
  private readonly listeners = new Set<() => void>();
  private readonly generation = clientCacheGeneration();
  private revision = 0;
  private scheduled = false;
  private stopped = false;
  private frameTask: string | undefined;
  private readonly unsubscribeQueries: () => void;
  private readonly unsubscribeEntities: () => void;
  private readonly unsubscribeReset: () => void;
  private readonly unsubscribeCoalescer: () => void;
  /** Last published pending paths per task, kept by reference until they change. */
  private readonly pendingSnapshots = new Map<string, readonly TaskSyncPath[]>();
  private readonly pendingListeners = new Set<() => void>();
  private readonly reconcileListeners = new Set<() => void>();
  constructor(
    readonly queryClient: QueryClient,
    readonly cache: TaskEntityCache,
    private dependencies: TaskSliceFreshnessDependencies,
  ) {
    // Freshness comes from this controller and frame invalidations. Cold queries
    // still fetch normally because an absent value is stale at every staleTime.
    for (const path of TASK_DETAIL_QUERY_PATHS)
      queryClient.setQueryDefaults([path.split(".")], { staleTime: Infinity });
    queryClient.setQueryDefaults([["task", "list"]], { staleTime: Infinity });
    this.unsubscribeQueries = queryClient.getQueryCache().subscribe((event) => {
      if (!this.live()) return;
      const path = queryPath(event.query.queryKey as QueryKey);
      if (path && isTaskDetailQueryPath(path)) {
        const parsed = detailKeySchema.safeParse(event.query.queryKey);
        if (!parsed.success) return;
        const task = this.task(parsed.data[1].input);
        const slice = this.slice(task, path);
        if (event.type === "removed") slice.everConfirmed = false;
        if (
          event.type === "removed" ||
          (event.type === "updated" &&
            (event.query.state.data === undefined || event.action.type === "invalidate"))
        ) {
          if (slice.confirmed) {
            slice.confirmed = false;
            this.emit();
          }
        }
        if (event.type === "updated" && event.action.type === "success" && !event.action.manual) {
          slice.fetched = true;
          slice.bootRequested = true;
          if (path === "task.snapshot") this.confirmEntity(task);
          const version = responseViewVersion(this.sliceData(slice));
          this.setConfirmed(
            slice,
            version !== undefined && (entityMaterialized(path) || version >= (task.version ?? 0)),
          );
          this.emit();
        }
      } else if (
        path === "task.entity" &&
        event.type === "updated" &&
        event.action.type === "success" &&
        !event.action.manual
      ) {
        const parsed = taskEntitySchema.safeParse(event.query.state.data);
        if (parsed.success) {
          this.cache.hydrateEntity(parsed.data.id, parsed.data);
          this.confirmEntity(
            this.task({ projectId: parsed.data.projectId, taskId: parsed.data.id }),
          );
        }
      }
      this.schedule();
    });
    this.unsubscribeEntities = cache.subscribe(() => {
      if (!this.live()) return;
      for (const task of this.tasks.values()) {
        const version = cache.effectiveVersion(task.taskId);
        if (version === undefined || version === task.version) continue;
        const advanced = task.version !== undefined && version > task.version;
        task.version = version;
        if (advanced && this.frameTask !== task.taskId) this.revokeBehind(task);
      }
      this.schedule();
    });
    this.unsubscribeReset = subscribeWhileAlive(this, onClientCacheReset, (controller) => {
      controller.stop();
    });
    // A queued frame invalidation is pending work for its slice before any
    // query-cache event says so.
    this.unsubscribeCoalescer = getTaskSliceInvalidationCoalescer(queryClient).subscribe(() => {
      if (this.live()) this.schedule();
    });
  }
  private live(): boolean {
    return !this.stopped && isClientCacheGeneration(this.generation);
  }
  updateDependencies(dependencies: TaskSliceFreshnessDependencies): void {
    this.dependencies = dependencies;
  }
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  getRevision = (): number => this.revision;
  /**
   * Calls `settled` once `scope` has no pending path, checking now and after
   * every reconcile pass, so work started since the last published list
   * counts. Returns a disposer.
   */
  whenSettled(scope: TaskFreshnessScope, settled: () => void): () => void {
    const check = () => {
      if (this.pendingPaths(scope).length > 0) return;
      this.reconcileListeners.delete(check);
      settled();
    };
    this.reconcileListeners.add(check);
    check();
    return () => {
      this.reconcileListeners.delete(check);
    };
  }
  /** Notified only when some task's published pending paths change. */
  subscribePending = (listener: () => void): (() => void) => {
    this.pendingListeners.add(listener);
    return () => {
      this.pendingListeners.delete(listener);
    };
  };
  /**
   * The task's published pending paths: the same array until they change,
   * empty once every watched slice settled.
   */
  getPending(scope: TaskFreshnessScope): readonly TaskSyncPath[] {
    return this.pendingSnapshots.get(JSON.stringify([scope.projectId, scope.taskId])) ?? NO_PENDING;
  }
  private emit(): void {
    this.revision += 1;
    for (const listener of this.listeners) listener();
  }
  private task(scope: TaskFreshnessScope): TaskState {
    const key = JSON.stringify([scope.projectId, scope.taskId]);
    const existing = this.tasks.get(key);
    if (existing) return existing;
    const task: TaskState = {
      ...scope,
      confirmed: false,
      version: this.cache.effectiveVersion(scope.taskId),
      entityRequested: false,
      watchers: 0,
      entityReads: 0,
      healRequested: false,
      healGeneration: 0,
      healAnswered: 0,
      slices: new Map(),
    };
    this.tasks.set(key, task);
    return task;
  }
  private slice(task: TaskState, path: TaskDetailQueryPath): SliceState {
    const existing = task.slices.get(path);
    if (existing) return existing;
    const queryKey = taskDetailQueryKey({ projectId: task.projectId, taskId: task.taskId }, path);
    const slice: SliceState = {
      path,
      queryKey,
      queryHash: hashKey(queryKey),
      confirmed: false,
      everConfirmed: false,
      fetched: false,
      bootRequested: false,
      behindRetries: 0,
    };
    task.slices.set(path, slice);
    return slice;
  }
  /**
   * Registers a mounted view's interest in a task. Every task the query cache
   * mentions is tracked, but only a watched one gets the fallback entity read,
   * so a broad invalidation over a large resident cache sends none. Returns the
   * view's release; calling it more than once releases once.
   */
  watch(scope: TaskFreshnessScope, paths: readonly TaskDetailQueryPath[]): () => void {
    if (!scope.projectId || !scope.taskId || !this.live()) return () => undefined;
    const task = this.task(scope);
    for (const path of paths) this.slice(task, path);
    task.watchers += 1;
    this.schedule();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      task.watchers -= 1;
    };
  }
  isEntityConfirmed(scope: TaskFreshnessScope): boolean {
    return this.tasks.get(JSON.stringify([scope.projectId, scope.taskId]))?.confirmed ?? false;
  }
  isConfirmed(scope: TaskFreshnessScope, path: TaskDetailQueryPath): boolean {
    return (
      this.tasks.get(JSON.stringify([scope.projectId, scope.taskId]))?.slices.get(path)
        ?.confirmed ?? false
    );
  }
  /**
   * True once the slice was confirmed in this document, and it stays true while
   * later invalidations refetch it. Controls that bind an exact server witness
   * use it: the server refuses a stale witness, so a revalidation does not need
   * to disable them.
   */
  wasConfirmed(scope: TaskFreshnessScope, path: TaskDetailQueryPath): boolean {
    return (
      this.tasks.get(JSON.stringify([scope.projectId, scope.taskId]))?.slices.get(path)
        ?.everConfirmed ?? false
    );
  }
  /**
   * Paths of this task with work still outstanding, in
   * `TASK_DETAIL_QUERY_PATHS` then `TASK_SYNC_OBSERVED_PATHS` order. Read-only: it observes the queries the
   * mounted views already run and never requests anything. A slice settles on
   * success, on an idle error, when nothing will refetch it, or when its
   * behind-version retries run out, so the list always drains.
   */
  pendingPaths(scope: TaskFreshnessScope): TaskSyncPath[] {
    const task = this.tasks.get(JSON.stringify([scope.projectId, scope.taskId]));
    return task ? this.pendingOf(task) : [];
  }
  private pendingOf(task: TaskState): TaskSyncPath[] {
    const pending = new Set<TaskDetailQueryPath>();
    if (task.healRequested || task.entityReads > 0) pending.add("task.snapshot");
    const coalescer = getTaskSliceInvalidationCoalescer(this.queryClient);
    for (const slice of task.slices.values()) {
      const query = this.sliceQuery(slice);
      if (!query?.isActive()) continue;
      const action = this.sliceAction(task, slice, query);
      if (
        action === "fetching" ||
        action === "boot" ||
        action === "confirm" ||
        action === "retry" ||
        query.state.fetchStatus === "paused" ||
        slice.inFlight !== undefined ||
        coalescer.isQueued(slice.queryKey)
      )
        pending.add(slice.path);
    }
    const observed = TASK_SYNC_OBSERVED_PATHS.filter((path) => {
      // The one exact key the view mounts, looked up by hash like a detail slice.
      const query = this.queryClient
        .getQueryCache()
        .get(
          hashKey([
            path.split("."),
            { input: { projectId: task.projectId, taskId: task.taskId }, type: "query" },
          ]),
        );
      return (
        query?.isActive() === true &&
        (query.state.fetchStatus !== "idle" || coalescer.isQueued(query.queryKey))
      );
    });
    return [...TASK_DETAIL_QUERY_PATHS.filter((path) => pending.has(path)), ...observed];
  }
  /**
   * Observes a `task.entity` read the heal queue issued for `scope` without
   * changing it: the task reads as pending until it settles, and the read is
   * the attempt for the heal requested when it started. Returns the same promise.
   */
  trackHealRead<T>(scope: TaskFreshnessScope, read: Promise<T>): Promise<T> {
    return this.trackEntityRead(scope, read, true);
  }
  /**
   * `forHeal` is false for the controller's own boot read, whose outcome
   * says nothing about a heal the queue still holds.
   */
  private trackEntityRead<T>(
    scope: TaskFreshnessScope,
    read: Promise<T>,
    forHeal: boolean,
  ): Promise<T> {
    if (!scope.projectId || !scope.taskId || !this.live()) return read;
    const task = this.task(scope);
    const coversHeal = forHeal && task.healRequested ? task.healGeneration : undefined;
    task.entityReads += 1;
    this.schedule();
    const done = () => {
      task.entityReads -= 1;
      this.schedule();
    };
    void read.then(
      () => {
        if (coversHeal !== undefined) task.healAnswered = Math.max(task.healAnswered, coversHeal);
        done();
      },
      () => {
        // A failed read ends this heal attempt. The heal's own promise also
        // waits on unscoped direct reads, which must not hold this task.
        if (coversHeal === task.healGeneration) task.healRequested = false;
        done();
      },
    );
    return read;
  }
  /**
   * The heal for `scope` applied an entity read: its slice invalidations are
   * already enqueued, so their fences take over. A read that answered in a
   * hidden tab is never applied, and its heal stays pending until it is.
   */
  healApplied(scope: TaskFreshnessScope): void {
    if (!scope.projectId || !scope.taskId || !this.live()) return;
    const task = this.task(scope);
    if (task.healRequested && task.healAnswered === task.healGeneration) {
      task.healRequested = false;
      this.compareReplayed(task);
      this.schedule();
    }
  }
  /**
   * A task socket's replay covers every write up to `version`. The frames of
   * those writes may have been sent before that socket was registered, so
   * `heal` runs when the page's entity turns out to be older. While the entity
   * is loading, only restored from the browser cache or healing, the
   * comparison waits for the read that confirms it.
   */
  reachVersion(scope: TaskFreshnessScope, version: number, heal: () => void): void {
    if (!scope.projectId || !scope.taskId || !this.live()) return;
    const task = this.task(scope);
    task.replayed = { version: Math.max(version, task.replayed?.version ?? 0), heal };
    this.compareReplayed(task);
  }
  private compareReplayed(task: TaskState): void {
    const { replayed } = task;
    if (!replayed || !task.confirmed || task.healRequested) return;
    task.replayed = undefined;
    if ((task.version ?? 0) < replayed.version) replayed.heal();
  }
  /**
   * Observes an entity heal for `scope`: pending from the request until the
   * first entity read started after it is applied or fails, or until the heal
   * settles.
   * A heal held back by a hidden tab stays pending. Returns the same promise.
   */
  trackHeal(scope: TaskFreshnessScope, heal: Promise<void>): Promise<void> {
    if (!scope.projectId || !scope.taskId || !this.live()) return heal;
    const task = this.task(scope);
    const generation = ++task.healGeneration;
    task.healRequested = true;
    this.schedule();
    const done = () => {
      if (task.healGeneration === generation) task.healRequested = false;
      this.schedule();
    };
    void heal.then(done, done);
    return heal;
  }
  private sliceQuery(slice: SliceState) {
    return this.queryClient.getQueryCache().get(slice.queryHash);
  }
  private sliceData(slice: SliceState): TaskCacheValue | undefined {
    return this.sliceQuery(slice)?.state.data as TaskCacheValue | undefined;
  }
  private setConfirmed(slice: SliceState, confirmed: boolean): void {
    slice.confirmed = confirmed;
    if (confirmed) slice.everConfirmed = true;
  }
  /**
   * Ids in every resident `task.list` row. Callers build it lazily, once per
   * pass: reconcile runs after every query-cache event.
   */
  private listedTaskIds(): Set<string> {
    const ids = new Set<string>();
    for (const query of this.queryClient
      .getQueryCache()
      .findAll({ queryKey: [["task", "list"]] })) {
      const rows = this.cache.materialize(query.queryHash);
      if (!Array.isArray(rows)) continue;
      for (const row of rows as readonly TaskCacheValue[])
        if (isTaskCacheRecord(row) && typeof row.id === "string") ids.add(row.id);
    }
    return ids;
  }
  confirmProject(projectId: string): void {
    this.projects.add(projectId);
    let listed: Set<string> | undefined;
    for (const task of this.tasks.values())
      if (task.projectId === projectId && (listed ??= this.listedTaskIds()).has(task.taskId))
        this.confirmEntity(task);
    this.schedule();
  }
  confirmTask(scope: TaskFreshnessScope): void {
    this.confirmEntity(this.task(scope));
  }
  private confirmEntity(task: TaskState): void {
    const first = !task.confirmed;
    const version = this.cache.effectiveVersion(task.taskId);
    if (version === undefined) return;
    if (task.version !== undefined && version > task.version) {
      task.version = version;
      this.revokeBehind(task);
    }
    task.version = version;
    task.confirmed = true;
    if (first)
      for (const slice of task.slices.values()) {
        const query = this.sliceQuery(slice);
        if (
          !backgroundPaths.has(slice.path) &&
          query &&
          !query.state.isInvalidated &&
          responseViewVersion(query.state.data as TaskCacheValue | undefined) === version
        )
          this.setConfirmed(slice, true);
      }
    this.compareReplayed(task);
    this.emit();
    this.schedule();
  }
  private revokeBehind(task: TaskState): void {
    for (const slice of task.slices.values()) {
      const version = responseViewVersion(this.sliceData(slice));
      if (version === undefined || entityMaterialized(slice.path) || version >= (task.version ?? 0))
        continue;
      slice.confirmed = false;
      if (this.sliceQuery(slice)?.isActive()) this.enqueueRefetch(task, slice);
      // Nobody shows it: marking it stale sends no request.
      else
        void this.queryClient
          .invalidateQueries({ queryKey: slice.queryKey, exact: true })
          .catch(() => undefined);
    }
    this.emit();
  }
  /** Asks the shared coalescer for a read of `slice` at the task's current version. */
  private enqueueRefetch(task: TaskState, slice: SliceState, immediate = false): void {
    void getTaskSliceInvalidationCoalescer(this.queryClient).enqueue(
      {
        key: sliceTargetKey(slice.path, { projectId: task.projectId, taskId: task.taskId }),
        queryKey: slice.queryKey,
        atVersion: task.version,
        invalidate: (options) =>
          this.queryClient.invalidateQueries({ queryKey: slice.queryKey, exact: true }, options),
      },
      { immediate },
    );
  }
  /** Frame metadata names changed slices, so unrelated latches survive its version advance. */
  applyFrame(frame: TaskEntityChangeFrame): TaskEntityFrameResult {
    this.frameTask = frame.taskId;
    let result: TaskEntityFrameResult;
    try {
      result = this.cache.applyFrame(frame);
    } finally {
      this.frameTask = undefined;
    }
    if (result === "applied" || result === "superseded")
      this.confirmTask({ projectId: frame.projectId, taskId: frame.taskId });
    return result;
  }
  private schedule(): void {
    if (!this.live() || this.scheduled) return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      if (this.live()) this.reconcile();
    });
  }
  private refetch(slice: SliceState): void {
    if (slice.inFlight || !this.live()) return;
    slice.inFlight = this.queryClient
      .refetchQueries(
        { queryKey: slice.queryKey, exact: true, type: "active" },
        { cancelRefetch: false },
      )
      .catch(() => undefined)
      .finally(() => {
        slice.inFlight = undefined;
        this.schedule();
      });
  }
  private reconcile(): void {
    let listed: Set<string> | undefined;
    const inList = (task: TaskState) => (listed ??= this.listedTaskIds()).has(task.taskId);
    for (const task of this.tasks.values()) {
      if (!task.confirmed && this.projects.has(task.projectId) && inList(task))
        this.confirmEntity(task);
      for (const slice of task.slices.values()) {
        switch (this.sliceAction(task, slice, this.sliceQuery(slice))) {
          case "fetching":
            slice.bootRequested = true;
            break;
          case "boot":
            slice.bootRequested = true;
            this.refetch(slice);
            break;
          case "confirm":
            this.setConfirmed(slice, true);
            this.emit();
            break;
          case "retry":
            slice.behindRetries += 1;
            this.enqueueRefetch(task, slice, true);
            break;
          case "skip":
          case "none":
            break;
        }
      }
      if (!task.confirmed && !task.entityRequested && task.watchers > 0 && !inList(task)) {
        const snapshot = this.queryClient
          .getQueryCache()
          .get(
            hashKey(
              taskDetailQueryKey(
                { projectId: task.projectId, taskId: task.taskId },
                "task.snapshot",
              ),
            ),
          );
        const entityQuery = this.queryClient
          .getQueryCache()
          .get(
            hashKey([
              ["task", "entity"],
              { input: { projectId: task.projectId, id: task.taskId }, type: "query" },
            ]),
          );
        if (
          snapshot?.state.fetchStatus === "fetching" ||
          entityQuery?.state.fetchStatus === "fetching"
        )
          continue;
        task.entityRequested = true;
        const scope = { projectId: task.projectId, taskId: task.taskId };
        void this.trackEntityRead(scope, this.dependencies.fetchEntity(scope), false)
          .then((entity) => {
            if (!this.live()) return;
            if (entity && (entity.id !== task.taskId || entity.projectId !== task.projectId))
              throw new Error("Task confirmation returned a different task");
            this.cache.hydrateEntity(task.taskId, entity);
            this.confirmEntity(task);
          })
          .catch(() => undefined);
      }
    }
    this.publishPending();
    for (const listener of [...this.reconcileListeners]) listener();
  }
  /** Notifies pending subscribers once when any task's pending paths changed since the last pass. */
  private publishPending(): void {
    let changed = false;
    for (const [key, task] of this.tasks) {
      // Only watched tasks are read; a settled snapshot is dropped when its
      // last view unmounts.
      const previous = this.pendingSnapshots.get(key);
      if (task.watchers === 0 && !previous) continue;
      const paths = task.watchers === 0 ? [] : this.pendingOf(task);
      if ((previous ?? NO_PENDING).join(",") === paths.join(",")) continue;
      if (paths.length > 0) this.pendingSnapshots.set(key, paths);
      else this.pendingSnapshots.delete(key);
      changed = true;
    }
    if (changed) for (const listener of this.pendingListeners) listener();
  }
  /**
   * The one per-slice decision `reconcile` acts on. Pure: the observation in
   * `pendingOf` reads it without acting.
   */
  private sliceAction(
    task: TaskState,
    slice: SliceState,
    query: ReturnType<TaskSliceFreshnessController["sliceQuery"]>,
  ): SliceAction {
    if (!query?.isActive()) return "skip";
    if (query.state.fetchStatus === "fetching") return "fetching";
    if (
      query.state.data === undefined ||
      query.state.status === "error" ||
      query.state.isInvalidated ||
      slice.inFlight
    )
      return "none";
    if (backgroundPaths.has(slice.path) && !slice.bootRequested) return "boot";
    if (!task.confirmed || slice.confirmed) return "none";
    const version = responseViewVersion(query.state.data as TaskCacheValue | undefined);
    if (version === undefined) return "none";
    if (entityMaterialized(slice.path)) return "confirm";
    if (!backgroundPaths.has(slice.path) && !slice.fetched && version === task.version)
      return "confirm";
    if (
      version < (task.version ?? 0) &&
      slice.behindRetries < 3 &&
      !getTaskSliceInvalidationCoalescer(this.queryClient).isQueued(slice.queryKey)
    )
      return "retry";
    return "none";
  }
  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.unsubscribeQueries();
    this.unsubscribeEntities();
    this.unsubscribeReset();
    this.unsubscribeCoalescer();
    this.listeners.clear();
    this.pendingListeners.clear();
    this.reconcileListeners.clear();
  }
}
export function getTaskSliceFreshness(
  queryClient: QueryClient,
  cache: TaskEntityCache,
  dependencies: TaskSliceFreshnessDependencies,
): TaskSliceFreshnessController {
  const existing = controllers.get(queryClient);
  if (existing) {
    existing.updateDependencies(dependencies);
    return existing;
  }
  const controller = new TaskSliceFreshnessController(queryClient, cache, dependencies);
  controllers.set(queryClient, controller);
  return controller;
}
export function existingTaskSliceFreshness(
  queryClient: QueryClient,
): TaskSliceFreshnessController | undefined {
  return controllers.get(queryClient);
}
onClientCacheReset(() => {
  controllers = new WeakMap();
});
