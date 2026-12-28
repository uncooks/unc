import { AUTO_START_MAX, chargeUnsentStart } from "@/server/engine/auto-start-budget";
import { isSpawnFailureFence } from "@/lib/agent-error-kind";
import { fenceRestartLoopInTransaction } from "@/server/engine/restart-loop-fence";
import { publishInsertedTaskEvent } from "@/server/engine/events";
import { lockActiveEffectLeaseForCommit } from "@/server/task-state/effects/lease";
import { killFailedRuntimeStartEffect } from "@/server/task-state/effects/runtime-spawn-settlement";
import { jsonValueSchema } from "@/lib/json-value";
import { lockLifecycleTaskPrefix } from "@/server/lifecycle/owner-locks";
import { killEffect } from "@/server/task-state/effects/lease";
import { productionTaskEntityMutationBoundary } from "@/server/engine/user-signals";
import { lockRuntimeCapacity } from "@/server/task-state/runtime-capacity";
import type { SessionAuthority } from "@/server/runtime/session-authority";
import { and, asc, eq, getColumns, inArray, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { agents, taskEffects } from "@/server/db/schema";
import { dbNow } from "@/server/db/sql-clock";
import {
  isTaskPauseStop,
  settlePauseStopProofInTransaction,
  settleTaskResumeLaunchInTransaction,
} from "@/server/engine/task-pause";
import { unclaimPendingInputsForIncarnation } from "@/server/engine/pending-input-outbox";
import { appendAndProjectAgentLifecycle } from "@/server/lifecycle/projector";
import { requestDispatch } from "@/server/scheduler/wakeups";
import { rearmEffect } from "@/server/task-state/effects/rearm";
import { effectRetryReset } from "@/server/task-state/effects/retry-state";
import { runtimeStopPayloadSchema } from "@/server/task-state/effects/intents";
import type { TaskEffectRow } from "@/server/task-state/effects/claim";
import type { Tx } from "@/server/task-state/tx";

/** Strict persisted stop tag; accepts untrusted effect JSON before narrowing. */
export function isTaskPauseStopPayload(payload: TaskEffectRow["payload"]): boolean {
  const parsed = jsonValueSchema.safeParse(payload);
  return parsed.success && isTaskPauseStop(parsed.data);
}

export interface TaskPauseExecution {
  agentId: number;
  runtimeId: string;
  executionGeneration: number;
  spawnIncarnationId: string;
}

/** Retained stop ownership is independent of the task's current pause flags. */
export async function findTaskPauseStop(
  db: AppDb | Tx,
  identity: TaskPauseExecution,
): Promise<TaskEffectRow | undefined> {
  const rows = await db
    .select()
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.effectKind, "runtime_stop"),
        eq(taskEffects.agentId, String(identity.agentId)),
        eq(taskEffects.target, String(identity.agentId)),
        eq(taskEffects.runtimeId, identity.runtimeId),
        eq(taskEffects.executionGeneration, identity.executionGeneration),
        eq(taskEffects.spawnIncarnationId, identity.spawnIncarnationId),
        sql`${taskEffects.payload}->'taskPause' IS NOT NULL`,
      ),
    )
    .orderBy(asc(taskEffects.id));
  return rows.find((row) => isTaskPauseStopPayload(row.payload));
}

/** Exact persisted launch identity; incarnation spelling is part of the text key. */
export function taskPauseExecutionKey(identity: TaskPauseExecution): string {
  return JSON.stringify([
    identity.agentId,
    identity.runtimeId,
    identity.executionGeneration,
    identity.spawnIncarnationId,
  ]);
}

