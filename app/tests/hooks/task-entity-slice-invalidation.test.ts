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
import { QueryClient, type InvalidateOptions } from "@tanstack/react-query";
import {
  invalidateTaskEntitySliceQueries,
  taskEntitySliceInvalidationTargets,
} from "@/hooks/use-apply-task-entity-frame";
import { TaskSliceInvalidationCoalescer } from "@/lib/task-slice-invalidation-coalescer";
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
    it("maps agents plus usage to one shared agentSlice invalidation", async () => {
      const utils = utilsFixture();
      const targets = new Set<string>();
      await invalidateTaskEntitySliceQueries(utils, scope, "agents", targets);
      await invalidateTaskEntitySliceQueries(utils, scope, "usage", targets);
      expect(utils.task.agentSlice.invalidate).toHaveBeenCalledTimes(1);
      expect(utils.task.agentSlice.invalidate).toHaveBeenCalledWith(scope);
      expect(utils.task.agentCommandAttempts.invalidate).toHaveBeenCalledTimes(1);
      expect(utils.task.agentCommandAttempts.invalidate).toHaveBeenCalledWith(scope);
      expect(utils.task.joinableRolesSlice.invalidate).not.toHaveBeenCalled();
    });
    it("leaves pending agent command attempts alone on a usage-only frame", async () => {
      const utils = utilsFixture();
      await invalidateTaskEntitySliceQueries(utils, scope, "usage", new Set());
      expect(utils.task.agentSlice.invalidate).toHaveBeenCalledTimes(1);
      expect(utils.task.agentCommandAttempts.invalidate).not.toHaveBeenCalled();
    });
    it("invalidates the exact task's Uncover slice without touching adjacent resources", async () => {
      const utils = utilsFixture();
      await invalidateTaskEntitySliceQueries(utils, scope, "uncover", new Set());
      expect(utils.task.uncoverSlice.invalidate).toHaveBeenCalledExactlyOnceWith(scope);
      expect(utils.task.documentsSlice.invalidate).not.toHaveBeenCalled();
      expect(utils.task.taskMetaSlice.invalidate).not.toHaveBeenCalled();
    });
    it("routes the joinableRoles slice to its own query", async () => {
      const utils = utilsFixture();
      await invalidateTaskEntitySliceQueries(utils, scope, "joinableRoles", new Set());
      expect(utils.task.joinableRolesSlice.invalidate).toHaveBeenCalledWith(scope);
      expect(utils.task.agentSlice.invalidate).not.toHaveBeenCalled();
    });
    it("refreshes rollover metadata alone and preserves a combined channel update", async () => {
      const utils = utilsFixture();
      const targets = new Set<string>();
      await invalidateTaskEntitySliceQueries(utils, scope, "rollover", targets);
      expect(utils.task.taskMetaSlice.invalidate).toHaveBeenCalledExactlyOnceWith(scope);
      expect(utils.task.channels.list.invalidate).not.toHaveBeenCalled();
      await invalidateTaskEntitySliceQueries(utils, scope, "taskMeta", targets);
      expect(utils.task.taskMetaSlice.invalidate).toHaveBeenCalledOnce();
      expect(utils.task.channels.list.invalidate).toHaveBeenCalledExactlyOnceWith({
        taskId: scope.taskId,
      });
    });
    it("dedupes overlapping taskMeta and goal dispatchability targets within each frame", async () => {
      const utils = utilsFixture();
      const targets = new Set<string>();
      await invalidateTaskEntitySliceQueries(utils, scope, "taskMeta", targets);
      await invalidateTaskEntitySliceQueries(utils, scope, "goal", targets);
      expect(utils.task.taskMetaSlice.invalidate).toHaveBeenCalledTimes(1);
      expect(utils.task.goalSlice.invalidate).toHaveBeenCalledTimes(1);
      await invalidateTaskEntitySliceQueries(utils, scope, "goal", new Set());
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
