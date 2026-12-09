/* oxlint-disable unc/no-owner-write-outside-task-boundary */
import { and, eq, inArray, isNull, sql, type SQL } from "drizzle-orm";
import { agents, taskEffects } from "@/server/db/schema";
import { dbNow, dbNowPlus } from "@/server/db/sql-clock";
import type { Tx } from "@/server/task-state/tx";
import { IDLE_TTL_STOP_REASON } from "./idle-agent-rest";
import { runtimeAgentIdleIntervalSql } from "./idle-agent-timeout";

type IdleStopOwner = Pick<
  typeof agents.$inferSelect,
  | "id"
  | "taskId"
  | "stopReason"
  | "intentionalStopAt"
  | "runtimeId"
  | "turnIncarnationId"
  | "executionGeneration"
>;

/** The owner's exact pending/leased, never-dispatched idle-TTL `runtime_stop`, or null when it has no idle stop marker. */
export function exactUnsentIdleStopWhere(owner: IdleStopOwner): SQL | null {
  if (
    owner.stopReason !== IDLE_TTL_STOP_REASON ||
    !owner.intentionalStopAt ||
    !owner.runtimeId ||
    !owner.turnIncarnationId
  )
    return null;
  return (
    and(
      eq(taskEffects.taskId, owner.taskId),
      eq(taskEffects.effectKind, "runtime_stop"),
      eq(taskEffects.agentId, String(owner.id)),
      eq(taskEffects.runtimeId, owner.runtimeId),
      eq(taskEffects.executionGeneration, owner.executionGeneration),
      eq(taskEffects.spawnIncarnationId, owner.turnIncarnationId),
      inArray(taskEffects.state, ["pending", "leased"]),
      isNull(taskEffects.dispatchedAt),
      sql`${taskEffects.payload}->>'reason' = ${IDLE_TTL_STOP_REASON}`,
      sql`${taskEffects.payload}->'idleRest'->>'requestedAt' = ${owner.intentionalStopAt.toISOString()}`,
    ) ?? null
  );
}

/** Caller holds the task and agent locks across insertion and this cancellation. */
export async function cancelUnsentIdleStopForInput(tx: Tx, owner: IdleStopOwner): Promise<boolean> {
  const exactStop = exactUnsentIdleStopWhere(owner);
  if (exactStop === null) return false;
  const cancelled = await tx
    .update(taskEffects)
    .set({
      state: "dead",
      leaseToken: null,
      leaseExpiresAt: null,
      lastError: "new input cancelled unsent idle stop",
      updatedAt: dbNow(),
    })
    .where(exactStop)
    .returning({ id: taskEffects.id });
  if (cancelled.length === 0) return false;
  await tx
    .update(agents)
    .set({
      intentionalStopAt: null,
      stopReason: null,
      idleRestInputGraceUntil: dbNowPlus(runtimeAgentIdleIntervalSql(sql`${owner.runtimeId}`)),
    })
    .where(eq(agents.id, owner.id));
  return true;
}
