import { IDLE_AGENT_PROCESS_TTL_MS } from "@/server/engine/idle-agent-rest";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { ulid } from "ulid";
import { agents, events, runtimes, schedulerWakeups, taskEffects } from "@/server/db/schema";
import { sweepIdleAgentProcesses } from "@/server/engine/idle-agent-park";
import { appendAndProjectAgentLifecycle } from "@/server/lifecycle/projector";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import { sessionAuthority } from "@/server/runtime/session-authority";
import { startSchedulerWorker } from "@/server/scheduler/worker";
import { requestDispatch } from "@/server/scheduler/wakeups";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { claimEffects } from "@/server/task-state/effects/claim";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { NOW, at, seedSchedulerRuntime } from "../helpers/scheduler-foundation";

const dispatched = vi.hoisted(() => ({ stops: 0 }));

vi.mock("@/server/runtime/connection", async (original) => {
  const { currentRuntimeConnectionMock } = await import("../helpers/runtime-connection-mocks");
  return currentRuntimeConnectionMock(
    await original<typeof import("@/server/runtime/connection")>(),
    { authorityForRuntime: vi.fn((id: string) => sessionAuthority(id, `${id}-connection`, 1)) },
  );
});
vi.mock("@/server/runtime/commands", async (original) => {
  const { acceptRuntimeCommand, checkedRuntimeCommandMock } =
    await import("../helpers/runtime-command-mocks");
  return {
    ...(await original<typeof import("@/server/runtime/commands")>()),
    sendRuntimeCommand: checkedRuntimeCommandMock(
      async (...args: Parameters<typeof sendRuntimeCommand>) => {
        const ack = await acceptRuntimeCommand(...args);
        if (args[1].type === "StopAgent") dispatched.stops += 1;
        return ack;
      },
    ),
  };
});

let db: TestDb;
let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
beforeEach(async () => {
  ({ db, pglite } = await createTestDatabase());
  vi.stubEnv("WORKTREE_SWEEP_DISABLED", "true");
  vi.mocked(sendRuntimeCommand).mockClear();
  dispatched.stops = 0;
});
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  await destroyTestDatabase(pglite);
});

async function seedIdle() {
  const session = await seedSchedulerRuntime(db, "idle-clock", NOW);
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
  return { session, agentId, taskId: fixture.taskId };
}

it("keeps the injected idle TTL clock through the real worker and stop dispatch fence", async () => {
  const { session, agentId } = await seedIdle();
  let now = NOW;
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
  const poll = async () => {
    await vi.advanceTimersByTimeAsync(1000);
    await worker.poll();
    await vi.waitFor(
      async () => {
        const [wakeup] = await db
          .select()
          .from(schedulerWakeups)
          .where(eq(schedulerWakeups.runtimeId, session.runtimeId));
        expect(wakeup?.leaseToken ?? null).toBeNull();
      },
      { timeout: 10_000 },
    );
    expect(errors).toEqual([]);
  };
  try {
    await requestDispatch(db, session.runtimeId, { now });
    await poll();
    now = at(IDLE_AGENT_PROCESS_TTL_MS);
    await db
      .update(runtimes)
      .set({ connectionLeaseAt: now })
      .where(eq(runtimes.id, session.runtimeId));
    await poll();
    const stopAt = now;
    // Arming the stop re-arms the pass; the stop goes out once the 1 s gate opens.
    now = at(IDLE_AGENT_PROCESS_TTL_MS + 1_000);
    await db
      .update(runtimes)
      .set({ connectionLeaseAt: now })
      .where(eq(runtimes.id, session.runtimeId));
    await poll();
    const [agent] = await db.select().from(agents).where(eq(agents.id, agentId));
    expect(agent?.intentionalStopAt).toEqual(stopAt);
    expect(agent?.stopReason).toBe("idle_ttl");
    expect(dispatched.stops).toBe(1);
    await poll();
    expect(errors).toEqual([]);
  } finally {
    await worker.stop();
  }
});

it("reuses the lifecycle fact and exact unsent stop when the same frozen idle rest is re-armed", async () => {
  const { session, agentId, taskId } = await seedIdle();
  const now = at(IDLE_AGENT_PROCESS_TTL_MS);
  await db
    .update(runtimes)
    .set({ connectionLeaseAt: now })
    .where(eq(runtimes.id, session.runtimeId));
  const deps = { db, runtimeId: session.runtimeId };
  const armed = await sweepIdleAgentProcesses(now, deps);
  expect(armed.effectIds).toHaveLength(1);
  const claimed = await claimEffects(db, {
    now,
    effectIds: armed.effectIds,
    localSessions: [session],
    limit: 1,
  });
  expect(claimed).toHaveLength(1);
  // An earlier eligibility clock proves no send and clears the marker.
  await runEffectSweep(db, { now: at(IDLE_AGENT_PROCESS_TTL_MS - 1), claimedEffects: claimed });
  const [cancelled] = await db
    .select()
    .from(taskEffects)
    .where(eq(taskEffects.agentId, String(agentId)));
  expect(cancelled?.state).toBe("dead");
  expect(cancelled?.dispatchedAt).toBeNull();
  const rearmed = await sweepIdleAgentProcesses(now, deps);
  expect(rearmed.effectIds).toEqual(armed.effectIds);
  const facts = await db
    .select()
    .from(events)
    .where(and(eq(events.taskId, taskId), eq(events.eventType, "AgentLifecycleStopRequested")));
  expect(facts).toHaveLength(1);
  await runEffectSweep(db, { now, effectIds: rearmed.effectIds, localSessions: [session] });
  const [stopped] = await db
    .select()
    .from(taskEffects)
    .where(eq(taskEffects.agentId, String(agentId)));
  expect(stopped?.state).toBe("succeeded");
  expect(dispatched.stops).toBe(1);
  expect((await sweepIdleAgentProcesses(now, deps)).effectIds).toEqual([]);
  // A stop that crossed the send boundary keeps its command identity even if a later failure clears intent.
  await db
    .update(agents)
    .set({ intentionalStopAt: null, stopReason: null })
    .where(eq(agents.id, agentId));
  await db
    .update(taskEffects)
    .set({ state: "dead" })
    .where(eq(taskEffects.id, armed.effectIds[0] ?? ""));
  expect((await sweepIdleAgentProcesses(now, deps)).effectIds).toEqual([]);
  expect(dispatched.stops).toBe(1);
});
