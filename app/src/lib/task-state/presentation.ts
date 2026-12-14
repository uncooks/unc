/**
 * Presentation mapping for the composite task state.
 *
 * Pure data → data. No React, no JSX, no CSS class names: this module decides
 * WHAT is shown and IN WHAT ORDER, and the component layer decides how it
 * looks. Keeping it here means the sidebar, dashboard, task header, link drawer
 * and any future surface cannot disagree about a task's status line.
 *
 * The dot's mark comes from what is happening to the task now — attention over
 * activity over pending modes — while the badge row renders every
 * attention/activity/mode member simultaneously in canonical order.
 */
import {
  type AbandonedClosureCause,
  type AssessMode,
  type ErrorClosureCause,
  type PlanGate,
  type SuccessClosureCause,
  type TaskOutcome,
} from "@/lib/task-state/axes";
import { markRank, type StatusMark } from "@/lib/status-tone";
import type { TaskEntity } from "@/lib/task-state/entity";
import {
  activityOrder,
  attentionOrder,
  modeOrder,
  type TaskActivity,
  type TaskAttention,
  type TaskMode,
} from "@/lib/task-state/sets";
import type { TaskState, TaskStateDeliverableReviewOwnerKind } from "@/lib/task-state/state";
import type { TaskDeliveryCode } from "@/server/db/schema";

/** The date-free subset needed by every phase/tone/badge presentation. */
export type TaskStatePresentationInput = Pick<
  TaskState,
  | "phase"
  | "outcome"
  | "closure"
  | "planGate"
  | "assessMode"
  | "attention"
  | "activity"
  | "mode"
  | "health"
> & { readonly pausedAt?: Date | null };

type TaskPresentationEntity = TaskEntity & { readonly pausedAt?: Date | null };
export type TaskPresentationInput = TaskStatePresentationInput | TaskPresentationEntity;

export interface TaskStatePresentationFacts {
  readonly codeTargetPushRefused?: boolean;
  /** Other and Collab tasks (`not_required`) use Result validation. */
  readonly deliveryCode?: TaskDeliveryCode;
}

/** `code_validation` names a Result pass; non-code tasks read it as such. */
function resultValidationLabel(label: string, facts: TaskStatePresentationFacts): string {
  return facts.deliveryCode === "not_required" ? label.replace(/^Code /, "Result ") : label;
}

function isTaskEntity(state: TaskPresentationInput): state is TaskPresentationEntity {
  return "agentWorking" in state;
}

function presentationFacts(
  state: TaskPresentationInput,
  facts: TaskStatePresentationFacts,
): TaskStatePresentationFacts {
  return isTaskEntity(state) ? state : facts;
}

function attentionMembers(state: TaskPresentationInput): readonly TaskAttention[] {
  if (!isTaskEntity(state)) return state.attention;
  const members: TaskAttention[] = [];
  if (state.openUserQuestion) members.push("user_question");
  if (state.findingDecisionNeeded) members.push("finding_decision");
  if (state.reviewTargetId !== null) members.push("deliverable_review");
  if (state.degraded || state.hasAmbiguousRuntimeInputEffect || state.codeTargetPushRefused)
    members.push("recovery");
  return members;
}

/** The entity facts the recorded `activity` derivation reads. */
export type TaskActivityFacts = Pick<
  TaskEntity,
  | "agentWorking"
  | "agentDreaming"
  | "planValidationRunning"
  | "codeValidationRunning"
  | "ciRunning"
  | "reviewChecksPending"
  | "ciReportDueBy"
  | "ciOutcomeHandoff"
>;

/**
 * The one derivation of entity-backed `activity` the snapshot state and the
 * stored presentation read record, and the dot and badges build on, so they
 * cannot disagree. Every member here carries its live reference: an owed Result
 * round has no round yet, so it stays off this set (see `activityMembers`).
 * Callers canonicalize the order.
 */
