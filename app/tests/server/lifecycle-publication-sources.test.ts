import { describe, expect, it, vi } from "vitest";
import type { AppDb } from "@/server/db/client";
import type { TaskMutationPublicationArgs } from "@/server/engine/user-signals";
import type { LifecyclePublicationIntent } from "@/server/lifecycle/projector";
import {
  AGENT_COLUMN_SOURCES,
  agentColumnSources,
  taskEntityImpactForSources,
  type TaskEntityDependencySource,
} from "@/server/task-state/entity-dependencies";
import {
  taskEntitySourcesForOwnerMutations,
  type TaskOwnerMutation,
} from "@/server/task-state/owner-mutations";
import {
  changedAgentProjectionFields,
  type AgentLifecycleProjection,
} from "@/server/lifecycle/reducer";
import { agentLifecycleProjectionsEqual } from "../helpers/lifecycle-projection";

type AgentMutation = Extract<TaskOwnerMutation, { ownerKind: "agent" }>;

const OBSERVED_BEFORE = new Date("2026-09-10T10:29:35.803Z");
const OBSERVED_AFTER = new Date("2026-09-10T10:29:35.872Z");
const RUNNING_SINCE = new Date("2026-09-10T10:20:00.000Z");
const INCARNATION = "8f1d6a3e-0c2b-4e77-9a51-2b0d4c6e8a11";

/**
 * The `changes`/`expected` pair the runtime's `AgentStateChanged` handler builds
 * for a working transition (`server/runtime/signals.ts`, the
 * `projectedRuntimeAgentTiming` branch). Every key is present on every tool
 * call; on a steady `working -> working` tick only `runtimeObservedAt` moves.
 */
function steadyWorkingMutation(
  overrides: {
    expected?: Partial<AgentMutation["expected"]>;
    changes?: Partial<AgentMutation["changes"]>;
  } = {},
): AgentMutation {
  const shared = {
    runtimeId: "01KY2V7FYW1XB6D7WEQV0VC7W8",
    executionGeneration: 3,
    turnIncarnationId: INCARNATION,
    state: "working",
    errorType: null,
    retryNotBefore: null,
    retryReason: null,
    lastErrorKind: null,
    lastErrorProviderCode: null,
    lastErrorMessage: null,
    dreamingRequestedAt: null,
    stoppedAt: null,
    runningMs: 412_000,
    runningSince: RUNNING_SINCE,
    turnEpoch: 17,
    runtimeObservedState: "working",
    runtimeObservedSpawnIncarnationId: INCARNATION,
    runtimeObservedTurnEpoch: 17,
  } satisfies Partial<AgentMutation["expected"]>;
  return {
    ownerKind: "agent",
    ownerId: 2244,
    expected: { ...shared, runtimeObservedAt: OBSERVED_BEFORE, ...overrides.expected },
    changes: { ...shared, runtimeObservedAt: OBSERVED_AFTER, ...overrides.changes },
  };
}

