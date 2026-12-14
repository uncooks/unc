import type { EventPayloadJson } from "@/server/db/json-types";
import { and, eq, sql, getColumns } from "drizzle-orm";
import { parseProviderEventPayload } from "@/lib/provider-event-receipts";
import { taskLifecycleEventPayloadSchema } from "@/lib/lifecycle-events";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import type { Tx } from "@/server/task-state/tx";
import {
  events,
  providerEventReceipts,
  resultReviews,
  taskDormantEpisodeOwners,
  taskStates,
  tasks,
} from "@/server/db/schema";
import {
  appendAndProjectTaskLifecycle,
  loadTaskLifecycleReplay,
  LOCKED_TASK_LIFECYCLE_HEAD,
} from "@/server/lifecycle/projector";
import { readLifecycleOwnerIds } from "@/server/engine/task-owner-state";
import { declareTaskEntitySources } from "@/server/task-state/entity-source-declarations";
import { armConversationBranchRollover } from "./conversation-branch-rollover";

export type ProviderMergeReceipt = typeof providerEventReceipts.$inferSelect & {
  ingressEvent?: { id: string; payload: EventPayloadJson } | null;
};

/** Immutable source event shares the receipt's read snapshot and round trip. */
export function providerMergeReceiptSelection() {
  return {
    ...getColumns(providerEventReceipts),
    ingressEvent: sql<{ id: string; payload: EventPayloadJson } | null>`(
      SELECT json_build_object('id', ingress_event.id, 'payload', ingress_event.payload)
      FROM events ingress_event
      WHERE ingress_event.id = "provider_event_receipts"."ingress_lifecycle_event_id"
        AND ingress_event.task_id = "provider_event_receipts"."task_id"
    )`,
  };
}
type Review = typeof resultReviews.$inferSelect;

/** Applied source evidence stays immutable when a review advances to acceptance. */
export async function readProviderMergeIngress(db: AppDbOrTx, receipt: ProviderMergeReceipt) {
  if (
    !receipt.taskId ||
    !receipt.ingressLifecycleEventId ||
    receipt.eventKind !== "pull_request_merged"
  )
    return null;
  const [event] =
    receipt.ingressEvent?.id === receipt.ingressLifecycleEventId
      ? [receipt.ingressEvent]
      : await db
          .select({ payload: events.payload })
          .from(events)
          .where(
            and(eq(events.id, receipt.ingressLifecycleEventId), eq(events.taskId, receipt.taskId)),
          )
          .limit(1);
  const parsed = taskLifecycleEventPayloadSchema.safeParse(event?.payload);
  if (!parsed.success) return null;
  const fact = parsed.data;
  // Terminal satisfaction is also read inside lifecycle onApplied callbacks,
  // where the appended child fact precedes its projection cursor update.
  if (fact.type === "TaskCompleted" && fact.cause === "pr_merged")
    return {
      kind: "terminal" as const,
      cycle: fact.cycle,
      eventId: receipt.ingressLifecycleEventId,
    };
  const replay = await loadTaskLifecycleReplay(db, receipt.taskId);
  if (!replay.appliedEventIds.has(receipt.ingressLifecycleEventId)) return null;
  if (fact.type !== "TaskRepositoryMergeObserved") return null;
  const payload = parseProviderEventPayload(receipt.eventKind, receipt.eventPayload);
  if (!payload.mergeCommitSha) return null;
  if (
    fact.provider !== receipt.provider ||
    fact.providerPullRequestId !== payload.providerPullRequestId ||
    fact.headBranch !== payload.headBranch ||
    fact.terminalHeadSha.toLowerCase() !== payload.terminalHeadSha.toLowerCase() ||
    fact.mergeSha.toLowerCase() !== payload.mergeCommitSha.toLowerCase()
  )
    return null;
  if (fact.sourceReceiptId !== receipt.id) {
    const [source] = await db
      .select(providerMergeReceiptSelection())
      .from(providerEventReceipts)
      .where(eq(providerEventReceipts.id, fact.sourceReceiptId))
      .limit(1);
    if (
      !source ||
      source.taskId !== receipt.taskId ||
      source.projectId !== receipt.projectId ||
      source.provider !== receipt.provider ||
      source.ingressLifecycleEventId !== receipt.ingressLifecycleEventId ||
      source.eventKind !== "pull_request_merged"
    )
      return null;
    const original = parseProviderEventPayload(source.eventKind, source.eventPayload);
    if (!original.mergeCommitSha) return null;
    if (
      original.providerPullRequestId !== payload.providerPullRequestId ||
      original.headBranch !== payload.headBranch ||
      original.terminalHeadSha.toLowerCase() !== payload.terminalHeadSha.toLowerCase() ||
      original.mergeCommitSha.toLowerCase() !== payload.mergeCommitSha.toLowerCase()
    )
      return null;
  }
  return {
    kind: "checkpoint" as const,
    cycle: fact.cycle,
    eventId: receipt.ingressLifecycleEventId,
    replay,
  };
}