/** Retained predecessors and current candidates share one exact-identity lookup. */
export async function findTaskPauseStopsBatch(
  db: AppDb | Tx,
  identities: readonly TaskPauseExecution[],
): Promise<Map<string, TaskEffectRow>> {
  const requested = new Map(
    identities.map((identity) => [taskPauseExecutionKey(identity), identity]),
  );
  const found = new Map<string, TaskEffectRow>();
  if (requested.size === 0) return found;
  const values = sql.join(
    [...requested.values()].map(
      (identity) => sql`(${String(identity.agentId)}::text, ${identity.runtimeId}::text,
        ${identity.executionGeneration}::integer, ${identity.spawnIncarnationId}::text)`,
    ),
    sql`, `,
  );
  const rows = await db
    .select(getColumns(taskEffects))
    .from(taskEffects)
    .innerJoin(
      sql`(VALUES ${values}) AS requested_pause_stop(agent_id, runtime_id, execution_generation, spawn_incarnation_id)`,
      and(
        eq(taskEffects.agentId, sql`requested_pause_stop.agent_id`),
        eq(taskEffects.target, sql`requested_pause_stop.agent_id`),
        eq(taskEffects.runtimeId, sql`requested_pause_stop.runtime_id`),
        eq(taskEffects.executionGeneration, sql`requested_pause_stop.execution_generation`),
        eq(taskEffects.spawnIncarnationId, sql`requested_pause_stop.spawn_incarnation_id`),
      ),
    )
    .where(
      and(
        eq(taskEffects.effectKind, "runtime_stop"),
        sql`${taskEffects.payload}->'taskPause' IS NOT NULL`,
      ),
    )
    .orderBy(asc(taskEffects.id));
  for (const row of rows) {
    if (
      row.agentId === null ||
      row.runtimeId === null ||
      row.executionGeneration === null ||
      row.spawnIncarnationId === null ||
      !isTaskPauseStopPayload(row.payload)
    )
      continue;
    const key = taskPauseExecutionKey({
      agentId: Number(row.agentId),
      runtimeId: row.runtimeId,
      executionGeneration: row.executionGeneration,
      spawnIncarnationId: row.spawnIncarnationId,
    });
    if (!found.has(key)) found.set(key, row);
  }
  return found;
}

/** The caller holds runtime, task/state and exact agent before settling evidence. */
export async function settleTaskPauseStopEvidence(
  tx: Tx,
  effect: TaskEffectRow,
  proof: { kind: "exited" | "stopped" | "absent"; id: string },
): Promise<void> {
  const payload = runtimeStopPayloadSchema.parse(effect.payload);
  if (
    !("taskPause" in payload) ||
    !payload.taskPause ||
    !isTaskPauseStopPayload(effect.payload) ||
    effect.runtimeId === null ||
    effect.executionGeneration === null ||
    effect.spawnIncarnationId === null
  )
    throw new Error("Task pause stop is missing exact retained ownership");
  // Several pause commands can retain stops for the same physical predecessor.
  // One exact terminal fact settles every such obligation under the same owner locks.
  const matching = await tx
    .select()
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.taskId, effect.taskId),
        eq(taskEffects.effectKind, "runtime_stop"),
        eq(taskEffects.agentId, String(effect.agentId)),
        eq(taskEffects.target, effect.target),
        eq(taskEffects.runtimeId, effect.runtimeId),
        eq(taskEffects.executionGeneration, effect.executionGeneration),
        eq(taskEffects.spawnIncarnationId, effect.spawnIncarnationId),
        sql`${taskEffects.payload}->'taskPause' IS NOT NULL`,
      ),
    );
  const runtimeIds = new Set([effect.runtimeId]);
  const stopIds: string[] = [];
  for (const stop of matching) {
    if (!isTaskPauseStopPayload(stop.payload)) continue;
    const tag = runtimeStopPayloadSchema.parse(stop.payload);
    if (!("taskPause" in tag) || !tag.taskPause) continue;
    stopIds.push(stop.id);
    const work = await settlePauseStopProofInTransaction(
      tx,
      {
        agentId: Number(effect.agentId),
        runtimeId: effect.runtimeId,
        executionGeneration: effect.executionGeneration,
        spawnIncarnationId: effect.spawnIncarnationId,
        ...("resumeOwnerId" in tag.taskPause
          ? { resumeOwnerId: tag.taskPause.resumeOwnerId }
          : { cancelledForkRootAttemptId: tag.taskPause.cancelledForkRootAttemptId }),
      },
      proof,
    );
    for (const runtimeId of work.runtimeIds) runtimeIds.add(runtimeId);
  }
  // Terminal process evidence can settle a live dispatch lease; an accepted ACK cannot.
  // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- exact effect proof metadata; callers hold runtime/task/state/agent and publish the owner sources.
  await tx
    .update(taskEffects)
    .set({
      state: "succeeded",
      ...effectRetryReset,
      attemptState: "acked",
      leaseToken: null,
      leaseExpiresAt: null,
      ambiguousAt: null,
      ambiguityDetail: null,
      lastError: null,
      updatedAt: dbNow(),
    })
    .where(
      and(
        inArray(taskEffects.id, stopIds),
        inArray(taskEffects.state, ["pending", "leased", "ambiguous"]),
      ),
    );
  // Terminal evidence also closes an unobserved start command for this predecessor.
  // Leaving it ambiguous would retain a physical slot after its exact process ended.
  const starts = await tx
    .select()
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.taskId, effect.taskId),
        eq(taskEffects.agentId, String(effect.agentId)),
        eq(taskEffects.runtimeId, effect.runtimeId),
        eq(taskEffects.executionGeneration, effect.executionGeneration),
        eq(taskEffects.spawnIncarnationId, effect.spawnIncarnationId),
        inArray(taskEffects.effectKind, ["runtime_spawn", "runtime_wake"]),
        inArray(taskEffects.state, ["pending", "leased", "ambiguous"]),
      ),
    )
    .orderBy(asc(taskEffects.id));
  for (const start of starts)
    await killFailedRuntimeStartEffect(tx, start, "Paused predecessor process ended");
  await unclaimPendingInputsForIncarnation(tx, Number(effect.agentId), effect.spawnIncarnationId);
  await requestDispatch(tx, [...runtimeIds]);
}

