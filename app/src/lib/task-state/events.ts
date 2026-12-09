import { z } from "zod";
import { revisionsMustAgree, taskStateCardProjectionSchema } from "@/lib/task-state/dto";
import type { TaskState } from "@/lib/task-state/state";
import { storedTransitionGuardIdSchema } from "@/lib/task-state/historical-transition-guards";

// ---------------------------------------------------------------------------
// Changed axes
// ---------------------------------------------------------------------------

/**
 * Fields that identify a snapshot rather than describe it. A transition always
 * produces a new `revision` and `transitionId`, so listing them as "changed"
 * would be noise; `commandId` and the initialization provenance describe where
 * the row came from, not what moved.
 */
type TaskStateIdentityField = "revision" | "transitionId";

/** Everything else — the fields a transition can actually move. */
type MutableTaskStateField = Exclude<keyof TaskState, TaskStateIdentityField>;

/**
 * Every axis a transition may report as changed.
 *
 * `satisfies readonly MutableTaskStateField[]` catches a typo or a removed
 * field; {@link TASK_STATE_AXIS_COVERAGE} catches the other direction — a newly
 * added state field that nobody listed here.
 */
export const taskStateAxisEnum = [
  "phase",
  "cycle",
  "outcome",
  "closure",
  "planGate",
  "assessMode",
  "attention",
  "activity",
  "mode",
  "currentPlanId",
  "activePlanValidationRoundId",
  "activeResultValidationRoundId",
  "deliverableReviewOwner",
  "pendingUserQuestionIds",
  "pendingRuntimeInputEffectIds",
  "codeTargetRecoveryRef",
  "phaseChangedAt",
  "finishedAt",
  "pausedAt",
  "pausedBy",
  "health",
] as const satisfies readonly MutableTaskStateField[];
export type TaskStateAxis = (typeof taskStateAxisEnum)[number];
export const taskStateAxisSchema = z.enum(taskStateAxisEnum);

type TypesAreEqual<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never;

/**
 * Compile-time proof that `taskStateAxisEnum` is EXACTLY the set of mutable
 * state fields — no missing axis, no stale one. Add a field to `TaskState` and
 * this stops compiling until the axis list is updated.
 */
export const TASK_STATE_AXIS_COVERAGE: TypesAreEqual<TaskStateAxis, MutableTaskStateField> = true;

// ---------------------------------------------------------------------------
// The sole new writable event
// ---------------------------------------------------------------------------

/**
 * The one revision every task starts from.
 *
 * `revision` is a task-local monotonic counter that starts at 1 and every
 * committed transition increments by exactly one (§3). It is NOT reset by a
 * cycle bump: a cycle-2 error retry continues the same counter. So revision 1
 * is the one and only revision that can have no predecessor, and it is the
 * property that identifies the baseline transition — not `cycle`, and not
 * `initializedBy`, which the card projection does not even carry.
 */
export const TASK_STATE_BASELINE_REVISION = 1;

/** The refusal message a transition carries when it misuses the null predecessor. */
export const TASK_STATE_TRANSITION_BASELINE_MESSAGE =
  "previousRevision must be null exactly at the baseline revision 1";

/** The refusal message a transition with a non-adjacent predecessor carries. */
export const TASK_STATE_TRANSITION_ADJACENCY_MESSAGE =
  "previousRevision must be exactly revision - 1";

/**
 * `previousRevision` is `null` **iff** this is the baseline transition, and is
 * otherwise the immediately preceding revision — no gaps, ever.
 *
 * Revisions are per-task monotonic and every committed transition advances them
 * by one, so a gap is not a cosmetic inconsistency: it is proof that an event
 * was lost, reordered or fabricated. A consumer that folds transitions in
 * arrival order would silently apply a revision-7 body on top of revision 4 and
 * report a coherent-looking history that never happened. `previousRevision`
 * exists to make that detectable, and it can only do so if a non-adjacent value
 * is a decode failure rather than a warning nobody reads.
 *
 * `previousRevision >= revision` is included in "non-adjacent" on purpose — a
 * predecessor at or beyond its own successor is a backwards edge.
 *
 * **Baseline is keyed on `revision === 1`.** A task's first transition is its
 * cycle-1 creation at revision 1; the offline backfill emits a SNAPSHOT and
 * never a transition (`./backfill.ts`), so a backfilled task's first transition
 * event is revision 2 with `previousRevision: 1` — adjacent to the backfilled
 * baseline, not itself a baseline. `cycle` is the wrong key for the same reason:
 * a cycle-2 retry's first transition sits at some revision far above 1 and has a
 * perfectly ordinary predecessor.
 *
 * **It lives in the SCHEMA, not in a helper an emitter can forget** — the same
 * argument as {@link revisionsMustAgree} and `actionsMustBindToRevision`.
 */
