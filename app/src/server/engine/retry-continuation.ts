import { and, eq, inArray, like } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { agents, taskEffects, taskStates } from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";

/**
 * A provider-retry replacement carries its `continue` as a `retry_resume:`
 * `runtime_input` effect, not a pending-input row. Until the replacement's
 * first input turn (`turnEpoch` 0), its Idle is the spawn settling, not the
 * end of work: reminders, the coordinator review dream and dormant parking
 * all wait for the Continue turn.
 */
export async function retryContinuationPrecedesInitialIdle(
  db: AppDb | Tx,
  agent: Pick<
    typeof agents.$inferSelect,
    "id" | "taskId" | "runtimeId" | "executionGeneration" | "turnIncarnationId"
  >,
  turnEpoch: number | null | undefined,
): Promise<boolean> {
  if (turnEpoch !== 0 || !agent.runtimeId || !agent.turnIncarnationId) return false;
  const [continuation] = await db
    .select({ id: taskEffects.id })
    .from(taskEffects)
    .innerJoin(
      taskStates,
      and(eq(taskStates.taskId, taskEffects.taskId), eq(taskStates.cycle, taskEffects.originCycle)),
    )
    .where(
      and(
        eq(taskEffects.taskId, agent.taskId),
        eq(taskEffects.effectKind, "runtime_input"),
        like(taskEffects.originKey, "retry\\_resume:%"),
        eq(taskEffects.target, String(agent.id)),
        eq(taskEffects.agentId, String(agent.id)),
        eq(taskEffects.runtimeId, agent.runtimeId),
        eq(taskEffects.executionGeneration, agent.executionGeneration),
        eq(taskEffects.spawnIncarnationId, agent.turnIncarnationId),
        // ACK success and ACK uncertainty both leave turn-start evidence outstanding.
        inArray(taskEffects.state, ["pending", "leased", "ambiguous", "succeeded"]),
      ),
    )
    .limit(1);
  return continuation !== undefined;
}
