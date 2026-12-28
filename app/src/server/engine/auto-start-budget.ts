import { and, eq, inArray, isNotNull, lt, sql } from "drizzle-orm";

import { agents, taskEffects } from "@/server/db/schema";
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

/**
 * Count an automatic start that failed before anything was sent. A sent start
 * is charged by its send. The caller holds the exact agent and effect locks and
 * settles the effect in this transaction.
 */
export async function chargeUnsentStart(
  tx: Tx,
  input: { agent: typeof agents.$inferSelect; effect: typeof taskEffects.$inferSelect },
): Promise<
  | { kind: "not_applicable" }
  | { kind: "counted" }
  | { kind: "exhausted"; agent: typeof agents.$inferSelect }
> {
  const { agent, effect } = input;
  const { payload } = effect;
  if (
    typeof payload !== "object" ||
    payload === null ||
    !("restartBudget" in payload) ||
    payload.restartBudget !== "charge" ||
    effect.autoStartChargedAt !== null ||
    effect.attemptState === "dispatched" ||
    effect.dispatchedAt !== null ||
    effect.dispatchConnectionSeq !== null ||
    effect.dispatchInstanceId !== null
  )
    return { kind: "not_applicable" };
  // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- The start count has no entity dependents and shares the caller's exact agent lock.
  const [charged] = await tx
    .update(agents)
    .set({ autoStartCount: sql`${agents.autoStartCount} + 1` })
    .where(and(eq(agents.id, agent.id), lt(agents.autoStartCount, AUTO_START_MAX)))
    .returning();
  const current = charged ?? agent;
  return current.autoStartCount < AUTO_START_MAX
    ? { kind: "counted" }
    : { kind: "exhausted", agent: current };
}
