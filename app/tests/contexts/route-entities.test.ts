import { sameTaskNavigation } from "@/lib/task-navigation";
import { QueryClient, QueryObserver, hashKey, onlineManager } from "@tanstack/react-query";
import { createTRPCQueryUtils, getQueryKey } from "@trpc/react-query";
import { createTRPCClient } from "@trpc/client";
import { observable } from "@trpc/server/observable";
import { type AppRouter } from "@/server/trpc/router";
import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { trpc } from "@/components/providers";
import { removePersistedQueries, serializeShellQuery } from "@/lib/client-cache/writer";
import { clientShellQuerySchema } from "@/lib/client-cache/schema";
import superjson from "superjson";
import {
  projectSlugMigrationHref,
  removeSlugMigrationDestination,
  routeSegmentsFromPath,
  slugMigrationPlaceholder,
  slugMigrationResolved,
  taskRouteStatus,
  mergeRouteIds,
  type PendingSlugMigration,
} from "@/contexts/route-entities";
import { inPlaceTaskHref } from "@/components/task-link";
import {
  reconcileTaskLists,
  startTaskListBootReconcile,
  type TaskListReconcileUtils,
  invalidateProjectSlugRefViews,
  reconcileLoopSignal,
  reconcileTaskListSignal,
  invalidateDocumentSearches,
  type LoopSignalUtils,
  type TaskCardCursorStore,
  type TaskListSignalUtils,
} from "@/contexts/user-ui-events";
import { TaskEntityCache } from "@/lib/task-entity-cache";
import { seedAppliedCardCursors } from "@/lib/client-cache/card-cursors";
import { resetClientCacheGeneration } from "@/lib/client-cache/generation";
import {
  installProjectMembershipDoneGate,
  invalidateListedProjectDoneReads,
  isProjectMembershipGatedQuery,
  markProjectMembershipChanged,
  refreshProjectMembershipThenDoneReads,
} from "@/lib/client-cache/done-reads-gate";
import { taskEntityFixture, taskEntityPreset, taskSnapshotEnvelope } from "../helpers/task-entity";
import { sidebarTaskListInput } from "@/lib/sidebar-task-list";
import { type TaskEntity } from "@/lib/task-state/entity";

describe("route-entities", () => {
  describe("project slug route migration", () => {
    it("keeps the rest of the task URL, query, and hash", () => {
      expect(
        projectSlugMigrationHref({
          pathname: "/account/old-project/42/results",
          search: "planId=plan-1",
          hash: "#finding",
          currentProjectId: "project-1",
          changedProjectId: "project-1",
          currentSlug: "old-project",
          changedSlug: "new-project",
        }),
      ).toBe("/account/new-project/42/results?planId=plan-1#finding");
    });

    it("does not move a route for another project", () => {
      expect(
        projectSlugMigrationHref({
          pathname: "/account/old-project/42",
          search: "",
          hash: "",
          currentProjectId: "project-1",
          changedProjectId: "project-2",
          currentSlug: "old-project",
          changedSlug: "new-project",
        }),
      ).toBeNull();
    });

    it("does not carry the migrated task placeholder into another task", () => {
      let migration: PendingSlugMigration | null = {
        projectId: "project-1",
        targetPathname: "/account/new-project/1",
        oldInput: { accountSlug: "account", projectSlug: "old-project", number: 1 },
        newInput: { accountSlug: "account", projectSlug: "new-project", number: 1 },
      };
      const oldTask = { projectId: "project-1", taskId: "task-1" };
      const newTask = { projectId: "project-1", taskId: "task-2" };

      expect(
        slugMigrationPlaceholder(
          migration,
          {
            pathname: "/account/new-project/1",
            input: migration.newInput,
          },
          oldTask,
        ),
      ).toEqual(oldTask);

      if (
        slugMigrationResolved(
          migration,
          {
            pathname: "/account/new-project/1",
            input: migration.newInput,
          },
          oldTask,
          false,
        )
      ) {
        migration = null;
      }

      // A later task 2 transition must render unresolved or task 2. It cannot
      // reuse task 1 from React Query's previous observer result.
      const routeIdsAfterTaskNavigation = [
        slugMigrationPlaceholder(
          migration,
          {
            pathname: "/account/new-project/2",
            input: { accountSlug: "account", projectSlug: "new-project", number: 2 },
          },
          oldTask,
        )?.taskId,
        newTask.taskId,
      ];
      expect(routeIdsAfterTaskNavigation).toEqual([undefined, "task-2"]);
      expect(routeIdsAfterTaskNavigation).not.toContain("task-1");

      // The route match itself protects the transition while the replacement is
      // still pending, before the resolved-query effect clears the ref.
      const stillPendingMigration: PendingSlugMigration = {
        projectId: "project-1",
        targetPathname: "/account/new-project/1",
        oldInput: { accountSlug: "account", projectSlug: "old-project", number: 1 },
        newInput: { accountSlug: "account", projectSlug: "new-project", number: 1 },
      };
      expect(
        slugMigrationPlaceholder(
          stillPendingMigration,
          {
            pathname: "/account/new-project/2",
            input: { accountSlug: "account", projectSlug: "new-project", number: 2 },
          },
          oldTask,
        ),
      ).toBeUndefined();
    });

    it("removes a reused destination slug from memory and persistence", async () => {
      const rows = new Map<string, string>();
      const storage = {
        removeItem: (key: string) => {
          rows.delete(key);
        },
        entries: () => [...rows.entries()],
      };
      const queryClient = new QueryClient();
      let migration: PendingSlugMigration | null = {
        projectId: "project-b",
        targetPathname: "/account/foo/1",
        oldInput: { accountSlug: "account", projectSlug: "bar", number: 1 },
        newInput: { accountSlug: "account", projectSlug: "foo", number: 1 },
      };
      const destinationKey = getQueryKey(trpc.project.resolveRoute, migration.newInput, "query");
      const projectA = { projectId: "project-a", taskId: "task-a" };
      const projectB = { projectId: "project-b", taskId: "task-b" };
      queryClient.setQueryData(destinationKey, projectA);
      const persisted = serializeShellQuery(destinationKey, projectA, Date.now(), {
        userId: "user-1",
        buster: "test",
      });
      rows.set(persisted.key, persisted.value);
      expect(rows.size).toBe(1);

      await removeSlugMigrationDestination(queryClient, migration.newInput, (filters) =>
        removePersistedQueries(filters, storage),
      );
      expect(rows.size).toBe(0);

      const reloadedClient = new QueryClient();
      for (const value of rows.values()) {
        const restored = clientShellQuerySchema.parse(superjson.parse(value));
        reloadedClient.setQueryData(restored.queryKey, restored.data);
      }
      const routeIds = [
        queryClient.getQueryData(destinationKey),
        reloadedClient.getQueryData(destinationKey),
      ];
      const current = {
        pathname: migration.targetPathname,
        input: migration.newInput,
      };
      if (slugMigrationResolved(migration, current, projectA, false)) migration = null;

      expect(routeIds).toEqual([undefined, undefined]);
      expect(routeIds).not.toContainEqual(projectA);
      expect(migration).not.toBeNull();

      routeIds.push(slugMigrationPlaceholder(migration, current, projectB));
      expect(routeIds).toEqual([undefined, undefined, projectB]);

      if (slugMigrationResolved(migration, current, projectB, false)) migration = null;
      expect(migration).toBeNull();
    });
  });

  describe("route segments from the pathname", () => {
    const none = {
      accountSlug: false,
      projectSlug: false,
      taskNumber: false,
      documentWire: false,
      revisionId: false,
    };
    const task = { ...none, accountSlug: true, projectSlug: true, taskNumber: true };

    it("reads the task number from the URL, not the mounted params", () => {
      // After `pushState` the router tree still holds the old task; only the
      // shape matters.
      expect(routeSegmentsFromPath("/acme/web/42", task)).toEqual({
        accountSlug: "acme",
        projectSlug: "web",
        onTaskRoute: true,
        taskNumber: 42,
        onDocumentRoute: false,
        documentSeq: undefined,
        documentRevisionId: undefined,
      });
    });

    it("keeps an unparseable task segment on the task route without a number", () => {
      const segments = routeSegmentsFromPath("/acme/web/abc", task);
      expect(segments.onTaskRoute).toBe(true);
      expect(segments.taskNumber).toBeUndefined();
      expect(routeSegmentsFromPath(`/acme/web/${"9".repeat(30)}`, task).taskNumber).toBeUndefined();
    });

    it("reads document and revision segments", () => {
      expect(
        routeSegmentsFromPath("/acme/web/documents/doc_3/revisions/rev-1", {
          ...none,
          accountSlug: true,
          projectSlug: true,
          documentWire: true,
          revisionId: true,
        }),
      ).toMatchObject({ onDocumentRoute: true, documentSeq: 3, documentRevisionId: "rev-1" });
      expect(
        routeSegmentsFromPath("/acme/web/documents/new", {
          ...none,
          accountSlug: true,
          projectSlug: true,
        }),
      ).toMatchObject({ onDocumentRoute: true, documentSeq: undefined, onTaskRoute: false });
    });

    it("reports nothing for static routes", () => {
      expect(routeSegmentsFromPath("/home", none)).toEqual({
        accountSlug: undefined,
        projectSlug: undefined,
        onTaskRoute: false,
        taskNumber: undefined,
        onDocumentRoute: false,
        documentSeq: undefined,
        documentRevisionId: undefined,
      });
    });
  });

  describe("task route status", () => {
    const base = {
      onTaskRoute: true,
      taskNumber: 7,
      taskId: undefined,
      lookup: undefined,
      lookupSettled: false,
      lookupFailed: false,
    };
    it.each([
      [{ onTaskRoute: false }, undefined],
      [{ taskNumber: undefined }, "missing"],
      [{ taskId: "task-7" }, "ready"],
      [{}, "pending"],
      [{ lookup: null, lookupSettled: true }, "missing"],
      [{ lookup: { projectId: "p", taskId: null }, lookupSettled: true }, "missing"],
      [{ lookup: null, lookupSettled: false }, "pending"],
      [{ lookupFailed: true }, "error"],
    ] as const)("%j → %s", (overrides, expected) => {
      expect(taskRouteStatus({ ...base, ...overrides })).toBe(expected);
    });
  });

  describe("in-place task switching", () => {
    const origin = "https://unc.test";
    const policy = { canonicalOrigin: origin, subdomains: true };
    const canSwitchTaskInPlace = (href: string, mounted: boolean) =>
      inPlaceTaskHref(href, mounted, origin, { policy, tenantSlug: null }) !== null;

    it("keeps the short URL for local tasks and refuses cross-origin or global targets", () => {
      const currentOrigin = "https://acme.unc.test";
      const tenant = { policy, tenantSlug: "acme" };
      expect(inPlaceTaskHref("/web/7?planId=p#f", true, currentOrigin, tenant)).toBe(
        "/web/7?planId=p#f",
      );
      expect(inPlaceTaskHref(`${currentOrigin}/web/7`, true, currentOrigin, tenant)).toBe("/web/7");
      for (const href of ["https://beta.unc.test/web/7", "//beta.unc.test/web/7", "/api/team/7"]) {
        expect(inPlaceTaskHref(href, true, currentOrigin, tenant), href).toBeNull();
      }
    });

    it("switches only task paths, and only from the mounted task page", () => {
      expect(canSwitchTaskInPlace("/acme/web/7", true)).toBe(true);
      expect(canSwitchTaskInPlace("/acme/web/7?planId=p#f", true)).toBe(true);
      expect(canSwitchTaskInPlace("/acme/web/7", false)).toBe(false);
      expect(canSwitchTaskInPlace("/acme/web/documents/doc_1", true)).toBe(false);
      expect(canSwitchTaskInPlace("/acme/web", true)).toBe(false);
      expect(canSwitchTaskInPlace("/api/go/task/01H", true)).toBe(false);
    });
  });

  describe("mergeRouteIds", () => {
    it("takes both ids from the cache when it holds the task", () => {
      expect(
        mergeRouteIds({
          cachedProjectId: "p-b",
          cachedTaskId: "t-b",
          taskNumber: 4,
          lookup: { projectId: "p-a", taskId: "t-a" },
        }),
      ).toEqual({ projectId: "p-b", taskId: "t-b", conflict: false });
    });

    it("takes both ids from a lookup for the same project", () => {
      expect(
        mergeRouteIds({
          cachedProjectId: "p-b",
          cachedTaskId: undefined,
          taskNumber: 4,
          lookup: { projectId: "p-b", taskId: "t-b" },
        }),
      ).toEqual({ projectId: "p-b", taskId: "t-b", conflict: false });
      expect(
        mergeRouteIds({
          cachedProjectId: undefined,
          cachedTaskId: undefined,
          taskNumber: 4,
          lookup: { projectId: "p-a", taskId: "t-a" },
        }),
      ).toEqual({ projectId: "p-a", taskId: "t-a", conflict: false });
    });

    it("never pairs the directory's project with another project's task", () => {
      expect(
        mergeRouteIds({
          cachedProjectId: "p-b",
          cachedTaskId: undefined,
          taskNumber: 4,
          lookup: { projectId: "p-a", taskId: "t-a" },
        }),
      ).toEqual({ projectId: "p-b", taskId: undefined, conflict: true });
    });
  });
});

