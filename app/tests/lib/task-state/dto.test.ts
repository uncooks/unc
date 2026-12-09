/**
 * The task-state DTO, the card projection, and revision ordering.
 *
 * Three properties are load-bearing and each has its own block below:
 * every action is bound to the DTO's revision (proof the DTO came from one
 * read); the card projection carries no exact owner ref and no date; and an
 * older or equal-revision payload can never regress rendered state.
 */
import { describe, expect, it } from "vitest";
import type { JsonValue } from "@/lib/json-value";
import {
  ACTION_OWNER_REQUIREMENT,
  ACTION_OWNER_SOURCE_BINDING,
  DELIVERABLE_REVIEW_OWNER_ACTION_KIND,
  TASK_STATE_ACTION_OWNER_BINDING_MESSAGE,
  TASK_STATE_ACTION_OWNER_MESSAGE,
  TASK_STATE_ACTION_REVISION_MESSAGE,
  TASK_STATE_CARD_FIELDS,
  TASK_STATE_REVISION_SKEW_MESSAGE,
  TaskStateActionRevisionError,
  actionOwnerIdRule,
  actionOwnerKinds,
  applyTaskStateEnvelope,
  assertActionsBoundToRevision,
  availableActionSchema,
  projectTaskStateToCard,
  taskActionKindEnum,
  taskActionOwnerKindEnum,
  taskActionOwnerSourceEnum,
  taskStateCardProjectionSchema,
  taskStateDtoSchema,
  taskViewsStateEnvelopeSchema,
  type AvailableAction,
  type TaskActionKind,
  type TaskActionOwnerKind,
  type TaskStateDto,
} from "@/lib/task-state/dto";
import { trpcTaskStateSchema } from "@/lib/task-state/external";
import { toTaskPresentation } from "@/lib/task-state/presentation-dto";
import {
  checkTaskStateInvariants,
  checkTaskStateStructuralInvariants,
} from "@/lib/task-state/invariants";
import {
  TASK_STATE_OUTCOME_AGREEMENT_MESSAGE,
  outcomeMustAgreeWithClosure,
  taskStateBaseSchema,
  taskStateJsonBaseSchema,
  taskStateJsonSchema,
  taskStateSchema,
  type TaskState,
} from "@/lib/task-state/state";
import { deriveTaskAvailableActions } from "@/lib/task-state/action-policy";
import { assessModeEnum } from "@/lib/task-state/axes";
import { must } from "../../helpers/assert";
import {
  assessState,
  baseState,
  BOUND_CODE_REVIEW_OWNER,
  BOUND_LIVE_CODE_VALIDATION_ID,
  BOUND_OWNER_REFS,
  boundAction,
  boundOwnerState,
  closedState,
  executeState,
  FOREIGN_OWNER_ID,
  planState,
  TRANSITION_ULID,
} from "./fixtures/state";

function dtoFrom(state: TaskState, actions: AvailableAction[] = []): TaskStateDto {
  return { ...state, availableActions: actions };
}

/**
 * A legal action for `kind` against {@link boundOwnerState} — its owner category
 * AND its exact id are DERIVED from `ACTION_OWNER_REQUIREMENT`, so a fixture
 * cannot be one the schema would now refuse. Shared with `external.test.ts`, so
 * the per-surface probes there use the same construction.
 */
const action = boundAction;
/** The snapshot every owner-bound action in this file binds to. */
const boundState = boundOwnerState;

/** An owner category this action kind must NOT accept. */
function foreignOwnerKind(kind: TaskActionKind): TaskActionOwnerKind {
  const allowed = actionOwnerKinds(kind);
  return must(
    taskActionOwnerKindEnum.find((candidate) => !allowed.includes(candidate)),
    `every action kind leaves at least one owner category illegal (${kind})`,
  );
}

/** The two actions whose owner row is polymorphic — a code validation or a PR artifact. */
const DELIVERABLE_KINDS = ["accept_deliverable", "reject_deliverable"] as const;

/** Action kinds that name an exact row, and therefore have an id to misdirect. */
const ROW_SCOPED_KINDS = taskActionKindEnum.filter((k) => actionOwnerIdRule(k) === "required");
/** Action kinds whose owner is the enclosing task itself. */
const TASK_SCOPED_KINDS = taskActionKindEnum.filter((k) => actionOwnerIdRule(k) === "forbidden");

const CANONICAL_STATES = [
  ["setup", baseState()],
  ["plan", planState({ currentPlanId: "plan-1" })],
  ["execute", executeState({ activity: ["working"] })],
  [
    "assess",
    assessState({
      attention: ["deliverable_review"],
      deliverableReviewOwner: { kind: "pr_artifact", id: "pr-1" },
    }),
  ],
  ["closed", closedState()],
] as const satisfies readonly (readonly [string, TaskState])[];

describe("action vocabulary", () => {
  it("freezes the action kinds", () => {
    expect(taskActionKindEnum).toEqual([
      "approve_plan",
      "reject_plan",
      "request_replanning",
      "request_followup_planning",
      "resubmit_plan",
      "release_approved_plan",
      "answer_question",
      "dismiss_question",
      "start_task",
      "stop_task",
      "close_conversation",
      "accept_deliverable",
      "approve_deliverable",
      "reject_deliverable",
      "retry_error",
      "follow_up",
      "abandon",
      "archive_failure",
      "duplicate_as_new",
      "resend_input_effect",
      "accept_input_effect_as_delivered",
      "discard_input_effect",
    ]);
  });

  it("freezes the owner kinds", () => {
    expect(taskActionOwnerKindEnum).toEqual([
      "plan",
      "validation",
      "artifact",
      "result",
      "todo",
      "effect",
      "agent",
      "task",
    ]);
  });

  it.each(taskActionKindEnum)("%s parses as an action", (kind) => {
    expect(availableActionSchema.parse(action({ kind })).kind).toBe(kind);
  });

  it("allows a null owner for task-scoped actions", () => {
    expect(
      availableActionSchema.parse(action({ kind: "abandon", ownerKind: "task", ownerId: null }))
        .ownerId,
    ).toBeNull();
  });

  it("refuses a null owner CATEGORY outright — every action names what it acts on", () => {
    expect(availableActionSchema.safeParse({ ...action(), ownerKind: null }).success).toBe(false);
  });

  it("is strict", () => {
    expect(availableActionSchema.safeParse({ ...action(), label: "Approve" }).success).toBe(false);
  });

  it("rejects a zero expectedRevision", () => {
    expect(availableActionSchema.safeParse(action({ expectedRevision: 0 })).success).toBe(false);
  });

  it("rejects an unknown action kind", () => {
    expect(availableActionSchema.safeParse({ ...action(), kind: "approve" }).success).toBe(false);
  });
});

