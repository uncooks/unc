/**
 * The revision-bound task-state DTO and its card/TaskViews projections.
 *
 * This is what a reader gets back. It carries every axis and set, the exact
 * owner refs, revision/cycle, timestamps, health, and `availableActions[]` —
 * so no surface ever has to reconstruct current operational state from "latest
 * plan / latest todo / latest event / artifact JSON" queries again.
 *
 * Nothing here is wired into `resolveTaskSnapshot`, `taskCardSelect` or any
 * router yet; Wave 4 does that. This module freezes the shapes.
 */

import { z } from "zod";
import {
  storedTaskStateMustBeValid,
  taskStateEntityMustBeValid,
} from "@/lib/task-state/invariants";
import {
  outcomeMustAgreeWithClosure,
  taskStateBaseSchema,
  taskStateSchema,
  type TaskState,
  type TaskStateDeliverableReviewOwner,
  type TaskStateDeliverableReviewOwnerKind,
} from "@/lib/task-state/state";

// ---------------------------------------------------------------------------
// Available actions
// ---------------------------------------------------------------------------

/**
 * Every action a caller may be offered on a task. The kind alone is not enough
 * to act: an action always travels with the revision it was computed against
 * and the exact owner row it targets, so a stale click cannot approve a newer
 * plan or answer a question that has already been closed.
 */
export const taskActionKindEnum = [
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
] as const;
export type TaskActionKind = (typeof taskActionKindEnum)[number];
export const taskActionKindSchema = z.enum(taskActionKindEnum);

/**
 * Which category of owner row an action targets.
 *
 * There is no `null` member and the field is NOT nullable: every action names
 * the category it acts on, and a task-level action ("abandon this task") names
 * `task`. A nullable category would have made "I forgot to set the owner" and
 * "this action legitimately has none" the same value.
 *
 * `artifact` exists because the deliverable review owner is either a code
 * validation or a PR artifact (`state.deliverableReviewOwner`, `kind:
 * "code_validation" | "pr_artifact"`), and only `validation` covers the first of
 * those. Collapsing a PR artifact into `validation` would have made the DTO name
 * an owner row that does not exist.
 *
 * On a deliverable action this field is **checked, never consulted**: the arm is
 * decided by the state's own owner and the action's declared kind must agree
 * with it — see {@link ACTION_OWNER_SOURCE_BINDING}.
 */
export const taskActionOwnerKindEnum = [
  "plan",
  "validation",
  "artifact",
  "result",
  "todo",
  "effect",
  "agent",
  "task",
] as const;
export type TaskActionOwnerKind = (typeof taskActionOwnerKindEnum)[number];
export const taskActionOwnerKindSchema = z.enum(taskActionOwnerKindEnum);

/**
 * WHERE on the enclosing state an action's `ownerId` must come from.
 *
 * The owner CATEGORY alone is not a binding. An `approve_plan` carrying the
 * right revision, `ownerKind: "plan"` and a plan id that is simply not
 * `currentPlanId` decodes clean under a category-only check and, acted on,
 * approves a different row. So every target names the exact field of the
 * enclosing state its id must be drawn from, and the DTO enforces it.
 *
 * Exactly ONE member names no state field, and it is not a gap:
 *
 * - `enclosing_task` — the state object carries no task id at all (it is on the
 *   envelope: `taskViewsStateEnvelopeSchema.taskId`, the `/ws/user` signal's
 *   `taskId`, the REST route). There is therefore nothing to compare a
 *   task-level `ownerId` against, and "compare it to nothing" is what let
 *   arbitrary ids through before. The honest frozen rule is that it MUST be
 *   exactly `null`: the owner is the task the payload already identifies, so a
 *   second identifier can only be redundant (at best) or a mismatch nobody can
 *   detect (at worst).
 *
 * The PR-artifact half of a deliverable review used to be a second such member
 * (`unreferenced_artifact`), on the grounds that the artifact id was an
 * owner-tier fact the snapshot had no field for. That made a category-correct
 * `accept_deliverable` carrying ANY non-empty id decode clean. Its replacement —
 * a second scalar ref beside `activeResultValidationRoundId`, one source per arm — was
 * no better: with the action's own `ownerKind` choosing which ref to look the id
 * up in, an action could pick its own arm and target the ref that is NOT under
 * review. Both are gone. The review owner is one polymorphic field
 * (`state.deliverableReviewOwner`) resolved by `deliverable_review_owner`, and
 * the action's declared kind is checked against what that field resolves to.
 */