/** Project conclusive absence only; socket disconnect and unknown state never call this seam. */
export async function projectTaskPauseProcessAbsence(
  tx: Tx,
  effect: TaskEffectRow,
  proof: { kind: "stopped" | "absent"; id: string },
): Promise<void> {
  if (
    effect.runtimeId === null ||
    effect.executionGeneration === null ||
    effect.spawnIncarnationId === null
  )
    throw new Error("Task pause absence has no exact process identity");
  const agentId = Number(effect.agentId);
  const [owner] = await tx.select().from(agents).where(eq(agents.id, agentId)).for("update");
  if (
    owner &&
    owner.runtimeId === effect.runtimeId &&
    owner.executionGeneration === effect.executionGeneration &&
    owner.turnIncarnationId === effect.spawnIncarnationId &&
    owner.lastLifecycleEventId !== null
  ) {
    await appendAndProjectAgentLifecycle(tx, {
      taskId: owner.taskId,
      agentId,
      subjectAlreadyLocked: true,
      previousLifecycleEventId: owner.lastLifecycleEventId,
      dedupeKey: `task-pause-absence:${effect.id}:${proof.id}`,
      source: "runtime",
      payload: {
        type: "AgentLifecycleReconciled",
        agentId,
        runtimeId: effect.runtimeId,
        executionGeneration: owner.executionGeneration,
        spawnIncarnationId: owner.turnIncarnationId,
        processAbsent: true,
        state: "unknown",
        pid: null,
        turnEpoch: owner.turnEpoch,
        runtimeObservedState: "unknown",
        runtimeObservedAt: new Date().toISOString(),
        runtimeObservedTurnEpoch: null,
      },
    });
  }
  await settleTaskPauseStopEvidence(tx, effect, proof);
}

/** A late predecessor observation repeats its retained stop without retiring ordinary agents. */
export async function rearmObservedTaskPauseStop(tx: Tx, effect: TaskEffectRow): Promise<void> {
  if (effect.state === "leased" || effect.state === "pending") return;
  await rearmEffect(tx, effect.id, {
    reset: true,
    predicate: inArray(taskEffects.state, ["ambiguous", "succeeded", "dead"]),
  });
}

/** Observed successor reality releases the durable hold; send/ACK never enters here. */
export async function settleObservedTaskResumeLaunch(
  tx: Tx,
  identity: TaskPauseExecution,
): Promise<void> {
  const work = await settleTaskResumeLaunchInTransaction(tx, identity, "spawned");
  await requestDispatch(tx, work.runtimeIds);
}

/** Root effect entry: runtime capacity precedes task/state and exact agent locks. */
export async function runTaskPauseEffectTransaction<T>(
  db: AppDb,
  effect: TaskEffectRow,
  mutate: (tx: Tx) => Promise<T>,
  authority?: SessionAuthority,
): Promise<T> {
  if (effect.runtimeId === null) throw new Error("Task pause effect has no runtime");
  const runtimeId = effect.runtimeId;
  const boundary = productionTaskEntityMutationBoundary(db);
  return boundary.settle(
    db.transaction(async (tx) => {
      await authority?.assertHeld(tx);
      await lockRuntimeCapacity(tx, runtimeId);
      return boundary.mutateBatchInTransaction(tx, [effect.taskId], async (ownerTx) => ({
        value: await mutate(ownerTx),
        targets: [
          {
            taskId: effect.taskId,
            sources: ["agents", "task_effects.start_owner"],
            armDueWork: true,
          },
        ],
      }));
    }),
    [effect.taskId],
  );
}

