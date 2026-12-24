import type { AppDb } from "@/server/db/client";
import { withoutJit } from "@/server/db/jit";
import { runtimes } from "@/server/db/schema";
import { settleAgentDataRemoval } from "@/server/engine/agent-data-removal-settlement";
import {
  nextAgentDataRemovalDueAt,
  sendAgentDataRemovals,
} from "@/server/engine/agent-data-removal-dispatch";
import { sweepWorktrees, WORKTREE_SWEEP_INTERVAL_MS } from "@/server/engine/worktree-sweep";
import { sessionAuthority } from "@/server/runtime/session-authority";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { SERVICE_EFFECT_KINDS } from "@/server/task-state/effects/lanes";
import { reconcileRuntimeEffectOwner } from "@/server/task-state/effects/routing";
import { and, eq, gt } from "drizzle-orm";
import { runtimeAdmissionHooks, withSchedulerAdmission } from "./admission";
import { earliestDeadline, refreshRuntimePassNow } from "./runtime-pass";
import { runtimeEffectDeadlineSql, runtimeEffectPageSql } from "./runtime-probes";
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
  const writer = withSchedulerAdmission(context.db, admission);
  const removalsProcessed = await sendAgentDataRemovals(context, (row, result) =>
    settleAgentDataRemoval(context.db, row, result),
  );
  let after: string | null = null;
  for (;;) {
    await refreshRuntimePassNow(context);
    const { rows: effects }: { rows: { id: string }[] } = await withoutJit(context.db, (tx) =>
      // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Read the indexed effect candidates.
      tx.execute<{ id: string }>(runtimeEffectPageSql(context, after, SERVICE_EFFECT_KINDS)),
    );
    if (effects.length)
      await runEffectSweep(context.db, {
        effectIds: effects.map((effect) => effect.id),
        kinds: SERVICE_EFFECT_KINDS,
        limit: effects.length,
        lane: "runtime",
        runtimeId: context.runtimeId,
        localSessions: [
          {
            runtimeId: context.runtimeId,
            connectionId: context.authority.connectionId,
            activeConnectionSeq: context.authority.activeConnectionSeq,
          },
        ],
        now: context.leaseNow ? () => refreshRuntimePassNow(context) : undefined,
        claimAdmission: admission,
        reconciliationProvider: reconcileRuntimeEffectOwner,
      });
    const last = effects.at(-1);
    if (!last || effects.length < 500) break;
    after = last.id;
  }
  await refreshRuntimePassNow(context);
  if (process.env.WORKTREE_SWEEP_DISABLED !== "true") {
    const [runtime] = await context.db
      .select({ dueAt: runtimes.worktreeSweepDueAt })
      .from(runtimes)
      .where(eq(runtimes.id, context.runtimeId));
    if (runtime && (!runtime.dueAt || runtime.dueAt <= context.now)) {
      await sweepWorktrees(context.db, {
        runtimeId: context.runtimeId,
        now: context.now,
        authority: context.authority,
        admission,
      });
      await writer.transaction(async (tx) => {
        const dueAt = new Date(
          (await refreshRuntimePassNow(context)).getTime() + WORKTREE_SWEEP_INTERVAL_MS,
        );
        await tx
          .update(runtimes)
          .set({ worktreeSweepDueAt: dueAt })
          .where(eq(runtimes.id, context.runtimeId));
      });
    }
  }
  await refreshRuntimePassNow(context);
  const effects = await withoutJit(context.db, (tx) =>
    // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Effect deadline read only.
    tx.execute<{ due: string | null }>(runtimeEffectDeadlineSql(context, SERVICE_EFFECT_KINDS)),
  );
  const [runtime] =
    process.env.WORKTREE_SWEEP_DISABLED !== "true"
      ? await context.db
          .select({ dueAt: runtimes.worktreeSweepDueAt })
          .from(runtimes)
          .where(
            and(
              eq(runtimes.id, context.runtimeId),
              gt(runtimes.worktreeSweepDueAt, context.passStartedAt),
            ),
          )
      : [];
  const nextDueAt = earliestDeadline(
    effects.rows[0]?.due ? new Date(effects.rows[0].due) : null,
    runtime?.dueAt,
    await nextAgentDataRemovalDueAt(context.db, context.runtimeId),
  );
  await refreshRuntimePassNow(context);
  return {
    more: false,
    nextDueAt: nextDueAt ? new Date(Math.max(nextDueAt.getTime(), context.now.getTime())) : null,
    selfRearm: context.selfRearmed === true || (nextDueAt !== null && nextDueAt <= context.now),
    continuation: removalsProcessed && nextDueAt !== null && nextDueAt <= context.now,
  };
}
