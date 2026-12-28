import { getRequestActivity } from "@/lib/request-activity";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryObserver, onlineManager } from "@tanstack/react-query";
import { TaskEntityCache } from "@/lib/task-entity-cache";
import {
  getTaskSliceFreshness,
  taskDetailQueryKey,
  type TaskSliceFreshnessController,
} from "@/lib/task-slice-freshness";
import { resetClientCacheGeneration } from "@/lib/client-cache/generation";
import {
  SLICE_INVALIDATION_DEBOUNCE_MS,
  getTaskSliceInvalidationCoalescer,
  sliceTargetKey,
} from "@/lib/task-slice-invalidation-coalescer";
import { healTaskEntity, reconcileTaskEntityFrame } from "@/lib/task-entity-frame-reconcile";
import {
  TASK_DETAIL_QUERY_PATHS,
  RESOURCE_JOINED_TASK_SLICE_PATHS,
  type TaskDetailQueryPath,
} from "@/lib/client-cache/policy";
import { taskEntityFixture as entity, taskSnapshotEnvelope } from "../helpers/task-entity";

const scope = { projectId: "p-1", taskId: "task" };
const listKey = [["task", "list"], { input: { projectId: "p-1" }, type: "query" }];
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
/** Fakes the clock the refetch coalescer runs on; `flush` stays real. */
const fakeClock = () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
};
const advance = async (ms: number) => {
  await vi.advanceTimersByTimeAsync(ms);
  await flush();
};
let client: QueryClient;
let cache: TaskEntityCache;
let controller: TaskSliceFreshnessController;
let cleanups: (() => void)[];
const fetchEntity = vi.fn((): Promise<ReturnType<typeof entity> | null> =>
  Promise.resolve(entity("task")),
);
const data = (path: TaskDetailQueryPath, version: number) =>
  path === "task.snapshot"
    ? taskSnapshotEnvelope(entity("task", { version }))
    : { viewVersion: version };
function mount(path: TaskDetailQueryPath, cachedVersion = 1, fetchedVersion = cachedVersion) {
  const queryKey = taskDetailQueryKey(scope, path);
  client.setQueryData(queryKey, data(path, cachedVersion));
  const queryFn = vi.fn(() => Promise.resolve(data(path, fetchedVersion)));
  cleanups.push(
    new QueryObserver(client, { queryKey, queryFn, staleTime: Infinity }).subscribe(vi.fn()),
  );
  controller.watch(scope, [path]);
  return queryFn;
}
beforeEach(() => {
  resetClientCacheGeneration();
  fetchEntity.mockClear();
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  cache = new TaskEntityCache();
  client.setQueryData(listKey, [entity("task")]);
  cleanups = [cache.attach(client)];
  vi.stubGlobal("window", {});
  controller = getTaskSliceFreshness(client, cache, { fetchEntity });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  controller.stop();
  getTaskSliceInvalidationCoalescer(client).stop();
  for (const stop of cleanups.reverse()) stop();
  client.clear();
});