export const taskActionOwnerSourceEnum = [
  "current_plan",
  "active_plan_validation",
  "deliverable_review_owner",
  "pending_user_question_ids",
  "pending_runtime_input_effect_ids",
  "enclosing_task",
] as const;
export type TaskActionOwnerSource = (typeof taskActionOwnerSourceEnum)[number];

/**
 * The subset of the composite state an owner binding reads. Declared
 * structurally rather than as `TaskState` so the plain-JSON REST schema — whose
 * timestamps are strings — runs the identical check.
 *
 * `activeResultValidationRoundId` is deliberately NOT here: it names the code
 * validation that is RUNNING, which is a different fact from what is under
 * review, and no action binds to it. Admitting it would let a deliverable action
 * name a live validation that the snapshot never offered for review.
 */
export interface TaskActionOwnerRefs {
  readonly currentPlanId: string | null;
  readonly activePlanValidationRoundId: string | null;
  readonly deliverableReviewOwner: TaskStateDeliverableReviewOwner | null;
  readonly pendingUserQuestionIds: readonly string[];
  readonly pendingRuntimeInputEffectIds: readonly string[];
}

/**
 * One owner the enclosing state actually names: its CATEGORY and its exact id,
 * together.
 *
 * The pairing is the fix. Resolving a category and an id independently — a
 * candidate-id list per source, with the action's declared `ownerKind` picking
 * the source — is what let an action choose its own arm.
 */
export interface TaskActionResolvedOwner {
  readonly ownerKind: TaskActionOwnerKind;
  readonly ownerId: string;
}

/** How one {@link TaskActionOwnerSource} is read off the enclosing state. */
export interface TaskActionOwnerSourceBinding {
  /** Human name of the ref, used verbatim in the refusal message. */
  readonly label: string;
  /** Whether `ownerId` must be non-null (`required`) or must be exactly `null` (`forbidden`). */
  readonly ownerId: "required" | "forbidden";
  /**
   * Every owner category this source can EVER resolve to. More than one member
   * only where the owner row itself is genuinely polymorphic (deliverable
   * review). This is the static half of the rule — the half an action element
   * can be judged on with no state in hand ({@link actionOwnerMustMatchKind});
   * it says which categories are conceivable, never which one is current.
   */
  readonly ownerKinds: readonly [TaskActionOwnerKind, ...TaskActionOwnerKind[]];
  /**
   * The owners the enclosing state currently admits for this source — each
   * carrying the category it IS — or `null` when the state carries no ref to
   * bind against at all (see the single exception documented on
   * {@link taskActionOwnerSourceEnum}).
   *
   * A singular ref yields a one-element list and a null ref yields an empty one,
   * so scalar and array refs share one membership rule instead of two
   * hand-written arms that could drift.
   */
  readonly resolve: ((refs: TaskActionOwnerRefs) => readonly TaskActionResolvedOwner[]) | null;
}

/** A singular ref as a resolved-owner list: `null` admits nothing, never "anything". */
function singular(
  ownerKind: TaskActionOwnerKind,
  id: string | null,
): readonly TaskActionResolvedOwner[] {
  return id === null ? [] : [{ ownerKind, ownerId: id }];
}

/**
 * Which action-owner CATEGORY each kind of deliverable review owner is.
 *
 * `satisfies Record<TaskStateDeliverableReviewOwnerKind, …>` so a third review
 * owner kind cannot be added without saying what category an action targeting it
 * declares. The mapping is one-directional on purpose: the state's owner decides
 * the category, and the action's declared `ownerKind` is compared to the result.
 */
export const DELIVERABLE_REVIEW_OWNER_ACTION_KIND = {
  code_validation: "validation",
  pr_artifact: "artifact",
  result_attempt: "result",
} satisfies Record<TaskStateDeliverableReviewOwnerKind, TaskActionOwnerKind>;

