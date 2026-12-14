/**
 * The shared catalog of legal composite task-state snapshots.
 *
 * One list, two consumers: the React presentation primitives under
 * `@/components/task-state/**` and the gated fixture page that renders them.
 * The test-only builders in `app/tests/lib/task-state/fixtures/state.ts` cannot
 * be imported from `src/`, so every case is authored here as a full literal —
 * those builders are the authoring REFERENCE, not a dependency.
 *
 * **This module is compiled into the production server bundle** (the App Router
 * fixture page imports it, and the route's request-time gate — not tree shaking
 * — is what keeps it unreachable). So it stays pure data plus types, with no
 * import outside `@/lib/task-state/*` and no runtime value import at all: the
 * two type imports below are `import type` and erase completely.
 *
 * `app/tests/components/task-state-gallery-cases.test.ts` parses every case and
 * runs the stored and entity refinements. Presentation-only facts sit beside the state because those labels
 * come from relational fields.
 */

import type { TaskState, TaskStateContext } from "@/lib/task-state/state";
import type { TaskStatePresentationFacts } from "@/lib/task-state/presentation";

export interface TaskStateGalleryCase {
  /** Stable slug. Also the gallery's render key and the fixture page's anchor. */
  id: string;
  /** Short human title for the card header. */
  title: string;
  /** One sentence on what the case is meant to exercise. */
  description: string;
  state: TaskState;
  /** The task configuration used by policy examples. */
  context: TaskStateContext;
  /** Additional presentation facts. */
  presentationFacts?: TaskStatePresentationFacts;
}

// ---------------------------------------------------------------------------
// Local skeletons — the literal equivalents of the test builders
// ---------------------------------------------------------------------------

/** One fixed clock for the whole catalog, so nothing renders a moving target. */
const FIXED_NOW = new Date("2026-01-01T00:00:00.000Z");

/** A quiet, structurally valid `setup` snapshot. Modelled on `baseState()`. */
function base(overrides: Partial<TaskState>): TaskState {
  return {
    pausedAt: null,
    pausedBy: null,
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
    transitionId: "01JBQ8T2H3K4M5N6P7Q8R9S0TV",
    currentPlanId: null,
    activePlanValidationRoundId: null,
    activeResultValidationRoundId: null,
    deliverableReviewOwner: null,
    pendingUserQuestionIds: [],
    pendingRuntimeInputEffectIds: [],
    health: "healthy",
    phaseChangedAt: FIXED_NOW,
    finishedAt: null,
    ...overrides,
  };
}

/** A UI-origin regular task that requires code delivery. */
const CODE_TASK: TaskStateContext = {
  kind: "regular",
  deliveryCode: "required",
  origin: "ui",
};

/** A channel-origin task that does not require code delivery. */
const CHANNEL_TASK: TaskStateContext = {
  kind: "regular",
  deliveryCode: "not_required",
  origin: "channel",
};

/** A legal `pr_artifact` id with 100 unbroken characters. */
export const GALLERY_LONG_PR_ARTIFACT_ID =
  "pr-artifact-monorepo-platform-control-plane-task-state-presentation-primitives-rollout-0000042198x27";

// ---------------------------------------------------------------------------
// The catalog
// ---------------------------------------------------------------------------

/**
 * Every legal snapshot the gallery renders, in render order.
 *
 * Between them the cases cover every `TaskAttention`, `TaskActivity`,
 * `TaskMode` member and every `TaskStateTone` value — asserted in the test, not
 * eyeballed here.
 */
