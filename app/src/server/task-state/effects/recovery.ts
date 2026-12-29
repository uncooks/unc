import { firstStartProvisionWaitAfterLeaseLoss } from "./first-start-provision-recovery";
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
import { settleEffectCandidate } from "./settlement";
import type { TaskEffectRow } from "./claim";
import type { Tx } from "@/server/task-state/tx";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import { prepareExpiredExternalEffectAdmission, settleExternalEffectDomain } from "./external";
import { sweepRetainedResultDocumentApplications } from "@/server/engine/results/document-application-owner";

/** Expired leases read at a time; a sweep reads on until it is done. */
export const EXPIRED_LEASE_PAGE_SIZE = 100;
/** A sweep stops starting rows here, well inside the 30 s due-work claim watchdog. */
const EXPIRED_LEASE_SWEEP_BUDGET_MS = 10_000;

/** A row's place in the expiry order. The text form keeps the microseconds a `Date` drops. */
export interface ExpiredLeaseCursor {
  expiresAt: string;
  id: string;
}

export interface SweepExpiredLeasesOptions {
  signal?: AbortSignal;
  limit?: number;
  now?: Date;
  reconciliationProvider?: RuntimeOwnerReconciliationProvider;
  budgetMs?: number;
  /**
   * Carried by the caller from sweep to sweep. A sweep that runs out of time leaves the
   * last row it tried here, and the next one continues after it. Any other end clears it.
   */
  position?: { after: ExpiredLeaseCursor | null };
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

export function expiredEffectCandidatesQuery(
  db: AppDb,
  limit: number,
  now?: Date,
  after: ExpiredLeaseCursor | null = null,
) {
  return db
    .select({
      effect: taskEffects,
      expiresAt: sql<string>`${taskEffects.leaseExpiresAt}::text`.as("lease_expires_at_text"),
    })
    .from(taskEffects)
    .where(
      and(
        expiredEffectLeaseSql(now),
        after
          ? sql`(${taskEffects.leaseExpiresAt}, ${taskEffects.id}) > (${after.expiresAt}::timestamptz, ${after.id})`
          : undefined,
      ),
    )
    .orderBy(asc(taskEffects.leaseExpiresAt), asc(taskEffects.id))
    .limit(limit);
}

/**
 * Recover expired leases oldest first, each in its own transaction, until `limit`
 * are recovered. A lease whose account cause fence, project or task is held keeps
 * its state and does not count, so one busy account cannot hold up the others.
 */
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
  const settle = async (tx: Tx, candidate: TaskEffectRow) => {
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
  };
  const result: SweepExpiredLeasesResult = {
    inspected: 0,
    rearmed: 0,
    succeeded: 0,
    ambiguous: 0,
    lostLease: 0,
  };
  const stopAt = performance.now() + (options.budgetMs ?? EXPIRED_LEASE_SWEEP_BUDGET_MS);
  let after = options.position?.after ?? null;
  if (options.position) options.position.after = null;
  let recovered = 0;
  for (;;) {
    options.signal?.throwIfAborted();
    const page = await expiredEffectCandidatesQuery(
      db,
      EXPIRED_LEASE_PAGE_SIZE,
      options.now,
      after,
    );
    for (const { effect, expiresAt } of page) {
      options.signal?.throwIfAborted();
      const mutation = await settleEffectCandidate(
        db,
        effect,
        { site: "expired_lease", noWait: true },
        settle,
      );
      after = { expiresAt, id: effect.id };
      result.inspected += 1;
      if (mutation?.outcome === "lost_lease") result.lostLease += 1;
      else if (mutation) {
        recovered += 1;
        if (mutation.classification === "pending") result.rearmed += 1;
        else if (mutation.classification === "succeeded") result.succeeded += 1;
        else if (mutation.classification === "ambiguous") result.ambiguous += 1;
      }
      if (recovered === limit) return result;
      if (performance.now() >= stopAt) {
        if (options.position) options.position.after = after;
        return result;
      }
    }
    if (page.length < EXPIRED_LEASE_PAGE_SIZE) return result;
  }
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