export function taskActivityFromFacts(facts: TaskActivityFacts): TaskActivity[] {
  const members: TaskActivity[] = [];
  if (facts.agentWorking) members.push("working");
  if (facts.agentDreaming) members.push("dreaming");
  if (facts.planValidationRunning) members.push("plan_validation");
  if (facts.codeValidationRunning) members.push("code_validation");
  // CI runs, the reviewed Result is not yet in front of CI or awaits its first
  // report, or a failed outcome is on its way to the coordinator.
  if (
    facts.ciRunning ||
    facts.reviewChecksPending ||
    ciReportDue(facts) ||
    facts.ciOutcomeHandoff !== null
  )
    members.push("ci");
  return members;
}

/**
 * The recorded activity plus a deferred solo Result round: the round is owed,
 * so validation is next, not the user. Only the dot and badges read it.
 */
function activityMembers(state: TaskPresentationInput): readonly TaskActivity[] {
  if (!isTaskEntity(state)) return state.activity;
  const members = taskActivityFromFacts(state);
  if (state.resultValidationOwed && !members.includes("code_validation"))
    members.push("code_validation");
  return members;
}

/**
 * The reviewed PR may still receive its first CI report: the dwell
 * `readReviewReadiness` holds the review notification for.
 */
function ciReportDue(facts: Pick<TaskEntity, "ciReportDueBy">): boolean {
  return facts.ciReportDueBy !== null && facts.ciReportDueBy.getTime() > Date.now();
}

/**
 * The instants at which this state's presentation changes with the clock
 * alone: the CI report dwell and a quota pause ending. Surfaces redraw then.
 */
export function taskStateClockDeadlines(state: TaskPresentationInput): readonly Date[] {
  if (!isTaskEntity(state)) return [];
  const deadlines: Date[] = [];
  if (state.ciReportDueBy !== null) deadlines.push(state.ciReportDueBy);
  if (state.quotaPausedUntil !== null) deadlines.push(state.quotaPausedUntil);
  return deadlines;
}

/** An agent of the task has input it has not started on (a pending spawn or turn). */
function agentInputPending(state: TaskPresentationInput): boolean {
  return isTaskEntity(state) && state.agentInputPending;
}

function modeMembers(state: TaskPresentationInput): readonly TaskMode[] {
  if (!isTaskEntity(state)) return state.mode;
  const members: TaskMode[] = [];
  if (state.quotaPausedUntil !== null && state.quotaPausedUntil.getTime() > Date.now()) {
    members.push("quota_paused");
  }
  if (state.followup) members.push("followup");
  return members;
}

// ---------------------------------------------------------------------------
// Mark
// ---------------------------------------------------------------------------

/**
 * The mark a closed task settles on. A closed task is read by its OUTCOME and
 * nothing else — a cancelled one draws no dot at all, so the done group goes
 * quiet instead of filling with marks for things nobody will act on again.
 *
 * `null` covers a structurally invalid `closed` row with no outcome; it draws
 * nothing rather than inventing a status for a state that should not exist.
 */
const OUTCOME_MARK = {
  success: "gray",
  abandoned: "none",
  error: "red",
} satisfies Record<TaskOutcome, StatusMark>;

/**
 * Health values that mean the task itself is broken.
 *
 * `degraded` is precisely "an agent errored without retry" — a crashed agent
 * makes its task red, and that must outrank the `recovery` attention the same
 * health raises, or a dead agent would read as a question waiting on the user.
 */
const BROKEN_HEALTH = ["degraded"] as const;

/**
 * The check that ends at a human. A plan validation always hands back to the
 * approval gate, so the user is next in line the moment it finishes — it keeps
 * the attention tone while it runs.
 */
const PLAN_CHECK = "plan_validation";

/**
 * Checks nobody is waiting on.
 *
 * A validator on a Result runs, and the coordinator runs behind it to fix what
 * it finds; the task advances either way without the user. That is what
 * `active` already means, so these are green. Amber is spent only once a check
 * produces something that needs a person — `finding_decision` pings,
 * `deliverable_review` goes solid.
 */
const MACHINE_CHECKS = ["code_validation", "ci"] as const;

/**
 * The one attention member that does NOT ping.
 *
 * A deliverable parked for review is waiting on you, but nothing is burning —
 * an agent finished and handed it over. `deliverable_review` is also raised the
 * moment the task parks, CI-agnostic, so pinging it would interrupt for a
 * decision whose checks may still be running. Solid amber says "your turn,
 * whenever" and lets the in-flight pulse show through until the checks settle.
 */
