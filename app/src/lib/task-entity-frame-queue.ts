import { observeClientWork } from "@/lib/client-work-observer";
import {
  clientCacheGeneration,
  isClientCacheGeneration,
  onClientCacheReset,
} from "@/lib/client-cache/generation";
import { registerSyncSource } from "@/lib/sync-status";
import { withoutAgentPatch, type TaskEntityChangeFrame } from "@/lib/task-entity-frame";
import type { TaskEntityCache } from "@/lib/task-entity-cache";
import {
  healTaskEntity,
  reconcileTaskEntityFrame,
  type TaskEntityFrameReconcileDependencies,
  type TaskEntityFrameScope,
} from "@/lib/task-entity-frame-reconcile";

interface PendingTask {
  scope: TaskEntityFrameScope;
  frame?: TaskEntityChangeFrame;
  heal: boolean;
}

/** One summary per task, shared by both websocket transports. No hidden timer queue. */
export class TaskEntityFrameQueue {
  private readonly pending = new Map<string, PendingTask>();
  private readonly recoveries = new Map<
    string,
    {
      promise: Promise<void>;
      resolve: () => void;
      reject: (error: Error) => void;
    }
  >();
  private readonly running = new Map<string, Promise<void>>();
  private readonly directReads = new Map<string, Set<Promise<void>>>();
  /**
   * Entries whose reconciliation failed, kept as heals at their target version.
   * Each online transition starts them again: with the sockets alive through an
   * HTTP outage, no further frame may come to restart them.
   */
  private readonly retryOnOnline = new Map<string, PendingTask>();
  private owners = 0;
  private epoch = 0;
  private readonly generation = clientCacheGeneration();
  private hidden = () => false;

  constructor(private dependencies: TaskEntityFrameReconcileDependencies) {}

  updateDependencies(dependencies: TaskEntityFrameReconcileDependencies) {
    this.dependencies = dependencies;
  }

  get pendingTaskCount() {
    return this.pending.size;
  }

  attach(
    document: Pick<Document, "visibilityState" | "addEventListener" | "removeEventListener">,
    subscribeOnline?: (listener: () => void) => () => void,
  ): () => void {
    this.owners += 1;
    if (this.owners > 1)
      return () => {
        this.detach();
      };
    this.hidden = () => document.visibilityState === "hidden";
    const sync = registerSyncSource("task-entity");
    const track = (work: Promise<void>) =>
      sync.track(
        work
          .catch(() => undefined)
          .then(() => (this.live() ? this.dependencies.whenSlicesIdle?.() : undefined)),
      );
    const onVisibility = () => {
      if (
        this.hidden() ||
        (this.pending.size === 0 && this.running.size === 0 && this.directReads.size === 0)
      )
        return;
      void track(this.flush());
    };
    const reset = onClientCacheReset(() => {
      this.clear();
      this.epoch += 1;
    });
    document.addEventListener("visibilitychange", onVisibility);
    const unsubscribeOnline = subscribeOnline?.(() => {
      const recovery = this.resumeFailed();
      if (recovery) void track(recovery);
    });
    this.cleanup = () => {
      document.removeEventListener("visibilitychange", onVisibility);
      unsubscribeOnline?.();
      reset();
      sync.dispose();
    };
    return () => {
      this.detach();
    };
  }

  private cleanup?: () => void;
  private detach() {
    this.owners -= 1;
    if (this.owners !== 0) return;
    this.cleanup?.();
    this.clear();
    this.epoch += 1;
  }

  private clear() {
    this.pending.clear();
    this.retryOnOnline.clear();
    this.directReads.clear();
    for (const recovery of this.recoveries.values()) recovery.resolve();
    this.recoveries.clear();
  }

  isCurrentGeneration() {
    return isClientCacheGeneration(this.generation);
  }

  private live() {
    return this.owners > 0 && this.isCurrentGeneration();
  }