describe("task slice freshness", () => {
  it("refetches snapshot, actions and resource joins once while equal-version task-owned slices stay cached", async () => {
    const queries = TASK_DETAIL_QUERY_PATHS.map((path) => ({ path, fetch: mount(path) }));
    expect(controller.isEntityConfirmed(scope)).toBe(false);
    controller.confirmProject(scope.projectId);
    await flush();
    const background = new Set<TaskDetailQueryPath>([
      "task.snapshot",
      "task.actions",
      ...RESOURCE_JOINED_TASK_SLICE_PATHS,
    ]);
    for (const { path, fetch } of queries) {
      expect(fetch.mock.calls.length, path).toBe(background.has(path) ? 1 : 0);
      expect(controller.isConfirmed(scope, path), path).toBe(true);
    }
    expect(fetchEntity).not.toHaveBeenCalled();
    await flush();
    for (const { path, fetch } of queries)
      expect(fetch.mock.calls.length, path).toBe(background.has(path) ? 1 : 0);
  });

  it("fetches each cold query once without scheduling a second boot refetch", async () => {
    const calls = TASK_DETAIL_QUERY_PATHS.map((path) => {
      const queryFn = vi.fn(() => Promise.resolve(data(path, 1)));
      cleanups.push(
        new QueryObserver(client, { queryKey: taskDetailQueryKey(scope, path), queryFn }).subscribe(
          vi.fn(),
        ),
      );
      controller.watch(scope, [path]);
      return { path, queryFn };
    });
    await flush();
    await flush();
    for (const { path, queryFn } of calls) {
      expect(queryFn.mock.calls.length, path).toBe(1);
      expect(controller.isConfirmed(scope, path), path).toBe(true);
    }
  });

  it("confirms an unlisted task once and reuses equal-version task-owned data", async () => {
    client.removeQueries({ queryKey: listKey, exact: true });
    const plan = mount("task.planSlice");
    await flush();
    await flush();
    expect(fetchEntity).toHaveBeenCalledTimes(1);
    expect(controller.isEntityConfirmed(scope)).toBe(true);
    expect(controller.isConfirmed(scope, "task.planSlice")).toBe(true);
    expect(plan).not.toHaveBeenCalled();
  });

  it("shares one controller and one refetch across chat, sidebar and result observers", async () => {
    const fetch = mount("task.resultSlice");
    const queryKey = taskDetailQueryKey(scope, "task.resultSlice");
    for (let index = 0; index < 2; index++)
      cleanups.push(
        new QueryObserver(client, { queryKey, queryFn: fetch, staleTime: Infinity }).subscribe(
          vi.fn(),
        ),
      );
    const other = getTaskSliceFreshness(client, cache, { fetchEntity });
    expect(other).toBe(controller);
    other.watch(scope, ["task.resultSlice"]);
    controller.watch(scope, ["task.resultSlice"]);
    await flush();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("revokes cached v1 plans at once and refetches them after the window when boot list reconciliation installs v2", async () => {
    fakeClock();
    const plan = mount("task.planSlice", 1, 2);
    const snapshot = mount("task.snapshot");
    await flush();
    expect(snapshot).toHaveBeenCalledTimes(1);
    expect(controller.isEntityConfirmed(scope)).toBe(true);
    expect(controller.isConfirmed(scope, "task.planSlice")).toBe(true);
    expect(plan).not.toHaveBeenCalled();
    cache.hydrateQuery(listKey, [entity("task", { version: 2 })]);
    controller.confirmProject(scope.projectId);
    expect(controller.isConfirmed(scope, "task.planSlice")).toBe(false);
    await flush();
    expect(plan).not.toHaveBeenCalled();
    await advance(SLICE_INVALIDATION_DEBOUNCE_MS);
    expect(plan).toHaveBeenCalledTimes(1);
    expect(client.getQueryData(taskDetailQueryKey(scope, "task.planSlice"))).toEqual({
      viewVersion: 2,
    });
    expect(controller.isConfirmed(scope, "task.planSlice")).toBe(true);
  });

  it("keeps the entity-materialized snapshot confirmed through an entity advance without a frame", async () => {
    fakeClock();
    const plan = mount("task.planSlice", 1, 2);
    const snapshot = mount("task.snapshot");
    await flush();
    expect(snapshot).toHaveBeenCalledTimes(1);
    cache.hydrateQuery(listKey, [entity("task", { version: 2 })]);
    controller.confirmProject(scope.projectId);
    await flush();
    await advance(SLICE_INVALIDATION_DEBOUNCE_MS);
    expect(plan).toHaveBeenCalledTimes(1);
    expect(snapshot).toHaveBeenCalledTimes(1);
    expect(controller.isConfirmed(scope, "task.snapshot")).toBe(true);
    expect(controller.isConfirmed(scope, "task.planSlice")).toBe(true);
  });

  it("reads a slice once for a heal and the version advance that heal installs", async () => {
    fakeClock();
    const coalescer = getTaskSliceInvalidationCoalescer(client);
    {
      const queryKey = taskDetailQueryKey(scope, "task.planSlice");
      client.setQueryData(queryKey, data("task.planSlice", 1));
      let release: (() => void) | undefined;
      const plan = vi.fn(
        () =>
          new Promise<{ viewVersion: number }>((resolve) => {
            release = () => {
              resolve({ viewVersion: 3 });
            };
          }),
      );
      cleanups.push(
        new QueryObserver(client, { queryKey, queryFn: plan, staleTime: Infinity }).subscribe(
          vi.fn(),
        ),
      );
      controller.watch(scope, ["task.planSlice"]);
      controller.confirmTask(scope);
      await flush();
      expect(plan).not.toHaveBeenCalled();
      const invalidations = vi.fn((options: object) =>
        client.invalidateQueries({ queryKey }, options),
      );
      const heal = reconcileTaskEntityFrame(
        {
          cache,
          fetchEntity: () => Promise.resolve(entity("task", { version: 3 })),
          confirmEntity: (target) => {
            controller.confirmTask(target);
          },
          invalidateActions: () => undefined,
          invalidateSlice: (_scope, slice) =>
            slice === "plans"
              ? coalescer.enqueue({
                  key: sliceTargetKey("task.planSlice", scope),
                  queryKey,
                  invalidate: invalidations,
                })
              : undefined,
          invalidateChildren: () => undefined,
          invalidateDoneReads: () => undefined,
        },
        {
          type: "TaskEntityChanged",
          ...scope,
          fromVersion: 2,
          toVersion: 3,
          entity: {},
          lazySlices: ["plans"],
          actions: [],
        },
      );
      await heal;
      await advance(SLICE_INVALIDATION_DEBOUNCE_MS);
      expect(plan).toHaveBeenCalledTimes(1);
      release?.();
      await advance(1000);
      expect(plan).toHaveBeenCalledTimes(1);
      expect(controller.isConfirmed(scope, "task.planSlice")).toBe(true);
    }
  });

  /** A mounted plan slice whose reads the test answers one by one. */
  function heldPlan() {
    const opens: ((version: number) => void)[] = [];
    const read = vi.fn(
      () =>
        new Promise<{ viewVersion: number }>((resolve) => {
          opens.push((viewVersion) => {
            resolve({ viewVersion });
          });
        }),
    );
    cleanups.push(
      new QueryObserver(client, {
        queryKey: taskDetailQueryKey(scope, "task.planSlice"),
        queryFn: read,
        staleTime: Infinity,
      }).subscribe(vi.fn()),
    );
    controller.watch(scope, ["task.planSlice"]);
    const answer = async (version: number) => {
      opens.shift()?.(version);
      await flush();
    };
    return { read, answer };
  }
  const moveCard = (version: number) => {
    cache.hydrateEntity(scope.taskId, entity("task", { version }));
  };

  it("sends one follow-up for several card updates during one read", async () => {
    fakeClock();
    const plan = heldPlan();
    await advance(0);
    controller.confirmTask(scope);
    await plan.answer(1);
    moveCard(2);
    await advance(SLICE_INVALIDATION_DEBOUNCE_MS);
    expect(plan.read).toHaveBeenCalledTimes(2);
    for (const version of [3, 4, 5]) {
      moveCard(version);
      await advance(100);
    }
    await advance(200);
    expect(plan.read).toHaveBeenCalledTimes(2);
    await plan.answer(2);
    expect(plan.read).toHaveBeenCalledTimes(3);
    await plan.answer(5);
    await advance(6000);
    expect(plan.read).toHaveBeenCalledTimes(3);
    expect(controller.isConfirmed(scope, "task.planSlice")).toBe(true);
  });

  it("spaces the retries of a slow cold read that keeps returning behind, three at most", async () => {
    fakeClock();
    cache.hydrateQuery(listKey, [entity("task", { version: 5 })]);
    const plan = heldPlan();
    controller.confirmTask(scope);
    for (let reads = 1; reads <= 4; reads += 1) {
      expect(plan.read).toHaveBeenCalledTimes(reads);
      await advance(1000);
      await plan.answer(1);
      await advance(1049);
      expect(plan.read).toHaveBeenCalledTimes(reads);
      await advance(1);
    }
    expect(plan.read).toHaveBeenCalledTimes(4);
  });

  it("retries a fast cold read that returns behind without waiting", async () => {
    fakeClock();
    cache.hydrateQuery(listKey, [entity("task", { version: 5 })]);
    const plan = heldPlan();
    controller.confirmTask(scope);
    await flush();
    await plan.answer(1);
    expect(plan.read).toHaveBeenCalledTimes(2);
    await plan.answer(5);
    expect(controller.isConfirmed(scope, "task.planSlice")).toBe(true);
  });

  describe("a socket replay's task version", () => {
    it.each([
      ["above", 2, 1],
      ["equal to", 1, 0],
      ["below", 0, 0],
    ])("heals only when it is above the confirmed entity: %s", (_name, version, heals) => {
      controller.confirmTask(scope);
      const heal = vi.fn();
      controller.reachVersion(scope, version, heal);
      expect(heal).toHaveBeenCalledTimes(heals);
      controller.confirmTask(scope);
      expect(heal).toHaveBeenCalledTimes(heals);
    });

    it.each([
      ["not loaded", "new enough", 2, 0],
      ["not loaded", "older", 1, 1],
      ["restored from the browser cache", "new enough", 2, 0],
      ["restored from the browser cache", "older", 1, 1],
    ])(
      "is compared with the first read while the entity is %s: %s",
      async (entityState, _answer, read, heals) => {
        if (entityState === "not loaded") {
          client.removeQueries({ queryKey: listKey, exact: true });
          cache.hydrateEntity(scope.taskId, null);
        }
        const answer = Promise.withResolvers<ReturnType<typeof data>>();
        cleanups.push(
          new QueryObserver(client, {
            queryKey: taskDetailQueryKey(scope, "task.snapshot"),
            queryFn: () => answer.promise,
            staleTime: Infinity,
          }).subscribe(vi.fn()),
        );
        controller.watch(scope, ["task.snapshot"]);
        const heal = vi.fn();
        controller.reachVersion(scope, 2, heal);
        await flush();
        expect(heal).not.toHaveBeenCalled();
        answer.resolve(data("task.snapshot", read));
        await flush();
        expect(controller.isEntityConfirmed(scope)).toBe(true);
        expect(heal).toHaveBeenCalledTimes(heals);
      },
    );

    it("waits for a heal already requested for the task", async () => {
      controller.confirmTask(scope);
      const first = Promise.withResolvers<undefined>();
      void controller.trackHeal(scope, first.promise.then());
      const read = controller.trackHealRead(scope, Promise.resolve(entity("task", { version: 2 })));
      const heal = vi.fn();
      controller.reachVersion(scope, 2, heal);
      cache.hydrateEntity(scope.taskId, await read);
      controller.confirmTask(scope);
      controller.healApplied(scope);
      first.resolve(undefined);
      await flush();
      expect(heal).not.toHaveBeenCalled();
    });
  });

  it("keeps plan/todo/action latches and send inputs confirmed through a usage-only frame", async () => {
    const plans = mount("task.planSlice");
    const todos = mount("task.todoSlice");
    const actions = mount("task.actions");
    const agents = mount("task.agentSlice", 1, 2);
    const meta = mount("task.taskMetaSlice");
    controller.confirmProject(scope.projectId);
    await flush();
    expect(
      controller.applyFrame({
        type: "TaskEntityChanged",
        ...scope,
        fromVersion: 1,
        toVersion: 2,
        entity: {},
        lazySlices: ["usage"],
        actions: [],
      }),
    ).toBe("applied");
    await client.invalidateQueries({
      queryKey: taskDetailQueryKey(scope, "task.agentSlice"),
      exact: true,
    });
    await flush();
    expect(plans).not.toHaveBeenCalled();
    expect(todos).not.toHaveBeenCalled();
    expect(actions).toHaveBeenCalledTimes(1);
    expect(meta).toHaveBeenCalledTimes(1);
    expect(agents).toHaveBeenCalledTimes(2);
    for (const path of [
      "task.planSlice",
      "task.todoSlice",
      "task.actions",
      "task.agentSlice",
      "task.taskMetaSlice",
    ] as const)
      expect(controller.isConfirmed(scope, path), path).toBe(true);
  });

  it("revokes only the invalidated query and restores its latch after a successful refetch", async () => {
    const plans = mount("task.planSlice");
    const todos = mount("task.todoSlice");
    controller.confirmTask(scope);
    await flush();
    await client.invalidateQueries({
      queryKey: taskDetailQueryKey(scope, "task.planSlice"),
      exact: true,
      refetchType: "none",
    });
    expect(controller.isConfirmed(scope, "task.planSlice")).toBe(false);
    expect(controller.isConfirmed(scope, "task.todoSlice")).toBe(true);
    await client.refetchQueries({
      queryKey: taskDetailQueryKey(scope, "task.planSlice"),
      exact: true,
    });
    expect(plans).toHaveBeenCalledTimes(1);
    expect(todos).not.toHaveBeenCalled();
    expect(controller.isConfirmed(scope, "task.planSlice")).toBe(true);
  });

  it("remembers a document confirmation through invalidation until the query is removed", async () => {
    const actions = mount("task.actions");
    const actionsKey = taskDetailQueryKey(scope, "task.actions");
    // Restored data has not been confirmed by this document yet.
    expect(controller.wasConfirmed(scope, "task.actions")).toBe(false);
    controller.confirmProject(scope.projectId);
    await flush();
    expect(actions).toHaveBeenCalledTimes(1);
    expect(controller.isConfirmed(scope, "task.actions")).toBe(true);
    expect(controller.wasConfirmed(scope, "task.actions")).toBe(true);
    await client.invalidateQueries({ queryKey: actionsKey, exact: true, refetchType: "none" });
    expect(controller.isConfirmed(scope, "task.actions")).toBe(false);
    expect(controller.wasConfirmed(scope, "task.actions")).toBe(true);
    client.removeQueries({ queryKey: actionsKey, exact: true });
    expect(controller.wasConfirmed(scope, "task.actions")).toBe(false);
  });

  it("caps behind-version retries at three and leaves stale controls unconfirmed", async () => {
    cache.hydrateQuery(listKey, [entity("task", { version: 5 })]);
    const plan = mount("task.planSlice", 1);
    controller.confirmTask(scope);
    await flush();
    await flush();
    expect(plan).toHaveBeenCalledTimes(3);
    expect(controller.isConfirmed(scope, "task.planSlice")).toBe(false);
  });

  it("confirms an unlisted task with one entity read and rejects another task's response", async () => {
    client.removeQueries({ queryKey: listKey, exact: true });
    fetchEntity.mockResolvedValueOnce(entity("different"));
    mount("task.planSlice");
    controller.watch(scope, ["task.planSlice"]);
    await flush();
    await flush();
    expect(fetchEntity).toHaveBeenCalledTimes(1);
    expect(controller.isEntityConfirmed(scope)).toBe(false);
    expect(cache.get("different")).toBeUndefined();
  });

  describe("entity reads for unlisted tasks", () => {
    const other = { projectId: scope.projectId, taskId: "unwatched" };
    const seedUnwatched = async () => {
      client.setQueryData(taskDetailQueryKey(other, "task.planSlice"), data("task.planSlice", 1));
      await client.invalidateQueries({ queryKey: taskDetailQueryKey(other, "task.planSlice") });
      await flush();
    };

    it("sends none for cached tasks no mounted view watches, even after a broad invalidation", async () => {
      await seedUnwatched();
      await client.invalidateQueries();
      await flush();
      expect(fetchEntity).not.toHaveBeenCalled();
      controller.watch(other, ["task.planSlice"]);
      await flush();
      expect(fetchEntity).toHaveBeenCalledTimes(1);
    });

    it("sends none once the only watching view unmounted before reconcile", async () => {
      await seedUnwatched();
      const release = controller.watch(other, ["task.planSlice"]);
      release();
      release();
      await flush();
      expect(fetchEntity).not.toHaveBeenCalled();
    });

    it("keeps a task eligible while another view still watches it", async () => {
      await seedUnwatched();
      const first = controller.watch(other, ["task.planSlice"]);
      controller.watch(other, ["task.planSlice"]);
      first();
      await flush();
      expect(fetchEntity).toHaveBeenCalledTimes(1);
    });
  });

  describe("list membership scans", () => {
    const listScans = () => {
      const findAll = vi.spyOn(client.getQueryCache(), "findAll");
      return () =>
        findAll.mock.calls.filter(
          ([filters]) => JSON.stringify(filters?.queryKey) === JSON.stringify([["task", "list"]]),
        ).length;
    };
    const watchUnlisted = (taskId: string) => {
      controller.watch({ projectId: scope.projectId, taskId }, ["task.planSlice"]);
    };
    const queryEvent = async () => {
      client.setQueryData(["unrelated"], Math.random());
      await flush();
    };

    it("scans task lists once per pass whatever the number of unconfirmed tasks", async () => {
      const scans = listScans();
      for (const taskId of ["a", "b", "c", "d"]) {
        fetchEntity.mockReturnValueOnce(new Promise(() => undefined));
        watchUnlisted(taskId);
      }
      await Promise.resolve();
      expect(scans()).toBe(1);
      expect(fetchEntity).toHaveBeenCalledTimes(4);
    });

    it("stops scanning for a task outside confirmed projects once its entity read settles", async () => {
      fetchEntity.mockResolvedValueOnce(null);
      watchUnlisted("gone");
      await flush();
      expect(fetchEntity).toHaveBeenCalledTimes(1);
      const scans = listScans();
      for (let index = 0; index < 3; index++) await queryEvent();
      expect(scans()).toBe(0);
      expect(controller.isEntityConfirmed({ projectId: scope.projectId, taskId: "gone" })).toBe(
        false,
      );
    });

    it("keeps one scan per pass in a confirmed project and confirms a task a later list read adds", async () => {
      controller.confirmProject(scope.projectId);
      fetchEntity.mockResolvedValueOnce(null);
      const late = { projectId: scope.projectId, taskId: "late" };
      watchUnlisted("late");
      await flush();
      expect(fetchEntity).toHaveBeenCalledTimes(1);
      expect(controller.isEntityConfirmed(late)).toBe(false);
      const scans = listScans();
      for (let index = 0; index < 3; index++) await queryEvent();
      expect(scans()).toBeGreaterThan(0);
      expect(scans()).toBeLessThanOrEqual(3);
      client.setQueryData(listKey, [entity("task"), entity("late", { number: 2 })]);
      await flush();
      expect(controller.isEntityConfirmed(late)).toBe(true);
      expect(fetchEntity).toHaveBeenCalledTimes(1);
    });
  });

  it("ignores a late entity read after purge and creates a fresh controller for the next user", async () => {
    client.removeQueries({ queryKey: listKey, exact: true });
    let resolve!: (value: ReturnType<typeof entity>) => void;
    fetchEntity.mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    mount("task.planSlice");
    await flush();
    resetClientCacheGeneration();
    resolve(entity("task"));
    await flush();
    expect(controller.isEntityConfirmed(scope)).toBe(false);
    expect(cache.get("task")).toBeUndefined();
    const next = getTaskSliceFreshness(client, cache, { fetchEntity });
    expect(next).not.toBe(controller);
    next.stop();
  });
});

describe("pending paths", () => {
  const pending = (target = scope) => controller.pendingPaths(target).join(",");
  /** A query function whose every call stays open until released. */
  function held<T>() {
    const calls: { resolve: (value: T) => void; reject: (error: Error) => void }[] = [];
    const queryFn = vi.fn(
      () =>
        new Promise<T>((resolve, reject) => {
          calls.push({ resolve, reject });
        }),
    );
    return { queryFn, calls };
  }
  function observe<T>(
    path: TaskDetailQueryPath,
    queryFn: () => Promise<T>,
    target = scope,
  ): () => void {
    const stop = new QueryObserver(client, {
      queryKey: taskDetailQueryKey(target, path),
      queryFn,
      staleTime: Infinity,
    }).subscribe(vi.fn());
    cleanups.push(stop);
    controller.watch(target, [path]);
    return stop;
  }
  const documentsTarget = (target = scope, invalidate?: () => Promise<void>) => ({
    key: `documents:${target.taskId}`,
    queryKey: [["task", "documentsSlice"], { input: target }],
    invalidate:
      invalidate ??
      ((options: object) =>
        client.invalidateQueries(
          { queryKey: [["task", "documentsSlice"], { input: target }] },
          options,
        )),
  });

  it("observes the active finding-decision query and its fence without fetching it", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      mount("task.planSlice");
      controller.confirmProject(scope.projectId);
      await flush();
      expect(pending()).toBe("");
      const decisionsKey = [["task", "findingDecisionCards"], { input: scope, type: "query" }];
      const decisions = held<{ id: string }[]>();
      const stop = new QueryObserver(client, {
        queryKey: decisionsKey,
        queryFn: decisions.queryFn,
      }).subscribe(vi.fn());
      cleanups.push(stop);
      await flush();
      expect(pending()).toBe("task.findingDecisionCards");
      decisions.calls[0]?.resolve([]);
      await flush();
      expect(pending()).toBe("");
      const coalescer = getTaskSliceInvalidationCoalescer(client);
      const fenced = [["task", "findingDecisionCards"], { input: scope }];
      void coalescer.enqueue({
        key: `findings:${scope.taskId}`,
        queryKey: fenced,
        invalidate: (options: object) => client.invalidateQueries({ queryKey: fenced }, options),
      });
      await flush();
      expect(pending()).toBe("task.findingDecisionCards");
      await vi.advanceTimersByTimeAsync(300);
      expect(decisions.queryFn).toHaveBeenCalledTimes(2);
      decisions.calls[1]?.resolve([]);
      await flush();
      await flush();
      expect(pending()).toBe("");
      expect(decisions.queryFn).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("calls whenSettled only after work started since the last published list settles", async () => {
    client.setQueryData(taskDetailQueryKey(scope, "task.actions"), data("task.actions", 1));
    const actions = held<{ viewVersion: number }>();
    observe("task.actions", actions.queryFn);
    controller.confirmProject(scope.projectId);
    await flush();
    actions.calls[0]?.resolve({ viewVersion: 1 });
    await flush();
    expect(controller.getPending(scope)).toEqual([]);
    // A sibling effect's invalidation starts a refetch before any reconcile.
    void client.invalidateQueries({ queryKey: taskDetailQueryKey(scope, "task.actions") });
    const settled = vi.fn();
    cleanups.push(controller.whenSettled(scope, settled));
    expect(settled).not.toHaveBeenCalled();
    await flush();
    expect(settled).not.toHaveBeenCalled();
    actions.calls[1]?.resolve({ viewVersion: 1 });
    await flush();
    expect(settled).toHaveBeenCalledTimes(1);
  });

  it("publishes a stable pending snapshot to pending subscribers only on change", async () => {
    client.setQueryData(taskDetailQueryKey(scope, "task.actions"), data("task.actions", 1));
    const actions = held<{ viewVersion: number }>();
    observe("task.actions", actions.queryFn);
    const onPending = vi.fn();
    const onRevision = vi.fn();
    cleanups.push(controller.subscribePending(onPending), controller.subscribe(onRevision));
    controller.confirmProject(scope.projectId);
    await flush();
    const snapshot = controller.getPending(scope);
    expect(snapshot).toEqual(["task.actions"]);
    const notified = onPending.mock.calls.length;
    expect(notified).toBeGreaterThan(0);
    // A confirmation-only emit leaves the pending snapshot and its subscribers alone.
    onRevision.mockClear();
    controller.confirmTask(scope);
    await flush();
    expect(onRevision).toHaveBeenCalled();
    expect(onPending).toHaveBeenCalledTimes(notified);
    expect(controller.getPending(scope)).toBe(snapshot);
    actions.calls[0]?.resolve({ viewVersion: 1 });
    await flush();
    expect(controller.getPending(scope)).toEqual([]);
    expect(onPending).toHaveBeenCalledTimes(notified + 1);
  });

  it("holds a warm background slice from its boot refetch until it settles", async () => {
    client.setQueryData(taskDetailQueryKey(scope, "task.actions"), data("task.actions", 1));
    const actions = held<{ viewVersion: number }>();
    observe("task.actions", actions.queryFn);
    controller.confirmProject(scope.projectId);
    expect(pending()).toBe("task.actions");
    await flush();
    expect(actions.queryFn).toHaveBeenCalledTimes(1);
    expect(pending()).toBe("task.actions");
    actions.calls[0]?.resolve({ viewVersion: 1 });
    await flush();
    await flush();
    expect(pending()).toBe("");
  });

  it("holds a cached slice the confirmed task has yet to confirm", async () => {
    controller.confirmTask(scope);
    mount("task.planSlice");
    expect(pending()).toBe("task.planSlice");
    await flush();
    expect(controller.isConfirmed(scope, "task.planSlice")).toBe(true);
    expect(pending()).toBe("");
  });

  it("holds a behind slice through its retries and notifies when the last one gives up", async () => {
    cache.hydrateQuery(listKey, [entity("task", { version: 5 })]);
    const plan = mount("task.planSlice", 1);
    controller.confirmTask(scope);
    const listener = vi.fn();
    controller.subscribePending(listener);
    expect(pending()).toBe("task.planSlice");
    await flush();
    await flush();
    expect(plan).toHaveBeenCalledTimes(3);
    expect(pending()).toBe("");
    expect(listener).toHaveBeenCalled();
    listener.mockClear();
    await flush();
    expect(listener).not.toHaveBeenCalled();
  });

  it("holds a cold fetch until it answers and settles an idle error", async () => {
    const plan = held<{ viewVersion: number }>();
    observe("task.planSlice", plan.queryFn);
    await flush();
    expect(pending()).toBe("task.planSlice");
    plan.calls[0]?.reject(new Error("down"));
    await flush();
    await flush();
    expect(pending()).toBe("");
  });

  it("holds a fetch paused offline", async () => {
    // Mounted, so coming back online resumes paused fetches.
    client.mount();
    cleanups.push(() => {
      client.unmount();
    });
    onlineManager.setOnline(false);
    try {
      observe("task.planSlice", () => Promise.resolve(data("task.planSlice", 1)));
      await flush();
      expect(client.getQueryState(taskDetailQueryKey(scope, "task.planSlice"))?.fetchStatus).toBe(
        "paused",
      );
      expect(pending()).toBe("task.planSlice");
    } finally {
      onlineManager.setOnline(true);
    }
    await flush();
    await flush();
    expect(pending()).toBe("");
  });

  it("settles an invalidation nothing refetches and ignores inactive queries", async () => {
    controller.confirmProject(scope.projectId);
    mount("task.planSlice");
    client.setQueryData(taskDetailQueryKey(scope, "task.todoSlice"), data("task.todoSlice", 1));
    controller.watch(scope, ["task.todoSlice"]);
    await flush();
    await client.invalidateQueries({
      queryKey: taskDetailQueryKey(scope, "task.planSlice"),
      refetchType: "none",
    });
    await flush();
    expect(pending()).toBe("");
  });

  it("holds a failed warm slice again while its refetch runs", async () => {
    controller.confirmProject(scope.projectId);
    client.setQueryData(
      taskDetailQueryKey(scope, "task.documentsSlice"),
      data("task.documentsSlice", 1),
    );
    const documents = held<{ viewVersion: number }>();
    observe("task.documentsSlice", documents.queryFn);
    await flush();
    documents.calls[0]?.reject(new Error("down"));
    await flush();
    await flush();
    const state = client.getQueryState(taskDetailQueryKey(scope, "task.documentsSlice"));
    expect(state?.status).toBe("error");
    expect(state?.fetchStatus).toBe("idle");
    expect(pending()).toBe("");
    void client.refetchQueries({ queryKey: taskDetailQueryKey(scope, "task.documentsSlice") });
    await flush();
    expect(pending()).toBe("task.documentsSlice");
    documents.calls[1]?.resolve({ viewVersion: 1 });
    await flush();
    await flush();
    expect(pending()).toBe("");
  });

  it("confirms an invalidated snapshot from the entity without a snapshot request", async () => {
    const snapshot = mount("task.snapshot");
    controller.confirmProject(scope.projectId);
    await flush();
    await flush();
    expect(snapshot).toHaveBeenCalledTimes(1);
    const key = taskDetailQueryKey(scope, "task.snapshot");
    await client.invalidateQueries({ queryKey: key, refetchType: "none" });
    await flush();
    expect(pending()).toBe("");
    cache.hydrateQuery(listKey, [entity("task", { version: 2 })]);
    client.setQueryData(key, data("task.snapshot", 2));
    await flush();
    await flush();
    expect(controller.isConfirmed(scope, "task.snapshot")).toBe(true);
    expect(pending()).toBe("");
    expect(snapshot).toHaveBeenCalledTimes(1);
  });

  it("holds the snapshot while an entity read is open and notifies when it fails", async () => {
    client.removeQueries({ queryKey: listKey, exact: true });
    let reject!: (error: Error) => void;
    fetchEntity.mockImplementationOnce(
      () =>
        new Promise((_, fail) => {
          reject = fail;
        }),
    );
    mount("task.planSlice");
    await flush();
    expect(fetchEntity).toHaveBeenCalledTimes(1);
    expect(pending()).toBe("task.snapshot");
    const listener = vi.fn();
    controller.subscribePending(listener);
    reject(new Error("down"));
    await flush();
    await flush();
    expect(pending()).toBe("");
    expect(listener).toHaveBeenCalled();
  });

  it("keeps a queued heal pending when the controller's own entity read fails", async () => {
    client.removeQueries({ queryKey: listKey, exact: true });
    let reject!: (error: Error) => void;
    fetchEntity.mockImplementationOnce(
      () =>
        new Promise((_, fail) => {
          reject = fail;
        }),
    );
    // A reconnect heal held by the queue (hidden tab) that has issued no read yet.
    void controller.trackHeal(scope, new Promise(() => undefined));
    mount("task.planSlice");
    await flush();
    expect(fetchEntity).toHaveBeenCalledTimes(1);
    expect(pending()).toBe("task.snapshot");
    reject(new Error("down"));
    await flush();
    await flush();
    expect(pending()).toBe("task.snapshot");
  });

  it("follows a task's heal through its read and its mounted slice fences, not another task's", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      controller.confirmProject(scope.projectId);
      client.setQueryData(
        taskDetailQueryKey(scope, "task.documentsSlice"),
        data("task.documentsSlice", 1),
      );
      const documents = held<{ viewVersion: number }>();
      observe("task.documentsSlice", documents.queryFn);
      await flush();
      documents.calls.shift()?.resolve({ viewVersion: 1 });
      await flush();
      await flush();
      expect(pending()).toBe("");
      documents.queryFn.mockClear();
      const coalescer = getTaskSliceInvalidationCoalescer(client);
      // Another task's fence that never finishes.
      const other = { projectId: scope.projectId, taskId: "other" };
      void coalescer.enqueue(documentsTarget(other, () => new Promise(() => undefined)));
      let answer!: (value: ReturnType<typeof entity>) => void;
      const read = new Promise<ReturnType<typeof entity>>((resolve) => {
        answer = resolve;
      });
      const heal = controller.trackHeal(
        scope,
        healTaskEntity(
          {
            cache,
            fetchEntity: (target) => controller.trackHealRead(target, read),
            confirmEntity: (target) => {
              controller.healApplied(target);
            },
            invalidateActions: () => undefined,
            invalidateSlice: (target, slice) =>
              slice === "documents" ? coalescer.enqueue(documentsTarget(target)) : undefined,
            // The heal's unscoped direct read stays open throughout.
            invalidateChildren: () => new Promise<void>(() => undefined),
            invalidateDoneReads: () => undefined,
          },
          scope,
        ),
      );
      await flush();
      expect(pending()).toBe("task.snapshot");
      answer(entity("task"));
      await flush();
      expect(pending()).toBe("task.documentsSlice");
      await heal;
      await vi.advanceTimersByTimeAsync(300);
      expect(documents.queryFn).toHaveBeenCalledTimes(1);
      expect(pending()).toBe("task.documentsSlice");
      documents.calls[0]?.resolve({ viewVersion: 1 });
      await flush();
      await flush();
      expect(coalescer.isQueued([["task", "documentsSlice"], { input: other }])).toBe(true);
      expect(pending()).toBe("");
      expect(pending(other)).toBe("");
    } finally {
      vi.useRealTimers();
    }
  });

  it("holds the snapshot for a heal whose read answered in a hidden tab", async () => {
    mount("task.planSlice");
    controller.confirmProject(scope.projectId);
    await flush();
    expect(pending()).toBe("");
    let visible = true;
    let answer!: (value: ReturnType<typeof entity>) => void;
    const read = new Promise<ReturnType<typeof entity>>((resolve) => {
      answer = resolve;
    });
    const healDeps = {
      cache,
      canApply: () => visible,
      fetchEntity: (target: typeof scope) => controller.trackHealRead(target, read),
      confirmEntity: (target: typeof scope) => {
        controller.healApplied(target);
      },
      invalidateActions: () => undefined,
      invalidateSlice: () => undefined,
      invalidateChildren: () => undefined,
      invalidateDoneReads: () => undefined,
    };
    // The queue holds a hidden heal for a retry, so its tracked promise stays open.
    void controller.trackHeal(scope, new Promise(() => undefined));
    const hiddenRun = healTaskEntity(healDeps, scope);
    await flush();
    expect(pending()).toBe("task.snapshot");
    visible = false;
    answer(entity("task"));
    await hiddenRun;
    await flush();
    expect(pending()).toBe("task.snapshot");
    visible = true;
    await healTaskEntity(healDeps, scope);
    await flush();
    expect(pending()).toBe("");
  });

  it("settles a heal whose entity read fails while its unscoped direct read is held", async () => {
    mount("task.planSlice");
    controller.confirmProject(scope.projectId);
    await flush();
    expect(pending()).toBe("");
    let fail!: (error: Error) => void;
    const read = new Promise<ReturnType<typeof entity>>((_resolve, reject) => {
      fail = reject;
    });
    // The queue's recovery promise waits on the held direct read, so it stays open.
    void controller.trackHeal(scope, new Promise(() => undefined));
    const run = healTaskEntity(
      {
        cache,
        fetchEntity: (target) => controller.trackHealRead(target, read),
        confirmEntity: (target) => {
          controller.healApplied(target);
        },
        invalidateActions: () => undefined,
        invalidateSlice: () => undefined,
        invalidateChildren: () => new Promise<void>(() => undefined),
        invalidateDoneReads: () => new Promise<void>(() => undefined),
      },
      scope,
    );
    await flush();
    expect(pending()).toBe("task.snapshot");
    fail(new Error("down"));
    await run.catch(() => undefined);
    await flush();
    expect(pending()).toBe("");
  });

  it("holds the snapshot for a heal whose read has not started", async () => {
    mount("task.planSlice");
    controller.confirmProject(scope.projectId);
    await flush();
    expect(pending()).toBe("");
    void controller.trackHeal(scope, new Promise(() => undefined));
    expect(pending()).toBe("task.snapshot");
    await flush();
    expect(pending()).toBe("task.snapshot");
  });

  describe("queued frame invalidations", () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    });
    afterEach(() => {
      vi.useRealTimers();
    });
    async function settledDocuments() {
      controller.confirmProject(scope.projectId);
      client.setQueryData(
        taskDetailQueryKey(scope, "task.documentsSlice"),
        data("task.documentsSlice", 1),
      );
      const documents = held<{ viewVersion: number }>();
      observe("task.documentsSlice", documents.queryFn);
      await flush();
      // The resource-joined slice's boot refetch.
      expect(pending()).toBe("task.documentsSlice");
      documents.calls.shift()?.resolve({ viewVersion: 1 });
      await flush();
      await flush();
      expect(pending()).toBe("");
      documents.queryFn.mockClear();
      return documents;
    }

    it("holds a queued slice through the debounce until its refetch settles", async () => {
      const documents = await settledDocuments();
      const listener = vi.fn();
      controller.subscribePending(listener);
      void getTaskSliceInvalidationCoalescer(client).enqueue(documentsTarget());
      await flush();
      expect(pending()).toBe("task.documentsSlice");
      expect(listener).toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(200);
      expect(documents.queryFn).not.toHaveBeenCalled();
      expect(pending()).toBe("task.documentsSlice");
      await vi.advanceTimersByTimeAsync(100);
      expect(documents.queryFn).toHaveBeenCalledTimes(1);
      expect(pending()).toBe("task.documentsSlice");
      documents.calls[0]?.resolve({ viewVersion: 1 });
      await flush();
      await flush();
      expect(pending()).toBe("");
    });

    it("hands an older fetch to the follow-up the fence asks for", async () => {
      const documents = await settledDocuments();
      void client.refetchQueries({ queryKey: taskDetailQueryKey(scope, "task.documentsSlice") });
      await flush();
      void getTaskSliceInvalidationCoalescer(client).enqueue(documentsTarget());
      await vi.advanceTimersByTimeAsync(300);
      documents.calls[0]?.resolve({ viewVersion: 1 });
      await flush();
      await flush();
      expect(documents.queryFn).toHaveBeenCalledTimes(2);
      expect(pending()).toBe("task.documentsSlice");
      documents.calls[1]?.resolve({ viewVersion: 1 });
      await flush();
      await flush();
      expect(pending()).toBe("");
    });

    it("holds through two fences of one family until the second finishes", async () => {
      const documents = await settledDocuments();
      const coalescer = getTaskSliceInvalidationCoalescer(client);
      const first = coalescer.enqueue(documentsTarget());
      void coalescer.whenIdle();
      void client.refetchQueries({ queryKey: taskDetailQueryKey(scope, "task.documentsSlice") });
      await flush();
      void coalescer.enqueue(documentsTarget());
      await vi.advanceTimersByTimeAsync(300);
      documents.calls[0]?.resolve({ viewVersion: 1 });
      await first;
      await flush();
      expect(documents.queryFn).toHaveBeenCalledTimes(2);
      expect(pending()).toBe("task.documentsSlice");
      documents.calls[1]?.resolve({ viewVersion: 1 });
      await flush();
      await flush();
      expect(pending()).toBe("");
    });
  });
});