/** The provisional merge review and its eventual exact acceptance are distinct proof stages. */
export async function providerReviewHasExactBinding(
  db: AppDbOrTx,
  receipt: ProviderMergeReceipt,
  review: Review,
) {
  const ingress = await readProviderMergeIngress(db, receipt);
  if (
    !ingress ||
    review.taskId !== receipt.taskId ||
    review.providerEventReceiptId !== receipt.id ||
    review.resultPublicationId !== receipt.resultPublicationId
  )
    return false;
  if (review.actionEventId === ingress.eventId)
    return (
      ingress.kind === "terminal" ||
      (ingress.replay.state.cycle === ingress.cycle && ingress.replay.state.phase !== "closed")
    );
  if (
    ingress.kind !== "checkpoint" ||
    !review.actionEventId ||
    !ingress.replay.appliedEventIds.has(review.actionEventId)
  )
    return false;
  const position = ingress.replay.orderedEvents.findIndex((row) => row.id === ingress.eventId);
  const acceptance = ingress.replay.orderedEvents
    .slice(position + 1)
    .find((row) => row.id === review.actionEventId);
  const parsed = taskLifecycleEventPayloadSchema.safeParse(acceptance?.payload);
  return (
    parsed.success &&
    parsed.data.type === "ResultAccepted" &&
    parsed.data.cycle === ingress.cycle &&
    parsed.data.resultId === review.resultId &&
    parsed.data.attemptId === review.attemptId &&
    parsed.data.reviewId === review.id
  );
}

export async function resumeAcceptedConversationCheckpoint(
  tx: Tx,
  input: {
    task: typeof tasks.$inferSelect;
    cycle: number;
    acceptanceEventId: string;
    dedupeKey: string;
  },
) {
  if (
    input.task.executionPolicy.retention !== "conversation" ||
    input.task.resultRequirement !== "optional"
  )
    return;
  let predecessor = input.acceptanceEventId;
  const [state] = await tx
    .select()
    .from(taskStates)
    .where(eq(taskStates.taskId, input.task.id))
    .limit(1);
  if (state?.assessMode === "dormant") {
    const [episode] = await tx
      .select()
      .from(taskDormantEpisodeOwners)
      .where(eq(taskDormantEpisodeOwners.taskId, input.task.id))
      .for("update")
      .limit(1);
    if (episode?.returnPhase !== "assess")
      throw new Error("conversation checkpoint dormant owner is stale");
    const restored = await appendAndProjectTaskLifecycle(tx, {
      taskId: input.task.id,
      previousLifecycleEventId: predecessor,
      dedupeKey: `${input.dedupeKey}:review-resume`,
      source: "system",
      payload: {
        type: "TaskResumed",
        cycle: input.cycle,
        dormantEventId: episode.dormantEventId,
        phase: "assess",
      },
      lockOwners: (ownerTx) => readLifecycleOwnerIds(ownerTx, input.task.id, input.cycle),
      onApplied: async (ownerTx) => {
        // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- lifecycle onApplied callback; the caller owns the task boundary.
        await ownerTx
          .update(tasks)
          .set({ dormancyStartedAt: null, dormancyBlockedReason: null, dormantReleasedAt: null })
          .where(eq(tasks.id, input.task.id));
        return { value: undefined, taskViewsChanged: true };
      },
    });
    if (!restored.applied) throw new Error("conversation checkpoint dormant owner is stale");
    predecessor = restored.event.id;
  }
  if (state?.phase === "assess") {
    const resumed = await appendAndProjectTaskLifecycle(tx, {
      taskId: input.task.id,
      previousLifecycleEventId: predecessor,
      dedupeKey: `${input.dedupeKey}:resume`,
      source: "system",
      payload: { type: "TaskResumed", cycle: input.cycle, dormantEventId: null, phase: "execute" },
      lockOwners: (ownerTx) => readLifecycleOwnerIds(ownerTx, input.task.id, input.cycle),
    });
    if (!resumed.applied) throw new Error("conversation checkpoint resume owner is stale");
  }
  // The resume moves reducer-owned phase and the deliverable owner after the
  // acceptance already staged this task's entity; a later mutation in the same
  // transaction absorbs these sources, so the published version matches a fresh read.
  if (state?.phase === "assess" || state?.assessMode === "dormant")
    await declareTaskEntitySources(tx, input.task.id, [
      "reducer",
      "task_results",
      "result_attempts",
    ]);
}