  private merge(incoming: PendingTask) {
    const current = this.pending.get(incoming.scope.taskId);
    if (!current) {
      this.pending.set(incoming.scope.taskId, incoming);
      return;
    }
    current.heal ||= incoming.heal;
    const incomingFrame = incoming.frame;
    const previousFrame = current.frame;
    if (!incomingFrame) return;
    if (!previousFrame) {
      current.frame = incomingFrame;
      return;
    }
    // The same frame from the other transport.
    if (
      incomingFrame.toVersion === previousFrame.toVersion &&
      incomingFrame.fromVersion === previousFrame.fromVersion
    ) {
      return;
    }
    // A summary spans versions no single agent patch covers: its patches become
    // the slices they stand for.
    const next = withoutAgentPatch(incomingFrame);
    const previous = withoutAgentPatch(previousFrame);
    const sliceUnion = new Set([...previous.lazySlices, ...next.lazySlices]);
    // Agents also invalidates command attempts; usage alone does not.
    if (sliceUnion.has("agents")) sliceUnion.delete("usage");
    const lazySlices = [...sliceUnion];
    const actions = [...new Set([...previous.actions, ...next.actions])];
    // An older delivery can carry invalidations absent from the newer frame.
    // Keep their union but never merge an older patch over newer fields.
    if (next.toVersion <= previous.toVersion) {
      if (next.toVersion < previous.toVersion) current.heal = true;
      current.frame = { ...previous, lazySlices, actions };
      return;
    }
    current.heal ||= next.fromVersion !== previous.toVersion || previous.entity === null;
    current.frame = {
      ...next,
      fromVersion: previous.fromVersion,
      entity: next.entity === null ? null : { ...previous.entity, ...next.entity },
      lazySlices,
      actions,
    };
  }

  apply(frame: TaskEntityChangeFrame): void {
    if (!this.live()) return;
    this.merge({ scope: { projectId: frame.projectId, taskId: frame.taskId }, frame, heal: false });
    // Hidden ingress must not allocate a promise or schedule a callback per frame.
    if (!this.hidden()) this.startTask(frame.taskId);
  }

  heal(scope: TaskEntityFrameScope): Promise<void> {
    if (!this.live()) return Promise.resolve();
    this.merge({ scope, heal: true });
    let recovery = this.recoveries.get(scope.taskId);
    if (!recovery) {
      let resolve!: () => void;
      let reject!: (error: Error) => void;
      const promise = new Promise<void>((done, fail) => {
        resolve = done;
        reject = fail;
      });
      recovery = {
        promise: promise.then(
          () => this.waitDirectReads([scope.taskId]),
          async (error: Error) => {
            await this.waitDirectReads([scope.taskId]);
            throw error;
          },
        ),
        resolve,
        reject,
      };
      this.recoveries.set(scope.taskId, recovery);
    }
    // Recovery callers retain their retry contract across a hidden interval.
    if (!this.hidden()) this.startTask(scope.taskId);
    return recovery.promise;
  }

  /** Requeue every failed entry; a hidden tab starts them on its visibility flush. */
  private resumeFailed(): Promise<void> | undefined {
    if (!this.live() || this.retryOnOnline.size === 0) return;
    const failed = [...this.retryOnOnline.values()];
    this.retryOnOnline.clear();
    for (const entry of failed) {
      this.merge(entry);
    }
    if (this.hidden()) return;
    return this.flush(failed.map((entry) => entry.scope.taskId));
  }

  async flush(taskIds?: readonly string[]): Promise<void> {
    if (!this.live() || this.hidden()) return;
    const ids = taskIds ?? [
      ...new Set([...this.pending.keys(), ...this.running.keys(), ...this.directReads.keys()]),
    ];
    for (const taskId of ids) if (this.pending.has(taskId)) this.startTask(taskId);
    const results = await Promise.allSettled(
      ids.map((taskId) => Promise.resolve(this.running.get(taskId))),
    );
    await this.waitDirectReads(ids);
    const failure = results.find((result) => result.status === "rejected");
    if (failure) {
      throw failure.reason instanceof Error ? failure.reason : new Error("Task frame flush failed");
    }
  }

