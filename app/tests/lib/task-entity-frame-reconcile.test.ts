import { getSyncStatus } from "@/lib/sync-status";
import { getTaskEntityFrameQueue } from "@/lib/task-entity-frame-queue";
import { resetClientCacheGeneration } from "@/lib/client-cache/generation";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TaskEntityCache } from "@/lib/task-entity-cache";
import { applyTaskAgentSlicePatch } from "@/lib/task-agent-slice-patch";
import {
  taskEntityLazySliceEnum,
  withoutAgentPatch,
  type TaskEntityChangeFrame,
  type TaskEntityLazySlice,
} from "@/lib/task-entity-frame";
import { type TaskEntity } from "@/lib/task-state/entity";
import {
  hasOutstandingTaskEntityHeal,
  healTaskEntity,
  reconcileTaskEntityFrame,
  type TaskEntityFrameReconcileDependencies,
} from "@/lib/task-entity-frame-reconcile";
import {
  taskEntityFixture,
  taskEntityFixture as entity,
  taskSnapshotEnvelope,
} from "../helpers/task-entity";
import { hashKey, QueryClient, QueryObserver } from "@tanstack/react-query";
import superjson from "superjson";
import { taskEntityCacheCheckpointSchema } from "@/lib/task-entity-cache-checkpoint";
import { routeTaskEntityChangeFrame } from "@/lib/ui-event-wire";
import { parseUserSignalFrameJson } from "@/lib/user-event-wire";
import { createTaskCardRecoveryController } from "@/lib/task-card-recovery";

