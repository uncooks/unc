import type { AppDb } from "@/server/db/client";
import { runtimes } from "@/server/db/schema";
import { settleAgentDataRemoval } from "@/server/engine/agent-data-removal-settlement";
import {
  nextAgentDataRemovalDueAt,
  sendAgentDataRemovals,
} from "@/server/engine/agent-data-removal-dispatch";
import { sweepRuntimeAgentData } from "@/server/engine/agent-data-removal-sweep";
import { sessionAuthority } from "@/server/runtime/session-authority";
import { eq } from "drizzle-orm";
import { runtimeAdmissionHooks } from "./admission";
import { earliestDeadline, refreshRuntimePassNow } from "./runtime-pass";
import { assertWakeupLease, type ClaimedWakeup } from "./wakeups";
import type { RuntimePassDeps, RuntimePassResult, RuntimeStageContext } from "./types";

/** Housekeeping has its own renewable lease; handlers hold no admission transaction. */
export async function runRuntimeServicePass(
  wakeup: ClaimedWakeup,
  deps: { db: AppDb } & Partial<RuntimePassDeps>,
): Promise<RuntimePassResult> {
  const context: RuntimeStageContext = {
    db: deps.db,
    lane: "service",
    runtimeId: wakeup.runtimeId,
    leaseToken: wakeup.leaseToken,
    authority: sessionAuthority(
      wakeup.runtimeId,
      wakeup.claimedConnectionId,
      wakeup.claimedConnectionSeq,
    ),
    passStartedAt: wakeup.claimedAt,
    now: deps.now ? deps.now() : wakeup.claimedAt,
    leaseNow: deps.now,
  };
  await context.db.transaction(async (tx) => {
    await context.authority.assertHeld(tx);
    const now = await assertWakeupLease(tx, context.runtimeId, context.leaseToken, {
      lane: "service",
      now: context.leaseNow?.(),
    });
    if (!context.leaseNow) context.now = now;
  });
  const admission = runtimeAdmissionHooks(context);
  const removalsProcessed = await sendAgentDataRemovals(context, (row, result) =>
    settleAgentDataRemoval(context.db, row, result),
  );
  await refreshRuntimePassNow(context);
  let sweepContinues = false;
  let sweepDueAt: Date | null = null;
  if (process.env.WORKTREE_SWEEP_DISABLED !== "true") {
    const readSweepDeadline = async () => {
      const [runtime] = await context.db
        .select({ dueAt: runtimes.worktreeSweepDueAt })
        .from(runtimes)
        .where(eq(runtimes.id, context.runtimeId));
      return runtime;
    };
    const runtime = await readSweepDeadline();
    sweepDueAt = runtime?.dueAt ?? null;
    if (runtime && (!sweepDueAt || sweepDueAt <= context.now)) {
      sweepContinues = await sweepRuntimeAgentData(context.db, {
        authority: context.authority,
        admission,
        observedDueAt: sweepDueAt,
        now: () => refreshRuntimePassNow(context),
      });
      await refreshRuntimePassNow(context);
      sweepDueAt = (await readSweepDeadline())?.dueAt ?? null;
    }
    // Readiness advances the sweep deadline and re-arms this lane atomically.
    // Wakeup completion preserves that newer demand even if this pass skips the sweep.
  }
  const nextDueAt = earliestDeadline(
    sweepContinues ? context.now : null,
    sweepDueAt,
    await nextAgentDataRemovalDueAt(context.db, context.runtimeId),
  );
  await refreshRuntimePassNow(context);
  return {
    more: sweepContinues,
    nextDueAt: nextDueAt ? new Date(Math.max(nextDueAt.getTime(), context.now.getTime())) : null,
    selfRearm: context.selfRearmed === true || (nextDueAt !== null && nextDueAt <= context.now),
    ...(sweepContinues || (removalsProcessed && nextDueAt !== null && nextDueAt <= context.now)
      ? { continuation: true }
      : {}),
  };
}