  private waitDirectReads(taskIds: readonly string[]): Promise<void> {
    return Promise.all(taskIds.flatMap((id) => [...(this.directReads.get(id) ?? [])])).then(
      () => undefined,
    );
  }

  private trackDirectRead(taskId: string, read: Promise<void>) {
    const reads = this.directReads.get(taskId) ?? new Set<Promise<void>>();
    this.directReads.set(taskId, reads);
    reads.add(read);
    void read.then(() => {
      reads.delete(read);
      if (reads.size === 0 && this.directReads.get(taskId) === reads)
        this.directReads.delete(taskId);
    });
  }

  /** Network waits serialize only the task whose version they reconcile. */
  private startTask(taskId: string): void {
    if (this.running.has(taskId)) return;
    const epoch = this.epoch;
    const canApply = () => this.live() && this.epoch === epoch && !this.hidden();
    const run = async () => {
      let failure: Error | undefined;
      while (canApply()) {
        const entry = this.pending.get(taskId);
        if (!entry) break;
        this.pending.delete(entry.scope.taskId);
        const deps = {
          ...this.dependencies,
          canApply,
          trackDirectRead: (read: Promise<void>) => {
            this.trackDirectRead(taskId, read);
          },
        };
        let entryFailure: Error | undefined;
        try {
          if (entry.heal) await healTaskEntity(deps, entry.scope, entry.frame?.toVersion);
          else if (entry.frame) await reconcileTaskEntityFrame(deps, entry.frame);
        } catch (error) {
          entryFailure =
            error instanceof Error
              ? error
              : new Error("Task entity reconciliation failed", { cause: error });
          failure = entryFailure;
        }
        if (this.epoch === epoch) {
          if (entryFailure) {
            const previous = this.retryOnOnline.get(entry.scope.taskId);
            const target = Math.max(previous?.frame?.toVersion ?? 0, entry.frame?.toVersion ?? 0);
            const frame = entry.frame?.toVersion === target ? entry.frame : previous?.frame;
            this.retryOnOnline.set(entry.scope.taskId, { scope: entry.scope, frame, heal: true });
          } else {
            this.retryOnOnline.delete(entry.scope.taskId);
          }
        }
        if (this.live() && this.epoch === epoch && this.hidden()) {
          // A heal may have paused after its HTTP response; preserve its target.
          const newer = this.pending.get(entry.scope.taskId);
          this.pending.set(entry.scope.taskId, entry);
          if (newer) this.merge(newer);
        } else if (
          this.epoch === epoch &&
          (entryFailure || !this.pending.has(entry.scope.taskId))
        ) {
          const recovery = this.recoveries.get(entry.scope.taskId);
          this.recoveries.delete(entry.scope.taskId);
          if (entryFailure) recovery?.reject(entryFailure);
          else recovery?.resolve();
        }
      }
      if (failure) throw failure;
    };
    const running = observeClientWork(
      Promise.resolve()
        .then(run)
        .finally(() => {
          // A remount keeps per-task ordering until the fenced drain settles.
          this.running.delete(taskId);
          if (this.live() && !this.hidden() && this.pending.has(taskId)) this.startTask(taskId);
        }),
    );
    this.running.set(taskId, running);
    void running.catch(() => undefined);
  }
}

const queues = new WeakMap<TaskEntityCache, TaskEntityFrameQueue>();
export function getTaskEntityFrameQueue(
  dependencies: TaskEntityFrameReconcileDependencies,
): TaskEntityFrameQueue {
  let queue = queues.get(dependencies.cache);
  if (!queue || !queue.isCurrentGeneration()) {
    queue = new TaskEntityFrameQueue(dependencies);
    queues.set(dependencies.cache, queue);
  }
  queue.updateDependencies(dependencies);
  return queue;
}
