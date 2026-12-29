import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { useTaskResultView } from "@/hooks/use-task-result-view";

const resultQueries = vi.hoisted(() => ({
  snapshot: vi.fn(() => ({ data: {} as object | null })),
  actions: vi.fn(() => ({ data: { availableActions: [] } })),
  result: vi.fn(() => ({ data: { currentResult: null, winningAcceptedResult: null } })),
  freshness: vi.fn(),
}));
vi.mock("@/components/providers", () => ({
  trpc: {
    task: {
      actions: { useQuery: resultQueries.actions },
      resultSlice: { useQuery: resultQueries.result },
    },
  },
}));
vi.mock("@/hooks/use-task-entity-cache", () => ({
  useNormalizedTaskSnapshot: resultQueries.snapshot,
}));
vi.mock("@/hooks/use-task-slice-freshness", () => ({
  useTaskSliceFreshness: resultQueries.freshness,
}));
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  QueryClient,
  QueryObserver,
  type InvalidateOptions,
  type QueryKey,
} from "@tanstack/react-query";
import { createTRPCClient } from "@trpc/client";
import superjson from "superjson";
import { createAppTrpcLinks } from "@/lib/trpc-links";
import type { AppRouter } from "@/server/trpc/router";
import { taskEntitySliceInvalidationTargets } from "@/hooks/use-apply-task-entity-frame";
import {
  getTaskSliceInvalidationCoalescer,
  TaskSliceInvalidationCoalescer,
} from "@/lib/task-slice-invalidation-coalescer";
import type { TaskEntityLazySlice } from "@/lib/task-entity-frame";
import {
  bindResultReviewTarget,
  entityPacedRead,
  materializeTaskEntityReferences,
} from "@/hooks/use-task-heavy-slices";