describe("request activity", () => {
  it("ignores observer churn over a large resident cache", async () => {
    for (let i = 0; i < 2000; i++) client.setQueryData(["resident", i], i);
    const activity = getRequestActivity(client);
    const changed = vi.fn();
    const stop = activity.subscribe(changed);
    const getAll = vi.spyOn(client.getQueryCache(), "getAll");
    for (let i = 0; i < 300; i++) {
      const observer = new QueryObserver(client, {
        queryKey: ["resident", i],
        staleTime: Infinity,
      });
      const off = observer.subscribe(vi.fn());
      observer.setOptions({ queryKey: ["resident", i], staleTime: Infinity });
      off();
    }
    await flush();
    expect(activity.getSnapshot()).toBe(false);
    expect(changed).not.toHaveBeenCalled();
    expect(getAll).not.toHaveBeenCalled();
    getAll.mockRestore();
    stop();
  });

  it("tracks overlapping requests, cancellation, mutation errors and cache clearing", async () => {
    const activity = getRequestActivity(client);
    const states: boolean[] = [];
    const stop = activity.subscribe(() => states.push(activity.getSnapshot()));
    let finish: (value: number) => void = () => {
      throw new Error("Request not started");
    };
    const request = client.query({
      queryKey: ["fetching"],
      queryFn: () =>
        new Promise<number>((resolve) => {
          finish = resolve;
        }),
    });
    await flush();
    expect(states).toEqual([true]);
    const mutation = client.getMutationCache().build(client, {
      mutationFn: () => Promise.reject(new Error("fixture failure")),
    });
    await mutation.execute(undefined).catch(() => undefined);
    await flush();
    expect(states).toEqual([true]);
    finish(1);
    await request;
    await flush();
    expect(states).toEqual([true, false]);

    const cancelled = client
      .query({
        queryKey: ["cancelled"],
        queryFn: () => new Promise<number>(() => undefined),
      })
      .catch(() => undefined);
    await flush();
    await client.cancelQueries({ queryKey: ["cancelled"] });
    await cancelled;
    await flush();
    expect(states.slice(-2)).toEqual([true, false]);
    const query = client.getQueryCache().build(client, { queryKey: ["state"] });
    query.setState({ fetchStatus: "paused" });
    await flush();
    expect(activity.getSnapshot()).toBe(false);
    query.setState({ fetchStatus: "fetching" });
    await flush();
    client.clear();
    await flush();
    expect(states.slice(-2)).toEqual([true, false]);
    query.setState({ fetchStatus: "fetching" });
    await flush();
    expect(activity.getSnapshot()).toBe(false);
    stop();
  });

  it("seeds active requests, coalesces transitions and reconnects after unsubscribe", async () => {
    const query = client.getQueryCache().build(client, { queryKey: ["existing"] });
    query.setState({ fetchStatus: "fetching" });
    const activity = getRequestActivity(client);
    expect(activity.getSnapshot()).toBe(true);
    const changed = vi.fn();
    const stop = activity.subscribe(changed);
    query.setState({ fetchStatus: "idle" });
    query.setState({ fetchStatus: "fetching" });
    await flush();
    expect(changed).not.toHaveBeenCalled();
    stop();
    query.setState({ fetchStatus: "idle" });
    const off = activity.subscribe(changed);
    expect(activity.getSnapshot()).toBe(false);
    query.setState({ fetchStatus: "fetching" });
    await flush();
    expect(changed).toHaveBeenCalledTimes(1);
    off();
  });
});