/**
 * Each owner source, and the exact state field it reads.
 *
 * `satisfies Record<TaskActionOwnerSource, …>` so a new source cannot be named
 * without saying how it is resolved.
 */
export const ACTION_OWNER_SOURCE_BINDING = {
  current_plan: {
    label: "currentPlanId",
    ownerId: "required",
    ownerKinds: ["plan"],
    resolve: (refs) => singular("plan", refs.currentPlanId),
  },
  active_plan_validation: {
    label: "activePlanValidationRoundId",
    ownerId: "required",
    ownerKinds: ["validation"],
    resolve: (refs) => singular("validation", refs.activePlanValidationRoundId),
  },
  // The single polymorphic source. It resolves to AT MOST ONE owner — whatever
  // `deliverableReviewOwner` names — so `accept_deliverable`/`reject_deliverable`
  // have exactly one legal target and the action's `ownerKind` is validated
  // against that target's kind rather than used to look one up.
  deliverable_review_owner: {
    label: "deliverableReviewOwner",
    ownerId: "required",
    ownerKinds: ["validation", "artifact", "result"],
    resolve: (refs) =>
      refs.deliverableReviewOwner === null
        ? []
        : [
            {
              ownerKind: DELIVERABLE_REVIEW_OWNER_ACTION_KIND[refs.deliverableReviewOwner.kind],
              ownerId: refs.deliverableReviewOwner.id,
            },
          ],
  },
  pending_user_question_ids: {
    label: "pendingUserQuestionIds",
    ownerId: "required",
    ownerKinds: ["todo"],
    resolve: (refs) =>
      refs.pendingUserQuestionIds.map((id) => ({ ownerKind: "todo", ownerId: id })),
  },
  pending_runtime_input_effect_ids: {
    label: "pendingRuntimeInputEffectIds",
    ownerId: "required",
    ownerKinds: ["effect"],
    resolve: (refs) =>
      refs.pendingRuntimeInputEffectIds.map((id) => ({ ownerKind: "effect", ownerId: id })),
  },
  enclosing_task: {
    label: "the enclosing task",
    ownerId: "forbidden",
    ownerKinds: ["task"],
    resolve: null,
  },
} satisfies Record<TaskActionOwnerSource, TaskActionOwnerSourceBinding>;

/** One row of {@link ACTION_OWNER_REQUIREMENT}. */
export interface TaskActionOwnerRequirement {
  /**
   * The ONE place on the enclosing state this action's owner comes from.
   *
   * Singular even for the polymorphic deliverable review: a review has one
   * target, and letting an action name a set of sources — one per arm — is
   * exactly how the action came to choose its own arm. Which categories the
   * source can resolve to lives on the source, not here.
   */
  readonly source: TaskActionOwnerSource;
}

/**
 * What owner each action kind must travel with, and which enclosing-state ref
 * that owner must BE.
 *
 * `satisfies Record<TaskActionKind, …>` is the point: a twentieth action kind
 * cannot be added without deciding — at compile time — which row it acts on and
 * where that row's id is read from. Those decisions are what make a stale or
 * misdirected click detectable, so neither may be inferable from "whatever the
 * producer happened to put in the field".
 */
