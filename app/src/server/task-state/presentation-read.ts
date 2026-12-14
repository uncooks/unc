import { isCodeTargetRecoveryCancel } from "@/lib/task-state/code-target";
import { replayTaskLifecycleChain, type LifecycleEventRecord } from "@/server/lifecycle/reducer";
import { closesWithoutResult, startsPlanless } from "@/lib/task-policy";
import { sql, type SQL } from "drizzle-orm";
import { deriveTaskAvailableActions } from "@/lib/task-state/action-policy";
import type { TaskPresentation } from "@/lib/task-state/presentation-dto";
import { taskPresentationSchema } from "@/lib/task-state/presentation-dto";
import {
  canonicalizeActivity,
  canonicalizeAttention,
  canonicalizeMode,
  type TaskAttention,
  type TaskMode,
} from "@/lib/task-state/sets";
import type { TaskStateDeliverableReviewOwner } from "@/lib/task-state/state";
import type { CiOutcomeHandoff } from "@/lib/task-state/entity";
import { taskActivityFromFacts } from "@/lib/task-state/presentation";
import { taskStates, tasks, todos } from "@/server/db/schema";
import type { ResultItemType } from "@/server/db/schema";
import {
  classifyResultAcceptance,
  resultAcceptanceAllows,
} from "@/server/engine/results/member-completion-scope";
import {
  completeTaskEntityRecomputeSelect,
  decodeReviewChecks,
  type EntityReviewChecks,
  deliverableReviewAttemptIdSql as deliverableAttemptId,
} from "@/server/task-state/entity-recompute";
import { InvalidTaskStateProjectionError } from "@/server/task-state/query";

const presentationOwners = completeTaskEntityRecomputeSelect;

const planOwnerId = presentationOwners.internalCurrentPlanId;
const deliverableOwner = presentationOwners.internalDeliverableReviewOwner;

interface StoredRecoveryChain {
  taskId: string;
  head: string;
  events: (Omit<LifecycleEventRecord, "createdAt"> & { createdAt: string })[];
}

/** Replay the closed chain so an obsolete cancellation never grants follow-up authority. */
const codeTargetRecoveryReopen = sql<StoredRecoveryChain | false>`CASE
  WHEN tasks.code_target IS NOT NULL AND task_states.phase = 'closed'
    AND task_states.outcome = 'abandoned' AND task_states.closure_cause = 'user'
  THEN jsonb_build_object('taskId', tasks.id, 'head', task_states.last_lifecycle_event_id, 'events', (
    SELECT jsonb_agg(jsonb_build_object(
      'id', recovery.id, 'taskId', recovery.task_id, 'agentId', recovery.agent_id,
      'eventType', recovery.event_type, 'source', recovery.source, 'payload', recovery.payload,
      'lifecycleSubjectKind', recovery.lifecycle_subject_kind, 'lifecycleTaskId', recovery.lifecycle_task_id,
      'lifecycleAgentId', recovery.lifecycle_agent_id, 'previousLifecycleEventId', recovery.previous_lifecycle_event_id,
      'createdAt', recovery.created_at
    ) ORDER BY recovery.id)
    FROM events recovery WHERE recovery.lifecycle_subject_kind = 'task' AND recovery.lifecycle_task_id = tasks.id
  )) ELSE 'false'::jsonb END`.mapWith((chain: StoredRecoveryChain | false) => {
  if (chain === false) return false;
  const replay = replayTaskLifecycleChain(
    chain.events.map((event) => ({ ...event, createdAt: new Date(event.createdAt) })),
    chain.taskId,
    chain.head,
  );
  const terminal = replay.orderedEvents.find(
    (event) => event.id === replay.state.terminalOwner?.eventId,
  );
  return terminal !== undefined && isCodeTargetRecoveryCancel(terminal.payload);
});

