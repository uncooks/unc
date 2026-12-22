import { setRuntimeStateStream } from "./runtime-fixtures";
import { markRuntimeReady } from "@/server/runtime/connection";
import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import type { AgentLifecycleEventPayload } from "@/lib/lifecycle-events";
import type { AppDb } from "@/server/db/client";
import { agents, runtimes, tasks, taskEffects } from "@/server/db/schema";
import { appendAndProjectAgentLifecycle } from "@/server/lifecycle/projector";
import {
  settleIdleRestStopFromExit,
  sweepIdleAgentProcesses,
} from "@/server/engine/idle-agent-park";
import { settleExactRuntimeSpawnEffectFromEvidence } from "@/server/task-state/effects/runtime-spawn-settlement";
import { scaffoldTask, type ScaffoldOpts } from "./fixtures";
import { createTestRuntime } from "./runtime-fixtures";
import { TEST_STREAM_EPOCH } from "./runtime-signal";

export async function dreamAgent(db: AppDb, id: number) {
  const [row] = await db.select().from(agents).where(eq(agents.id, id));
  if (!row) throw new Error("missing dream agent");
  return row;
}
export async function appendDreamLifecycle(
  db: AppDb,
  id: number,
  payload: AgentLifecycleEventPayload,
) {
  const agent = await dreamAgent(db, id);
  return db.transaction((tx) =>
    appendAndProjectAgentLifecycle(tx, {
      taskId: agent.taskId,
      agentId: id,
      previousLifecycleEventId: agent.lastLifecycleEventId,
      dedupeKey: ulid(),
      source: "system",
      payload,
    }),
  );
}

export async function seedIdleDreamTask(db: AppDb, opts: ScaffoldOpts = {}, idleMs = 12 * 60_000) {
  const { runtimeId, apiKey } = await createTestRuntime(db, {
    accountId: "test",
  });
  const fixture = await scaffoldTask(db, {
    freezeGitExecution: true,
    coordinatorState: "unknown",
    workerState: "unknown",
    withRuntime: { coordinatorRuntimeId: runtimeId, workerRuntimeId: runtimeId },
    ...opts,
  });
  await db
    .update(runtimes)
    .set({
      accountId: fixture.accountId,
      status: "connected",
      activeConnectionId: `test:${runtimeId}`,
      activeConnectionSeq: 1,
      connectionLeaseAt: new Date(),
      lastUsageProbeAt: new Date(),
    })
    .where(eq(runtimes.id, runtimeId));
  await setRuntimeStateStream(db, runtimeId, { epoch: TEST_STREAM_EPOCH, sequence: 0 });
  await db.update(tasks).set({ runtimeId }).where(eq(tasks.id, fixture.taskId));
  markRuntimeReady(runtimeId, `test:${runtimeId}`, 1);
  const now = new Date();
  const idleSince = new Date(now.getTime() - idleMs);
  for (const agent of [fixture.coordinator, fixture.worker].filter((a) => a !== undefined)) {
    const identity = {
      agentId: agent.id,
      runtimeId,
      executionGeneration: 0,
      spawnIncarnationId: crypto.randomUUID(),
    };
    await appendDreamLifecycle(db, agent.id, { type: "AgentLifecycleSpawnRequested", ...identity });
    await appendDreamLifecycle(db, agent.id, {
      type: "AgentLifecycleSpawned",
      ...identity,
      pid: 100 + agent.id,
      turnEpoch: 1,
    });
    await appendDreamLifecycle(db, agent.id, {
      type: "AgentLifecycleStateChanged",
      ...identity,
      state: "idle",
      turnEpoch: 1,
      runtimeObservedAt: idleSince.toISOString(),
    });
    await db
      .update(agents)
      .set({
        sessionId: `session-${String(agent.id)}`,
        promptSnapshot: `retained prompt ${agent.wireName}`,
        promptSnapshotFingerprint: {
          version: 1,
          audience: agent.id === fixture.coordinator.id ? "coordinator" : "worker",
          agentConfig: { type: "claude", model: "opus", effort: null },
        },
      })
      .where(eq(agents.id, agent.id));
  }
  return { ...fixture, runtimeId, apiKey, now, idleSince };
}

/** Rest fixtures retain the real lifecycle stop owner and its frozen idle clock. */
export async function restDreamAgents(db: AppDb, ids: number[], now = new Date()) {
  const parked = await sweepIdleAgentProcesses(now, {
    db,
    isRuntimeConnected: () => true,
    dispatch: () => Promise.resolve(),
  });
  for (const id of ids) {
    const agent = await dreamAgent(db, id);
    if (!agent.runtimeId) throw new Error("missing runtime");
    await appendDreamLifecycle(db, id, {
      type: "AgentLifecycleExited",
      agentId: id,
      runtimeId: agent.runtimeId,
      executionGeneration: agent.executionGeneration,
      spawnIncarnationId: agent.turnIncarnationId,
      exitCode: 0,
      signal: null,
      reason: "stopped",
    });
    const settled = await db.transaction((tx) => settleIdleRestStopFromExit(tx, agent));
    if (!settled) throw new Error(`Missing idle-rest exit settlement for agent ${String(id)}`);
  }
  // Tests can leave another process live while resting only the selected agents.
  for (const parkedId of parked.parkedAgentIds) {
    const agent = await dreamAgent(db, parkedId);
    if (ids.includes(agent.id) || agent.stopReason !== "idle_ttl") continue;
    await db
      .update(agents)
      .set({ intentionalStopAt: null, stopReason: null })
      .where(eq(agents.id, agent.id));
    for (const effectId of parked.effectIds) {
      const [effect] = await db.select().from(taskEffects).where(eq(taskEffects.id, effectId));
      if (effect?.agentId === String(agent.id))
        await db.update(taskEffects).set({ state: "dead" }).where(eq(taskEffects.id, effectId));
    }
  }
}