describe("task-entity-slice-invalidation", () => {
  function utilsFixture() {
    const invalidator = () => ({ invalidate: vi.fn(() => Promise.resolve()) });
    return {
      task: {
        planSlice: invalidator(),
        todoSlice: invalidator(),
        resultSlice: invalidator(),
        artifactSlice: invalidator(),
        agentSlice: invalidator(),
        agentCommandAttempts: invalidator(),
        joinableRolesSlice: invalidator(),
        findingDecisionCards: invalidator(),
        validationSlice: invalidator(),
        getValidationTarget: invalidator(),
        taskMetaSlice: invalidator(),
        channels: { list: invalidator() },
        runtimeSlice: invalidator(),
        goalSlice: invalidator(),
        documentsSlice: invalidator(),
        uncoverSlice: invalidator(),
        projectSetupSlice: invalidator(),
        childrenSlice: invalidator(),
      },
      project: { getResultView: invalidator() },
      memory: { taskChanges: invalidator(), taskChangeSummaries: invalidator() },
    };
  }
  const scope = { projectId: "project", taskId: "task" };
  describe("per-frame query invalidation dedupe", () => {
    const coalescerForFrame = (client: QueryClient) => getTaskSliceInvalidationCoalescer(client);
    async function flushFrame(
      coalescer: ReturnType<typeof coalescerForFrame>,
      utils: ReturnType<typeof utilsFixture>,
      ...slices: TaskEntityLazySlice[]
    ) {
      await Promise.all(
        slices
          .flatMap((slice) => taskEntitySliceInvalidationTargets(utils, scope, slice))
          .map((target) => coalescer.enqueue(target)),
      );
    }
    const invalidateOptions = { cancelRefetch: false };
    let coalescer: ReturnType<typeof coalescerForFrame>;
    beforeEach(() => {
      coalescer = coalescerForFrame(new QueryClient());
    });
    afterEach(() => coalescer.stop());
    it("maps agents plus usage to one shared agentSlice invalidation", async () => {
      const utils = utilsFixture();
      await flushFrame(coalescer, utils, "agents", "usage");
      expect(utils.task.agentSlice.invalidate).toHaveBeenCalledTimes(1);
      expect(utils.task.agentSlice.invalidate).toHaveBeenCalledWith(
        scope,
        undefined,
        invalidateOptions,
      );
      expect(utils.task.agentCommandAttempts.invalidate).toHaveBeenCalledTimes(1);
      expect(utils.task.agentCommandAttempts.invalidate).toHaveBeenCalledWith(
        scope,
        undefined,
        invalidateOptions,
      );
      expect(utils.task.joinableRolesSlice.invalidate).not.toHaveBeenCalled();
    });
    it("leaves pending agent command attempts alone on a usage-only frame", async () => {
      const utils = utilsFixture();
      await flushFrame(coalescer, utils, "usage");
      expect(utils.task.agentSlice.invalidate).toHaveBeenCalledTimes(1);
      expect(utils.task.agentCommandAttempts.invalidate).not.toHaveBeenCalled();
    });
    it("invalidates the exact task's Uncover slice without touching adjacent resources", async () => {
      const utils = utilsFixture();
      await flushFrame(coalescer, utils, "uncover");
      expect(utils.task.uncoverSlice.invalidate).toHaveBeenCalledExactlyOnceWith(
        scope,
        undefined,
        invalidateOptions,
      );
      expect(utils.task.documentsSlice.invalidate).not.toHaveBeenCalled();
      expect(utils.task.taskMetaSlice.invalidate).not.toHaveBeenCalled();
    });
    it("routes the joinableRoles slice to its own query", async () => {
      const utils = utilsFixture();
      await flushFrame(coalescer, utils, "joinableRoles");
      expect(utils.task.joinableRolesSlice.invalidate).toHaveBeenCalledWith(
        scope,
        undefined,
        invalidateOptions,
      );
      expect(utils.task.agentSlice.invalidate).not.toHaveBeenCalled();
    });
    it("refreshes rollover metadata alone and preserves a combined channel update", async () => {
      const utils = utilsFixture();
      await flushFrame(coalescer, utils, "rollover");
      expect(utils.task.taskMetaSlice.invalidate).toHaveBeenCalledExactlyOnceWith(
        scope,
        undefined,
        invalidateOptions,
      );
      expect(utils.task.channels.list.invalidate).not.toHaveBeenCalled();
      vi.clearAllMocks();
      await flushFrame(coalescer, utils, "rollover", "taskMeta");
      expect(utils.task.taskMetaSlice.invalidate).toHaveBeenCalledOnce();
      expect(utils.task.channels.list.invalidate).toHaveBeenCalledExactlyOnceWith(
        {
          taskId: scope.taskId,
        },
        undefined,
        invalidateOptions,
      );
    });
    it("dedupes overlapping taskMeta and goal dispatchability targets within each frame", async () => {
      const utils = utilsFixture();
      await flushFrame(coalescer, utils, "taskMeta", "goal");
      expect(utils.task.taskMetaSlice.invalidate).toHaveBeenCalledTimes(1);
      expect(utils.task.goalSlice.invalidate).toHaveBeenCalledTimes(1);
      await flushFrame(coalescer, utils, "goal");
      expect(utils.task.taskMetaSlice.invalidate).toHaveBeenCalledTimes(2);
      expect(utils.task.goalSlice.invalidate).toHaveBeenCalledTimes(2);
    });
  });
});

