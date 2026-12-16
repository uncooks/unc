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
  return false;
}