describe("ACTION_OWNER_REQUIREMENT", () => {
  it("decides an owner for every action kind, and invents none", () => {
    expect(Object.keys(ACTION_OWNER_REQUIREMENT).sort()).toEqual([...taskActionKindEnum].sort());
  });

  it.each(taskActionKindEnum)("%s names at least one real owner category", (kind) => {
    const kinds = actionOwnerKinds(kind);
    expect(kinds.length).toBeGreaterThan(0);
    for (const ownerKind of kinds) {
      expect(taskActionOwnerKindEnum).toContain(ownerKind);
    }
  });

  it.each(taskActionKindEnum)("%s names exactly ONE real owner SOURCE", (kind) => {
    const source = ACTION_OWNER_REQUIREMENT[kind].source;
    expect(taskActionOwnerSourceEnum).toContain(source);
    expect(ACTION_OWNER_SOURCE_BINDING[source].label.length).toBeGreaterThan(0);
  });

  it.each(taskActionKindEnum)("%s draws its owner categories from that source", (kind) => {
    const binding = ACTION_OWNER_SOURCE_BINDING[ACTION_OWNER_REQUIREMENT[kind].source];
    // The categories belong to the SOURCE, not to the action: an action that
    // could name its own source per category is one that can pick its own arm.
    expect(actionOwnerKinds(kind)).toEqual(binding.ownerKinds);
    expect(actionOwnerIdRule(kind)).toBe(binding.ownerId);
  });

  it("only the task-level actions may omit an exact owner id — and they must", () => {
    expect(TASK_SCOPED_KINDS).toEqual([
      "request_followup_planning",
      "start_task",
      "stop_task",
      "close_conversation",
      "retry_error",
      "follow_up",
      "abandon",
      "archive_failure",
      "duplicate_as_new",
    ]);
    for (const kind of TASK_SCOPED_KINDS) {
      expect(actionOwnerKinds(kind)).toEqual(["task"]);
      expect(ACTION_OWNER_REQUIREMENT[kind].source).toBe("enclosing_task");
    }
  });

  it("every row-scoped kind binds its id to a named field of the enclosing state", () => {
    const bound = ROW_SCOPED_KINDS.map((kind) => [kind, ACTION_OWNER_REQUIREMENT[kind].source]);
    expect(Object.fromEntries(bound)).toEqual({
      approve_plan: "current_plan",
      reject_plan: "current_plan",
      request_replanning: "current_plan",
      resubmit_plan: "current_plan",
      release_approved_plan: "current_plan",
      answer_question: "pending_user_question_ids",
      dismiss_question: "pending_user_question_ids",
      // ONE source for both arms: the review target is the state's own owner,
      // never a ref selected by the action's declared category.
      accept_deliverable: "deliverable_review_owner",
      approve_deliverable: "deliverable_review_owner",
      reject_deliverable: "deliverable_review_owner",
      resend_input_effect: "pending_runtime_input_effect_ids",
      accept_input_effect_as_delivered: "pending_runtime_input_effect_ids",
      discard_input_effect: "pending_runtime_input_effect_ids",
    });
  });

  it("exactly ONE source names no state ref, and it forbids an id outright", () => {
    const unbound = taskActionOwnerSourceEnum.filter(
      (source) => ACTION_OWNER_SOURCE_BINDING[source].resolve === null,
    );
    // The task id lives on the ENVELOPE, never on the state — so `null` is the
    // only honest value, not "anything goes". Every OTHER source resolves to
    // owners the state names: a source that required an id it could not compare
    // against would accept any well-formed id.
    expect(unbound).toEqual(["enclosing_task"]);
    expect(ACTION_OWNER_SOURCE_BINDING.enclosing_task.ownerId).toBe("forbidden");
    for (const source of taskActionOwnerSourceEnum) {
      const binding = ACTION_OWNER_SOURCE_BINDING[source];
      if (binding.ownerId === "required") expect(binding.resolve).not.toBeNull();
    }
  });

  it("no source resolves an id without the category it belongs to", () => {
    // The defect this pins: a source that yielded bare ids let the ACTION supply
    // the category, so a snapshot carrying two refs could have one action decode
    // against the other one's row.
    for (const source of taskActionOwnerSourceEnum) {
      const binding = ACTION_OWNER_SOURCE_BINDING[source];
      for (const owner of binding.resolve?.(BOUND_OWNER_REFS) ?? []) {
        expect(binding.ownerKinds).toContain(owner.ownerKind);
        expect(owner.ownerId.length).toBeGreaterThan(0);
      }
    }
  });

  it("deliverable review targets the exact validation, PR artifact, or Result attempt owner", () => {
    expect(actionOwnerKinds("accept_deliverable")).toEqual(["validation", "artifact", "result"]);
    expect(actionOwnerKinds("reject_deliverable")).toEqual(["validation", "artifact", "result"]);
  });

  it("the review owner's kind decides the action's category, in both directions", () => {
    expect(DELIVERABLE_REVIEW_OWNER_ACTION_KIND).toEqual({
      code_validation: "validation",
      pr_artifact: "artifact",
      result_attempt: "result",
    });
    const resolve = must(
      ACTION_OWNER_SOURCE_BINDING.deliverable_review_owner.resolve,
      "the review owner source binds to a state field",
    );
    expect(
      resolve({ ...BOUND_OWNER_REFS, deliverableReviewOwner: BOUND_CODE_REVIEW_OWNER }),
    ).toEqual([{ ownerKind: "validation", ownerId: BOUND_CODE_REVIEW_OWNER.id }]);
    expect(resolve({ ...BOUND_OWNER_REFS, deliverableReviewOwner: null })).toEqual([]);
  });

  // --- the schema enforces the table, per kind -----------------------------

  it.each(taskActionKindEnum)("%s: a mismatched owner category fails to decode", (kind) => {
    const wrong = action({ kind, ownerKind: foreignOwnerKind(kind) });
    const result = availableActionSchema.safeParse(wrong);
    expect(result.success).toBe(false);
    expect(JSON.stringify(result.error?.issues)).toContain(TASK_STATE_ACTION_OWNER_MESSAGE);
  });

  it.each(ROW_SCOPED_KINDS)(
    "%s: a null ownerId fails to decode — the exact row is the whole point",
    (kind) => {
      const result = availableActionSchema.safeParse(action({ kind, ownerId: null }));
      expect(result.success).toBe(false);
      expect(JSON.stringify(result.error?.issues)).toContain(TASK_STATE_ACTION_OWNER_MESSAGE);
    },
  );

  it.each(TASK_SCOPED_KINDS)(
    "%s: a null ownerId decodes — the owner IS the task the DTO identifies",
    (kind) => {
      expect(availableActionSchema.parse(action({ kind, ownerId: null })).ownerId).toBeNull();
    },
  );

  it.each(TASK_SCOPED_KINDS)(
    "%s: a NON-null ownerId fails to decode — the state carries no task id to have matched",
    (kind) => {
      const result = availableActionSchema.safeParse(action({ kind, ownerId: "task-1" }));
      expect(result.success).toBe(false);
      expect(JSON.stringify(result.error?.issues)).toContain(TASK_STATE_ACTION_OWNER_MESSAGE);
    },
  );

  it("a deliverable review ELEMENT may name either category — the arm is decided by the state", () => {
    // Alone, an action element cannot know which row is under review, so both
    // categories are conceivable here. Which one is legal beside a given state is
    // settled by `deliverableReviewOwner`, in the binding block below.
    for (const ownerKind of ["validation", "artifact"] as const) {
      const parsed = availableActionSchema.parse(
        action({ kind: "accept_deliverable", ownerKind, ownerId: "some-owner-1" }),
      );
      expect(parsed.ownerKind).toBe(ownerKind);
    }
  });

  it("the classic mistake — approve_plan wearing the task owner — cannot decode", () => {
    const result = availableActionSchema.safeParse(
      action({ kind: "approve_plan", ownerKind: "task", ownerId: null }),
    );
    expect(result.success).toBe(false);
  });

  it("an illegal action is refused INSIDE the DTO, not only in isolation", () => {
    const dto = {
      ...planState({ revision: 7, currentPlanId: "plan-1" }),
      availableActions: [
        action({ kind: "answer_question", expectedRevision: 7, ownerKind: "plan" }),
      ],
    };
    const result = taskStateDtoSchema.safeParse(dto);
    expect(result.success).toBe(false);
    expect(JSON.stringify(result.error?.issues)).toContain(TASK_STATE_ACTION_OWNER_MESSAGE);
  });
});

