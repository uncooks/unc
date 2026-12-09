import { and, eq, inArray, isNotNull } from "drizzle-orm";

import { taskEffects } from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";

export const AUTO_START_MAX = 30;

/** The caller holds the agent lock and resets its counter in this transaction. */
export function clearAutoStartChargesUpdate(tx: Tx, agent: { id: number; taskId: string }) {
  // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Charge metadata shares the caller's exact agent and effect locks.
  return tx
    .update(taskEffects)
    .set({ autoStartChargedAt: null })
    .where(
      and(
        eq(taskEffects.taskId, agent.taskId),
        eq(taskEffects.agentId, String(agent.id)),
        inArray(taskEffects.effectKind, ["agent_spawn_request", "runtime_spawn", "runtime_wake"]),
        inArray(taskEffects.state, ["pending", "leased", "ambiguous"]),
        isNotNull(taskEffects.autoStartChargedAt),
      ),
    );
}

export async function clearAutoStartCharges(tx: Tx, agent: { id: number; taskId: string }) {
  await clearAutoStartChargesUpdate(tx, agent);
}
