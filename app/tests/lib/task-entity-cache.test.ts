import { describe, expect, it, vi } from "vitest";
import { hashKey, QueryClient, type QueryKey } from "@tanstack/react-query";
import { getQueryKey } from "@trpc/react-query";
import { trpc } from "@/components/providers";
import {
  TaskEntityCache,
  taskEntityFromSnapshot,
  type TaskCacheRecord,
} from "@/lib/task-entity-cache";
import { NO_ENVELOPE, readNormalizedEnvelope } from "@/hooks/use-task-entity-cache";
import type { TaskEntity } from "@/lib/task-state/entity";
import type { TaskEntityChangeFrame } from "@/lib/task-entity-frame";
import {
  taskEntityFixture as entity,
  taskSnapshotEnvelope as snapshot,
} from "../helpers/task-entity";

function titleAt(cache: TaskEntityCache, key: string, slot?: "backlog"): string | undefined {
  const value = cache.materialize(key);
  if (slot) {
    return (value as { backlog?: TaskEntity[] } | undefined)?.backlog?.[0]?.title;
  }
  if (Array.isArray(value)) {
    return (value as TaskEntity[])[0]?.title;
  }
  return (value as { task?: TaskEntity } | undefined)?.task?.title;
}

function frame(
  task: TaskEntity,
  overrides: Partial<TaskEntityChangeFrame> = {},
): TaskEntityChangeFrame {
  return {
    type: "TaskEntityChanged",
    taskId: task.id,
    projectId: task.projectId,
    fromVersion: task.version,
    toVersion: (task.version ?? 0) + 1,
    entity: {},
    lazySlices: [],
    actions: [],
    ...overrides,
  };
}

