import { and, desc, eq } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { plans, validationRounds } from "@/server/db/schema";
import {
  validationTargetGateState,
  validationTargetPostCancellationGateState,
  type ValidationFindingTarget,
} from "@/server/engine/findings";
import { derivePlanDecisionActions } from "@/lib/task-state/action-policy";
import type { TaskAvailableAction } from "@/lib/task-state/presentation-dto";
import { resolveTaskState } from "@/server/task-state/resolve";

type ReadDb = AppDb | Parameters<Parameters<AppDb["transaction"]>[0]>[0];

export async function latestValidationRoundForTarget(
  db: ReadDb,
  taskId: string,
  target: ValidationFindingTarget,
) {
  const targetWhere =
    target.targetKind === "plan"
      ? and(eq(validationRounds.targetKind, "plan"), eq(validationRounds.planId, target.planId))
      : and(
          eq(validationRounds.targetKind, "result"),
          eq(validationRounds.attemptId, target.attemptId),
        );
  const [round] = await db
    .select({ id: validationRounds.id })
    .from(validationRounds)
    .where(and(eq(validationRounds.taskId, taskId), targetWhere))
    .orderBy(desc(validationRounds.openedAt), desc(validationRounds.id))
    .limit(1);
  return round ?? null;
}

export function validationGateRefusalMessage(
  action: "approve this plan" | "accept this Result",
  refusalCode: NonNullable<Awaited<ReturnType<typeof validationTargetGateState>>["refusalCode"]>,
): string {
  switch (refusalCode) {
    case "round_not_settled":
      return `A validation round must finish before you can ${action}.`;
    case "pending_decisions":
      return `Resolve the pending finding decisions before you can ${action}.`;
    case "blocking_findings":
      return `Resolve the open BLOCKER or MAJOR findings before you can ${action}.`;
  }
}

export async function resolveBrowserValidationGate(
  db: ReadDb,
  input: { taskId: string; target: ValidationFindingTarget },
  options: { lockRows?: boolean } = {},
) {
  const round = await latestValidationRoundForTarget(db, input.taskId, input.target);
  if (!round) {
    return {
      roundId: null,
      open: true as const,
      refusalCode: null,
      message: null,
      postCancellation: null,
    };
  }
  const gate = await validationTargetGateState(db, {
    taskId: input.taskId,
    roundId: round.id,
    target: input.target,
  });
  const [roundOwner] = await db
    .select({ status: validationRounds.status })
    .from(validationRounds)
    .where(eq(validationRounds.id, round.id))
    .limit(1);
  const postCancellationGate =
    roundOwner?.status === "running"
      ? await validationTargetPostCancellationGateState(db, {
          taskId: input.taskId,
          roundId: round.id,
          target: input.target,
        })
      : null;
  let postCancellationActions: TaskAvailableAction[] = [];
  if (postCancellationGate !== null && input.target.targetKind === "plan") {
    const state = await resolveTaskState(db, input.taskId, options);
    const [plan] = await db
      .select({ approvalStatus: plans.approvalStatus })
      .from(plans)
      .where(and(eq(plans.taskId, input.taskId), eq(plans.id, input.target.planId)))
      .limit(1);
    if (state) {
      postCancellationActions = derivePlanDecisionActions(
        state,
        { planApprovalStatus: plan?.approvalStatus ?? null },
        {
          approve: postCancellationGate.open && state.activePlanValidationRoundId === round.id,
          reject: state.activePlanValidationRoundId === round.id,
        },
      );
    }
  }
  const action = input.target.targetKind === "plan" ? "approve this plan" : "accept this Result";
  return {
    roundId: round.id,
    open: gate.open,
    refusalCode: gate.refusalCode,
    message:
      gate.refusalCode === null ? null : validationGateRefusalMessage(action, gate.refusalCode),
    postCancellation:
      postCancellationGate === null
        ? null
        : {
            roundId: round.id,
            open: postCancellationGate.open,
            refusalCode: postCancellationGate.refusalCode,
            availableActions: postCancellationActions,
            message:
              postCancellationGate.refusalCode === null
                ? null
                : validationGateRefusalMessage(action, postCancellationGate.refusalCode),
          },
  };
}
