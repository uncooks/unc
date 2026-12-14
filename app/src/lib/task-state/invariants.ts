import { z } from "zod";
import {
  isClosureCauseFor,
  type AssessMode,
  type PlanGate,
  type TaskClosure,
  type TaskOutcome,
  type TaskPhase,
  type TaskStateHealth,
} from "@/lib/task-state/axes";
import {
  activityOrder,
  attentionOrder,
  isCanonical,
  isCanonicalIdList,
  modeOrder,
  type TaskActivity,
  type TaskAttention,
  type TaskMode,
} from "@/lib/task-state/sets";

export const taskStateViolationCodeEnum = [
  "outcome_requires_closed",
  "closed_requires_outcome",
  "closed_requires_cause_matching_outcome",
  "plan_gate_only_in_plan",
  "plan_requires_plan_gate",
  "assess_mode_only_in_assess",
  "assess_requires_mode",
  "setup_forbids_gates",
  "execute_forbids_gates",
  "closed_forbids_gates",
  "finished_at_requires_closed",
  "closed_requires_finished_at",
  "unknown_closure_cause_forbidden",
  "cycle_must_be_positive",
  "revision_must_be_positive",
  "closed_forbids_live_activity",
  "approved_release_requires_plan_ref",
  "attention_ref_missing",
  "activity_ref_missing",
  "array_not_canonical",
  "id_list_not_canonical",
] as const;
export type TaskStateViolationCode = (typeof taskStateViolationCodeEnum)[number];

export interface TaskStateInvariantRule {
  tier: "structural";
  summary: string;
}

export const TASK_STATE_INVARIANT_RULES = {
  outcome_requires_closed: {
    tier: "structural",
    summary: "Only a closed task carries an outcome or closure.",
  },
  closed_requires_outcome: {
    tier: "structural",
    summary: "A closed task carries an outcome.",
  },
  closed_requires_cause_matching_outcome: {
    tier: "structural",
    summary: "A closed task carries a closure whose outcome and cause agree.",
  },
  plan_gate_only_in_plan: {
    tier: "structural",
    summary: "Only the plan phase carries a plan gate.",
  },
  plan_requires_plan_gate: {
    tier: "structural",
    summary: "The plan phase carries a non-none plan gate.",
  },
  assess_mode_only_in_assess: {
    tier: "structural",
    summary: "Only the assess phase carries an assess mode.",
  },
  assess_requires_mode: {
    tier: "structural",
    summary: "The assess phase carries a non-none assess mode.",
  },
  setup_forbids_gates: {
    tier: "structural",
    summary: "The setup phase carries neither local gate.",
  },
  execute_forbids_gates: {
    tier: "structural",
    summary: "The execute phase carries neither local gate.",
  },
  closed_forbids_gates: {
    tier: "structural",
    summary: "The closed phase carries neither local gate.",
  },
  finished_at_requires_closed: {
    tier: "structural",
    summary: "Only a closed task carries finishedAt.",
  },
  closed_requires_finished_at: {
    tier: "structural",
    summary: "A closed task carries finishedAt.",
  },
  unknown_closure_cause_forbidden: {
    tier: "structural",
    summary: "A durable projection never uses an unknown closure cause.",
  },
  cycle_must_be_positive: {
    tier: "structural",
    summary: "Cycle is a positive integer.",
  },
  revision_must_be_positive: {
    tier: "structural",
    summary: "Revision is a positive integer.",
  },
  closed_forbids_live_activity: {
    tier: "structural",
    summary: "A closed entity has no live activity.",
  },
  approved_release_requires_plan_ref: {
    tier: "structural",
    summary: "An approved release names its current plan.",
  },
  attention_ref_missing: {
    tier: "structural",
    summary: "Question and recovery attention carry their live references.",
  },
  activity_ref_missing: {
    tier: "structural",
    summary: "Validation activity carries its live validation reference.",
  },
  array_not_canonical: {
    tier: "structural",
    summary: "Set axes are deduplicated and use canonical order.",
  },
  id_list_not_canonical: {
    tier: "structural",
    summary: "Reference id lists are deduplicated and sorted.",
  },
} satisfies Record<TaskStateViolationCode, TaskStateInvariantRule>;