export const ACTION_OWNER_REQUIREMENT = {
  // Plan decisions act on the exact plan row they were offered against, so a
  // stale approval cannot release a newer plan — and `currentPlanId` is the only
  // plan a snapshot admits, so naming any other one is a decode failure.
  approve_plan: { source: "current_plan" },
  reject_plan: { source: "current_plan" },
  request_replanning: { source: "current_plan" },
  request_followup_planning: { source: "enclosing_task" },
  resubmit_plan: { source: "current_plan" },
  release_approved_plan: { source: "current_plan" },

  // A question is a todo row; answering "the current question" would answer
  // whichever one happens to be open when the click lands. The id must be a
  // MEMBER of the canonical open-question array, not merely well-formed.
  answer_question: { source: "pending_user_question_ids" },
  dismiss_question: { source: "pending_user_question_ids" },

  // Deliverable review acts on `deliverableReviewOwner` and on nothing else —
  // one source, whichever kind of row that owner happens to be. The action's
  // `ownerKind` is derived from the owner and checked against it, so an action
  // cannot select the arm it is judged under; the owner's id is exact, so no
  // foreign id decodes; and a null owner makes both actions unofferable.
  accept_deliverable: { source: "deliverable_review_owner" },
  approve_deliverable: { source: "deliverable_review_owner" },
  reject_deliverable: { source: "deliverable_review_owner" },

  // Input-effect recovery acts on the exact durable effect row, which must be
  // one of the effects the snapshot still lists as unresolved.
  resend_input_effect: { source: "pending_runtime_input_effect_ids" },
  accept_input_effect_as_delivered: { source: "pending_runtime_input_effect_ids" },
  discard_input_effect: { source: "pending_runtime_input_effect_ids" },

  // Task-level actions: the owner is the task the enclosing payload already
  // identifies, and the state carries no task id — so `ownerId` must be exactly
  // null. See `enclosing_task`.
  start_task: { source: "enclosing_task" },
  stop_task: { source: "enclosing_task" },
  close_conversation: { source: "enclosing_task" },
  abandon: { source: "enclosing_task" },
  archive_failure: { source: "enclosing_task" },
  retry_error: { source: "enclosing_task" },
  follow_up: { source: "enclosing_task" },
  duplicate_as_new: { source: "enclosing_task" },
} satisfies Record<TaskActionKind, TaskActionOwnerRequirement>;

/** The binding `kind` draws its owner from. */
function bindingFor(kind: TaskActionKind): TaskActionOwnerSourceBinding {
  return ACTION_OWNER_SOURCE_BINDING[ACTION_OWNER_REQUIREMENT[kind].source];
}

/**
 * The owner categories `kind` may EVER declare, derived from its source.
 *
 * "May ever" is not "may here": for a deliverable action both `validation` and
 * `artifact` are conceivable, and which one is legal beside a given state is
 * decided by that state's `deliverableReviewOwner` in
 * {@link actionsMustTargetStateOwners}.
 */
export function actionOwnerKinds(kind: TaskActionKind): readonly TaskActionOwnerKind[] {
  return bindingFor(kind).ownerKinds;
}

/** Whether `kind` requires an exact `ownerId` or forbids one outright. */
export function actionOwnerIdRule(kind: TaskActionKind): "required" | "forbidden" {
  return bindingFor(kind).ownerId;
}

/** The refusal message every owner-mismatched action carries. */
export const TASK_STATE_ACTION_OWNER_MESSAGE = "action owner does not match its kind";

/** The refusal message every action bound to the wrong enclosing owner carries. */
export const TASK_STATE_ACTION_OWNER_BINDING_MESSAGE =
  "action ownerId is not the owner the enclosing state names";

/**
 * An action must carry the owner category its kind admits, and an `ownerId`
 * exactly when that category has a row to name.
 *
 * **It belongs in the SCHEMA, not in a producer-side helper.** An action that
 * survives a parse is one a caller will send back to the kernel; if
 * `approve_plan` could arrive with `ownerKind: "task"` and no id, the command
 * layer would have to re-derive "which plan did they mean", which is precisely
 * the guessing this contract exists to delete.
 *
 * This is the half of the rule an action can be judged on ALONE. Binding the id
 * to the enclosing state's own ref needs that state, and lives in
 * {@link actionsMustTargetStateOwners}.
 */
export function actionOwnerMustMatchKind(
  action: { kind: TaskActionKind; ownerKind: TaskActionOwnerKind; ownerId: string | null },
  ctx: z.RefinementCtx,
): void {
  const binding: TaskActionOwnerSourceBinding = bindingFor(action.kind);
  if (!binding.ownerKinds.includes(action.ownerKind)) {
    ctx.addIssue({
      code: "custom",
      path: ["ownerKind"],
      message: `${TASK_STATE_ACTION_OWNER_MESSAGE}: ${action.kind} targets ${binding.ownerKinds.join(" | ")}, not ${action.ownerKind}`,
    });
    return;
  }
  if (binding.ownerId === "required" && action.ownerId === null) {
    ctx.addIssue({
      code: "custom",
      path: ["ownerId"],
      message: `${TASK_STATE_ACTION_OWNER_MESSAGE}: ${action.kind} requires the exact ${binding.label} it acts on`,
    });
    return;
  }
  if (binding.ownerId === "forbidden" && action.ownerId !== null) {
    ctx.addIssue({
      code: "custom",
      path: ["ownerId"],
      message: `${TASK_STATE_ACTION_OWNER_MESSAGE}: ${action.kind} acts on ${binding.label}, which the state carries no id for, so ownerId must be null (got ${action.ownerId})`,
    });
  }
}

