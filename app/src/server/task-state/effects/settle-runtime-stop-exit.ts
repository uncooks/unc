import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { type events, taskEffects } from "@/server/db/schema";
import { invalidationProgress } from "@/server/engine/agent-execution-repo";
import { armTaskDueWork } from "@/server/scheduler/due-work-producers";
import { requestDispatch } from "@/server/scheduler/wakeups";
import type { Tx } from "@/server/task-state/tx";
import type { TaskEffectRow } from "./claim";
import { effectSuccessColumns } from "./lease";
import { rearmEffect } from "./rearm";
import { effectRetryReset } from "./retry-state";
import { isUnexcludedStopSql, readStopListing, stoppedRuntimeEvidenceSql } from "./stop-journal";

const clearAmbiguity = { ambiguousAt: null, ambiguityDetail: null } as const;

export async function rearmInvalidationStop(tx: Tx, effect: TaskEffectRow) {
  const [pending] = await rearmEffect(tx, effect.id, {
    clearRetryGate: true,
    changes: { ...effectRetryReset, ...clearAmbiguity, lastError: null },
  });
  return pending !== undefined;
}

/** Caller holds the task, task state and agent; the effect is read under lock. */
export async function settleLockedStopFromExit(
  tx: Tx,
  effect: TaskEffectRow,
  exitId?: string,
): Promise<"settled" | "stamped" | false> {
  if (
    effect.effectKind !== "runtime_stop" ||
    effect.attemptState !== "dispatched" ||
    (effect.state !== "ambiguous" && effect.state !== "leased") ||
    effect.runtimeId === null
  )
    return false;
  const [proved] = await tx
    .select({ id: taskEffects.id })
    .from(taskEffects)
    .where(and(eq(taskEffects.id, effect.id), stoppedRuntimeEvidenceSql("exit", exitId)));
  if (!proved) return false;
  return settleProvedStop(tx, effect);
}

async function settleProvedStop(
  tx: Tx,
  effect: TaskEffectRow,
): Promise<"settled" | "stamped" | false> {
  if (
    typeof effect.payload === "object" &&
    effect.payload !== null &&
    "executionInvalidationCleanup" in effect.payload
  ) {
    const listing = await readStopListing(tx, effect);
    const result = {
      invalidation: {
        ...invalidationProgress(effect),
        stopAccepted: true as const,
        stopListingId: listing?.id ?? null,
      },
    };
    if (effect.state === "ambiguous") {
      const [pending] = await rearmEffect(tx, effect.id, {
        clearRetryGate: true,
        changes: { ...effectRetryReset, ...clearAmbiguity, lastError: null, result },
      });
      if (!pending) return false;
    } else {
      // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Journal proof stamps only continuation progress under the task, agent and effect locks.
      await tx.update(taskEffects).set({ result }).where(eq(taskEffects.id, effect.id));
      await requestDispatch(tx, effect.runtimeId);
      return "stamped";
    }
  } else {
    // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Journal proof consumes only the exact stop under the task, agent and effect locks.
    await tx
      .update(taskEffects)
      .set({
        ...effectSuccessColumns(),
        ...clearAmbiguity,
      })
      .where(eq(taskEffects.id, effect.id));
  }
  await requestDispatch(tx, effect.runtimeId);
  return "settled";
}

/** A confirmed removal is exact absence under the runtime, task and agent locks. */
export async function settleRuntimeStopsFromRemoval(
  tx: Tx,
  owner: {
    taskId: string;
    agentId: number;
    runtimeId: string;
    executionGeneration: number;
    spawnIncarnationId: string;
  },
): Promise<void> {
  const rows = await tx
    .select()
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.taskId, owner.taskId),
        eq(taskEffects.effectKind, "runtime_stop"),
        inArray(taskEffects.state, ["leased", "ambiguous"]),
        eq(taskEffects.attemptState, "dispatched"),
        eq(taskEffects.agentId, String(owner.agentId)),
        eq(taskEffects.runtimeId, owner.runtimeId),
        eq(taskEffects.executionGeneration, owner.executionGeneration),
        eq(taskEffects.spawnIncarnationId, owner.spawnIncarnationId),
        isUnexcludedStopSql(),
      ),
    )
    .orderBy(asc(taskEffects.id))
    .for("update");
  let settled = false;
  for (const effect of rows) {
    if ((await settleProvedStop(tx, effect)) === "settled") settled = true;
  }
  if (settled) await armTaskDueWork(tx, owner.taskId, { skipIfArmed: true });
}

/**
 * Call in the transaction that appended this exit. The append holds the task,
 * task state and agent locks before this function locks the stop effects.
 */
export async function settleRuntimeStopsFromExit(
  tx: Tx,
  event: Pick<typeof events.$inferSelect, "id" | "taskId" | "source" | "eventType" | "payload">,
) {
  if (
    event.source !== "runtime" ||
    event.eventType !== "AgentLifecycleExited" ||
    typeof event.payload !== "object" ||
    !("agentId" in event.payload) ||
    typeof event.payload.agentId !== "number" ||
    !("runtimeId" in event.payload) ||
    typeof event.payload.runtimeId !== "string" ||
    !("spawnIncarnationId" in event.payload) ||
    typeof event.payload.spawnIncarnationId !== "string"
  )
    return;
  const effects = await tx
    .select()
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.taskId, event.taskId),
        sql`${taskEffects.effectKind} = 'runtime_stop' AND ${taskEffects.attemptState} = 'dispatched'`,
        inArray(taskEffects.state, ["ambiguous", "leased"]),
        isUnexcludedStopSql(),
        eq(taskEffects.agentId, String(event.payload.agentId)),
        eq(taskEffects.runtimeId, event.payload.runtimeId),
        eq(taskEffects.spawnIncarnationId, event.payload.spawnIncarnationId),
      ),
    )
    .orderBy(asc(taskEffects.id))
    .for("update");
  let settled = false;
  for (const effect of effects) {
    if ((await settleLockedStopFromExit(tx, effect, event.id)) === "settled") settled = true;
  }
  if (settled) await armTaskDueWork(tx, event.taskId, { skipIfArmed: true });
}