export interface TaskStateViolation {
  code: TaskStateViolationCode;
  tier: "structural";
  message: string;
  ref?: string;
}

export interface StoredTaskStateInvariantInput {
  revision: number;
  cycle: number;
  phase: TaskPhase;
  outcome: TaskOutcome | null;
  closure: TaskClosure | null;
  planGate: PlanGate;
  assessMode: AssessMode;
  finishedAt: Date | string | null;
}

export interface TaskStateEntityInvariantInput extends StoredTaskStateInvariantInput {
  attention: readonly TaskAttention[];
  activity: readonly TaskActivity[];
  mode: readonly TaskMode[];
  currentPlanId: string | null;
  activePlanValidationRoundId: string | null;
  activeResultValidationRoundId: string | null;
  deliverableReviewOwner: { kind: string; id: string } | null;
  pendingUserQuestionIds: readonly string[];
  pendingRuntimeInputEffectIds: readonly string[];
  codeTargetRecoveryRef?: { kind: "code_target_push_refused"; taskId: string };
  health: TaskStateHealth;
}

function violation(code: TaskStateViolationCode, message: string): TaskStateViolation {
  return { code, tier: "structural", message };
}

const PHASE_GATE_BAN_CODE = {
  setup: "setup_forbids_gates",
  execute: "execute_forbids_gates",
  closed: "closed_forbids_gates",
  plan: null,
  assess: null,
} as const satisfies Record<TaskPhase, TaskStateViolationCode | null>;

/** Rules decidable from the durable lifecycle projection alone. */
export function checkTaskStateStructuralInvariants(
  state: StoredTaskStateInvariantInput,
): TaskStateViolation[] {
  const out: TaskStateViolation[] = [];
  const closed = state.phase === "closed";

  if (!closed && (state.outcome !== null || state.closure !== null)) {
    out.push(violation("outcome_requires_closed", `phase ${state.phase} carries a closure`));
  }
  if (closed && state.outcome === null) {
    out.push(violation("closed_requires_outcome", "closed task has no outcome"));
  }
  if (closed && state.outcome !== null) {
    if (
      state.closure === null ||
      state.closure.outcome !== state.outcome ||
      !isClosureCauseFor(state.outcome, state.closure.cause)
    ) {
      out.push(
        violation(
          "closed_requires_cause_matching_outcome",
          "closed task has no outcome-matching closure",
        ),
      );
    }
  }

  const banCode = PHASE_GATE_BAN_CODE[state.phase];
  if (banCode !== null && (state.planGate !== "none" || state.assessMode !== "none")) {
    out.push(violation(banCode, `phase ${state.phase} carries a local gate`));
  }
  if (state.phase === "assess" && state.planGate !== "none") {
    out.push(violation("plan_gate_only_in_plan", "assess task carries a plan gate"));
  }
  if (state.phase === "plan" && state.planGate === "none") {
    out.push(violation("plan_requires_plan_gate", "plan task carries no plan gate"));
  }
  if (state.phase === "plan" && state.assessMode !== "none") {
    out.push(violation("assess_mode_only_in_assess", "plan task carries an assess mode"));
  }
  if (state.phase === "assess" && state.assessMode === "none") {
    out.push(violation("assess_requires_mode", "assess task carries no assess mode"));
  }

  if (!closed && state.finishedAt !== null) {
    out.push(violation("finished_at_requires_closed", `phase ${state.phase} carries finishedAt`));
  }
  if (closed && state.finishedAt === null) {
    out.push(violation("closed_requires_finished_at", "closed task has no finishedAt"));
  }
  if (state.closure?.cause === "unknown") {
    out.push(violation("unknown_closure_cause_forbidden", "closure cause is unknown"));
  }
  if (!Number.isInteger(state.cycle) || state.cycle < 1) {
    out.push(violation("cycle_must_be_positive", "cycle is not a positive integer"));
  }
  if (!Number.isInteger(state.revision) || state.revision < 1) {
    out.push(violation("revision_must_be_positive", "revision is not a positive integer"));
  }
  return out;
}