/** Presentation facts for one exact deliverable attempt (NULL keeps the same empty facts). */
export function taskPresentationReviewItemsSelect(attemptId: SQL<string | null>) {
  return {
    primaryResultType: sql<ResultItemType | null>`(
    SELECT result_items.registered_type
    FROM result_items
    WHERE result_items.attempt_id = (${attemptId})
      AND result_items.role = 'primary'
    ORDER BY result_items.position
    LIMIT 1
  )`.as("presentation_primary_result_type"),
    resultMemberApproved: sql<boolean>`EXISTS (
    SELECT 1 FROM result_attempt_member_approvals approval
    WHERE approval.task_id = tasks.id AND approval.parent_task_id = tasks.parent_task_id
      AND approval.attempt_id = (${attemptId})
  )`.as("presentation_result_member_approved"),
    // Mirrors `loadPostmergeResultDocumentRepairForAttempt`: the replacement's
    // private repair marker plus the reopen of the current cycle by that repair.
    // The accept transaction re-verifies the repair effect witness.
    resultPostmergeRepair: sql<boolean>`EXISTS (
    SELECT 1
    FROM result_items repair_item
    JOIN events repair_reopen
      ON repair_reopen.task_id = tasks.id
     AND repair_reopen.event_type = 'TaskReopened'
     AND repair_reopen.dedupe_key =
       'result-document-repair:' || (repair_item.snapshot_provider_receipt->>'repairEventId') || ':reopen'
     AND repair_reopen.payload->>'cycle' = task_states.cycle::text
    WHERE repair_item.attempt_id = (${attemptId})
      AND repair_item.role = 'primary'
      AND repair_item.registered_type = 'repository_snapshot'
      AND repair_item.snapshot_provider_receipt->>'source' = 'result_document_repair'
  )`.as("presentation_result_postmerge_repair"),
    // Mirrors `isEmptyRepositoryAttempt`: the frozen snapshot has no change
    // against its base, so its Result accepts without a merge.
    resultEmptyRepository: sql<boolean>`EXISTS (
    SELECT 1
    FROM result_items empty_item
    WHERE empty_item.attempt_id = (${attemptId})
      AND empty_item.role = 'primary'
      AND empty_item.registered_type = 'repository_snapshot'
      AND (empty_item.snapshot_provider_receipt->>'emptyDiff') = 'true'
  )`.as("presentation_result_empty_repository"),
  } as const;
}

