/**
 * Handler-owned execution fence for `retry: free` socket-free effects.
 *
 * An opted-in handler runs the pre-execution recheck and the dispatch stamp
 * inside its own transaction, and completes the effect in its owner
 * transaction. Every write the handler makes follows an approved recheck in
 * the same transaction; a lease lost at the dispatch or completion CAS throws
 * and rolls that transaction back.
 */
import { EFFECT_SEMANTICS } from "@/lib/task-state/effects";
import type { JsonValue } from "@/lib/json-value";
import type { taskStates } from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import type { TaskEffectRow } from "./claim";
import { completeEffect, markDispatched } from "./lease";
import { recheckEffectExecution, type EffectExecutionFenceResult } from "./pre-execution";
import type { EffectDiagnostic } from "./sanitize";

export const RUNTIME_AGENT_EXIT_REPAIR_PREFIX = "runtime_agent_exit:";
export const GOAL_RESULT_REVIEW_REPAIR_PREFIX = "goal_result_review:";

/** The effect's lease token no longer matches: another holder owns the effect. */
export class EffectLeaseLostError extends Error {
  constructor(effectId: string) {
    super(`effect ${effectId} lease was lost inside its handler transaction`);
    this.name = "EffectLeaseLostError";
  }
}

export interface EffectExecutionFence {
  /**
   * Pre-execution recheck in the handler's transaction; approval admits writes
   * in that tx. `lockedState` is the task state row the tx holds for update.
   */
  recheck(
    tx: Tx,
    lockedState?: typeof taskStates.$inferSelect,
  ): Promise<EffectExecutionFenceResult>;
  /** Stamp the send boundary before side effects that commit outside the completing tx. */
  dispatch(tx: Tx): Promise<TaskEffectRow>;
  /** Complete the effect in its owner transaction, stamping dispatch when not yet stamped. */
  complete(tx: Tx, note?: EffectDiagnostic): Promise<TaskEffectRow>;
  readonly rechecked: boolean;
}

function repairKey(effect: TaskEffectRow): string | null {
  const payload = effect.payload;
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return null;
  const key = (payload as { repairKey?: JsonValue }).repairKey;
  return typeof key === "string" ? key : null;
}

/** Effects whose handler takes the execution fence into its own transaction. */
export function handlerOwnsExecutionFence(effect: TaskEffectRow): boolean {
  if (EFFECT_SEMANTICS[effect.effectKind].retry !== "free") return false;
  if (effect.effectKind === "agent_spawn_request") return true;
  if (effect.effectKind !== "db_repair") return false;
  const key = repairKey(effect);
  return (
    key !== null &&
    (key.startsWith(RUNTIME_AGENT_EXIT_REPAIR_PREFIX) ||
      key.startsWith(GOAL_RESULT_REVIEW_REPAIR_PREFIX))
  );
}

export function createEffectExecutionFence(effect: TaskEffectRow): EffectExecutionFence {
  const leaseToken = effect.leaseToken;
  if (leaseToken === null) throw new Error(`effect ${effect.id} has no lease`);
  const ref = { id: effect.id, leaseToken };
  const approved = new WeakSet<Tx>();
  let rechecked = false;
  const requireApproved = (tx: Tx) => {
    if (!approved.has(tx)) {
      throw new Error(`effect ${effect.id} wrote before its execution fence approved`);
    }
  };
  return {
    get rechecked() {
      return rechecked;
    },
    async recheck(tx, lockedState) {
      const result = await recheckEffectExecution(tx, effect, lockedState);
      rechecked = true;
      if (result.outcome === "approved") approved.add(tx);
      return result;
    },
    async dispatch(tx) {
      requireApproved(tx);
      const dispatched = await markDispatched(tx, ref);
      if (dispatched.outcome === "lost_lease") throw new EffectLeaseLostError(effect.id);
      return dispatched.effect;
    },
    async complete(tx, note) {
      requireApproved(tx);
      const completed = await completeEffect(tx, ref, note, undefined, { stampDispatch: true });
      if (completed.outcome === "lost_lease") throw new EffectLeaseLostError(effect.id);
      return completed.effect;
    },
  };
}