const NON_PINGING_ATTENTION = "deliverable_review";

/**
 * The task's dot.
 *
 * Colour means what is happening to the task RIGHT NOW, not which phase row it
 * durably sits in: `plan` covers everything from an unqueued draft to a plan
 * under validation to one awaiting your approval, and those want three
 * different marks. WHICH artifact the status is about is a separate axis —
 * `taskStateHollow` — so the tone never has to carry it.
 *
 * Precedence mostly follows `statusMarkEnum` order, with two deliberate
 * exceptions called out below. Six rules carry the weight:
 *
 * - **A broken task outranks its own attention.** `health: degraded` raises
 *   `recovery` itself, and a crashed agent is a fault to fix, not a question to
 *   answer. Without this branch a dead agent would render as a pending decision
 *   — and its own agent chip is already red, so two dots would disagree about
 *   one fact.
 * - **Attention outranks live work, but is not one urgency.** Three members
 *   ping; `deliverable_review` goes solid, and sits BELOW the in-flight checks
 *   and a working agent, so a parked deliverable still shows its CI running
 *   and turns solid only once the checks settle and no agent works on it.
 * - **`MACHINE_CHECKS` branch above `deliverable_review` although `green-pulse`
 *   ranks below `amber` in the enum.** This is the exception. Ordering by the
 *   enum instead would turn a Result solid amber the instant it parks and drop
 *   the "checks still running" reading the rule above exists to preserve.
 *   `markRank` still sorts by the enum, so a parked row with CI running sorts
 *   below a parked row without. On the entity `ci` also covers the gap before
 *   CI reports: a publication still running, a designated PR not yet at the
 *   submitted head, and the no-report dwell (`ciReportDueBy`).
 *   Likewise `code_validation` covers a solo Result whose round waits for the
 *   coordinator review dream (`resultValidationOwed`).
 * - **The plan check outranks dreaming; the machine checks tie with it.** A
 *   memory-review pass is background, and a running plan validation is the
 *   thing the task is actually waiting on. `code_validation`, `ci` and
 *   `dreaming` all land on `green-pulse` deliberately: all three mean the
 *   machine is busy and nothing is wanted, and the badge row separates them.
 * - **A working agent outranks `deliverable_review`.** A parked Result whose
 *   coordinator is working (woken with a passing report's minor findings, or
 *   booting into that turn) is not yet the user's turn. The dot shows the live
 *   work and goes solid amber once no agent is working. Dreaming alone does
 *   not hold it back: a memory pass is background work and does not change
 *   whose turn it is.
 * - **Pending agent input counts as work.** Input an agent has not started on
 *   yet (a settlement notice waiting on a spawn or a turn) holds
 *   `deliverable_review` back like a working agent and draws green, so the
 *   seconds between a handoff and the agent picking it up never read as the
 *   user's turn or as idle.
 */
export function taskStateMark(
  state: TaskPresentationInput,
  _facts: TaskStatePresentationFacts = {},
): StatusMark {
  if (state.phase === "closed") {
    return state.outcome === null ? "none" : OUTCOME_MARK[state.outcome];
  }
  if (state.pausedAt != null) return "green-pale";
  if (
    isTaskEntity(state)
      ? state.degraded
      : (BROKEN_HEALTH as readonly string[]).includes(state.health)
  )
    return "red";
  if (state.phase === "plan" && state.planGate === "awaiting_user") return "amber-ping";
  const attention = attentionMembers(state);
  const activity = activityMembers(state);
  const mode = modeMembers(state);
  if (attention.some((member) => member !== NON_PINGING_ATTENTION)) return "amber-ping";
  if (activity.includes(PLAN_CHECK)) return "amber-pulse";
  // Above `deliverable_review` on purpose: see the third rule above.
  if (MACHINE_CHECKS.some((member) => activity.includes(member))) return "green-pulse";
  // A working agent or pending input holds `deliverable_review` back: see the
  // fifth and sixth rules above.
  if (
    attention.includes(NON_PINGING_ATTENTION) &&
    !activity.includes("working") &&
    !agentInputPending(state)
  )
    return "amber";
  if (activity.includes("dreaming")) return "green-pulse";
  if (activity.includes("working")) return "green";
  // Provider retry remains visible while its reset deadline is pending.
  if (mode.includes("quota_paused")) {
    return "gray-pulse";
  }
  if (agentInputPending(state)) return "green";
  if (isTaskEntity(state) && state.agentSlotWaiting) return "gray-pulse";
  // `setup` is the one phase that means "never started" — nothing ever re-enters
  // it (`transitions.ts`), so a quiet setup row is a task that merely exists.
  // It draws nothing; a quiet row in any later phase is mid-flight, so it stays
  // pale green rather than claiming the task was never picked up. A quiet plan
  // draft is pale green too, and `taskStateHollow` rings it.
  return state.phase === "setup" ? "none" : "green-pale";
}