/** Minimal stored lifecycle plus the exact predicates used by public actions. */
export const storedTaskPresentationSelect = {
  codeTargetRecoveryReopen,
  cycle: taskStates.cycle,
  phase: taskStates.phase,
  outcome: taskStates.outcome,
  closureCause: taskStates.closureCause,
  planGate: taskStates.planGate,
  assessMode: taskStates.assessMode,
  phaseChangedAt: taskStates.phaseChangedAt,
  finishedAt: taskStates.finishedAt,
  pausedAt: taskStates.pausedAt,
  pausedBy: taskStates.pausedBy,
  planOwnerId,
  planApprovalStatus: sql<"pending" | "approved" | "rejected" | null>`(
    SELECT plans.approval_status FROM plans
    WHERE plans.id = ${planOwnerId}
      AND plans.task_id = tasks.id
      AND plans.cycle = task_states.cycle
      AND plans.is_current = true
    LIMIT 1
  )`.as("presentation_plan_approval_status"),
  deliverableOwner,
  hasOpenResult:
    sql<boolean>`EXISTS (SELECT 1 FROM task_results WHERE task_results.task_id = tasks.id AND task_results.state = 'open')`.as(
      "presentation_has_open_result",
    ),
  hasAcceptedResult:
    sql<boolean>`EXISTS (SELECT 1 FROM task_results WHERE task_results.task_id = tasks.id AND task_results.state = 'accepted')`.as(
      "presentation_has_accepted_result",
    ),
  pendingQuestionIds: presentationOwners.internalPendingUserQuestionIds,
  claimedQuestionIds: sql<readonly string[]>`COALESCE((
    SELECT jsonb_agg(${todos.id} ORDER BY ${todos.id}) FROM ${todos}
    WHERE ${todos.taskId} = ${tasks.id} AND ${todos.kind} = 'question'
      AND ${todos.targetType} = 'user' AND ${todos.completed} = false
      AND ${todos.pendingAnswer} IS NOT NULL
  ), '[]'::jsonb)`.as("presentation_claimed_question_ids"),
  pendingInputEffectIds: presentationOwners.internalPendingRuntimeInputEffectIds,
  ...taskPresentationReviewItemsSelect(deliverableAttemptId),
  agentWorking: presentationOwners.entityAgentWorking,
  agentDreaming: presentationOwners.entityAgentDreaming,
  degraded: presentationOwners.entityDegraded,
  codeTargetPushRefused: presentationOwners.entityCodeTargetPushRefused,
  openUserQuestion: presentationOwners.entityOpenUserQuestion,
  findingDecisionNeeded: presentationOwners.entityFindingDecisionNeeded,
  ciRunning: presentationOwners.entityCiRunning,
  hasAmbiguousRuntimeInputEffect: presentationOwners.entityHasAmbiguousRuntimeInputEffect,
  planValidationRunning: presentationOwners.entityPlanValidationRunning,
  codeValidationRunning: presentationOwners.entityCodeValidationRunning,
  reviewChecks: presentationOwners.entityReviewChecks,
  ciOutcomeHandoff: presentationOwners.entityCiOutcomeHandoff,
  quotaPausedUntil: presentationOwners.entityQuotaPausedUntil,
  followup: presentationOwners.entityFollowup,
  followupOwner: sql<boolean>`EXISTS (
    SELECT 1 FROM task_followup_cycle_owners owner
    JOIN events reopened ON reopened.id = owner.reopened_event_id
      AND reopened.task_id = owner.task_id
      AND reopened.lifecycle_subject_kind = 'task'
      AND reopened.lifecycle_task_id = owner.task_id
      AND reopened.event_type = 'TaskReopened'
    WHERE owner.task_id = tasks.id AND owner.cycle = task_states.cycle
      AND (reopened.payload->>'cycle')::integer = task_states.cycle
      AND (reopened.payload->>'previousCycle')::integer = task_states.cycle - 1
  )`,
} as const;

type PresentationTask = Pick<
  typeof tasks.$inferSelect,
  | "executionPolicy"
  | "id"
  | "kind"
  | "origin"
  | "deliveryCode"
  | "goalTaskId"
  | "parentTaskId"
  | "userManaged"
  | "validationEffort"
  | "errorArchivedAt"
>;

type StoredStateRow = typeof taskStates.$inferSelect;

export interface StoredTaskPresentationRow {
  codeTargetRecoveryReopen: boolean;
  cycle: number | null;
  phase: StoredStateRow["phase"] | null;
  outcome: StoredStateRow["outcome"];
  closureCause: StoredStateRow["closureCause"];
  planGate: StoredStateRow["planGate"] | null;
  assessMode: StoredStateRow["assessMode"] | null;
  phaseChangedAt: Date | null;
  finishedAt: Date | null;
  pausedAt: Date | null;
  pausedBy: string | null;
  planOwnerId: string | null;
  planApprovalStatus: "pending" | "approved" | "rejected" | null;
  deliverableOwner: TaskStateDeliverableReviewOwner | null;
  hasOpenResult?: boolean;
  /** Any cycle: a follow-up reopened after acceptance still closes on that Result. */
  hasAcceptedResult: boolean;
  pendingQuestionIds: readonly string[];
  claimedQuestionIds: readonly string[];
  pendingInputEffectIds: readonly string[];
  primaryResultType: ResultItemType | null;
  resultPostmergeRepair: boolean;
  resultMemberApproved?: boolean;
  resultEmptyRepository: boolean;
  agentWorking: boolean;
  agentDreaming: boolean;
  degraded: boolean;
  codeTargetPushRefused: boolean;
  openUserQuestion: boolean;
  findingDecisionNeeded: boolean;
  ciRunning: boolean;
  hasAmbiguousRuntimeInputEffect: boolean;
  planValidationRunning: boolean;
  codeValidationRunning: boolean;
  reviewChecks: EntityReviewChecks;
  ciOutcomeHandoff: CiOutcomeHandoff | null;
  quotaPausedUntil: Date | null;
  followup: boolean;
  followupOwner?: boolean;
}

