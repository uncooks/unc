import { firstStartProvisionWaitAfterLeaseLoss } from "./first-start-provision-recovery";
import { invalidationProgress } from "@/server/engine/agent-execution-repo";
import { isLegacyFirstStartProvisionWait } from "./runtime-retry";
import { emitEffectFailureNotice } from "@/server/engine/chat-failure-events";
/** Database-clock recovery of expired generic effect leases. */
import { and, asc, eq, lt, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { taskEffects, taskStates, resultMemberMergeCommands } from "@/server/db/schema";
import {
  failEffect,
  deferEffectForRuntime,
  armDeadEffectRepair,
  requiresRuntimeOwnerReconciliation,
  unavailableRuntimeOwnerReconciliation,
  type RuntimeOwnerReconciliationProvider,
} from "./lease";
import { reconcileRuntimeEffectOwner } from "./routing";
import { settleEffectOwnerMutations } from "./settlement";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import { prepareExpiredExternalEffectAdmission, settleExternalEffectDomain } from "./external";
import { sweepRetainedResultDocumentApplications } from "@/server/engine/results/document-application-owner";

export interface SweepExpiredLeasesOptions {
  signal?: AbortSignal;
  limit?: number;
  now?: Date;
  reconciliationProvider?: RuntimeOwnerReconciliationProvider;
}

export interface SweepExpiredLeasesResult {
  inspected: number;
  rearmed: number;
  succeeded: number;
  ambiguous: number;
  lostLease: number;
}

function expiredEffectLeaseSql(now?: Date) {
  return and(
    sql`${taskEffects.state} = 'leased'`,
    lt(taskEffects.leaseExpiresAt, now ? sql`${now}::timestamptz` : sql`now()`),
  );
}

export function expiredEffectCandidatesQuery(db: AppDb, limit: number, now?: Date) {
  return db
    .select()
    .from(taskEffects)
    .where(expiredEffectLeaseSql(now))
    .orderBy(asc(taskEffects.leaseExpiresAt), asc(taskEffects.id))
    .limit(limit);
}

export async function sweepExpiredLeases(
  db: AppDb,
  options: SweepExpiredLeasesOptions = {},
): Promise<SweepExpiredLeasesResult> {
  const limit = options.limit ?? 100;
  if (!Number.isInteger(limit) || limit <= 0) {
    throw new RangeError("expired effect sweep limit must be a positive integer");
  }
  const reconcile = options.reconciliationProvider ?? unavailableRuntimeOwnerReconciliation;

  const expiryFilter = expiredEffectLeaseSql(options.now);
  const effects = await expiredEffectCandidatesQuery(db, limit, options.now);
  options.signal?.throwIfAborted();
  const mutations = await settleEffectOwnerMutations(db, effects, async (tx, candidate) => {
    if (candidate.leaseToken === null) return { outcome: "lost_lease" as const };
    const [state] = await tx
      .select({ taskId: taskStates.taskId })
      .from(taskStates)
      .where(eq(taskStates.taskId, candidate.taskId))
      .for("update", { skipLocked: true });
    if (!state) return { outcome: "lost_lease" as const };
    if (candidate.effectKind === "result_member_merge")
      await tx
        .select({ id: resultMemberMergeCommands.id })
        .from(resultMemberMergeCommands)
        .where(eq(resultMemberMergeCommands.id, candidate.target))
        .for("update");
    const [effect] = await tx
      .select()
      .from(taskEffects)
      .where(
        and(
          eq(taskEffects.id, candidate.id),
          eq(taskEffects.leaseToken, candidate.leaseToken),
          expiryFilter,
        ),
      )
      .for("update", { skipLocked: true });
    if (!effect) return { outcome: "lost_lease" as const };
    const now = await dueWorkTime(tx, options.now);
    const admission = await prepareExpiredExternalEffectAdmission(tx, effect, now);
    if (admission?.blocked) {
      await settleExternalEffectDomain(tx, effect, admission);
      // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Recovery holds task/state/command/effect before epoch/cause; gate materialization may already have dead-settled this locked row.
      const [settled] = await tx
        .update(taskEffects)
        .set({
          state: "dead",
          leaseToken: null,
          leaseExpiresAt: null,
          retryLastError: "external_cause_blocked",
          lastError: "external_cause_blocked",
          retryNotBefore: null,
          retryGaveUpAt: now,
          updatedAt: now,
        })
        .where(
          and(
            eq(taskEffects.id, effect.id),
            eq(taskEffects.leaseToken, candidate.leaseToken),
            expiryFilter,
          ),
        )
        .returning();
      if (settled) {
        await armDeadEffectRepair(tx, settled, now);
        await emitEffectFailureNotice(tx, settled, admission);
      }
      const [final] = await tx.select().from(taskEffects).where(eq(taskEffects.id, effect.id));
      if (!settled && final?.state !== "dead" && final?.state !== "pending")
        return { outcome: "lost_lease" as const };
      return {
        outcome: "applied" as const,
        classification: final?.state === "pending" ? ("pending" as const) : ("dead" as const),
        effect: final ?? settled ?? effect,
      };
    }
    const provisionWaitUntil = isLegacyFirstStartProvisionWait(effect)
      ? null
      : await firstStartProvisionWaitAfterLeaseLoss(tx, effect);
    if (provisionWaitUntil !== undefined)
      return deferEffectForRuntime(tx, {
        effect,
        leaseToken: candidate.leaseToken,
        now,
        provisionWaitUntil,
      });
    // A witness can join after the baseline StopAgent crossed its send fence.
    // Only an explicit baseline stamp proves the joined command is unsent.
    if (effect.effectKind === "runtime_stop" && effect.attemptState === "dispatched") {
      const progress = invalidationProgress(effect);
      if (progress?.witness && progress.dispatchedWitnessId === null)
        return deferEffectForRuntime(tx, { effect, leaseToken: candidate.leaseToken, now });
    }
    // A claimed attempt proves that dispatch never began. Dispatched reconciled
    // kinds require persisted owner evidence before classifying their outcome.
    const ownerEvidence =
      effect.attemptState === "dispatched" && requiresRuntimeOwnerReconciliation(effect.effectKind)
        ? await reconcile(tx, effect)
        : null;
    return failEffect(tx, {
      effect,
      leaseToken: candidate.leaseToken,
      error: "effect lease expired before completion",
      reconciliation: ownerEvidence,
      now: options.now,
    });
  });
  const result: SweepExpiredLeasesResult = {
    inspected: effects.length,
    rearmed: 0,
    succeeded: 0,
    ambiguous: 0,
    lostLease: 0,
  };
  for (const mutation of mutations) {
    if (mutation.outcome === "lost_lease") result.lostLease += 1;
    else if (mutation.classification === "pending") result.rearmed += 1;
    else if (mutation.classification === "succeeded") result.succeeded += 1;
    else if (mutation.classification === "ambiguous") result.ambiguous += 1;
  }
  return result;
}

/**
 * Lease recovery needs only persisted owner evidence and wakes every re-armed recipient.
 * Both phases always run: a failing retained-application candidate (e.g. its task
 * was deleted after selection) must not skip expiry of unrelated leases.
 */
export async function recoverExpiredEffectLeases(
  db: AppDb,
  options: SweepExpiredLeasesOptions = {},
): Promise<SweepExpiredLeasesResult> {
  const failures: { phase: string; error: Error }[] = [];
  const isolated = async <T>(phase: string, run: () => Promise<T>): Promise<T | null> => {
    try {
      return await run();
    } catch (error) {
      failures.push({ phase, error: error instanceof Error ? error : new Error(String(error)) });
      return null;
    }
  };
  options.signal?.throwIfAborted();
  const retained = await isolated("retained_document_applications", async () => {
    return sweepRetainedResultDocumentApplications(db, options);
  });
  options.signal?.throwIfAborted();
  const expired = await isolated("expired_leases", () =>
    sweepExpiredLeases(db, { reconciliationProvider: reconcileRuntimeEffectOwner, ...options }),
  );
  // The first failure is the cause so error telemetry keeps its driver diagnostics.
  const [first] = failures;
  if (!retained || !expired)
    throw new AggregateError(
      failures.map(({ error }) => error),
      `effect lease recovery phases failed: ${failures.map(({ phase }) => phase).join(", ")}`,
      { cause: first?.error },
    );
  return {
    ...expired,
    inspected: expired.inspected + retained.inspected,
    rearmed: expired.rearmed + retained.rearmed,
  };
}