/**
 * A permanently refused launch and its finite hold settle in the same owner commit.
 * `startFailed` counts an unsent automatic start and stops the agent at the limit.
 */
export async function settleTaskResumeStartFailure(
  db: AppDb,
  effect: TaskEffectRow,
  leaseToken: string,
  error: string,
  reason?: "auto_start_cap" | "spawn_fenced",
  startFailed?: true,
): Promise<Awaited<ReturnType<typeof killEffect>>> {
  if (
    effect.runtimeId === null ||
    effect.executionGeneration === null ||
    effect.spawnIncarnationId === null
  )
    return killEffect(db, { id: effect.id, leaseToken }, error);
  const identity = {
    agentId: Number(effect.agentId),
    runtimeId: effect.runtimeId,
    executionGeneration: effect.executionGeneration,
    spawnIncarnationId: effect.spawnIncarnationId,
  };
  let fenceEvents: Awaited<ReturnType<typeof fenceRestartLoopInTransaction>> = [];
  const result = await runTaskPauseEffectTransaction(db, effect, async (tx) => {
    await lockLifecycleTaskPrefix(tx, effect.taskId);
    const [agent] = await tx
      .select()
      .from(agents)
      .where(eq(agents.id, identity.agentId))
      .for("update");
    const exactAbsentOwner =
      agent?.taskId === effect.taskId &&
      agent.runtimeId === identity.runtimeId &&
      agent.executionGeneration === identity.executionGeneration &&
      agent.turnIncarnationId === identity.spawnIncarnationId &&
      agent.pid === null &&
      agent.runtimeSpawnAcceptedIncarnationId !== identity.spawnIncarnationId;
    const fenced = isSpawnFailureFence(agent?.errorType);
    if (reason !== undefined) {
      const locked = await lockActiveEffectLeaseForCommit(tx, { id: effect.id, leaseToken });
      if (
        !exactAbsentOwner ||
        locked.outcome !== "applied" ||
        locked.effect.taskId !== effect.taskId ||
        locked.effect.runtimeId !== identity.runtimeId ||
        locked.effect.agentId !== effect.agentId ||
        locked.effect.executionGeneration !== identity.executionGeneration ||
        locked.effect.spawnIncarnationId !== identity.spawnIncarnationId ||
        locked.effect.attemptState !== effect.attemptState ||
        locked.effect.dispatchedAt?.getTime() !== effect.dispatchedAt?.getTime()
      ) {
        return { outcome: "lost_lease" as const };
      }
      if (!fenced && (reason === "spawn_fenced" || agent.autoStartCount < AUTO_START_MAX)) {
        const [pending] = await rearmEffect(tx, effect.id, { reset: true });
        return pending
          ? { outcome: "applied" as const, effect: pending }
          : { outcome: "lost_lease" as const };
      }
    }
    let capped = reason === "auto_start_cap" && exactAbsentOwner && !fenced ? agent : null;
    if (startFailed && reason === undefined && exactAbsentOwner && !fenced) {
      const locked = await lockActiveEffectLeaseForCommit(tx, { id: effect.id, leaseToken });
      if (locked.outcome !== "applied") return { outcome: "lost_lease" as const };
      const charge = await chargeUnsentStart(tx, { agent, effect: locked.effect });
      if (charge.kind === "exhausted") capped = charge.agent;
    }
    const killed = await killEffect(tx, { id: effect.id, leaseToken }, error);
    if (killed.outcome === "applied") {
      if (capped) {
        fenceEvents = await fenceRestartLoopInTransaction(tx, {
          agent: capped,
          limit: "auto_start_cap",
          occurrenceId: effect.id,
        });
      }
      // killEffect releases a bound resume hold and wakes this runtime's slots.
      if (reason !== undefined || capped) await requestDispatch(tx, identity.runtimeId);
    }
    return killed;
  });
  for (const event of fenceEvents) await publishInsertedTaskEvent(db, event);
  return result;
}
