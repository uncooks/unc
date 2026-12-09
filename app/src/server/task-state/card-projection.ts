import { taskEntityJsonSchema, taskEntitySchema, type TaskEntity } from "@/lib/task-state/entity";
import {
  completeTaskEntityRecomputeSelect,
  decodeReviewChecks,
  type EntityReviewChecks,
} from "@/server/task-state/entity-recompute";
import { InvalidTaskStateProjectionError } from "@/server/task-state/query";

const taskEntitySelect = completeTaskEntityRecomputeSelect;

/**
 * Canonical entity select. The correlated fragments come from the same builder
 * used by mutation-time recompute, so bulk readers do not maintain a second
 * definition of the live fields.
 */
export const compositeTaskEntitySelect = {
  id: taskEntitySelect.entityId,
  projectId: taskEntitySelect.entityProjectId,
  number: taskEntitySelect.entityNumber,
  slug: taskEntitySelect.entitySlug,
  kind: taskEntitySelect.entityKind,
  source: taskEntitySelect.entitySource,
  loopId: taskEntitySelect.entityLoopId,
  title: taskEntitySelect.entityTitle,
  briefExcerpt: taskEntitySelect.entityBriefExcerpt,
  deliveryCode: taskEntitySelect.entityDeliveryCode,
  createdBy: taskEntitySelect.entityCreatedBy,
  participantUserIds: taskEntitySelect.entityParticipantUserIds,
  relatedTaskId: taskEntitySelect.entityRelatedTaskId,
  labelId: taskEntitySelect.entityLabelId,
  textSeq: taskEntitySelect.entityTextSeq,
  goalTaskId: taskEntitySelect.entityGoalTaskId,
  parentTaskId: taskEntitySelect.entityParentTaskId,
  userManaged: taskEntitySelect.entityUserManaged,
  errorArchived: taskEntitySelect.entityErrorArchived,
  promotedToBacklogAt: taskEntitySelect.entityPromotedToBacklogAt,
  progressPct: taskEntitySelect.entityProgressPct,
  progressNote: taskEntitySelect.entityProgressNote,
  cycle: taskEntitySelect.entityCycle,
  phase: taskEntitySelect.entityPhase,
  outcome: taskEntitySelect.entityOutcome,
  closure: taskEntitySelect.entityClosure,
  planGate: taskEntitySelect.entityPlanGate,
  assessMode: taskEntitySelect.entityAssessMode,
  phaseChangedAt: taskEntitySelect.entityPhaseChangedAt,
  finishedAt: taskEntitySelect.entityFinishedAt,
  pausedAt: taskEntitySelect.entityPausedAt,
  pausedBy: taskEntitySelect.entityPausedBy,
  agentWorking: taskEntitySelect.entityAgentWorking,
  agentDreaming: taskEntitySelect.entityAgentDreaming,
  agentSlotWaiting: taskEntitySelect.entityAgentSlotWaiting,
  degraded: taskEntitySelect.entityDegraded,
  codeTargetPushRefused: taskEntitySelect.entityCodeTargetPushRefused,
  openUserQuestion: taskEntitySelect.entityOpenUserQuestion,
  findingDecisionNeeded: taskEntitySelect.entityFindingDecisionNeeded,
  ciRunning: taskEntitySelect.entityCiRunning,
  hasAmbiguousRuntimeInputEffect: taskEntitySelect.entityHasAmbiguousRuntimeInputEffect,
  planValidationRunning: taskEntitySelect.entityPlanValidationRunning,
  codeValidationRunning: taskEntitySelect.entityCodeValidationRunning,
  quotaPausedUntil: taskEntitySelect.entityQuotaPausedUntil,
  followup: taskEntitySelect.entityFollowup,
  reviewTargetId: taskEntitySelect.entityReviewTargetId,
  agentInputPending: taskEntitySelect.entityAgentInputPending,
  resultValidationOwed: taskEntitySelect.entityResultValidationOwed,
  reviewChecks: taskEntitySelect.entityReviewChecks,
  ciOutcomeHandoff: taskEntitySelect.entityCiOutcomeHandoff,
  version: taskEntitySelect.entityVersion,
  updatedAt: taskEntitySelect.entityUpdatedAt,
} as const;

export function materializeSelectedTaskEntity<
  T extends { id: string; cycle: number | null; reviewChecks: EntityReviewChecks },
>(row: T): Omit<T, "reviewChecks"> & TaskEntity {
  if (row.cycle === null) throw new InvalidTaskStateProjectionError(row.id);
  const { reviewChecks, ...rest } = row;
  const entity = taskEntitySchema.parse({ ...rest, ...decodeReviewChecks(reviewChecks) });
  return { ...rest, ...entity };
}

export function taskCardWireFromProjection(card: TaskEntity): TaskEntity {
  return taskEntityJsonSchema.parse(card);
}
