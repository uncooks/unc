import { and, desc, eq } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import {
  plans,
  resultAttempts,
  taskResults,
  taskStates,
  validationRounds,
  type ValidationKind,
} from "@/server/db/schema";
import {
  findingsAwaitingCoordinatorDecision,
  pendingDecisionsForKind,
} from "@/server/engine/findings";
import type { SubmissionOutlook, SubmissionTargetState } from "@/server/engine/messages";
import { formatValidationFindingIds } from "@/server/engine/validation-artifacts";
import { validationTargetRef } from "@/server/engine/validation-assignment";
import type { Tx } from "@/server/task-state/tx";

/**
 * The task's current Plan revision or Result attempt of one kind, where it
 * stands, and which findings of that kind still gate the next submission.
 * Null when the task has no current target of that kind.
 */
export async function loadSubmissionOutlook(
  db: AppDb | Tx,
  input: { taskId: string; kind: ValidationKind },
): Promise<SubmissionOutlook | null> {
  const target = await currentTarget(db, input);
  if (target === null) return null;
  const pending = await pendingDecisionsForKind(db, input);
  const undecided = await findingsAwaitingCoordinatorDecision(db, input);
  const refs = await formatValidationFindingIds(db, [
    ...pending.map((finding) => finding.id),
    ...undecided.map((finding) => finding.id),
  ]);
  const refsOf = (findings: readonly { id: string }[]) =>
    findings.map((finding) => refs.get(finding.id) ?? finding.id);
  return {
    kind: input.kind,
    targetRef: target.ref,
    state: target.state,
    pendingRefs: refsOf(pending),
    undecidedRefs: refsOf(undecided),
  };
}

/**
 * Whether resubmitting is the coordinator's next move: the target was rejected
 * (or sent back with changes) and no owner decision blocks the submission.
 */
export function resubmissionOwed(outlook: SubmissionOutlook | null): boolean {
  return (
    outlook !== null &&
    (outlook.state === "rejected" || outlook.state === "changes_requested") &&
    outlook.pendingRefs.length === 0
  );
}

async function currentTarget(
  db: AppDb | Tx,
  input: { taskId: string; kind: ValidationKind },
): Promise<{ ref: string; state: SubmissionTargetState } | null> {
  if (input.kind === "plan") {
    const [plan] = await db
      .select({ id: plans.id, approvalStatus: plans.approvalStatus, planGate: taskStates.planGate })
      .from(plans)
      .innerJoin(taskStates, eq(taskStates.taskId, plans.taskId))
      .where(and(eq(plans.taskId, input.taskId), eq(plans.isCurrent, true)))
      .limit(1);
    if (!plan) return null;
    const ref = await validationTargetRef(db, {
      kind: "plan",
      taskId: input.taskId,
      planId: plan.id,
    });
    if (await liveRoundFor(db, input.taskId, { planId: plan.id })) {
      return { ref, state: "validating" };
    }
    if (plan.approvalStatus !== "pending") return { ref, state: plan.approvalStatus };
    return {
      ref,
      state:
        plan.planGate === "awaiting_user" || plan.planGate === "awaiting_goalie"
          ? plan.planGate
          : "pending",
    };
  }
  const [attempt] = await db
    .select({
      id: resultAttempts.id,
      resultId: resultAttempts.resultId,
      state: resultAttempts.state,
    })
    .from(taskResults)
    .innerJoin(resultAttempts, eq(resultAttempts.id, taskResults.currentAttemptId))
    .where(and(eq(taskResults.taskId, input.taskId), eq(taskResults.state, "open")))
    .orderBy(desc(taskResults.number))
    .limit(1);
  if (!attempt) return null;
  const ref = await validationTargetRef(db, {
    kind: "result",
    taskId: input.taskId,
    resultId: attempt.resultId,
    attemptId: attempt.id,
  });
  if (await liveRoundFor(db, input.taskId, { attemptId: attempt.id })) {
    return { ref, state: "validating" };
  }
  return { ref, state: attempt.state };
}

async function liveRoundFor(
  db: AppDb | Tx,
  taskId: string,
  target: { planId: string } | { attemptId: string },
): Promise<boolean> {
  const [round] = await db
    .select({ id: validationRounds.id })
    .from(validationRounds)
    .where(
      and(
        eq(validationRounds.taskId, taskId),
        eq(validationRounds.status, "running"),
        "planId" in target
          ? eq(validationRounds.planId, target.planId)
          : eq(validationRounds.attemptId, target.attemptId),
      ),
    )
    .limit(1);
  return round !== undefined;
}
