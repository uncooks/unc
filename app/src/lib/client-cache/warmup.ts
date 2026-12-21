import { isManagerKind } from "@/lib/manager-task";
import type { QueryClient } from "@tanstack/react-query";
import superjson from "superjson";
import {
  appendWarmedTaskEvents,
  readTaskSliceVersions,
  readTaskVisits,
  readWarmupCursor,
  writeClientTaskSlice,
  type JournalVerbosity,
} from "@/lib/client-db/db";
import {
  clientCacheGeneration,
  isClientCacheGeneration,
  onClientCacheReset,
} from "@/lib/client-cache/generation";
import type { TaskDetailQueryPath } from "@/lib/client-cache/policy";
import { taskSliceRow } from "@/lib/client-cache/writer";
import { isTaskCacheRecord } from "@/lib/task-entity-cache-checkpoint";
import type { TaskCacheValue, TaskEntityCache } from "@/lib/task-entity-cache";
import { taskDetailQueryKey, type TaskFreshnessScope } from "@/lib/task-slice-freshness";
import { taskHasChildrenSlice, taskPageDetailPaths } from "@/lib/task-page-slices";
import type { TaskEntity } from "@/lib/task-state/entity";
import {
  parseResumeHorizon,
  parseUiEventBatchMessage,
  UI_RESUME_HORIZON_HEADER,
  UI_WIRE_CAPABILITIES_HEADER,
  UI_WIRE_CAPABILITY_PARAMS,
  certifiedHorizon,
  parseWireCapabilities,
} from "@/lib/ui-event-wire";
import type { JsonValue } from "@/lib/json-value";
import { runWhenIdle } from "@/lib/idle";
import type { JournalHeadsCursors, RequestJournalHeads } from "@/lib/journal-heads-client";

/** Open tasks warmed per layout mount, chosen by visit time then card update. */
export const WARMUP_MAX_TASKS = 50;

/** Failed warm-ups of one task before this mount stops retrying it. */
export const WARMUP_MAX_ATTEMPTS = 5;

/** Delay before the first retry of a failed task; it doubles per failure. */
export const WARMUP_RETRY_BASE_MS = 30_000;

export interface TaskWarmupDependencies {
  queryClient: QueryClient;
  cache: TaskEntityCache;
  /** Writer scope for durable slice rows written from memory. */
  scope: { userId: string; buster: string };
  /** Fetches one detail query through the tRPC client with `staleTime: 0`, so
   *  the result lands in the query cache and the writer persists it. */
  fetchDetail(path: TaskDetailQueryPath, input: TaskFreshnessScope): Promise<void>;
  /** Loads what the task page reads per project and route unless it is
   *  cached: the project directory, `project.get` and the task's
   *  `project.resolveRoute`. The right sidebar reads the routed task id and the
   *  repository from them. Rejects when any of them could not be loaded. */
  fetchRouting(task: TaskEntity): Promise<void>;
  /** Settles once the startup prune finished, so warm-up never writes rows
   *  that prune is about to evict. */
  whenReady: Promise<void>;
  /** True while this tab already holds the task's `/ws/ui` events in memory
   *  under `verbosity`. */
  hasEventCache(taskId: string, verbosity: JournalVerbosity): boolean;
  /** Sign-out has started: no more IndexedDB writes. */
  isShutdown(): boolean;
  /** Which of these journals have events the catch-up would deliver above
   *  their cursor, asked over `/ws/user`. `null` means no answer: every journal
   *  is fetched. */
  checkJournalHeads: RequestJournalHeads;
  fetchEvents?: (url: string, signal: AbortSignal) => Promise<Response>;
  scheduleIdle?: (fn: () => void) => () => void;
  retryBaseMs?: number;
}

function defaultFetchEvents(url: string, signal: AbortSignal): Promise<Response> {
  return fetch(url, { signal, credentials: "same-origin", priority: "low" });
}

function defaultScheduleIdle(fn: () => void): () => void {
  return runWhenIdle(fn, { timeout: 5_000 });
}

function saveDataRequested(): boolean {
  if (typeof navigator === "undefined") return false;
  const connection = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection;
  return connection?.saveData === true;
}

function sliceVersion(value: TaskCacheValue | undefined): number | undefined {
  if (value === undefined || !isTaskCacheRecord(value)) return undefined;
  return typeof value.viewVersion === "number" ? value.viewVersion : undefined;
}

