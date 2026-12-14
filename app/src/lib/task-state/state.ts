/**
 * The composite task-state snapshot.
 *
 * Read this revisioned object to render or gate on current task state.
 * Do not infer the state from the latest plan, todo, event, or artifact.
 *
 * Two variants exist and they are NOT interchangeable:
 *
 * - `taskStateSchema` — the in-process / superjson shape. `phaseChangedAt` and
 *   `finishedAt` are real `Date`s. Use this inside the control plane, in
 *   superjson-serialized tRPC/TaskViews payloads, and anywhere a `Date`
 *   survives the transport.
 * - `taskStateJsonSchema` — the plain-JSON transport shape. The same fields with
 *   ISO-8601 strings for those two timestamps. Use this for REST bodies, MCP
 *   tool results, WebSocket frames and jsonb columns.
 *
 * Pick the variant explicitly per external surface. No surface may nest
 * the `Date`-bearing schema inside a plain-JSON frame: `JSON.stringify` would
 * silently produce the JSON shape while the declared contract claimed the
 * `Date` shape, and the receiving `taskStateSchema.parse` would fail at
 * runtime instead of at review time.
 */

import { z } from "zod";
import {
  assessModeSchema,
  planGateSchema,
  taskClosureSchema,
  taskOutcomeSchema,
  taskPhaseSchema,
  taskStateHealthSchema,
  type TaskClosure,
  type TaskOutcome,
} from "@/lib/task-state/axes";
import {
  storedTaskStateMustBeValid,
  taskStateEntityMustBeValid,
} from "@/lib/task-state/invariants";
import {
  activityArraySchema,
  attentionArraySchema,
  canonicalIdListSchema,
  modeArraySchema,
} from "@/lib/task-state/sets";

/**
 * Which KIND of row a deliverable review is about. A review owner is genuinely
 * polymorphic: a code validation the agent produced, or a PR artifact.
 */
export const taskStateDeliverableReviewOwnerKindEnum = [
  "code_validation",
  "pr_artifact",
  "result_attempt",
] as const;
export type TaskStateDeliverableReviewOwnerKind =
  (typeof taskStateDeliverableReviewOwnerKindEnum)[number];

/** The exact row under deliverable review, including its row category. */
export const taskStateDeliverableReviewOwnerSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("code_validation"), id: z.string().min(1) }).strict(),
  z.object({ kind: z.literal("pr_artifact"), id: z.string().min(1) }).strict(),
  z.object({ kind: z.literal("result_attempt"), id: z.string().min(1) }).strict(),
]);
export type TaskStateDeliverableReviewOwner = z.infer<typeof taskStateDeliverableReviewOwnerSchema>;

/**
 * Fields shared by both variants. Split out so the `Date`-bearing and
 * ISO-string variants provably differ in exactly the two timestamp fields.
 */
const taskStateCommonShape = {
  /**
   * Task-local monotonic counter. Every committed transition increments it by
   * one. Clients apply only strictly-newer revisions and treat an equal
   * revision as idempotent. Distinct from the project card cursor and from the
   * chat `latestEventId` journal cursor.
   */
  revision: z.number().int().min(1),
  /**
   * Which run of this task the snapshot belongs to. `1` for a new task; only a
   * same-task error retry or success follow-up increments it. Cleanup effects
   * compare it so delayed work cannot touch a reopened task.
   */
  cycle: z.number().int().min(1),

  phase: taskPhaseSchema,
  /** Non-null exactly when `phase === "closed"`. */
  outcome: taskOutcomeSchema.nullable(),
  /** Non-null exactly when `phase === "closed"`; its `outcome` must equal `outcome`. */
  closure: taskClosureSchema.nullable(),
  planGate: planGateSchema,
  assessMode: assessModeSchema,

  /** Canonical set axes — see `./sets.ts`. Enforced canonical, never repaired here. */
  attention: attentionArraySchema,
  activity: activityArraySchema,
  mode: modeArraySchema,

  /** Stable identity of the transition that produced this revision. */
  transitionId: z.ulid(),

  /**
   * Singular exact refs for SERIALIZED owners — at most one can be current at a
   * time, so a scalar ref is correct and a stale ref is detectable.
   * A validation ref is current only while the referenced validation's stored
   * validator execution generation still matches its agent owner.
   */
  currentPlanId: z.string().min(1).nullable(),
  activePlanValidationRoundId: z.string().min(1).nullable(),
  activeResultValidationRoundId: z.string().min(1).nullable(),
  /** Exact row under review. Running code validation remains a separate ref. */
  deliverableReviewOwner: taskStateDeliverableReviewOwnerSchema.nullable(),

  /**
   * Canonical id arrays for CONCURRENT owners — many can be open at once, so
   * the whole array is recomputed under the task lock whenever one changes.
   */
  pendingUserQuestionIds: canonicalIdListSchema,
  pendingRuntimeInputEffectIds: canonicalIdListSchema,

  /** A refused target push belongs to this task's current checkout lease. */
  codeTargetRecoveryRef: z
    .object({ kind: z.literal("code_target_push_refused"), taskId: z.string().min(1) })
    .strict()
    .optional(),

  health: taskStateHealthSchema,
} as const;

