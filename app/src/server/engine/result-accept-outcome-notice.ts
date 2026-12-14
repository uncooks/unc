import { and, desc, eq, inArray, sql } from "drizzle-orm";
import {
  RESULT_ACCEPT_OUTCOME_ORIGIN_NAMESPACE,
  RESULT_ACCEPT_OUTCOME_ORIGIN_PREFIX,
  type resultAcceptConversionReasons,
  type ResultAcceptOutcomeReason,
  type ResultAcceptOutcomeStatus,
} from "@/lib/result-accept-outcome";
import type { AppDb } from "@/server/db/client";
import {
  resultReviews,
  taskEffectOrigins,
  taskEffects,
  tasks,
  taskStates,
} from "@/server/db/schema";
import {
  armOriginKeyEffects,
  preallocateEffectIntents,
  stableTaskEffectOriginKey,
} from "@/server/task-state/effects/arm";
import { EffectLeaseLostError } from "@/server/task-state/effects/handler-fence";
import { lockActiveEffectLeaseForCommit } from "@/server/task-state/effects/lease";
import { declareTaskEntitySources } from "@/server/task-state/entity-source-declarations";
import { taskStateDbNow } from "@/server/task-state/time";
import type { Tx } from "@/server/task-state/tx";
import { CHILD_STATUS_REPAIR_PREFIX } from "./child-status-inputs";
import { resultAcceptanceWireSchema } from "./results/acceptance-wire";
import { appendUserResultDecision } from "./results/user-decisions";

export function resultAcceptOutcomeOriginKey(applyEffectId: string, parentTaskId: string) {
  return stableTaskEffectOriginKey(
    RESULT_ACCEPT_OUTCOME_ORIGIN_NAMESPACE,
    `${applyEffectId}:${parentTaskId}`,
  );
}

interface ResultAcceptOutcomeArmInput {
  applyEffectId: string;
  status: ResultAcceptOutcomeStatus;
  changesReviewId?: string;
  reasonCategory?: ResultAcceptOutcomeReason;
}

/** Journal one outcome for the frozen parent while the caller holds the child task owner. */
export async function armResultAcceptOutcomeNotice(
  tx: Tx,
  input: ResultAcceptOutcomeArmInput,
): Promise<boolean> {
  const [application] = await tx
    .select({
      taskId: taskEffects.taskId,
      attemptId: taskEffects.target,
      payload: taskEffects.payload,
    })
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.id, input.applyEffectId),
        eq(taskEffects.effectKind, "result_document_apply"),
      ),
    )
    .limit(1);
  if (!application) return false;
  const { payload } = application;
  const frozen = resultAcceptanceWireSchema.safeParse(
    payload && typeof payload === "object" && "acceptance" in payload
      ? payload.acceptance
      : undefined,
  );
  if (
    !frozen.success ||
    frozen.data.actor.kind !== "agent" ||
    frozen.data.taskId !== application.taskId ||
    frozen.data.attemptId !== application.attemptId
  ) {
    return false;
  }
  const parentTaskId =
    frozen.data.goalAcceptance?.goalTaskId ?? frozen.data.parentAcceptance?.parentTaskId;
  if (!parentTaskId) return false;
  const originKey = resultAcceptOutcomeOriginKey(input.applyEffectId, parentTaskId);
  const [existing] = await tx
    .select({ originKey: taskEffectOrigins.originKey })
    .from(taskEffectOrigins)
    .where(
      and(
        eq(taskEffectOrigins.taskId, application.taskId),
        eq(taskEffectOrigins.originKey, originKey),
      ),
    )
    .limit(1);
  if (existing) return false;
  const [state] = await tx
    .select({ cycle: taskStates.cycle })
    .from(taskStates)
    .where(eq(taskStates.taskId, application.taskId))
    .limit(1);
  if (!state) throw new Error("Result acceptance outcome lifecycle owner is missing");
  const intents = preallocateEffectIntents([
    {
      kind: "db_repair",
      target: parentTaskId,
      payload: {
        repairKey: `${CHILD_STATUS_REPAIR_PREFIX}${input.status}:${input.applyEffectId}`,
        resultAcceptOutcome: { ...input, attemptId: application.attemptId },
      },
    },
  ]);
  const [effect] = await armOriginKeyEffects(
    tx,
    { taskId: application.taskId, originKey, originCycle: state.cycle },
    intents,
  );
  return effect !== undefined && effect.id === intents[0]?.id;
}

type AttemptExitCode = "result_cancelled" | "result_invalidated";

async function abandonPendingAcceptance(
  tx: Tx,
  owner: { reviewId: string; taskId: string; attemptId: string },
  code: "converted_to_changes_requested" | AttemptExitCode,
) {
  // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Callers hold the exact attempt's task owner; declare the review source with its CAS.
  const [review] = await tx
    .update(resultReviews)
    .set({ state: "abandoned", abandonmentCode: code, abandonedAt: await taskStateDbNow(tx) })
    .where(
      and(
        eq(resultReviews.id, owner.reviewId),
        eq(resultReviews.taskId, owner.taskId),
        eq(resultReviews.attemptId, owner.attemptId),
        eq(resultReviews.state, "pending"),
      ),
    )
    .returning({
      actorUserId: resultReviews.actorUserId,
      commandId: resultReviews.commandId,
      resultId: resultReviews.resultId,
    });
  if (review) await declareTaskEntitySources(tx, owner.taskId, ["result_reviews"]);
  return review;
}

