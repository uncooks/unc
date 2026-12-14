import { NORMAL_RUNTIME_EFFECT_KINDS } from "@/server/task-state/effects/lanes";
import type { AppDb } from "@/server/db/client";
import { runEffectSweep } from "./dispatcher";
import { recoverExpiredEffectLeases } from "./recovery";
import { reconcileRuntimeEffectOwner } from "./routing";

/**
 * Run one database-coordinated recovery and dispatch pass. The scheduler runner
 * owns cadence and overlap coalescing; leases and exact owner fences remain the
 * authority when several control-plane instances execute this pass together.
 *
 * Each phase is isolated. Chaining them bare made recovery a single point of
 * failure for dispatch: one row whose re-arm raised a PostgreSQL error aborted
 * `sweepExpiredLeases`, so `runEffectSweep` never ran and NO effect on the
 * instance was dispatched for as long as that row sat there. Recovery failing
 * is a reason to look at recovery, never a reason to stop delivering work.
 */
export async function runTaskEffectSweep(db: AppDb): Promise<void> {
  const failures: Error[] = [];
  for (const phase of [
    () => recoverExpiredEffectLeases(db, { reconciliationProvider: reconcileRuntimeEffectOwner }),
    () =>
      runEffectSweep(db, {
        kinds: NORMAL_RUNTIME_EFFECT_KINDS,
        reconciliationProvider: reconcileRuntimeEffectOwner,
      }),
  ]) {
    try {
      await phase();
    } catch (error) {
      failures.push(error instanceof Error ? error : new Error(String(error)));
    }
  }
  if (failures.length > 0) {
    throw new AggregateError(failures, "task effect sweep phases failed", { cause: failures[0] });
  }
}