/** Called before accepting Result rows, after all document/memory work has settled. */
export async function settleProviderConversationCheckpoint(
  tx: Tx,
  input: {
    taskId: string;
    resultId: string;
    attemptId: string;
    reviewId: string;
    receipt: ProviderMergeReceipt;
  },
) {
  // Both callers already revalidate this receipt under its owner lock in this transaction.
  const { receipt } = input;
  const ingress = await readProviderMergeIngress(tx, receipt);
  if (!ingress) throw new Error("provider checkpoint ingress is not applied");
  if (ingress.kind === "terminal") return;
  const [task] = await tx.select().from(tasks).where(eq(tasks.id, input.taskId)).limit(1);
  const [review] = await tx
    .select()
    .from(resultReviews)
    .where(eq(resultReviews.id, input.reviewId))
    .limit(1);
  if (
    !task ||
    !review ||
    review.resultId !== input.resultId ||
    review.attemptId !== input.attemptId ||
    !(await providerReviewHasExactBinding(tx, receipt, review))
  )
    throw new Error("provider checkpoint review binding changed");
  const state = ingress.replay.state;
  if (
    state.cycle !== ingress.cycle ||
    state.phase === "closed" ||
    task.executionPolicy.retention !== "conversation" ||
    task.resultRequirement !== "optional"
  )
    throw new Error("provider checkpoint cycle is stale");
  if (review.actionEventId !== ingress.eventId) return; // Same accepted review already owns settlement.
  const position = ingress.replay.orderedEvents.findIndex((row) => row.id === ingress.eventId);
  const conflict = ingress.replay.orderedEvents.slice(position + 1).some((row) => {
    if (!ingress.replay.appliedEventIds.has(row.id)) return false;
    const payload = taskLifecycleEventPayloadSchema.parse(row.payload);
    return (
      "attemptId" in payload &&
      payload.attemptId === input.attemptId &&
      ["ResultAccepted", "ResultRejected", "ResultChangesRequested", "ResultInvalidated"].includes(
        payload.type,
      )
    );
  });
  if (conflict) throw new Error("provider checkpoint has a later Result decision");
  const accepted = await appendAndProjectTaskLifecycle(tx, {
    taskId: input.taskId,
    previousLifecycleEventId: LOCKED_TASK_LIFECYCLE_HEAD,
    dedupeKey: `provider-checkpoint-accepted:${input.reviewId}`,
    source: "system",
    payload: {
      type: "ResultAccepted",
      cycle: ingress.cycle,
      resultId: input.resultId,
      attemptId: input.attemptId,
      reviewId: input.reviewId,
    },
    lockOwners: (ownerTx) => readLifecycleOwnerIds(ownerTx, input.taskId, ingress.cycle),
  });
  if (!accepted.applied) throw new Error("provider checkpoint acceptance owner is stale");
  // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- provider acceptance holds the task boundary and declares result_reviews.
  const [bound] = await tx
    .update(resultReviews)
    .set({ actionEventId: accepted.event.id })
    .where(
      and(eq(resultReviews.id, input.reviewId), eq(resultReviews.actionEventId, ingress.eventId)),
    )
    .returning({ id: resultReviews.id });
  if (!bound) throw new Error("provider checkpoint review binding changed");
  await resumeAcceptedConversationCheckpoint(tx, {
    task,
    cycle: ingress.cycle,
    acceptanceEventId: accepted.event.id,
    dedupeKey: `provider-checkpoint:${review.id}`,
  });
  const merge = parseProviderEventPayload(receipt.eventKind, receipt.eventPayload);
  if (!merge.mergeCommitSha) throw new Error("provider checkpoint merge SHA is missing");
  await armConversationBranchRollover(tx, {
    task,
    cycle: ingress.cycle,
    resultId: input.resultId,
    attemptId: input.attemptId,
    reviewId: input.reviewId,
    acceptanceEventId: accepted.event.id,
    mergeSha: merge.mergeCommitSha,
    acceptedHeadSha: merge.terminalHeadSha,
  });
}