describe("task-entity-frame-reconcile", () => {
  /** A heal's slice targets: usage folds into agents. */
  const healedSlices = taskEntityLazySliceEnum.filter((slice) => slice !== "usage");
  function setup(version = 3) {
    const cache = new TaskEntityCache();
    const entity = taskEntityFixture("task-1", { version });
    cache.hydrate("list", "list", { projectId: entity.projectId }, [entity]);
    const fetchEntity = vi.fn((): Promise<TaskEntity | null> => Promise.resolve(entity));
    const invalidateActions = vi.fn();
    const invalidatedSlices: TaskEntityLazySlice[] = [];
    const invalidateSlice = vi.fn(
      (_scope: { projectId: string; taskId: string }, slice: TaskEntityLazySlice) => {
        invalidatedSlices.push(slice);
      },
    );
    const invalidateChildren = vi.fn();
    const deps: TaskEntityFrameReconcileDependencies = {
      cache,
      fetchEntity,
      invalidateActions,
      invalidateSlice,
      invalidateChildren,
      invalidateDoneReads: vi.fn(),
    };
    return {
      cache,
      entity,
      deps,
      fetchEntity,
      invalidateActions,
      invalidatedSlices,
      invalidateSlice,
      invalidateChildren,
    };
  }

  function frame(
    fromVersion: number | null,
    toVersion: number,
    overrides: Partial<TaskEntityChangeFrame> = {},
  ): TaskEntityChangeFrame {
    return {
      type: "TaskEntityChanged",
      taskId: "task-1",
      projectId: "p-1",
      fromVersion,
      toVersion,
      entity: { title: "changed" },
      lazySlices: [],
      actions: [],
      ...overrides,
    };
  }

  describe("visibility-aware frame queue", () => {
    const cleanups: (() => void)[] = [];
    afterEach(() => {
      for (const cleanup of cleanups.splice(0)) cleanup();
    });
    function queued() {
      const fixture = setup();
      class VisibilityDocument extends EventTarget {
        visibilityState: DocumentVisibilityState = "hidden";
      }
      const document = new VisibilityDocument();
      const queue = getTaskEntityFrameQueue(fixture.deps);
      const onlineListeners = new Set<() => void>();
      cleanups.push(
        queue.attach(document, (listener) => {
          onlineListeners.add(listener);
          return () => {
            onlineListeners.delete(listener);
          };
        }),
      );
      const visible = () => {
        document.visibilityState = "visible";
        document.dispatchEvent(new Event("visibilitychange"));
        return queue.flush();
      };
      const goOnline = () => {
        for (const listener of [...onlineListeners]) listener();
        return queue.flush();
      };
      return { ...fixture, queue, document, visible, goOnline, onlineListeners };
    }

    it("keeps visibility catch-up amber until a new goal child's direct children read settles", async () => {
      vi.useFakeTimers();
      try {
        const f = queued();
        const child = { ...f.entity, id: "new-child", goalTaskId: "goal-1", version: 9 };
        const children = Promise.withResolvers<undefined>();
        f.fetchEntity.mockResolvedValue(child);
        f.invalidateChildren.mockReturnValue(children.promise);
        f.queue.apply(frame(null, 9, { taskId: child.id, entity: { goalTaskId: "goal-1" } }));
        expect(getSyncStatus().status).toBe("live");
        const caughtUp = f.visible();
        expect(getSyncStatus().status).toBe("updating");
        await vi.advanceTimersByTimeAsync(0);
        expect(f.cache.get(child.id)?.goalTaskId).toBe("goal-1");
        expect(f.invalidateChildren).toHaveBeenCalledOnce();
        expect(getSyncStatus().status).toBe("updating");
        children.resolve(undefined);
        await caughtUp;
        await vi.advanceTimersByTimeAsync(0);
        expect(getSyncStatus().status).toBe("live");
      } finally {
        vi.useRealTimers();
      }
    });

    it("reacquires a working queue after same-tab sign-out and sign-in", async () => {
      const f = queued();
      resetClientCacheGeneration();
      cleanups.pop()?.();
      const current = getTaskEntityFrameQueue(f.deps);
      cleanups.push(current.attach(f.document));
      current.apply(frame(3, 4, { lazySlices: ["plans"] }));
      f.document.visibilityState = "visible";
      await current.flush();
      expect(f.cache.effectiveVersion("task-1")).toBe(4);
      expect(current).not.toBe(f.queue);
      f.queue.apply(frame(4, 5));
      await f.queue.flush();
      expect(f.cache.effectiveVersion("task-1")).toBe(4);
    });

    it("does not join an outgoing session's held heal after reacquiring the cache", async () => {
      const f = queued();
      const scope = { projectId: "p-1", taskId: "task-1" };
      let release!: (entity: TaskEntity) => void;
      f.fetchEntity.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            release = resolve;
          }),
      );
      const outgoing = f.queue.heal(scope);
      const draining = f.visible();
      await Promise.resolve();
      resetClientCacheGeneration();
      cleanups.pop()?.();
      const current = getTaskEntityFrameQueue(f.deps);
      cleanups.push(current.attach(f.document));
      f.fetchEntity.mockResolvedValue({ ...f.entity, version: 4, title: "new session" });
      const incoming = current.heal(scope);
      for (let i = 0; i < 10; i++) await Promise.resolve();
      const callsBeforeRelease = f.fetchEntity.mock.calls.length;
      const versionBeforeRelease = f.cache.effectiveVersion("task-1");
      release({ ...f.entity, version: 99, title: "outgoing session" });
      await Promise.all([outgoing, incoming, draining]);
      expect(callsBeforeRelease).toBe(2);
      expect(versionBeforeRelease).toBe(4);
      expect(f.cache.get("task-1")).toMatchObject({ version: 4, title: "new session" });
    });

    it("settles independent explicit recovery before another task's held heal", async () => {
      const f = queued();
      const second = taskEntityFixture("task-2", { version: 3 });
      f.cache.hydrate("list", "list", { projectId: f.entity.projectId }, [f.entity, second]);
      let release!: (entity: TaskEntity) => void;
      f.fetchEntity.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            release = resolve;
          }),
      );
      f.fetchEntity.mockResolvedValue({ ...second, version: 4 });
      f.queue.apply(frame(8, 9));
      const draining = f.visible();
      await Promise.resolve();
      const settled = vi.fn();
      const independent = f.queue.heal({ projectId: "p-1", taskId: "task-2" }).then(settled);
      for (let i = 0; i < 10; i++) await Promise.resolve();
      const settledBeforeRelease = settled.mock.calls.length;
      release({ ...f.entity, version: 9 });
      await Promise.all([draining, independent]);
      expect(settledBeforeRelease).toBe(1);
      expect(f.cache.effectiveVersion("task-2")).toBe(4);
    });

    it.each(["live", "hidden catch-up"])(
      "does not block another task behind a held heal during %s",
      async (mode) => {
        const f = queued();
        const second = taskEntityFixture("task-2", { version: 3 });
        f.cache.hydrate("list", "list", { projectId: f.entity.projectId }, [f.entity, second]);
        let resolve!: (entity: TaskEntity) => void;
        f.fetchEntity.mockImplementationOnce(
          () =>
            new Promise((done) => {
              resolve = done;
            }),
        );
        if (mode === "live") f.document.visibilityState = "visible";
        f.queue.apply(frame(8, 9));
        const change = frame(3, 4, {
          taskId: "task-2",
          lazySlices: ["plans"],
          actions: ["task.actions"],
        });
        if (mode === "hidden catch-up") f.queue.apply(change);
        const draining = f.visible();
        await Promise.resolve();
        if (mode === "live") f.queue.apply(change);
        for (let i = 0; i < 10; i++) await Promise.resolve();
        const version = f.cache.effectiveVersion("task-2");
        const taskTwoSlices = f.invalidateSlice.mock.calls.filter(
          ([scope]) => scope.taskId === "task-2",
        );
        const taskTwoActions = f.invalidateActions.mock.calls.length;
        resolve({ ...f.entity, version: 9 });
        await draining;
        expect(version).toBe(4);
        expect(taskTwoSlices).toEqual([
          [{ projectId: "p-1", taskId: "task-2" }, "plans", expect.any(Set), 4],
        ]);
        // Only task-2's patch: task-1's held heal stales nothing until its entity answers.
        expect(taskTwoActions).toBe(1);
      },
    );

    it("re-runs a failed heal on the next online transition with no further frame", async () => {
      const f = queued();
      f.fetchEntity.mockRejectedValueOnce(new Error("offline"));
      f.queue.apply(frame(8, 9));
      await expect(f.visible()).rejects.toThrow("offline");
      expect(f.fetchEntity).toHaveBeenCalledOnce();
      expect(f.invalidateSlice).not.toHaveBeenCalled();
      expect(f.invalidateActions).not.toHaveBeenCalled();
      expect(f.invalidateChildren).not.toHaveBeenCalled();

      f.fetchEntity.mockResolvedValue({ ...f.entity, title: "healed", version: 9 });
      await f.goOnline();
      expect(f.fetchEntity).toHaveBeenCalledTimes(2);
      expect(f.cache.get("task-1")).toMatchObject({ title: "healed", version: 9 });
      expect(f.invalidatedSlices).toEqual(healedSlices);
      expect(f.invalidateActions).toHaveBeenCalledOnce();
      expect(f.invalidateChildren).toHaveBeenCalledOnce();

      await f.goOnline();
      expect(f.fetchEntity).toHaveBeenCalledTimes(2);
    });

    it("holds a failed heal through a hidden online transition until visibility returns", async () => {
      const f = queued();
      f.fetchEntity.mockRejectedValueOnce(new Error("offline"));
      f.queue.apply(frame(8, 9));
      await expect(f.visible()).rejects.toThrow("offline");
      f.document.visibilityState = "hidden";
      f.fetchEntity.mockResolvedValue({ ...f.entity, version: 9 });
      await f.goOnline();
      expect(f.fetchEntity).toHaveBeenCalledOnce();
      await f.visible();
      expect(f.fetchEntity).toHaveBeenCalledTimes(2);
      expect(f.cache.effectiveVersion("task-1")).toBe(9);
    });

    it("drops failed heals when the queue is cleared", async () => {
      const f = queued();
      f.fetchEntity.mockRejectedValueOnce(new Error("offline"));
      f.queue.apply(frame(8, 9));
      await expect(f.visible()).rejects.toThrow("offline");
      const listeners = [...f.onlineListeners];
      cleanups.pop()?.();
      expect(f.onlineListeners.size).toBe(0);
      const current = getTaskEntityFrameQueue(f.deps);
      cleanups.push(current.attach(f.document));
      for (const listener of listeners) listener();
      await current.flush();
      expect(f.fetchEntity).toHaveBeenCalledOnce();
    });

    it("coalesces 40,000 dual-transport hidden frames without cache work or timers", async () => {
      const f = queued();
      const otherTransport = getTaskEntityFrameQueue(f.deps);
      expect(otherTransport).toBe(f.queue);
      cleanups.push(otherTransport.attach(f.document));
      const notify = vi.fn();
      cleanups.push(f.cache.subscribe(notify));
      const timer = vi.spyOn(globalThis, "setTimeout");
      for (let version = 4; version < 20_004; version++) {
        const change = frame(version - 1, version, {
          entity: { title: `version-${version}`, ...(version === 4 ? { goalTaskId: "goal" } : {}) },
          lazySlices: version % 2 ? ["plans"] : ["todos"],
          actions: ["task.actions"],
        });
        f.queue.apply(change);
        otherTransport.apply(change);
      }
      expect(f.queue.pendingTaskCount).toBe(1);
      expect(f.cache.effectiveVersion("task-1")).toBe(3);
      expect(notify).not.toHaveBeenCalled();
      expect(f.invalidateSlice).not.toHaveBeenCalled();
      expect(f.fetchEntity).not.toHaveBeenCalled();
      expect(timer).not.toHaveBeenCalled();
      timer.mockRestore();
      await f.visible();
      expect(f.queue.pendingTaskCount).toBe(0);
      expect(f.cache.get("task-1")).toMatchObject({
        version: 20_003,
        title: "version-20003",
        goalTaskId: "goal",
      });
      expect(notify).toHaveBeenCalledTimes(1);
      expect(f.invalidatedSlices).toEqual(["todos", "plans"]);
      expect(f.invalidateActions).toHaveBeenCalledTimes(1);
      expect(f.invalidateChildren).toHaveBeenCalledTimes(1);
      expect(f.fetchEntity).not.toHaveBeenCalled();
    });

    it("refetches parent Children for a frame that changes a task's orchestration parent", async () => {
      const f = queued();
      f.queue.apply(frame(3, 4, { entity: { parentTaskId: "collab-parent" } }));
      await f.visible();
      expect(f.cache.get("task-1")).toMatchObject({ parentTaskId: "collab-parent", version: 4 });
      expect(f.invalidateChildren).toHaveBeenCalledOnce();

      f.queue.apply(frame(4, 5, { entity: { title: "renamed" } }));
      await f.visible();
      expect(f.invalidateChildren).toHaveBeenCalledOnce();
    });

    it("rechecks visibility before starting scheduled work and ignores post-catch-up duplicates", async () => {
      const f = queued();
      f.document.visibilityState = "visible";
      const change = frame(3, 4, { lazySlices: ["plans"] });
      f.queue.apply(change);
      f.document.visibilityState = "hidden";
      await f.queue.flush();
      expect(f.cache.effectiveVersion("task-1")).toBe(3);
      expect(f.invalidateSlice).not.toHaveBeenCalled();
      expect(f.queue.pendingTaskCount).toBe(1);
      await f.visible();
      f.queue.apply(change);
      await f.queue.flush();
      expect(f.invalidatedSlices).toEqual(["plans"]);
      expect(f.fetchEntity).not.toHaveBeenCalled();
    });

    it("keeps separate summaries for every task without letting one failed heal block the others", async () => {
      const f = queued();
      const second = taskEntityFixture("task-2", { version: 3 });
      f.cache.hydrate("list", "list", { projectId: f.entity.projectId }, [f.entity, second]);
      f.fetchEntity.mockRejectedValue(new Error("offline"));
      f.queue.apply(frame(8, 9));
      f.queue.apply(
        frame(3, 7, { taskId: "task-2", entity: { title: "second" }, lazySlices: ["plans"] }),
      );
      expect(f.queue.pendingTaskCount).toBe(2);
      await expect(f.visible()).rejects.toThrow("offline");
      expect(f.cache.get("task-2")).toMatchObject({ version: 7, title: "second" });
      expect(f.queue.pendingTaskCount).toBe(0);
    });

    it("preserves explicit version jumps and deletion tombstones", async () => {
      const f = queued();
      f.queue.apply(frame(3, 9, { lazySlices: ["plans"] }));
      f.queue.apply(frame(9, 15, { entity: null, lazySlices: ["todos"] }));
      await f.visible();
      expect(f.cache.get("task-1")).toBeUndefined();
      expect(f.cache.effectiveVersion("task-1")).toBe(15);
      expect(f.fetchEntity).not.toHaveBeenCalled();
      expect(f.invalidatedSlices).toEqual(["plans", "todos"]);
      expect(f.invalidateChildren).toHaveBeenCalledOnce();
    });

    it.each(["gap", "out-of-order", "recreation"])(
      "heals %s summaries at the highest version",
      async (kind) => {
        const f = queued();
        f.fetchEntity.mockResolvedValue({ ...f.entity, version: 12, title: "authoritative" });
        if (kind === "gap") {
          f.queue.apply(frame(3, 4));
          f.queue.apply(frame(8, 12));
        }
        if (kind === "out-of-order") {
          f.queue.apply(frame(8, 12));
          f.queue.apply(frame(3, 4));
        }
        if (kind === "recreation") {
          f.queue.apply(frame(3, 4, { entity: null }));
          f.queue.apply(frame(null, 12));
        }
        expect(f.fetchEntity).not.toHaveBeenCalled();
        await f.visible();
        expect(f.fetchEntity).toHaveBeenCalledOnce();
        expect(f.cache.get("task-1")).toMatchObject({ version: 12, title: "authoritative" });
        expect(f.invalidatedSlices).toEqual(
          taskEntityLazySliceEnum.filter((slice) => slice !== "usage"),
        );
      },
    );

    it("keeps frames arriving during a heal and pauses a response while hidden", async () => {
      const f = queued();
      let resolve!: (entity: TaskEntity) => void;
      f.fetchEntity.mockImplementationOnce(
        () =>
          new Promise((done) => {
            resolve = done;
          }),
      );
      f.queue.apply(frame(8, 9));
      const draining = f.visible();
      await Promise.resolve();
      f.queue.apply(frame(9, 10, { lazySlices: ["plans"] }));
      f.document.visibilityState = "hidden";
      resolve({ ...f.entity, version: 9 });
      await draining;
      expect(f.cache.effectiveVersion("task-1")).toBe(3);
      expect(f.queue.pendingTaskCount).toBe(1);
      f.fetchEntity.mockResolvedValue({ ...f.entity, version: 10 });
      await f.visible();
      expect(f.cache.effectiveVersion("task-1")).toBe(10);
      expect(f.queue.pendingTaskCount).toBe(0);
    });

    it("drains newly arrived visible frames after the in-flight heal", async () => {
      const f = queued();
      let resolve!: (entity: TaskEntity) => void;
      f.fetchEntity.mockImplementationOnce(
        () =>
          new Promise((done) => {
            resolve = done;
          }),
      );
      f.queue.apply(frame(8, 9));
      const draining = f.visible();
      await Promise.resolve();
      f.queue.apply(frame(9, 12, { entity: { title: "latest" }, lazySlices: ["results"] }));
      resolve({ ...f.entity, version: 9 });
      await draining;
      expect(f.cache.get("task-1")).toMatchObject({ version: 12, title: "latest" });
      expect(f.fetchEntity).toHaveBeenCalledOnce();
      expect(f.queue.pendingTaskCount).toBe(0);
    });

    it("preserves the stronger agents invalidation when coalescing usage", async () => {
      const f = queued();
      f.queue.apply(frame(3, 4, { lazySlices: ["usage"] }));
      f.queue.apply(frame(4, 5, { lazySlices: ["agents"] }));
      await f.visible();
      expect(f.invalidatedSlices).toEqual(["agents"]);
    });

    it("defers explicit recovery and keeps it after a single transport unmounts", async () => {
      const f = queued();
      const detach = f.queue.attach(f.document);
      detach();
      const recovery = f.queue.heal({ projectId: "p-1", taskId: "task-1" });
      expect(f.fetchEntity).not.toHaveBeenCalled();
      await f.visible();
      await recovery;
      expect(f.fetchEntity).toHaveBeenCalledOnce();
    });

    it("keeps explicit recovery pending across a paused heal and reports a resumed failure", async () => {
      const f = queued();
      let resolve!: (entity: TaskEntity) => void;
      f.fetchEntity.mockImplementationOnce(
        () =>
          new Promise((done) => {
            resolve = done;
          }),
      );
      const scope = { projectId: "p-1", taskId: "task-1" };
      const recovery = f.queue.heal(scope);
      expect(f.queue.heal(scope)).toBe(recovery);
      const settled = vi.fn();
      const observed = recovery.then(settled, settled);
      const draining = f.visible();
      await Promise.resolve();
      f.document.visibilityState = "hidden";
      resolve(f.entity);
      await draining;
      expect(settled).not.toHaveBeenCalled();
      f.fetchEntity.mockRejectedValue(new Error("offline"));
      await expect(f.visible()).rejects.toThrow("offline");
      await observed;
      expect(settled).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ message: "offline" }),
      );
      const retry = f.queue.heal(scope);
      expect(retry).not.toBe(recovery);
      f.fetchEntity.mockResolvedValue(f.entity);
      await retry;
    });

    it("retries an outstanding failed heal on a subsequent frame", async () => {
      const f = queued();
      f.fetchEntity.mockRejectedValue(new Error("offline"));
      f.queue.apply(frame(8, 9));
      await expect(f.visible()).rejects.toThrow("offline");
      expect(hasOutstandingTaskEntityHeal(f.cache, "task-1")).toBe(true);
      f.fetchEntity.mockResolvedValue({ ...f.entity, version: 9 });
      f.queue.apply(frame(8, 9));
      await f.queue.flush();
      expect(hasOutstandingTaskEntityHeal(f.cache, "task-1")).toBe(false);
      expect(f.cache.effectiveVersion("task-1")).toBe(9);
    });

    it.each(["unmount", "auth reset"])(
      "discards hidden and in-flight work on %s",
      async (reason) => {
        const f = queued();
        let resolve!: (entity: TaskEntity) => void;
        f.fetchEntity.mockImplementationOnce(
          () =>
            new Promise((done) => {
              resolve = done;
            }),
        );
        f.queue.apply(frame(8, 9));
        const draining = f.visible();
        await Promise.resolve();
        f.document.visibilityState = "hidden";
        f.queue.apply(frame(9, 10));
        if (reason === "auth reset") resetClientCacheGeneration();
        else {
          for (const cleanup of cleanups.splice(0)) cleanup();
        }
        resolve({ ...f.entity, version: 9 });
        await draining;
        expect(f.queue.pendingTaskCount).toBe(0);
        await f.visible();
        f.queue.apply(frame(9, 10));
        expect(f.queue.pendingTaskCount).toBe(0);
        expect(f.cache.effectiveVersion("task-1")).toBe(3);
      },
    );
  });

  describe("task entity frame reconcile", () => {
    it.each([
      ["agents", "usage"],
      ["usage", "agents"],
    ] as const)(
      "dedupes agent and usage invalidations in one frame: %s, %s",
      async (first, second) => {
        const { deps, invalidatedSlices, invalidateActions } = setup();
        await reconcileTaskEntityFrame(
          deps,
          frame(3, 4, { lazySlices: [first, second], actions: ["task.actions"] }),
        );
        expect(invalidatedSlices).toEqual([first]);
        expect(invalidateActions).toHaveBeenCalledTimes(1);
      },
    );

    it("patches an exact predecessor and invalidates only named targets", async () => {
      const { cache, deps, fetchEntity, invalidateActions, invalidatedSlices } = setup();
      const result = await reconcileTaskEntityFrame(
        deps,
        frame(3, 8, { lazySlices: ["plans", "usage"], actions: ["task.actions"] }),
      );

      expect(result).toBe("applied");
      expect(cache.get("task-1")).toMatchObject({ title: "changed", version: 8 });
      expect(fetchEntity).not.toHaveBeenCalled();
      expect(invalidatedSlices).toEqual(["plans", "usage"]);
      expect(invalidateActions).toHaveBeenCalledOnce();
    });

    it("moves the version and invalidates actions for an action-only frame", async () => {
      const { cache, deps, invalidateActions } = setup();
      await reconcileTaskEntityFrame(deps, frame(3, 4, { entity: {}, actions: ["task.actions"] }));

      expect(cache.get("task-1")?.version).toBe(4);
      expect(invalidateActions).toHaveBeenCalledOnce();
    });

    it("keeps the resident entity readable while it heals a predecessor mismatch", async () => {
      const { cache, entity, deps, fetchEntity, invalidateActions, invalidatedSlices } = setup();
      fetchEntity.mockResolvedValue({ ...entity, title: "authoritative", version: 9 });

      expect(await reconcileTaskEntityFrame(deps, frame(2, 9))).toBe("mismatch");
      expect(fetchEntity).toHaveBeenCalledWith({ projectId: "p-1", taskId: "task-1" });
      expect(cache.get("task-1")).toMatchObject({ title: "authoritative", version: 9 });
      expect(new Set(invalidatedSlices)).toEqual(
        new Set(taskEntityLazySliceEnum.filter((slice) => slice !== "usage")),
      );
      expect(invalidateActions).toHaveBeenCalledOnce();
    });

    it("invalidates every lazy slice when a full heal replaces the entity", async () => {
      const { cache, entity, deps, invalidateActions, invalidatedSlices } = setup();
      deps.fetchEntity = () => Promise.resolve({ ...entity, title: "full heal", version: 6 });

      await healTaskEntity(deps, { projectId: "p-1", taskId: "task-1" });

      expect(cache.get("task-1")?.title).toBe("full heal");
      expect(invalidatedSlices).toHaveLength(taskEntityLazySliceEnum.length - 1);
      // `findings` among them: a heal is the only thing that refreshes the
      // decision cards when a frame could not be applied.
      expect(invalidatedSlices).toContain("findings");
      expect(invalidateActions).toHaveBeenCalledOnce();
    });
  });

  describe("frames the entity does not need", () => {
    it("delivers the targets of a frame the resident was already carried past", async () => {
      // A slice read ahead of the resident heals the snapshot to version 9 first.
      // The frame that produced version 9 lands afterwards: the entity is already
      // there, but nothing has refetched the actions envelope it names.
      const { cache, entity, deps, fetchEntity, invalidateActions, invalidatedSlices } = setup();
      cache.hydrateEntity("task-1", { ...entity, version: 9 });

      const result = await reconcileTaskEntityFrame(
        deps,
        frame(3, 9, { lazySlices: ["todos"], actions: ["task.actions"] }),
      );

      expect(result).toBe("superseded");
      expect(cache.get("task-1")?.version).toBe(9);
      expect(fetchEntity).not.toHaveBeenCalled();
      expect(invalidatedSlices).toEqual(["todos"]);
      expect(invalidateActions).toHaveBeenCalledOnce();
    });

    it("delivers nothing for the copy of a frame arriving on the second socket", async () => {
      const { deps, fetchEntity, invalidateActions, invalidatedSlices } = setup();
      const duplicate = frame(3, 8, { lazySlices: ["plans"], actions: ["task.actions"] });

      expect(await reconcileTaskEntityFrame(deps, duplicate)).toBe("applied");
      expect(await reconcileTaskEntityFrame(deps, duplicate)).toBe("ignored");
      expect(invalidatedSlices).toEqual(["plans"]);
      expect(invalidateActions).toHaveBeenCalledOnce();
      expect(fetchEntity).not.toHaveBeenCalled();
    });

    it("restarts an outstanding heal on a frame it would otherwise ignore", async () => {
      const { entity, deps, fetchEntity } = setup();
      fetchEntity.mockRejectedValue(new Error("offline"));

      await reconcileTaskEntityFrame(deps, frame(2, 9)).catch(() => undefined);
      expect(hasOutstandingTaskEntityHeal(deps.cache, "task-1")).toBe(true);
      const failedFetches = fetchEntity.mock.calls.length;
      expect(failedFetches).toBe(1);

      fetchEntity.mockResolvedValue({ ...entity, title: "back online", version: 9 });
      expect(await reconcileTaskEntityFrame(deps, frame(2, 9))).toBe("ignored");
      expect(fetchEntity).toHaveBeenCalledTimes(failedFetches + 1);
      expect(deps.cache.get("task-1")).toMatchObject({ title: "back online", version: 9 });
      expect(hasOutstandingTaskEntityHeal(deps.cache, "task-1")).toBe(false);
    });
  });

  it("refreshes all collab pane and Done reads when Children authority changes", async () => {
    const { deps } = setup();
    await reconcileTaskEntityFrame(deps, frame(3, 4, { lazySlices: ["children"] }));
    expect(deps.invalidateDoneReads).toHaveBeenCalledOnce();
    await reconcileTaskEntityFrame(
      deps,
      frame(4, 5, { entity: { kind: "collab", phase: "execute" } }),
    );
    expect(deps.invalidateDoneReads).toHaveBeenCalledTimes(2);
  });

  it("refreshes the route pin when a nested regular task closes", async () => {
    const { deps } = setup();
    await reconcileTaskEntityFrame(deps, frame(3, 4, { entity: { parentTaskId: "collab" } }));
    expect(
      await reconcileTaskEntityFrame(
        deps,
        frame(4, 5, {
          entity: {
            phase: "closed",
            outcome: "success",
            closure: { outcome: "success", cause: "user" },
            finishedAt: new Date(),
          },
        }),
      ),
    ).toBe("applied");
    expect(deps.invalidateDoneReads).toHaveBeenCalledTimes(2);
  });

  describe("frames for a task outside every list", () => {
    function unlisted(version: number) {
      const cache = new TaskEntityCache();
      const entity = taskEntityFixture("task-1", { version });
      const fetchEntity = vi.fn((): Promise<TaskEntity | null> => Promise.resolve(entity));
      const deps: TaskEntityFrameReconcileDependencies = {
        cache,
        fetchEntity,
        invalidateActions: vi.fn(),
        invalidateSlice: vi.fn(),
        invalidateChildren: vi.fn(),
        invalidateDoneReads: () => undefined,
      };
      return { cache, entity, deps, fetchEntity };
    }

    it("heals once and drops the repeated gap frame", async () => {
      const { cache, deps, fetchEntity } = unlisted(5);
      const gap = frame(null, 5, { entity: {}, lazySlices: ["todos"], actions: ["task.actions"] });

      expect(await reconcileTaskEntityFrame(deps, gap)).toBe("mismatch");
      expect(fetchEntity).toHaveBeenCalledOnce();
      expect(cache.get("task-1")).toBeUndefined();
      expect(hasOutstandingTaskEntityHeal(cache, "task-1")).toBe(false);

      expect(await reconcileTaskEntityFrame(deps, gap)).toBe("ignored");
      expect(fetchEntity).toHaveBeenCalledOnce();
    });

    it("heals once more for a newer frame", async () => {
      const { cache, entity, deps, fetchEntity } = unlisted(5);
      await reconcileTaskEntityFrame(deps, frame(null, 5, { entity: {} }));
      fetchEntity.mockResolvedValue({ ...entity, version: 6 });

      expect(await reconcileTaskEntityFrame(deps, frame(5, 6))).toBe("mismatch");
      expect(fetchEntity).toHaveBeenCalledTimes(2);
      expect(cache.effectiveVersion("task-1")).toBe(6);
      expect(hasOutstandingTaskEntityHeal(cache, "task-1")).toBe(false);
    });
    it("keeps a completed heal when an older list response lands afterwards", async () => {
      const { cache, entity, deps, fetchEntity } = unlisted(10);
      expect(await reconcileTaskEntityFrame(deps, frame(null, 10, { entity: {} }))).toBe(
        "mismatch",
      );

      // A list read issued before the heal answers with version 9.
      cache.hydrate("list", "list", { projectId: "p-1" }, [{ ...entity, version: 9 }]);

      expect(cache.get("task-1")).toBeUndefined();
      expect(cache.effectiveVersion("task-1")).toBe(10);
      expect(await reconcileTaskEntityFrame(deps, frame(null, 10, { entity: {} }))).toBe("ignored");
      expect(fetchEntity).toHaveBeenCalledOnce();
    });
  });

  describe("heal convergence", () => {
    function deferred<T>() {
      let settle: (value: T) => void = () => undefined;
      const promise = new Promise<T>((resolve) => {
        settle = resolve;
      });
      return { promise, settle };
    }

    it("never lowers the resident version and follows up on the frame it missed", async () => {
      const { cache, entity, deps, fetchEntity } = setup();
      const first = deferred<TaskEntity>();
      const second = deferred<TaskEntity>();
      fetchEntity.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);

      const healing = reconcileTaskEntityFrame(deps, frame(2, 9));
      await Promise.resolve();
      // A second socket delivers a newer frame while the fetch is open.
      const later = reconcileTaskEntityFrame(deps, frame(9, 12));
      await Promise.resolve();
      expect(fetchEntity).toHaveBeenCalledOnce();

      // A newer entity lands from a list read while the fetch is open.
      cache.hydrateEntity("task-1", { ...entity, title: "list read", version: 10 });
      first.settle({ ...entity, title: "stale heal", version: 9 });
      await Promise.resolve();
      // The response is older than the resident, so it is discarded, and version
      // 12 is still outstanding: one follow-up round, not a second fetch racing
      // the first.
      second.settle({ ...entity, title: "second round", version: 12 });

      expect(await healing).toBe("mismatch");
      await later;
      expect(cache.get("task-1")).toMatchObject({ title: "second round", version: 12 });
      expect(fetchEntity).toHaveBeenCalledTimes(2);
      expect(hasOutstandingTaskEntityHeal(cache, "task-1")).toBe(false);
    });

    it("stops as soon as a newer read has already carried the task past every frame", async () => {
      const { cache, entity, deps, fetchEntity } = setup();
      const first = deferred<TaskEntity>();
      fetchEntity.mockReturnValueOnce(first.promise);

      const healing = reconcileTaskEntityFrame(deps, frame(2, 9));
      await Promise.resolve();
      cache.hydrateEntity("task-1", { ...entity, title: "list read", version: 14 });
      first.settle({ ...entity, title: "stale heal", version: 9 });

      expect(await healing).toBe("mismatch");
      expect(cache.get("task-1")).toMatchObject({ title: "list read", version: 14 });
      expect(fetchEntity).toHaveBeenCalledOnce();
    });

    it("settles a deletion heal instead of chasing the version forever", async () => {
      const { cache, deps, fetchEntity } = setup();
      fetchEntity.mockResolvedValue(null);

      expect(await reconcileTaskEntityFrame(deps, frame(2, 9, { entity: null }))).toBe("mismatch");

      expect(cache.get("task-1")).toBeUndefined();
      expect(cache.effectiveVersion("task-1")).toBe(9);
      expect(fetchEntity).toHaveBeenCalledOnce();
      expect(hasOutstandingTaskEntityHeal(cache, "task-1")).toBe(false);
    });

    it("serves concurrent heals for one task from a single fetch", async () => {
      const { cache, entity, deps, fetchEntity } = setup();
      const only = deferred<TaskEntity>();
      fetchEntity.mockReturnValue(only.promise);
      const scope = { projectId: "p-1", taskId: "task-1" };

      const heals = [
        healTaskEntity(deps, scope, 9),
        healTaskEntity(deps, scope, 9),
        healTaskEntity(deps, scope, 9),
      ];
      await Promise.resolve();
      only.settle({ ...entity, title: "one fetch", version: 9 });
      await Promise.all(heals);

      expect(fetchEntity).toHaveBeenCalledOnce();
      expect(cache.get("task-1")).toMatchObject({ title: "one fetch", version: 9 });
    });
  });

  describe("heal on a failing server", () => {
    it("stops at the first rejected fetch and stales nothing", async () => {
      const { deps, fetchEntity, invalidateSlice, invalidateActions, invalidateChildren } = setup();
      fetchEntity.mockRejectedValue(new Error("offline"));
      await expect(healTaskEntity(deps, { projectId: "p-1", taskId: "task-1" }, 9)).rejects.toThrow(
        "offline",
      );
      expect(fetchEntity).toHaveBeenCalledOnce();
      expect(invalidateSlice).not.toHaveBeenCalled();
      expect(invalidateActions).not.toHaveBeenCalled();
      expect(invalidateChildren).not.toHaveBeenCalled();
    });

    it("stales every lazy slice, actions and goal children once after the entity answers", async () => {
      const {
        deps,
        entity,
        fetchEntity,
        invalidatedSlices,
        invalidateActions,
        invalidateChildren,
      } = setup();
      fetchEntity
        .mockResolvedValueOnce({ ...entity, version: 7 })
        .mockResolvedValueOnce({ ...entity, version: 9 });
      await healTaskEntity(deps, { projectId: "p-1", taskId: "task-1" }, 9);
      expect(fetchEntity).toHaveBeenCalledTimes(2);
      expect(invalidatedSlices).toEqual(healedSlices);
      expect(invalidateActions).toHaveBeenCalledOnce();
      expect(invalidateChildren).toHaveBeenCalledOnce();
    });
  });

  describe("task card recovery retries", () => {
    afterEach(() => {
      vi.useRealTimers();
    });
    const scope = { projectId: "p-1", taskId: "task-1" };

    it("doubles the retry delay from 2s up to a 60s cap", async () => {
      vi.useFakeTimers();
      const recover = vi.fn(() => Promise.reject(new Error("offline")));
      const controller = createTaskCardRecoveryController({ recover, onPendingChange: vi.fn() });
      controller.request(scope);
      await vi.advanceTimersByTimeAsync(0);
      expect(recover).toHaveBeenCalledOnce();
      const gaps: number[] = [];
      let last = 0;
      for (let elapsed = 1_000; elapsed <= 300_000; elapsed += 1_000) {
        const before = recover.mock.calls.length;
        await vi.advanceTimersByTimeAsync(1_000);
        if (recover.mock.calls.length > before) {
          gaps.push(elapsed - last);
          last = elapsed;
        }
      }
      expect(gaps.slice(0, 7)).toEqual([2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000]);
      controller.dispose();
    });

    it("starts no pass until whenOnline resolves, and never twice", async () => {
      vi.useFakeTimers();
      let goOnline!: () => void;
      const online = new Promise<void>((resolve) => {
        goOnline = resolve;
      });
      const recover = vi.fn(() => Promise.resolve());
      const onPendingChange = vi.fn();
      const controller = createTaskCardRecoveryController({
        recover,
        onPendingChange,
        whenOnline: () => online,
      });
      controller.request(scope);
      controller.request(scope);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(recover).not.toHaveBeenCalled();
      expect(controller.hasPending()).toBe(true);
      goOnline();
      await vi.advanceTimersByTimeAsync(0);
      expect(recover).toHaveBeenCalledOnce();
      expect(controller.hasPending()).toBe(false);
      expect(onPendingChange).toHaveBeenLastCalledWith(false);
    });

    it("runs nothing after dispose while waiting for online", async () => {
      let goOnline!: () => void;
      const online = new Promise<void>((resolve) => {
        goOnline = resolve;
      });
      const recover = vi.fn(() => Promise.resolve());
      const controller = createTaskCardRecoveryController({
        recover,
        onPendingChange: vi.fn(),
        whenOnline: () => online,
      });
      controller.request(scope);
      controller.dispose();
      goOnline();
      await online;
      await Promise.resolve();
      expect(recover).not.toHaveBeenCalled();
    });
  });

  describe("goal child membership", () => {
    it("refetches the goal's children only for a frame that moves one", async () => {
      const { deps, invalidateChildren } = setup();

      await reconcileTaskEntityFrame(deps, frame(3, 4, { entity: { title: "renamed" } }));
      expect(invalidateChildren).not.toHaveBeenCalled();

      await reconcileTaskEntityFrame(deps, frame(4, 5, { entity: { goalTaskId: "goal-1" } }));
      expect(invalidateChildren).toHaveBeenCalledOnce();

      await reconcileTaskEntityFrame(deps, frame(5, 6, { entity: { goalTaskId: null } }));
      expect(invalidateChildren).toHaveBeenCalledTimes(2);

      await reconcileTaskEntityFrame(deps, frame(6, 7, { entity: null }));
      expect(invalidateChildren).toHaveBeenCalledTimes(3);
    });

    it("refetches the goal once for a child that was not resident yet", async () => {
      // A task created under a goal has no resident entity, so its first frame is
      // a mismatch. The heal owns the refetch; the direct trigger must not add a
      // second one.
      const { cache, entity, deps, fetchEntity, invalidateChildren } = setup();
      const child = { ...entity, id: "child-1", goalTaskId: "goal-1", version: 9 };
      fetchEntity.mockResolvedValue(child);

      expect(
        await reconcileTaskEntityFrame(
          deps,
          frame(null, 9, { taskId: "child-1", entity: { goalTaskId: "goal-1" } }),
        ),
      ).toBe("mismatch");

      expect(cache.get("child-1")).toMatchObject({ goalTaskId: "goal-1" });
      expect(invalidateChildren).toHaveBeenCalledOnce();
    });
  });

  describe("findings slice", () => {
    it("invalidates finding decision cards only when the frame names findings", async () => {
      const { deps, invalidatedSlices } = setup();

      await reconcileTaskEntityFrame(deps, frame(3, 4, { lazySlices: ["todos"] }));
      expect(invalidatedSlices).toEqual(["todos"]);

      await reconcileTaskEntityFrame(deps, frame(4, 5, { lazySlices: ["findings"] }));
      expect(invalidatedSlices).toEqual(["todos", "findings"]);
    });
  });

  describe("agent slice patches", () => {
    const usagePatch = {
      agentId: 1,
      main: { inputTokens: 5, outputTokens: 6, cacheReadTokens: 0, cacheWriteTokens: 0 },
      subagent: null,
      context: null,
    };
    const statusFrame = (fromVersion: number | null, toVersion: number, replace = false) =>
      frame(fromVersion, toVersion, {
        entity: {},
        agentPatch: { replace, agents: [{ id: 1, state: "running" }], usage: [] },
      });

    const baseSlice = {
      viewVersion: 3,
      agents: [
        { id: 1, state: "idle", retryNotBefore: null as Date | null, wireName: "worker" },
        { id: 2, state: "idle", retryNotBefore: null as Date | null, wireName: "coordinator" },
      ],
      tokenUsage: [
        {
          agentId: null,
          inputTokens: 1,
          outputTokens: 1,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
        },
        { agentId: 2, inputTokens: 9, outputTokens: 9, cacheReadTokens: 0, cacheWriteTokens: 0 },
      ],
      subagentUsage: [
        {
          agentId: 1,
          inputTokens: 1,
          outputTokens: 1,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          runs: 1,
        },
      ],
      contextLength: [],
      goalChildExecution: { runningMs: 0, openSince: [] as Date[] },
    };
    function slice(overrides: Partial<typeof baseSlice> = {}) {
      return { ...baseSlice, ...overrides };
    }

    it("merges a diff into the slice it was computed against", () => {
      const next = applyTaskAgentSlicePatch(
        slice(),
        frame(3, 4, {
          agentPatch: {
            replace: false,
            agents: [
              {
                id: 1,
                state: "running",
                retryNotBefore: "2026-10-30T10:00:00.000Z",
                hasStartOwner: true,
                startRequestedAt: "2026-10-30T09:59:00.000Z",
                spawnIncarnationId: "spawn-1",
                spawnTerminal: false,
                resourceUsage: { rssBytes: 0, cpuPercent: 0 },
              },
            ],
            usage: [usagePatch],
            goalChildExecution: { runningMs: 7, openSince: ["2026-10-30T09:00:00.000Z"] },
          },
        }),
      );
      expect(next?.viewVersion).toBe(4);
      expect(next?.agents[0]).toEqual({
        id: 1,
        state: "running",
        retryNotBefore: new Date("2026-10-30T10:00:00.000Z"),
        hasStartOwner: true,
        startRequestedAt: new Date("2026-10-30T09:59:00.000Z"),
        spawnIncarnationId: "spawn-1",
        spawnTerminal: false,
        resourceUsage: { rssBytes: 0, cpuPercent: 0 },
        wireName: "worker",
      });
      if (!next) throw new Error("expected applied status patch");
      const cleared = applyTaskAgentSlicePatch(
        next,
        frame(4, 5, {
          agentPatch: { replace: false, agents: [{ id: 1, resourceUsage: null }], usage: [] },
        }),
      );
      expect(cleared?.agents[0]).toHaveProperty("resourceUsage", null);
      expect(next.agents[1]?.state).toBe("idle");
      expect(next.tokenUsage.map((row) => row.agentId)).toEqual([null, 2, 1]);
      expect(next.subagentUsage).toEqual([]);
      expect(next.goalChildExecution).toEqual({
        runningMs: 7,
        openSince: [new Date("2026-10-30T09:00:00.000Z")],
      });
    });

    it("refuses a diff from a newer slice or naming an uncached agent", () => {
      expect(applyTaskAgentSlicePatch(slice({ viewVersion: 5 }), statusFrame(4, 6))).toBeNull();
      expect(applyTaskAgentSlicePatch(slice(), statusFrame(null, 4))).toBeNull();
      expect(
        applyTaskAgentSlicePatch(
          slice({ agents: [{ id: 2, state: "idle", retryNotBefore: null, wireName: "c" }] }),
          statusFrame(3, 4),
        ),
      ).toBeNull();
      // Frames between the slice read and `fromVersion` left the agent part alone.
      expect(applyTaskAgentSlicePatch(slice(), statusFrame(4, 6))?.viewVersion).toBe(6);
      expect(applyTaskAgentSlicePatch(slice(), statusFrame(2, 4))).toBeNull();
    });

    it("takes a replace only over an older slice with the same roster", () => {
      const replace = (ids: number[], toVersion: number) =>
        frame(null, toVersion, {
          agentPatch: { replace: true, agents: ids.map((id) => ({ id })), usage: [] },
        });
      expect(applyTaskAgentSlicePatch(slice(), replace([1, 2], 9))?.viewVersion).toBe(9);
      expect(applyTaskAgentSlicePatch(slice(), replace([1, 2], 3))).toBeNull();
      expect(applyTaskAgentSlicePatch(slice(), replace([1, 2, 3], 9))).toBeNull();
      expect(applyTaskAgentSlicePatch(slice(), replace([1], 9))).toBeNull();
    });

    it("skips the agents invalidation when the cache takes the patch", async () => {
      const { deps, invalidatedSlices } = setup();
      const applyAgentPatch = vi.fn(() => true);
      deps.applyAgentPatch = applyAgentPatch;
      await reconcileTaskEntityFrame(deps, statusFrame(3, 4));
      expect(applyAgentPatch).toHaveBeenCalledOnce();
      expect(invalidatedSlices).toEqual([]);
    });

    it("invalidates the patched slices when the cache refuses the patch", async () => {
      const { deps, invalidatedSlices } = setup();
      deps.applyAgentPatch = () => false;
      await reconcileTaskEntityFrame(
        deps,
        frame(3, 4, { entity: {}, agentPatch: { replace: true, agents: [], usage: [] } }),
      );
      // Agents subsumes usage.
      expect(invalidatedSlices).toEqual(["agents"]);
    });

    it("invalidates instead of patching a superseded frame", async () => {
      const { cache, entity, deps, invalidatedSlices } = setup();
      cache.hydrateEntity("task-1", { ...entity, version: 4 });
      const applyAgentPatch = vi.fn(() => true);
      deps.applyAgentPatch = applyAgentPatch;
      expect(await reconcileTaskEntityFrame(deps, statusFrame(3, 4))).toBe("superseded");
      expect(applyAgentPatch).not.toHaveBeenCalled();
      expect(invalidatedSlices).toEqual(["agents"]);
    });

    it("keeps one transport's patch and drops patches a summary spans", () => {
      const once = frame(3, 4, { agentPatch: { replace: false, agents: [], usage: [usagePatch] } });
      expect(withoutAgentPatch(once).lazySlices).toEqual(["usage"]);
      expect(withoutAgentPatch(once).agentPatch).toBeUndefined();
    });

    it("coalesces hidden frames into the slices their patches stand for", async () => {
      const fixture = setup();
      const applyAgentPatch = vi.fn(() => true);
      fixture.deps.applyAgentPatch = applyAgentPatch;
      class VisibilityDocument extends EventTarget {
        visibilityState: DocumentVisibilityState = "hidden";
      }
      const document = new VisibilityDocument();
      const queue = getTaskEntityFrameQueue(fixture.deps);
      const detach = queue.attach(document);
      try {
        queue.apply(statusFrame(3, 4));
        queue.apply(statusFrame(3, 4));
        queue.apply(
          frame(4, 5, {
            entity: {},
            agentPatch: { replace: false, agents: [], usage: [usagePatch] },
          }),
        );
        document.visibilityState = "visible";
        document.dispatchEvent(new Event("visibilitychange"));
        await queue.flush();
        expect(applyAgentPatch).not.toHaveBeenCalled();
        expect(fixture.invalidatedSlices).toEqual(["agents"]);
        expect(fixture.cache.effectiveVersion("task-1")).toBe(5);
      } finally {
        detach();
      }
    });

    it("patches a duplicate visible frame once", async () => {
      const fixture = setup();
      const applyAgentPatch = vi.fn(() => true);
      fixture.deps.applyAgentPatch = applyAgentPatch;
      class VisibilityDocument extends EventTarget {
        visibilityState: DocumentVisibilityState = "hidden";
      }
      const document = new VisibilityDocument();
      const queue = getTaskEntityFrameQueue(fixture.deps);
      const detach = queue.attach(document);
      try {
        queue.apply(statusFrame(3, 4));
        queue.apply(statusFrame(3, 4));
        document.visibilityState = "visible";
        document.dispatchEvent(new Event("visibilitychange"));
        await queue.flush();
        expect(applyAgentPatch).toHaveBeenCalledOnce();
        expect(fixture.invalidatedSlices).toEqual([]);
      } finally {
        detach();
      }
    });
  });
});