/**
 * Whether the dot is drawn hollow — a ring rather than a disc.
 *
 * The second axis, and the whole reason the tone no longer has to tell a plan
 * check from a code one. The mark says what is happening and how urgently;
 * hollow says WHICH ARTIFACT it is happening to. Hollow is the plan, filled is
 * the code, and the two are independent: any mark can be either.
 *
 * Nothing layers here. A mark still makes exactly one claim — hollow is not a
 * second status competing with it, only a statement about what that one claim
 * is about. That is what separates this from the ping-over-tone layering the
 * single-channel rule was written against.
 *
 * It reads the PHASE, not the activity. A plan validation renders hollow
 * because everything in `phase: plan` does, not because it is a plan-kind
 * check — one rule instead of a per-member table. The edge that follows: a
 * plan-kind validation still running after the phase has moved on renders
 * filled. It stays unambiguous (nothing else in a later phase is amber-pulse),
 * and keeping the rule one line is worth more than covering it.
 *
 * `closed` is never hollow. A finished task is read by its outcome, and which
 * artifact it last touched is no longer a live distinction.
 */
export function taskStateHollow(state: TaskPresentationInput): boolean {
  return state.pausedAt == null && state.phase === "plan";
}

/** A dot is a mark plus the axis that says what the mark is about. */
export interface TaskDot {
  mark: StatusMark;
  hollow: boolean;
}

/**
 * Everything a task's dot needs, decided together.
 *
 * Components take this rather than calling `taskStateMark` and deciding hollow
 * for themselves — the moment two surfaces derive the second axis separately
 * they can disagree about one task, which is the failure the single mapper
 * exists to prevent. `taskStateMark` stays exported for the callers that
 * compare or sort marks without drawing one.
 */
export function taskStateDot(
  state: TaskPresentationInput,
  facts: TaskStatePresentationFacts = {},
): TaskDot {
  return { mark: taskStateMark(state, facts), hollow: taskStateHollow(state) };
}

/**
 * What one goal child adds to its goal's dot. A child's questions, plan holds
 * and reviews go to the goalie, so a child never asks for the user: anything
 * the user must answer is on the goal itself. A child only reports work.
 */
function goalChildMark(child: TaskPresentationEntity): GoalChildSignal | null {
  if (child.phase === "closed") {
    // An archived failure is handled; success and abandon are finished work.
    return child.outcome === "error" && !child.errorArchived ? "red" : null;
  }
  if (child.pausedAt != null) return null;
  if (child.degraded) return "red";
  if (child.agentSlotWaiting && taskStateMark(child, child) === "gray-pulse") return "waiting_slot";
  // Started and open is live goal work, whatever it waits on: working,
  // validating, or idle until the goalie answers it.
  if (child.phase !== "setup") return "green";
  // Provider retry is pending.
  return taskStateMark(child, child) === "gray-pulse" ? "gray-pulse" : null;
}

/** What a goal's dot took from its children, named for its label. */
export const GOAL_CHILD_SIGNAL_LABELS = {
  red: "Child failed",
  green: "Children working",
  "gray-pulse": "Child waiting",
  waiting_slot: "Child waiting for agent slot",
} as const;
export type GoalChildSignal = keyof typeof GOAL_CHILD_SIGNAL_LABELS;