describe("task-slice-invalidation-coalescer", () => {
  const scope = { projectId: "project", taskId: "task" };
  const agentKey = [["task", "agentSlice"], { input: scope, type: "query" }];
  let client: QueryClient;
  let coalescer: TaskSliceInvalidationCoalescer;
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    coalescer = new TaskSliceInvalidationCoalescer(client);
  });
  afterEach(() => {
    coalescer.stop();
    client.clear();
    vi.useRealTimers();
  });

  function deferredFetch() {
    let resolve: () => void = () => undefined;
    const done = client.query({
      queryKey: agentKey,
      queryFn: () =>
        new Promise<{ viewVersion: number }>((settle) => {
          resolve = () => {
            settle({ viewVersion: 1 });
          };
        }),
    });
    return {
      resolve: () => {
        resolve();
      },
      done,
    };
  }

  function invalidators() {
    const calls: { path: string; options: InvalidateOptions | undefined }[] = [];
    const record = (path: string) => ({
      invalidate: vi.fn((_input?: object, _filters?: undefined, options?: InvalidateOptions) => {
        calls.push({ path, options });
        return Promise.resolve();
      }),
    });
    const names = [
      "planSlice",
      "todoSlice",
      "resultSlice",
      "artifactSlice",
      "agentSlice",
      "agentCommandAttempts",
      "joinableRolesSlice",
      "findingDecisionCards",
      "validationSlice",
      "getValidationTarget",
      "taskMetaSlice",
      "runtimeSlice",
      "goalSlice",
      "documentsSlice",
      "uncoverSlice",
      "projectSetupSlice",
      "childrenSlice",
    ] as const;
    const utils = {
      task: {
        ...(Object.fromEntries(names.map((name) => [name, record(`task.${name}`)])) as Record<
          (typeof names)[number],
          ReturnType<typeof record>
        >),
        channels: { list: record("task.channels.list") },
      },
      project: { getResultView: record("project.getResultView") },
      memory: {
        taskChanges: record("memory.taskChanges"),
        taskChangeSummaries: record("memory.taskChangeSummaries"),
      },
    };
    const frame = (slices: TaskEntityLazySlice[]) => {
      for (const slice of slices)
        for (const target of taskEntitySliceInvalidationTargets(utils, scope, slice))
          void coalescer.enqueue(target);
    };
    return { calls, frame };
  }

  it("refetches each slice once for the reported +0/+100/+300ms burst", async () => {
    const { calls, frame } = invalidators();
    frame(["agents", "taskMeta"]);
    await vi.advanceTimersByTimeAsync(100);
    frame(["agents", "results"]);
    await vi.advanceTimersByTimeAsync(200);
    frame(["usage", "taskMeta"]);
    await vi.advanceTimersByTimeAsync(249);
    expect(calls).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls.map((call) => call.path).sort()).toEqual(
      [
        "memory.taskChangeSummaries",
        "memory.taskChanges",
        "project.getResultView",
        "task.agentCommandAttempts",
        "task.agentSlice",
        "task.channels.list",
        "task.resultSlice",
        "task.taskMetaSlice",
      ].sort(),
    );
    for (const call of calls) expect(call.options).toEqual({ cancelRefetch: false });
    await vi.advanceTimersByTimeAsync(2000);
    expect(calls).toHaveLength(8);
  });

  it("refetches once for the burst when its slices are fetching as later frames arrive", async () => {
    const invalidate = vi.fn(() => Promise.resolve());
    const target = { key: "agents", queryKey: agentKey, invalidate };
    void coalescer.enqueue(target);
    await vi.advanceTimersByTimeAsync(100);
    const fetch = deferredFetch();
    void coalescer.enqueue(target);
    await vi.advanceTimersByTimeAsync(200);
    void coalescer.enqueue(target);
    await vi.advanceTimersByTimeAsync(250);
    // A fetch that started before the last frame is still open: one trailing
    // invalidation after it settles.
    expect(invalidate).not.toHaveBeenCalled();
    fetch.resolve();
    await fetch.done;
    await vi.advanceTimersByTimeAsync(0);
    expect(invalidate).toHaveBeenCalledTimes(1);
    expect(invalidate).toHaveBeenCalledWith({ cancelRefetch: false });
    await vi.advanceTimersByTimeAsync(2000);
    expect(invalidate).toHaveBeenCalledTimes(1);
  });

  it("flushes a continuous 200ms stream no later than 750ms after its first frame", async () => {
    const invalidate = vi.fn(() => Promise.resolve());
    const target = { key: "agents", queryKey: agentKey, invalidate };
    for (let frame = 0; frame < 4; frame++) {
      void coalescer.enqueue(target);
      await vi.advanceTimersByTimeAsync(frame < 3 ? 200 : 149);
    }
    expect(invalidate).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(invalidate).toHaveBeenCalledTimes(1);
  });

  it("lets a fetch started after the latest frame satisfy the queued slice", async () => {
    const invalidate = vi.fn(() => Promise.resolve());
    void coalescer.enqueue({ key: "agents", queryKey: agentKey, invalidate });
    await vi.advanceTimersByTimeAsync(100);
    const fetch = deferredFetch();
    await vi.advanceTimersByTimeAsync(200);
    fetch.resolve();
    await fetch.done;
    await vi.advanceTimersByTimeAsync(2000);
    expect(invalidate).not.toHaveBeenCalled();
  });

  it("fences fetch satisfaction by the latest merged frame, not the first", async () => {
    const invalidate = vi.fn(() => Promise.resolve());
    const target = { key: "agents", queryKey: agentKey, invalidate };
    void coalescer.enqueue(target);
    await vi.advanceTimersByTimeAsync(100);
    const fetch = deferredFetch();
    fetch.resolve();
    await fetch.done;
    await vi.advanceTimersByTimeAsync(100);
    void coalescer.enqueue(target);
    await vi.advanceTimersByTimeAsync(250);
    expect(invalidate).toHaveBeenCalledTimes(1);
  });

  it("whenIdle waits for the qualifying read and excludes post-fence enqueues of the same family", async () => {
    const invalidate = vi.fn(() => Promise.resolve());
    const later = Promise.withResolvers<undefined>();
    const invalidateLater = vi.fn(() => later.promise);
    const target = { key: "agents", queryKey: agentKey, invalidate };
    void coalescer.enqueue(target);
    const reached = vi.fn();
    const fenced = coalescer.whenIdle().then(reached);
    const fetch = deferredFetch();
    const subsequent = coalescer.enqueue({ ...target, invalidate: invalidateLater });
    await vi.advanceTimersByTimeAsync(250);
    expect(reached).not.toHaveBeenCalled();
    expect(invalidate).not.toHaveBeenCalled();
    expect(invalidateLater).not.toHaveBeenCalled();

    fetch.resolve();
    await fetch.done;
    await fenced;
    expect(reached).toHaveBeenCalledOnce();
    expect(invalidate).not.toHaveBeenCalled();
    expect(invalidateLater).toHaveBeenCalledOnce();
    later.resolve(undefined);
    await subsequent;
  });

  it("whenIdle spans a stale read and its held follow-up invalidation", async () => {
    const stale = deferredFetch();
    const followup = Promise.withResolvers<undefined>();
    const invalidate = vi.fn(() => followup.promise);
    void coalescer.enqueue({ key: "agents", queryKey: agentKey, invalidate });
    const reached = vi.fn();
    const fenced = coalescer.whenIdle().then(reached);
    await vi.advanceTimersByTimeAsync(250);
    expect(invalidate).not.toHaveBeenCalled();
    expect(reached).not.toHaveBeenCalled();
    stale.resolve();
    await stale.done;
    await vi.advanceTimersByTimeAsync(0);
    expect(invalidate).toHaveBeenCalledOnce();
    expect(reached).not.toHaveBeenCalled();
    followup.resolve(undefined);
    await fenced;
    expect(reached).toHaveBeenCalledOnce();
  });

  it("drops queued work on reset", async () => {
    const invalidate = vi.fn(() => Promise.resolve());
    const queued = coalescer.enqueue({ key: "agents", queryKey: agentKey, invalidate });
    coalescer.reset();
    await queued;
    await vi.advanceTimersByTimeAsync(2000);
    expect(invalidate).not.toHaveBeenCalled();
  });

  /** A mounted slice whose reads the test answers one by one. */
  function mountedSlice(name = "agentSlice") {
    const queryKey: QueryKey = [["task", name], { input: scope, type: "query" }];
    const starts: number[] = [];
    let open: PromiseWithResolvers<{ viewVersion?: number }> | undefined;
    const observer = new QueryObserver(client, {
      queryKey,
      staleTime: Infinity,
      queryFn: () => {
        starts.push(Date.now());
        open = Promise.withResolvers();
        return open.promise;
      },
    });
    const unsubscribe = observer.subscribe(() => undefined);
    const settle = async (act: (read: PromiseWithResolvers<{ viewVersion?: number }>) => void) => {
      if (!open) throw new Error(`no open read of ${name}`);
      const read = open;
      open = undefined;
      act(read);
      await vi.advanceTimersByTimeAsync(0);
    };
    return {
      queryKey,
      starts,
      unsubscribe,
      /** Answers the open read after `duration` ms. */
      answer: async (viewVersion: number | undefined, duration = 0) => {
        await vi.advanceTimersByTimeAsync(duration);
        await settle((read) => {
          read.resolve(viewVersion === undefined ? {} : { viewVersion });
        });
      },
      fail: async () => {
        await settle((read) => {
          read.reject(new Error("read failed"));
        });
      },
      target: (atVersion?: number) => ({
        key: name,
        queryKey,
        ...(atVersion === undefined ? {} : { atVersion }),
        invalidate: (options: InvalidateOptions) =>
          client.invalidateQueries({ queryKey, exact: true }, options),
      }),
    };
  }

  describe("version check", () => {
    it("skips a slice whose last response has the wanted version, and reads one behind it", async () => {
      const slice = mountedSlice();
      await slice.answer(5);
      await coalescerSettles(coalescer.enqueue(slice.target(5)));
      expect(slice.starts).toHaveLength(1);
      void coalescer.enqueue(slice.target(6));
      await vi.advanceTimersByTimeAsync(250);
      expect(slice.starts).toHaveLength(2);
    });

    it("accepts an older running read that returns the wanted version", async () => {
      const slice = mountedSlice();
      const queued = coalescer.enqueue(slice.target(5));
      await vi.advanceTimersByTimeAsync(300);
      await slice.answer(5);
      await queued;
      await vi.advanceTimersByTimeAsync(6000);
      expect(slice.starts).toHaveLength(1);
    });

    it("sends one follow-up when the older running read returns an earlier version", async () => {
      const slice = mountedSlice();
      void coalescer.enqueue(slice.target(5));
      await vi.advanceTimersByTimeAsync(300);
      void coalescer.enqueue(slice.target(6));
      await vi.advanceTimersByTimeAsync(300);
      await slice.answer(4);
      expect(slice.starts).toHaveLength(2);
      await slice.answer(6);
      await vi.advanceTimersByTimeAsync(6000);
      expect(slice.starts).toHaveLength(2);
    });

    it("does not count a version written into the cache", async () => {
      const slice = mountedSlice();
      await slice.answer(5);
      client.setQueryData(slice.queryKey, { viewVersion: 6 });
      void coalescer.enqueue(slice.target(6));
      await vi.advanceTimersByTimeAsync(250);
      expect(slice.starts).toHaveLength(2);
    });

    it("reads an invalidated slice again even at the wanted version", async () => {
      const slice = mountedSlice();
      await slice.answer(5);
      await client.invalidateQueries({ queryKey: slice.queryKey, refetchType: "none" });
      void coalescer.enqueue(slice.target(5));
      await vi.advanceTimersByTimeAsync(250);
      expect(slice.starts).toHaveLength(2);
    });

    it.each(["first", "last"])(
      "drops the version when the %s of two merged targets has none",
      async (unversioned) => {
        const slice = mountedSlice();
        await slice.answer(5);
        void coalescer.enqueue(slice.target(unversioned === "first" ? undefined : 5));
        void coalescer.enqueue(slice.target(unversioned === "last" ? undefined : 5));
        await vi.advanceTimersByTimeAsync(250);
        expect(slice.starts).toHaveLength(2);
      },
    );
  });

  describe("pause after a slow read", () => {
    it.each([
      { duration: 751, pause: 751 },
      { duration: 3000, pause: 3000 },
      { duration: 20_000, pause: 5000 },
    ])("waits $pause ms after a read of $duration ms", async ({ duration, pause }) => {
      const slice = mountedSlice();
      await slice.answer(5, duration);
      void coalescer.enqueue(slice.target(6));
      await vi.advanceTimersByTimeAsync(pause + 49);
      expect(slice.starts).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(slice.starts).toHaveLength(2);
    });

    it("adds no wait after a read of 750 ms", async () => {
      const slice = mountedSlice();
      await slice.answer(5, 750);
      void coalescer.enqueue(slice.target(6));
      await vi.advanceTimersByTimeAsync(250);
      expect(slice.starts).toHaveLength(2);
    });

    it("counts a failed read and ignores a canceled one", async () => {
      const failed = mountedSlice("planSlice");
      await vi.advanceTimersByTimeAsync(2000);
      await failed.fail();
      void coalescer.enqueue(failed.target(6));
      const canceled = mountedSlice("todoSlice");
      await vi.advanceTimersByTimeAsync(2000);
      await client.cancelQueries({ queryKey: canceled.queryKey });
      void coalescer.enqueue(canceled.target(6));
      await vi.advanceTimersByTimeAsync(49);
      expect(failed.starts).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(failed.starts).toHaveLength(2);
      expect(canceled.starts).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(200);
      expect(canceled.starts).toHaveLength(2);
    });

    it("merges two updates during one slow read into one follow-up", async () => {
      const slice = mountedSlice();
      void coalescer.enqueue(slice.target(6));
      await vi.advanceTimersByTimeAsync(1000);
      const second = coalescer.enqueue(slice.target(7));
      await slice.answer(5, 1000);
      await vi.advanceTimersByTimeAsync(2049);
      expect(slice.starts).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(slice.starts).toHaveLength(2);
      await slice.answer(7);
      await second;
      await vi.advanceTimersByTimeAsync(6000);
      expect(slice.starts).toHaveLength(2);
    });

    it("skips the pause for a slice nobody shows", async () => {
      const slice = mountedSlice();
      await slice.answer(5, 3000);
      slice.unsubscribe();
      void coalescer.enqueue(slice.target(6));
      await vi.advanceTimersByTimeAsync(250);
      expect(client.getQueryState(slice.queryKey)?.isInvalidated).toBe(true);
      expect(slice.starts).toHaveLength(1);
    });

    it.each([
      { apart: 30, together: true },
      { apart: 200, together: false },
    ])(
      "releases pauses that end $apart ms apart, none early (one tick: $together)",
      async ({ apart, together }) => {
        const first = mountedSlice("artifactSlice");
        const second = mountedSlice("resultSlice");
        await first.answer(5, 1000);
        const firstEnd = Date.now() + 1000;
        await second.answer(5, apart / 2);
        // Both the read and its pause are `apart / 2` longer.
        const secondEnd = firstEnd + apart;
        void coalescer.enqueue(first.target(6));
        void coalescer.enqueue(second.target(6));
        await vi.advanceTimersByTimeAsync(3000);
        const [started, other] = [first.starts[1] ?? 0, second.starts[1] ?? 0];
        expect(started).toBe(firstEnd + 50);
        expect(other).toBeGreaterThanOrEqual(secondEnd);
        expect(other).toBe(together ? started : secondEnd + 50);
      },
    );

    it("releases waiters without reading on reset", async () => {
      const slice = mountedSlice();
      await slice.answer(5, 3000);
      const queued = coalescer.enqueue(slice.target(6));
      await vi.advanceTimersByTimeAsync(1000);
      expect(coalescer.isQueued(slice.queryKey)).toBe(true);
      coalescer.reset();
      await queued;
      expect(coalescer.isQueued(slice.queryKey)).toBe(false);
      await vi.advanceTimersByTimeAsync(6000);
      expect(slice.starts).toHaveLength(1);
    });
  });

  it("starts an immediate target at once, together with a queued one of its key", async () => {
    const slice = mountedSlice();
    await slice.answer(5);
    const queued = coalescer.enqueue(slice.target(6));
    const immediate = coalescer.enqueue(slice.target(7), { immediate: true });
    expect(slice.starts).toHaveLength(2);
    await slice.answer(7);
    await Promise.all([queued, immediate]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(slice.starts).toHaveLength(2);
  });

  async function coalescerSettles(queued: Promise<void>) {
    await vi.advanceTimersByTimeAsync(250);
    await queued;
  }

  describe("HTTP requests for one artifact and result update", () => {
    interface HttpRequest {
      at: number;
      paths: string[];
      respond: (viewVersion: number) => Promise<void>;
    }

    /** Both slices mounted over the real link chain, with every response held. */
    function transport() {
      const requests: HttpRequest[] = [];
      const fetchImpl = ((input: RequestInfo | URL) => {
        const url = new URL(input instanceof Request ? input.url : input.toString());
        const paths = url.pathname.split("/trpc/")[1]?.split(",") ?? [];
        const response = Promise.withResolvers<Response>();
        requests.push({
          at: Date.now(),
          paths,
          respond: async (viewVersion) => {
            const body = { result: { data: superjson.serialize({ viewVersion }) } };
            response.resolve(Response.json(paths.map(() => body)));
            await turns();
          },
        });
        return response.promise;
      }) as typeof fetch;
      const trpc = createTRPCClient<AppRouter>({
        links: createAppTrpcLinks("http://test.local/api/trpc", fetchImpl, new Map()),
      });
      const mount = (name: "artifactSlice" | "resultSlice") => {
        const queryKey = [["task", name], { input: scope, type: "query" }];
        new QueryObserver<object>(client, {
          queryKey,
          staleTime: Infinity,
          queryFn: () => trpc.task[name].query(scope),
        }).subscribe(() => undefined);
        return {
          key: name,
          queryKey,
          atVersion: 6,
          invalidate: (options: InvalidateOptions) =>
            client.invalidateQueries({ queryKey, exact: true }, options),
        };
      };
      const update = (targets: ReturnType<typeof mount>[]) => {
        for (const target of targets) void coalescer.enqueue(target);
      };
      return { requests, mount, update };
    }

    /** Response parsing settles on the real event loop, which the fake clock leaves alone. */
    async function turns() {
      for (let turn = 0; turn < 10; turn += 1)
        await new Promise<void>((resolve) => {
          setImmediate(resolve);
        });
    }
    async function advance(ms: number) {
      await vi.advanceTimersByTimeAsync(ms);
      await turns();
    }
    const both = ["task.artifactSlice", "task.resultSlice"];

    it("sends one request right after the window when nothing holds the slices back", async () => {
      const { requests, mount, update } = transport();
      const targets = [mount("artifactSlice"), mount("resultSlice")];
      await advance(1);
      await requests[0]?.respond(5);
      const updatedAt = Date.now();
      update(targets);
      await advance(1000);
      expect(requests).toHaveLength(2);
      expect(requests[1]?.paths.sort()).toEqual(both);
      expect(requests[1]?.at).toBeLessThanOrEqual(updatedAt + 251);
    });

    it("sends one request after the pause when one slow request read both", async () => {
      const { requests, mount, update } = transport();
      const targets = [mount("artifactSlice"), mount("resultSlice")];
      await advance(2000);
      expect(requests).toHaveLength(1);
      await requests[0]?.respond(5);
      const endedAt = Date.now();
      update(targets);
      await advance(1990);
      expect(requests).toHaveLength(1);
      await advance(2000);
      expect(requests).toHaveLength(2);
      expect(requests[1]?.paths.sort()).toEqual(both);
      expect(requests[1]?.at).toBeGreaterThanOrEqual(endedAt + 1999);
    });

    it("sends results at once while an older artifact read runs, and artifacts once after it", async () => {
      const { requests, mount, update } = transport();
      const result = mount("resultSlice");
      await advance(1);
      await requests[0]?.respond(5);
      const artifacts = mount("artifactSlice");
      await advance(1);
      update([artifacts, result]);
      await advance(300);
      expect(requests.map((request) => request.paths)).toEqual([
        ["task.resultSlice"],
        ["task.artifactSlice"],
        ["task.resultSlice"],
      ]);
      await requests[1]?.respond(5);
      await advance(6000);
      expect(requests.map((request) => request.paths)).toEqual([
        ["task.resultSlice"],
        ["task.artifactSlice"],
        ["task.resultSlice"],
        ["task.artifactSlice"],
      ]);
    });
  });
});