describe("task-entity-cache-checkpoint", () => {
  const listKey = (kinds?: string[]) => [
    ["task", "list"],
    { input: { projectId: "p-1", ...(kinds ? { kinds } : {}) }, type: "query" },
  ];

  describe("task entity checkpoint codec", () => {
    it("round trips ordered memberships, row metadata, static fields, dates and coverage", () => {
      const cache = new TaskEntityCache();
      const first = entity("first", { number: 2, version: 7 });
      const second = entity("second", { number: 1, version: 4 });
      const keys = [
        listKey(),
        [["task", "listDone"], { input: { projectId: "p-1" }, type: "query" }],
        [["search", "everything"], { input: { text: "match" }, type: "query" }],
        [["task", "snapshot"], { input: { projectId: "p-1", taskId: first.id }, type: "query" }],
      ] as const;
      cache.hydrateQuery(keys[0], [first, second]);
      cache.setCoveredCursor(keys[0], 23);
      cache.hydrateQuery(keys[1], [second]);
      cache.hydrateQuery(keys[2], {
        backlog: [{ ...first, snippet: "match" }],
        archive: [second],
        documents: ["doc"],
        counts: { tasks: 2 },
      });
      cache.hydrateQuery(keys[3], { ...taskSnapshotEnvelope(first), latestEventId: "cursor" });

      const exported = cache.exportCheckpoint();
      expect(exported.envelopes).toHaveLength(4);
      expect(exported.entities).toHaveLength(2);
      expect(exported.envelopes[0]).toMatchObject({
        slots: { items: ["first", "second"] },
        base: [],
        coveredCursor: 23,
      });
      expect(exported.envelopes[2]?.base).toEqual({
        backlog: [],
        archive: [],
        documents: ["doc"],
        counts: { tasks: 2 },
      });
      const restored = new TaskEntityCache();
      restored.importCheckpoint(
        taskEntityCacheCheckpointSchema.parse(superjson.parse(superjson.stringify(exported))),
      );
      for (const key of keys)
        expect(restored.materialize(hashKey(key))).toEqual(cache.materialize(hashKey(key)));
      expect(restored.get("first")?.updatedAt).toBeInstanceOf(Date);
      expect(restored.getCoveredCursor(keys[0])).toBe(23);
      expect(restored.getProjectCoveredCursors().get("p-1")).toBe(23);
      expect(restored.exportCheckpoint()).toEqual(exported);
    });

    it("rejects checkpoints containing a retired envelope kind", () => {
      const cache = new TaskEntityCache();
      const listed = entity("listed", { number: 2 });
      const dashboardOnly = entity("dashboard-only", { number: 1, projectId: "p-2" });
      cache.hydrateQuery(listKey(), [listed]);
      cache.setCoveredCursor(listKey(), 4);
      const exported = cache.exportCheckpoint();
      const persisted = superjson.parse(
        superjson.stringify({
          ...exported,
          entities: [...exported.entities, dashboardOnly],
          envelopes: [
            ...exported.envelopes,
            {
              key: "dashboard",
              kind: "dashboard",
              input: {},
              queryKey: [["task", "dashboard"], { input: {}, type: "query" }],
              slots: { items: [dashboardOnly.id] },
              meta: [],
              base: [],
            },
          ],
        }),
      );
      expect(taskEntityCacheCheckpointSchema.safeParse(persisted).success).toBe(false);
    });

    it("preserves tombstone and released version fences against stale rows", () => {
      const cache = new TaskEntityCache();
      const deleted = entity("deleted", { version: 5 });
      cache.hydrateQuery(listKey(), [deleted]);
      cache.setCoveredCursor(listKey(), 8);
      cache.applyFrame({
        type: "TaskEntityChanged",
        taskId: deleted.id,
        projectId: "p-1",
        fromVersion: 5,
        toVersion: 8,
        entity: null,
        lazySlices: [],
        actions: [],
      });
      // A different project's row has no matching list to retain it.
      cache.retainEntities("temporary", [entity("released", { projectId: "p-2", version: 9 })]);
      cache.releaseEntities("temporary");
      const exported = cache.exportCheckpoint();
      expect(exported.tombstoneVersions).toContainEqual(["deleted", 8]);
      expect(exported.releasedVersions).toContainEqual(["released", 9]);
      expect(exported.envelopes.some((row) => row.key === "references:temporary")).toBe(false);
      const restored = new TaskEntityCache();
      restored.importCheckpoint(
        taskEntityCacheCheckpointSchema.parse(superjson.parse(superjson.stringify(exported))),
      );
      restored.hydrateQuery(listKey(), [
        deleted,
        entity("released", { projectId: "p-2", version: 8 }),
      ]);
      expect(restored.get("deleted")).toBeUndefined();
      expect(restored.get("released")).toBeUndefined();
      expect(restored.effectiveVersion("deleted")).toBe(8);
      expect(restored.effectiveVersion("released")).toBe(9);
    });

    it("omits uncovered, inactive and invalidated lists, and uses the lowest variant coverage", async () => {
      const client = new QueryClient();
      const cache = new TaskEntityCache();
      const detach = cache.attach(client);
      const key = listKey();
      const filtered = listKey(["regular"]);
      client.setQueryData(key, [entity("first")]);
      expect(cache.exportCheckpoint().envelopes).toEqual([]);
      const observer = new QueryObserver(client, {
        queryKey: key,
        enabled: true,
        staleTime: Infinity,
      });
      const stop = observer.subscribe(vi.fn());
      cache.setCoveredCursor(key, 11);
      client.setQueryData(filtered, []);
      cache.setCoveredCursor(filtered, 4);
      expect(cache.getProjectCoveredCursors().get("p-1")).toBe(4);
      expect(cache.exportCheckpoint().envelopes.map((row) => row.key)).toEqual([hashKey(key)]);
      await client.invalidateQueries({ queryKey: key, exact: true, refetchType: "none" });
      expect(cache.exportCheckpoint().envelopes).toEqual([]);
      stop();
      detach();
      client.clear();
    });

    it("imports atomically before GC and leaves a newer resident version intact", () => {
      const source = new TaskEntityCache();
      source.hydrateQuery(listKey(), [entity("first", { version: 4 })]);
      source.setCoveredCursor(listKey(), 17);
      const restored = new TaskEntityCache();
      restored.retainEntities("live", [entity("first", { version: 8, title: "live" })]);
      const seen: (number | null | undefined)[] = [];
      restored.subscribe(() => seen.push(restored.get("first")?.version));
      restored.importCheckpoint(source.exportCheckpoint());
      expect(seen).toEqual([8]);
      expect(restored.materialize(hashKey(listKey()))).toMatchObject([
        { title: "live", version: 8 },
      ]);
      restored.releaseEntities("live");
      expect(restored.get("first")?.version).toBe(8);
    });

    it("rejects malformed versions and negative cursor coverage", () => {
      const cache = new TaskEntityCache();
      cache.hydrateQuery(listKey(), [entity("first")]);
      cache.setCoveredCursor(listKey(), 1);
      const checkpoint = cache.exportCheckpoint();
      expect(() => {
        cache.importCheckpoint({ ...checkpoint, tombstoneVersions: [["bad", -1]] });
      }).toThrow();
      expect(
        taskEntityCacheCheckpointSchema.safeParse({
          ...checkpoint,
          envelopes: checkpoint.envelopes.map((row) => ({ ...row, coveredCursor: -1 })),
        }).success,
      ).toBe(false);
    });
  });
});