describe("owner mutation source derivation", () => {
  it("reports nothing for the steady working tick the runtime sends per tool call", () => {
    // The load-bearing case. Deciding at mutation granularity, or mapping the
    // whole `changes` key set, reports `agents.live` here and republishes the
    // task detail on every tool call.
    expect(taskEntitySourcesForOwnerMutations([steadyWorkingMutation()])).toEqual([]);
  });

  it("reports the live source when the same shape actually leaves working", () => {
    const sources = taskEntitySourcesForOwnerMutations([
      steadyWorkingMutation({
        changes: { state: "idle", runningSince: null, runningMs: 500_000 },
      }),
    ]);
    expect(sources).toContain("agents.live");
    expect(sources).toContain("agents.status");
  });

  it("reports the live source when a working tick clears an armed retry", () => {
    const sources = taskEntitySourcesForOwnerMutations([
      steadyWorkingMutation({
        expected: {
          retryNotBefore: new Date("2026-09-10T11:00:00.000Z"),
          retryReason: "quota_exceeded",
        },
      }),
    ]);
    expect(sources).toContain("agents.live");
  });

  it("compares dates by instant, not by identity", () => {
    const at = "2026-09-10T10:29:35.803Z";
    expect(
      taskEntitySourcesForOwnerMutations([
        steadyWorkingMutation({
          expected: { runtimeObservedAt: new Date(at), dreamingRequestedAt: new Date(at) },
          changes: { runtimeObservedAt: new Date(at), dreamingRequestedAt: new Date(at) },
        }),
      ]),
    ).toEqual([]);
  });

  it("compares jsonb values structurally, not by reference", () => {
    const session = { name: "main", browser: "chromium", startedAt: 1_757_500_000_000 };
    const mutation: AgentMutation = {
      ownerKind: "agent",
      ownerId: 2244,
      expected: { playwrightSessions: [{ ...session }] },
      changes: { playwrightSessions: [{ ...session }] },
    };
    expect(taskEntitySourcesForOwnerMutations([mutation])).toEqual([]);
  });

  it("treats a key the pre-image does not carry as changed", () => {
    const mutation: AgentMutation = {
      ownerKind: "agent",
      ownerId: 2244,
      expected: {},
      changes: { state: "errored" },
    };
    expect(taskEntitySourcesForOwnerMutations([mutation])).toContain("agents.live");
  });

  it("maps each owner kind that moved to the slices that read it", () => {
    const cases: { mutation: TaskOwnerMutation; expected: TaskEntityDependencySource[] }[] = [
      {
        mutation: {
          ownerKind: "plan",
          ownerId: "plan_1",
          expected: { approvalStatus: "pending" },
          changes: { approvalStatus: "approved" },
        },
        expected: ["plans", "plans.current", "plans.detail"],
      },
      {
        mutation: {
          ownerKind: "validation",
          ownerId: "val_1",
          expected: { status: "running" },
          changes: { status: "completed" },
        },
        expected: ["validations", "validations.active", "validations.detail"],
      },
      {
        mutation: {
          ownerKind: "todo",
          ownerId: "todo_1",
          expected: { completed: false },
          changes: { completed: true },
        },
        expected: ["todos", "todos.detail", "todos.questions"],
      },
      {
        mutation: {
          ownerKind: "artifact",
          ownerId: "art_1",
          expected: { prNumber: null },
          changes: { prNumber: 42 },
        },
        expected: ["artifacts", "artifacts.detail"],
      },
    ];
    for (const { mutation, expected } of cases) {
      expect(taskEntitySourcesForOwnerMutations([mutation])).toEqual(expected);
    }
  });

  it("reports nothing when a non-agent owner mutation moves no value", () => {
    const mutation: TaskOwnerMutation = {
      ownerKind: "plan",
      ownerId: "plan_1",
      expected: { approvalStatus: "approved" },
      changes: { approvalStatus: "approved" },
    };
    expect(taskEntitySourcesForOwnerMutations([mutation])).toEqual([]);
  });

  it("reports a create without a pre-image to prove against", () => {
    const mutation: TaskOwnerMutation = {
      ownerKind: "plan_cycle_claim",
      ownerId: 2244,
    };
    expect(taskEntitySourcesForOwnerMutations([mutation])).toEqual([
      "plans",
      "plans.current",
      "plans.detail",
    ]);
  });

  it("keeps a steady agent tick silent even when batched with a real plan write", () => {
    const sources = taskEntitySourcesForOwnerMutations([
      steadyWorkingMutation(),
      {
        ownerKind: "plan",
        ownerId: "plan_1",
        expected: { approvalStatus: "pending" },
        changes: { approvalStatus: "approved" },
      },
    ]);
    expect(sources).toEqual(["plans", "plans.current", "plans.detail"]);
  });
});

describe("agent column sources", () => {
  it("classifies every column of the agents table", () => {
    for (const sources of Object.values(AGENT_COLUMN_SOURCES)) {
      expect(Array.isArray(sources)).toBe(true);
    }
  });

  it("keeps the observation columns out of every task view", () => {
    expect(
      agentColumnSources([
        "runtimeObservedAt",
        "runtimeObservedState",
        "runtimeObservedSpawnIncarnationId",
        "runtimeObservedTurnEpoch",
        "turnEpoch",
        "lastLifecycleEventId",
        "projectionUpdatedAt",
      ]),
    ).toEqual([]);
  });

  it("patches agent status for the incarnation columns behind startPending", () => {
    expect(agentColumnSources(["turnIncarnationId", "runtimeSpawnTerminalIncarnationId"])).toEqual([
      "agents.status",
    ]);
  });

  it("patches agent status for a state change without naming a slice", () => {
    const impact = taskEntityImpactForSources(agentColumnSources(["state"]));
    expect(impact.lazySlices).toEqual([]);
    expect(impact.agentParts).toEqual(["status", "goalExecution"]);
    expect(impact.actionsChanged).toBe(false);
    expect(impact.entityFields).toContain("agentWorking");
  });

  it("patches agent status when process-hosted services are cleared", () => {
    expect(agentColumnSources(["devServerId", "devServerUrl", "playwrightSessions"])).toEqual([
      "agents.status",
    ]);
  });

  it("names the usage slice only for the usage column", () => {
    expect(taskEntityImpactForSources(agentColumnSources(["tokenUsage"])).lazySlices).toEqual([
      "usage",
    ]);
  });

  it("never drags plans, results or actions along with an agent write", () => {
    const impact = taskEntityImpactForSources(
      agentColumnSources(["state", "pid", "runningMs", "retryNotBefore", "executionGeneration"]),
    );
    expect(impact.lazySlices).not.toContain("plans");
    expect(impact.lazySlices).not.toContain("results");
    expect(impact.actionsChanged).toBe(false);
  });
});