/** Rules that need live members and references from the composed entity. */
export function checkTaskStateEntityInvariants(
  state: TaskStateEntityInvariantInput,
): TaskStateViolation[] {
  const out: TaskStateViolation[] = [];
  if (state.phase === "closed" && state.activity.length > 0) {
    out.push(violation("closed_forbids_live_activity", "closed task carries live activity"));
  }
  if (state.planGate === "approved_release_pending" && state.currentPlanId === null) {
    out.push(violation("approved_release_requires_plan_ref", "approved release has no plan ref"));
  }
  if (state.attention.includes("user_question") && state.pendingUserQuestionIds.length === 0) {
    out.push(violation("attention_ref_missing", "question attention has no question ref"));
  }
  if (state.attention.includes("deliverable_review") && state.deliverableReviewOwner === null) {
    out.push(violation("attention_ref_missing", "deliverable review has no review owner ref"));
  }
  if (
    state.attention.includes("recovery") &&
    state.pendingRuntimeInputEffectIds.length === 0 &&
    state.health === "healthy" &&
    state.codeTargetRecoveryRef === undefined
  ) {
    out.push(violation("attention_ref_missing", "recovery attention has no recovery ref"));
  }
  if (state.activity.includes("plan_validation") && state.activePlanValidationRoundId === null) {
    out.push(violation("activity_ref_missing", "plan validation activity has no ref"));
  }
  if (state.activity.includes("code_validation") && state.activeResultValidationRoundId === null) {
    out.push(violation("activity_ref_missing", "code validation activity has no ref"));
  }
  if (
    !isCanonical(attentionOrder, state.attention) ||
    !isCanonical(activityOrder, state.activity) ||
    !isCanonical(modeOrder, state.mode)
  ) {
    out.push(violation("array_not_canonical", "a set axis is not canonical"));
  }
  if (
    !isCanonicalIdList(state.pendingUserQuestionIds) ||
    !isCanonicalIdList(state.pendingRuntimeInputEffectIds)
  ) {
    out.push(violation("id_list_not_canonical", "a reference id list is not canonical"));
  }
  return out;
}

export function checkTaskStateInvariants(
  state: TaskStateEntityInvariantInput,
): TaskStateViolation[] {
  return [
    ...checkTaskStateStructuralInvariants(state),
    ...checkTaskStateEntityInvariants(state),
  ].sort((left, right) => left.code.localeCompare(right.code));
}

function addIssues(violations: readonly TaskStateViolation[], ctx: z.RefinementCtx): void {
  for (const item of violations) {
    ctx.addIssue({ code: "custom", message: `${item.code}: ${item.message}` });
  }
}

export function storedTaskStateMustBeValid(
  state: StoredTaskStateInvariantInput,
  ctx: z.RefinementCtx,
): void {
  addIssues(checkTaskStateStructuralInvariants(state), ctx);
}

export function taskStateEntityMustBeValid(
  state: TaskStateEntityInvariantInput,
  ctx: z.RefinementCtx,
): void {
  addIssues(checkTaskStateEntityInvariants(state), ctx);
}

export class TaskStateInvariantError extends Error {
  constructor(readonly violations: readonly TaskStateViolation[]) {
    super(violations.map((item) => item.code).join(", "));
    this.name = "TaskStateInvariantError";
  }
}

export function assertTaskStateValid(state: TaskStateEntityInvariantInput): void {
  const violations = checkTaskStateInvariants(state);
  if (violations.length > 0) throw new TaskStateInvariantError(violations);
}
