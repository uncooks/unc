import { eq, sql } from "drizzle-orm";
import {
  assertActionsBoundToRevision,
  taskStateDtoSchema,
  type TaskStateDto,
} from "@/lib/task-state/dto";
import type { AppDb } from "@/server/db/client";
import { taskStates, tasks, workflows } from "@/server/db/schema";
import {
  materializeStoredTaskPresentation,
  storedTaskPresentationSelect,
  taskPresentationReviewItemsSelect,
  type StoredTaskPresentationRow,
} from "@/server/task-state/presentation-read";
import {
  completeTaskEntityRecomputeSelect,
  deliverableReviewAttemptIdSql,
} from "@/server/task-state/entity-recompute";
import { InvalidTaskStateProjectionError } from "@/server/task-state/query";
import type { Tx } from "@/server/task-state/tx";
import type { OwnerContext } from "@/server/task-state/owner-context";

interface ResolveTaskStateOptions {
  lockRows?: boolean;
  owners?: OwnerContext;
  /** Compatibility input for callers that still build a private proposal. */
  repairForProposal?: boolean;
}

const actionOwnerSelect = completeTaskEntityRecomputeSelect;
const resolvedProjectionSelect = {
  ...storedTaskPresentationSelect,
  revision: taskStates.lifecycleVersion,
  transitionId: taskStates.lastLifecycleEventId,
  activePlanValidationRoundId: actionOwnerSelect.internalActivePlanValidationRoundId,
  activeResultValidationRoundId: actionOwnerSelect.internalActiveResultValidationRoundId,
};

const reviewAttemptId = sql<string | null>`presentation_attempt.id`;
const snapshotReviewSelect = {
  deliverableOwner: sql<StoredTaskPresentationRow["deliverableOwner"]>`CASE
    WHEN ${reviewAttemptId} IS NOT NULL
    THEN jsonb_build_object('kind', 'result_attempt', 'id', ${reviewAttemptId})
  END`,
  ...taskPresentationReviewItemsSelect(reviewAttemptId),
};

type ResolvedProjection = StoredTaskPresentationRow & {
  revision: number;
  transitionId: string;
  activePlanValidationRoundId: string | null;
  activeResultValidationRoundId: string | null;
};

async function resolveInsideTransaction(
  tx: Tx,
  taskId: string,
  options: ResolveTaskStateOptions,
): Promise<TaskStateDto | null> {
  const task =
    (options.owners?.tx === tx ? options.owners.heldTaskRow(tx, taskId, "share") : null) ??
    (await tx.select().from(tasks).where(eq(tasks.id, taskId)).limit(1).for("share"))[0];
  if (!task) return null;

  const projectionQuery = tx
    .select(resolvedProjectionSelect)
    .from(tasks)
    .innerJoin(taskStates, eq(taskStates.taskId, tasks.id))
    .where(eq(tasks.id, taskId))
    .limit(1);
  const projectionRows =
    options.lockRows === false
      ? await projectionQuery
      : await projectionQuery.for("share", { of: taskStates });
  const row = projectionRows[0];
  if (!row) throw new InvalidTaskStateProjectionError(taskId);

  return materializeResolvedState(task, row);
}

function materializeResolvedState(
  task: typeof tasks.$inferSelect,
  row: ResolvedProjection,
): TaskStateDto {
  const presentation = materializeStoredTaskPresentation(task, row);
  const dto: TaskStateDto = taskStateDtoSchema.parse({
    revision: row.revision,
    cycle: presentation.cycle,
    phase: presentation.phase,
    outcome: presentation.outcome,
    closure: presentation.closure,
    planGate: presentation.planGate,
    assessMode: presentation.assessMode,
    attention: presentation.attention,
    activity: presentation.activity,
    mode: presentation.mode,
    transitionId: row.transitionId,
    currentPlanId: row.planOwnerId,
    activePlanValidationRoundId: row.activePlanValidationRoundId,
    activeResultValidationRoundId: row.activeResultValidationRoundId,
    deliverableReviewOwner: row.deliverableOwner,
    pendingUserQuestionIds: row.pendingQuestionIds,
    pendingRuntimeInputEffectIds: row.pendingInputEffectIds,
    ...(row.codeTargetPushRefused
      ? { codeTargetRecoveryRef: { kind: "code_target_push_refused", taskId: task.id } }
      : {}),
    phaseChangedAt: presentation.phaseChangedAt,
    finishedAt: presentation.finishedAt,
    pausedAt: presentation.pausedAt,
    pausedBy: presentation.pausedBy,
    health: presentation.health,
    availableActions: presentation.availableActions.map((action) => ({
      ...action,
      expectedRevision: row.revision,
    })),
  });
  assertActionsBoundToRevision(dto);
  return dto;
}

/** Resolve durable lifecycle state and its narrow action predicates in one snapshot. */
export async function resolveTaskState(
  dbOrTx: AppDb | Tx,
  taskId: string,
  options: ResolveTaskStateOptions = {},
): Promise<TaskStateDto | null> {
  if (!("$client" in dbOrTx) && options.lockRows !== false)
    return resolveInsideTransaction(dbOrTx, taskId, options);
  return (await resolveTaskStateSnapshot(dbOrTx, taskId))?.state ?? null;
}

/** Advisory task and action projection from one statement; never lock authority. */
export async function resolveTaskStateSnapshot(dbOrTx: AppDb | Tx, taskId: string) {
  // One statement supplies a single snapshot of both lifecycle and action owners.
  // The left join distinguishes an absent task from a torn projection.
  const [row] = await dbOrTx
    .select({
      task: tasks,
      workflow: workflows,
      ...resolvedProjectionSelect,
      ...snapshotReviewSelect,
    })
    .from(tasks)
    .leftJoin(taskStates, eq(taskStates.taskId, tasks.id))
    .leftJoin(workflows, eq(workflows.id, tasks.workflowId))
    // The scalar yields one row even without a review owner. OFFSET prevents
    // inlining the attempt lookup into each of the item/approval predicates.
    .crossJoinLateral(
      sql`(SELECT ${deliverableReviewAttemptIdSql} AS id OFFSET 0) presentation_attempt`,
    )
    .where(eq(tasks.id, taskId))
    .limit(1);
  if (!row) return null;
  if (row.revision === null || row.transitionId === null)
    throw new InvalidTaskStateProjectionError(taskId);
  return {
    task: row.task,
    workflow: row.workflow,
    state: materializeResolvedState(row.task, {
      ...row,
      revision: row.revision,
      transitionId: row.transitionId,
    }),
  };
}