/**
 * Background warm-up of the user's open tasks, so opening one paints its
 * transcript and sidebars from the client cache.
 *
 * After the startup prune, every entity-cache revision schedules one idle pass
 * (coalesced). A pass takes the open, non-manager tasks in the resident
 * `task.list` envelopes, minus the routed task, orders them by last visit and
 * then by card update, keeps `WARMUP_MAX_TASKS`, and warms each one not yet
 * warmed, one task per idle callback:
 * - detail slices, project metadata and the route answer, once per mount:
 *   a slice is skipped when its durable row is current, written from memory
 *   when only memory is, fetched otherwise;
 * - the event journal once per verbosity epoch. Before the per-task loop, one
 *   `checkJournalHeads` request carries each pending journal's newest stored
 *   id. A journal with nothing new above it gets its `warmedAt` stamped and
 *   counts as warm with no request; the rest are fetched from
 *   `/api/task-events?after=`. With no answer, every journal is fetched.
 *   A verbosity change ends the running pass, so every journal fetch of an
 *   epoch follows that epoch's heads request.
 *
 * A part counts as warm only once it loaded and persisted. A failed task is
 * retried after `WARMUP_RETRY_BASE_MS`, doubling per failure, up to
 * `WARMUP_MAX_ATTEMPTS` failures. The count resets once the task is warm and
 * on every verbosity change.
 *
 * Stops on `stop()`, a client cache reset, an auth generation change, a
 * sign-out or a Save-Data connection.
 */
export class TaskWarmupController {
  private readonly generation = clientCacheGeneration();
  private readonly fetchEvents: (url: string, signal: AbortSignal) => Promise<Response>;
  private readonly scheduleIdle: (fn: () => void) => () => void;
  private stopped = false;
  private started = false;
  private epoch = 0;
  private readonly warmedDetails = new Set<string>();
  private readonly warmedJournals = new Set<string>();
  private readonly failures = new Map<string, { count: number; retryAt: number }>();
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private retryTimerAt = Infinity;
  private inFlight: AbortController | null = null;
  private queued = false;
  private running = false;
  private rerun = false;
  private cancelIdle: (() => void) | null = null;
  private unsubscribeCache: (() => void) | null = null;
  private readonly unsubscribeReset: () => void;

  constructor(
    private readonly deps: TaskWarmupDependencies,
    private verbosity: JournalVerbosity,
    private routedTaskId: string | undefined,
  ) {
    this.fetchEvents = deps.fetchEvents ?? defaultFetchEvents;
    this.scheduleIdle = deps.scheduleIdle ?? defaultScheduleIdle;
    this.unsubscribeReset = onClientCacheReset(() => {
      this.stop();
    });
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    void this.deps.whenReady.then(() => {
      if (!this.live()) return;
      this.unsubscribeCache = this.deps.cache.subscribe(() => {
        this.schedule();
      });
      this.schedule();
    });
  }

  /** A verbosity change starts a new journal epoch: the in-flight fetch is
   *  aborted, retry counts reset and every journal is warmed again in the new
   *  mode. */
  setVerbosity(verbosity: JournalVerbosity): void {
    if (verbosity === this.verbosity) return;
    this.verbosity = verbosity;
    this.epoch += 1;
    this.inFlight?.abort();
    this.inFlight = null;
    this.warmedJournals.clear();
    // Each epoch gets a fresh retry budget.
    this.failures.clear();
    this.schedule();
  }

  setRoutedTask(taskId: string | undefined): void {
    this.routedTaskId = taskId;
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.cancelIdle?.();
    if (this.retryTimer !== null) clearTimeout(this.retryTimer);
    this.inFlight?.abort();
    this.unsubscribeCache?.();
    this.unsubscribeReset();
  }

  private live(): boolean {
    return (
      !this.stopped &&
      isClientCacheGeneration(this.generation) &&
      !this.deps.isShutdown() &&
      !saveDataRequested()
    );
  }

  private schedule(): void {
    if (!this.live() || this.queued) return;
    if (this.running) {
      this.rerun = true;
      return;
    }
    this.queued = true;
    this.cancelIdle = this.scheduleIdle(() => {
      this.queued = false;
      this.cancelIdle = null;
      void this.pass();
    });
  }

  private idle(): Promise<void> {
    return new Promise((resolve) => {
      this.cancelIdle = this.scheduleIdle(() => {
        this.cancelIdle = null;
        resolve();
      });
    });
  }

