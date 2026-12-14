import { effectRetryReset } from "@/server/task-state/effects/retry-state";
/* oxlint-disable unc/no-owner-write-outside-task-boundary */
import { and, eq, inArray, or, sql } from "drizzle-orm";
import { taskEffects } from "@/server/db/schema";
import { dbNow } from "@/server/db/sql-clock";
import type { Tx } from "@/server/task-state/tx";
import { AGENT_SPAWN_REPAIR_PREFIX } from "@/server/task-state/effects/agent-spawn-identity";

const TERMINAL_SPAWN_SETTLEMENT_REASON = "task no longer permits delivery recovery";

/** Release every database-only spawn owner while the caller holds the terminal task lock. */
export async function settleTerminalAgentSpawnRequests(tx: Tx, taskId: string): Promise<number> {
  const settled = await tx
    .update(taskEffects)
    .set({
      state: "succeeded",
      ...effectRetryReset,
      attemptState: "acked",
      leaseToken: null,
      leaseExpiresAt: null,
      lastError: TERMINAL_SPAWN_SETTLEMENT_REASON,
      ambiguousAt: null,
      ambiguityDetail: null,
      updatedAt: dbNow(),
    })
    .where(
      and(
        eq(taskEffects.taskId, taskId),
        inArray(taskEffects.state, ["pending", "leased", "ambiguous"]),
        or(
          eq(taskEffects.effectKind, "agent_spawn_request"),
          and(
            eq(taskEffects.effectKind, "db_repair"),
            sql`${taskEffects.payload}->>'repairKey' LIKE ${`${AGENT_SPAWN_REPAIR_PREFIX}%`}`,
          ),
        ),
      ),
    )
    .returning({ id: taskEffects.id });
  return settled.length;
}