/**
 * A goal's dot, folding in its children while the goal executes.
 *
 * In `execute` the goalie is often idle between turns while its children run,
 * so its own mark alone reads pale green over live work. The dot is the most urgent
 * of the goal's own mark and each child's (`goalChildMark`), by `markRank`.
 * Every other phase keeps the goal's own dot. Hollow stays the goal's.
 * `childSignal` names the child mark that won, or null when the goal's own
 * mark stands.
 */
export function goalStateDot(
  goal: TaskPresentationEntity,
  children: readonly TaskPresentationEntity[],
): TaskDot & { childSignal: GoalChildSignal | null } {
  const own = taskStateDot(goal, goal);
  let childSignal: GoalChildSignal | null = null;
  if (goal.phase === "execute" && goal.pausedAt == null) {
    let mark = own.mark;
    for (const child of children) {
      const childMark = goalChildMark(child);
      const signalMark = childMark === "waiting_slot" ? "gray-pulse" : childMark;
      if (signalMark !== null && markRank(signalMark) > markRank(mark)) {
        mark = signalMark;
        childSignal = childMark;
      }
    }
    return { mark, hollow: own.hollow, childSignal };
  }
  return { ...own, childSignal };
}

// ---------------------------------------------------------------------------
// Labels
// ---------------------------------------------------------------------------

export const CODE_TARGET_PUSH_REFUSED_DETAIL =
  "PR branch moved externally — Archive this task, then send a follow-up to reopen it on the current PR head";

export const ATTENTION_LABELS = {
  user_question: "Question for you",
  finding_decision: "Finding decision",
  deliverable_review: "Review Result",
  recovery: "Recovery needed",
} satisfies Record<TaskAttention, string>;

export const ACTIVITY_LABELS = {
  working: "Working",
  dreaming: "Dreaming",
  plan_validation: "Plan validation",
  code_validation: "Code validation",
  ci: "CI",
} satisfies Record<TaskActivity, string>;

export const MODE_LABELS = {
  quota_paused: "Quota paused",
  followup: "Follow-up",
} satisfies Record<TaskMode, string>;

export const PLAN_GATE_LABELS = {
  none: "No plan gate",
  authoring: "Authoring plan",
  validating: "Validating plan",
  awaiting_user: "Awaiting approval",
  awaiting_goalie: "Awaiting goalie approval",
  approved_release_pending: "Approved, ready to release",
} satisfies Record<PlanGate, string>;

export const ASSESS_MODE_LABELS = {
  none: "No assessment",
  deliverable: "Result",
  dormant: "Dormant",
} satisfies Record<AssessMode, string>;

export const CLOSURE_CAUSE_LABELS = {
  success: {
    user: "Completed by user",
    agent: "Completed by agent",
    pr_merged: "PR merged",
    conversation: "Conversation concluded",
    goal: "Goal completed",
    periodic: "Scheduled run completed",
    other: "Completed",
    unknown: "Completed (cause unknown)",
  },
  abandoned: {
    user: "Cancelled by user",
    agent: "Cancelled by agent",
    pr_closed: "PR closed",
    goal_cascade: "Goal cascade",
    retention: "Retention sweep",
    other: "Cancelled",
    unknown: "Cancelled (cause unknown)",
  },
  error: {
    agent_exit: "Agent exit",
    plan_validation: "Plan validation failed",
    code_validation: "Code validation failed",
    runtime: "Runtime error",
    external: "External error",
    other: "Error",
    unknown: "Error (cause unknown)",
  },
} satisfies {
  success: Record<SuccessClosureCause, string>;
  abandoned: Record<AbandonedClosureCause, string>;
  error: Record<ErrorClosureCause, string>;
};

export function planGateLabel(gate: PlanGate): string {
  return PLAN_GATE_LABELS[gate];
}

/** The label for a closure, from the outcome-keyed cause tables. */
export function closureCauseLabel(closure: NonNullable<TaskState["closure"]>): string {
  switch (closure.outcome) {
    case "success":
      return CLOSURE_CAUSE_LABELS.success[closure.cause];
    case "abandoned":
      return CLOSURE_CAUSE_LABELS.abandoned[closure.cause];
    case "error":
      return CLOSURE_CAUSE_LABELS.error[closure.cause];
  }
}