/**
 * Every action's `ownerId` must be an owner the ENCLOSING STATE actually names.
 *
 * The category check above is not enough. `{ kind: "approve_plan",
 * expectedRevision: 18, ownerKind: "plan", ownerId: "99" }` is category-correct
 * and revision-correct beside a state whose `currentPlanId` is `"42"` — and
 * acting on it approves a plan this snapshot never offered. The same hole exists
 * for a question or an input effect named by a well-formed id that is simply not
 * in the canonical array.
 *
 * **An action whose source ref is empty is ILLEGAL, not merely unbindable.** If
 * `currentPlanId` is null there is no plan to approve, so `approve_plan` cannot
 * be offered at all; if `pendingUserQuestionIds` is empty there is no question to
 * answer; if `deliverableReviewOwner` is null there is nothing under review, so
 * neither deliverable action can be offered in either arm. Treating an absent
 * ref as "unconstrained" would reopen the exact hole this closes, at precisely
 * the moment the state has nothing to act on.
 *
 * **The ARM is resolved from the state too, never from the action.** The source
 * yields owners that carry their own category, so a deliverable action whose
 * `ownerKind` disagrees with what `deliverableReviewOwner` actually is fails
 * here — even when the id it names genuinely exists elsewhere in the same
 * snapshot (a live `activeResultValidationRoundId` beside a `pr_artifact` review owner
 * is the exact case). Matching the declared kind first and looking the id up in
 * the matching ref is what made that state decode clean before.
 *
 * Lives in the SCHEMA — the base DTO — so every surface that carries actions
 * runs one rule. Exported so each applies the same
 * function rather than restating it; the surfaces that carry no actions
 * (`mcpTaskStateSchema`, both WS payloads) satisfy it by having nothing to
 * check, and a test in `external.test.ts` proves that rather than assuming it.
 */
export function actionsMustTargetStateOwners(
  value: TaskActionOwnerRefs & {
    availableActions: readonly {
      kind: TaskActionKind;
      ownerKind: TaskActionOwnerKind;
      ownerId: string | null;
    }[];
  },
  ctx: z.RefinementCtx,
): void {
  value.availableActions.forEach((action, index) => {
    const binding: TaskActionOwnerSourceBinding = bindingFor(action.kind);
    // A category the kind can never declare is already reported by the element
    // schema; reporting it twice would only bury the message that matters.
    if (!binding.ownerKinds.includes(action.ownerKind)) return;
    if (binding.resolve === null) return;
    if (action.ownerId === null) return; // already reported as a missing exact id
    const owners = binding.resolve(value);
    if (owners.some((o) => o.ownerKind === action.ownerKind && o.ownerId === action.ownerId))
      return;
    if (owners.length === 0) {
      ctx.addIssue({
        code: "custom",
        path: ["availableActions", index, "ownerId"],
        message: `${TASK_STATE_ACTION_OWNER_BINDING_MESSAGE}: ${action.kind} needs ${binding.label}, which this state does not carry — the action cannot be offered`,
      });
      return;
    }
    // The wrong ARM of a polymorphic owner is reported on `ownerKind`: the id
    // may well exist in this snapshot, and saying "not a valid id" about a real
    // one would send a reader looking in the wrong place.
    if (!owners.some((o) => o.ownerKind === action.ownerKind)) {
      ctx.addIssue({
        code: "custom",
        path: ["availableActions", index, "ownerKind"],
        message: `${TASK_STATE_ACTION_OWNER_BINDING_MESSAGE}: ${action.kind} declares ${action.ownerKind}, but ${binding.label} is a ${owners.map((o) => o.ownerKind).join(", ")}`,
      });
      return;
    }
    ctx.addIssue({
      code: "custom",
      path: ["availableActions", index, "ownerId"],
      message: `${TASK_STATE_ACTION_OWNER_BINDING_MESSAGE}: ${action.kind} names ${action.ownerId}, but ${binding.label} is ${owners.map((o) => o.ownerId).join(", ")}`,
    });
  });
}