describe("agent projection field diff", () => {
  const base: AgentLifecycleProjection = {
    state: "working",
    runtimeId: "01KY2V7FYW1XB6D7WEQV0VC7W8",
    executionGeneration: 3,
    pid: 4242,
    processUnconfirmedAt: null,
    processUnconfirmedIncarnationId: null,
    turnIncarnationId: INCARNATION,
    turnEpoch: 17,
    runtimeObservedState: "working",
    runtimeObservedAt: OBSERVED_BEFORE,
    runtimeIdleSince: null,
    runtimeObservedSpawnIncarnationId: INCARNATION,
    runtimeObservedTurnEpoch: 17,
    stoppedAt: null,
    lastSpawnAt: RUNNING_SINCE,
    runningMs: 412_000,
    runningSince: RUNNING_SINCE,
  };

  it("names only the observation timestamp on a steady working tick", () => {
    const next = { ...base, runtimeObservedAt: OBSERVED_AFTER };
    expect(changedAgentProjectionFields(base, next)).toEqual(["runtimeObservedAt"]);
    expect(agentColumnSources(changedAgentProjectionFields(base, next))).toEqual([]);
  });

  it("stays consistent with the equality helper it backs", () => {
    const same = { ...base, runtimeObservedAt: new Date(OBSERVED_BEFORE.getTime()) };
    expect(changedAgentProjectionFields(base, same)).toEqual([]);
    expect(agentLifecycleProjectionsEqual(base, same)).toBe(true);

    const moved: AgentLifecycleProjection = { ...base, state: "idle", runningSince: null };
    expect(changedAgentProjectionFields(base, moved).sort()).toEqual(["runningSince", "state"]);
    expect(agentLifecycleProjectionsEqual(base, moved)).toBe(false);
  });
});

vi.mock("@/server/engine/user-signals", { spy: true });
import {
  publishCommittedTaskMutationWithoutPreImage,
  publishTaskEntitySources,
} from "@/server/engine/user-signals";

const publishMock = vi.mocked(publishCommittedTaskMutationWithoutPreImage);
const publishSourcesMock = vi.mocked(publishTaskEntitySources);

describe("publishRuntimeLifecycleIntents precedence", () => {
  const COARSE = ["taskState", "agents", "results"];

  function intent(
    taskId: string,
    sources?: readonly TaskEntityDependencySource[],
  ): LifecyclePublicationIntent {
    return {
      event: { id: "evt" } as LifecyclePublicationIntent["event"],
      subjectKind: "agent",
      taskId,
      agentId: 2244,
      taskViewsChanged: true,
      ...(sources === undefined ? {} : { sources }),
    };
  }

  async function publish(
    intents: readonly LifecyclePublicationIntent[],
  ): Promise<TaskMutationPublicationArgs[]> {
    publishMock.mockClear();
    publishSourcesMock.mockClear();
    publishMock.mockResolvedValue(undefined);
    publishSourcesMock.mockResolvedValue(undefined);
    const { publishRuntimeLifecycleIntents } = await import("@/server/runtime/signals/lifecycle");
    await publishRuntimeLifecycleIntents({} as AppDb, intents);
    return publishMock.mock.calls.map(([, args]) => args);
  }

  it("publishes the union when every intent for a task is exact", async () => {
    const calls = await publish([
      intent("task_1", ["agents.detail"]),
      intent("task_1", ["plans", "plans.current"]),
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.slices).toBeUndefined();
    expect([...(calls[0]?.entitySources ?? [])].sort()).toEqual([
      "agents.detail",
      "plans",
      "plans.current",
    ]);
  });

  it("falls back to the coarse declaration when one intent for the task is not exact", async () => {
    const calls = await publish([intent("task_1", ["agents.detail"]), intent("task_1")]);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.entitySources).toBeUndefined();
    expect(calls[0]?.slices).toEqual(COARSE);
  });

  it("keeps the fallback sticky regardless of intent order", async () => {
    const calls = await publish([intent("task_1"), intent("task_1", ["agents.detail"])]);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.slices).toEqual(COARSE);
  });

  it("publishes nothing for a task whose every intent moved nothing", async () => {
    expect(await publish([intent("task_1", [])])).toHaveLength(0);
  });

  it("narrows one task without disturbing another in the same batch", async () => {
    const calls = await publish([
      intent("task_1", ["agents.detail"]),
      intent("task_2"),
      intent("task_3", []),
    ]);
    expect(calls).toHaveLength(2);
    expect(calls.find((call) => call.taskId === "task_1")?.entitySources).toEqual([
      "agents.detail",
    ]);
    expect(calls.find((call) => call.taskId === "task_2")?.slices).toEqual(COARSE);
  });

  it("targets a child agent execution change at its parent goal", async () => {
    publishMock.mockClear();
    publishSourcesMock.mockClear();
    publishMock.mockResolvedValue(undefined);
    publishSourcesMock.mockResolvedValue(undefined);
    const db = {
      select: () => ({
        from: () => ({
          where: () => Promise.resolve([{ goalTaskId: "goal_1" }]),
        }),
      }),
    } as never as AppDb;
    const { publishRuntimeLifecycleIntents } = await import("@/server/runtime/signals/lifecycle");
    await publishRuntimeLifecycleIntents(db, [
      intent("child_1", ["agents.detail", "agents.goal_execution"]),
    ]);

    expect(publishSourcesMock).toHaveBeenCalledWith(db, [
      { taskId: "goal_1", sources: ["agents.goal_execution"] },
    ]);
  });
});
