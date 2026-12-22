import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { agents, type events, taskEffects } from "@/server/db/schema";
import { invalidationProgress } from "@/server/engine/agent-execution-repo";
import { lockLifecycleTaskPrefix } from "@/server/lifecycle/owner-locks";
import { armTaskDueWork } from "@/server/scheduler/due-work-producers";
import { requestDispatch } from "@/server/scheduler/wakeups";
import type { Tx } from "@/server/task-state/tx";
import type { TaskEffectRow } from "./claim";
import { effectSuccessColumns } from "./lease";
import { rearmEffect } from "./rearm";
import { effectRetryReset } from "./retry-state";
import { readStopListing, stoppedRuntimeEvidenceSql } from "./stop-journal";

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

/** Consume the recorded journal fact inside its runtime receipt transaction. */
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
  if (!(await lockLifecycleTaskPrefix(tx, event.taskId))) return;
  const [agent] = await tx
    .select({ id: agents.id })
    .from(agents)
    .where(and(eq(agents.taskId, event.taskId), eq(agents.id, event.payload.agentId)))
    .for("update");
  if (!agent) return;
  const effects = await tx
    .select()
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.taskId, event.taskId),
        sql`${taskEffects.effectKind} = 'runtime_stop' AND ${taskEffects.attemptState} = 'dispatched'`,
        inArray(taskEffects.state, ["ambiguous", "leased"]),
        eq(taskEffects.agentId, String(agent.id)),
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
