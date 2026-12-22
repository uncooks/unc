import * as runtimeConnection from "@/server/runtime/connection";
import * as runtimeCommands from "@/server/runtime/commands";
import { acceptRuntimeCommand, checkedSpyOn } from "../helpers/runtime-command-mocks";
import { IDLE_AGENT_PROCESS_TTL_MS } from "@/server/engine/idle-agent-rest";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { ulid } from "ulid";
import {
  agents,
  pendingAgentInputs,
  runtimes,
  schedulerWakeups,
  taskEffects,
  taskStates,
} from "@/server/db/schema";
import {
  settleIdleRestStopFromExit,
  sweepIdleAgentProcesses,
} from "@/server/engine/idle-agent-park";
import { appendAndProjectAgentLifecycle } from "@/server/lifecycle/projector";
import { appendRuntimeAgentLifecycle } from "@/server/runtime/signals/lifecycle";
import { sessionAuthority } from "@/server/runtime/session-authority";
import { startSchedulerWorker } from "@/server/scheduler/worker";
import { requestDispatch } from "@/server/scheduler/wakeups";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { NOW, at, seedSchedulerRuntime } from "../helpers/scheduler-foundation";

vi.mock("@/server/runtime/connection", { spy: true });
vi.mock("@/server/runtime/commands", { spy: true });
const runtimeCommand = checkedSpyOn(runtimeCommands, "sendRuntimeCommand");

let db: TestDb;
let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
beforeEach(async () => {
  vi.mocked(runtimeConnection.isRuntimeConnected).mockReturnValue(true);
  vi.mocked(runtimeConnection.runtimeHasCapability).mockReturnValue(false);
  vi.mocked(runtimeConnection.authorityForRuntime).mockImplementation((id) =>
    sessionAuthority(id, `${id}-connection`, 1),
  );
  runtimeCommand.mockReset().mockImplementation(acceptRuntimeCommand);
  ({ db, pglite } = await createTestDatabase());
  vi.stubEnv("WORKTREE_SWEEP_DISABLED", "true");
});
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  await destroyTestDatabase(pglite);
});

/**
 * Prod shape: a coordinator stopped by the idle TTL, its stop settled by the exact
 * exit, its task closed, and a notice inserted after the close.
 */
async function seedClosedIdleRest(now: Date, outcome: "success" | "abandoned" = "success") {
  const session = await seedSchedulerRuntime(db, "closed-idle-rest", NOW);
  await db.update(runtimes).set({ safetyCheckAt: null }).where(eq(runtimes.id, session.runtimeId));
  const fixture = await scaffoldTask(db, {
    taskStatus: "created",
    coordinatorState: "unknown",
    withWorker: false,
    withRuntime: { coordinatorRuntimeId: session.runtimeId },
  });
  await db
    .update(runtimes)
    .set({ accountId: fixture.accountId, assigneeUserId: null })
    .where(eq(runtimes.id, session.runtimeId));
  const agentId = fixture.coordinator.id;
  const identity = {
    agentId,
    runtimeId: session.runtimeId,
    executionGeneration: 0,
    spawnIncarnationId: crypto.randomUUID(),
  };
  for (const payload of [
    { type: "AgentLifecycleSpawnRequested" as const, ...identity },
    { type: "AgentLifecycleSpawned" as const, ...identity, pid: 123, turnEpoch: 1 },
    {
      type: "AgentLifecycleStateChanged" as const,
      ...identity,
      state: "idle" as const,
      turnEpoch: 1,
      runtimeObservedAt: NOW.toISOString(),
    },
  ]) {
    const [agent] = await db.select().from(agents).where(eq(agents.id, agentId));
    if (!agent) throw new Error("missing agent");
    await db.transaction((tx) =>
      appendAndProjectAgentLifecycle(tx, {
        taskId: fixture.taskId,
        agentId,
        previousLifecycleEventId: agent.lastLifecycleEventId,
        dedupeKey: ulid(),
        source: "system",
        payload,
      }),
    );
  }
  await db
    .update(agents)
    .set({
      runtimeIdleSince: NOW,
      runtimeObservedAt: NOW,
      runtimeObservedSpawnIncarnationId: identity.spawnIncarnationId,
      runtimeObservedTurnEpoch: 1,
    })
    .where(eq(agents.id, agentId));
  await db
    .update(runtimes)
    .set({ connectionLeaseAt: now })
    .where(eq(runtimes.id, session.runtimeId));
  const armed = await sweepIdleAgentProcesses(now, { db, runtimeId: session.runtimeId });
  await runEffectSweep(db, { now, effectIds: armed.effectIds, localSessions: [session] });
  await db.transaction((tx) =>
    appendRuntimeAgentLifecycle(tx, {
      taskId: fixture.taskId,
      agentId,
      signalId: crypto.randomUUID(),
      payload: {
        type: "AgentLifecycleExited",
        ...identity,
        exitCode: 0,
        signal: null,
        reason: "stopped",
      },
    }),
  );
  await db.update(agents).set({ state: "unknown", pid: null }).where(eq(agents.id, agentId));
  await db
    .update(taskStates)
    .set({ phase: "closed", outcome, closureCause: "user", finishedAt: now })
    .where(eq(taskStates.taskId, fixture.taskId));
  await db.insert(pendingAgentInputs).values({
    id: "notice-after-close",
    taskId: fixture.taskId,
    targetAgentId: agentId,
    payload: "validation settled",
    kind: "review_notice",
  });
  return { session, agentId, taskId: fixture.taskId };
}