describe("task-list-boot-reconcile", () => {
  const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
  const empty = (cursor = 5) => ({
    items: [],
    deletedItems: [],
    nextCursor: cursor,
    throughCursor: cursor,
    hasMore: false,
    resync: false,
  });
  let client: QueryClient;
  let cache: TaskEntityCache;
  let cleanups: (() => void)[];
  const page = vi.fn<TaskListReconcileUtils["task"]["listCardChanges"]["fetch"]>();
  const exact = vi.fn<TaskListReconcileUtils["client"]["task"]["list"]["query"]>();
  const utils: TaskListReconcileUtils = {
    task: { listCardChanges: { fetch: page } },
    client: { task: { list: { query: exact } } },
  };
  function mount(projectId: string) {
    const key = [["task", "list"], { input: { projectId }, type: "query" }];
    client.setQueryData(key, []);
    cache.setCoveredCursor(key, 0);
    seedAppliedCardCursors(client, new Map([[projectId, 0]]));
    cleanups.push(
      new QueryObserver(client, {
        queryKey: key,
        staleTime: Infinity,
        queryFn: () => Promise.resolve([]),
      }).subscribe(vi.fn()),
    );
  }
  beforeEach(() => {
    resetClientCacheGeneration();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    page.mockReset().mockResolvedValue(empty());
    exact.mockReset();
    client = new QueryClient();
    cache = new TaskEntityCache();
    cleanups = [cache.attach(client)];
  });
  afterEach(() => {
    for (const stop of cleanups.reverse()) stop();
    client.clear();
    vi.useRealTimers();
  });
  describe("per-project boot reconcile", () => {
    it("waits for an observed baseline and reconciles projects mounted later", async () => {
      cleanups.push(startTaskListBootReconcile(client, utils, cache));
      await flush();
      expect(page).not.toHaveBeenCalled();
      mount("first");
      await flush();
      expect(page).toHaveBeenCalledTimes(1);
      mount("later");
      await flush();
      expect(page).toHaveBeenCalledTimes(2);
      expect(page.mock.calls.map(([input]) => input.projectId)).toEqual(["first", "later"]);
      client.setQueryData([["project", "list"]], []);
      await flush();
      expect(page).toHaveBeenCalledTimes(2);
    });
    it("retries only the failed project at 2s, 5s and 15s while a successful project stays settled", async () => {
      mount("failed");
      mount("healthy");
      page.mockImplementation((input) =>
        input.projectId === "failed"
          ? Promise.reject(new Error("temporary outage"))
          : Promise.resolve(empty()),
      );
      cleanups.push(startTaskListBootReconcile(client, utils, cache));
      await flush();
      const failures = () =>
        page.mock.calls.filter(([input]) => input.projectId === "failed").length;
      expect(failures()).toBe(1);
      await vi.advanceTimersByTimeAsync(1999);
      expect(failures()).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      await flush();
      expect(failures()).toBe(2);
      await vi.advanceTimersByTimeAsync(4999);
      expect(failures()).toBe(2);
      await vi.advanceTimersByTimeAsync(1);
      await flush();
      expect(failures()).toBe(3);
      page.mockResolvedValue(empty());
      await vi.advanceTimersByTimeAsync(15_000);
      await flush();
      expect(failures()).toBe(4);
      expect(page.mock.calls.filter(([input]) => input.projectId === "healthy")).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(60_000);
      await flush();
      expect(failures()).toBe(4);
      expect(exact).not.toHaveBeenCalled();
    });
    it("stops after the retry budget and permits a socket-open reconciliation to recover", async () => {
      mount("failed");
      page.mockRejectedValue(new Error("outage"));
      cleanups.push(startTaskListBootReconcile(client, utils, cache));
      await flush();
      for (const delay of [2000, 5000, 15000]) {
        await vi.advanceTimersByTimeAsync(delay);
        await flush();
      }
      expect(page).toHaveBeenCalledTimes(4);
      await vi.advanceTimersByTimeAsync(60_000);
      await flush();
      expect(page).toHaveBeenCalledTimes(4);
      page.mockResolvedValue(empty());
      await reconcileTaskLists(client, utils, undefined, ["failed"], cache);
      await flush();
      expect(page).toHaveBeenCalledTimes(5);
      await vi.advanceTimersByTimeAsync(60_000);
      await flush();
      expect(page).toHaveBeenCalledTimes(5);
    });

    it.each([
      ["before", false],
      ["after", false],
      ["before", true],
      ["after", true],
    ] as const)(
      "replays a stale canonical response with cache subscribed %s boot and overlapping commit %s",
      async (order, overlappingCommit) => {
        const key = [["task", "list"], { input: { projectId: "p-1" }, type: "query" }];
        client.setQueryData(key, []);
        cache.setCoveredCursor(key, 0);
        let finish!: (rows: TaskEntity[]) => void;
        const observer = new QueryObserver(client, {
          queryKey: key,
          staleTime: Infinity,
          queryFn: () =>
            new Promise<TaskEntity[]>((resolve) => {
              finish = resolve;
            }),
        });
        cleanups.push(observer.subscribe(vi.fn()));
        page.mockResolvedValue(empty(1));
        await reconcileTaskLists(client, utils, undefined, ["p-1"], cache);
        if (order === "after") cleanups[0]?.();
        cleanups.push(startTaskListBootReconcile(client, utils, cache));
        if (order === "after") cleanups.push(cache.attach(client));
        await flush();
        let responseCoverage: number | undefined;
        cleanups.push(
          client.getQueryCache().subscribe((event) => {
            if (
              event.type === "updated" &&
              event.action.type === "success" &&
              !event.action.manual
            ) {
              responseCoverage = cache.getCoveredCursor(key);
              if (overlappingCommit) cache.setCoveredCursor(key, 2);
            }
          }),
        );
        const pending = observer.refetch();
        const added = taskEntityFixture("added", { number: 2, version: 2 });
        page.mockImplementation((input) =>
          Promise.resolve({
            ...empty(2),
            items: input.afterCursor === 1 ? [added] : [],
          }),
        );
        await reconcileTaskLists(client, utils, undefined, ["p-1"], cache);
        expect(client.getQueryData(key)).toEqual([added]);
        finish([]);
        await pending;
        // The canonical response cannot claim the change applied during its read.
        expect(responseCoverage).toBe(1);
        await flush();
        expect(client.getQueryData(key)).toEqual([added]);
        expect(cache.getCoveredCursor(key)).toBe(2);
        expect(page.mock.calls.filter(([input]) => input.afterCursor === 1)).toHaveLength(2);
      },
    );

    it("cancels pending project retries on auth purge", async () => {
      mount("failed");
      page.mockRejectedValue(new Error("outage"));
      cleanups.push(startTaskListBootReconcile(client, utils, cache));
      await flush();
      expect(page).toHaveBeenCalledTimes(1);
      resetClientCacheGeneration();
      await vi.advanceTimersByTimeAsync(30_000);
      await flush();
      expect(page).toHaveBeenCalledTimes(1);
    });
  });

  describe("replayed page cards reach the entity cache", () => {
    const setupX = taskEntityPreset("setup", { id: "x", number: 5, version: 3 });
    const closedX = taskEntityPreset("cancelled", { id: "x", number: 5, version: 7 });
    const y = taskEntityPreset("setup", { id: "y", number: 6, version: 4 });
    const listKey = getQueryKey(trpc.task.list, sidebarTaskListInput("p-1"), "query");
    const snapshotKey = getQueryKey(trpc.task.snapshot, { projectId: "p-1", taskId: "x" }, "query");
    const pageOf = (
      items: TaskEntity[],
      deletedItems: { taskId: string; cardChangeSeq: number }[] = [],
      resync = false,
    ) => ({ ...empty(7), items, deletedItems, resync });
    const listIds = () =>
      (cache.materialize(hashKey(listKey)) as TaskEntity[] | undefined)?.map((task) => task.id);
    /** The sidebar's list for `p-1`, observed and covered through cursor 4. */
    function mountList(rows: TaskEntity[]) {
      client.setQueryData(listKey, rows);
      cache.setCoveredCursor(listKey, 4);
      seedAppliedCardCursors(client, new Map([["p-1", 4]]));
      const fetchList = vi.fn<() => Promise<TaskEntity[]>>(() => Promise.resolve([y]));
      const observer = new QueryObserver(client, {
        queryKey: listKey,
        staleTime: Infinity,
        queryFn: fetchList,
      });
      cleanups.push(observer.subscribe(vi.fn()));
      return { observer, fetchList };
    }
    /** A held response: the read started before the close and lands after it. */
    function held<T>() {
      let release!: (value: T) => void;
      const promise = new Promise<T>((resolve) => {
        release = resolve;
      });
      return { promise, release };
    }
    const replay = async (pageData: ReturnType<typeof pageOf>) => {
      page.mockResolvedValue(pageData);
      exact.mockResolvedValue([y]);
      await reconcileTaskLists(client, utils, undefined, ["p-1"], cache);
      await flush();
    };
    const touchY = () => {
      cache.apply("y", { ...y, phase: "plan", planGate: "authoring", version: 8 });
    };

    it("closes an entity another envelope holds, without a second list read", async () => {
      const { fetchList } = mountList([y, setupX]);
      cache.retainEntities("elsewhere", [setupX]);
      await replay(pageOf([closedX]));
      expect(cache.get("x")?.phase).toBe("closed");
      expect(listIds()).toEqual(["y"]);
      expect(exact).toHaveBeenCalledOnce();
      expect(fetchList).not.toHaveBeenCalled();
      touchY();
      expect(listIds()).toEqual(["y"]);
    });

    it("refuses a late snapshot of a closed task the list alone held", async () => {
      mountList([y, setupX]);
      await replay(pageOf([closedX]));
      expect(cache.get("x")).toBeUndefined();
      client.setQueryData(snapshotKey, taskSnapshotEnvelope(setupX));
      await flush();
      expect(cache.get("x")).toBeUndefined();
      expect(listIds()).toEqual(["y"]);
      expect(client.getQueryState(snapshotKey)?.isInvalidated).toBe(true);
    });

    it.each([
      ["held elsewhere", true],
      ["never held", false],
    ] as const)("keeps a replayed deletion of a task %s deleted", async (_label, resident) => {
      const doneKey = getQueryKey(trpc.task.listDone, { projectId: "p-1" }, "query");
      client.setQueryData(doneKey, []);
      if (resident) {
        mountList([y, setupX]);
        cache.retainEntities("elsewhere", [setupX]);
      } else {
        mountList([y]);
      }
      await replay(pageOf([], [{ taskId: "x", cardChangeSeq: 7 }]));
      expect(cache.get("x")).toBeUndefined();
      expect(listIds()).toEqual(["y"]);
      touchY();
      expect(listIds()).toEqual(["y"]);
      const lateArchived = { ...closedX, version: 5 };
      expect(cache.apply("x", lateArchived)).toBe("ignored");
      cache.hydrateEntity("x", lateArchived);
      expect(cache.get("x")).toBeUndefined();
      expect(cache.materialize(hashKey(doneKey))).toEqual([]);
    });

    it("refuses an older read of a replayed task no envelope holds", async () => {
      mountList([y]);
      await replay(pageOf([closedX]));
      expect(cache.get("x")).toBeUndefined();
      cache.hydrateEntity("x", setupX);
      expect(cache.apply("x", setupX)).toBe("ignored");
      expect(cache.get("x")).toBeUndefined();
      expect(listIds()).toEqual(["y"]);
    });

    it("applies the cards a resync page carries after its canonical read", async () => {
      mountList([y, setupX]);
      cache.retainEntities("elsewhere", [setupX]);
      await replay(pageOf([closedX], [], true));
      expect(exact).toHaveBeenCalledOnce();
      expect(cache.get("x")?.phase).toBe("closed");
      touchY();
      expect(listIds()).toEqual(["y"]);
    });

    describe("a first read that started before the close and lands after the replay", () => {
      it("task.snapshot", async () => {
        mountList([y]);
        const read = held<ReturnType<typeof taskSnapshotEnvelope>>();
        const fetchSnapshot = vi
          .fn()
          .mockReturnValueOnce(read.promise)
          .mockResolvedValue(taskSnapshotEnvelope(closedX));
        const observer = new QueryObserver(client, {
          queryKey: snapshotKey,
          staleTime: Infinity,
          queryFn: fetchSnapshot,
        });
        cleanups.push(observer.subscribe(vi.fn()));
        await replay(pageOf([closedX]));
        read.release(taskSnapshotEnvelope(setupX));
        await flush();
        await flush();
        expect(cache.get("x")?.phase).not.toBe("setup");
        expect(listIds()).toEqual(["y"]);
        expect(fetchSnapshot).toHaveBeenCalledTimes(2);
      });

      it("a global search.everything", async () => {
        mountList([y]);
        const searchKey = getQueryKey(trpc.search.everything, { query: "x" }, "query");
        const result = (backlog: TaskEntity[]) => ({
          backlog,
          archive: [],
          documents: [],
          memories: [],
          messages: [],
          workflows: [],
          roles: [],
          counts: { backlog: backlog.length, archive: 0, document: 0, memory: 0 },
        });
        const read = held<ReturnType<typeof result>>();
        const fetchSearch = vi.fn().mockReturnValueOnce(read.promise).mockResolvedValue(result([]));
        const observer = new QueryObserver(client, {
          queryKey: searchKey,
          staleTime: Infinity,
          queryFn: fetchSearch,
        });
        cleanups.push(observer.subscribe(vi.fn()));
        await replay(pageOf([closedX]));
        read.release(result([setupX]));
        await flush();
        await flush();
        expect(cache.get("x")?.phase).not.toBe("setup");
        expect(listIds()).toEqual(["y"]);
        expect(fetchSearch).toHaveBeenCalledTimes(2);
      });

      it("task.entity, through hydrateEntity and apply", async () => {
        mountList([y]);
        const read = held<TaskEntity>();
        await replay(pageOf([closedX]));
        read.release(setupX);
        const entity = await read.promise;
        cache.hydrateEntity("x", entity);
        expect(cache.apply("x", entity)).toBe("ignored");
        expect(cache.get("x")?.phase).not.toBe("setup");
        expect(listIds()).toEqual(["y"]);
      });

      it("the reconciled task.list key itself", async () => {
        const { observer, fetchList } = mountList([y]);
        const read = held<TaskEntity[]>();
        fetchList.mockReturnValueOnce(read.promise);
        const refetch = observer.refetch();
        await replay(pageOf([closedX]));
        read.release([y, setupX]);
        await refetch;
        await flush();
        expect(cache.get("x")?.phase).not.toBe("setup");
        expect(listIds()).toEqual(["y"]);
        // The refused response is read again rather than left as the list's data.
        expect(fetchList).toHaveBeenCalledTimes(2);
      });

      it("task.snapshot, landing while the exact list read is open", async () => {
        mountList([y]);
        const exactRead = held<TaskEntity[]>();
        page.mockResolvedValue(pageOf([closedX]));
        exact.mockReturnValueOnce(exactRead.promise);
        const pass = reconcileTaskLists(client, utils, undefined, ["p-1"], cache);
        await flush();
        expect(exact).toHaveBeenCalledOnce();
        client.setQueryData(snapshotKey, taskSnapshotEnvelope(setupX));
        expect(listIds()).toEqual(["y", "x"]);
        exactRead.release([y]);
        await pass;
        await flush();
        expect(cache.get("x")?.phase).toBe("closed");
        expect(listIds()).toEqual(["y"]);
        expect(cache.getCoveredCursor(listKey)).toBe(7);
      });
    });

    it("keeps an older archived task a live row created during the exact read points at", async () => {
      const archived = taskEntityPreset("cancelled", { id: "a", number: 2, version: 2 });
      const referencer = taskEntityPreset("setup", {
        id: "b",
        number: 9,
        version: 8,
        relatedTaskId: "a",
      });
      mountList([y]);
      cache.retainEntities("elsewhere", [archived]);
      const exactRead = held<TaskEntity[]>();
      page.mockResolvedValue(pageOf([closedX]));
      exact.mockReturnValueOnce(exactRead.promise);
      const pass = reconcileTaskLists(client, utils, undefined, ["p-1"], cache);
      await flush();
      expect(exact).toHaveBeenCalledOnce();
      cache.apply("b", referencer);
      expect(listIds()).toEqual(["b", "y", "a"]);
      exactRead.release([y]);
      await pass;
      await flush();
      expect(listIds()).toEqual(["b", "y", "a"]);
    });

    it("keeps a listed archived task whose new live referencer lands during the exact read", async () => {
      const archived = taskEntityPreset("cancelled", { id: "a", number: 2, version: 2 });
      const liveX = { ...setupX, relatedTaskId: "a" };
      const referencer = taskEntityPreset("setup", {
        id: "b",
        number: 9,
        version: 8,
        relatedTaskId: "a",
      });
      mountList([y, liveX, archived]);
      const exactRead = held<TaskEntity[]>();
      page.mockResolvedValue(pageOf([{ ...closedX, relatedTaskId: "a" }]));
      exact.mockReturnValueOnce(exactRead.promise);
      const pass = reconcileTaskLists(client, utils, undefined, ["p-1"], cache);
      await flush();
      expect(exact).toHaveBeenCalledOnce();
      cache.apply("b", referencer);
      exactRead.release([y]);
      await pass;
      await flush();
      expect(listIds()).toEqual(["b", "y", "a"]);
    });

    it("keeps a row an older ordinary list response drops during the exact read", async () => {
      const xAt5 = { ...setupX, version: 5 };
      const b = taskEntityPreset("setup", { id: "b", number: 9, version: 6 });
      const { observer, fetchList } = mountList([y, { ...setupX, version: 4 }]);
      const ordinary = held<TaskEntity[]>();
      fetchList.mockReturnValueOnce(ordinary.promise);
      const refetch = observer.refetch();
      cache.apply("b", b);
      expect(listIds()).toEqual(["b", "y", "x"]);
      const exactRead = held<TaskEntity[]>();
      page.mockResolvedValue(pageOf([b, closedX]));
      exact.mockReturnValueOnce(exactRead.promise);
      const pass = reconcileTaskLists(client, utils, undefined, ["p-1"], cache);
      await flush();
      expect(exact).toHaveBeenCalledOnce();
      ordinary.release([y, xAt5]);
      await refetch;
      expect(listIds()).not.toContain("b");
      exactRead.release([b, y]);
      await pass;
      await flush();
      expect(listIds()).toEqual(["b", "y"]);
      expect(cache.getCoveredCursor(listKey)).toBe(7);
    });

    it("keeps a row an older ordinary list response drops after a title-only update", async () => {
      const b = taskEntityPreset("setup", { id: "b", number: 9, version: 5 });
      const retitled = { ...b, title: "renamed", version: 6 };
      const { observer, fetchList } = mountList([y, { ...setupX, version: 4 }]);
      const ordinary = held<TaskEntity[]>();
      fetchList.mockReturnValueOnce(ordinary.promise);
      const refetch = observer.refetch();
      cache.apply("b", b);
      const exactRead = held<TaskEntity[]>();
      page.mockResolvedValue(pageOf([retitled, closedX]));
      exact.mockReturnValueOnce(exactRead.promise);
      const pass = reconcileTaskLists(client, utils, undefined, ["p-1"], cache);
      await flush();
      expect(exact).toHaveBeenCalledOnce();
      cache.apply("b", retitled);
      ordinary.release([y, { ...setupX, version: 5 }]);
      await refetch;
      expect(listIds()).not.toContain("b");
      exactRead.release([retitled, y]);
      await pass;
      await flush();
      expect(listIds()).toEqual(["b", "y"]);
      expect(cache.get("b")?.title).toBe("renamed");
      expect(cache.getCoveredCursor(listKey)).toBe(7);
    });

    it("drops a row a live change moves out of the list during the exact read", async () => {
      const b = taskEntityPreset("setup", { id: "b", number: 9, version: 3 });
      mountList([b, y]);
      cache.retainEntities("elsewhere", [b]);
      const exactRead = held<TaskEntity[]>();
      page.mockResolvedValue(pageOf([closedX]));
      exact.mockReturnValueOnce(exactRead.promise);
      const pass = reconcileTaskLists(client, utils, undefined, ["p-1"], cache);
      await flush();
      expect(exact).toHaveBeenCalledOnce();
      cache.apply("b", taskEntityPreset("cancelled", { id: "b", number: 9, version: 8 }));
      exactRead.release([b, y]);
      await pass;
      await flush();
      expect(listIds()).toEqual(["y"]);
    });

    it("keeps a live removal that lands during the exact read", async () => {
      const b = taskEntityPreset("setup", { id: "b", number: 9, version: 3 });
      mountList([b, y]);
      const exactRead = held<TaskEntity[]>();
      page.mockResolvedValue(pageOf([closedX]));
      exact.mockReturnValueOnce(exactRead.promise);
      const pass = reconcileTaskLists(client, utils, undefined, ["p-1"], cache);
      await flush();
      expect(exact).toHaveBeenCalledOnce();
      cache.apply("b", null);
      exactRead.release([b, y]);
      await pass;
      await flush();
      expect(listIds()).toEqual(["y"]);
    });

    it("drops an archived target whose referencer the exact response supersedes", async () => {
      const archived = taskEntityPreset("cancelled", { id: "a", number: 2, version: 2 });
      const goal = taskEntityPreset("setup", { id: "g", kind: "goal", number: 3, version: 9 });
      const referencer = taskEntityPreset("setup", {
        id: "b",
        number: 9,
        version: 8,
        relatedTaskId: "a",
      });
      const canonical = [{ ...referencer, version: 9, relatedTaskId: null }, y, goal];
      const { fetchList } = mountList([y]);
      // The list's own refetch is still on the wire when the pass commits.
      fetchList.mockReturnValue(held<TaskEntity[]>().promise);
      cache.retainEntities("elsewhere", [archived]);
      const exactRead = held<TaskEntity[]>();
      page.mockResolvedValue(pageOf([closedX]));
      exact.mockReturnValueOnce(exactRead.promise);
      const pass = reconcileTaskLists(client, utils, undefined, ["p-1"], cache);
      await flush();
      cache.apply("b", referencer);
      expect(listIds()).toEqual(["b", "y", "a"]);
      exactRead.release(canonical);
      await pass;
      await flush();
      expect(listIds()).toEqual(["b", "y", "g"]);
    });

    it.each([
      ["with no version", undefined],
      ["targeting an older version", 4],
    ] as const)(
      "keeps a replayed deletion through a not-found heal %s",
      async (_label, atVersion) => {
        mountList([y]);
        await replay(pageOf([], [{ taskId: "x", cardChangeSeq: 7 }]));
        cache.hydrateEntity("x", null, atVersion);
        client.setQueryData(snapshotKey, taskSnapshotEnvelope({ ...closedX, version: 5 }));
        await flush();
        expect(cache.get("x")).toBeUndefined();
        expect(listIds()).toEqual(["y"]);
      },
    );
  });
});