export const availableActionSchema = z
  .object({
    kind: taskActionKindSchema,
    /**
     * The task-local revision this action was computed against. The caller
     * sends it back and the kernel rejects the command if the task has moved
     * on. Always equal to the enclosing state's `revision`, and every schema
     * that embeds an action enforces it — see {@link actionsMustBindToRevision}.
     */
    expectedRevision: z.number().int().min(1),
    ownerKind: taskActionOwnerKindSchema,
    ownerId: z.string().min(1).nullable(),
  })
  .strict()
  .superRefine(actionOwnerMustMatchKind);
export type AvailableAction = z.infer<typeof availableActionSchema>;

// ---------------------------------------------------------------------------
// The DTO
// ---------------------------------------------------------------------------

/**
 * The full task-state DTO: the composite state plus the actions currently
 * available on it.
 *
 * **State and actions must resolve from ONE DB-consistent read.** Never a
 * snapshot taken in one transaction combined with "latest owner" queries run in
 * another: between the two reads the plan can be superseded, the question
 * closed, the validation recycled — and the DTO would then offer an action
 * against a row that no longer matches the revision it claims. Both a valid and
 * an invalid result would be indistinguishable, which is worse than an error.
 *
 * The Date-bearing variant.
 *
 * **Built on the UNREFINED `taskStateBaseSchema`, with every rule applied
 * here.** Extending the refined `taskStateSchema` would inherit
 * {@link outcomeMustAgreeWithClosure} invisibly — and applying it here as well,
 * to be sure, would report every contradiction twice. Deriving from the base
 * makes the DTO's enforced set exactly the list below, readable in one place.
 */
export const taskStateDtoSchema = taskStateBaseSchema
  .extend({ availableActions: z.array(availableActionSchema) })
  .strict()
  .superRefine(outcomeMustAgreeWithClosure)
  .superRefine(storedTaskStateMustBeValid)
  .superRefine(taskStateEntityMustBeValid)
  .superRefine(actionsMustBindToRevision)
  .superRefine(actionsMustTargetStateOwners);
export type TaskStateDto = z.infer<typeof taskStateDtoSchema>;

/** The refusal message every revision-unbound action carries. */
export const TASK_STATE_ACTION_REVISION_MESSAGE =
  "action expectedRevision must equal the state revision";

/**
 * Every action's `expectedRevision` must equal the enclosing state's
 * `revision`.
 *
 * An action carrying a different revision is proof the payload was assembled
 * from more than one read, which is exactly the failure this contract exists to
 * prevent — and a caller sending that revision back would have its command
 * accepted against a task that has already moved on, or rejected for a staleness
 * that never happened.
 *
 * **It lives in the SCHEMA, not in a helper a producer can forget.** Applied by
 * `taskStateDtoSchema` here (and therefore tRPC), so every action-carrying
 * surface runs the rule. It is declared as a function rather than inlined for exactly that
 * reason — see {@link revisionsMustAgree}, which does the same job for the two
 * state envelopes.
 */
export function actionsMustBindToRevision(
  value: {
    revision: number;
    availableActions: readonly { kind: TaskActionKind; expectedRevision: number }[];
  },
  ctx: z.RefinementCtx,
): void {
  value.availableActions.forEach((action, index) => {
    if (action.expectedRevision === value.revision) return;
    ctx.addIssue({
      code: "custom",
      path: ["availableActions", index, "expectedRevision"],
      message: `${TASK_STATE_ACTION_REVISION_MESSAGE} (action ${action.kind}@${String(action.expectedRevision)}, state ${String(value.revision)})`,
    });
  });
}