// ---------------------------------------------------------------------------
// The one fact written twice: `outcome` and `closure.outcome`
// ---------------------------------------------------------------------------

/** The refusal message every self-contradicting outcome/closure pair carries. */
export const TASK_STATE_OUTCOME_AGREEMENT_MESSAGE =
  "outcome and closure.outcome are the same fact and must agree";

/**
 * `outcome` and `closure.outcome` must be the same value, and must be present
 * or absent together.
 *
 * The composite state records how a task ended in two places — the scalar
 * `outcome` axis every filter and card reads, and the `{ outcome, cause }`
 * closure record every renderer reads. That duplication is deliberate (a filter
 * must not have to reach into a nested object) but it means a payload can state
 * the fact twice and disagree with itself: `outcome: "success"` beside
 * `closure: { outcome: "error", cause: "runtime" }` renders as a failure and
 * filters as a success, and BOTH readers are behaving correctly.
 *
 * **So it is a DECODE failure, not an invariant-checker finding.** The
 * structural invariant `closed_requires_cause_matching_outcome` still reports it
 * for states built in-process that never round-trip a parse, but a value that
 * survived `.parse()` must already be safe to act on — which is only true if
 * every wire boundary refuses the contradiction itself. Exported as a named
 * function precisely so every derived schema applies the SAME rule rather than
 * restating it; see {@link taskStateBaseSchema} for why each derivation applies
 * it explicitly instead of relying on inheritance.
 *
 * The `cause`-belongs-to-`outcome` half of the rule is already structural — the
 * `taskClosureSchema` discriminated union in `./axes.ts` owns it — so this
 * refinement deliberately checks only the agreement of the two `outcome`s.
 */
export function outcomeMustAgreeWithClosure(
  value: {
    outcome: TaskOutcome | null;
    closure: TaskClosure | null;
    phase?: string;
    pausedAt?: Date | string | null;
    pausedBy?: string | null;
    paused?: boolean;
  },
  ctx: z.RefinementCtx,
): void {
  if ("pausedAt" in value || "paused" in value) {
    const paused = "pausedAt" in value ? value.pausedAt !== null : value.paused === true;
    if (paused !== (value.pausedBy !== null && value.pausedBy !== undefined))
      ctx.addIssue({
        code: "custom",
        path: ["pausedBy"],
        message: "pause timestamp and pausedBy must be present together",
      });
    if (paused && value.phase === "closed")
      ctx.addIssue({
        code: "custom",
        path: ["pausedAt"],
        message: "closed tasks cannot be paused",
      });
  }
  if (value.outcome === null) {
    if (value.closure === null) return;
    ctx.addIssue({
      code: "custom",
      path: ["closure"],
      message: `${TASK_STATE_OUTCOME_AGREEMENT_MESSAGE}: outcome is null but closure says ${value.closure.outcome}`,
    });
    return;
  }
  if (value.closure === null) {
    ctx.addIssue({
      code: "custom",
      path: ["closure"],
      message: `${TASK_STATE_OUTCOME_AGREEMENT_MESSAGE}: outcome is ${value.outcome} but closure is null`,
    });
    return;
  }
  if (value.closure.outcome === value.outcome) return;
  ctx.addIssue({
    code: "custom",
    path: ["closure", "outcome"],
    message: `${TASK_STATE_OUTCOME_AGREEMENT_MESSAGE}: outcome is ${value.outcome} but closure says ${value.closure.outcome}`,
  });
}

// ---------------------------------------------------------------------------
// The two transport variants
// ---------------------------------------------------------------------------