describe("task-heavy-slice-version", () => {
  it("shows a slice read ahead of the resident entity only once the entity reaches its version", () => {
    const green = { viewVersion: 4, badge: "passing" };
    const red = { viewVersion: 5, badge: "failed" };
    // The red badge's read landed before the entity frame of its commit.
    expect(entityPacedRead(red, green, 4)).toBe(green);
    expect(entityPacedRead(red, green, 5)).toBe(red);
    expect(entityPacedRead(green, red, 6)).toBe(green);
    // Nothing shown yet, or no version to compare: the read shows at once.
    expect(entityPacedRead(red, undefined, 4)).toBe(red);
    expect(entityPacedRead(red, green, null)).toBe(red);
    expect(entityPacedRead(undefined, green, 4)).toBeUndefined();
  });

  describe("task heavy slice binding", () => {
    it("materializes goal child references from the normalized entity collection", () => {
      const fetched = [
        { id: "child-1", title: "response one" },
        { id: "child-2", title: "response two" },
      ];
      const resident = new Map([["child-1", { id: "child-1", title: "resident one" }]]);

      expect(
        materializeTaskEntityReferences(
          [{ id: "child-1" }, { id: "child-2" }, { id: "missing" }],
          fetched,
          (id) => resident.get(id),
        ),
      ).toEqual([
        { id: "child-1", title: "resident one" },
        { id: "child-2", title: "response two" },
      ]);
    });

    it("takes goal-child membership from the slice, not from what is resident", () => {
      // A child promoted to the backlog leaves the goal's slice response while its
      // entity stays resident — it is still on screen elsewhere. Membership comes
      // from the slice, so the promoted child drops out of the goal's list.
      const promoted = { id: "child-2", title: "promoted" };
      const remaining = [{ id: "child-1", title: "still a child" }];
      const resident = new Map([
        [promoted.id, promoted],
        ...remaining.map((c) => [c.id, c] as const),
      ]);

      expect(
        materializeTaskEntityReferences(remaining, remaining, (id) => resident.get(id)),
      ).toEqual(remaining);
    });

    it("binds result actions to the current result slice attempt", () => {
      const staleAttemptId = "attempt-1";
      const currentAttemptId = "attempt-2";
      const reject = {
        kind: "reject_deliverable",
        ownerKind: "result",
        ownerId: currentAttemptId,
      } as const;
      const accept = {
        kind: "accept_deliverable",
        ownerKind: "result",
        ownerId: currentAttemptId,
      } as const;

      expect(
        bindResultReviewTarget(
          { id: "result-1", currentAttemptId },
          {
            viewVersion: 9,
            availableActions: [
              { ...reject, ownerId: staleAttemptId },
              { ...accept, ownerId: staleAttemptId },
              reject,
              accept,
            ],
          },
        ),
      ).toEqual({
        resultId: "result-1",
        attemptId: currentAttemptId,
        action: reject,
        acceptAction: accept,
      });
    });

    it("follows review ownership from one attempt to the next", () => {
      // What DiffReview reads while it stays mounted. The old frozen
      // `snapshot.resultReviewTarget` kept attempt A here, the exact-owner lookup
      // missed, and the review submitted as null.
      const reject = (ownerId: string) =>
        ({ kind: "reject_deliverable", ownerKind: "result", ownerId }) as const;
      const result = (currentAttemptId: string) => ({ id: "result-1", currentAttemptId });

      expect(
        bindResultReviewTarget(result("attempt-1"), {
          viewVersion: 9,
          availableActions: [reject("attempt-1")],
        }),
      ).toMatchObject({ attemptId: "attempt-1", action: reject("attempt-1") });

      // The result slice moves to attempt B one frame before the actions do:
      // nothing binds, so the control hides instead of firing at the old attempt.
      expect(
        bindResultReviewTarget(result("attempt-2"), {
          viewVersion: 9,
          availableActions: [reject("attempt-1")],
        }),
      ).toBeNull();

      expect(
        bindResultReviewTarget(result("attempt-2"), {
          viewVersion: 10,
          availableActions: [reject("attempt-2")],
        }),
      ).toMatchObject({ attemptId: "attempt-2", action: reject("attempt-2") });
    });

    it("does not bind a result without an exact reject action", () => {
      expect(
        bindResultReviewTarget(
          { id: "result-1", currentAttemptId: "attempt-2" },
          {
            viewVersion: 9,
            availableActions: [
              {
                kind: "reject_deliverable",
                ownerKind: "result",
                ownerId: "attempt-1",
              },
            ],
          },
        ),
      ).toBeNull();
    });
  });
});