function presentationAxes(row: StoredTaskPresentationRow) {
  const attention: TaskAttention[] = [];
  if (row.openUserQuestion) attention.push("user_question");
  if (row.findingDecisionNeeded) attention.push("finding_decision");
  if (row.deliverableOwner !== null) attention.push("deliverable_review");
  if (row.degraded || row.hasAmbiguousRuntimeInputEffect || row.codeTargetPushRefused)
    attention.push("recovery");

  const activity = taskActivityFromFacts({ ...row, ...decodeReviewChecks(row.reviewChecks) });

  const mode: TaskMode[] = [];
  if (row.quotaPausedUntil !== null) mode.push("quota_paused");
  if (row.followup) mode.push("followup");

  return {
    attention: canonicalizeAttention(attention),
    activity: canonicalizeActivity(activity),
    mode: canonicalizeMode(mode),
    health: row.degraded ? ("degraded" as const) : ("healthy" as const),
  };
}

function derivePublicActions(task: PresentationTask, row: StoredTaskPresentationRow) {
  const acceptance = classifyResultAcceptance(task, row.primaryResultType, {
    postmergeRepair: row.resultPostmergeRepair,
    emptyRepository: row.resultEmptyRepository,
  });
  return deriveTaskAvailableActions(
    {
      phase: row.phase ?? "setup",
      outcome: row.outcome,
      planGate: row.planGate ?? "none",
      assessMode: row.assessMode ?? "none",
      currentPlanId: row.planOwnerId,
      deliverableReviewOwner: row.deliverableOwner,
      pendingUserQuestionIds: row.pendingQuestionIds,
      pendingRuntimeInputEffectIds: row.pendingInputEffectIds,
    },
    { planApprovalStatus: row.planApprovalStatus },
    new Set(row.claimedQuestionIds),
    // Validation never withholds a member's accept: accepting cancels a running round.
    resultAcceptanceAllows(acceptance, "ordinary_member", {
      task,
      primaryType: row.primaryResultType,
    }),
    {
      errorArchived: task.errorArchivedAt !== null,
      resultApprovable: acceptance === "goal_child_member_approval" && !row.resultMemberApproved,
      canReplan: !startsPlanless(task),
      conversationClose:
        task.kind !== "goal" &&
        task.goalTaskId === null &&
        row.hasOpenResult !== true &&
        (row.hasAcceptedResult || closesWithoutResult(task)),
      codeTargetRecoveryReopen: row.codeTargetRecoveryReopen,
      followupOwner: row.followupOwner,
    },
  );
}

/** Build the public DTO without hydrating the private TaskState. */
export function materializeStoredTaskPresentation(
  task: PresentationTask,
  row: StoredTaskPresentationRow,
): TaskPresentation {
  if (
    row.cycle === null ||
    row.phase === null ||
    row.planGate === null ||
    row.assessMode === null ||
    row.phaseChangedAt === null
  ) {
    throw new InvalidTaskStateProjectionError(task.id);
  }
  const axes = presentationAxes(row);
  return taskPresentationSchema.parse({
    cycle: row.cycle,
    phase: row.phase,
    outcome: row.outcome,
    closure:
      row.outcome === null || row.closureCause === null
        ? null
        : { outcome: row.outcome, cause: row.closureCause },
    planGate: row.planGate,
    assessMode: row.assessMode,
    ...axes,
    phaseChangedAt: row.phaseChangedAt,
    finishedAt: row.finishedAt,
    pausedAt: row.pausedAt,
    pausedBy: row.pausedBy,
    availableActions: derivePublicActions(task, row),
  });
}