describe("task-entity-wire-healing", () => {
  describe("task entity frame healing", () => {
    it.each([
      ["missing", undefined],
      ["negative", -1],
      ["nonnumeric", "7"],
      ["malformed", 1.5],
    ])("requests one entity for a %s toVersion", (_name, toVersion) => {
      const applied = vi.fn();
      const heal = vi.fn();
      const frame = {
        type: "TaskEntityChanged",
        taskId: "task-1",
        projectId: "project-1",
        fromVersion: 1,
        entity: { title: "changed" },
        lazySlices: [],
        actions: [],
        ...(toVersion === undefined ? {} : { toVersion }),
      };

      expect(routeTaskEntityChangeFrame(frame, applied, heal)).toBe(true);
      expect(applied).not.toHaveBeenCalled();
      expect(heal).toHaveBeenCalledTimes(1);
    });

    it("asks for the socket's own task when the frame names no project", () => {
      const applied = vi.fn();
      const heal = vi.fn();
      const frame = { type: "TaskEntityChanged", taskId: "task-1" };
      expect(routeTaskEntityChangeFrame(frame, applied, heal)).toBe(true);
      expect(applied).not.toHaveBeenCalled();
      expect(heal).toHaveBeenCalledExactlyOnceWith(undefined);
    });

    it("uses the same date-aware frame on the user socket", () => {
      const parsed = parseUserSignalFrameJson(
        JSON.stringify({
          type: "TaskEntityChanged",
          taskId: "task-1",
          projectId: "project-1",
          fromVersion: 1,
          toVersion: 2,
          entity: { updatedAt: "2026-09-08T08:00:00.000Z" },
          lazySlices: [],
          actions: [],
        }),
      );
      expect(parsed.kind).toBe("signal");
      if (parsed.kind !== "signal" || parsed.signal.type !== "TaskEntityChanged") {
        throw new Error("expected a task entity frame");
      }
      expect(parsed.signal.entity?.updatedAt).toBeInstanceOf(Date);
    });

    it("retains trusted scope when a user-socket frame is malformed", () => {
      const parsed = parseUserSignalFrameJson(
        JSON.stringify({
          type: "TaskEntityChanged",
          taskId: "task-1",
          projectId: "project-1",
          fromVersion: 1,
          toVersion: "2",
          entity: {},
          lazySlices: [],
          actions: [],
        }),
      );
      expect(parsed).toEqual({
        kind: "malformedTaskCard",
        scope: { taskId: "task-1", projectId: "project-1" },
      });
    });
  });
});