/** Thrown by {@link assertActionsBoundToRevision}. */
export class TaskStateActionRevisionError extends Error {
  readonly revision: number;
  readonly offending: readonly AvailableAction[];

  constructor(revision: number, offending: readonly AvailableAction[]) {
    super(
      `available actions are not bound to revision ${String(revision)}: ${offending
        .map((a) => `${a.kind}@${String(a.expectedRevision)}`)
        .join(", ")}`,
    );
    // Stable explicit name: the Next server bundle can hand back a structurally
    // identical class from a different module instance, so consumers match on
    // `name` as well as `instanceof`.
    this.name = "TaskStateActionRevisionError";
    this.revision = revision;
    this.offending = offending;
  }
}

/**
 * Every action's `expectedRevision` must equal the DTO's own `revision`.
 *
 * Kept as a PRODUCER-side pre-serialize check: something assembling a DTO gets
 * a typed error naming every offending action, before the value ever reaches a
 * schema. It is no longer the enforcement point — a parsed `TaskStateDto` has
 * already been through {@link actionsMustBindToRevision}, so this never throws
 * for one — which is exactly why it may be forgotten without opening a hole.
 */
export function assertActionsBoundToRevision(dto: TaskStateDto): void {
  const offending = dto.availableActions.filter((a) => a.expectedRevision !== dto.revision);
  if (offending.length > 0) throw new TaskStateActionRevisionError(dto.revision, offending);
}

// ---------------------------------------------------------------------------
// Card projection
// ---------------------------------------------------------------------------

/**
 * The subset a task CARD carries — sidebar rows, dashboard tiles, task-list
 * deltas. Enough to render the tone and the whole badge row (see
 * `./presentation.ts`), and nothing else.
 *
 * Two properties are deliberate and load-bearing:
 *
 * 1. **No exact owner refs.** A card never carries `currentPlanId`,
 *    `activePlanValidationRoundId`, `activeResultValidationRoundId`,
 *    `deliverableReviewOwner`, `pendingUserQuestionIds` or
 *    `pendingRuntimeInputEffectIds`. A card is a
 *    render input, not an action surface: offering an action needs the exact
 *    owner and the DB-consistent read that produced it, and a list endpoint
 *    returning hundreds of cards cannot make that promise for each one.
 * 2. **Date-free by construction.** No `phaseChangedAt`, no `finishedAt`. That
 *    is what lets the `/ws/user` frame survive a plain `JSON.parse` with no
 *    date coercion at all (see `taskStateChangedSignalSchema` in
 *    `./external.ts`). A test pins the date-freeness, so adding a timestamp
 *    here forces an explicit decision about that wire rather than silently
 *    breaking it.
 *
 * Built with `.pick()` off `taskStateBaseSchema` so a renamed field is a compile
 * error rather than a silently absent card key — and off the BASE, never the
 * public `taskStateSchema`: `.pick()` on a refined object throws at runtime in
 * zod 4 ("cannot be used on object schemas containing refinements"), which
 * typechecks green and takes the module out on load. The card carries both
 * `outcome` and `closure`, so {@link outcomeMustAgreeWithClosure} is re-applied
 * here explicitly rather than assumed to survive the projection.
 */
export const taskStateCardProjectionSchema = taskStateBaseSchema
  .pick({
    revision: true,
    cycle: true,
    phase: true,
    outcome: true,
    closure: true,
    planGate: true,
    assessMode: true,
    attention: true,
    activity: true,
    mode: true,
    health: true,
    pausedBy: true,
  })
  .extend({ paused: z.boolean() })
  .strict()
  .superRefine(outcomeMustAgreeWithClosure);
export type TaskStateCardProjection = z.infer<typeof taskStateCardProjectionSchema>;

/** The card projection's field list, frozen for the completeness test. */
export const TASK_STATE_CARD_FIELDS = [
  "revision",
  "cycle",
  "phase",
  "outcome",
  "closure",
  "planGate",
  "assessMode",
  "attention",
  "activity",
  "mode",
  "health",
  "pausedBy",
] as const satisfies readonly (keyof TaskState)[];

