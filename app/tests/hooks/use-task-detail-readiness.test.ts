import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TaskDetailQueryPath } from "@/lib/client-cache/policy";

const state = vi.hoisted(() => ({
  entityConfirmed: false,
  paths: new Set<TaskDetailQueryPath>(),
  seen: new Set<TaskDetailQueryPath>(),
  watch: vi.fn(),
}));
vi.mock("@/hooks/use-task-slice-freshness", () => ({
  useTaskSliceFreshness: (input: object) => {
    state.watch(input);
    return {
      entityConfirmed: state.entityConfirmed,
      isConfirmed: (path: TaskDetailQueryPath) => state.paths.has(path),
      wasConfirmed: (path: TaskDetailQueryPath) => state.seen.has(path),
    };
  },
}));
import { useTaskDetailReadiness } from "@/hooks/use-task-detail-readiness";
const paths = [
  "task.actions",
  "task.agentSlice",
  "task.taskMetaSlice",
  "task.validationSlice",
  "task.resultSlice",
] as const;
beforeEach(() => {
  state.entityConfirmed = true;
  state.paths = new Set(paths);
  state.seen = new Set(paths);
  state.watch.mockClear();
});

describe("task detail mutation readiness", () => {
  it("keeps every mutation disabled while cached data is unconfirmed", () => {
    state.entityConfirmed = false;
    state.paths.clear();
    state.seen.clear();
    const readiness = useTaskDetailReadiness("project", "task");
    for (const key of [
      "entityConfirmed",
      "actionsConfirmed",
      "canSend",
      "canDecidePlan",
      "canEditTitle",
      "canEditSettings",
      "canDecideFindings",
      "canRetryResult",
      "canControlAgents",
    ] as const)
      expect(readiness[key], key).toBe(false);
    expect(state.watch).toHaveBeenCalledWith({ projectId: "project", taskId: "task", paths });
  });
  it.each(paths)(
    "gates handlers only on their required confirmed inputs when %s is missing",
    (missing) => {
      state.paths.delete(missing);
      state.seen.delete(missing);
      const readiness = useTaskDetailReadiness("project", "task");
      expect(readiness.canEditTitle).toBe(true);
      expect(readiness.canSend).toBe(
        !["task.actions", "task.agentSlice", "task.taskMetaSlice"].includes(missing),
      );
      expect(readiness.canDecidePlan).toBe(
        !["task.actions", "task.validationSlice"].includes(missing),
      );
      expect(readiness.canEditSettings).toBe(missing !== "task.taskMetaSlice");
      expect(readiness.canDecideFindings).toBe(missing !== "task.validationSlice");
      expect(readiness.canRetryResult).toBe(
        !["task.actions", "task.resultSlice"].includes(missing),
      );
      expect(readiness.canControlAgents).toBe(missing !== "task.agentSlice");
      expect(readiness.isSliceConfirmed(missing)).toBe(false);
    },
  );
  it("allows independent slice controls while only the entity is unconfirmed", () => {
    state.entityConfirmed = false;
    const readiness = useTaskDetailReadiness("project", "task");
    expect(readiness.canEditTitle).toBe(false);
    expect(readiness.canSend).toBe(true);
    expect(readiness.canEditSettings).toBe(true);
    expect(readiness.canDecideFindings).toBe(true);
    expect(readiness.canRetryResult).toBe(true);
    expect(readiness.canControlAgents).toBe(true);
  });
  it("keeps every control enabled while confirmed-once inputs revalidate", () => {
    // A frame invalidated every slice; the refetches are still in flight.
    state.paths.clear();
    const readiness = useTaskDetailReadiness("project", "task");
    for (const key of [
      "actionsConfirmed",
      "canSend",
      "canDecidePlan",
      "canEditSettings",
      "canDecideFindings",
      "canRetryResult",
      "canControlAgents",
    ] as const)
      expect(readiness[key], key).toBe(true);
    for (const path of paths) expect(readiness.isSliceConfirmed(path), path).toBe(true);
  });
});