/** Accepted SpawnAgent alone provides no process evidence. */
export async function reportDreamSpawned(db: AppDb, id: number) {
  const agent = await dreamAgent(db, id);
  if (!agent.runtimeId || !agent.turnIncarnationId) throw new Error("missing wake identity");
  const identity = {
    runtimeId: agent.runtimeId,
    agentId: id,
    executionGeneration: agent.executionGeneration,
    spawnIncarnationId: agent.turnIncarnationId,
  };
  await appendDreamLifecycle(db, id, {
    type: "AgentLifecycleSpawned",
    ...identity,
    pid: 500 + id,
    turnEpoch: 0,
  });
  for (const child of await db
    .select()
    .from(taskEffects)
    .where(eq(taskEffects.agentId, String(id)))) {
    if (
      (child.effectKind === "runtime_wake" || child.effectKind === "runtime_spawn") &&
      child.spawnIncarnationId === agent.turnIncarnationId
    ) {
      await settleExactRuntimeSpawnEffectFromEvidence(db, child.id, identity);
    }
  }
}
export async function reportDreamIdle(db: AppDb, id: number) {
  const agent = await dreamAgent(db, id);
  if (!agent.runtimeId || !agent.turnIncarnationId) throw new Error("missing wake identity");
  await appendDreamLifecycle(db, id, {
    type: "AgentLifecycleStateChanged",
    agentId: id,
    runtimeId: agent.runtimeId,
    executionGeneration: agent.executionGeneration,
    spawnIncarnationId: agent.turnIncarnationId,
    turnEpoch: agent.turnEpoch,
    state: "idle",
    runtimeObservedAt: new Date().toISOString(),
  });
}

export async function seedAbandonedWorkerDream(db: AppDb, shutdown = true) {
  const s = await seedIdleDreamTask(db);
  if (!s.worker) throw new Error("missing abandoned dream worker");
  const now = new Date();
  const requestedAt = new Date(now.getTime() - 3 * 60_000);
  await db
    .update(agents)
    .set({
      dreamingRequestedAt: requestedAt,
      dreamingQueuedAt: new Date(requestedAt.getTime() - 1_000),
      shutdownRequestedAt: shutdown ? requestedAt : null,
    })
    .where(eq(agents.id, s.worker.id));
  const worker = await dreamAgent(db, s.worker.id);
  if (!worker.turnIncarnationId) throw new Error("missing abandoned dream incarnation");
  await appendDreamLifecycle(db, worker.id, {
    type: "AgentLifecycleStateChanged",
    agentId: worker.id,
    runtimeId: s.runtimeId,
    executionGeneration: worker.executionGeneration,
    spawnIncarnationId: worker.turnIncarnationId,
    state: "idle",
    turnEpoch: worker.turnEpoch,
    runtimeObservedAt: new Date(now.getTime() - 30_000).toISOString(),
  });
  return { ...s, now, requestedAt, abandonedWorker: await dreamAgent(db, worker.id) };
}

/** Report the failure through signal ingress so retry markers and child settlement are real. */
export async function reportDreamSpawnFailed(
  db: AppDb,
  id: number,
  errorClass: "transient" | "permanent" = "transient",
) {
  const agent = await dreamAgent(db, id);
  if (!agent.runtimeId || !agent.turnIncarnationId) throw new Error("missing dream wake identity");
  const { handleRuntimeSignal } = await import("@/server/runtime/signals");
  const { sessionAuthority } = await import("@/server/runtime/session-authority");
  const { identifiedRuntimeSignal, testSignalContext } = await import("./runtime-signal");
  await handleRuntimeSignal(
    identifiedRuntimeSignal({
      type: "SpawnFailed",
      agentId: String(id),
      executionGeneration: agent.executionGeneration,
      spawnIncarnationId: agent.turnIncarnationId,
      error:
        errorClass === "transient"
          ? "git fetch origin failed: unexpected http status code: 503"
          : "agent binary not found",
      errorClass,
    }),
    testSignalContext({
      runtimeId: agent.runtimeId,
      connectionId: `test:${agent.runtimeId}`,
      signalId: crypto.randomUUID(),
      sessionAuthority: sessionAuthority(agent.runtimeId, `test:${agent.runtimeId}`, 1),
    }),
  );
}