// ---------------------------------------------------------------------------
// Owner BINDING: the right category is not the right row
// ---------------------------------------------------------------------------

/**
 * The gap these close: an action could carry the correct `expectedRevision`, the
 * correct `ownerKind`, and a different non-empty `ownerId` than the state's own
 * ref — `approve_plan` naming a plan that is not `currentPlanId`, or
 * `answer_question` naming a well-formed todo id that is simply not open. It
 * decoded clean and, acted on, targeted the wrong row.
 *
 * The category check lives on the action element; the id can only be judged
 * against the enclosing state, so the binding lives in the DTO. Both halves are
 * driven from `ACTION_OWNER_REQUIREMENT`, so a new action kind gets a probe for
 * free.
 */
describe("taskStateDtoSchema binds every action to the EXACT owner the state names", () => {
  function dtoWith(kind: TaskActionKind, overrides: Partial<AvailableAction>): TaskStateDto {
    return dtoFrom(boundState({ revision: 3 }), [
      action({ kind, expectedRevision: 3, ...overrides }),
    ]);
  }

  it.each(taskActionKindEnum)("%s: the correctly-bound action decodes", (kind) => {
    const dto = dtoWith(kind, {});
    const result = taskStateDtoSchema.safeParse(dto);
    expect(JSON.stringify(result.error?.issues ?? [])).toBe("[]");
    expect(result.success).toBe(true);
  });

  it.each(ROW_SCOPED_KINDS)(
    "%s: right revision, right ownerKind, DIFFERENT non-empty ownerId — refused",
    (kind) => {
      const result = taskStateDtoSchema.safeParse(dtoWith(kind, { ownerId: FOREIGN_OWNER_ID }));
      expect(result.success).toBe(false);
      expect(JSON.stringify(result.error?.issues)).toContain(
        TASK_STATE_ACTION_OWNER_BINDING_MESSAGE,
      );
    },
  );

  // --- the review target is ONE owner, and the action cannot choose the arm --

  /**
   * The gap these close: the snapshot used to carry the two review halves as two
   * independent refs, and a deliverable action was checked against whichever ref
   * matched the ACTION's own declared `ownerKind`. A state legitimately holding
   * both — a live `activeResultValidationRoundId` beside a PR artifact under review —
   * would then decode an action naming the OTHER ref: a real id, the right
   * category for that ref, the right revision, and targeting something that is
   * not the review target at all.
   *
   * The state now names ONE polymorphic owner, and the action's category is
   * checked against it. Every state below is otherwise entirely legal — only the
   * arm is wrong.
   */
  function reviewAction(
    kind: TaskActionKind,
    ownerKind: TaskActionOwnerKind,
    ownerId: string | null,
  ): AvailableAction {
    return { kind, expectedRevision: 3, ownerKind, ownerId };
  }

  it.each(DELIVERABLE_KINDS)("%s decodes when it names the review owner it IS", (kind) => {
    const dto = dtoFrom(boundState({ revision: 3 }), [
      reviewAction(kind, "artifact", BOUND_OWNER_REFS.deliverableReviewOwner.id),
    ]);
    const result = taskStateDtoSchema.safeParse(dto);
    expect(JSON.stringify(result.error?.issues ?? [])).toBe("[]");
    expect(result.success).toBe(true);
  });

  it.each(DELIVERABLE_KINDS)(
    "%s decodes on the code-validation arm when THAT is the review owner",
    (kind) => {
      const dto = dtoFrom(
        boundState({ revision: 3, deliverableReviewOwner: BOUND_CODE_REVIEW_OWNER }),
        [reviewAction(kind, "validation", BOUND_CODE_REVIEW_OWNER.id)],
      );
      const result = taskStateDtoSchema.safeParse(dto);
      expect(JSON.stringify(result.error?.issues ?? [])).toBe("[]");
      expect(result.success).toBe(true);
    },
  );

  it.each(DELIVERABLE_KINDS)(
    "%s: right revision, right arm, DIFFERENT non-empty ownerId — refused",
    (kind) => {
      const dto = dtoFrom(boundState({ revision: 3 }), [reviewAction(kind, "artifact", "pr-77")]);
      const result = taskStateDtoSchema.safeParse(dto);
      expect(result.success).toBe(false);
      expect(JSON.stringify(result.error?.issues)).toContain(
        TASK_STATE_ACTION_OWNER_BINDING_MESSAGE,
      );
    },
  );

  it.each(DELIVERABLE_KINDS)("%s still requires an id at all", (kind) => {
    const dto = dtoFrom(boundState({ revision: 3 }), [reviewAction(kind, "artifact", null)]);
    const result = taskStateDtoSchema.safeParse(dto);
    expect(result.success).toBe(false);
    expect(JSON.stringify(result.error?.issues)).toContain(TASK_STATE_ACTION_OWNER_MESSAGE);
  });

  it.each(DELIVERABLE_KINDS)(
    "%s cannot be offered in EITHER arm when there is nothing under review",
    (kind) => {
      // A null review owner means nothing is being reviewed, so the action does
      // not exist — emphatically NOT "unconstrained", and not rescued by picking
      // the other category either.
      for (const ownerKind of ["artifact", "validation"] as const) {
        const dto = dtoFrom(boundState({ revision: 3, deliverableReviewOwner: null }), [
          reviewAction(kind, ownerKind, "pr-77"),
        ]);
        const result = taskStateDtoSchema.safeParse(dto);
        expect(result.success).toBe(false);
        expect(JSON.stringify(result.error?.issues)).toContain(
          TASK_STATE_ACTION_OWNER_BINDING_MESSAGE,
        );
      }
    },
  );

  /**
   * THE probe. The state is entirely legal: a PR artifact is under review AND a
   * code validation is genuinely running, so `activeResultValidationRoundId` names a
   * real, current row. The action names that real id under the category that ref
   * would justify — and it is still the wrong arm, because the review owner is
   * the artifact.
   *
   * Exact owner refs are private projection inputs. The DTO performs this
   * cross-field check before REST and tRPC receive the narrower presentation.
   */
  it.each(DELIVERABLE_KINDS)(
    "%s naming the live code validation while a PR artifact is under review — refused by the owner-bearing DTO",
    (kind) => {
      const state = boundState({ revision: 3 });
      // Every part of this is real: the id exists on the state, the category
      // matches that id's row, the revision agrees.
      expect(state.activeResultValidationRoundId).toBe(BOUND_LIVE_CODE_VALIDATION_ID);
      expect(state.deliverableReviewOwner?.kind).toBe("pr_artifact");
      const wrongArm = dtoFrom(state, [
        reviewAction(kind, "validation", BOUND_LIVE_CODE_VALIDATION_ID),
      ]);

      const result = taskStateDtoSchema.safeParse(wrongArm);
      expect(result.success).toBe(false);
      expect(JSON.stringify(result.error?.issues)).toContain(
        TASK_STATE_ACTION_OWNER_BINDING_MESSAGE,
      );
    },
  );

  it.each(DELIVERABLE_KINDS)(
    "%s naming a real artifact id while a code validation is under review — the mirror, equally refused",
    (kind) => {
      // The mirror of the probe above: the review owner is the code validation,
      // and the action names the PR artifact this snapshot also knows about.
      const state = boundState({
        revision: 3,
        deliverableReviewOwner: BOUND_CODE_REVIEW_OWNER,
      });
      const wrongArm = dtoFrom(state, [
        reviewAction(kind, "artifact", BOUND_OWNER_REFS.deliverableReviewOwner.id),
      ]);

      const result = taskStateDtoSchema.safeParse(wrongArm);
      expect(result.success).toBe(false);
      expect(JSON.stringify(result.error?.issues)).toContain(
        TASK_STATE_ACTION_OWNER_BINDING_MESSAGE,
      );
    },
  );

  it("the wrong arm is reported on ownerKind — the id it names is a real row", () => {
    const dto = dtoFrom(boundState({ revision: 3 }), [
      reviewAction("accept_deliverable", "validation", BOUND_LIVE_CODE_VALIDATION_ID),
    ]);
    const result = taskStateDtoSchema.safeParse(dto);
    expect(result.error?.issues.map((i) => i.path)).toEqual([["availableActions", 0, "ownerKind"]]);
  });

  it.each(DELIVERABLE_KINDS)("%s: the legal arm decodes through tRPC as well", (kind) => {
    const legal = dtoFrom(boundState({ revision: 3 }), [
      reviewAction(kind, "artifact", BOUND_OWNER_REFS.deliverableReviewOwner.id),
    ]);
    expect(trpcTaskStateSchema.safeParse(toTaskPresentation(legal)).success).toBe(true);
  });

  it.each(DELIVERABLE_KINDS)(
    "%s: a null review owner makes the action illegal before external projection",
    (kind) => {
      const dto = dtoFrom(boundState({ revision: 3, deliverableReviewOwner: null }), [
        reviewAction(kind, "artifact", "pr-77"),
      ]);
      expect(taskStateDtoSchema.safeParse(dto).success).toBe(false);
    },
  );

  it("approve_plan naming a plan that is not currentPlanId is refused", () => {
    const dto = dtoFrom(boundState({ revision: 3 }), [
      action({ kind: "approve_plan", expectedRevision: 3, ownerId: "plan-2" }),
    ]);
    const result = taskStateDtoSchema.safeParse(dto);
    expect(result.success).toBe(false);
    expect(result.error?.issues.map((i) => i.path)).toEqual([["availableActions", 0, "ownerId"]]);
  });

  it.each([
    ["answer_question", "pendingUserQuestionIds"],
    ["dismiss_question", "pendingUserQuestionIds"],
    ["resend_input_effect", "pendingRuntimeInputEffectIds"],
    ["accept_input_effect_as_delivered", "pendingRuntimeInputEffectIds"],
    ["discard_input_effect", "pendingRuntimeInputEffectIds"],
  ] as const)(
    "%s: a well-formed id ABSENT from %s is refused — membership, not shape",
    (kind, label) => {
      const result = taskStateDtoSchema.safeParse(dtoWith(kind, { ownerId: "todo-9" }));
      expect(result.success).toBe(false);
      expect(JSON.stringify(result.error?.issues)).toContain(label);
    },
  );

  it.each(["todo-1", "todo-2"] as const)(
    "answer_question accepts %s — every member of the array, not just the first",
    (id) => {
      expect(
        taskStateDtoSchema.safeParse(dtoWith("answer_question", { ownerId: id })).success,
      ).toBe(true);
    },
  );

  it.each(TASK_SCOPED_KINDS)("%s: a task-level action carrying an id is refused", (kind) => {
    const dto = dtoFrom(boundState({ revision: 3 }), [
      { kind, expectedRevision: 3, ownerKind: "task", ownerId: "task-1" },
    ]);
    const result = taskStateDtoSchema.safeParse(dto);
    expect(result.success).toBe(false);
    expect(JSON.stringify(result.error?.issues)).toContain(TASK_STATE_ACTION_OWNER_MESSAGE);
  });

  // --- an absent source ref means the action cannot be offered at all --------

  const EMPTY_SOURCE_CASES: readonly (readonly [TaskActionKind, Partial<TaskState>])[] = [
    ["approve_plan", { currentPlanId: null }],
    ["reject_plan", { currentPlanId: null }],
    ["resubmit_plan", { currentPlanId: null }],
    ["release_approved_plan", { currentPlanId: null }],
    // Both arms at once: one owner, so clearing it removes the action outright.
    ["accept_deliverable", { deliverableReviewOwner: null }],
    ["reject_deliverable", { deliverableReviewOwner: null }],
    ["answer_question", { pendingUserQuestionIds: [] }],
    ["dismiss_question", { pendingUserQuestionIds: [] }],
    ["resend_input_effect", { pendingRuntimeInputEffectIds: [] }],
    ["accept_input_effect_as_delivered", { pendingRuntimeInputEffectIds: [] }],
    ["discard_input_effect", { pendingRuntimeInputEffectIds: [] }],
  ];

  it.each(EMPTY_SOURCE_CASES)(
    "%s cannot be offered at all when its source ref is empty — there is nothing to act on",
    (kind, cleared) => {
      const dto = dtoFrom(boundState({ revision: 3, ...cleared }), [
        action({ kind, expectedRevision: 3 }),
      ]);
      const result = taskStateDtoSchema.safeParse(dto);
      expect(result.success).toBe(false);
      expect(JSON.stringify(result.error?.issues)).toContain(
        TASK_STATE_ACTION_OWNER_BINDING_MESSAGE,
      );
    },
  );

  it("an empty source ref is not silently treated as 'unconstrained'", () => {
    // The regression this pins: reading an absent ref as "no candidates, so no
    // opinion" would accept ANY id at precisely the moment the state has nothing
    // to act on.
    const dto = dtoFrom(boundState({ revision: 3, currentPlanId: null }), [
      action({ kind: "approve_plan", expectedRevision: 3, ownerId: FOREIGN_OWNER_ID }),
    ]);
    expect(taskStateDtoSchema.safeParse(dto).success).toBe(false);
  });

  it("reports every misdirected action, not just the first", () => {
    const dto = dtoFrom(boundState({ revision: 3 }), [
      action({ kind: "approve_plan", expectedRevision: 3, ownerId: "plan-9" }),
      action({ kind: "answer_question", expectedRevision: 3 }),
      action({ kind: "discard_input_effect", expectedRevision: 3, ownerId: "eff-9" }),
    ]);
    const result = taskStateDtoSchema.safeParse(dto);
    expect(result.error?.issues.map((i) => i.path)).toEqual([
      ["availableActions", 0, "ownerId"],
      ["availableActions", 2, "ownerId"],
    ]);
  });

  it("a category mismatch is reported once, not doubled by the binding check", () => {
    const dto = dtoFrom(boundState({ revision: 3 }), [
      action({ kind: "approve_plan", expectedRevision: 3, ownerKind: "todo", ownerId: "todo-1" }),
    ]);
    const result = taskStateDtoSchema.safeParse(dto);
    expect(result.error?.issues.map((i) => i.path)).toEqual([["availableActions", 0, "ownerKind"]]);
  });
});

