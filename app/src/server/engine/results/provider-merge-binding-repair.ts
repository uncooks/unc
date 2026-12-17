import { UnsentDispatchContentionError } from "@/server/db/unsent-dispatch-contention";
import { providerMergeReceiptSelection } from "./provider-merge-checkpoint";
import { readProviderMergeIngress } from "./provider-merge-checkpoint";
import { runForgeDueUnit, forgeDueCall } from "@/server/git/forge-retry";
import { reportPublicFailure } from "@/server/public-error";
import { projectRepoSelection } from "@/server/engine/repo";
import { createHash } from "node:crypto";
import { and, eq, inArray, ne, notExists, or, sql } from "drizzle-orm";
import { pinnedArchiveReceiptSql } from "@/server/git/pinned-archive-provenance";
import { alias } from "drizzle-orm/pg-core";
import { ulid } from "ulid";
import { parseProviderEventPayload } from "@/lib/provider-event-receipts";
import type { AppDb } from "@/server/db/client";
import {
  projects,
  providerEventReceipts,
  resultAttemptPublications,
  resultAttempts,
  resultReviews,
  taskEffects,
  taskResults,
  taskStates,
  tasks,
} from "@/server/db/schema";
import { createGitProviderForProject } from "@/server/git/provider";
import type { DueWorkOutcome } from "@/server/scheduler/due-work";
import { isRuntimeAbsentError } from "@/server/git/runtime-required";
import { repositoryRuntimeWait } from "@/server/runtime/repository-reach";
import { publishTaskEntitySources } from "@/server/engine/user-signals";
import { armOriginKeyEffects, preallocateEffectIntents } from "@/server/task-state/effects/arm";
import { commitOptionalTaskCardMutation } from "@/server/task-state/card-publication";
import { rearmEffect } from "@/server/task-state/effects/rearm";
import { effectRetryReset } from "@/server/task-state/effects/retry-state";
import { closedTaskReceiptFenced } from "@/server/scheduler/due-owner-liveness";
import {
  loadCurrentPublicationIntent,
  originalPollPin,
  repairDeliveryId,
  resultBindingRepairOriginKey,
} from "./provider-merge-reconciliation";

const PROVIDER_READ_TIMEOUT_MS = 20_000;

async function readRepairCandidate(db: AppDb, receiptId: string) {
  const repairReceipt = alias(providerEventReceipts, "result_binding_repair_receipt");
  const [candidate] = await db
    .select({
      receipt: providerMergeReceiptSelection(),
      project: projectRepoSelection(),
      currentAttemptId: resultAttempts.id,
      pinned: pinnedArchiveReceiptSql(
        sql`${providerEventReceipts.id}`,
        sql`${providerEventReceipts.taskId}`,
      ),
      sourceReviewId: resultReviews.id,
      sourceReviewActionEventId: resultReviews.actionEventId,
    })
    .from(providerEventReceipts)
    .innerJoin(resultReviews, eq(resultReviews.providerEventReceiptId, providerEventReceipts.id))
    .innerJoin(
      taskResults,
      and(eq(taskResults.taskId, providerEventReceipts.taskId), eq(taskResults.state, "open")),
    )
    .innerJoin(
      resultAttempts,
      and(
        eq(resultAttempts.id, taskResults.currentAttemptId),
        eq(resultAttempts.state, "submitted"),
      ),
    )
    .innerJoin(taskStates, eq(taskStates.taskId, providerEventReceipts.taskId))
    .innerJoin(tasks, eq(tasks.id, providerEventReceipts.taskId))
    .innerJoin(projects, eq(projects.id, providerEventReceipts.projectId))
    .where(
      and(
        eq(providerEventReceipts.eventKind, "pull_request_merged"),
        eq(providerEventReceipts.resolution, "matched"),
        eq(resultReviews.decision, "provider_merge"),
        eq(resultReviews.state, "committed"),
        ne(resultReviews.attemptId, resultAttempts.id),
        or(
          and(
            eq(taskStates.phase, "closed"),
            eq(taskStates.outcome, "success"),
            eq(taskStates.closureCause, "pr_merged"),
          ),
          and(
            inArray(taskStates.phase, ["execute", "assess"]),
            eq(tasks.resultRequirement, "optional"),
            sql`${tasks.executionPolicy}->>'retention' = 'conversation'`,
          ),
        ),
        eq(providerEventReceipts.id, receiptId),
        notExists(
          db
            .select({ id: repairReceipt.id })
            .from(repairReceipt)
            .where(
              and(
                eq(repairReceipt.projectId, providerEventReceipts.projectId),
                eq(repairReceipt.provider, providerEventReceipts.provider),
                eq(
                  repairReceipt.deliveryId,
                  sql`'provider-status:result-binding-repair:' || ${taskResults.taskId} || ':' || ${resultAttempts.id}`,
                ),
              ),
            ),
        ),
      ),
    )
    .limit(1);
  return candidate;
}