describe("focused Result transcript subscriptions", () => {
  it("uses only snapshot, actions and result with the shared freshness paths and poll policy", () => {
    vi.clearAllMocks();
    function Probe() {
      useTaskResultView("p", "t");
      return null;
    }
    renderToStaticMarkup(createElement(Probe));
    expect(resultQueries.snapshot).toHaveBeenCalledTimes(1);
    expect(resultQueries.actions).toHaveBeenCalledExactlyOnceWith(
      { projectId: "p", taskId: "t" },
      { enabled: true },
    );
    expect(resultQueries.result).toHaveBeenCalledExactlyOnceWith(
      { projectId: "p", taskId: "t" },
      {
        enabled: true,
        refetchInterval: expect.any(Function) as () => number | false,
      },
    );
    expect(resultQueries.freshness).toHaveBeenCalledWith({
      projectId: "p",
      taskId: "t",
      paths: ["task.snapshot", "task.actions", "task.resultSlice"],
    });
  });
  it("does not fetch Result data before the snapshot arrives", () => {
    vi.clearAllMocks();
    resultQueries.snapshot.mockReturnValueOnce({ data: null });
    function Probe() {
      expect(useTaskResultView("p", "t")).toBeNull();
      return null;
    }
    renderToStaticMarkup(createElement(Probe));
    expect(resultQueries.actions).toHaveBeenCalledWith(
      { projectId: "p", taskId: "t" },
      { enabled: false },
    );
    expect(resultQueries.result).toHaveBeenCalledWith(
      { projectId: "p", taskId: "t" },
      expect.objectContaining({ enabled: false }),
    );
  });
});
