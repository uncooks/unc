import { readTaskExecutionPaused } from "@/server/task-state/pause-policy";
import { and, eq, inArray, sql, getColumns } from "drizzle-orm";
import { agents, taskEffects, tasks, taskStates } from "@/server/db/schema";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import type { TaskEffectRow } from "./claim";
import { mutateTaskPresentationInTransaction } from "@/server/task-state/presentation-mutation";
import { serializeProjectionMutationInput } from "@/server/task-state/transition-input";
import { hashTaskStatePayload } from "@/server/task-state/payload-hash";
import { requestDispatch } from "@/server/scheduler/wakeups";

/** Confirm one recycle under task → state → agent → effect locks, from ACK or exact exit. */
export async function confirmValidatorRecycleStop(
  tx: AppDbOrTx,
  effect: TaskEffectRow,
  options: {
    lockedOwner?: typeof agents.$inferSelect;
    lockedTerminalOwner?: boolean;
    lockedEffect?: TaskEffectRow;
    lockedClock?: Date;
    leaseToken?: string;
    requireConfirmed?: boolean;
  } = {},
): Promise<"confirmed" | "already_confirmed" | "superseded" | "not_applicable"> {
  if ("$client" in tx)
    return tx.transaction((inner) => confirmValidatorRecycleStop(inner, effect, options));
  const validatorRecycleToken =
    typeof effect.payload === "object" &&
    effect.payload !== null &&
    "validatorRecycleToken" in effect.payload
      ? effect.payload.validatorRecycleToken
      : undefined;
  if (
    typeof validatorRecycleToken !== "string" ||
    effect.effectKind !== "runtime_stop" ||
    effect.executionGeneration === null ||
    effect.runtimeId === null ||
    effect.agentId === null ||
    effect.target !== effect.agentId
  )
    return "not_applicable";
  const agentId = Number(effect.agentId);
  const runtimeId = effect.runtimeId;
  const executionGeneration = effect.executionGeneration;
  const spawnIncarnationId = effect.spawnIncarnationId;
  let terminalOwner = options.lockedTerminalOwner ?? false;
  if (!options.lockedOwner) {
    const [task] = await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(eq(tasks.id, effect.taskId))
      .for(TASK_ROW_LOCK);
    const [state] = await tx
      .select({ taskId: taskStates.taskId, phase: taskStates.phase })
      .from(taskStates)
      .where(eq(taskStates.taskId, effect.taskId))
      .for("update");
    terminalOwner = task !== undefined && state?.phase === "closed";
  }
  // LATERAL depends on the row-locking owner subquery, so the effect lock
  // follows the agent lock. clock_timestamp() is projected after both locks.
  const ownerQuery = tx
    .select()
    .from(agents)
    .where(and(eq(agents.id, agentId), eq(agents.taskId, effect.taskId)))
    .for("update")
    .limit(1)
    .as("recycle_owner");
  const effectQuery = tx
    .select()
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.id, effect.id),
        sql`${ownerQuery.id} IS NOT NULL`,
        inArray(taskEffects.state, ["pending", "leased", "ambiguous", "succeeded"]),
      ),
    )
    .for("update")
    .limit(1)
    .as("recycle_stop");
  const locked =
    options.lockedOwner && options.lockedEffect && options.lockedClock
      ? { owner: options.lockedOwner, effect: options.lockedEffect, clock: options.lockedClock }
      : (
          await tx
            .select({
              owner: getColumns(ownerQuery),
              effect: getColumns(effectQuery),
              clock: sql`clock_timestamp()`.mapWith(taskEffects.leaseExpiresAt),
            })
            .from(ownerQuery)
            .innerJoinLateral(effectQuery, sql`true`)
            .limit(1)
        ).at(0);
  const owner = locked?.owner;
  if (!terminalOwner && (await readTaskExecutionPaused(tx, { taskId: effect.taskId, agentId })))
    return "not_applicable";
  if (
    !owner ||
    owner.id !== agentId ||
    owner.taskId !== effect.taskId ||
    owner.runtimeId !== runtimeId ||
    owner.turnIncarnationId !== spawnIncarnationId ||
    owner.validatorRecycleToken !== validatorRecycleToken
  )
    return "not_applicable";
  const replay =
    owner.executionGeneration === executionGeneration + 1 &&
    owner.validatorRecycleStopConfirmedAt !== null;
  if (
    !replay &&
    (owner.executionGeneration !== executionGeneration ||
      owner.validatorRecycleStopConfirmedAt !== null)
  )
    return "not_applicable";
  if (options.requireConfirmed && !replay && !terminalOwner) return "not_applicable";
  const current = locked.effect;
  if (
    options.leaseToken &&
    (current.state !== "leased" ||
      current.leaseToken !== options.leaseToken ||
      !current.leaseExpiresAt ||
      current.leaseExpiresAt <= locked.clock)
  )
    return "not_applicable";
  if (
    current.effectKind !== "runtime_stop" ||
    current.agentId !== effect.agentId ||
    (current.state === "succeeded" && !replay && !terminalOwner) ||
    current.taskId !== effect.taskId ||
    current.target !== effect.target ||
    current.runtimeId !== runtimeId ||
    current.executionGeneration !== executionGeneration ||
    current.spawnIncarnationId !== spawnIncarnationId ||
    JSON.stringify(current.payload) !== JSON.stringify(effect.payload)
  )
    return "not_applicable";
  // A closed owner's teardown owns this frozen execution, including a stop
  // already dispatched by the recycle: its closure cleanup and stop are frozen
  // at this generation. Do not advance it or run continuation.
  if (terminalOwner) return "superseded";
  if (replay) return "already_confirmed";
  const confirmedAt = new Date();
  // Close out the running-time accumulator by hand: owner mutations
  // carry values, not the SQL fragments `runningTimeFor` produces.
  const runningMs =
    owner.runningMs +
    (owner.state === "working" && owner.runningSince !== null
      ? Math.max(0, confirmedAt.getTime() - owner.runningSince.getTime())
      : 0);
  await mutateTaskPresentationInTransaction(
    tx,
    {
      taskId: effect.taskId,
      commandId: `${effect.id}:recycle-confirm`,
      kind: "recompute_projections",
      ingress: "effect_callback",
      payloadHash: hashTaskStatePayload({ effectId: effect.id, validatorRecycleToken }),
    },
    serializeProjectionMutationInput({
      ownerMutations: [
        {
          ownerKind: "agent",
          ownerId: agentId,
          expected: {
            executionGeneration: owner.executionGeneration,
            validatorRecycleToken: owner.validatorRecycleToken,
            validatorRecycleStopConfirmedAt: owner.validatorRecycleStopConfirmedAt,
            state: owner.state,
            pid: owner.pid,
            stoppedAt: owner.stoppedAt,
            runningMs: owner.runningMs,
            runningSince: owner.runningSince,
          },
          changes: {
            executionGeneration: executionGeneration + 1,
            validatorRecycleToken,
            validatorRecycleStopConfirmedAt: confirmedAt,
            state: "unknown",
            pid: null,
            stoppedAt: confirmedAt,
            runningMs,
            runningSince: null,
          },
        },
      ],
    }),
  );
  await requestDispatch(tx, runtimeId);
  return "confirmed";
}
