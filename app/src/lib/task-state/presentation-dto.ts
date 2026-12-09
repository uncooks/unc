import { z } from "zod";
import {
  actionOwnerMustMatchKind,
  taskActionKindSchema,
  taskActionOwnerKindSchema,
  type TaskStateDto,
} from "@/lib/task-state/dto";
import type { TaskEntity } from "@/lib/task-state/entity";
import { taskActivityFromFacts } from "@/lib/task-state/presentation";
import {
  canonicalizeActivity,
  canonicalizeAttention,
  canonicalizeMode,
} from "@/lib/task-state/sets";
import { outcomeMustAgreeWithClosure, taskStateBaseSchema } from "@/lib/task-state/state";

/** Exact owner identity offered to a client. Lifecycle revisions are private. */
export const taskAvailableActionSchema = z
  .object({
    kind: taskActionKindSchema,
    ownerKind: taskActionOwnerKindSchema,
    ownerId: z.string().min(1).nullable(),
  })
  .strict()
  .superRefine(actionOwnerMustMatchKind);

export type TaskAvailableAction = z.infer<typeof taskAvailableActionSchema>;

export const taskActionsEnvelopeSchema = z
  .object({
    viewVersion: z.number().int().positive(),
    availableActions: z.array(taskAvailableActionSchema),
  })
  .strict();

export function toTaskAvailableAction(action: TaskStateDto["availableActions"][number]) {
  return taskAvailableActionSchema.parse({
    kind: action.kind,
    ownerKind: action.ownerKind,
    ownerId: action.ownerId,
  });
}

const taskPresentationBaseSchema = taskStateBaseSchema.pick({
  cycle: true,
  phase: true,
  outcome: true,
  closure: true,
  planGate: true,
  assessMode: true,
  attention: true,
  activity: true,
  mode: true,
  phaseChangedAt: true,
  finishedAt: true,
  pausedAt: true,
  pausedBy: true,
  health: true,
});

export const taskPresentationStateSchema = taskPresentationBaseSchema
  .strict()
  .superRefine(outcomeMustAgreeWithClosure);
export type TaskPresentationState = z.infer<typeof taskPresentationStateSchema>;

/** Build the action-free compatibility state carried by task snapshots. */
export function taskPresentationStateFromEntity(entity: TaskEntity): TaskPresentationState {
  return taskPresentationStateSchema.parse({
    cycle: entity.cycle,
    phase: entity.phase,
    outcome: entity.outcome,
    closure: entity.closure,
    planGate: entity.planGate,
    assessMode: entity.assessMode,
    attention: canonicalizeAttention([
      ...(entity.openUserQuestion ? (["user_question"] as const) : []),
      ...(entity.findingDecisionNeeded ? (["finding_decision"] as const) : []),
      ...(entity.reviewTargetId !== null ? (["deliverable_review"] as const) : []),
      ...(entity.degraded || entity.hasAmbiguousRuntimeInputEffect || entity.codeTargetPushRefused
        ? (["recovery"] as const)
        : []),
    ]),
    activity: canonicalizeActivity(taskActivityFromFacts(entity)),
    mode: canonicalizeMode([
      ...(entity.quotaPausedUntil !== null ? (["quota_paused"] as const) : []),
      ...(entity.followup ? (["followup"] as const) : []),
    ]),
    phaseChangedAt: entity.phaseChangedAt,
    finishedAt: entity.finishedAt,
    pausedAt: entity.pausedAt,
    pausedBy: entity.pausedBy,
    health: entity.degraded ? "degraded" : "healthy",
  });
}

export const taskPresentationSchema = taskPresentationBaseSchema
  .extend({ availableActions: z.array(taskAvailableActionSchema) })
  .strict()
  .superRefine(outcomeMustAgreeWithClosure);

export type TaskPresentation = z.infer<typeof taskPresentationSchema>;

export function toTaskPresentation(state: TaskStateDto): TaskPresentation {
  return taskPresentationSchema.parse({
    cycle: state.cycle,
    phase: state.phase,
    outcome: state.outcome,
    closure: state.closure,
    planGate: state.planGate,
    assessMode: state.assessMode,
    attention: state.attention,
    activity: state.activity,
    mode: state.mode,
    phaseChangedAt: state.phaseChangedAt,
    finishedAt: state.finishedAt,
    pausedAt: state.pausedAt,
    pausedBy: state.pausedBy,
    health: state.health,
    availableActions: state.availableActions.map(toTaskAvailableAction),
  });
}