export interface ResultAcceptRepairOwner {
  effectKind: "result_document_apply";
  effectId: string;
  leaseToken: string;
  reason: (typeof resultAcceptConversionReasons)[number];
}

/** Fence the repair lease and settle its pending acceptance in the task-owned transaction. */
export async function settleConvertedPendingAcceptance(
  tx: Tx,
  input: {
    repairOwner: ResultAcceptRepairOwner;
    taskId: string;
    attemptId: string;
    changesReviewId: string;
    feedback: string;
  },
): Promise<void> {
  const { repairOwner } = input;
  const lease = await lockActiveEffectLeaseForCommit(tx, {
    id: repairOwner.effectId,
    leaseToken: repairOwner.leaseToken,
  });
  if (lease.outcome !== "applied") throw new EffectLeaseLostError(repairOwner.effectId);
  const { effect } = lease;
  if (
    effect.effectKind !== "result_document_apply" ||
    effect.taskId !== input.taskId ||
    effect.target !== input.attemptId ||
    effect.resultDocumentExecutionState === "released" ||
    effect.resultDocumentExecutionState === "settled"
  )
    throw new EffectLeaseLostError(repairOwner.effectId);
  if (!effect.resultDocumentReviewId) return;
  const review = await abandonPendingAcceptance(
    tx,
    { reviewId: effect.resultDocumentReviewId, taskId: input.taskId, attemptId: input.attemptId },
    "converted_to_changes_requested",
  );
  if (!review) {
    const [alreadyAbandoned] = await tx
      .select({ id: resultReviews.id })
      .from(resultReviews)
      .where(
        and(
          eq(resultReviews.id, effect.resultDocumentReviewId),
          eq(resultReviews.taskId, input.taskId),
          eq(resultReviews.attemptId, input.attemptId),
          eq(resultReviews.state, "abandoned"),
        ),
      )
      .limit(1);
    if (!alreadyAbandoned) throw new Error("Result acceptance repair could not settle its review");
    return;
  }
  if (review.actorUserId !== null) {
    await appendUserResultDecision(tx, input.taskId, {
      userId: review.actorUserId,
      commandId: review.commandId,
      resultId: review.resultId,
      attemptId: input.attemptId,
      decision: "acceptance_returned",
      reason: input.feedback,
    });
  }
  await armResultAcceptOutcomeNotice(tx, {
    applyEffectId: effect.id,
    status: "acceptance_returned",
    changesReviewId: input.changesReviewId,
    reasonCategory: repairOwner.reason,
  });
}

/** Settle a pending acceptance after the task-owned attempt exit CAS succeeds. */
export async function settlePendingAcceptanceOnAttemptExit(
  tx: Tx,
  input: { attemptId: string; code: AttemptExitCode },
): Promise<boolean> {
  const [effect] = await tx
    .select({ id: taskEffects.id, taskId: taskEffects.taskId, reviewId: resultReviews.id })
    .from(taskEffects)
    .innerJoin(
      resultReviews,
      and(
        eq(resultReviews.id, taskEffects.resultDocumentReviewId),
        eq(resultReviews.taskId, taskEffects.taskId),
        eq(resultReviews.attemptId, taskEffects.target),
        eq(resultReviews.state, "pending"),
      ),
    )
    .where(
      and(
        eq(taskEffects.target, input.attemptId),
        eq(taskEffects.effectKind, "result_document_apply"),
      ),
    )
    .orderBy(desc(taskEffects.resultDocumentGeneration), desc(taskEffects.id))
    .limit(1);
  if (!effect) return false;
  const review = await abandonPendingAcceptance(
    tx,
    { ...effect, attemptId: input.attemptId },
    input.code,
  );
  if (!review) return false;
  await armResultAcceptOutcomeNotice(tx, {
    applyEffectId: effect.id,
    status: "acceptance_ended",
    reasonCategory: input.code === "result_cancelled" ? "cancelled" : "invalidated",
  });
  return true;
}

/** The goalie is owed an outcome even before it has a pending input to read. */
export async function resultAcceptOutcomeInFlight(
  tx: AppDb | Tx,
  goalTaskId: string,
): Promise<boolean> {
  const inFlight = inArray(taskEffects.state, ["pending", "leased", "ambiguous"]);
  const [notice] = await tx
    .select({ id: taskEffects.id })
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.effectKind, "db_repair"),
        eq(taskEffects.target, goalTaskId),
        sql`starts_with(${taskEffects.originKey}, ${RESULT_ACCEPT_OUTCOME_ORIGIN_PREFIX})`,
        inFlight,
      ),
    )
    .limit(1);
  if (notice) return true;
  const [application] = await tx
    .select({ id: taskEffects.id })
    .from(taskEffects)
    .innerJoin(tasks, and(eq(tasks.id, taskEffects.taskId), eq(tasks.parentTaskId, goalTaskId)))
    .innerJoin(
      resultReviews,
      and(
        eq(resultReviews.id, taskEffects.resultDocumentReviewId),
        eq(resultReviews.taskId, taskEffects.taskId),
        eq(resultReviews.attemptId, taskEffects.target),
        eq(resultReviews.state, "pending"),
      ),
    )
    .where(
      and(
        eq(taskEffects.effectKind, "result_document_apply"),
        sql`${taskEffects.payload}->'acceptance'->'goalAcceptance'->>'goalTaskId' = ${goalTaskId}`,
        inFlight,
      ),
    )
    .limit(1);
  return application !== undefined;
}
