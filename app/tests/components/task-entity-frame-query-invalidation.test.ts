import { describe, expect, it, vi } from "vitest";
import { QueryClient, QueryObserver, type InvalidateOptions } from "@tanstack/react-query";
import {
  applyAgentPatchToQueryCache,
  taskEntitySliceInvalidationTargets,
} from "@/hooks/use-apply-task-entity-frame";
import {
  getTaskSliceInvalidationCoalescer,
  TaskSliceInvalidationCoalescer,
} from "@/lib/task-slice-invalidation-coalescer";
import { taskDetailQueryKey } from "@/lib/task-slice-freshness";
import type { TaskEntityChangeFrame } from "@/lib/task-entity-frame";

describe("task entity frame query invalidation", () => {
  it("refreshes Result views without coupling document state to Results", async () => {
    const invalidateResultSlice = vi.fn(() => Promise.resolve());
    const invalidateResultView = vi.fn(() => Promise.resolve());
    const invalidateMemory = vi.fn(() => Promise.resolve());
    const unusedInvalidator = { invalidate: vi.fn(() => Promise.resolve()) };
    const utils = {
      task: {
        planSlice: unusedInvalidator,
        todoSlice: unusedInvalidator,
        resultSlice: { invalidate: invalidateResultSlice },
        artifactSlice: unusedInvalidator,
        agentSlice: unusedInvalidator,
        agentCommandAttempts: unusedInvalidator,
        joinableRolesSlice: unusedInvalidator,
        findingDecisionCards: unusedInvalidator,
        validationSlice: unusedInvalidator,
        getValidationTarget: unusedInvalidator,
        taskMetaSlice: unusedInvalidator,
        channels: { list: unusedInvalidator },
        runtimeSlice: unusedInvalidator,
        goalSlice: unusedInvalidator,
        documentsSlice: unusedInvalidator,
        uncoverSlice: unusedInvalidator,
        projectSetupSlice: unusedInvalidator,
        childrenSlice: unusedInvalidator,
      },
      project: { getResultView: { invalidate: invalidateResultView } },
      memory: {
        taskChanges: { invalidate: invalidateMemory },
        taskChangeSummaries: { invalidate: invalidateMemory },
      },
    };

    const client = new QueryClient();
    const coalescer = getTaskSliceInvalidationCoalescer(client);
    await Promise.all(
      taskEntitySliceInvalidationTargets(
        utils,
        { projectId: "project-1", taskId: "task-1" },
        "results",
      ).map((target) => coalescer.enqueue(target, { immediate: true })),
    );
    coalescer.stop();

    const input = { projectId: "project-1", taskId: "task-1" };
    expect(invalidateResultSlice).toHaveBeenCalledWith(input, undefined, { cancelRefetch: false });
    expect(invalidateResultView).toHaveBeenCalledWith(undefined, undefined, {
      cancelRefetch: false,
    });
    // Memory application and repair effects ride the results slice.
    expect(invalidateMemory).toHaveBeenCalledTimes(2);
    expect(invalidateMemory).toHaveBeenCalledWith(input, undefined, { cancelRefetch: false });
  });

  it("routes document and target frames to their versioned queries and refetches the open channel roster on taskMeta", async () => {
    const documents = vi.fn(() => Promise.resolve());
    const targets = vi.fn(() => Promise.resolve());
    const children = vi.fn(() => Promise.resolve());
    const unused = { invalidate: vi.fn(() => Promise.resolve()) };
    const client = new QueryClient();
    const scope = { projectId: "project-1", taskId: "task-1" };
    const rosterKey = (taskId: string) => [
      ["task", "channels", "list"],
      { input: { taskId }, type: "query" },
    ];
    const roster = vi.fn(() => Promise.resolve({ channels: [{ id: "adopted", manual: false }] }));
    const invalidateRoster = vi.fn(
      ({ taskId }: { taskId: string }, _filters: undefined, options?: InvalidateOptions) =>
        client.invalidateQueries({ queryKey: rosterKey(taskId) }, options),
    );
    const utils = {
      task: {
        planSlice: unused,
        todoSlice: unused,
        resultSlice: unused,
        artifactSlice: unused,
        agentSlice: unused,
        agentCommandAttempts: unused,
        joinableRolesSlice: unused,
        findingDecisionCards: unused,
        validationSlice: unused,
        getValidationTarget: { invalidate: targets },
        taskMetaSlice: unused,
        channels: { list: { invalidate: invalidateRoster } },
        runtimeSlice: unused,
        goalSlice: unused,
        documentsSlice: { invalidate: documents },
        uncoverSlice: unused,
        projectSetupSlice: unused,
        childrenSlice: { invalidate: children },
      },
      project: { getResultView: unused },
      memory: { taskChanges: unused, taskChangeSummaries: unused },
    };
    const routingCoalescer = getTaskSliceInvalidationCoalescer(client);
    await Promise.all(
      (["documents", "validationTargets", "goal", "children"] as const)
        .flatMap((slice) => taskEntitySliceInvalidationTargets(utils, scope, slice))
        .map((target) => routingCoalescer.enqueue(target, { immediate: true })),
    );
    routingCoalescer.stop();
    expect(documents).toHaveBeenCalledWith(scope, undefined, { cancelRefetch: false });
    expect(children).toHaveBeenCalledWith(scope, undefined, { cancelRefetch: false });
    expect(targets).toHaveBeenCalledWith(undefined, undefined, { cancelRefetch: false });
    expect(invalidateRoster).not.toHaveBeenCalled();

    const initialData = { channels: [{ id: "adopted", manual: true }] };
    const otherRoster = vi.fn(() => Promise.resolve(initialData));
    const observer = new QueryObserver(client, {
      queryKey: rosterKey(scope.taskId),
      queryFn: roster,
      initialData,
      staleTime: Infinity,
    });
    const other = new QueryObserver(client, {
      queryKey: rosterKey("task-2"),
      queryFn: otherRoster,
      initialData,
      staleTime: Infinity,
    });
    const unsubscribe = observer.subscribe(() => undefined);
    const unsubscribeOther = other.subscribe(() => undefined);
    const coalescer = new TaskSliceInvalidationCoalescer(client, { debounceMs: 0 });
    try {
      expect(observer.getCurrentResult().data).toEqual(initialData);
      await Promise.all(
        taskEntitySliceInvalidationTargets(utils, scope, "taskMeta").map((target) =>
          coalescer.enqueue(target),
        ),
      );
      expect(invalidateRoster).toHaveBeenCalledExactlyOnceWith(
        { taskId: scope.taskId },
        undefined,
        { cancelRefetch: false },
      );
      expect(observer.getCurrentResult().data).toEqual({
        channels: [{ id: "adopted", manual: false }],
      });
      expect(otherRoster).not.toHaveBeenCalled();
    } finally {
      coalescer.stop();
      unsubscribe();
      unsubscribeOther();
      client.clear();
    }
  });

  it("patches only a resident, settled agent slice", async () => {
    const scope = { projectId: "project-1", taskId: "task-1" };
    const key = taskDetailQueryKey(scope, "task.agentSlice");
    const slice = {
      viewVersion: 3,
      agents: [{ id: 1, state: "idle" }],
      tokenUsage: [],
      subagentUsage: [],
      contextLength: [],
      goalChildExecution: { runningMs: 0, openSince: [] },
    };
    const queryClient = new QueryClient();
    const cache = {
      getData: () => queryClient.getQueryData<typeof slice>(key),
      setData: (_input: typeof scope, data: typeof slice) => {
        queryClient.setQueryData(key, data);
      },
    };
    const frame: TaskEntityChangeFrame = {
      type: "TaskEntityChanged",
      ...scope,
      fromVersion: 3,
      toVersion: 4,
      entity: {},
      lazySlices: [],
      actions: [],
      agentPatch: { replace: false, agents: [{ id: 1, state: "running" }], usage: [] },
    };

    expect(applyAgentPatchToQueryCache(queryClient, cache, frame)).toBe(false);
    queryClient.setQueryData(key, slice);
    await queryClient.invalidateQueries({ queryKey: key, refetchType: "none" });
    expect(applyAgentPatchToQueryCache(queryClient, cache, frame)).toBe(false);
    queryClient.setQueryData(key, slice);
    expect(applyAgentPatchToQueryCache(queryClient, cache, frame)).toBe(true);
    expect(queryClient.getQueryData<typeof slice>(key)).toMatchObject({
      viewVersion: 4,
      agents: [{ id: 1, state: "running" }],
    });
  });
});
