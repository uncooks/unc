import { z } from "zod";
import { taskSourceSchema } from "@/lib/task-source";
import {
  assessModeSchema,
  planGateSchema,
  taskClosureSchema,
  taskOutcomeSchema,
  taskPhaseSchema,
} from "@/lib/task-state/axes";
import { outcomeMustAgreeWithClosure } from "@/lib/task-state/state";

export const TASK_BRIEF_EXCERPT_MAX_LENGTH = 200;

export const taskBriefExcerptSchema = z
  .string()
  .refine((value) => Array.from(value).length <= TASK_BRIEF_EXCERPT_MAX_LENGTH, {
    message: `briefExcerpt must contain at most ${String(TASK_BRIEF_EXCERPT_MAX_LENGTH)} Unicode characters`,
  })
  .nullable();

/**
 * A failed CI outcome for the task's PR head on its way to the coordinator:
 * `preparing` while the head settles (debounce, inventory read, log upload),
 * `sending` while its admitted delivery is open.
 */
export const ciOutcomeHandoffSchema = z
  .object({
    headSha: z.string().min(1),
    stage: z.enum(["preparing", "sending"]),
  })
  .strict();
export type CiOutcomeHandoff = z.infer<typeof ciOutcomeHandoffSchema>;

const taskEntityShape = {
  id: z.string().min(1),
  projectId: z.string().min(1),
  number: z.number().int().positive(),
  slug: z.string().min(1),
  kind: z.enum(["regular", "manager", "goal", "collab"]),
  source: taskSourceSchema,
  loopId: z.string().min(1).nullable(),
  title: z.string().max(200),
  briefExcerpt: taskBriefExcerptSchema,
  deliveryCode: z.enum(["required", "not_required"]),
  createdBy: z.string().min(1),
  participantUserIds: z.array(z.string().min(1)),
  relatedTaskId: z.string().min(1).nullable(),
  labelId: z.string().min(1).nullable(),
  textSeq: z.number().int().nonnegative(),
  goalTaskId: z.string().min(1).nullable(),
  parentTaskId: z.string().min(1).nullable(),
  userManaged: z.boolean(),
  errorArchived: z.boolean(),
  promotedToBacklogAt: z.date().nullable(),
  progressPct: z.number().int().min(0).max(100).nullable(),
  progressNote: z.string().nullable(),
  cycle: z.number().int().positive(),
  phase: taskPhaseSchema,
  outcome: taskOutcomeSchema.nullable(),
  closure: taskClosureSchema.nullable(),
  planGate: planGateSchema,
  assessMode: assessModeSchema,
  phaseChangedAt: z.date(),
  finishedAt: z.date().nullable(),
  pausedAt: z.date().nullable(),
  pausedBy: z.string().min(1).nullable(),
  agentWorking: z.boolean(),
  agentDreaming: z.boolean(),
  agentSlotWaiting: z.boolean(),
  degraded: z.boolean(),
  codeTargetPushRefused: z.boolean(),
  openUserQuestion: z.boolean(),
  findingDecisionNeeded: z.boolean(),
  ciRunning: z.boolean(),
  hasAmbiguousRuntimeInputEffect: z.boolean(),
  planValidationRunning: z.boolean(),
  codeValidationRunning: z.boolean(),
  quotaPausedUntil: z.date().nullable(),
  followup: z.boolean(),
  reviewTargetId: z.string().min(1).nullable(),
  agentInputPending: z.boolean(),
  resultValidationOwed: z.boolean(),
  reviewChecksPending: z.boolean(),
  ciReportDueBy: z.date().nullable(),
  ciOutcomeHandoff: ciOutcomeHandoffSchema.nullable(),
  version: z.number().int().nonnegative().nullable(),
  updatedAt: z.date(),
} as const;

function taskEntityMustBeCoherent(
  value: {
    phase: z.infer<typeof taskPhaseSchema>;
    outcome: z.infer<typeof taskOutcomeSchema> | null;
    closure: z.infer<typeof taskClosureSchema> | null;
    finishedAt: Date | null;
    pausedAt: Date | null;
    pausedBy: string | null;
  },
  ctx: z.RefinementCtx,
): void {
  outcomeMustAgreeWithClosure(value, ctx);
  const closed = value.phase === "closed";
  if (closed !== (value.outcome !== null) || closed !== (value.finishedAt !== null)) {
    ctx.addIssue({
      code: "custom",
      path: ["phase"],
      message: "closed phase must agree with outcome and finishedAt",
    });
  }
}

/**
 * FNV-1a hash of the entity's sorted field names. Persisted client caches fold
 * it into their buster, so renaming or adding a field discards rows of the old
 * shape.
 */
export const TASK_ENTITY_SHAPE_FINGERPRINT = (() => {
  let hash = 0x811c9dc5;
  for (const char of Object.keys(taskEntityShape).sort().join(",")) {
    hash ^= char.charCodeAt(0);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
})();

/** The canonical in-process task entity carried by every card-shaped read. */
export const taskEntitySchema = z
  .object(taskEntityShape)
  .strict()
  .superRefine(taskEntityMustBeCoherent);
export type TaskEntity = z.infer<typeof taskEntitySchema>;

const taskEntityJsonShape = {
  ...taskEntityShape,
  promotedToBacklogAt: z.coerce.date().nullable(),
  phaseChangedAt: z.coerce.date(),
  finishedAt: z.coerce.date().nullable(),
  pausedAt: z.coerce.date().nullable(),
  quotaPausedUntil: z.coerce.date().nullable(),
  ciReportDueBy: z.coerce.date().nullable(),
  updatedAt: z.coerce.date(),
} as const;

/** Plain JSON decoder for the same entity. Date fields arrive as ISO strings. */
export const taskEntityJsonSchema = z
  .object(taskEntityJsonShape)
  .strict()
  .superRefine(taskEntityMustBeCoherent);

/** Fields carried by a change frame. The envelope owns the version pair. */
export const taskEntityPatchJsonSchema = z
  .object(taskEntityJsonShape)
  .omit({ version: true })
  .partial()
  .strict();