// ---------------------------------------------------------------------------
// outcome and closure.outcome are one fact
// ---------------------------------------------------------------------------

/**
 * `outcome: "success"` beside `closure: { outcome: "error", … }` renders as a
 * failure and filters as a success, and both readers are correct. It used to
 * decode everywhere except MCP and the invariant checker; now it is a decode
 * failure at every codec, and this block pins the two BASE codecs. The
 * cross-surface matrix lives in `external.test.ts`.
 */
describe("the base state codecs refuse a self-contradicting outcome/closure", () => {
  const closed = closedState();

  it("the honest closed state decodes on both variants", () => {
    expect(taskStateSchema.safeParse(closed).success).toBe(true);
    expect(
      taskStateJsonSchema.safeParse({
        ...closed,
        phaseChangedAt: closed.phaseChangedAt.toISOString(),
        finishedAt: closed.phaseChangedAt.toISOString(),
      }).success,
    ).toBe(true);
  });

  it("outcome success beside an error closure is refused", () => {
    const result = taskStateSchema.safeParse({
      ...closed,
      outcome: "success",
      closure: { outcome: "error", cause: "runtime" },
    });
    expect(result.success).toBe(false);
    expect(JSON.stringify(result.error?.issues)).toContain(TASK_STATE_OUTCOME_AGREEMENT_MESSAGE);
  });

  it("a non-null outcome with a null closure is refused", () => {
    expect(taskStateSchema.safeParse({ ...closed, closure: null }).success).toBe(false);
  });

  it("a null outcome with a non-null closure is refused", () => {
    expect(taskStateSchema.safeParse({ ...closed, outcome: null }).success).toBe(false);
  });

  it("the DTO inherits the rule — .extend() drops refinements, so it is re-applied", () => {
    const dto = dtoFrom({ ...closed, outcome: "abandoned" });
    const result = taskStateDtoSchema.safeParse(dto);
    expect(result.success).toBe(false);
    expect(JSON.stringify(result.error?.issues)).toContain(TASK_STATE_OUTCOME_AGREEMENT_MESSAGE);
  });

  it("the card projection inherits it too — it carries both fields", () => {
    const card = { ...projectTaskStateToCard(closed), outcome: "error" };
    const result = taskStateCardProjectionSchema.safeParse(card);
    expect(result.success).toBe(false);
    expect(JSON.stringify(result.error?.issues)).toContain(TASK_STATE_OUTCOME_AGREEMENT_MESSAGE);
  });

  it("and so does the /ws/ui envelope, which nests the refined state", () => {
    const envelope = {
      taskId: "task_1",
      revision: closed.revision,
      state: { ...closed, outcome: "abandoned" },
    };
    expect(taskViewsStateEnvelopeSchema.safeParse(envelope).success).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// The derivation structure itself
// ---------------------------------------------------------------------------

/**
 * A regression guard for the trap that makes all of the above fragile.
 *
 * In zod 4.4.3 a refined object schema is a hostile derivation base in two
 * different ways, and neither is a type error:
 *
 * - `.pick()` / `.omit()` THROW at runtime, so a derivation off the refined
 *   `taskStateSchema` typechecks green and takes the module out on load;
 * - `.extend()` KEEPS the refinement, so extending it AND applying the shared
 *   rule again — the obvious defensive move — reports every violation twice.
 *
 * Both behaviours are pinned here rather than believed, because a zod bump that
 * flips either one silently changes what every surface enforces. Importing and
 * re-deriving every exported schema also means a `.pick()`-on-refined
 * regression fails in this suite instead of in production.
 */
describe("schema derivation structure", () => {
  it("every exported schema constructed on import", () => {
    for (const schema of [
      taskStateBaseSchema,
      taskStateSchema,
      taskStateJsonBaseSchema,
      taskStateJsonSchema,
      availableActionSchema,
      taskStateDtoSchema,
      taskStateCardProjectionSchema,
      taskViewsStateEnvelopeSchema,
    ]) {
      expect(typeof schema.safeParse).toBe("function");
    }
  });

  it("the bases are pickable and extendable — that is what makes them the bases", () => {
    expect(() => taskStateBaseSchema.pick({ revision: true })).not.toThrow();
    expect(() => taskStateJsonBaseSchema.pick({ revision: true })).not.toThrow();
    expect(() =>
      taskStateBaseSchema.extend({ extra: taskStateBaseSchema.shape.revision }),
    ).not.toThrow();
  });

  it("the PUBLIC schemas are refined, and .pick() on them throws — never derive from these", () => {
    expect(() => taskStateSchema.pick({ revision: true })).toThrow(/refinements/);
    expect(() => taskStateJsonSchema.pick({ revision: true })).toThrow(/refinements/);
  });

  it(".extend() KEEPS refinements — so re-applying one on top would double-report", () => {
    const contradictory: TaskState = { ...closedState(), outcome: "abandoned" };
    expect(taskStateSchema.safeParse(contradictory).success).toBe(false);

    const inherited = taskStateSchema.extend({ marker: taskStateBaseSchema.shape.revision });
    const once = inherited.safeParse({ ...contradictory, marker: 1 });
    expect(once.success).toBe(false);
    expect(once.error?.issues.length).toBe(2);

    const doubled = inherited.superRefine(outcomeMustAgreeWithClosure);
    expect(doubled.safeParse({ ...contradictory, marker: 1 }).error?.issues.length).toBe(3);
  });

  it("the real derivations apply each shared rule exactly once", () => {
    const contradictory: TaskState = { ...closedState(), outcome: "abandoned" };
    for (const [result, issueCount] of [
      [taskStateSchema.safeParse(contradictory), 2],
      [taskStateDtoSchema.safeParse(dtoFrom(contradictory)), 2],
      [
        taskStateCardProjectionSchema.safeParse({
          ...projectTaskStateToCard(closedState()),
          outcome: "abandoned",
        }),
        1,
      ],
    ] as const) {
      expect(result.success).toBe(false);
      expect(result.error?.issues.length).toBe(issueCount);
    }
  });
});

describe("taskStateDtoSchema binds every action to its own revision", () => {
  it("accepts a DTO whose actions all name the state revision", () => {
    const dto = dtoFrom(planState({ revision: 7, currentPlanId: "plan-1" }), [
      action({ expectedRevision: 7 }),
      action({ kind: "abandon", expectedRevision: 7 }),
    ]);
    expect(taskStateDtoSchema.parse(dto)).toEqual(dto);
  });

  it("REFUSES a stale action — a successful parse can no longer yield one", () => {
    const dto = dtoFrom(planState({ revision: 7, currentPlanId: "plan-1" }), [
      action({ expectedRevision: 6 }),
    ]);
    const result = taskStateDtoSchema.safeParse(dto);
    expect(result.success).toBe(false);
    expect(JSON.stringify(result.error?.issues)).toContain(TASK_STATE_ACTION_REVISION_MESSAGE);
  });

  it("refuses an action from the future too", () => {
    const dto = dtoFrom(baseState({ revision: 2 }), [
      action({ kind: "start_task", expectedRevision: 3 }),
    ]);
    expect(taskStateDtoSchema.safeParse(dto).success).toBe(false);
  });

  it("points at the offending action by index, not at the DTO as a whole", () => {
    const dto = dtoFrom(baseState({ revision: 5 }), [
      action({ kind: "start_task", expectedRevision: 5 }),
      action({ kind: "abandon", expectedRevision: 4 }),
    ]);
    const result = taskStateDtoSchema.safeParse(dto);
    expect(result.success).toBe(false);
    expect(result.error?.issues.map((i) => i.path)).toEqual([
      ["availableActions", 1, "expectedRevision"],
    ]);
  });

  it("reports every offending action, not just the first", () => {
    const dto = dtoFrom(baseState({ revision: 5 }), [
      action({ kind: "start_task", expectedRevision: 4 }),
      action({ kind: "abandon", expectedRevision: 5 }),
      action({ kind: "duplicate_as_new", expectedRevision: 6 }),
    ]);
    const result = taskStateDtoSchema.safeParse(dto);
    expect(result.error?.issues.length).toBe(2);
  });

  it("a parsed DTO always satisfies the producer-side assertion", () => {
    const dto = taskStateDtoSchema.parse(
      dtoFrom(planState({ revision: 7, currentPlanId: "plan-1" }), [
        action({ expectedRevision: 7 }),
      ]),
    );
    expect(() => {
      assertActionsBoundToRevision(dto);
    }).not.toThrow();
  });
});

describe("taskStateDtoSchema", () => {
  it.each(CANONICAL_STATES)("accepts the %s state with no actions", (_name, state) => {
    expect(taskStateDtoSchema.parse(dtoFrom(state))).toEqual(dtoFrom(state));
  });

  it("carries every state field plus availableActions", () => {
    const stateKeys = Object.keys(taskStateSchema.shape).sort();
    const dtoKeys = Object.keys(taskStateDtoSchema.shape).sort();
    expect(dtoKeys).toEqual([...stateKeys, "availableActions"].sort());
  });

  it("is strict — extending the state did not lose strictness", () => {
    expect(
      taskStateDtoSchema.safeParse({ ...dtoFrom(baseState()), status: "running" }).success,
    ).toBe(false);
  });

  it("rejects a DTO with no availableActions key at all", () => {
    expect(taskStateDtoSchema.safeParse(baseState()).success).toBe(false);
  });
});

describe("assertActionsBoundToRevision", () => {
  it("passes when every action matches the DTO revision", () => {
    const dto = dtoFrom(planState({ revision: 7, currentPlanId: "plan-1" }), [
      action({ expectedRevision: 7 }),
      action({ kind: "reject_plan", expectedRevision: 7 }),
    ]);
    expect(() => {
      assertActionsBoundToRevision(dto);
    }).not.toThrow();
  });

  it("passes vacuously when there are no actions", () => {
    expect(() => {
      assertActionsBoundToRevision(dtoFrom(baseState({ revision: 3 })));
    }).not.toThrow();
  });

  it("throws when an action was computed against an older revision", () => {
    const dto = dtoFrom(planState({ revision: 7, currentPlanId: "plan-1" }), [
      action({ expectedRevision: 7 }),
      action({ kind: "reject_plan", expectedRevision: 6 }),
    ]);
    let caught: TaskStateActionRevisionError | null = null;
    try {
      assertActionsBoundToRevision(dto);
    } catch (err) {
      if (!(err instanceof TaskStateActionRevisionError)) throw err;
      caught = err;
    }
    const error = must(caught, "expected assertActionsBoundToRevision to throw");
    expect(error.name).toBe("TaskStateActionRevisionError");
    expect(error.revision).toBe(7);
    expect(error.offending.map((a) => a.kind)).toEqual(["reject_plan"]);
  });

  it("throws when an action was computed against a newer revision", () => {
    const dto = dtoFrom(baseState({ revision: 2 }), [
      action({ kind: "start_task", expectedRevision: 3 }),
    ]);
    expect(() => {
      assertActionsBoundToRevision(dto);
    }).toThrow(TaskStateActionRevisionError);
  });

  it("reports every offending action, not just the first", () => {
    const dto = dtoFrom(baseState({ revision: 5 }), [
      action({ kind: "start_task", expectedRevision: 4 }),
      action({ kind: "abandon", expectedRevision: 5 }),
      action({ kind: "duplicate_as_new", expectedRevision: 6 }),
    ]);
    let caught: TaskStateActionRevisionError | null = null;
    try {
      assertActionsBoundToRevision(dto);
    } catch (err) {
      if (!(err instanceof TaskStateActionRevisionError)) throw err;
      caught = err;
    }
    expect(must(caught, "expected a throw").offending.map((a) => a.kind)).toEqual([
      "start_task",
      "duplicate_as_new",
    ]);
  });
});

describe("pause transport", () => {
  const pausedAt = new Date("2026-11-12T12:00:00.000Z");

  it.each([planState(), executeState(), assessState({ assessMode: "dormant" })])(
    "round-trips orthogonal pause fields on $phase state and JSON transports",
    (original) => {
      const paused = { ...original, pausedAt, pausedBy: "user-1" };
      expect(taskStateSchema.parse(paused)).toEqual(paused);
      expect(taskStateDtoSchema.parse(dtoFrom(paused))).toEqual(dtoFrom(paused));
      const wire = {
        ...paused,
        pausedAt: pausedAt.toISOString(),
        phaseChangedAt: paused.phaseChangedAt.toISOString(),
        finishedAt: null,
      };
      expect(taskStateJsonSchema.parse(wire)).toEqual(wire);
      expect(taskStateSchema.safeParse(wire).success).toBe(false);
      expect(taskStateJsonSchema.safeParse(paused).success).toBe(false);
    },
  );

  it.each([
    { pausedAt, pausedBy: null },
    { pausedAt: null, pausedBy: "user-1" },
    { pausedAt, pausedBy: "" },
  ])("refuses incoherent pause attribution %j", (pause) => {
    const state = executeState(pause);
    expect(taskStateSchema.safeParse(state).success).toBe(false);
    expect(taskStateDtoSchema.safeParse(dtoFrom(state)).success).toBe(false);
    expect(
      taskStateJsonSchema.safeParse({
        ...state,
        pausedAt: state.pausedAt?.toISOString() ?? null,
        phaseChangedAt: state.phaseChangedAt.toISOString(),
      }).success,
    ).toBe(false);
  });

  it("public presentation retains pause without converting phase or plan gate", () => {
    const state = planState({ pausedAt, pausedBy: "user-1" });
    expect(toTaskPresentation(dtoFrom(state))).toMatchObject({
      pausedAt,
      pausedBy: "user-1",
      phase: "plan",
      planGate: state.planGate,
    });
  });

  it("refuses a closed state retaining pause ownership", () => {
    const closed = closedState({ pausedAt, pausedBy: "user-1" });
    expect(taskStateSchema.safeParse(closed).success).toBe(false);
    expect(taskStateDtoSchema.safeParse(dtoFrom(closed)).success).toBe(false);
    expect(
      taskStateJsonSchema.safeParse({
        ...closed,
        pausedAt: pausedAt.toISOString(),
        phaseChangedAt: closed.phaseChangedAt.toISOString(),
        finishedAt: closed.finishedAt?.toISOString(),
      }).success,
    ).toBe(false);
  });
});

describe("card projection", () => {
  it("carries pause as a date-free flag while canonical state keeps the timestamp", () => {
    const state = executeState({ pausedAt: new Date("2026-11-12T12:00:00Z"), pausedBy: "user-1" });
    const card = projectTaskStateToCard(state);
    expect(card).toMatchObject({ paused: true, pausedBy: "user-1", phase: "execute" });
    expect(card).not.toHaveProperty("pausedAt");
    expect(taskStateCardProjectionSchema.parse(JSON.parse(JSON.stringify(card)))).toEqual(card);
    expect(projectTaskStateToCard({ ...state, pausedAt: null, pausedBy: null })).toMatchObject({
      paused: false,
      pausedBy: null,
    });
  });
  it("carries exactly the frozen field list", () => {
    expect(Object.keys(taskStateCardProjectionSchema.shape).sort()).toEqual(
      [...TASK_STATE_CARD_FIELDS, "paused"].sort(),
    );
  });

  it.each(CANONICAL_STATES)("projects the %s state to exactly those fields", (_name, state) => {
    expect(Object.keys(projectTaskStateToCard(state)).sort()).toEqual(
      [...TASK_STATE_CARD_FIELDS, "paused"].sort(),
    );
  });

  it.each([
    ["currentPlanId"],
    ["activePlanValidationRoundId"],
    ["activeResultValidationRoundId"],
    ["deliverableReviewOwner"],
    ["pendingUserQuestionIds"],
    ["pendingRuntimeInputEffectIds"],
  ] as const)("drops the exact owner ref %s", (field) => {
    const card = projectTaskStateToCard(
      executeState({
        currentPlanId: "plan-1",
        activePlanValidationRoundId: "val-1",
        activeResultValidationRoundId: "val-2",
        deliverableReviewOwner: { kind: "pr_artifact", id: "pr-1" },
        pendingUserQuestionIds: ["q1"],
        pendingRuntimeInputEffectIds: ["eff-1"],
      }),
    );
    expect(Object.hasOwn(card, field)).toBe(false);
  });

  it.each([
    ["transitionId"],
    ["commandId"],
    ["initializedBy"],
    ["initializationVersion"],
    ["closedFromPhase"],
    ["healthDiagnostics"],
  ] as const)("drops the non-card field %s", (field) => {
    expect(Object.hasOwn(projectTaskStateToCard(closedState()), field)).toBe(false);
  });

  it.each(CANONICAL_STATES)("copies %s values verbatim — it never re-derives", (_name, state) => {
    const card = projectTaskStateToCard(state);
    for (const field of TASK_STATE_CARD_FIELDS) {
      expect(card[field]).toEqual(state[field]);
    }
  });

  it.each(CANONICAL_STATES)("the %s projection parses through its schema", (_name, state) => {
    const card = projectTaskStateToCard(state);
    expect(taskStateCardProjectionSchema.parse(card)).toEqual(card);
  });

  it("is strict — a card carrying an owner ref is rejected", () => {
    const card = { ...projectTaskStateToCard(executeState()), currentPlanId: "plan-1" };
    expect(taskStateCardProjectionSchema.safeParse(card).success).toBe(false);
  });

  // --- date-freeness -------------------------------------------------------

  it("declares no date field", () => {
    expect(Object.keys(taskStateCardProjectionSchema.shape)).not.toContain("phaseChangedAt");
    expect(Object.keys(taskStateCardProjectionSchema.shape)).not.toContain("finishedAt");
  });

  it.each(CANONICAL_STATES)("the %s projection holds no Date value", (_name, state) => {
    for (const value of Object.values(projectTaskStateToCard(state))) {
      expect(value).not.toBeInstanceOf(Date);
    }
  });

  it.each(CANONICAL_STATES)(
    "the %s projection survives JSON.stringify/parse unchanged — that is what makes /ws/user work",
    (_name, state) => {
      const card = projectTaskStateToCard(state);
      const roundTripped = JSON.parse(JSON.stringify(card)) as JsonValue;
      expect(roundTripped).toEqual(card);
      expect(taskStateCardProjectionSchema.parse(roundTripped)).toEqual(card);
    },
  );
});

describe("taskViewsStateEnvelopeSchema", () => {
  it("accepts a Date-bearing envelope (the post-SuperJSON.parse shape)", () => {
    const envelope = { taskId: "task_1", revision: 4, state: executeState({ revision: 4 }) };
    expect(taskViewsStateEnvelopeSchema.parse(envelope)).toEqual(envelope);
  });

  it("rejects a plain-JSON envelope with string dates", () => {
    const envelope = {
      taskId: "task_1",
      revision: 4,
      state: JSON.parse(JSON.stringify(executeState({ revision: 4 }))) as Record<string, never>,
    };
    expect(taskViewsStateEnvelopeSchema.safeParse(envelope).success).toBe(false);
  });

  it("is strict", () => {
    expect(
      taskViewsStateEnvelopeSchema.safeParse({
        taskId: "task_1",
        revision: 1,
        state: baseState(),
        projectId: "p1",
      }).success,
    ).toBe(false);
  });

  it("requires a positive revision", () => {
    expect(
      taskViewsStateEnvelopeSchema.safeParse({ taskId: "t", revision: 0, state: baseState() })
        .success,
    ).toBe(false);
  });

  it("rejects a revision-skewed envelope — the SCHEMA enforces it, not a helper", () => {
    // {envelope 5, body 3} would be ordered as 5 and then applied over a cached
    // revision 4, regressing the rendered state to a revision-3 body.
    const skewed = { taskId: "task_1", revision: 5, state: executeState({ revision: 3 }) };
    const result = taskViewsStateEnvelopeSchema.safeParse(skewed);
    expect(result.success).toBe(false);
    expect(JSON.stringify(result.error?.issues)).toContain(TASK_STATE_REVISION_SKEW_MESSAGE);
  });

  it("rejects skew in the other direction too", () => {
    const skewed = { taskId: "task_1", revision: 3, state: executeState({ revision: 5 }) };
    expect(taskViewsStateEnvelopeSchema.safeParse(skewed).success).toBe(false);
  });

  it("a skewed envelope can never reach applyTaskStateEnvelope", () => {
    const cached = { revision: 4 };
    const skewed = { taskId: "task_1", revision: 5, state: executeState({ revision: 3 }) };
    const parsed = taskViewsStateEnvelopeSchema.safeParse(skewed);
    expect(parsed.success).toBe(false);
    // The only value the receiver could hand to the ordering function is the
    // PARSED envelope, and there is none — so the stale body is dropped and the
    // cached revision stands.
    const applied = parsed.success ? applyTaskStateEnvelope(cached, parsed.data) : "ignore_stale";
    expect(applied).toBe("ignore_stale");
  });

  it("carries the transitionId that produced the revision", () => {
    const parsed = taskViewsStateEnvelopeSchema.parse({
      taskId: "task_1",
      revision: 1,
      state: baseState(),
    });
    expect(parsed.state.transitionId).toBe(TRANSITION_ULID);
  });
});

describe("applyTaskStateEnvelope", () => {
  it.each([
    ["nothing cached", null, 1, "apply"],
    ["strictly newer", 4, 5, "apply"],
    ["much newer", 4, 99, "apply"],
    ["equal", 4, 4, "ignore_equal"],
    ["one behind", 4, 3, "ignore_stale"],
    ["far behind", 40, 1, "ignore_stale"],
  ] as const)("%s: cached=%s incoming=%s -> %s", (_name, cached, incoming, expected) => {
    const current = cached === null ? null : { revision: cached };
    expect(applyTaskStateEnvelope(current, { revision: incoming })).toBe(expected);
  });

  it("an equal revision is idempotent, not an error — duplicate publication is allowed by design", () => {
    expect(applyTaskStateEnvelope({ revision: 7 }, { revision: 7 })).toBe("ignore_equal");
  });

  it("state cannot regress when two patches arrive reversed", () => {
    // The server committed 5 then 6, but the socket delivered 6 then 5.
    let held = { revision: 4 };
    const delivery = [{ revision: 6 }, { revision: 5 }];
    for (const incoming of delivery) {
      if (applyTaskStateEnvelope(held, incoming) === "apply") held = incoming;
    }
    expect(held.revision).toBe(6);
  });

  it("a long out-of-order burst converges on the highest revision", () => {
    let held: { revision: number } | null = null;
    for (const incoming of [
      { revision: 3 },
      { revision: 9 },
      { revision: 1 },
      { revision: 9 },
      { revision: 7 },
    ]) {
      if (applyTaskStateEnvelope(held, incoming) === "apply") held = incoming;
    }
    expect(must(held, "expected some payload to apply").revision).toBe(9);
  });

  it("a reconnect full-snapshot heal wins over an older buffered patch", () => {
    let held = { revision: 12 };
    // buffered patch from before the disconnect
    expect(applyTaskStateEnvelope(held, { revision: 10 })).toBe("ignore_stale");
    // the heal
    const heal = { revision: 15 };
    expect(applyTaskStateEnvelope(held, heal)).toBe("apply");
    held = heal;
    expect(held.revision).toBe(15);
  });
});

// ---------------------------------------------------------------------------
// The DTO's own state fixtures are held to the state contract
// ---------------------------------------------------------------------------

/**
 * `CANONICAL_STATES` are local variants (they override `attention`/`activity`
 * on top of the shared snapshots), so they get the same sweep the external
 * transport fixtures get: a projection test that projects an impossible state
 * proves nothing about the projection.
 *
 * Owner facts are supplied per case so the OWNER tier runs too — a
 * `deliverable_review` badge with no review owner, or `working` with no live
 * agent, is exactly what that tier exists to catch.
 */
describe("every DTO state fixture satisfies the invariants", () => {
  it.each(CANONICAL_STATES)("%s: structural tier is clean", (_name, state) => {
    expect(checkTaskStateStructuralInvariants(state)).toEqual([]);
  });

  it.each(CANONICAL_STATES)("%s: the entity contract is clean", (_name, state) => {
    expect(checkTaskStateInvariants(state)).toEqual([]);
  });
});

describe("trigger-head recovery reference", () => {
  it("permits healthy recovery only with an exact typed refusal reference", () => {
    const state = dtoFrom(executeState({ attention: ["recovery"], health: "healthy" }));
    expect(taskStateDtoSchema.safeParse(state).success).toBe(false);
    expect(
      taskStateDtoSchema.safeParse({
        ...state,
        codeTargetRecoveryRef: { kind: "code_target_push_refused", taskId: "target-task" },
      }).success,
    ).toBe(true);
    for (const ref of [
      { kind: "unknown", taskId: "target-task" },
      { kind: "code_target_push_refused", taskId: "" },
      { kind: "code_target_push_refused" },
    ])
      expect(taskStateDtoSchema.safeParse({ ...state, codeTargetRecoveryRef: ref }).success).toBe(
        false,
      );
  });
});

describe("close_conversation policy", () => {
  const actionKinds = (
    state: Parameters<typeof deriveTaskAvailableActions>[0],
    conversationClose: boolean,
  ) =>
    deriveTaskAvailableActions(state, { planApprovalStatus: null }, new Set(), false, {
      errorArchived: false,
      conversationClose,
    }).map((candidate) => candidate.kind);
  const base = {
    outcome: null,
    planGate: "none",
    currentPlanId: null,
    deliverableReviewOwner: null,
    pendingUserQuestionIds: [],
    pendingRuntimeInputEffectIds: [],
  } as const;

  it.each(assessModeEnum)(
    "offers Close in execute and in assess (%s) once the gate opens",
    (assessMode) => {
      expect(actionKinds({ ...base, phase: "execute", assessMode: "none" }, true)).toContain(
        "close_conversation",
      );
      expect(actionKinds({ ...base, phase: "assess", assessMode }, true)).toContain(
        "close_conversation",
      );
    },
  );

  it("never offers Close without the gate, in plan, or once closed", () => {
    expect(actionKinds({ ...base, phase: "execute", assessMode: "none" }, false)).not.toContain(
      "close_conversation",
    );
    expect(actionKinds({ ...base, phase: "plan", assessMode: "none" }, true)).not.toContain(
      "close_conversation",
    );
    expect(
      actionKinds({ ...base, phase: "closed", outcome: "success", assessMode: "none" }, true),
    ).not.toContain("close_conversation");
  });
});