  private async pass(): Promise<void> {
    this.running = true;
    // A pass belongs to one verbosity epoch. After a toggle it stops, and the
    // rerun pass sends the new epoch's heads request before any journal fetch.
    const epoch = this.epoch;
    const current = () => this.live() && epoch === this.epoch;
    try {
      const tasks = await this.candidates();
      if (tasks.length > 0) await this.skipCurrentJournals(tasks).catch(() => undefined);
      for (const task of tasks) {
        if (!current()) return;
        await this.warmTask(task, epoch);
        if (!current()) return;
        await this.idle();
      }
    } catch {
      // Best-effort: the next cache revision schedules another pass.
    } finally {
      this.running = false;
      if (this.rerun) {
        this.rerun = false;
        this.schedule();
      }
    }
  }

  /** Warm, out of attempts, or waiting out a retry delay: no work this pass. */
  private isSettled(taskId: string): boolean {
    const failure = this.failures.get(taskId);
    if (failure && (failure.count >= WARMUP_MAX_ATTEMPTS || failure.retryAt > Date.now()))
      return true;
    return this.isWarm(taskId);
  }

  private isWarm(taskId: string): boolean {
    return (
      this.warmedDetails.has(taskId) &&
      (this.warmedJournals.has(taskId) || this.deps.hasEventCache(taskId, this.verbosity))
    );
  }

  /** The tasks this pass still has to warm, in warm-up order. */
  async candidates(): Promise<TaskEntity[]> {
    const { queryClient, cache } = this.deps;
    const open = new Map<string, TaskEntity>();
    for (const query of queryClient.getQueryCache().findAll({ queryKey: [["task", "list"]] })) {
      const rows = cache.materialize(query.queryHash);
      if (!Array.isArray(rows)) continue;
      for (const row of rows as readonly TaskCacheValue[]) {
        if (!isTaskCacheRecord(row) || typeof row.id !== "string") continue;
        const entity = cache.get(row.id);
        if (
          entity === undefined ||
          isManagerKind(entity) ||
          entity.phase === "closed" ||
          entity.id === this.routedTaskId
        )
          continue;
        open.set(entity.id, entity);
      }
    }
    if (![...open.keys()].some((id) => !this.isSettled(id))) return [];
    const visits = await readTaskVisits();
    const visitedAt = (id: string) => visits.get(id) ?? 0;
    return [...open.values()]
      .sort(
        (a, b) =>
          visitedAt(b.id) - visitedAt(a.id) || b.updatedAt.getTime() - a.updatedAt.getTime(),
      )
      .slice(0, WARMUP_MAX_TASKS)
      .filter((task) => !this.isSettled(task.id));
  }

  /**
   * Asks the server, in one request, which pending journals have events above
   * their stored cursor, and marks the others warm without fetching them. The
   * stamp goes through `appendWarmedTaskEvents` with no rows, so it refreshes
   * `warmedAt` (the age prune keeps the journal) and holds the same
   * incarnation, cursor and generation checks a fetched batch does. A verbosity change or
   * stop while it runs discards the answer.
   */
  private async skipCurrentJournals(tasks: readonly TaskEntity[]): Promise<void> {
    const verbosity = this.verbosity;
    const epoch = this.epoch;
    const stillCurrent = () => this.live() && epoch === this.epoch;
    const cursors: JournalHeadsCursors = [];
    const incarnations = new Map<string, string>();
    for (const task of tasks) {
      if (this.warmedJournals.has(task.id) || this.deps.hasEventCache(task.id, verbosity)) continue;
      const read = await readWarmupCursor(task.id, verbosity, this.generation);
      if (read === undefined || !stillCurrent()) return;
      cursors.push({ taskId: task.id, cursor: read.cursor });
      incarnations.set(task.id, read.incarnation);
    }
    if (cursors.length === 0) return;
    const stale = await this.deps.checkJournalHeads(verbosity, cursors);
    if (stale === null || !stillCurrent()) return;
    for (const { taskId, cursor } of cursors) {
      const incarnation = incarnations.get(taskId);
      if (stale.has(taskId) || incarnation === undefined) continue;
      const ok = await appendWarmedTaskEvents(taskId, {
        cursor,
        incarnation,
        horizon: null,
        rows: [],
        generation: this.generation,
      });
      if (!stillCurrent()) return;
      if (ok) this.warmedJournals.add(taskId);
    }
  }

  /** Marks a part warm only after it loaded and persisted. A failure defers
   *  the task for a doubling delay, then a timer schedules a retry pass. */
  private async warmTask(task: TaskEntity, epoch: number): Promise<void> {
    if (!this.warmedDetails.has(task.id)) {
      const ok = await this.warmDetails(task).catch(() => false);
      if (!this.live()) return;
      if (ok) this.warmedDetails.add(task.id);
      else this.recordFailure(task.id);
    }
    if (!this.live() || epoch !== this.epoch) return;
    if (!this.warmedJournals.has(task.id) && !this.deps.hasEventCache(task.id, this.verbosity)) {
      const ok = await this.warmJournal(task.id, this.verbosity, epoch).catch(() => false);
      if (!this.live() || epoch !== this.epoch) return;
      if (ok) this.warmedJournals.add(task.id);
      else this.recordFailure(task.id);
    }
    // A recovered task starts its next failure run from a fresh budget.
    if (this.isWarm(task.id)) this.failures.delete(task.id);
  }

