/**
 * Shared builders for the `@/lib/task-state` suites.
 *
 * Not a `.test.ts` file, so vitest does not collect it as a suite.
 */
import {
  ACTION_OWNER_REQUIREMENT,
  ACTION_OWNER_SOURCE_BINDING,
  type AvailableAction,
  type taskStateCardProjectionSchema,
  type TaskActionKind,
  type TaskActionOwnerKind,
  type TaskActionOwnerRefs,
} from "@/lib/task-state/dto";
import type { z } from "zod";
import type { TaskState } from "@/lib/task-state/state";
import { must } from "../../../helpers/assert";

/** A valid ULID (26 Crockford base32 chars) for `transitionId`. */
export const TRANSITION_ULID = "01JBQ8T2H3K4M5N6P7Q8R9S0TV";
/** A second valid ULID, used where an effect id is rendered. */
export const EFFECT_ULID = "01JBQ8T2H3K4M5N6P7Q8R9S0TW";

export function actionOwnerKinds(kind: TaskActionKind): readonly TaskActionOwnerKind[] {
  return ACTION_OWNER_SOURCE_BINDING[ACTION_OWNER_REQUIREMENT[kind].source].ownerKinds;
}

export function projectTaskStateToCard(
  state: TaskState,
): z.output<typeof taskStateCardProjectionSchema> {
  return {
    revision: state.revision,
    cycle: state.cycle,
    phase: state.phase,
    outcome: state.outcome,
    closure: state.closure,
    planGate: state.planGate,
    assessMode: state.assessMode,
    attention: state.attention,
    activity: state.activity,
    mode: state.mode,
    health: state.health,
    paused: state.pausedAt !== null,
    pausedBy: state.pausedBy,
  };
}

export const FIXED_NOW = new Date("2026-01-01T00:00:00.000Z");

/** A structurally valid, fully quiet `setup` snapshot. */
export function baseState(overrides: Partial<TaskState> = {}): TaskState {
  return {
    revision: 1,
    cycle: 1,
    phase: "setup",
    outcome: null,
    closure: null,
    planGate: "none",
    assessMode: "none",
    attention: [],
    activity: [],
    mode: [],
    transitionId: TRANSITION_ULID,
    currentPlanId: null,
    activePlanValidationRoundId: null,
    activeResultValidationRoundId: null,
    deliverableReviewOwner: null,
    pendingUserQuestionIds: [],
    pendingRuntimeInputEffectIds: [],
    health: "healthy",
    phaseChangedAt: FIXED_NOW,
    finishedAt: null,
    pausedAt: null,
    pausedBy: null,
    ...overrides,
  };
}

/** A `plan` snapshot; defaults to the `authoring` gate. */
export function planState(overrides: Partial<TaskState> = {}): TaskState {
  return baseState({ phase: "plan", planGate: "authoring", ...overrides });
}

/** An `execute` snapshot. */
export function executeState(overrides: Partial<TaskState> = {}): TaskState {
  return baseState({ phase: "execute", ...overrides });
}

/** An `assess` snapshot; defaults to the `deliverable` mode. */
export function assessState(overrides: Partial<TaskState> = {}): TaskState {
  return baseState({ phase: "assess", assessMode: "deliverable", ...overrides });
}

/** A `closed` snapshot; defaults to a user-completed success out of `execute`. */
export function closedState(overrides: Partial<TaskState> = {}): TaskState {
  return baseState({
    phase: "closed",
    outcome: "success",
    closure: { outcome: "success", cause: "user" },
    finishedAt: FIXED_NOW,
    ...overrides,
  });
}

/**
 * Mockup case 1 — the task whose plan is waiting for a user decision.
 *
 * The mockup's own notice reads "Plan validation passed. The task is waiting
 * for a user decision and remains queued", so the truthful modelling is the
 * `awaiting_user` gate with a PENDING plan. `approved_release_pending` is the
 * mutually exclusive state — it asserts the user has already decided — and
 * `plan_approval_without_pending_plan` plus
 * `approved_release_without_approved_plan` cannot both be satisfied at once.
 */
export function planApprovalState(overrides: Partial<TaskState> = {}): TaskState {
  return planState({
    revision: 18,
    planGate: "awaiting_user",
    currentPlanId: "42",
    attention: [],
    mode: [],
    ...overrides,
  });
}

/**
 * The genuinely-approved counterpart of `planApprovalState`: the user has
 * decided, so the plan is `approved`, nothing needs the user's attention, and
 * the task is only waiting for a queue slot. This is the state the "Approved
 * queued" subsumption in `presentation.ts` is about.
 */