describe("TaskEntityCache", () => {
  it("hydrates five envelopes and updates every consumer with one entity write", () => {
    const cache = new TaskEntityCache();
    const task = entity("t-1");
    cache.hydrate("list", "list", { projectId: "p-1" }, [task]);
    cache.hydrate("done", "done", { projectId: "p-1", kinds: ["regular"] }, [task]);
    cache.hydrate(
      "search",
      "search",
      {},
      {
        backlog: [{ ...task, snippet: "match", accountSlug: "acme", projectName: "web" }],
        archive: [],
        documents: [],
        memories: [],
        messages: [],
        workflows: [],
        roles: [],
        counts: {},
      },
    );
    cache.hydrate("other-list", "list", { projectId: "p-1" }, [task]);
    cache.hydrate("snapshot", "snapshot", {}, snapshot(task));

    expect(cache.apply(task.id, { title: "one source", version: 2 })).toBe("applied");
    expect([
      titleAt(cache, "list"),
      titleAt(cache, "done"),
      titleAt(cache, "search", "backlog"),
      titleAt(cache, "other-list"),
      titleAt(cache, "snapshot"),
    ]).toEqual(Array(5).fill("one source"));

    cache.apply(task.id, null);
    // A removed task leaves its snapshot a miss, never a local "not found".
    expect(cache.materialize("snapshot")).toBeUndefined();
    expect(titleAt(cache, "search", "backlog")).toBeUndefined();
  });

  describe("snapshot cache misses", () => {
    const snapshotKey = (task: TaskEntity) =>
      getQueryKey(trpc.task.snapshot, { projectId: task.projectId, taskId: task.id }, "query");
    const snapshotInvalidations = (
      spy: { mock: { calls: Parameters<QueryClient["invalidateQueries"]>[] } },
      key: QueryKey,
    ) =>
      spy.mock.calls.filter(
        ([filters]) =>
          filters?.queryKey !== undefined && hashKey(filters.queryKey) === hashKey(key),
      ).length;

    it("refetches a removed task's snapshot once and materializes it again after reinstall", async () => {
      const cache = new TaskEntityCache();
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const stop = cache.attach(client);
      const task = entity("t-1");
      const key = snapshotKey(task);
      client.setQueryData(key, snapshot(task));
      const invalidate = vi.spyOn(client, "invalidateQueries");

      expect(cache.apply(task.id, null)).toBe("applied");
      expect(cache.materialize(hashKey(key))).toBeUndefined();
      await Promise.resolve();
      expect(snapshotInvalidations(invalidate, key)).toBe(1);

      // A `task.list` row brings the task back: its snapshot reclaims the slot.
      cache.hydrate("list", "list", { projectId: task.projectId }, [task]);
      expect(titleAt(cache, hashKey(key))).toBe(task.title);
      expect(cache.exportCheckpoint().envelopes.find((e) => e.kind === "snapshot")?.slots).toEqual({
        task: [task.id],
      });

      // So does a direct install, and the next removal refetches again.
      expect(cache.apply(task.id, null)).toBe("applied");
      expect(cache.apply(task.id, task)).toBe("applied");
      expect(titleAt(cache, hashKey(key))).toBe(task.title);
      await Promise.resolve();
      expect(snapshotInvalidations(invalidate, key)).toBe(2);
      stop();
    });

    it("heals a checkpoint snapshot whose slot was stripped and drops one whose task is gone", () => {
      const task = entity("t-1");
      const key = snapshotKey(task);
      const source = new TaskEntityCache();
      source.hydrateQuery(key, snapshot(task));
      const checkpoint = source.exportCheckpoint();
      const stripped = {
        ...checkpoint,
        envelopes: checkpoint.envelopes.map((envelope) => ({ ...envelope, slots: {} })),
      };

      const healed = new TaskEntityCache();
      healed.importCheckpoint(stripped);
      expect(healed.materialize(hashKey(key))).not.toBeNull();
      expect(titleAt(healed, hashKey(key))).toBe(task.title);

      const orphaned = new TaskEntityCache();
      orphaned.importCheckpoint({ ...stripped, entities: [] });
      expect(orphaned.hasEnvelope(hashKey(key))).toBe(false);
      expect(orphaned.materialize(hashKey(key))).toBeUndefined();
    });

    it("refetches a snapshot read of a tombstoned task once the cache attaches", async () => {
      const cache = new TaskEntityCache();
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const task = entity("t-1", { version: 3 });
      const key = snapshotKey(task);
      cache.hydrateEntity(task.id, null, 3);
      client.setQueryData(key, snapshot(task));
      // Seed-time hydration: no query client is attached yet.
      cache.hydrateQuery(key, snapshot(task));
      expect(cache.materialize(hashKey(key))).toBeUndefined();
      await Promise.resolve();
      expect(client.getQueryState(key)?.isInvalidated).toBe(false);

      const stop = cache.attach(client);
      expect(client.getQueryState(key)?.isInvalidated).toBe(true);
      stop();
    });

    it("serves a snapshot whose task does not parse as an entity raw", () => {
      const cache = new TaskEntityCache();
      const raw = { viewVersion: 1, task: { id: "t-1", title: "skewed" } };
      cache.hydrate("snapshot", "snapshot", { taskId: "t-1" }, raw);
      expect(cache.materialize("snapshot")).toBe(raw);
    });
  });

  it("hydrates each endpoint without letting stale or equal-version HTTP responses win", () => {
    const cache = new TaskEntityCache();
    const current = entity("t-1", { title: "current", version: 8 });
    cache.hydrate("list", "list", {}, [current]);
    cache.hydrate(
      "search",
      "search",
      {},
      {
        backlog: [{ ...current, title: "conflict", version: 8, snippet: "kept" }],
        archive: [],
      },
    );
    cache.hydrate("other-list", "list", {}, [{ ...current, title: "stale", version: 7 }]);
    expect(cache.get(current.id)?.title).toBe("current");
    const search = cache.materialize("search");
    expect(search).toMatchObject({ backlog: [{ title: "current", snippet: "kept" }] });
  });

  it("places a slot-waiting child discovered by HTTP references into matching sidebar lists", () => {
    const cache = new TaskEntityCache();
    const goal = entity("goal", { kind: "goal", number: 1 });
    const child = entity("Q", {
      number: 2,
      goalTaskId: goal.id,
      relatedTaskId: goal.id,
      phase: "plan",
      agentWorking: false,
      agentSlotWaiting: true,
      version: 4,
    });
    const input = { projectId: goal.projectId, kinds: ["regular", "goal"] };
    cache.hydrate("sidebar", "list", input, [goal]);
    cache.hydrate("other-project", "list", { ...input, projectId: "other" }, []);
    cache.hydrate("goals-only", "list", { ...input, kinds: ["goal"] }, [goal]);
    cache.materialize("sidebar");

    // The goal's HTTP child slice can finish before the creation-frame heal.
    cache.retainEntities("goal-panel", [child]);
    cache.hydrateEntity(child.id, child);
    expect(cache.materialize("sidebar")).toEqual([child, goal]);
    expect(cache.materialize("other-project")).toEqual([]);
    expect(cache.materialize("goals-only")).toEqual([goal]);

    expect(cache.applyFrame(frame(child, { entity: { agentSlotWaiting: false } }))).toBe("applied");
    expect(cache.materialize("sidebar")).toEqual([
      { ...child, agentSlotWaiting: false, version: 5 },
      goal,
    ]);
    cache.releaseEntities("goal-panel");
    expect(cache.get(child.id)?.version).toBe(5);
  });

  it("lets the server decide Tasks Done membership for a closing child with a parent", () => {
    const cache = new TaskEntityCache();
    const queryClient = new QueryClient();
    const child = entity("collab-child", { parentTaskId: "foreign-parent", phase: "execute" });
    const input = { projectId: child.projectId };
    const tasksDoneKey = getQueryKey(
      trpc.task.listDone,
      { ...input, tasksPaneOnly: true },
      "query",
    );
    queryClient.setQueryData(tasksDoneKey, []);
    cache.hydrate("live", "list", input, [child]);
    cache.hydrate("unscoped-done", "done", input, []);
    const detach = cache.attach(queryClient);
    const invalidate = vi
      .spyOn(queryClient, "invalidateQueries")
      .mockImplementation(() => Promise.resolve());
    try {
      expect(
        cache.applyFrame(
          frame(child, {
            entity: {
              phase: "closed",
              outcome: "success",
              closure: { outcome: "success", cause: "user" },
              finishedAt: new Date(),
            },
          }),
        ),
      ).toBe("applied");
      // Whether the child's tree is drawn in another project is the server's
      // call: the Tasks archive refetches instead of installing it.
      expect(cache.materialize(hashKey(tasksDoneKey))).toEqual([]);
      expect(invalidate).toHaveBeenCalledWith({ queryKey: tasksDoneKey, exact: true });
      expect(cache.materialize("unscoped-done")).toMatchObject([{ id: child.id }]);
    } finally {
      detach();
      queryClient.clear();
    }
  });

  it("retains referenced entities for frames and collects them after release", () => {
    const cache = new TaskEntityCache();
    const child = entity("goal-child", { version: 4 });

    cache.retainEntities("goal-panel", [child]);
    expect(cache.get(child.id)).toEqual(child);
    const retained = cache.materialize("references:goal-panel");
    expect(cache.materialize("references:goal-panel")).toBe(retained);
    expect(
      cache.applyFrame(
        frame(child, {
          fromVersion: 4,
          toVersion: 6,
          entity: { title: "updated child" },
        }),
      ),
    ).toBe("applied");
    expect(cache.get(child.id)).toMatchObject({ title: "updated child", version: 6 });
    expect(cache.materialize("references:goal-panel")).not.toBe(retained);

    cache.releaseEntities("goal-panel");
    expect(cache.get(child.id)).toBeUndefined();
    expect(cache.entityCount()).toBe(0);
    expect(cache.materialize("references:goal-panel")).toBeUndefined();
  });

  it("keeps a materialized envelope referentially stable until the entity changes", () => {
    const cache = new TaskEntityCache();
    const task = entity("t-1");
    cache.hydrate("list", "list", { projectId: task.projectId }, [task]);

    const first = cache.materialize("list");
    expect(cache.materialize("list")).toBe(first);

    cache.apply(task.id, { title: "changed", version: 2 });
    const changed = cache.materialize("list");
    expect(changed).not.toBe(first);
    expect(cache.materialize("list")).toBe(changed);
  });

  it("keeps list values when another task's snapshot is hydrated", () => {
    const cache = new TaskEntityCache();
    const listed = entity("t-1", { version: 3 });
    const done = entity("t-2", { version: 4 });
    const warmed = entity("t-3", { version: 5 });
    cache.hydrate("list", "list", { projectId: "p-1" }, [listed, warmed]);
    cache.hydrate("done", "done", { projectId: "p-1" }, [done]);
    const list = cache.materialize("list");
    const doneList = cache.materialize("done");

    cache.hydrate("snapshot", "snapshot", {}, snapshot(warmed));
    expect(cache.materialize("list")).toBe(list);
    expect(cache.materialize("done")).toBe(doneList);
    // An equal-version entity read installs nothing new either.
    cache.hydrateEntity(warmed.id, entity(warmed.id, { version: 5 }));
    expect(cache.materialize("list")).toBe(list);
  });

  it("keeps a list's array when it is refilled with equal rows", () => {
    const cache = new TaskEntityCache();
    const tasks = [entity("t-1"), entity("t-2")];
    cache.hydrate("list", "list", { projectId: "p-1" }, tasks);
    const first = cache.materialize("list");

    cache.hydrate("list", "list", { projectId: "p-1" }, [...tasks]);
    expect(cache.materialize("list")).toBe(first);
  });

  it("keeps a search's unchanged task arrays when another result group changes", () => {
    const cache = new TaskEntityCache();
    const task = entity("t-1");
    const row = () => ({ ...task, snippet: "match", projectName: "web" });
    cache.hydrate(
      "search",
      "search",
      { query: "task" },
      { backlog: [row()], archive: [], documents: [] },
    );
    const first = cache.materialize("search") as {
      backlog: readonly TaskCacheRecord[];
      archive: readonly TaskCacheRecord[];
    };

    cache.hydrate(
      "search",
      "search",
      { query: "task" },
      {
        backlog: [row()],
        archive: [],
        documents: [{ id: "d-1" }],
      },
    );
    const next = cache.materialize("search") as typeof first & {
      documents: readonly TaskCacheRecord[];
    };
    expect(next).not.toBe(first);
    expect(next.documents).toHaveLength(1);
    expect(next.backlog).toBe(first.backlog);
    expect(next.archive).toBe(first.archive);
  });

  it("replaces only the changed task's row", () => {
    const cache = new TaskEntityCache();
    const one = entity("t-1");
    const two = entity("t-2");
    cache.hydrate("list", "list", { projectId: "p-1" }, [one, two]);
    const [rowOne, rowTwo] = cache.materialize("list") as readonly TaskEntity[];

    cache.apply(two.id, { title: "changed", version: 2 });
    const changed = cache.materialize("list") as readonly TaskEntity[];
    expect(changed[0]).toBe(rowOne);
    expect(changed[1]).not.toBe(rowTwo);
    expect(changed[1]?.title).toBe("changed");
  });

  it("reads a missing envelope apart from a snapshot miss and a server null", () => {
    const cache = new TaskEntityCache();
    const task = entity("t-1");
    expect(readNormalizedEnvelope(cache, "snapshot")).toBe(NO_ENVELOPE);

    cache.hydrate("list", "list", { projectId: "p-1" }, [task]);
    cache.hydrate("snapshot", "snapshot", {}, snapshot(task));
    expect(readNormalizedEnvelope(cache, "list")).toBe(cache.materialize("list"));
    cache.apply(task.id, null);
    expect(readNormalizedEnvelope(cache, "snapshot")).toBeUndefined();

    cache.hydrate("outside", "snapshot", {}, null);
    expect(readNormalizedEnvelope(cache, "outside")).toBeNull();
  });

  it("applies a change only against its exact predecessor without requiring adjacent versions", () => {
    const cache = new TaskEntityCache();
    const task = entity("t-1", { version: 5 });
    cache.hydrate("list", "list", { projectId: task.projectId }, [task]);
    cache.hydrate("snapshot", "snapshot", {}, snapshot(task));

    expect(
      cache.applyFrame(
        frame(task, { fromVersion: 5, toVersion: 9, entity: { title: "version jump" } }),
      ),
    ).toBe("applied");
    expect(cache.get(task.id)).toMatchObject({ title: "version jump", version: 9 });

    expect(
      cache.applyFrame(
        frame(task, { fromVersion: 5, toVersion: 10, entity: { title: "missed predecessor" } }),
      ),
    ).toBe("mismatch");
    // The entity a frame cannot be applied to stays readable: the heal replaces
    // it, and until then every view reading through this cache keeps rendering.
    expect(cache.get(task.id)).toMatchObject({ title: "version jump", version: 9 });
    expect(titleAt(cache, "list")).toBe("version jump");
    expect(titleAt(cache, "snapshot")).toBe("version jump");

    cache.hydrateEntity(task.id, entity(task.id, { title: "healed", version: 10 }));
    expect(titleAt(cache, "list")).toBe("healed");
    expect(titleAt(cache, "snapshot")).toBe("healed");
  });

  it("advances action-only frames and retains a deletion tombstone", () => {
    const cache = new TaskEntityCache();
    const task = entity("t-1", { version: 4 });
    cache.hydrate("list", "list", { projectId: task.projectId }, [task]);

    expect(
      cache.applyFrame(
        frame(task, {
          fromVersion: 4,
          toVersion: 7,
          entity: {},
          actions: ["task.actions"],
        }),
      ),
    ).toBe("applied");
    expect(cache.get(task.id)?.version).toBe(7);

    const deletion = frame(task, { fromVersion: 7, toVersion: 8, entity: null });
    expect(cache.applyFrame(deletion)).toBe("applied");
    expect(cache.get(task.id)).toBeUndefined();
    expect(cache.materialize("list")).toEqual([]);
    expect(cache.applyFrame(deletion)).toBe("ignored");
  });

  it("uses the resident version to suppress frame races and requests one ahead-slice heal", () => {
    const queryClient = new QueryClient();
    const cache = new TaskEntityCache();
    const task = entity("t-1", { version: 4 });
    const snapshotKey = getQueryKey(
      trpc.task.snapshot,
      { projectId: task.projectId, taskId: task.id },
      "query",
    );
    queryClient.setQueryData(snapshotKey, snapshot(task));
    const detach = cache.attach(queryClient);

    let finishHeal: (() => void) | undefined;
    const invalidate = vi.spyOn(queryClient, "invalidateQueries").mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finishHeal = resolve;
        }),
    );
    const input = { projectId: task.projectId, taskId: task.id };
    const actionsKey = getQueryKey(trpc.task.actions, input, "query");
    const validationKey = getQueryKey(trpc.task.validationSlice, input, "query");

    try {
      expect(
        cache.applyFrame(
          frame(task, {
            fromVersion: 4,
            toVersion: 5,
            entity: {},
            actions: ["task.actions"],
          }),
        ),
      ).toBe("applied");

      // Slice responses can beat React's snapshot render. They compare with
      // the cache's version 5, not the rendered version 4, so no heal fires.
      queryClient.setQueryData(actionsKey, { viewVersion: 5, availableActions: [] });
      queryClient.setQueryData(validationKey, { viewVersion: 5 });
      expect(invalidate).not.toHaveBeenCalled();

      queryClient.setQueryData(actionsKey, { viewVersion: 6, availableActions: [] });
      queryClient.setQueryData(validationKey, { viewVersion: 6 });
      expect(invalidate).toHaveBeenCalledOnce();
      const snapshotQuery = queryClient.getQueryCache().find({ queryKey: snapshotKey });
      const [filters] = invalidate.mock.calls[0] ?? [];
      const predicate = filters?.predicate;
      expect(snapshotQuery && predicate?.(snapshotQuery)).toBe(true);
    } finally {
      finishHeal?.();
      detach();
      queryClient.clear();
    }
  });

  it("handles deletion, list membership, ordering and archive ambiguity", () => {
    const cache = new TaskEntityCache();
    const one = entity("t-1", { number: 1, relatedTaskId: "t-3" });
    const three = entity("t-3", { number: 3 });
    cache.hydrate("list", "list", { projectId: "p-1" }, [three, one]);
    cache.apply(three.id, {
      phase: "closed",
      outcome: "success",
      closure: { outcome: "success", cause: "user" },
      finishedAt: new Date(),
      version: 6,
    });
    expect((cache.materialize("list") as TaskEntity[]).map((row) => row.id)).toEqual([
      "t-3",
      "t-1",
    ]);
    cache.apply(one.id, { relatedTaskId: null, version: 7 });
    expect((cache.materialize("list") as TaskEntity[]).map((row) => row.id)).toEqual(["t-1"]);
    cache.apply(one.id, null);
    expect(cache.materialize("list")).toEqual([]);
  });

  it("moves a failed task out of and back into the list when its archive flag changes", () => {
    const cache = new TaskEntityCache();
    const task = entity("failed", {
      phase: "closed",
      outcome: "error",
      closure: { outcome: "error", cause: "runtime" },
      finishedAt: new Date(),
      version: 1,
    });
    const input = { projectId: task.projectId, kinds: ["regular"] };
    cache.hydrate("list", "list", input, [task]);
    cache.hydrate("detail", "snapshot", {}, snapshot(task));

    cache.apply(task.id, { errorArchived: true, version: 2 });
    expect(cache.materialize("list")).toEqual([]);
    expect(cache.get(task.id)?.errorArchived).toBe(true);

    cache.apply(task.id, { errorArchived: false, version: 3 });
    expect((cache.materialize("list") as TaskEntity[]).map((row) => row.id)).toEqual([task.id]);
    expect(cache.get(task.id)?.errorArchived).toBe(false);
  });

  it("keeps goal children and non-user sources out of the User archive as they close", () => {
    const cache = new TaskEntityCache();
    const plain = entity("plain", { number: 3 });
    const goalChild = entity("goal-child", { number: 2, goalTaskId: "goal" });
    const scheduled = entity("scheduled", { number: 1, source: "schedule" });
    const input = { projectId: plain.projectId, kinds: ["regular"] };
    cache.hydrate("live", "list", { projectId: plain.projectId }, [plain, goalChild, scheduled]);
    cache.hydrate("tasks-done", "done", { ...input, tasksPaneOnly: true }, []);
    cache.hydrate("all-done", "done", input, []);

    // One finish time for all three, so the done order falls back to number.
    const finishedAt = new Date();
    for (const [task, version] of [
      [plain, 2],
      [goalChild, 3],
      [scheduled, 4],
    ] as const) {
      cache.apply(task.id, {
        phase: "closed",
        outcome: "success",
        closure: { outcome: "success", cause: "user" },
        finishedAt,
        version,
      });
    }

    expect((cache.materialize("tasks-done") as TaskEntity[]).map((row) => row.id)).toEqual([
      "plain",
    ]);
    expect((cache.materialize("all-done") as TaskEntity[]).map((row) => row.id)).toEqual([
      "plain",
      "goal-child",
      "scheduled",
    ]);
  });

  describe("done envelope order", () => {
    const at = (minute: number) => new Date(`2026-09-07T12:${String(minute).padStart(2, "0")}:00Z`);
    const closed = (id: string, number: number, finishedAt: Date, version = 1): TaskEntity =>
      entity(id, {
        number,
        phase: "closed",
        outcome: "success",
        closure: { outcome: "success", cause: "user" },
        finishedAt,
        version,
      });
    const doneIds = (cache: TaskEntityCache): string[] =>
      (cache.materialize("done") as TaskEntity[]).map((row) => row.id);
    const input = { projectId: "p-1", kinds: ["regular"] };

    it("puts a task closed by a live frame ahead of an older-numbered but earlier finish", () => {
      const cache = new TaskEntityCache();
      const early = entity("early", { number: 1 });
      cache.hydrate("live", "list", { projectId: "p-1" }, [early]);
      cache.hydrate("done", "done", input, [closed("late-number", 2, at(1))]);

      cache.apply(early.id, {
        phase: "closed",
        outcome: "success",
        closure: { outcome: "success", cause: "user" },
        finishedAt: at(5),
        version: 2,
      });

      expect(doneIds(cache)).toEqual(["early", "late-number"]);
    });

    it("re-sorts when another query's HTTP read installs a newer finishedAt", () => {
      const cache = new TaskEntityCache();
      cache.hydrate("done", "done", input, [closed("b", 2, at(2)), closed("a", 1, at(1))]);
      expect(doneIds(cache)).toEqual(["b", "a"]);

      // A was followed up and finished again; the snapshot read lands first.
      cache.hydrate("detail", "snapshot", {}, snapshot(closed("a", 1, at(9), 3)));

      expect(doneIds(cache)).toEqual(["a", "b"]);
    });

    it("keeps resident finish times over a stale listDone slot order", () => {
      const cache = new TaskEntityCache();
      cache.hydrate("detail", "snapshot", {}, snapshot(closed("a", 1, at(9), 3)));

      cache.hydrate("done", "done", input, [closed("b", 2, at(2)), closed("a", 1, at(1))]);

      expect(doneIds(cache)).toEqual(["a", "b"]);
    });
  });

  it("preserves search metadata and releases orphaned entities on React Query GC", () => {
    const cache = new TaskEntityCache();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const key = getQueryKey(
      trpc.search.everything,
      { query: "task", groups: ["backlog"], projectId: "p-1" },
      "query",
    );
    const stop = cache.attach(client);
    client.setQueryData(key, {
      backlog: [{ ...entity("t-1"), snippet: "<b>task</b>", projectName: "web" }],
      archive: [],
    });
    cache.apply("t-1", { title: "changed", version: 2 });
    expect(cache.materialize(JSON.stringify(key))).toBeUndefined();
    const materialized = cache.materialize(hashKey(key));
    expect(materialized).toMatchObject({
      backlog: [{ title: "changed", snippet: "<b>task</b>", projectName: "web" }],
    });
    client.removeQueries({ queryKey: key, exact: true });
    expect(cache.entityCount()).toBe(0);
    stop();
  });

  it("invalidates the exact list when a reference changes archived membership", async () => {
    const cache = new TaskEntityCache();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const key = getQueryKey(trpc.task.list, { projectId: "p-1" }, "query");
    const parent = entity("parent", {
      number: 1,
      phase: "closed",
      outcome: "success",
      closure: { outcome: "success", cause: "user" },
      finishedAt: new Date(),
    });
    const child = entity("child", { number: 2, relatedTaskId: parent.id });
    const stop = cache.attach(client);
    client.setQueryData(key, [child, parent]);
    cache.apply(child.id, { relatedTaskId: null, version: 2 });

    expect((cache.materialize(hashKey(key)) as TaskEntity[]).map((row) => row.id)).toEqual([
      child.id,
    ]);
    await viWaitForInvalidation(client, key);
    stop();
  });

  it("decides a cold archived task locally under the sidebar list input", async () => {
    const cache = new TaskEntityCache();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const kinds = ["regular", "goal", "collab"] as const;
    const sidebar = (projectId: string) =>
      getQueryKey(
        trpc.task.list,
        { projectId, includeArchived: false, kinds: [...kinds] },
        "query",
      );
    const own = sidebar("p-1");
    const other = sidebar("p-2");
    const stop = cache.attach(client);
    client.setQueryData(own, [entity("live", { number: 1 })]);
    client.setQueryData(other, [entity("elsewhere", { projectId: "p-2", number: 1 })]);

    const archived = entity("archived", {
      number: 2,
      version: 7,
      phase: "closed",
      outcome: "success",
      closure: { outcome: "success", cause: "user" },
      finishedAt: new Date(),
    });
    cache.hydrateEntity(archived.id, archived);
    await Promise.resolve();

    expect(client.getQueryState(own)?.isInvalidated).toBe(false);
    expect(client.getQueryState(other)?.isInvalidated).toBe(false);
    expect(cache.get(archived.id)).toBeUndefined();
    stop();
  });

  it("never invalidates another project's list for a cold entity", async () => {
    const cache = new TaskEntityCache();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const own = getQueryKey(trpc.task.list, { projectId: "p-1" }, "query");
    const other = getQueryKey(trpc.task.list, { projectId: "p-2" }, "query");
    const stop = cache.attach(client);
    client.setQueryData(own, [entity("live", { number: 1 })]);
    client.setQueryData(other, [entity("elsewhere", { projectId: "p-2", number: 1 })]);

    // A live child of an unknown parent: only its own project's list may need
    // the server to place the parent.
    cache.hydrateEntity("child", entity("child", { number: 2, relatedTaskId: "unknown" }));
    await Promise.resolve();

    expect(client.getQueryState(own)?.isInvalidated).toBe(true);
    expect(client.getQueryState(other)?.isInvalidated).toBe(false);
    stop();
  });

  it("remembers the version of a collected entity so its repeated frame is superseded", () => {
    const cache = new TaskEntityCache();
    const outside = entity("outside", { version: 5 });
    cache.hydrateEntity(outside.id, outside);

    expect(cache.get(outside.id)).toBeUndefined();
    expect(cache.effectiveVersion(outside.id)).toBe(5);
    expect(cache.applyFrame(frame(outside, { fromVersion: null, toVersion: 5 }))).toBe(
      "superseded",
    );
    expect(cache.applyFrame(frame(outside, { fromVersion: 5, toVersion: 6 }))).toBe("mismatch");

    cache.hydrateEntity(outside.id, { ...outside, version: 6 });
    expect(cache.effectiveVersion(outside.id)).toBe(6);
  });

  it("refetches a list that answers below a released version instead of resurrecting it", async () => {
    const cache = new TaskEntityCache();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const key = getQueryKey(trpc.task.list, { projectId: "p-1" }, "query");
    const stop = cache.attach(client);
    const live = entity("t", { number: 1, version: 9 });
    const archived = {
      ...live,
      version: 10,
      phase: "closed" as const,
      outcome: "success" as const,
      closure: { outcome: "success" as const, cause: "user" as const },
      finishedAt: new Date(),
    };

    // A heal lands version 10 before the list read that started at 9.
    cache.hydrateEntity(archived.id, archived);
    expect(cache.effectiveVersion(live.id)).toBe(10);
    client.setQueryData(key, [live]);

    expect(cache.get(live.id)).toBeUndefined();
    expect(cache.effectiveVersion(live.id)).toBe(10);
    expect(cache.materialize(hashKey(key))).toEqual([]);
    expect(cache.apply(live.id, live)).toBe("ignored");
    cache.hydrateEntity(live.id, live);
    expect(cache.effectiveVersion(live.id)).toBe(10);
    await viWaitForInvalidation(client, key);

    client.setQueryData(key, [archived]);
    expect(cache.get(live.id)?.version).toBe(10);
    stop();
  });
});

