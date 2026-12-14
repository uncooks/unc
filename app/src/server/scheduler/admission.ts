import { disableTransactionJit } from "@/server/db/jit";
import { schedulerAdmissionSchema, type SchedulerAdmissionWitness } from "./admission-context";
export type { SchedulerAdmissionWitness } from "./admission-context";
import { lockRuntimeAuthorityGates } from "@/server/runtime/authority-gate";
import { defineDispatchPolicy } from "@/server/runtime/dispatch-policy";
import { registerRuntimePolicyError } from "@/server/replica/runtime-policy-errors";
import { sessionAuthority } from "@/server/runtime/session-authority";
import { asc, inArray, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { runtimes } from "@/server/db/schema";
import type { RuntimeStageContext } from "./types";
import { hasImmediateDispatchDemand } from "./dispatch-collection";
import { assertWakeupLease } from "./wakeups";
import { WakeupLeaseLostError } from "./wakeup-lease-lost-error";
import { withSchedulerAdmission, type SchedulerAdmissionHooks } from "./admission-context";
export {
  withSchedulerAdmission,
  withoutSchedulerAdmission,
  type SchedulerAdmissionHooks,
} from "./admission-context";

/** Runtime rows precede owner rows. The wakeup lease is the final admission lock. */
export function runtimeAdmissionHooks(
  context: RuntimeStageContext,
  targetRuntimeIds: readonly string[] = [],
): SchedulerAdmissionHooks {
  return {
    witness: {
      runtimeId: context.runtimeId,
      lane: context.lane ?? "normal",
      leaseToken: context.leaseToken,
      connectionId: context.authority.connectionId,
      activeConnectionSeq: context.authority.activeConnectionSeq,
      targetRuntimeIds: [...targetRuntimeIds],
    },
    async prelock(tx) {
      await disableTransactionJit(tx);
      const ids = [...new Set([context.runtimeId, ...targetRuntimeIds])].sort();
      // A single runtime's gate is the one `assertHeld` takes, so it goes first.
      const single = ids.length === 1;
      if (single) await context.authority.assertHeld(tx);
      else await lockRuntimeAuthorityGates(tx, ids);
      const [locked] = await tx
        .select({ id: runtimes.id, now: sql`now()`.mapWith(runtimes.connectedAt) })
        .from(runtimes)
        .where(inArray(runtimes.id, ids))
        .orderBy(asc(runtimes.id))
        .for("no key update");
      if (!single) await context.authority.assertHeld(tx);
      // This transaction's clock: later than any timestamp read before it began.
      if (!context.leaseNow && locked?.now instanceof Date && locked.now > context.now)
        context.now = locked.now;
    },
    clock: () => context.now,
    async beforeCommit(tx) {
      // Read before the lease assertion flushes and seals the collection.
      if (hasImmediateDispatchDemand(tx, context.runtimeId, context.lane))
        context.selfRearmed = true;
      const now = await assertWakeupLease(tx, context.runtimeId, context.leaseToken, {
        lane: context.lane,
        now: context.leaseNow?.(),
      });
      // The lease check is the latest clock this pass read; later stages start from it.
      if (!context.leaseNow && now > context.now) context.now = now;
    },
  };
}

export function schedulerAdmissionFromWitness(
  db: AppDb,
  witness: SchedulerAdmissionWitness,
): SchedulerAdmissionHooks {
  return runtimeAdmissionHooks(
    {
      db,
      runtimeId: witness.runtimeId,
      lane: witness.lane,
      leaseToken: witness.leaseToken,
      authority: sessionAuthority(
        witness.runtimeId,
        witness.connectionId,
        witness.activeConnectionSeq,
      ),
      now: new Date(),
      passStartedAt: new Date(),
    },
    witness.targetRuntimeIds,
  );
}

registerRuntimePolicyError("WakeupLeaseLostError", WakeupLeaseLostError.prototype);
export const schedulerDispatchPolicy = defineDispatchPolicy(
  "scheduler",
  schedulerAdmissionSchema,
  async ({ db }, witness, dispatch) => {
    const hooks = schedulerAdmissionFromWitness(db, witness);
    await withSchedulerAdmission(db, hooks).transaction(async (tx) => {
      await hooks.beforeCommit?.(tx);
      dispatch?.();
    });
  },
);