/**
 * Narrow a full state to its card projection. A pure field copy — it never
 * re-derives, recomputes or infers anything, so a card and the DTO it came from
 * can never disagree.
 */
export function projectTaskStateToCard(state: TaskState): TaskStateCardProjection {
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

// ---------------------------------------------------------------------------
// TaskViews envelope and revision ordering
// ---------------------------------------------------------------------------

/** The refusal message every revision-skewed state envelope carries. */
export const TASK_STATE_REVISION_SKEW_MESSAGE = "envelope revision must equal state.revision";

/**
 * Every state envelope duplicates `revision` — once on the envelope so a
 * receiver can order frames without parsing the body, and once inside `state`.
 * This refinement is what makes the duplication safe.
 *
 * **It belongs in the SCHEMAS, not in a helper a parser can forget to call.** A
 * skewed frame is not a cosmetic inconsistency: `{ revision: 5, state: {
 * revision: 3, … } }` is ordered as revision 5 by
 * {@link applyTaskStateEnvelope} and then applies a revision-3 body over a
 * cached revision 4 — the precise state regression the envelope exists to
 * prevent. A frame that cannot be trusted to order itself is dropped, and the
 * reconnect full-snapshot heal recovers the truth.
 *
 * Shared by the `/ws/ui` envelope here and the `/ws/user` signal in
 * `./external.ts`, so the two sockets cannot drift on the rule.
 */
export function revisionsMustAgree(
  value: { revision: number; state: { revision: number } },
  ctx: z.RefinementCtx,
): void {
  if (value.revision === value.state.revision) return;
  ctx.addIssue({
    code: "custom",
    path: ["revision"],
    message: `${TASK_STATE_REVISION_SKEW_MESSAGE} (envelope ${String(value.revision)}, body ${String(value.state.revision)})`,
  });
}

/**
 * The per-task state slice pushed over `/ws/ui`.
 *
 * **This is the POST-`SuperJSON.parse` shape.** `/ws/ui` does not transport
 * this object as plain JSON: `taskViewsMessageSchema.patch`
 * (`lib/ui-event-wire.ts:800`) is an opaque superjson STRING, and the browser
 * deserializes it before merging into the `task.snapshot` cache. Superjson
 * preserves `Date`, so by the time this schema applies, `phaseChangedAt` and
 * `finishedAt` are real `Date`s — hence the Date-bearing `taskStateSchema`
 * here. Applying it to a raw `JSON.parse` result would fail, correctly.
 *
 * Contrast `/ws/user`, which is plain JSON and therefore carries the date-free
 * card projection instead.
 *
 * The envelope's `revision` and `state.revision` must be equal, and the SCHEMA
 * enforces it — see {@link revisionsMustAgree}.
 */
export const taskViewsStateEnvelopeSchema = z
  .object({
    taskId: z.string().min(1),
    /** Mirrors `state.revision`; present on the envelope so a receiver can order without parsing the body. */
    revision: z.number().int().min(1),
    state: taskStateSchema,
  })
  .strict()
  .superRefine(revisionsMustAgree);

/** What a receiver should do with an incoming envelope. */
export type TaskStateEnvelopeDecision = "apply" | "ignore_stale" | "ignore_equal";

/**
 * Decide whether to apply an incoming state payload over what the client
 * already holds.
 *
 * - strictly newer revision → `apply`
 * - equal revision → `ignore_equal` (idempotent; a duplicate publication is
 *   allowed by design, so this must not be treated as an error)
 * - older revision → `ignore_stale`
 * - nothing held yet → `apply`
 *
 * This is what makes out-of-order and duplicated delivery harmless. Instance-
 * local TaskViews batching is an optimization; a reversed pair of patches
 * arriving in the wrong order must not regress the rendered state, and a
 * reconnect full-snapshot heal must win over any older buffered patch.
 */
export function applyTaskStateEnvelope(
  current: { revision: number } | null,
  incoming: { revision: number },
): TaskStateEnvelopeDecision {
  if (current === null) return "apply";
  if (incoming.revision > current.revision) return "apply";
  if (incoming.revision === current.revision) return "ignore_equal";
  return "ignore_stale";
}