async function repairProviderMergeBinding(db: AppDb, receiptId: string): Promise<void> {
  const candidate = await readRepairCandidate(db, receiptId);
  if (!candidate) return;
  const ingress = await readProviderMergeIngress(db, candidate.receipt);
  if (!ingress) return;
  if (
    ingress.kind === "checkpoint" &&
    (ingress.replay.state.cycle !== ingress.cycle ||
      ingress.replay.state.phase === "closed" ||
      candidate.sourceReviewActionEventId !== ingress.eventId)
  )
    return;

  const sourcePublicationId = candidate.receipt.resultPublicationId;
  const taskId = candidate.receipt.taskId;
  const ingressLifecycleEventId = candidate.receipt.ingressLifecycleEventId;
  if (
    !sourcePublicationId ||
    !taskId ||
    !ingressLifecycleEventId ||
    (!candidate.pinned && candidate.project.gitProvider !== candidate.receipt.provider)
  ) {
    return;
  }
  const [sourcePublication] = await db
    .select()
    .from(resultAttemptPublications)
    .where(eq(resultAttemptPublications.id, sourcePublicationId))
    .limit(1);
  if (!sourcePublication) {
    return;
  }
  const intent = await loadCurrentPublicationIntent(db, candidate.receipt, sourcePublication);
  if (intent.kind !== "recoverable" || intent.attempt.id !== candidate.currentAttemptId) {
    return;
  }
  const deliveryId = repairDeliveryId(taskId, intent.attempt.id);
  const [existing] = await db
    .select({ id: providerEventReceipts.id })
    .from(providerEventReceipts)
    .where(
      and(
        eq(providerEventReceipts.projectId, candidate.receipt.projectId),
        eq(providerEventReceipts.provider, candidate.receipt.provider),
        eq(providerEventReceipts.deliveryId, deliveryId),
      ),
    )
    .limit(1);
  if (existing) return;

  const pinnedArchive = candidate.pinned ? await originalPollPin(db, candidate.receipt) : undefined;
  if (
    !pinnedArchive &&
    (candidate.pinned || candidate.receipt.deliveryId.startsWith("provider-status:poll:"))
  )
    return;
  const readScalar = async () => {
    const provider = await forgeDueCall(
      () =>
        createGitProviderForProject(db, {
          projectId: candidate.project.id,
          taskId: candidate.receipt.taskId ?? undefined,
          actor: null,
        }),
      () => false,
    );
    const controller = new AbortController();
    const timeout = setTimeout(() => {
      controller.abort();
    }, PROVIDER_READ_TIMEOUT_MS);
    let status: Awaited<ReturnType<typeof provider.getPullRequestStatus>>;
    try {
      status = await forgeDueCall(
        () =>
          provider.getPullRequestStatus({
            number: sourcePublication.providerPullRequestNumber,
            deadlineAt: Date.now() + PROVIDER_READ_TIMEOUT_MS,
            signal: controller.signal,
          }),
        () => true,
        () => provider.probe(),
      );
    } finally {
      clearTimeout(timeout);
    }
    if (
      status.state !== "merged" ||
      status.id !== sourcePublication.providerPullRequestId ||
      status.number !== sourcePublication.providerPullRequestNumber ||
      status.headBranch !== intent.payload.headBranch ||
      status.headSha.toLowerCase() !== intent.payload.submittedHeadSha.toLowerCase() ||
      !status.mergeCommitSha ||
      !status.mergedAt
    ) {
      return;
    }
    return parseProviderEventPayload("pull_request_merged", {
      providerPullRequestId: status.id,
      number: status.number,
      headBranch: status.headBranch,
      terminalHeadSha: status.headSha,
      mergeCommitSha: status.mergeCommitSha,
      occurredAt: new Date(status.mergedAt).toISOString(),
    });
  };
  const eventPayload = pinnedArchive
    ? parseProviderEventPayload("pull_request_merged", candidate.receipt.eventPayload)
    : await readScalar();
  if (!eventPayload) return;
  const payloadHash = createHash("sha256").update(JSON.stringify(eventPayload)).digest("hex");
  const armed = await db.transaction(async (tx) => {
    await tx.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, taskId)).for("no key update");
    const currentIngress = await readProviderMergeIngress(tx, candidate.receipt);
    const [sourceReview] = await tx
      .select({ actionEventId: resultReviews.actionEventId })
      .from(resultReviews)
      .where(eq(resultReviews.id, candidate.sourceReviewId))
      .limit(1);
    if (
      !currentIngress ||
      (currentIngress.kind === "checkpoint" &&
        (currentIngress.replay.state.cycle !== currentIngress.cycle ||
          currentIngress.replay.state.phase === "closed" ||
          sourceReview?.actionEventId !== currentIngress.eventId))
    )
      return false;

    const exactIntent = await loadCurrentPublicationIntent(
      tx,
      candidate.receipt,
      sourcePublication,
      true,
    );
    if (exactIntent.kind !== "recoverable" || exactIntent.attempt.id !== intent.attempt.id) {
      return false;
    }
    const repairReceiptId = ulid();
    const inserted = await tx
      .insert(providerEventReceipts)
      .values({
        id: repairReceiptId,
        projectId: candidate.receipt.projectId,
        provider: candidate.receipt.provider,
        deliveryId,
        payloadHash,
        eventKind: "pull_request_merged",
        subjectKind: "pull_request",
        providerSubjectId: eventPayload.providerPullRequestId,
        providerSubjectNumber: eventPayload.number,
        taskId,
        eventPayload,
        ingressLifecycleSubjectKind: "task",
        ingressLifecycleEventId,
      })
      .onConflictDoNothing({
        target: [
          providerEventReceipts.projectId,
          providerEventReceipts.provider,
          providerEventReceipts.deliveryId,
        ],
      })
      .returning();
    const receiptId = inserted[0]?.id;
    if (!receiptId) return false;
    const [effectIntent] = preallocateEffectIntents([
      {
        kind: "provider_merge_reconcile",
        target: receiptId,
        payload: {
          mode: "binding_repair",
          ...(pinnedArchive ? { pinnedArchive } : {}),
          receiptId,
          sourceReceiptId: candidate.receipt.id,
          attemptId: exactIntent.attempt.id,
        },
      },
    ]);
    if (!effectIntent) throw new Error("provider binding repair effect is missing");
    await armOriginKeyEffects(
      tx,
      {
        taskId,
        originKey: resultBindingRepairOriginKey(receiptId),
        originCycle: exactIntent.attempt.cycle,
      },
      [effectIntent],
    );
    return true;
  });
  if (armed) {
    await publishTaskEntitySources(db, [{ taskId, sources: ["provider_event_receipts"] }]);
  }
}