export function approvedQueuedState(overrides: Partial<TaskState> = {}): TaskState {
  return planState({
    revision: 18,
    planGate: "approved_release_pending",
    currentPlanId: "42",
    attention: [],
    mode: [],
    ...overrides,
  });
}

// ---------------------------------------------------------------------------
// Owner-bound action fixtures
// ---------------------------------------------------------------------------

/**
 * A state whose exact-ref half names EVERY owner at once, so a legal,
 * correctly-bound action can be built for any action kind against one snapshot.
 *
 * Both id arrays carry two members on purpose: a one-member array cannot tell
 * "the schema checks membership" apart from "the schema checks the first
 * element".
 *
 * The review owner is a `pr_artifact` here, which is what makes the wrong-arm
 * probes meaningful: {@link boundOwnerState} ALSO carries a genuine
 * `activeResultValidationRoundId` ({@link BOUND_LIVE_CODE_VALIDATION_ID}), so an action
 * declaring `ownerKind: "validation"` can name a real, live, category-correct id
 * that is simply not the row under review.
 */
export const BOUND_OWNER_REFS = {
  currentPlanId: "plan-1",
  activePlanValidationRoundId: "val-plan-1",
  deliverableReviewOwner: { kind: "pr_artifact", id: "pr-artifact-1" },
  pendingUserQuestionIds: ["todo-1", "todo-2"],
  pendingRuntimeInputEffectIds: ["eff-1", "eff-2"],
} satisfies TaskActionOwnerRefs;

/**
 * The code validation the bound state has RUNNING. Deliberately not the
 * deliverable review owner: `activeResultValidationRoundId` answers "what is running",
 * `deliverableReviewOwner` answers "what is being reviewed", and no action binds
 * to the former.
 */
export const BOUND_LIVE_CODE_VALIDATION_ID = "val-code-1";

/** The review owner for the mirror probe: a code validation under review. */
export const BOUND_CODE_REVIEW_OWNER = {
  kind: "code_validation",
  id: "val-code-review-1",
} as const satisfies NonNullable<TaskActionOwnerRefs["deliverableReviewOwner"]>;

/** A well-formed id that is deliberately not any owner {@link BOUND_OWNER_REFS} names. */
export const FOREIGN_OWNER_ID = "not-an-owner-of-this-state";

/** The snapshot {@link BOUND_OWNER_REFS} belongs to. */
export function boundOwnerState(overrides: Partial<TaskState> = {}): TaskState {
  return executeState({
    ...BOUND_OWNER_REFS,
    activeResultValidationRoundId: BOUND_LIVE_CODE_VALIDATION_ID,
    ...overrides,
  });
}

/**
 * The owner `kind` must target when acting on {@link boundOwnerState} — the
 * CATEGORY and the exact id together, resolved through
 * `ACTION_OWNER_SOURCE_BINDING` rather than hard-coded.
 *
 * Resolving both from the state is the point: the fixture cannot name an arm the
 * state does not offer, so a deliverable action built here targets whatever
 * `deliverableReviewOwner` actually is.
 */
export function boundOwner(kind: TaskActionKind): {
  ownerKind: TaskActionOwnerKind;
  ownerId: string | null;
} {
  const binding = ACTION_OWNER_SOURCE_BINDING[ACTION_OWNER_REQUIREMENT[kind].source];
  if (binding.ownerId === "forbidden") {
    return {
      ownerKind: must(actionOwnerKinds(kind)[0], `${kind} names an owner category`),
      ownerId: null,
    };
  }
  // `enclosing_task` is the only source that resolves nothing, and it forbids an
  // id — so by here every remaining source binds to a real ref.
  const resolve = must(binding.resolve, `${kind} binds to a state ref`);
  const owner = must(resolve(BOUND_OWNER_REFS)[0], `${kind} has a bindable owner on the fixture`);
  return { ownerKind: owner.ownerKind, ownerId: owner.ownerId };
}

/**
 * A legal action for `kind` against {@link boundOwnerState} — its owner category
 * AND its exact id are derived from the table. Overrides are applied last, which
 * is how the rejection probes build illegal ones on purpose.
 */
export function boundAction(overrides: Partial<AvailableAction> = {}): AvailableAction {
  const kind = overrides.kind ?? "approve_plan";
  return { kind, expectedRevision: 1, ...boundOwner(kind), ...overrides };
}
