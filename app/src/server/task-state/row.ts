import type { AssessMode, PlanGate, TaskOutcome, TaskPhase } from "@/lib/task-state/axes";
import { taskClosureSchema, type TaskClosure } from "@/lib/task-state/axes";
import type { TaskState } from "@/lib/task-state/state";
import { taskStates } from "@/server/db/schema";

export type TaskStateRow = typeof taskStates.$inferSelect;

/** The complete reducer projection stored in `task_states`. */
export interface TaskStateProjection {
  taskId: string;
  revision: number;
  cycle: number;
  phase: TaskPhase;
  outcome: TaskOutcome | null;
  closure: TaskClosure | null;
  planGate: PlanGate;
  assessMode: AssessMode;
  phaseChangedAt: Date;
  finishedAt: Date | null;
  pausedAt: Date | null;
  pausedBy: string | null;
  transitionId: string;
  lastLifecycleSubjectKind: "task";
  projectionUpdatedAt: Date | null;
}

type TaskStateReducerFields = Pick<
  TaskState,
  | "revision"
  | "cycle"
  | "phase"
  | "outcome"
  | "closure"
  | "planGate"
  | "assessMode"
  | "phaseChangedAt"
  | "pausedAt"
  | "pausedBy"
  | "finishedAt"
  | "transitionId"
>;

type TaskStateOwnerAndPresentationFields = Pick<
  TaskState,
  | "attention"
  | "activity"
  | "mode"
  | "currentPlanId"
  | "activePlanValidationRoundId"
  | "activeResultValidationRoundId"
  | "deliverableReviewOwner"
  | "pendingUserQuestionIds"
  | "pendingRuntimeInputEffectIds"
  | "codeTargetRecoveryRef"
  | "health"
>;

function closureFromRow(row: Pick<TaskStateRow, "outcome" | "closureCause">): TaskClosure | null {
  if (row.outcome === null && row.closureCause === null) return null;
  return taskClosureSchema.parse({ outcome: row.outcome, cause: row.closureCause });
}

/** Hydrate the normalized storage row into the reducer projection. */
export function taskStateFromRow(row: TaskStateRow): TaskStateProjection {
  const state: TaskStateProjection = {
    taskId: row.taskId,
    revision: row.lifecycleVersion,
    cycle: row.cycle,
    phase: row.phase,
    outcome: row.outcome,
    closure: closureFromRow(row),
    planGate: row.planGate,
    assessMode: row.assessMode,
    phaseChangedAt: row.phaseChangedAt,
    finishedAt: row.finishedAt,
    pausedAt: row.pausedAt,
    pausedBy: row.pausedBy,
    transitionId: row.lastLifecycleEventId,
    lastLifecycleSubjectKind: row.lastLifecycleSubjectKind,
    projectionUpdatedAt: row.projectionUpdatedAt,
  };
  return state;
}

/** Compose the private transition shape from the reducer and explicitly supplied live facts. */
export function taskStateFromProjection(
  projection: TaskStateProjection,
  live: TaskStateOwnerAndPresentationFields,
): TaskState {
  const state: TaskState = {
    revision: projection.revision,
    cycle: projection.cycle,
    phase: projection.phase,
    outcome: projection.outcome,
    closure: projection.closure,
    planGate: projection.planGate,
    assessMode: projection.assessMode,
    attention: live.attention,
    activity: live.activity,
    mode: live.mode,
    transitionId: projection.transitionId,
    currentPlanId: live.currentPlanId,
    activePlanValidationRoundId: live.activePlanValidationRoundId,
    activeResultValidationRoundId: live.activeResultValidationRoundId,
    deliverableReviewOwner: live.deliverableReviewOwner,
    pendingUserQuestionIds: live.pendingUserQuestionIds,
    pendingRuntimeInputEffectIds: live.pendingRuntimeInputEffectIds,
    ...(live.codeTargetRecoveryRef === undefined
      ? {}
      : { codeTargetRecoveryRef: live.codeTargetRecoveryRef }),
    phaseChangedAt: projection.phaseChangedAt,
    finishedAt: projection.finishedAt,
    pausedAt: projection.pausedAt,
    pausedBy: projection.pausedBy,
    health: live.health,
  };
  return state;
}

/** Normalize an in-process state into the complete reducer storage row. */
export function taskStateToRow(
  taskId: string,
  state: TaskStateReducerFields,
): typeof taskStates.$inferInsert {
  const row: typeof taskStates.$inferInsert = {
    taskId,
    lifecycleVersion: state.revision,
    cycle: state.cycle,
    phase: state.phase,
    outcome: state.outcome,
    closureCause: state.closure?.cause ?? null,
    planGate: state.planGate,
    assessMode: state.assessMode,
    phaseChangedAt: state.phaseChangedAt,
    finishedAt: state.finishedAt,
    pausedAt: state.pausedAt,
    pausedBy: state.pausedBy,
    lastLifecycleEventId: state.transitionId,
    lastLifecycleSubjectKind: "task",
    projectionUpdatedAt: state.phaseChangedAt,
  };
  return row;
}