export const PROVIDER_RECEIPT_RECONCILE_REVIVED = "provider_receipt_reconcile_revived";
const SETTLED_EFFECT_STATES = ["dead", "succeeded"] as const;

/**
 * A pending receipt is owned by its reconcile effect. When that owner is no
 * longer live, revive it; a pending receipt without one settles `ignored`, as
 * ingress settles a receipt that armed no reconcile.
 */
type ReceiptHint = Pick<
  typeof providerEventReceipts.$inferSelect,
  "id" | "taskId" | "projectId" | "resolution"
>;

async function readReceiptHint(db: AppDb, receiptId: string): Promise<ReceiptHint | undefined> {
  const [hint] = await db
    .select({
      id: providerEventReceipts.id,
      taskId: providerEventReceipts.taskId,
      projectId: providerEventReceipts.projectId,
      resolution: providerEventReceipts.resolution,
    })
    .from(providerEventReceipts)
    .where(eq(providerEventReceipts.id, receiptId))
    .limit(1);
  return hint;
}

/** `hint` is an unlocked snapshot (the due claim's row); the mutation rechecks it under lock. */
async function repairPendingReceipt(
  db: AppDb,
  hint: ReceiptHint | undefined,
): Promise<"not_pending" | "live" | "revived" | "settled"> {
  const receiptId = hint?.id ?? "";
  const taskId = hint?.taskId;
  if (!hint || !taskId || hint.resolution !== "pending") return "not_pending";
  const { value } = await commitOptionalTaskCardMutation(
    db,
    {
      taskId: taskId,
      projectId: hint.projectId,
      writerKind: "provider",
      entitySources: ["provider_event_receipts", "task_effects"],
      signals: [{ tag: "taskChanged" }],
      slices: ["results"],
    },
    async (tx) => {
      const [receipt] = await tx
        .select(providerMergeReceiptSelection())
        .from(providerEventReceipts)
        .where(eq(providerEventReceipts.id, receiptId))
        .for("update")
        .limit(1);
      if (receipt?.resolution !== "pending" || receipt.taskId !== taskId) {
        return { changed: false, value: "not_pending" as const };
      }
      const [effect] = await tx
        .select({ id: taskEffects.id, state: taskEffects.state })
        .from(taskEffects)
        .where(
          and(
            eq(taskEffects.taskId, taskId),
            eq(taskEffects.effectKind, "provider_merge_reconcile"),
            eq(taskEffects.target, receipt.id),
          ),
        )
        .for("update")
        .limit(1);
      if (effect && !(SETTLED_EFFECT_STATES as readonly string[]).includes(effect.state))
        return { changed: false, value: "live" as const };
      // Recheck the claim's closed-owner policy under the receipt/task locks.
      const [state] =
        effect && closedTaskReceiptFenced(receipt)
          ? await tx
              .select({ phase: taskStates.phase })
              .from(taskStates)
              .where(eq(taskStates.taskId, taskId))
              .limit(1)
          : [];
      if (!effect || state?.phase === "closed") {
        await tx
          .update(providerEventReceipts)
          .set({ resolution: "ignored", resolvedAt: new Date() })
          .where(eq(providerEventReceipts.id, receipt.id));
        return { changed: true, value: "settled" as const };
      }
      const settled = inArray(taskEffects.state, [...SETTLED_EFFECT_STATES]);
      // A given-up episode would refuse the rearm; the revival starts a fresh one.
      await tx
        .update(taskEffects)
        .set(effectRetryReset)
        .where(and(eq(taskEffects.id, effect.id), settled));
      const [revived] = await rearmEffect(tx, effect.id, { reset: true, predicate: settled });
      if (!revived) throw new Error("provider receipt reconcile effect could not be revived");
      return { changed: true, value: "revived" as const };
    },
  );
  return value;
}