// ---------------------------------------------------------------------------
// Badges
// ---------------------------------------------------------------------------

export type TaskStateBadgeGroup = "attention" | "activity" | "mode";

export interface TaskStateBadge {
  group: TaskStateBadgeGroup;
  /**
   * Stable identity for React keys and tests. Set members use their bare
   * member name; derived badges are namespaced (`plan_gate:…`,
   * `assess_mode:…`, `closure:…`, `activity:idle`, `activity:starting`).
   */
  key: string;
  label: string;
}

/** Placeholder shown when nothing is running. */
const ACTIVITY_IDLE_KEY = "activity:idle";

/** Placeholder shown when nothing runs yet but an agent has input to start on. */
const ACTIVITY_STARTING_KEY = "activity:starting";

/**
 * The full badge row, in canonical order: attention → activity → mode.
 *
 * Within each group, set members keep their vocabulary order. The mode group
 * additionally carries the derived badges the mockup shows in that slot:
 *
 * 1. the closure cause, for a closed task ("Runtime error");
 * 2. the plan gate, for a planning task;
 * 3. the assess mode, for an assessing task ("Result", "Dormant");
 * 4. then the remaining `mode` members.
 *
 * Two subsumptions keep the row free of redundant pills, matching the mockup:
 * `assessMode: dormant` + `mode: dormant` renders once as "Dormant".
 *
 * The activity group is never empty: when nothing is running it carries a
 * single placeholder — "Starting" while an agent has input it has not started
 * on, "Idle" for another live, non-dormant task, otherwise "Inactive". (The mockup's status bar omits the pill entirely on its failure
 * case, but its own axis panel reports `Activity: inactive`; the placeholder
 * rule is uniform here so no surface has to special-case a missing group.)
 */
export function taskStateBadges(
  state: TaskPresentationInput,
  facts: TaskStatePresentationFacts = {},
): TaskStateBadge[] {
  const badges: TaskStateBadge[] = [];
  const attention = attentionMembers(state);
  const activity = activityMembers(state);
  const mode = modeMembers(state);

  if (state.phase === "plan" && state.planGate === "awaiting_user") {
    badges.push({ group: "attention", key: "plan_approval", label: "Plan approval" });
  }

  for (const member of attentionOrder) {
    if (attention.includes(member)) {
      badges.push({
        group: "attention",
        key: member,
        label:
          member === "recovery" && presentationFacts(state, facts).codeTargetPushRefused
            ? CODE_TARGET_PUSH_REFUSED_DETAIL
            : ATTENTION_LABELS[member],
      });
    }
  }

  if (state.phase !== "closed" && state.pausedAt != null) {
    badges.push({ group: "activity", key: "paused", label: "Paused" });
  } else if (activity.length === 0 && agentInputPending(state)) {
    badges.push({ group: "activity", key: ACTIVITY_STARTING_KEY, label: "Starting" });
  } else if (activity.length === 0 && isTaskEntity(state) && state.agentSlotWaiting) {
    badges.push({ group: "activity", key: "waiting_slot", label: "Waiting for agent slot" });
  } else if (activity.length === 0) {
    const idle = state.phase !== "closed" && state.assessMode !== "dormant";
    badges.push({ group: "activity", key: ACTIVITY_IDLE_KEY, label: idle ? "Idle" : "Inactive" });
  } else {
    for (const member of activityOrder) {
      if (activity.includes(member)) {
        badges.push({
          group: "activity",
          key: member,
          label:
            member === "code_validation"
              ? resultValidationLabel(ACTIVITY_LABELS[member], facts)
              : ACTIVITY_LABELS[member],
        });
      }
    }
  }

  if (state.phase === "closed" && state.closure !== null) {
    badges.push({
      group: "mode",
      key: `closure:${state.closure.cause}`,
      label:
        state.closure.cause === "code_validation"
          ? resultValidationLabel(closureCauseLabel(state.closure), facts)
          : closureCauseLabel(state.closure),
    });
  }
  if (state.planGate !== "none") {
    badges.push({
      group: "mode",
      key: `plan_gate:${state.planGate}`,
      label: planGateLabel(state.planGate),
    });
  }
  if (state.assessMode !== "none") {
    badges.push({
      group: "mode",
      key: `assess_mode:${state.assessMode}`,
      label: ASSESS_MODE_LABELS[state.assessMode],
    });
  }
  for (const member of modeOrder) {
    if (mode.includes(member)) {
      badges.push({ group: "mode", key: member, label: MODE_LABELS[member] });
    }
  }

  return badges;
}