it.each([
  ["success", ["notice-after-close"]],
  ["abandoned", []],
] as const)(
  "a pass over a coordinator closed with %s leaves inputs %j and no wakeup demand",
  async (outcome, remaining) => {
    const now = at(IDLE_AGENT_PROCESS_TTL_MS);
    const { session, agentId, taskId } = await seedClosedIdleRest(now, outcome);
    const [agent] = await db.select().from(agents).where(eq(agents.id, agentId));
    expect(agent).toMatchObject({ stopReason: "idle_ttl", state: "unknown", pid: null });
    const stops = await db
      .select({ state: taskEffects.state })
      .from(taskEffects)
      .where(and(eq(taskEffects.taskId, taskId), eq(taskEffects.effectKind, "runtime_stop")));
    expect(stops).toEqual([{ state: "succeeded" }]);

    await db.delete(schedulerWakeups).where(eq(schedulerWakeups.runtimeId, session.runtimeId));
    await requestDispatch(db, session.runtimeId, { now });
    const errors: Error[] = [];
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const worker = startSchedulerWorker(db, {
      pollMs: 1_000_000,
      now: () => now,
      localSessions: () => [session],
      onError: (error) => {
        errors.push(error);
      },
    });
    try {
      await vi.advanceTimersByTimeAsync(1000);
      await worker.poll();
      await vi.waitFor(
        async () => {
          const wakeups = await db
            .select()
            .from(schedulerWakeups)
            .where(eq(schedulerWakeups.runtimeId, session.runtimeId));
          expect(wakeups).toEqual([]);
        },
        { timeout: 10_000 },
      );
    } finally {
      await worker.stop();
    }
    expect(errors).toEqual([]);
    expect(
      (
        await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.targetAgentId, agentId))
      ).map((row) => row.id),
    ).toEqual(remaining);
    const spawns = await db
      .select()
      .from(taskEffects)
      .where(and(eq(taskEffects.taskId, taskId), eq(taskEffects.effectKind, "runtime_spawn")));
    expect(spawns).toEqual([]);
  },
);

it("rechecking an already settled idle-rest stop with no claims to return writes no wakeup demand", async () => {
  const now = at(IDLE_AGENT_PROCESS_TTL_MS);
  const { session, agentId } = await seedClosedIdleRest(now);
  await db.delete(schedulerWakeups).where(eq(schedulerWakeups.runtimeId, session.runtimeId));
  const [agent] = await db.select().from(agents).where(eq(agents.id, agentId));
  if (!agent) throw new Error("missing agent");
  expect(await db.transaction((tx) => settleIdleRestStopFromExit(tx, agent))).toBe(true);
  expect(
    await db
      .select()
      .from(schedulerWakeups)
      .where(eq(schedulerWakeups.runtimeId, session.runtimeId)),
  ).toEqual([]);
});