/**
 * The UNREFINED in-process object. **Every derivation starts here.**
 *
 * The split is not stylistic — zod 4 (4.4.3) makes a refined object schema a
 * hostile derivation base in two distinct ways, and both were verified against
 * the pinned version rather than assumed:
 *
 * 1. **`.pick()` / `.omit()` THROW** on a schema carrying refinements ("cannot
 *    be used on object schemas containing refinements"). That is a runtime
 *    throw, not a type error, so a module that picks off a refined schema
 *    typechecks green and explodes on load. `taskStateCardProjectionSchema`
 *    picks, so this rules the refined schema out outright.
 * 2. **`.extend()` KEEPS refinements, and re-applying one duplicates it.** So
 *    extending the refined schema and then explicitly applying the shared rule
 *    — the obvious defensive move — reports every violation twice. Extending it
 *    and NOT applying the rule works today but makes each surface's enforced set
 *    implicit, one upstream edit away from silently changing.
 *
 * Deriving from this unrefined base and applying each shared refinement exactly
 * once makes both failure modes impossible and puts every surface's rule set in
 * plain sight at the surface. `dto.ts` and `external.ts` both do exactly that,
 * and a test in `dto.test.ts` pins the two zod behaviours so a version bump that
 * changes either one fails there.
 */
export const taskStateBaseSchema = z
  .object({
    ...taskStateCommonShape,
    /** When the task last entered its current `phase`. DB clock, never a process clock. */
    phaseChangedAt: z.date(),
    /** Non-null exactly when `phase === "closed"`. */
    finishedAt: z.date().nullable(),
    pausedAt: z.date().nullable(),
    pausedBy: z.string().min(1).nullable(),
  })
  .strict();

/** In-process / superjson shape: real `Date`s. The public, fully-refined variant. */
export const taskStateSchema = taskStateBaseSchema
  .superRefine(outcomeMustAgreeWithClosure)
  .superRefine(storedTaskStateMustBeValid)
  .superRefine(taskStateEntityMustBeValid);
export type TaskState = z.infer<typeof taskStateSchema>;

/** The UNREFINED plain-JSON object. Derivation base — see {@link taskStateBaseSchema}. */
export const taskStateJsonBaseSchema = z
  .object({
    ...taskStateCommonShape,
    phaseChangedAt: z.iso.datetime(),
    finishedAt: z.iso.datetime().nullable(),
    pausedAt: z.iso.datetime().nullable(),
    pausedBy: z.string().min(1).nullable(),
  })
  .strict();

/** Plain-JSON transport shape: ISO-8601 strings for the two timestamps. */
export const taskStateJsonSchema = taskStateJsonBaseSchema
  .superRefine(outcomeMustAgreeWithClosure)
  .superRefine(storedTaskStateMustBeValid)
  .superRefine(taskStateEntityMustBeValid);
export type TaskStateJson = z.infer<typeof taskStateJsonSchema>;

/** `TaskState` → plain-JSON shape. Total and lossless. */
export function toTaskStateJson(state: TaskState): TaskStateJson {
  return {
    ...state,
    phaseChangedAt: state.phaseChangedAt.toISOString(),
    pausedAt: state.pausedAt?.toISOString() ?? null,
    finishedAt: state.finishedAt === null ? null : state.finishedAt.toISOString(),
  };
}

/** Plain-JSON shape → `TaskState`. Inverse of `toTaskStateJson`. */
export function fromTaskStateJson(json: TaskStateJson): TaskState {
  return {
    ...json,
    phaseChangedAt: new Date(json.phaseChangedAt),
    pausedAt: json.pausedAt === null ? null : new Date(json.pausedAt),
    finishedAt: json.finishedAt === null ? null : new Date(json.finishedAt),
  };
}

// ---------------------------------------------------------------------------
// Task configuration context
// ---------------------------------------------------------------------------

/**
 * The independent task-configuration axes an invariant check needs. Declared
 * locally as `as const` arrays MIRRORING `server/db/schema.ts` rather than
 * imported from it: this module must stay free of any value import from
 * `@/server/**` so the browser and the offline backfill can both load it.
 * Keep these lists in sync with the task policy enums in `server/db/schema.ts`.
 */
export const taskStateContextKindEnum = ["regular", "manager", "goal", "collab"] as const;
export const taskStateContextDeliveryCodeEnum = ["required", "not_required"] as const;
export const taskStateContextOriginEnum = ["ui", "channel"] as const;

export const taskStateContextSchema = z
  .object({
    kind: z.enum(taskStateContextKindEnum),
    deliveryCode: z.enum(taskStateContextDeliveryCodeEnum),
    origin: z.enum(taskStateContextOriginEnum),
  })
  .strict();
export type TaskStateContext = z.infer<typeof taskStateContextSchema>;