/**
 * One compact sentence for fixed-height rows. It preserves the canonical badge
 * order without forcing pill geometry into a 36px navigation item.
 */
export function taskStateCompactLabel(
  state: TaskPresentationInput,
  facts: TaskStatePresentationFacts = {},
): string {
  if (state.phase !== "closed" && state.pausedAt != null) return "Paused";
  const headline = state.outcome === null ? state.phase : `${state.phase} · ${state.outcome}`;
  const badges = taskStateBadges(state, facts).map((badge) => badge.label);
  return [headline, ...badges].join(" · ");
}

// ---------------------------------------------------------------------------
// Revision line
// ---------------------------------------------------------------------------

/**
 * How each kind of deliverable review owner is written in the revision line.
 *
 * A `code_validation` owner renders exactly like any other validation ref, so
 * the same row reads the same way wherever it appears. A PR artifact id already
 * carries its own noun (`pr-123`), so it is shown bare rather than as
 * "artifact #pr-123" — the same choice the input-effect arm makes with a ULID.
 *
 * `satisfies Record<TaskStateDeliverableReviewOwnerKind, …>` so a third owner
 * kind cannot land without deciding how the user sees it.
 */
const DELIVERABLE_REVIEW_OWNER_REF = {
  code_validation: (id: string) => `validation #${id}`,
  pr_artifact: (id: string) => id,
  result_attempt: (id: string) => `Result attempt #${id}`,
} satisfies Record<TaskStateDeliverableReviewOwnerKind, (id: string) => string>;

/**
 * The `revision N · <ref>` line shown beside the status bar.
 *
 * Exactly one exact-owner reference is shown — the most specific one — so the
 * user can see which row an action would act on without the line turning into a
 * list. Precedence: **deliverable review owner**, then validation, then
 * question, then input effect. A state with no exact refs renders `revision N`
 * alone.
 *
 * **The review owner comes first because the line must name the row an action
 * would act on.** A non-null `deliverableReviewOwner` is precisely the row
 * `accept_deliverable`/`reject_deliverable` are bound to, and it is the decision
 * the task is waiting on.
 *
 * **`currentPlanId` is not a ref at all**, though it used to be one, ranked just
 * under the review owner. It stays set long after planning ends and nothing
 * clears it, so on a closed task — where no review owner is left to outrank it —
 * every finished task advertised the plan it was built from: a 64-character id
 * naming a row no action can act on. Every other arm here is a LIVE owner that
 * goes away when its work does; the plan was the one that never did.
 *
 * It also renders the exact ARM: a `pr_artifact` owner never reads as a
 * validation, so the line cannot suggest the wrong half of a review the DTO
 * would refuse.
 */
export function taskStateRevisionLine(state: TaskState): string {
  const base = `revision ${String(state.revision)}`;
  const reviewOwner = state.deliverableReviewOwner;
  if (reviewOwner !== null) {
    return `${base} · ${DELIVERABLE_REVIEW_OWNER_REF[reviewOwner.kind](reviewOwner.id)}`;
  }
  const validationId = state.activePlanValidationRoundId ?? state.activeResultValidationRoundId;
  if (validationId !== null) return `${base} · validation #${validationId}`;
  const questionId = state.pendingUserQuestionIds[0];
  if (questionId !== undefined) return `${base} · question #${questionId}`;
  const effectId = state.pendingRuntimeInputEffectIds[0];
  if (effectId !== undefined) return `${base} · event ${effectId}`;
  return base;
}