  private recordFailure(taskId: string): void {
    const count = (this.failures.get(taskId)?.count ?? 0) + 1;
    const delay = (this.deps.retryBaseMs ?? WARMUP_RETRY_BASE_MS) * 2 ** (count - 1);
    this.failures.set(taskId, { count, retryAt: Date.now() + delay });
    this.armRetryTimer();
  }

  /** One timer, set for the earliest pending retry. When it fires it rearms
   *  for the next one and schedules a pass. */
  private armRetryTimer(): void {
    if (this.stopped) return;
    const now = Date.now();
    let earliest = Infinity;
    for (const failure of this.failures.values())
      if (failure.count < WARMUP_MAX_ATTEMPTS && failure.retryAt > now)
        earliest = Math.min(earliest, failure.retryAt);
    if (earliest === Infinity || earliest >= this.retryTimerAt) return;
    if (this.retryTimer !== null) clearTimeout(this.retryTimer);
    this.retryTimerAt = earliest;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.retryTimerAt = Infinity;
      this.armRetryTimer();
      this.schedule();
    }, earliest - now);
  }

  private async warmDetails(task: TaskEntity): Promise<boolean> {
    const { queryClient, cache } = this.deps;
    const scope = { projectId: task.projectId, taskId: task.id };
    const version = cache.effectiveVersion(task.id) ?? task.version ?? undefined;
    const current = (v: number | undefined) =>
      v !== undefined && (version === undefined || v >= version);
    const durable = await readTaskSliceVersions(task.id);
    const settled = (work: Promise<void>) =>
      work.then(
        () => true,
        () => false,
      );
    const fetches: Promise<boolean>[] = [];
    for (const path of taskPageDetailPaths(taskHasChildrenSlice(task.kind))) {
      if (!this.live()) return false;
      if (current(durable.get(path))) continue;
      const queryKey = taskDetailQueryKey(scope, path);
      const data = queryClient.getQueryData<TaskCacheValue>(queryKey);
      if (current(sliceVersion(data))) {
        // Restored from the bootstrap at this version, then pruned from disk.
        const row = taskSliceRow(this.deps.scope, queryKey, path, data);
        if (row) fetches.push(settled(writeClientTaskSlice(row, this.generation)));
        continue;
      }
      // Issued together so the tRPC batch link sends one request per task.
      fetches.push(settled(this.deps.fetchDetail(path, scope)));
    }
    fetches.push(settled(this.deps.fetchRouting(task)));
    return (await Promise.all(fetches)).every(Boolean);
  }

  private async warmJournal(
    taskId: string,
    verbosity: JournalVerbosity,
    epoch: number,
  ): Promise<boolean> {
    const stillCurrent = () => this.live() && epoch === this.epoch;
    const read = await readWarmupCursor(taskId, verbosity, this.generation);
    if (read === undefined || !stillCurrent()) return false;
    const params = new URLSearchParams({
      verbose: verbosity === "verbose" ? "1" : "0",
      ...UI_WIRE_CAPABILITY_PARAMS,
    });
    if (read.cursor !== null) params.set("after", read.cursor);
    const abort = new AbortController();
    this.inFlight = abort;
    try {
      const response = await this.fetchEvents(
        `/api/task-events/${encodeURIComponent(taskId)}?${params.toString()}`,
        abort.signal,
      );
      if (!response.ok || !stillCurrent()) return false;
      const horizon = certifiedHorizon(
        parseResumeHorizon(response.headers.get(UI_RESUME_HORIZON_HEADER)),
        parseWireCapabilities(response.headers.get(UI_WIRE_CAPABILITIES_HEADER)),
      );
      const events = parseUiEventBatchMessage((await response.json()) as JsonValue);
      if (events === null || !stillCurrent()) return false;
      return await appendWarmedTaskEvents(taskId, {
        cursor: read.cursor,
        incarnation: read.incarnation,
        horizon,
        rows: events.map((event) => ({ eventId: event.id, value: superjson.stringify(event) })),
        generation: this.generation,
      });
    } finally {
      if (this.inFlight === abort) this.inFlight = null;
    }
  }
}
