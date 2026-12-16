import { coordinatorWakeEvidenceSql } from "@/server/engine/spawn-request-eligibility";
import { sql } from "drizzle-orm";
import type { TaskEffectRow } from "./claim";
import type { Tx } from "@/server/task-state/tx";

/** Successful effect settlement clears the complete retry episode. */
export const effectRetryReset = {
  retryAttempts: 0,
  retryFirstFailedAt: null,
  retryNotBefore: null,
  retryGaveUpAt: null,
  retryLastError: null,
} as const;

/** Check only under the task and effect locks, including recovery of abandoned leases. */
export async function dependencyOwnsRetry(tx: Tx, effect: TaskEffectRow) {
  if (effect.effectKind === "agent_session_purge") {
    const { purgeHandedOff } = await import("@/server/engine/worktree-cleanup");
    return purgeHandedOff(tx, effect);
  }
  if (
    effect.effectKind !== "agent_spawn_request" ||
    effect.result !== null ||
    effect.dispatchedAt ||
    effect.retryLastError !== "Waiting for coordinator wake" ||
    !effect.payload ||
    typeof effect.payload !== "object" ||
    !("coordinatorWakeId" in effect.payload) ||
    typeof effect.payload.coordinatorWakeId !== "string"
  )
    return false;
  const evidence = coordinatorWakeEvidenceSql(
    effect.payload.coordinatorWakeId,
    effect.taskId,
    effect.originCycle,
  );
  return (await tx.execute(sql`SELECT 1 FROM (${evidence}) dependency`)).rows.length === 1;
}