describe("task-snapshot-reconcile", () => {
  function frame(overrides: Partial<TaskEntityChangeFrame> = {}): TaskEntityChangeFrame {
    return {
      type: "TaskEntityChanged",
      taskId: "t",
      projectId: "p-1",
      fromVersion: 3,
      toVersion: 7,
      entity: { title: "frame title" },
      lazySlices: [],
      actions: [],
      ...overrides,
    };
  }

  describe("normalized snapshot reconciliation", () => {
    it("applies an exact predecessor to the canonical entity", async () => {
      const cache = new TaskEntityCache();
      const task = taskEntityFixture("t", { version: 3 });
      cache.hydrate(
        "snapshot",
        "snapshot",
        {},
        {
          ...taskSnapshotEnvelope(task),
          latestEventId: "01CHAT",
        },
      );
      cache.hydrate("list", "list", { projectId: task.projectId }, [task]);
      const fetchEntity = vi.fn(() => Promise.resolve(task));

      await reconcileTaskEntityFrame(
        {
          cache,
          fetchEntity,
          invalidateActions: vi.fn(),
          invalidateSlice: vi.fn(),
          invalidateChildren: vi.fn(),
          invalidateDoneReads: () => undefined,
        },
        frame(),
      );

      expect(fetchEntity).not.toHaveBeenCalled();
      expect(cache.materialize("snapshot")).toMatchObject({
        latestEventId: "01CHAT",
        viewVersion: 7,
        task: { title: "frame title" },
      });
      expect(cache.materialize("list")).toMatchObject([{ title: "frame title" }]);
    });

    it("heals from HTTP when the predecessor does not match", async () => {
      const cache = new TaskEntityCache();
      const task = taskEntityFixture("t", { version: 3 });
      const authoritative = { ...task, title: "HTTP heal", version: 9 };
      cache.hydrate("snapshot", "snapshot", {}, taskSnapshotEnvelope(task));
      cache.hydrate("list", "list", { projectId: task.projectId }, [task]);
      const fetchEntity = vi.fn(() => Promise.resolve(authoritative));

      expect(
        await reconcileTaskEntityFrame(
          {
            cache,
            fetchEntity,
            invalidateActions: vi.fn(),
            invalidateSlice: vi.fn(),
            invalidateChildren: vi.fn(),
            invalidateDoneReads: () => undefined,
          },
          frame({ fromVersion: 2, toVersion: 9 }),
        ),
      ).toBe("mismatch");
      expect(fetchEntity).toHaveBeenCalledOnce();
      expect(cache.materialize("snapshot")).toMatchObject({
        viewVersion: 9,
        task: { title: "HTTP heal" },
      });
    });
  });
});