/**
 * A closed task's fenced pending receipt (its one reconcile revival is spent) gets no
 * further revival: once its reconcile is gone or settled, it settles `ignored`
 * (ingest's no-effect rule) so retention can delete the group.
 */
export async function settleFencedClosedTaskReceipt(
  db: AppDb,
  receiptId: string,
): Promise<boolean> {
  const hint = await readReceiptHint(db, receiptId);
  const taskId = hint?.taskId;
  if (!hint || !taskId || hint.resolution !== "pending") return false;
  const { value } = await commitOptionalTaskCardMutation(
    db,
    {
      taskId,
      projectId: hint.projectId,
      writerKind: "provider",
      entitySources: ["provider_event_receipts"],
      signals: [{ tag: "taskChanged" }],
      slices: ["results"],
    },
    async (tx) => {
      const [state] = await tx
        .select({ phase: taskStates.phase })
        .from(taskStates)
        .where(eq(taskStates.taskId, taskId));
      const [receipt] = await tx
        .select({
          resolution: providerEventReceipts.resolution,
          taskId: providerEventReceipts.taskId,
          repairRetryLastError: providerEventReceipts.repairRetryLastError,
          repairRetryFirstFailedAt: providerEventReceipts.repairRetryFirstFailedAt,
        })
        .from(providerEventReceipts)
        .where(eq(providerEventReceipts.id, receiptId))
        .for("update")
        .limit(1);
      if (
        state?.phase !== "closed" ||
        receipt?.resolution !== "pending" ||
        receipt.taskId !== taskId ||
        !closedTaskReceiptFenced(receipt)
      ) {
        return { changed: false, value: false };
      }
      const [effect] = await tx
        .select({ state: taskEffects.state })
        .from(taskEffects)
        .where(
          and(
            eq(taskEffects.taskId, taskId),
            eq(taskEffects.effectKind, "provider_merge_reconcile"),
            eq(taskEffects.target, receiptId),
          ),
        )
        .for("update")
        .limit(1);
      if (effect && !(SETTLED_EFFECT_STATES as readonly string[]).includes(effect.state)) {
        return { changed: false, value: false };
      }
      await tx
        .update(providerEventReceipts)
        .set({ resolution: "ignored", resolvedAt: new Date() })
        .where(eq(providerEventReceipts.id, receiptId));
      return { changed: true, value: true };
    },
  );
  return value;
}