describe("user-ui-events", () => {
  describe("loopChanged reconciliation", () => {
    it("refreshes each named project's loop list and sidebar loop groups", async () => {
      const utils = {
        loop: {
          get: { invalidate: vi.fn().mockResolvedValue(undefined) },
          list: { invalidate: vi.fn().mockResolvedValue(undefined) },
        },
        task: { sidebarSources: { invalidate: vi.fn().mockResolvedValue(undefined) } },
      } satisfies LoopSignalUtils;

      await reconcileLoopSignal(utils, ["project-1", "project-2"]);

      expect(utils.loop.get.invalidate).toHaveBeenCalledOnce();
      expect(utils.loop.list.invalidate.mock.calls).toEqual([
        [{ projectId: "project-1" }],
        [{ projectId: "project-2" }],
      ]);
      expect(utils.task.sidebarSources.invalidate.mock.calls).toEqual([
        [{ projectId: "project-1" }],
        [{ projectId: "project-2" }],
      ]);
    });
  });

  describe("taskListChanged reconciliation", () => {
    it("refreshes durable counts and only the task groups of a mounted search", async () => {
      const queryClient = new QueryClient();
      const input = { query: "needle" };
      const searchKey = getQueryKey(trpc.search.everything, input, "query");
      const initial = {
        backlog: [{ id: "old-backlog" }],
        archive: [{ id: "old-archive" }],
        documents: [{ id: "document-stays" }],
        memories: [{ id: "memory-stays" }],
        messages: [],
        workflows: [],
        roles: [],
        counts: {
          backlog: 1,
          archive: 1,
          document: 7,
          memory: 5,
          message: 0,
          workflow: 0,
          role: 0,
        },
      };
      queryClient.setQueryData(searchKey, initial);

      const observer = new QueryObserver(queryClient, {
        queryKey: searchKey,
        queryFn: () => Promise.resolve(initial),
        staleTime: Infinity,
      });
      const unsubscribe = observer.subscribe(() => undefined);

      const invalidateGoalBacklog = vi.fn().mockResolvedValue(undefined);
      const queryTaskGroups = vi.fn().mockResolvedValue({
        backlog: [{ id: "new-backlog" }],
        archive: [],
        counts: { backlog: 1, archive: 0 },
      });
      const utils = {
        task: {
          sidebarSources: { invalidate: vi.fn().mockResolvedValue(undefined) },
          goalBacklog: { invalidate: invalidateGoalBacklog },
        },
        project: { managerHome: { invalidate: vi.fn().mockResolvedValue(undefined) } },
        client: { search: { taskGroups: { query: queryTaskGroups } } },
      } satisfies TaskListSignalUtils;

      try {
        await reconcileTaskListSignal(queryClient, utils, "project-1");

        expect(utils.task.sidebarSources.invalidate).toHaveBeenCalledWith({
          projectId: "project-1",
        });
        expect(invalidateGoalBacklog).toHaveBeenCalledWith({ projectId: "project-1" });
        expect(queryTaskGroups).toHaveBeenCalledOnce();
        expect(queryTaskGroups).toHaveBeenCalledWith(input);
        expect(queryClient.getQueryData(searchKey)).toEqual({
          ...initial,
          backlog: [{ id: "new-backlog" }],
          archive: [],
          counts: { ...initial.counts, backlog: 1, archive: 0 },
        });
      } finally {
        unsubscribe();
        queryClient.clear();
      }
    });

    it("does not refresh inactive, blank, or unrelated project searches", async () => {
      const queryClient = new QueryClient();
      const inactiveInput = { query: "inactive" };
      queryClient.setQueryData(getQueryKey(trpc.search.everything, inactiveInput, "query"), {
        backlog: [],
      });

      const mountedInputs = [
        { input: { query: "   " }, enabled: true },
        { input: { query: "needle", projectId: "project-2" }, enabled: true },
        { input: { query: "closed palette" }, enabled: false },
      ];
      const subscriptions = mountedInputs.map(({ input, enabled }) => {
        const key = getQueryKey(trpc.search.everything, input, "query");
        const data = { backlog: [] };
        queryClient.setQueryData(key, data);
        const observer = new QueryObserver(queryClient, {
          queryKey: key,
          queryFn: () => Promise.resolve(data),
          staleTime: Infinity,
          enabled,
        });
        return observer.subscribe(() => undefined);
      });

      const queryTaskGroups = vi.fn();
      const utils = {
        task: {
          sidebarSources: { invalidate: vi.fn().mockResolvedValue(undefined) },
          goalBacklog: { invalidate: vi.fn().mockResolvedValue(undefined) },
        },
        project: { managerHome: { invalidate: vi.fn().mockResolvedValue(undefined) } },
        client: { search: { taskGroups: { query: queryTaskGroups } } },
      } satisfies TaskListSignalUtils;

      try {
        await reconcileTaskListSignal(queryClient, utils, "project-1");
        expect(queryTaskGroups).not.toHaveBeenCalled();
      } finally {
        for (const unsubscribe of subscriptions) unsubscribe();
        queryClient.clear();
      }
    });
  });

  describe("project membership Done gate", () => {
    const listKey = getQueryKey(trpc.project.list, undefined, "query");
    const doneKeys = (projectId: string) => [
      getQueryKey(trpc.task.countDone, { projectId, kinds: ["regular"] }, "query"),
      getQueryKey(trpc.task.listDone, { projectId, kinds: ["regular"] }, "query"),
    ];
    interface ListRow {
      id: string;
    }

    function deferred<T>() {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>((done) => {
        resolve = done;
      });
      return { promise, resolve };
    }

    /** Sidebar mounted on a cached list of A and B; the deleted B is still rendered. */
    function mountSidebar(
      fetchList: (() => Promise<ListRow[]>) | null,
      options: {
        retry?: number;
        failDone?: (projectId: string) => boolean;
        installGate?: boolean;
      } = {},
    ) {
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: options.retry ?? false, retryDelay: 0 } },
      });
      queryClient.mount();
      if (options.installGate ?? true) installProjectMembershipDoneGate(queryClient);
      const unsubscribes: (() => void)[] = [];
      if (fetchList !== null) {
        queryClient.setQueryData(listKey, [{ id: "A" }, { id: "B" }]);
        const list = new QueryObserver(queryClient, {
          queryKey: listKey,
          queryFn: fetchList,
          staleTime: Infinity,
        });
        unsubscribes.push(list.subscribe(() => undefined));
      }
      const doneFetches: string[] = [];
      for (const projectId of ["A", "B"]) {
        for (const queryKey of doneKeys(projectId)) {
          queryClient.setQueryData(queryKey, { total: 0, scoped: 0 });
          const done = new QueryObserver(queryClient, {
            queryKey,
            queryFn: () => {
              if (options.failDone?.(projectId)) return Promise.reject(new Error("transport lost"));
              doneFetches.push(projectId);
              return Promise.resolve({ total: 0, scoped: 0 });
            },
            staleTime: Infinity,
          });
          unsubscribes.push(done.subscribe(() => undefined));
        }
      }
      return {
        queryClient,
        doneFetches,
        dispose: () => {
          for (const unsubscribe of unsubscribes) unsubscribe();
          queryClient.clear();
          queryClient.unmount();
          onlineManager.setOnline(true);
        },
      };
    }

    const signalUtils = () =>
      ({
        task: {
          sidebarSources: { invalidate: vi.fn().mockResolvedValue(undefined) },
          goalBacklog: { invalidate: vi.fn().mockResolvedValue(undefined) },
        },
        project: { managerHome: { invalidate: vi.fn().mockResolvedValue(undefined) } },
        client: { search: { taskGroups: { query: vi.fn() } } },
      }) satisfies TaskListSignalUtils;

    it("refetches project.list before Done reads, and only for projects it still lists", async () => {
      const held = deferred<ListRow[]>();
      const { queryClient, doneFetches, dispose } = mountSidebar(() => held.promise);
      try {
        await markProjectMembershipChanged(queryClient);
        const refresh = refreshProjectMembershipThenDoneReads(queryClient);
        await vi.waitFor(() => {
          expect(queryClient.getQueryState(listKey)?.fetchStatus).toBe("fetching");
        });
        expect(doneFetches).toEqual([]);

        held.resolve([{ id: "A" }]);
        await refresh;
        expect(doneFetches).toEqual(["A", "A"]);
      } finally {
        dispose();
      }
    });

    it("sends no Done read on a rejected list refetch, and runs the owed one on the next success", async () => {
      let fail = true;
      const { queryClient, doneFetches, dispose } = mountSidebar(() =>
        fail ? Promise.reject(new Error("server down")) : Promise.resolve([{ id: "A" }]),
      );
      try {
        await markProjectMembershipChanged(queryClient);
        await refreshProjectMembershipThenDoneReads(queryClient);
        expect(queryClient.getQueryState(listKey)?.status).toBe("error");
        expect(queryClient.getQueryData(listKey)).toEqual([{ id: "A" }, { id: "B" }]);
        expect(doneFetches).toEqual([]);

        fail = false;
        await queryClient.refetchQueries({ queryKey: listKey });
        await vi.waitFor(() => {
          expect(doneFetches).toEqual(["A", "A"]);
        });
      } finally {
        dispose();
      }
    });

    it("holds a Done-affecting signal until the list response lands", async () => {
      const held = deferred<ListRow[]>();
      const { queryClient, doneFetches, dispose } = mountSidebar(() => held.promise);
      try {
        // A `taskListChanged` between the deletion signal and its 200 ms flush.
        await markProjectMembershipChanged(queryClient);
        await reconcileTaskListSignal(queryClient, signalUtils(), "A");
        expect(doneFetches).toEqual([]);

        // Another one while the flush's list response is held.
        const refresh = refreshProjectMembershipThenDoneReads(queryClient);
        await vi.waitFor(() => {
          expect(queryClient.getQueryState(listKey)?.fetchStatus).toBe("fetching");
        });
        let reconciled = false;
        const reconcile = reconcileTaskListSignal(queryClient, signalUtils(), "A").then(() => {
          reconciled = true;
        });
        await Promise.resolve();
        expect(reconciled).toBe(false);
        expect(doneFetches).toEqual([]);

        held.resolve([{ id: "A" }]);
        await Promise.all([refresh, reconcile]);
        expect(doneFetches).toEqual(["A", "A"]);
      } finally {
        dispose();
      }
    });

    it("keeps reconnect catch-up's broad invalidation off project.list and Done reads", async () => {
      expect(isProjectMembershipGatedQuery(listKey)).toBe(true);
      for (const key of doneKeys("A")) expect(isProjectMembershipGatedQuery(key)).toBe(true);
      expect(
        isProjectMembershipGatedQuery(getQueryKey(trpc.project.listForAccount, undefined, "query")),
      ).toBe(false);
      expect(
        isProjectMembershipGatedQuery(
          getQueryKey(trpc.task.sidebarSources, { projectId: "A" }, "query"),
        ),
      ).toBe(false);

      // Deleted while disconnected: no `projectListChanged` frame replays.
      const held = deferred<ListRow[]>();
      const { queryClient, doneFetches, dispose } = mountSidebar(() => held.promise);
      try {
        const refresh = refreshProjectMembershipThenDoneReads(queryClient);
        await vi.waitFor(() => {
          expect(queryClient.getQueryState(listKey)?.fetchStatus).toBe("fetching");
        });
        expect(doneFetches).toEqual([]);
        held.resolve([{ id: "A" }]);
        await refresh;
        expect(doneFetches).toEqual(["A", "A"]);
      } finally {
        dispose();
      }
    });

    it("does not let a list fetch started before the membership change confirm it", async () => {
      const first = deferred<ListRow[]>();
      const second = deferred<ListRow[]>();
      let calls = 0;
      const { queryClient, doneFetches, dispose } = mountSidebar(() =>
        ++calls === 1 ? first.promise : second.promise,
      );
      try {
        await invalidateListedProjectDoneReads(queryClient);
        expect([...doneFetches].sort()).toEqual(["A", "A", "B", "B"]);
        doneFetches.length = 0;

        const stale = queryClient.refetchQueries({ queryKey: listKey });
        await vi.waitFor(() => {
          expect(queryClient.getQueryState(listKey)?.fetchStatus).toBe("fetching");
        });
        await markProjectMembershipChanged(queryClient);
        const owed = invalidateListedProjectDoneReads(queryClient);
        first.resolve([{ id: "A" }, { id: "B" }]);
        await Promise.all([stale, owed]);
        expect(doneFetches).toEqual([]);

        const refresh = refreshProjectMembershipThenDoneReads(queryClient);
        second.resolve([{ id: "A" }]);
        await refresh;
        expect(doneFetches).toEqual(["A", "A"]);
      } finally {
        dispose();
      }
    });

    it("releases the ordered refresh when its list request pauses mid-flight", async () => {
      let calls = 0;
      const { queryClient, doneFetches, dispose } = mountSidebar(
        () => {
          calls += 1;
          if (calls > 1) return Promise.resolve([{ id: "A" }]);
          onlineManager.setOnline(false);
          return Promise.reject(new Error("transport lost"));
        },
        { retry: 1 },
      );
      try {
        await markProjectMembershipChanged(queryClient);
        await refreshProjectMembershipThenDoneReads(queryClient);
        expect(queryClient.getQueryState(listKey)?.fetchStatus).toBe("paused");
        expect(doneFetches).toEqual([]);

        onlineManager.setOnline(true);
        await vi.waitFor(() => {
          expect(queryClient.getQueryState(listKey)?.fetchStatus).toBe("idle");
          expect(doneFetches.length).toBeGreaterThan(0);
        });
        expect(new Set(doneFetches)).toEqual(new Set(["A"]));
      } finally {
        dispose();
      }
    });

    it("cancels a paused Done retry so connectivity recovery cannot send it before the list confirms", async () => {
      const held = deferred<ListRow[]>();
      let failB = true;
      const { queryClient, doneFetches, dispose } = mountSidebar(() => held.promise, {
        retry: 1,
        failDone: (projectId) => {
          if (projectId !== "B" || !failB) return false;
          failB = false;
          onlineManager.setOnline(false);
          return true;
        },
      });
      const countB = doneKeys("B")[0] ?? [];
      try {
        // B's count is in flight when the transport drops; its retry pauses.
        void queryClient.refetchQueries({ queryKey: countB });
        await vi.waitFor(() => {
          expect(failB).toBe(false);
          expect(queryClient.getQueryState(countB)?.fetchStatus).toBe("idle");
        });

        // B is deleted while offline. Recovery refreshes the list first.
        onlineManager.setOnline(true);
        await vi.waitFor(() => {
          expect(queryClient.getQueryState(listKey)?.fetchStatus).toBe("fetching");
        });
        expect(doneFetches).toEqual([]);

        held.resolve([{ id: "A" }]);
        await vi.waitFor(() => {
          expect(doneFetches).toEqual(["A", "A"]);
        });
      } finally {
        dispose();
      }
    });

    it("cancels a Done read that paused before the gate was installed", async () => {
      const held = deferred<ListRow[]>();
      const { queryClient, doneFetches, dispose } = mountSidebar(() => held.promise, {
        installGate: false,
      });
      const countB = doneKeys("B")[0] ?? [];
      try {
        onlineManager.setOnline(false);
        void queryClient.refetchQueries({ queryKey: countB });
        expect(queryClient.getQueryState(countB)?.fetchStatus).toBe("paused");

        installProjectMembershipDoneGate(queryClient);
        await vi.waitFor(() => {
          expect(queryClient.getQueryState(countB)?.fetchStatus).toBe("idle");
        });

        onlineManager.setOnline(true);
        await vi.waitFor(() => {
          expect(queryClient.getQueryState(listKey)?.fetchStatus).toBe("fetching");
        });
        expect(doneFetches).toEqual([]);

        held.resolve([{ id: "A" }]);
        await vi.waitFor(() => {
          expect(doneFetches).toEqual(["A", "A"]);
        });
      } finally {
        dispose();
      }
    });

    it("invalidates every Done read when no project list is on screen", async () => {
      const { queryClient, doneFetches, dispose } = mountSidebar(null);
      try {
        await invalidateListedProjectDoneReads(queryClient);
        expect([...doneFetches].sort()).toEqual(["A", "A", "B", "B"]);
      } finally {
        dispose();
      }
    });

    it("drops owed Done reads on a client cache reset", async () => {
      const held = deferred<ListRow[]>();
      const { queryClient, doneFetches, dispose } = mountSidebar(() => held.promise);
      try {
        await markProjectMembershipChanged(queryClient);
        await invalidateListedProjectDoneReads(queryClient);
        resetClientCacheGeneration();
        const refetch = queryClient.refetchQueries({ queryKey: listKey });
        held.resolve([{ id: "A" }]);
        await refetch;
        expect(doneFetches).toEqual([]);
      } finally {
        dispose();
      }
    });
  });

  describe("documentChanged search refresh", () => {
    it("invalidates searches that can show the project's documents, not blank or other-project ones", async () => {
      const queryClient = new QueryClient();
      const keyOf = (input: { query: string; projectId?: string }) =>
        getQueryKey(trpc.search.everything, input, "query");
      const inputs = {
        accountWide: { query: "needle" },
        sameProject: { query: "needle", projectId: "project-1" },
        otherProject: { query: "needle", projectId: "project-2" },
        blank: { query: "  " },
      };
      for (const input of Object.values(inputs)) {
        queryClient.setQueryData(keyOf(input), { documents: [] });
      }
      try {
        await invalidateDocumentSearches(queryClient, "project-1");
        const invalidated = (input: { query: string; projectId?: string }) =>
          queryClient.getQueryState(keyOf(input))?.isInvalidated;
        expect(invalidated(inputs.accountWide)).toBe(true);
        expect(invalidated(inputs.sameProject)).toBe(true);
        expect(invalidated(inputs.otherProject)).toBe(false);
        expect(invalidated(inputs.blank)).toBe(false);
      } finally {
        queryClient.clear();
      }
    });
  });

  describe("reconcileTaskLists", () => {
    /** One empty page that advances the cursor and ends the loop. */
    const emptyPage = (nextCursor: number) => ({
      items: [],
      deletedItems: [],
      nextCursor,
      throughCursor: nextCursor,
      hasMore: false,
      resync: false,
    });

    const listKey = (projectId: string) =>
      getQueryKey(trpc.task.list, { projectId, kinds: ["regular"] as const }, "query");

    // The sidebar mounts one `useNormalizedTaskList` per project (the Tasks pane
    // is always mounted, CSS-hidden under another mode), so a viewer with four
    // projects has four observed lists and a reconnect legitimately pages all
    // four — their rows are on screen. What gets skipped is only an entry whose
    // pane actually unmounted and that the three-day `gcTime` left behind.
    it("pages every observed project and stales a released one", async () => {
      const queryClient = new QueryClient();
      const activeKey = listKey("p-active");
      const secondActiveKey = listKey("p-active-2");
      const idleKey = listKey("p-idle");
      // A `task.list` instance mounted with no active route — a real cache entry
      // that is not a real project (see the `""` note in `reconcileTaskLists`).
      const routelessKey = listKey("");

      queryClient.setQueryData(activeKey, []);
      queryClient.setQueryData(secondActiveKey, []);
      queryClient.setQueryData(idleKey, []);
      queryClient.setQueryData(routelessKey, []);

      const unsubscribes = [activeKey, secondActiveKey].map((queryKey) =>
        new QueryObserver(queryClient, {
          queryKey,
          queryFn: () => Promise.resolve([]),
          staleTime: Infinity,
        }).subscribe(() => undefined),
      );

      const fetchPage = vi.fn().mockResolvedValue(emptyPage(42));
      const utils = {
        task: { listCardChanges: { fetch: fetchPage } },
        client: { task: { list: { query: vi.fn() } } },
      } satisfies TaskListReconcileUtils;

      const writes: { projectId: string; cursor: number }[] = [];
      const cursorStore: TaskCardCursorStore = {
        read: () => Promise.resolve(7),
        write: (projectId, cursor) => {
          writes.push({ projectId, cursor });
          return Promise.resolve();
        },
      };

      try {
        await reconcileTaskLists(queryClient, utils, cursorStore);

        // One page loop per observed project — not one for "the current project".
        expect(
          fetchPage.mock.calls.map(([arg]) => (arg as { projectId: string }).projectId),
        ).toEqual(expect.arrayContaining(["p-active", "p-active-2"]));
        expect(fetchPage).toHaveBeenCalledTimes(2);
        expect(fetchPage).toHaveBeenCalledWith(
          {
            projectId: "p-active",
            afterCursor: 7,
            limit: 128,
            resyncCapable: true,
          },
          { staleTime: 0 },
        );
        expect(writes.map((w) => w.projectId).sort()).toEqual(["p-active", "p-active-2"]);
        // The released entry keeps its durable cursor, so it replays from where
        // it left off the next time it mounts...
        expect(writes.some((w) => w.projectId === "p-idle")).toBe(false);
        // ...and refetches on that mount rather than painting pre-outage data
        // from inside the 10s staleTime.
        expect(queryClient.getQueryState(idleKey)?.isInvalidated).toBe(true);
        expect(queryClient.getQueryState(activeKey)?.isInvalidated).toBe(false);
      } finally {
        for (const unsubscribe of unsubscribes) unsubscribe();
        queryClient.clear();
      }
    });

    it("reads every pass's page from the server, not a fresh cached page", async () => {
      // The app's default staleTime: a page cached by the previous pass for the
      // same cursor is still fresh when the next pass asks for it.
      const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: 10_000 } } });
      const key = listKey("p-retry");
      queryClient.setQueryData(key, []);
      const unsubscribe = new QueryObserver(queryClient, {
        queryKey: key,
        queryFn: () => Promise.resolve([]),
        staleTime: Infinity,
      }).subscribe(() => undefined);
      const server = vi
        .fn<() => ReturnType<typeof emptyPage>>()
        .mockReturnValueOnce(emptyPage(7))
        .mockReturnValueOnce(emptyPage(9));
      const client = createTRPCClient<AppRouter>({
        links: [
          () => () =>
            observable((observer) => {
              observer.next({ result: { data: server() } });
              observer.complete();
            }),
        ],
      });
      // The production `fetch`: it goes through the QueryClient cache.
      const utils: TaskListReconcileUtils = {
        task: createTRPCQueryUtils<AppRouter>({ queryClient, client }).task,
        client,
      };
      const writes: number[] = [];
      const cursorStore: TaskCardCursorStore = {
        // Both passes start from one cursor: a retry after a failed pass, or a
        // reconnect after a pass that found nothing.
        read: () => Promise.resolve(7),
        write: (_projectId, cursor) => {
          writes.push(cursor);
          return Promise.resolve();
        },
      };

      try {
        await reconcileTaskLists(queryClient, utils, cursorStore);
        await reconcileTaskLists(queryClient, utils, cursorStore);
        expect(server).toHaveBeenCalledTimes(2);
        expect(writes).toEqual([7, 9]);
      } finally {
        unsubscribe();
        queryClient.clear();
      }
    });

    it("refetches every observed list canonically when the page signals resync", async () => {
      const queryClient = new QueryClient();
      const key = listKey("p-resync");
      const stale = taskEntityFixture("stale", { number: 1, version: 3 });
      const kept = taskEntityFixture("kept", { number: 2, version: 4 });
      queryClient.setQueryData(key, [stale, kept]);
      const unsubscribe = new QueryObserver(queryClient, {
        queryKey: key,
        queryFn: () => Promise.resolve([]),
        staleTime: Infinity,
      }).subscribe(() => undefined);
      // The stale card's delete marker is pruned: the page cannot report it.
      const fetchPage = vi.fn().mockResolvedValue({ ...emptyPage(9), resync: true });
      const canonical = vi.fn().mockResolvedValue([kept]);
      const utils = {
        task: { listCardChanges: { fetch: fetchPage } },
        client: { task: { list: { query: canonical } } },
      } satisfies TaskListReconcileUtils;
      const writes: number[] = [];

      try {
        await reconcileTaskLists(queryClient, utils, {
          read: () => Promise.resolve(1),
          write: (_projectId, cursor) => {
            writes.push(cursor);
            return Promise.resolve();
          },
        });
        expect(fetchPage).toHaveBeenCalledWith(expect.objectContaining({ resyncCapable: true }), {
          staleTime: 0,
        });
        expect(canonical).toHaveBeenCalledOnce();
        expect(queryClient.getQueryData(key)).toEqual([kept]);
        expect(writes).toEqual([9]);
      } finally {
        unsubscribe();
        queryClient.clear();
      }
    });

    it("does nothing when no task list is mounted", async () => {
      const queryClient = new QueryClient();
      queryClient.setQueryData(listKey("p-idle"), []);

      const fetchPage = vi.fn();
      const utils = {
        task: { listCardChanges: { fetch: fetchPage } },
        client: { task: { list: { query: vi.fn() } } },
      } satisfies TaskListReconcileUtils;

      try {
        await reconcileTaskLists(queryClient, utils, {
          read: () => Promise.resolve(0),
          write: () => Promise.resolve(),
        });
        expect(fetchPage).not.toHaveBeenCalled();
      } finally {
        queryClient.clear();
      }
    });
  });

  describe("projectChanged slug refs", () => {
    it("refetches a loaded Result view and invalidates only the renamed project's ref views", async () => {
      const queryClient = new QueryClient();
      const keys = (projectId: string) => [
        getQueryKey(trpc.project.getResultView, { projectId, resultId: "result-1" }, "query"),
        getQueryKey(trpc.task.resultSlice, { projectId, taskId: "task-1" }, "query"),
        getQueryKey(trpc.task.validationSlice, { projectId, taskId: "task-1" }, "query"),
        getQueryKey(trpc.task.documentsSlice, { projectId, taskId: "task-1" }, "query"),
      ];
      const renamed = keys("project-1");
      const other = keys("project-2");
      for (const key of [...renamed, ...other]) queryClient.setQueryData(key, { ref: "old" });
      const [resultViewKey] = renamed;
      if (!resultViewKey) throw new Error("Result view key missing");
      const fetchResultView = vi.fn().mockResolvedValue({ ref: "unc://renamed/result/1" });
      const observer = new QueryObserver(queryClient, {
        queryKey: resultViewKey,
        queryFn: fetchResultView,
        staleTime: Infinity,
      });
      const unsubscribe = observer.subscribe(() => undefined);
      try {
        await invalidateProjectSlugRefViews(queryClient, "project-1");

        expect(fetchResultView).toHaveBeenCalledOnce();
        expect(queryClient.getQueryData(resultViewKey)).toEqual({ ref: "unc://renamed/result/1" });
        for (const key of renamed.slice(1)) {
          expect(queryClient.getQueryState(key)?.isInvalidated).toBe(true);
        }
        for (const key of other) {
          expect(queryClient.getQueryState(key)?.isInvalidated).toBe(false);
        }
      } finally {
        unsubscribe();
        queryClient.clear();
      }
    });
  });
});

describe("task navigation identity", () => {
  it("accepts only the latest exact destination, including return visits", () => {
    const first = { id: 1, href: "/a/p/1" };
    const second = { id: 2, href: "/a/p/2" };
    const returned = { id: 3, href: "/a/p/1" };
    expect(sameTaskNavigation(first, first)).toBe(true);
    expect(sameTaskNavigation(second, first)).toBe(false);
    expect(sameTaskNavigation(returned, first)).toBe(false);
    expect(sameTaskNavigation(returned, returned)).toBe(true);
    expect(sameTaskNavigation(returned, { ...returned, href: "/a/p/1?planId=2" })).toBe(false);
    expect(sameTaskNavigation(null, returned)).toBe(false);
  });
});