export function previousRevisionMustBeAdjacent(
  value: { revision: number; previousRevision: number | null },
  ctx: z.RefinementCtx,
): void {
  const isBaseline = value.revision === TASK_STATE_BASELINE_REVISION;
  if (value.previousRevision === null) {
    if (isBaseline) return;
    ctx.addIssue({
      code: "custom",
      path: ["previousRevision"],
      message: `${TASK_STATE_TRANSITION_BASELINE_MESSAGE} (revision ${String(value.revision)})`,
    });
    return;
  }
  if (isBaseline) {
    ctx.addIssue({
      code: "custom",
      path: ["previousRevision"],
      message: `${TASK_STATE_TRANSITION_BASELINE_MESSAGE} (got ${String(value.previousRevision)})`,
    });
    return;
  }
  if (value.previousRevision === value.revision - 1) return;
  ctx.addIssue({
    code: "custom",
    path: ["previousRevision"],
    message: `${TASK_STATE_TRANSITION_ADJACENCY_MESSAGE} (previous ${String(value.previousRevision)}, revision ${String(value.revision)})`,
  });
}

/**
 * The unrefined shape of {@link taskStateTransitionEventSchema}.
 *
 * Exported for the same reason `taskStateBaseSchema` is: a refined schema
 * THROWS on `.pick()` / `.omit()`, and `.extend()` silently keeps the
 * refinements, so any future derivation must start here and re-apply the rules
 * it wants exactly once rather than inheriting them invisibly.
 */
export const taskStateTransitionEventBaseSchema = z
  .object({
    type: z.literal("TaskStateTransition"),
    transitionId: z.ulid(),
    commandId: z.string().min(1).nullable(),
    previousRevision: z.number().int().min(1).nullable(),
    revision: z.number().int().min(1),
    changedAxes: z.array(taskStateAxisSchema),
    state: taskStateCardProjectionSchema,
    guardId: storedTransitionGuardIdSchema.nullable(),
  })
  .strict();

/**
 * The one event payload new code writes for a state change.
 *
 * `state` is the CARD projection, not the full state: the transcript needs to
 * render what changed, not to become a second copy of the authoritative
 * snapshot. Readers that need exact owner refs read the DTO at the revision
 * this event names.
 *
 * The event names its revision **twice** — once on the event, so a consumer can
 * order and de-duplicate without projecting the body, and once inside `state`.
 * That duplication is safe only because the schema refuses a payload where the
 * two disagree: the shared {@link revisionsMustAgree} refinement, the same one
 * both `/ws` state envelopes use, so the transcript and the sockets cannot drift
 * on the rule. A skewed event would be filed under one revision and rendered
 * from another.
 *
 * `previousRevision` is null **iff** `revision === 1` and is otherwise exactly
 * `revision - 1` ({@link previousRevisionMustBeAdjacent}).
 * `commandId` names the mutation request that emitted the event. `guardId` is
 * null for a same-phase transition, which crosses no edge in the phase matrix.
 */
export const taskStateTransitionEventSchema = taskStateTransitionEventBaseSchema
  .superRefine(revisionsMustAgree)
  .superRefine(previousRevisionMustBeAdjacent);
export type TaskStateTransitionEvent = z.infer<typeof taskStateTransitionEventSchema>;

/** Status labels used by development fixtures and transcript projections. */
export const LEGACY_DECODE_ONLY_taskStatusEnum = [
  "created",
  "planning",
  "running",
  "review",
  "completed",
  "cancelled",
  "failed",
] as const;
export type LegacyTaskStatus = (typeof LEGACY_DECODE_ONLY_taskStatusEnum)[number];