async function runProviderMergeBindingRepairInner(
  db: AppDb,
  receipt: string | ReceiptHint,
  options: { now?: Date; log?: (message: string) => void } = {},
): Promise<Date | null | DueWorkOutcome> {
  const receiptId = typeof receipt === "string" ? receipt : receipt.id;
  try {
    const pending = await repairPendingReceipt(
      db,
      typeof receipt === "string" ? await readReceiptHint(db, receipt) : receipt,
    );
    // A revival is a repair failure for backoff: a reconcile that keeps dying
    // backs off on the receipt's retry episode and rechecks daily once exhausted.
    if (pending === "revived") return { retryable: PROVIDER_RECEIPT_RECONCILE_REVIVED };
    if (pending !== "not_pending") return null;
    await repairProviderMergeBinding(db, receiptId);
    return null;
  } catch (error) {
    if (error instanceof UnsentDispatchContentionError) throw error;
    const cause = error instanceof Error ? error : null;
    if (isRuntimeAbsentError(cause)) {
      const [owner] = await db
        .select({ accountId: projects.accountId })
        .from(providerEventReceipts)
        .innerJoin(projects, eq(projects.id, providerEventReceipts.projectId))
        .where(eq(providerEventReceipts.id, receiptId));
      const wait = await repositoryRuntimeWait(db, owner?.accountId, cause, options.now);
      if (wait) return wait;
    }
    options.log?.(
      `provider Result binding repair failed for ${receiptId}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return {
      retryable: reportPublicFailure(error, "provider-merge-binding-repair"),
      error: error instanceof Error ? error : new Error("provider failure"),
    };
  }
}

export async function runProviderMergeBindingRepair(
  db: AppDb,
  receipt: string | ReceiptHint,
  options: { now?: Date; log?: (message: string) => void } = {},
): Promise<DueWorkOutcome> {
  return runForgeDueUnit(
    db,
    "provider_event_receipts",
    typeof receipt === "string" ? receipt : receipt.id,
    () => runProviderMergeBindingRepairInner(db, receipt, options),
    options.now,
  );
}