async function viWaitForInvalidation(client: QueryClient, key: QueryKey) {
  await Promise.resolve();
  expect(client.getQueryState(key)?.isInvalidated).toBe(true);
}

describe("taskEntityFromSnapshot", () => {
  it("keeps the chat cursor in the snapshot envelope", () => {
    const task = entity("t-1");
    const envelope = { ...snapshot(task), latestEventId: "01CURSOR" };
    expect(taskEntityFromSnapshot(envelope)).toMatchObject({ id: task.id, title: task.title });
    const cache = new TaskEntityCache();
    cache.hydrate("snapshot", "snapshot", {}, envelope);
    expect(cache.materialize("snapshot")).toMatchObject({ latestEventId: "01CURSOR" });
  });
});

describe("task route lookup", () => {
  it("finds a resident task by project and number and forgets it once released", () => {
    const cache = new TaskEntityCache();
    const seven = entity("task-7", { projectId: "p-1", number: 7 });
    const otherProject = entity("task-x", { projectId: "p-2", number: 7 });
    cache.hydrate("list", "list", { projectId: "p-1" }, [seven, otherProject]);
    expect(cache.findTaskId("p-1", 7)).toBe("task-7");
    expect(cache.findTaskId("p-2", 7)).toBe("task-x");
    expect(cache.findTaskId("p-1", 8)).toBeUndefined();
    cache.release("list");
    expect(cache.findTaskId("p-1", 7)).toBeUndefined();
  });
});

