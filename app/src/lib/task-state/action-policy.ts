import {
  DELIVERABLE_REVIEW_OWNER_ACTION_KIND,
  type TaskActionKind,
  type TaskActionOwnerKind,
} from "@/lib/task-state/dto";
import type { TaskAvailableAction } from "@/lib/task-state/presentation-dto";
import type { TaskState } from "@/lib/task-state/state";

export type TaskActionPolicyState = Pick<
  TaskState,
  "phase" | "outcome" | "planGate" | "assessMode" | "currentPlanId" | "deliverableReviewOwner"
> & {
  pendingUserQuestionIds: readonly string[];
  pendingRuntimeInputEffectIds: readonly string[];
};

type PlanDecisionPolicyState = Pick<TaskActionPolicyState, "phase" | "currentPlanId">;

/**
 * Bind the two Plan verdicts to the exact current pending Plan. Each verdict has
 * its own server-owned gate. The ordinary task projection opens both from its
 * Plan gate. The validation gate query opens Reject for the live round it
 * cancels and Approve only when the post-cancellation findings gate is open,
 * because a rejection is not subject to the findings gate.
 */
export function derivePlanDecisionActions(
  state: PlanDecisionPolicyState,
  facts: { planApprovalStatus: "pending" | "approved" | "rejected" | null },
  gates: { approve: boolean; reject: boolean },
): TaskAvailableAction[] {
  if (
    state.phase !== "plan" ||
    state.currentPlanId === null ||
    facts.planApprovalStatus !== "pending"
  ) {
    return [];
  }
  const actions: TaskAvailableAction[] = [];
  if (gates.approve) {
    actions.push({ kind: "approve_plan", ownerKind: "plan", ownerId: state.currentPlanId });
  }
  if (gates.reject) {
    actions.push({ kind: "reject_plan", ownerKind: "plan", ownerId: state.currentPlanId });
  }
  return actions;
}

/** One policy for internal actions and every public task presentation. */
export function deriveTaskAvailableActions(
  state: TaskActionPolicyState,
  facts: { planApprovalStatus: "pending" | "approved" | "rejected" | null },
  claimedQuestionIds: ReadonlySet<string>,
  resultAcceptable: boolean,
  policy: {
    errorArchived: boolean;
    resultApprovable?: boolean;
    canReplan?: boolean;
    codeTargetRecoveryReopen?: boolean;
    conversationClose?: boolean;
    followupOwner?: boolean;
  },
): TaskAvailableAction[] {
  const actions: TaskAvailableAction[] = [];
  const action = (kind: TaskActionKind, ownerKind: TaskActionOwnerKind, ownerId: string | null) =>
    actions.push({ kind, ownerKind, ownerId });
  const taskAction = (kind: TaskActionKind) => action(kind, "task", null);

  const replanAction = () => {
    if (policy.canReplan === false) return;
    if (state.currentPlanId !== null) action("request_replanning", "plan", state.currentPlanId);
    else if (policy.followupOwner) taskAction("request_followup_planning");
  };
  switch (state.phase) {
    case "setup":
      taskAction("start_task");
      taskAction("abandon");
      break;
    case "plan":
      if (state.currentPlanId !== null) {
        actions.push(
          ...derivePlanDecisionActions(state, facts, {
            approve: state.planGate === "awaiting_user",
            reject: state.planGate === "awaiting_user",
          }),
        );
        if (facts.planApprovalStatus === "rejected") {
          action("resubmit_plan", "plan", state.currentPlanId);
        }
        if (facts.planApprovalStatus === "approved") {
          action("release_approved_plan", "plan", state.currentPlanId);
        }
      }
      taskAction("stop_task");
      taskAction("abandon");
      break;
    case "execute":
      replanAction();
      taskAction("stop_task");
      taskAction("abandon");
      break;
    case "assess":
      replanAction();
      if (state.deliverableReviewOwner !== null) {
        const ownerKind = DELIVERABLE_REVIEW_OWNER_ACTION_KIND[state.deliverableReviewOwner.kind];
        if (state.deliverableReviewOwner.kind !== "result_attempt" || resultAcceptable) {
          action("accept_deliverable", ownerKind, state.deliverableReviewOwner.id);
        }
        if (state.deliverableReviewOwner.kind === "result_attempt" && policy.resultApprovable)
          action("approve_deliverable", ownerKind, state.deliverableReviewOwner.id);
        action("reject_deliverable", ownerKind, state.deliverableReviewOwner.id);
      }
      taskAction("abandon");
      break;
    case "closed": {
      if (state.outcome === "error" && !policy.errorArchived) taskAction("archive_failure");
      if (state.outcome === "error" && !policy.errorArchived) {
        taskAction("retry_error");
      }
      if (state.outcome === "success" || policy.codeTargetRecoveryReopen === true)
        taskAction("follow_up");
      taskAction("duplicate_as_new");
      break;
    }
  }

  // A member closes on the task's latest accepted Result, from any cycle, or
  // without one when the conversation's Result is optional; the gate
  // (`conversationClose`) already requires no open Result.
  if (policy.conversationClose && (state.phase === "execute" || state.phase === "assess"))
    taskAction("close_conversation");

  if (policy.errorArchived) return actions;
  for (const id of state.pendingUserQuestionIds) {
    if (claimedQuestionIds.has(id)) continue;
    action("answer_question", "todo", id);
    action("dismiss_question", "todo", id);
  }
  for (const id of state.pendingRuntimeInputEffectIds) {
    action("resend_input_effect", "effect", id);
    action("accept_input_effect_as_delivered", "effect", id);
    action("discard_input_effect", "effect", id);
  }
  return actions;
}