export const TASK_STATE_GALLERY_CASES: readonly TaskStateGalleryCase[] = [
  {
    id: "plan_approval",
    title: "Plan approval",
    description: "A validated plan waiting on the user's decision.",
    state: base({
      revision: 18,
      phase: "plan",
      planGate: "awaiting_user",
      currentPlanId: "42",
      transitionId: "01JBQ8T2H3K4M5N6P7Q8R9S0T0",
    }),
    context: CODE_TASK,
  },
  {
    id: "user_question",
    title: "Question for you",
    description:
      "An executing task that asked the user something and kept working. `pendingUserQuestionIds` and the open question todos are a two-way set equality, so both sides name `todo-7`.",
    state: base({
      revision: 31,
      phase: "execute",
      attention: ["user_question"],
      activity: ["working"],
      pendingUserQuestionIds: ["todo-7"],
      transitionId: "01JBQ8T2H3K4M5N6P7Q8R9S0T2",
    }),
    context: CODE_TASK,
  },
  {
    id: "finding_decision",
    title: "Finding decision",
    description: "A validation finding needs a user decision before work can continue.",
    state: base({
      revision: 32,
      phase: "execute",
      attention: ["finding_decision"],
      transitionId: "01JBQ8T2H3K4M5N6P7Q8R9S0TF",
    }),
    context: CODE_TASK,
  },
  {
    id: "deliverable_review_pr",
    title: "Review Result: PR artifact",
    description:
      "A finished Result parked for review, where the row under review is a PR artifact.",
    state: base({
      revision: 52,
      phase: "assess",
      assessMode: "deliverable",
      attention: ["deliverable_review"],
      deliverableReviewOwner: { kind: "pr_artifact", id: "pr-4821" },
      transitionId: "01JBQ8T2H3K4M5N6P7Q8R9S0T3",
    }),
    context: CODE_TASK,
  },
  {
    id: "deliverable_review_validation",
    title: "Review Result: code validation",
    description:
      "The other arm of the polymorphic review owner: the row under review is a completed code validation. Nothing is running — a verdict under review is not a validation in flight, so `activeResultValidationRoundId` stays null.",
    state: base({
      revision: 47,
      phase: "assess",
      assessMode: "deliverable",
      attention: ["deliverable_review"],
      deliverableReviewOwner: { kind: "code_validation", id: "val-code-31" },
      transitionId: "01JBQ8T2H3K4M5N6P7Q8R9S0T4",
    }),
    context: CODE_TASK,
  },
  {
    id: "review_dreaming_ci",
    title: "Review + dreaming + CI",
    description:
      "Attention and activity are independent: the label names the pending review, agent dreaming and running CI together.",
    state: base({
      revision: 63,
      phase: "assess",
      assessMode: "deliverable",
      attention: ["deliverable_review"],
      activity: ["dreaming", "ci"],
      deliverableReviewOwner: { kind: "code_validation", id: "val-code-88" },
      transitionId: "01JBQ8T2H3K4M5N6P7Q8R9S0T5",
    }),
    context: CODE_TASK,
  },
  {
    id: "dreaming",
    title: "Dreaming",
    description:
      "An agent processing its memory-review prompt with nothing asked of the user. The only case that renders the `green-pulse` mark: dreaming outranks a check running beside it, so it needs a case where no attention member masks it.",
    state: base({
      revision: 44,
      phase: "execute",
      activity: ["dreaming"],
      transitionId: "01JBQ8T2H3K4M5N6P7Q8R9S0TG",
    }),
    context: CODE_TASK,
  },
  {
    id: "plan_validation_running",
    title: "Plan validation in flight",
    description:
      "A validator judging the plan. The only case that renders the `amber-pulse` mark — the plan check is the one check that hands straight back to the approval gate, so it keeps the attention tone, and every other case carrying it also carries an attention member, which replaces it. Hollow, like everything in `phase: plan`.",
    state: base({
      revision: 17,
      phase: "plan",
      planGate: "validating",
      currentPlanId: "42",
      activity: ["plan_validation"],
      activePlanValidationRoundId: "val-plan-17",
      transitionId: "01JBQ8T2H3K4M5N6P7Q8R9S0TZ",
    }),
    context: CODE_TASK,
  },
  {
    id: "code_validation_running",
    title: "Code review in flight",
    description:
      "A validator judging the deliverable while nothing is asked of the user. Green, not amber: the coordinator runs behind it to fix what it finds and the task advances without the user, which is what `active` already means.",
    state: base({
      revision: 52,
      phase: "assess",
      assessMode: "deliverable",
      activity: ["code_validation"],
      activeResultValidationRoundId: "val-code-52",
      transitionId: "01JBQ8T2H3K4M5N6P7Q8R9S0TH",
    }),
    context: CODE_TASK,
  },
  {
    id: "dormant_conversation",
    title: "Dormant conversation",
    description:
      "A conversational task parked between messages. The compact label names the dormant state once.",
    state: base({
      revision: 9,
      cycle: 3,
      phase: "assess",
      assessMode: "dormant",
      transitionId: "01JBQ8T2H3K4M5N6P7Q8R9S0T6",
    }),
    context: CHANNEL_TASK,
  },
  {
    id: "quota_paused",
    title: "Quota paused",
    description:
      "An executing task whose live agent is quota-blocked: the agent is present but not working, so the activity group falls back to its placeholder.",
    state: base({
      revision: 12,
      phase: "execute",
      mode: ["quota_paused"],
      transitionId: "01JBQ8T2H3K4M5N6P7Q8R9S0T8",
    }),
    context: CODE_TASK,
    presentationFacts: {},
  },
  {
    id: "followup",
    title: "Follow-up cycle",
    description: "A second cycle opened as a follow-up on a task that already succeeded once.",
    state: base({
      revision: 5,
      cycle: 2,
      phase: "execute",
      activity: ["working"],
      mode: ["followup"],
      transitionId: "01JBQ8T2H3K4M5N6P7Q8R9S0T9",
    }),
    context: CODE_TASK,
  },
  {
    id: "closed_success",
    title: "Closed — success",
    description:
      "A task closed by its PR merging. A closed task carries `finishedAt`, an outcome-matching closure, and an EMPTY activity set (`closed_forbids_live_activity`).",
    state: base({
      revision: 27,
      phase: "closed",
      outcome: "success",
      closure: { outcome: "success", cause: "pr_merged" },
      finishedAt: FIXED_NOW,
      transitionId: "01JBQ8T2H3K4M5N6P7Q8R9S0TA",
    }),
    context: CODE_TASK,
  },
  {
    id: "closed_abandoned",
    title: "Closed — abandoned",
    description:
      "Cancelled by the user while still planning. Abandonment is neutral, not red: colour tracks the durable outcome, and an abandoned task is not a failure.",
    state: base({
      revision: 6,
      phase: "closed",
      outcome: "abandoned",
      closure: { outcome: "abandoned", cause: "user" },
      finishedAt: FIXED_NOW,
      transitionId: "01JBQ8T2H3K4M5N6P7Q8R9S0TB",
    }),
    context: CODE_TASK,
  },
  {
    id: "closed_error_recovery",
    title: "Closed — error, recovery owed",
    description:
      "A runtime failure that left an AMBIGUOUS input effect behind: the one effect status only a human can settle, which is why `attention: recovery` survives the close (`ambiguous_effect_without_recovery`).",
    state: base({
      revision: 22,
      cycle: 2,
      phase: "closed",
      outcome: "error",
      closure: { outcome: "error", cause: "runtime" },
      attention: ["recovery"],
      pendingRuntimeInputEffectIds: ["01JBQ8T2H3K4M5N6P7Q8R9S0TW"],
      finishedAt: FIXED_NOW,
      transitionId: "01JBQ8T2H3K4M5N6P7Q8R9S0TC",
    }),
    context: CODE_TASK,
  },
  {
    id: "multi_badge",
    title: "Everything at once",
    description:
      "The densest legal row combines every attention and activity member with quota and follow-up facts.",
    state: base({
      revision: 71,
      cycle: 2,
      phase: "assess",
      assessMode: "deliverable",
      attention: ["user_question", "deliverable_review", "recovery"],
      activity: ["working", "dreaming", "plan_validation", "code_validation", "ci"],
      mode: ["quota_paused", "followup"],
      activePlanValidationRoundId: "val-plan-9",
      activeResultValidationRoundId: "val-code-9",
      deliverableReviewOwner: { kind: "pr_artifact", id: "pr-5150" },
      pendingUserQuestionIds: ["todo-201", "todo-202"],
      pendingRuntimeInputEffectIds: ["01JBQ8T2H3K4M5N6P7Q8R9S0TX"],
      transitionId: "01JBQ8T2H3K4M5N6P7Q8R9S0TD",
    }),
    context: CODE_TASK,
  },
  {
    id: "long_labels",
    title: "Long unbroken reference",
    description:
      "A review owner whose id is 100 unbroken characters. The compact label names the review state without showing the owner id.",
    state: base({
      revision: 108,
      phase: "assess",
      assessMode: "deliverable",
      attention: ["deliverable_review"],
      deliverableReviewOwner: { kind: "pr_artifact", id: GALLERY_LONG_PR_ARTIFACT_ID },
      transitionId: "01JBQ8T2H3K4M5N6P7Q8R9S0TE",
    }),
    context: CODE_TASK,
  },
];

/** The gallery's render order, for callers that only need the ids. */
export const TASK_STATE_GALLERY_CASE_IDS: readonly string[] = TASK_STATE_GALLERY_CASES.map(
  (c) => c.id,
);