describe("source-filtered archive membership", () => {
  it("moves a closing task only into its source and preserves source on snapshots", () => {
    const cache = new TaskEntityCache();
    const task = entity("hook", { source: "webhook", loopId: "loop-1" });
    cache.hydrate("live", "list", { projectId: task.projectId }, [task]);
    for (const source of ["user", "webhook"] as const) {
      cache.hydrate(source, "done", { projectId: task.projectId, source }, []);
    }
    cache.apply(task.id, {
      phase: "closed",
      outcome: "success",
      closure: { outcome: "success", cause: "user" },
      finishedAt: new Date(),
      version: 2,
    });
    expect((cache.materialize("webhook") as TaskEntity[]).map((row) => row.source)).toEqual([
      "webhook",
    ]);
    expect(cache.materialize("user")).toEqual([]);
    expect(taskEntityFromSnapshot(snapshot(task))).toMatchObject({
      source: "webhook",
      loopId: "loop-1",
    });
    cache.apply(task.id, { loopId: "loop-2", version: 3 });
    expect((cache.materialize("webhook") as TaskEntity[])[0]?.loopId).toBe("loop-2");
    cache.apply(task.id, { source: "user", version: 4 });
    expect(cache.materialize("webhook")).toEqual([]);
    expect((cache.materialize("user") as TaskEntity[]).map((row) => row.id)).toEqual([task.id]);
  });
});
