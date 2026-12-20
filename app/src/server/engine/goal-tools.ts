import { prepareExecutionFetchCredential } from "@/server/git/remote-credentials";
import { goalChildLineageDispatchOwner } from "./goal-child-lineage-dispatch";
import {
  assertPinnedRepositoryReady,
  pinnedRepositoryMatchesSnapshot,
  readTaskExecutionRepository,
  selectTaskRepository,
  TaskRepositoryUnavailable,
} from "@/server/git/task-repository";
import { armPrCleanup } from "@/server/engine/results/pr-cleanup";
import { recordWorktreeStatusFailure } from "@/server/engine/chat-failure-events";
import {
  mcpCollabFindingDecision,
  mcpAcceptCollabChild,
  mcpCancelCollabChild,
  mcpRequestCollabChildChanges,
  mcpSetCollabProgress,
} from "./collab-child-tools";
import { lockParentCommandAuthority, resolveDirectChild } from "./parent-authority";
import { NORMAL_RUNTIME_EFFECT_KINDS } from "@/server/task-state/effects/lanes";
import { flushFrozenResultInvalidationPostcommit } from "@/server/engine/results/invalidation";

import { isTypedRuntimeCommandError, normalizeMcpToolError } from "@/server/mcp/tool-errors";

import { assertGoalChildEntry } from "./goal-child-entry";
import { markTaskOwnerAcquisition } from "@/server/task-state/entry-lock-order";
import { goalChildInputPresence, settleGoalChildInputs } from "./goal-child-input-settlement";
import { requestGoalPlanValidation } from "./goal-plan-validation";
import { lockNormalTaskCreation } from "@/server/db/normal-work-authority";
import { composeTaskFieldForAgent } from "@/server/integrations/routing/agent-text";
import { withTaskExecutionPolicy, taskCreationPolicy } from "@/lib/task-policy";
import { parentFirstTaskOrder } from "@/server/task-state/task-batch-locks";
import { armMemoryStageDiscard } from "./memory/stage-effects";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import {
  CommandAckRejectedError,
  exactAgentCommandIdentity,
  inspectGitMergeCommand,
  sendRuntimeCommand,
  worktreeStatusCommand,
} from "@/server/runtime/commands";
import { isMcpToolError } from "@/server/engine/mcp-tool-error";
import { runAfterCommit } from "@/server/task-state/effects/deferred-dispatch";
import { armTaskDataRetention } from "@/server/scheduler/due-work-producers";
import { resolveRepoRuntimeTarget, sendRepoRuntimeCommand } from "@/server/engine/repo-runtime";
import {
  executionGitRepository,
  sameVerifiedGitRepository,
} from "@/server/git/verified-repository-owner";
import {
  collectNotificationPublicationKeys,
  raiseNotification,
  withNotificationPublicationTransaction,
  withTerminalLeaseNotificationTransaction,
} from "@/server/notifications/notifications";
import { goalChildReviewBudget } from "@/server/engine/results/goal-review-budget";
import { getColumns, and, asc, desc, eq, inArray, ne, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { ulid } from "ulid";
import { z } from "zod";
import { insertArtifact, reserveArtifactInsert } from "@/server/engine/artifacts";
import { normalizeMarkdown } from "@/lib/normalize-markdown";
import type { JsonValue } from "@/lib/json-value";
import { SLUG_REGEX } from "@/lib/slug-regex";
import { slugifyHandle } from "@/lib/slugify-handle";

import type { AppDb } from "@/server/db/client";
import {
  agents,
  plans,
  events,
  resultItems,
  resultAttempts,
  resultMemberMergeCommands,
  resultReviews,
  taskResults,
  taskDormantEpisodeOwners,
  taskEffectOrigins,
  tasks,
  taskStates,
  workflows,
  validations,
  validationFindings,
  taskPlanCycleClaims,
} from "@/server/db/schema";
import { allocateProjectOwnedSerial, lockProjectInsertFence } from "@/server/engine/serials";
import {
  ASSESSMENT_RESUME_SIGNALS,
  prelockReviewExitValidation,
  publishAssessmentResumePostcommit,
  resumeTaskFromReviewInTransaction,
  withReviewExitPrelockRetry,
  type AssessmentResumeResult,
  type ReviewExitValidationPrelock,
} from "@/server/engine/review";
import { memberMergeCommandOwnsAttempt } from "@/server/engine/results/member-merge";
import { readTaskExecutionPaused } from "@/server/task-state/pause-policy";
import { getCoordinatorAgentForTask } from "@/server/engine/coordinator";
import { recordGoalieFindingDecision } from "@/server/engine/goalie-finding-decision";
import { resolveChildWorkflowPolicy } from "@/server/engine/goal-child-workflows";
import type { AgentConfig } from "@/server/db/json-types";
import {
  deliverOrQueueToAgent,
  deliveryReport,
  McpToolError,
  type DeliveryResult,
  type DroppedInputCause,
} from "@/server/engine/delivery";
import { appendTaskEvent, publishInsertedTaskEvent } from "@/server/engine/events";
import { recordGoaliePlanApproval, recordGoaliePlanRejection } from "@/server/engine/plan";
import {
  readCurrentPlanOwnerId,
  readLifecycleOwnerIds,
  readDeliverableReviewOwnerId,
} from "@/server/engine/task-owner-state";
import {
  loadTaskLifecycleReplay,
  appendAndProjectAgentLifecycle,
  appendAndProjectTaskLifecycle,
} from "@/server/lifecycle/projector";
import { requestRoutedTaskStart } from "@/server/engine/routed-task-start-request";
import { childStartDemandPatch } from "@/server/task-state/setup-owner-mutation";
import { preferredValidationEffort } from "@/server/engine/preferred-validation-effort";
import {
  publishCommittedTaskMutationWithoutPreImage,
  publishTaskEntitySources,
} from "@/server/engine/user-signals";
import { buildTaskPath } from "@/server/routing/task-url";
import {
  formatPlanRevisionRef,
  formatResultAttemptRef,
  formatTaskRef,
  formatValidationRef,
  parseUncRef,
} from "@/lib/unc-ref";
import { prepareValidatorInstance } from "@/server/engine/goal-validator-instances";
import { loadGoalCompletionBlockers } from "@/server/engine/goal-blockers";
import { isDescendantTask } from "@/server/engine/task-tree";
import {
  isCollabOwnedDraft,
  requireCollabParent,
  resolveAccountTaskRef,
} from "@/server/engine/collab-drafts";
import type { ResolvedMcpSession } from "@/server/mcp/session";

import { assertGeneralWorkflow, lockWorkflowForKind } from "@/server/engine/workflow-kind";
import {
  createTaskWithLifecycle,
  setCreatedTaskRouting,
  DuplicateCreateClaim,
  recoverTaskCreateClaim,
} from "@/server/task-state/create";
import { claimTaskCloseTransition } from "@/server/engine/close-transition";
import { readTaskLifecycleState } from "@/server/engine/task-lifecycle-state";

import { LIVE_AGENT_STATES } from "@/server/task-state/runtime-capacity";
import {
  recordTaskCardUpsert,
  type LockedTaskCardMutation,
} from "@/server/task-state/card-publication";
import { hashTaskStatePayload } from "@/server/task-state/payload-hash";

import {
  armLifecycleEffects,
  armOriginKeyEffects,
  preallocateEffectIntents,
  stableTaskEffectOriginKey,
} from "@/server/task-state/effects/arm";
import type { Tx } from "@/server/task-state/tx";
import { GOAL_MILESTONE_THROTTLE_MS } from "@/server/engine/goal-notify";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { mutateTaskPresentationInTransaction } from "@/server/task-state/presentation-mutation";
import { serializeProjectionMutationInput } from "@/server/task-state/transition-input";
import { taskLifecycleEventPayloadSchema } from "@/lib/lifecycle-events";
import {
  acceptResultAttempt,
  assertGoalChildResultReviewAuthority,
  findGoalCompletionReviewReplay,
  goalCompletionReviewRequestHash,
  preflightGoalChildResultAcceptance,
  requestGoalChildResultChanges,
  reserveGoalCompletionReviewCommand,
  GOAL_CHILD_RESULT_ATTEMPT_CAP,
  assertNoActiveResultDocumentApplication,
  type GoalChildResultReviewAuthority,
} from "@/server/engine/results/review";
import { resultAssessmentSafetyBlocker } from "@/server/engine/results/assessment-safety";
import {
  freezeGoalChildWriter,
  recordGoalChildBranchHead,
  type GoalChildAcceptanceFence,
  type GoalChildWriterFreeze,
  type GoalReviewAuthority,
} from "@/server/engine/results/goal-branch-head";

import { isRuntimeConnected } from "@/server/runtime/connection";
import {
  gitMergeLineageResultSchema,
  type GitMergeLineageResult,
  worktreeStatusResultSchema,
} from "@/server/runtime/protocol";
import { assertReplacementConsumptionBeforeSourceRetirement } from "@/server/engine/goal-child-replacement-retirement";
import { planPassesForTarget } from "@/server/engine/validation";
import {
  openRound,
  type ValidationRoundPass,
  type ValidationRoundTarget,
} from "@/server/engine/validation-rounds";
import { publishAndDispatchArmedSpawns } from "@/server/engine/spawn-repair";
import {
  decideFinding,
  openFindingsForTask,
  pendingDecisionsForTask,
  undecidedFindingsForTarget,
} from "@/server/engine/findings";
import { formatValidationFindingIds } from "@/server/engine/validation-artifacts";
import {
  buildTaskAssignment,
  formatGoalieChildAssignment,
  GOAL_CHILD_PLAN_APPROVAL_REFUSAL,
  renderGoalChildFindingPacket,
  renderResultContract,
  resultAssessmentSafetyMessage,
} from "@/server/engine/messages";
import {
  buildGoalChildFindingPacket,
  type GoalChildFindingPacketSourceItem,
} from "@/server/engine/goal-child-finding-packet";
import { resolveResultPolicy } from "@/server/engine/results/policy";
import {
  normalizeValidatorRoleSlug,
  validatorTopologyFor,
} from "@/server/engine/validator-selection";

import {
  assertPendingAgentInputPayload,
  pendingAgentInputPayloadBytes,
  PENDING_AGENT_INPUT_MAX_PAYLOAD_BYTES,
} from "@/lib/pending-agent-input";
import { associateWireframeReferencesInTransaction } from "@/server/engine/wireframe-ref-ingress";
import { textSeqBump } from "@/server/task-state/text-seq";

const REPLACEMENT_FIRST_ASSIGNMENT_METADATA_KEY = "replacement_first_assignment";
const REPLACEMENT_FIRST_ASSIGNMENT_SNAPSHOT_KEY = "replacement_first_assignment_snapshot";

const replacementFirstAssignmentSnapshotSchema = z.object({
  resultAttemptRef: z.string().min(1),
  findings: z.array(
    z.object({
      ref: z.string(),
      severity: z.enum(["BLOCKER", "MAJOR", "MINOR"]),
      // A stored snapshot can carry `approve_change`, which reads as `answer`.
      decision: z
        .enum(["fix", "answer", "approve_change"])
        .transform((decision) => (decision === "approve_change" ? "answer" : decision)),
      comment: z.string().nullable(),
      authorizedChange: z.string().nullable(),
      title: z.string(),
      detail: z.string().nullable(),
      refs: z.array(z.string()).optional(),
    }),
  ),
});

const replacementFirstAssignmentMetadataSchema = z
  .object({
    [REPLACEMENT_FIRST_ASSIGNMENT_METADATA_KEY]: z.string().min(1),
    [REPLACEMENT_FIRST_ASSIGNMENT_SNAPSHOT_KEY]: replacementFirstAssignmentSnapshotSchema,
  })
  .catchall(z.json());

/**
 * Goal-scoped MCP tool handlers (Goals B2). Every handler here is goalie-only:
 * it operates on the goal task `session.scopeTaskId` and its children
 * (`tasks.goalTaskId = scopeTaskId`). The guard lives in `requireGoalie` so a
 * non-goalie session (regular coordinator, worker, manager, PAT) can never
 * reach goal state through these tools.
 */

/** Assert this session is the goalie and return its resolved goal task id. */
function requireGoalie(session: ResolvedMcpSession): string {
  if (!session.isGoalie || session.scopeTaskId === null) {
    throw new McpToolError("goal-scoped tools are only available to the goalie");
  }
  return session.scopeTaskId;
}

/**
 * Derive a schema-valid (`SLUG_REGEX`, ≤31 chars) slug from a child title.
 * Slugs are not uniqueness-constrained (tasks are keyed by project+number), so
 * this is best-effort readability. Falls back to `child` when the title has no
 * usable letters/digits.
 */
function goalChildSlug(title: string): string {
  let s = slugifyHandle(title).slice(0, 31).replace(/-+$/g, "");
  // SLUG_REGEX requires a leading letter; prefix if the slug starts with a digit
  // or is empty after slugification.
  if (!SLUG_REGEX.test(s)) {
    s = `c-${s}`.slice(0, 31).replace(/-+$/g, "");
  }
  return SLUG_REGEX.test(s) ? s : "child";
}

/** Load the goal task row, asserting it is still a live goal task. */
async function loadGoalTask(
  db: AppDb | Tx,
  goalTaskId: string,
): Promise<typeof tasks.$inferSelect> {
  const rows = await db.select().from(tasks).where(eq(tasks.id, goalTaskId)).limit(1);
  const goal = rows[0];
  if (goal?.kind !== "goal") throw new McpToolError("goal task not found");
  return goal;
}

/**
 * Resolve a canonical task ref to a child of this goal, asserting the resolved
 * task is actually parked under `goalTaskId`. Returns the full row.
 */
async function resolveGoalChild(
  db: AppDb,
  session: ResolvedMcpSession,
  goalTaskId: string,
  wire: string,
): Promise<typeof tasks.$inferSelect> {
  if (goalTaskId !== session.taskId) throw new McpToolError("child task not found");
  return resolveDirectChild(db, session, wire);
}

interface ExactGoalRelationWitness {
  expected_goal_task_id: string | null;
}

interface ResolvedResultAttemptRef {
  resultId: string;
  attemptId: string;
}

async function resolveResultAttemptRef(
  db: AppDb,
  session: ResolvedMcpSession,
  taskId: string,
  value: string,
): Promise<ResolvedResultAttemptRef> {
  const ref = parseUncRef(value);
  if (ref?.kind !== "resultAttempt" || ref.projectSlug !== session.projectSlug) {
    throw new McpToolError("invalid Result attempt ref");
  }
  const [row] = await db
    .select({ resultId: taskResults.id, attemptId: resultAttempts.id })
    .from(taskResults)
    .innerJoin(
      resultAttempts,
      and(
        eq(resultAttempts.resultId, taskResults.id),
        eq(resultAttempts.taskId, taskResults.taskId),
      ),
    )
    .where(
      and(
        eq(taskResults.projectId, session.projectId),
        eq(taskResults.taskId, taskId),
        eq(taskResults.number, ref.resultSequence),
        eq(resultAttempts.attemptNumber, ref.attempt),
      ),
    )
    .limit(1);
  if (!row) throw new McpToolError("Result attempt not found");
  return row;
}

async function resolveValidationFindingRef(
  db: AppDb,
  session: ResolvedMcpSession,
  taskId: string,
  value: string,
): Promise<string> {
  const ref = parseUncRef(value);
  if (ref?.kind !== "validationFinding" || ref.projectSlug !== session.projectSlug) {
    throw new McpToolError("invalid validation finding ref");
  }
  const [row] = await db
    .select({ id: validationFindings.id })
    .from(validationFindings)
    .innerJoin(validations, eq(validations.id, validationFindings.validationId))
    .where(
      and(
        eq(validations.projectId, session.projectId),
        eq(validations.taskId, taskId),
        eq(validations.number, ref.validationSequence),
        eq(validationFindings.position, ref.findingPosition - 1),
      ),
    )
    .limit(1);
  if (!row) throw new McpToolError("validation finding not found");
  return row.id;
}

interface GoalReviewProcessWitness {
  executionGeneration: number;
  spawnIncarnationId: string | null;
}

/**
 * The exact goalie process a runtime-I/O call authorized in its first phase.
 * Nothing holds the goalie row between the phases, so a same-generation stop
 * and wake can mint a new incarnation mid-call; every later check binds to
 * this one instead of adopting whatever the row holds.
 */
export interface GoalieExecutionAuthority {
  runtimeId: string;
  executionGeneration: number;
  spawnIncarnationId: string;
}

async function loadGoalReviewProcessWitness(
  db: AppDb,
  session: ResolvedMcpSession,
  goalTaskId: string,
  authority?: GoalieExecutionAuthority,
): Promise<GoalReviewProcessWitness> {
  const [goalie] = await db
    .select({
      taskId: agents.taskId,
      runtimeId: agents.runtimeId,
      executionGeneration: agents.executionGeneration,
      spawnIncarnationId: agents.turnIncarnationId,
      state: agents.state,
    })
    .from(agents)
    .where(eq(agents.id, session.agentId))
    .limit(1);
  if (
    goalie?.taskId !== goalTaskId ||
    (session.agentRuntimeId !== null && goalie.runtimeId !== session.agentRuntimeId) ||
    goalie.executionGeneration !== session.executionGeneration ||
    !LIVE_AGENT_STATES.includes(goalie.state as never) ||
    (authority !== undefined &&
      (goalie.runtimeId !== authority.runtimeId ||
        goalie.executionGeneration !== authority.executionGeneration ||
        goalie.spawnIncarnationId !== authority.spawnIncarnationId))
  ) {
    throw new McpToolError("goalie session is no longer authoritative");
  }
  return {
    executionGeneration: goalie.executionGeneration,
    spawnIncarnationId: goalie.spawnIncarnationId,
  };
}

async function assertExpectedGoalRelation(
  db: AppDb,
  session: ResolvedMcpSession,
  task: typeof tasks.$inferSelect,
  expectedWire: string | null,
): Promise<void> {
  let resolvedActualWire: string | null = null;
  if (task.relatedTaskId !== null) {
    const [related] = await db
      .select({ number: tasks.number })
      .from(tasks)
      .where(and(eq(tasks.id, task.relatedTaskId), eq(tasks.projectId, session.projectId)))
      .limit(1);
    if (related === undefined) throw new McpToolError("stale goal relation");
    resolvedActualWire = formatTaskRef(session.projectSlug, related.number);
  }
  if (resolvedActualWire !== expectedWire) throw new McpToolError("stale goal relation");
}

function goalCommandPayloadHash(kind: string, value: JsonValue): string {
  return hashTaskStatePayload({ kind, value });
}

async function goalChildCancelCommandRecorded(
  tx: Tx,
  goalTaskId: string,
  childTaskId: string,
  commandId: string,
  requestHash: string,
): Promise<boolean> {
  const [recorded] = await tx
    .select({ payload: events.payload })
    .from(events)
    .where(
      and(
        eq(events.lifecycleTaskId, goalTaskId),
        eq(events.dedupeKey, `goal-child-cancel:${commandId}`),
      ),
    )
    .limit(1);
  if (recorded === undefined) return false;
  const payload = taskLifecycleEventPayloadSchema.safeParse(recorded.payload);
  if (
    !payload.success ||
    payload.data.type !== "GoalChildCancellationRecorded" ||
    payload.data.commandId !== commandId
  ) {
    throw new McpToolError("goal child cancellation command id conflicts with another request");
  }
  if (payload.data.childTaskId !== childTaskId) {
    throw new McpToolError("goal command id conflicts with another child");
  }
  if (payload.data.requestHash !== requestHash) {
    throw new McpToolError("goal child cancellation command id conflicts with another request");
  }
  return true;
}

async function appendGoalChildCancellation(
  tx: Tx,
  input: {
    goalTaskId: string;
    childTaskId: string;
    commandId: string;
    requestHash: string;
    disposition: "cancelled" | "failed_child_retired";
    cycle: number;
    previousLifecycleEventId: string;
  },
): Promise<void> {
  const appended = await appendAndProjectTaskLifecycle(tx, {
    taskId: input.goalTaskId,
    dedupeKey: `goal-child-cancel:${input.commandId}`,
    previousLifecycleEventId: input.previousLifecycleEventId,
    source: "agent",
    payload: {
      type: "GoalChildCancellationRecorded",
      cycle: input.cycle,
      commandId: input.commandId,
      requestHash: input.requestHash,
      childTaskId: input.childTaskId,
      disposition: input.disposition,
    },
    lockOwners: (ownerTx) => readLifecycleOwnerIds(ownerTx, input.goalTaskId, input.cycle),
  });
  if (!appended.applied) throw new McpToolError("goal child cancellation fact became obsolete");
}

async function goalProgressCommandRecorded(
  tx: Tx,
  goalTaskId: string,
  commandId: string,
  requestHash: string,
): Promise<boolean> {
  const [recorded] = await tx
    .select({ payload: events.payload })
    .from(events)
    .where(
      and(
        eq(events.lifecycleTaskId, goalTaskId),
        eq(events.dedupeKey, `goal-progress:${commandId}`),
      ),
    )
    .limit(1);
  if (recorded === undefined) {
    // Partial progress owns the presentation-mutation receipt for this id.
    const [projectionOrigin] = await tx
      .select({ mutationHash: taskEffectOrigins.mutationHash })
      .from(taskEffectOrigins)
      .where(
        and(
          eq(taskEffectOrigins.taskId, goalTaskId),
          eq(taskEffectOrigins.originKey, stableTaskEffectOriginKey("projection", commandId)),
        ),
      )
      .limit(1);
    if (projectionOrigin === undefined) return false;
    if (projectionOrigin.mutationHash === requestHash) return true;
    throw new McpToolError("goal progress command id conflicts with another request");
  }
  const payload = taskLifecycleEventPayloadSchema.safeParse(recorded.payload);
  if (
    !payload.success ||
    payload.data.type !== "TaskAssessmentStarted" ||
    payload.data.goalProgress?.commandId !== commandId ||
    payload.data.goalProgress.requestHash !== requestHash
  ) {
    throw new McpToolError("goal progress command id conflicts with another request");
  }
  return true;
}

/**
 * Card targets for the goal and one child. Plain targets, not reservations:
 * both rows are already locked by the command's authority and child locks, and
 * `recordTaskCardUpsert` registers a card intent after the owner write.
 */
function goalCardTarget(projectId: string, goalTaskId: string): LockedTaskCardMutation {
  return { projectId, taskId: goalTaskId, writerKind: "task" };
}

function childCardTarget(projectId: string, childTaskId: string): LockedTaskCardMutation {
  return { projectId, taskId: childTaskId, writerKind: "task" };
}

async function publishGoalAndChild(db: AppDb, goalTaskId: string, childTaskId: string) {
  await publishCommittedTaskMutationWithoutPreImage(db, {
    taskId: goalTaskId,
    signals: [{ tag: "taskChanged" }, { tag: "taskListChanged" }],
  });
  await publishCommittedTaskMutationWithoutPreImage(db, {
    taskId: childTaskId,
    signals: [{ tag: "taskChanged" }, { tag: "taskListChanged" }],
    entitySources: ["tasks.identity"],
  });
}

/* ————————————————————————————————————————————————————————————————————————— */
/*  create_child                                                         */
/* ————————————————————————————————————————————————————————————————————————— */

export interface CreateGoalChildInput {
  title: string;
  user_managed: boolean;
  assignment?: string;
  content?: string;
  workflow: string;
  require_plan_approval?: boolean;
  from_result?: string;
}

export interface CreateGoalChildHooks {
  /** Interleaving seam; production callers leave this unset. */
  afterSharedLocks?: () => void | Promise<void>;
}

const REPLACEMENT_SOURCE_UNIQUE_INDEX = "tasks_replacement_source_attempt_uidx";
const replacementSourceAttempt = alias(resultAttempts, "replacement_source_attempt");
const replacementLineageRoot = alias(validationFindings, "replacement_lineage_root");

function namedPgUniqueViolation(error: Error, constraint: string): boolean {
  let current: Error | undefined = error;
  for (let depth = 0; depth < 8 && current !== undefined; depth += 1) {
    const pg = current as Error & { code?: string; constraint?: string };
    if (pg.code === "23505" && pg.constraint === constraint) return true;
    current = current.cause instanceof Error ? current.cause : undefined;
  }
  return false;
}

function normalizeReplacementSourceRef(session: ResolvedMcpSession, value: string): string {
  const ref = parseUncRef(value);
  if (ref?.kind !== "resultAttempt" || ref.projectSlug !== session.projectSlug) {
    throw new McpToolError(`create_child_invalid_from_result:${value}`);
  }
  return formatResultAttemptRef(ref.projectSlug, ref.resultSequence, ref.attempt);
}

async function loadReplacementForAttempt(
  db: AppDb,
  projectId: string,
  attemptId: string,
): Promise<{ id: string; number: number } | null> {
  const [replacement] = await db
    .select({ id: tasks.id, number: tasks.number })
    .from(tasks)
    .where(and(eq(tasks.projectId, projectId), eq(tasks.replacementSourceAttemptId, attemptId)))
    .limit(1);
  return replacement ?? null;
}

/** A reopened execute cycle inherits the exact Plan that released its preceding execution. */
async function readGoalChildCreationPlanOwnerId(db: AppDb | Tx, goalTaskId: string) {
  const currentPlanId = await readCurrentPlanOwnerId(db, goalTaskId);
  if (currentPlanId !== null) return currentPlanId;
  const replay = await loadTaskLifecycleReplay(db, goalTaskId);
  if (replay.state.phase !== "execute" || replay.state.cycle <= 1) return null;
  let reopenedCurrentCycle = false;
  for (const event of replay.orderedEvents.toReversed()) {
    if (!replay.appliedEventIds.has(event.id)) continue;
    const payload = taskLifecycleEventPayloadSchema.parse(event.payload);
    if (payload.type === "TaskReopened" && payload.cycle === replay.state.cycle) {
      reopenedCurrentCycle = true;
    }
    if (payload.type === "TaskExecutionStarted") {
      return reopenedCurrentCycle ? payload.planId : null;
    }
  }
  return null;
}

/**
 * Create and canonically start a goal child on the goalie runtime.
 * The child inherits the goal branch and a non-goal workflow.
 */
export async function mcpCreateGoalChild(
  db: AppDb,
  session: ResolvedMcpSession,
  input: CreateGoalChildInput,
  hooks?: CreateGoalChildHooks,
  identity?: { commandId: string },
): Promise<{ task_id: string; taskDbId: string }> {
  const resultInvalidationPostcommit: import("@/server/engine/results/invalidation").FrozenResultInvalidationPostcommitCollector =
    [];
  const goalTaskId = requireGoalie(session);
  if (typeof input.user_managed !== "boolean") throw new McpToolError("user_managed is required");
  const assignment = input.assignment ?? input.content;
  if (!assignment?.trim()) {
    throw new McpToolError("assignment is required");
  }
  const normalizedFromResult =
    input.from_result === undefined
      ? undefined
      : normalizeReplacementSourceRef(session, input.from_result);
  const commandId = identity?.commandId ?? ulid();
  const receiptFields = (requirePlanApproval: boolean) => ({
    goalTaskId,
    title: input.title,
    assignment: normalizeMarkdown(assignment),
    workflow: input.workflow,
    userManaged: input.user_managed,
    requirePlanApproval,
    ...(normalizedFromResult === undefined ? {} : { fromResult: normalizedFromResult }),
  });
  // Receipt encodings: v2 (stored) hashes an omitted Plan approval as true;
  // the unversioned encoding hashes it as false.
  const receiptPayloadHash = goalCommandPayloadHash("create_child", {
    receiptVersion: 2,
    ...receiptFields(input.require_plan_approval ?? true),
  });
  const legacyReceiptPayloadHash = goalCommandPayloadHash(
    "create_child",
    receiptFields(input.require_plan_approval ?? false),
  );
  const [replay] = await db
    .select({ id: tasks.id, number: tasks.number, payloadHash: tasks.creationRequestHash })
    .from(tasks)
    .where(
      and(
        eq(tasks.creationCommandScope, "task"),
        eq(tasks.creationCommandScopeId, goalTaskId),
        eq(tasks.creationCommandId, commandId),
      ),
    )
    .limit(1);
  if (replay) {
    if (
      replay.payloadHash !== receiptPayloadHash &&
      replay.payloadHash !== legacyReceiptPayloadHash
    ) {
      throw new McpToolError("command id conflicts with the committed request");
    }
    const [created] = await db
      .select({ id: tasks.id, number: tasks.number })
      .from(tasks)
      .where(eq(tasks.id, replay.id))
      .limit(1);
    if (!created) throw new McpToolError("committed goal child is missing");
    await requestRoutedTaskStart(db, created.id);
    return { task_id: formatTaskRef(session.projectSlug, created.number), taskDbId: created.id };
  }

  let replacementSource: Extract<GoalReviewTarget, { kind: "result" }> | null = null;
  if (normalizedFromResult !== undefined) {
    let resolved: GoalReviewTarget;
    try {
      resolved = await resolveGoalReviewTarget(db, session, normalizedFromResult);
    } catch (error) {
      if (error instanceof McpToolError) {
        throw new McpToolError(`create_child_source_not_direct_child:${normalizedFromResult}`);
      }
      throw error;
    }
    if (resolved.kind !== "result") {
      throw new McpToolError(`create_child_invalid_from_result:${normalizedFromResult}`);
    }
    replacementSource = resolved;
  }

  const goal = await loadGoalTask(db, goalTaskId);
  // Plan gate — the goalie must have set the goal target before spinning up
  // children. Target = goal content populated (via fill_task_details) and, when
  // the goal requires plan approval, an approved goal plan.
  if (goal.content.trim() === "") {
    throw new McpToolError(
      "set the goal target first (fill_task_details) before creating children",
    );
  }
  if (goal.requirePlanApproval) {
    const planId = await readGoalChildCreationPlanOwnerId(db, goalTaskId);
    const [plan] =
      planId === null
        ? []
        : await db
            .select({ approvalStatus: plans.approvalStatus })
            .from(plans)
            .where(and(eq(plans.taskId, goalTaskId), eq(plans.id, planId)))
            .limit(1);
    if (plan?.approvalStatus !== "approved") {
      throw new McpToolError(GOAL_CHILD_PLAN_APPROVAL_REFUSAL);
    }
  }

  // Resolve the workflow by name, scoped to the project. Children are code
  // tasks and therefore run only under standard workflows.
  const wfRows = await db
    .select()
    .from(workflows)
    .where(and(eq(workflows.projectId, session.projectId), eq(workflows.name, input.workflow)))
    .limit(1);
  const wf = wfRows[0];
  if (wf === undefined) {
    throw new McpToolError(`workflow "${input.workflow}" not active in project`);
  }
  if (wf.deletedAt !== null) {
    throw new McpToolError(`workflow "${input.workflow}" not active in project`);
  }
  if (wf.isGoalWorkflow) {
    throw new McpToolError(
      `workflow "${input.workflow}" is a goal workflow — pick a standard code workflow for a child`,
    );
  }
  assertGeneralWorkflow(wf, (message) => new McpToolError(message));
  if (wf.isCollabWorkflow) {
    throw new McpToolError(
      `workflow "${input.workflow}" is a collab workflow — pick a standard code workflow for a child`,
    );
  }

  // Honor the goal's child-workflow allow-list. When the goal
  // restricts its children to a subset of workflows, reject anything outside it;
  // an unrestricted goal (no allow-list) accepts any non-goal workflow.
  const policy = await resolveChildWorkflowPolicy(db, { ...goal, kind: "goal" });
  if (policy && !policy.has(wf.id)) {
    throw new McpToolError(
      `workflow "${input.workflow}" is not allowed for this goal's children — pick one of the goal's allowed workflows (list_workflows)`,
    );
  }

  // Pin the child's per-worker-role config from the goal's allow-list entry for
  // this workflow. The COORDINATOR config remains on the parent goal and is
  // resolved for Task Setup plus both scheduled and direct spawn paths; here we
  // seed only the child's own worker overrides (role id → AgentConfig), which
  // `preCreateWorkflowAgents` reads at worker pre-creation. Absent → the child's
  // workers use their role defaults.
  const pinned = policy?.get(wf.id);
  let childWorkerOverrides: Record<string, AgentConfig> | null = null;
  if (pinned) {
    const workerCfgs = Object.fromEntries(
      Object.entries(pinned).filter(([roleId]) => roleId !== wf.coordinatorRoleId),
    );
    if (Object.keys(workerCfgs).length > 0) childWorkerOverrides = workerCfgs;
  }

  const id = ulid();
  const taskArtifactId = ulid();
  const content = normalizeMarkdown(assignment);
  const brief = "";
  let newNumber = 0;
  let carriedFindingIds: string[] = [];
  let carriedFindingRefs: string[] = [];
  let replacementPacketFindings: GoalChildFindingPacketSourceItem[] = [];
  let replayTask!: Parameters<typeof recoverTaskCreateClaim>[1]["task"];
  try {
    await withNotificationPublicationTransaction(db, async (tx) => {
      await lockNormalTaskCreation(tx, session.projectId);
      await lockProjectInsertFence(tx, session.projectId);
      const lockedWorkflow = await lockWorkflowForKind(tx, wf.id, "share");
      if (
        lockedWorkflow?.projectId !== session.projectId ||
        lockedWorkflow.deletedAt !== null ||
        lockedWorkflow.isGoalWorkflow ||
        lockedWorkflow.isManagerWorkflow ||
        lockedWorkflow.isCollabWorkflow
      ) {
        throw new McpToolError("workflow is not an active standard workflow");
      }
      const [lockedGoal] = await tx
        .select()
        .from(tasks)
        .where(and(eq(tasks.id, goalTaskId), eq(tasks.projectId, session.projectId)))
        .for(TASK_ROW_LOCK)
        .limit(1);
      const [lockedGoalStateRow] = await tx
        .select()
        .from(taskStates)
        .where(eq(taskStates.taskId, goalTaskId))
        .for("update")
        .limit(1);
      if (lockedGoal?.kind !== "goal" || lockedGoalStateRow === undefined) {
        throw new McpToolError("goal task not found");
      }
      const lockedGoalState = lockedGoalStateRow;
      if (lockedGoalState.pausedAt !== null)
        throw new McpToolError("Task paused by user. ask_user if you are blocked");
      let lockedPlanApproval: "pending" | "approved" | "rejected" | undefined;
      if (lockedGoal.requirePlanApproval) {
        const planId = await readGoalChildCreationPlanOwnerId(tx, goalTaskId);
        const [lockedPlan] =
          planId === null
            ? []
            : await tx
                .select({ approvalStatus: plans.approvalStatus })
                .from(plans)
                .where(and(eq(plans.taskId, goalTaskId), eq(plans.id, planId)))
                .for("update")
                .limit(1);
        lockedPlanApproval = lockedPlan?.approvalStatus;
      }
      const [lockedGoalie] = await tx
        .select({
          taskId: agents.taskId,
          state: agents.state,
          executionGeneration: agents.executionGeneration,
          branchName: agents.branchName,
          runtimeId: agents.runtimeId,
          executionRepo: agents.executionRepo,
        })
        .from(agents)
        .where(eq(agents.id, session.agentId))
        .for("update")
        .limit(1);
      // Recheck only after every shared serialization row is held. A terminal
      // parent or replacement goalie that won first cannot be followed by an
      // insert from this stale MCP call.
      if (lockedGoalState.phase !== "execute" || lockedGoalState.outcome !== null) {
        throw new McpToolError("goal is no longer executing");
      }
      if (lockedGoal.content.trim() === "") {
        throw new McpToolError(
          "set the goal target first (fill_task_details) before creating children",
        );
      }
      if (lockedGoal.requirePlanApproval && lockedPlanApproval !== "approved") {
        throw new McpToolError(GOAL_CHILD_PLAN_APPROVAL_REFUSAL);
      }
      if (
        lockedGoalie?.taskId !== goalTaskId ||
        lockedGoalie.executionGeneration !== session.executionGeneration ||
        !LIVE_AGENT_STATES.includes(lockedGoalie.state as never)
      ) {
        throw new McpToolError("goalie session is no longer authoritative");
      }
      const selected = await readTaskExecutionRepository(tx, lockedGoal);
      if (
        selected.kind !== "pinned" ||
        !lockedGoalie.executionRepo ||
        lockedGoalie.executionRepo.readOnly ||
        !pinnedRepositoryMatchesSnapshot(selected, lockedGoalie.executionRepo)
      )
        throw new TaskRepositoryUnavailable();
      await assertPinnedRepositoryReady(tx, selected);
      if (replacementSource !== null && normalizedFromResult !== undefined) {
        const [lockedSource] = await tx
          .select()
          .from(tasks)
          .where(eq(tasks.id, replacementSource.child.id))
          .for(TASK_ROW_LOCK)
          .limit(1);
        const [lockedSourceState] = await tx
          .select({ phase: taskStates.phase })
          .from(taskStates)
          .where(eq(taskStates.taskId, replacementSource.child.id))
          .for("update")
          .limit(1);
        const sourceTaskRef =
          lockedSource === undefined
            ? formatTaskRef(session.projectSlug, replacementSource.child.number)
            : formatTaskRef(session.projectSlug, lockedSource.number);
        if (
          lockedSource?.projectId !== session.projectId ||
          lockedSource.goalTaskId !== goalTaskId ||
          lockedSource.remoteId !== lockedGoal.remoteId ||
          (lockedGoal.remoteId !== null && lockedSource.baseBranch !== lockedGoalie.branchName) ||
          lockedSource.relatedTaskId !== goalTaskId
        ) {
          throw new McpToolError(`create_child_source_not_direct_child:${normalizedFromResult}`);
        }
        if (lockedSource.userManaged && !input.user_managed) {
          throw new McpToolError("user_managed must match replacement source (true)");
        }
        if (lockedSourceState?.phase === "closed" || lockedSourceState === undefined) {
          throw new McpToolError(
            `create_child_source_terminal:${sourceTaskRef};from_result=${normalizedFromResult}`,
          );
        }

        const liveReplacements = await tx
          .select({ id: tasks.id, number: tasks.number })
          .from(tasks)
          .innerJoin(taskStates, eq(taskStates.taskId, tasks.id))
          .innerJoin(
            replacementSourceAttempt,
            eq(replacementSourceAttempt.id, tasks.replacementSourceAttemptId),
          )
          .where(
            and(
              eq(tasks.projectId, session.projectId),
              eq(replacementSourceAttempt.taskId, lockedSource.id),
              ne(taskStates.phase, "closed"),
            ),
          )
          .orderBy(...parentFirstTaskOrder)
          .for(TASK_ROW_LOCK);
        if (liveReplacements.length > 0) {
          throw new McpToolError(
            `create_child_live_replacement:${liveReplacements
              .map((replacement) => formatTaskRef(session.projectSlug, replacement.number))
              .join(",")};from_result=${normalizedFromResult}`,
          );
        }

        const [lockedAttempt] = await tx
          .select({
            result: taskResults,
            attempt: resultAttempts,
          })
          .from(resultAttempts)
          .innerJoin(taskResults, eq(taskResults.id, resultAttempts.resultId))
          .where(
            and(
              eq(resultAttempts.taskId, lockedSource.id),
              eq(resultAttempts.resultId, replacementSource.resultId),
              eq(resultAttempts.id, replacementSource.attemptId),
            ),
          )
          .for("update")
          .limit(1);
        if (
          lockedAttempt?.result.projectId !== session.projectId ||
          lockedAttempt.result.state !== "open" ||
          lockedAttempt.result.currentAttemptId !== replacementSource.attemptId ||
          lockedAttempt.attempt.projectId !== session.projectId ||
          lockedAttempt.attempt.state !== "submitted"
        ) {
          throw new McpToolError(`create_child_result_attempt_stale:${normalizedFromResult}`);
        }
        if (
          !(await goalChildReviewBudget(tx, lockedAttempt.result.id, lockedAttempt.attempt.id))
            .capped
        ) {
          throw new McpToolError(
            `create_child_attempt_not_capped:${normalizedFromResult};attempt=${String(lockedAttempt.attempt.attemptNumber)},cap=${String(GOAL_CHILD_RESULT_ATTEMPT_CAP)}`,
          );
        }

        const snapshots = await tx
          .select({
            id: resultItems.id,
            projectId: resultItems.projectId,
            sourceTaskId: resultItems.snapshotSourceTaskId,
            position: resultItems.position,
            branch: resultItems.snapshotBranch,
            headSha: resultItems.snapshotHeadSha,
          })
          .from(resultItems)
          .where(
            and(
              eq(resultItems.attemptId, replacementSource.attemptId),
              eq(resultItems.registeredType, "goal_child_snapshot"),
              eq(resultItems.role, "primary"),
              sql`${resultItems.snapshotBranch} IS NOT NULL`,
              sql`${resultItems.snapshotHeadSha} IS NOT NULL`,
            ),
          )
          .for("update");
        if (snapshots.length === 0) {
          throw new McpToolError(`create_child_snapshot_missing:${normalizedFromResult}`);
        }
        if (snapshots.length !== 1) {
          throw new McpToolError(`create_child_snapshot_ambiguous:${normalizedFromResult}`);
        }
        const snapshot = snapshots[0];
        if (snapshot?.position !== 0) {
          throw new McpToolError(`create_child_snapshot_missing:${normalizedFromResult}`);
        }
        if (snapshot.projectId !== session.projectId || snapshot.sourceTaskId !== lockedSource.id) {
          throw new McpToolError(`create_child_snapshot_project_mismatch:${normalizedFromResult}`);
        }
        if (lockedSource.runtimeId === null) {
          throw new McpToolError(
            `create_child_source_runtime_missing:${sourceTaskRef};from_result=${normalizedFromResult}`,
          );
        }
        if (lockedGoalie.runtimeId !== lockedSource.runtimeId) {
          throw new McpToolError(
            `create_child_runtime_mismatch:${sourceTaskRef};source_runtime=${lockedSource.runtimeId};goalie_runtime=${lockedGoalie.runtimeId ?? "null"};from_result=${normalizedFromResult}`,
          );
        }
        await goalieFindingRefusal(
          tx,
          lockedSource.id,
          { targetKind: "result", attemptId: replacementSource.attemptId },
          "create_child",
        );
        const openFindings = await tx
          .select({
            id: validationFindings.id,
            projectId: validationFindings.projectId,
            lineageRootFindingId: validationFindings.lineageRootFindingId,
            lineageRootProjectId: replacementLineageRoot.projectId,
            validationProjectId: validations.projectId,
            severity: validationFindings.severity,
            title: validationFindings.title,
            detail: validationFindings.detail,
            refs: validationFindings.refs,
            lineageDecision: replacementLineageRoot.decision,
            lineageAuthorizedChange: replacementLineageRoot.authorizedChange,
          })
          .from(validationFindings)
          .innerJoin(validations, eq(validations.id, validationFindings.validationId))
          .innerJoin(
            replacementLineageRoot,
            eq(replacementLineageRoot.id, validationFindings.lineageRootFindingId),
          )
          .where(
            and(
              or(
                eq(validations.taskId, lockedSource.id),
                eq(validationFindings.carriedToTaskId, lockedSource.id),
              ),
              eq(validationFindings.status, "open"),
            ),
          )
          .orderBy(asc(validationFindings.createdAt), asc(validationFindings.id))
          .for("update");
        if (
          openFindings.some(
            (finding) =>
              finding.projectId !== session.projectId ||
              finding.validationProjectId !== session.projectId ||
              finding.lineageRootProjectId !== session.projectId,
          )
        ) {
          const findingRefs = await formatValidationFindingIds(
            tx,
            openFindings.map((finding) => finding.id),
          );
          const mismatched = openFindings.filter(
            (finding) =>
              finding.projectId !== session.projectId ||
              finding.validationProjectId !== session.projectId ||
              finding.lineageRootProjectId !== session.projectId,
          );
          throw new McpToolError(
            `create_child_finding_project_mismatch:${mismatched
              .map((finding) => findingRefs.get(finding.id) ?? finding.id)
              .join(",")};from_result=${normalizedFromResult}`,
          );
        }
        const findingRefs = await formatValidationFindingIds(
          tx,
          openFindings.map((finding) => finding.id),
        );
        replacementPacketFindings = openFindings.flatMap((finding) => {
          if (finding.lineageDecision !== "fix" && finding.lineageDecision !== "answer") {
            return [];
          }
          return [
            {
              id: finding.id,
              lineageRootFindingId: finding.lineageRootFindingId,
              severity: finding.severity,
              decision: finding.lineageDecision,
              authorizedChange: finding.lineageAuthorizedChange,
              title: finding.title,
              detail: finding.detail,
              refs: finding.refs,
            },
          ];
        });
        carriedFindingIds = openFindings.map((finding) => finding.id);
        carriedFindingRefs = openFindings.map(
          (finding) => findingRefs.get(finding.id) ?? finding.id,
        );
      }
      await hooks?.afterSharedLocks?.();
      let artifactReservation: Awaited<ReturnType<typeof reserveArtifactInsert>> | undefined;
      newNumber = await allocateProjectOwnedSerial(tx, session.projectId, "task");
      const childValidationEffort =
        lockedGoal.goalChildValidationEffort?.[wf.id] ??
        (await preferredValidationEffort(tx, {
          userId: lockedGoal.createdBy,
          taskId: id,
          kind: "regular",
          deliveryCode: "required",
          currentEffort: "off",
          workflowId: wf.id,
        })) ??
        "off";
      const task = withTaskExecutionPolicy({
        id,
        projectId: session.projectId,
        number: newNumber,
        kind: "regular" as const,
        ...taskCreationPolicy({ product: "code", directGoalChild: true }),
        goalTaskId,
        parentTaskId: goalTaskId,
        userManaged: replacementSource?.child.userManaged ?? input.user_managed,
        relatedTaskId: goalTaskId,
        workflowId: wf.id,
        slug: goalChildSlug(input.title),
        title: input.title,
        content,
        brief,
        remoteId: lockedGoal.remoteId,
        baseBranch: lockedGoalie.branchName,
        workerAgentOverrides: childWorkerOverrides,
        createdBy: lockedGoal.createdBy,
        requirePlanApproval: input.require_plan_approval ?? true,
        // The goal's per-workflow `goalChildValidationEffort` override wins;
        // otherwise the goal creator's preferred validation effort applies.
        validationEffort: childValidationEffort,
        ...(replacementSource === null
          ? {}
          : { replacementSourceAttemptId: replacementSource.attemptId }),
      }) satisfies typeof tasks.$inferInsert;
      replayTask = task;
      await createTaskWithLifecycle(tx, {
        task: withTaskExecutionPolicy(task),
        commandId,
        ingress: "mcp_agent",
        receipt: { scope: "task", scopeId: goalTaskId },
        receiptPayloadHash,
        publicationTargets: [
          {
            taskId: goalTaskId,
            get sources() {
              return [
                ...(["tasks.goal_task", "artifacts", "artifacts.detail"] as const),
                ...(resultInvalidationPostcommit.some((item) => item.taskId === goalTaskId)
                  ? ([
                      "reducer",
                      "result_attempts",
                      "validations",
                      "todos",
                      "agents",
                      "task_effects",
                    ] as const)
                  : []),
              ];
            },
          },
        ],
        beforeCardAllocation: async (createTx) => {
          artifactReservation = await reserveArtifactInsert(createTx, {
            projectId: session.projectId,
            taskId: goalTaskId,
          });
          return null;
        },
        resultInvalidationPostcommit,
      });
      await associateWireframeReferencesInTransaction(tx, {
        kind: "author_controlled_wireframe_text",
        taskId: id,
        actor: { kind: "agent" },
        markdown: [input.title, content, brief].join("\n\n"),
      });
      if (carriedFindingIds.length > 0) {
        const marked = await tx
          .update(validationFindings)
          .set({ carriedToTaskId: id, updatedAt: new Date() })
          .where(
            and(
              inArray(validationFindings.id, carriedFindingIds),
              eq(validationFindings.projectId, session.projectId),
              eq(validationFindings.status, "open"),
            ),
          )
          .returning({ id: validationFindings.id });
        if (marked.length !== carriedFindingIds.length) {
          throw new McpToolError(`create_child_carry_write_lost:${carriedFindingRefs.join(",")}`);
        }
      }
      if (replacementSource !== null && normalizedFromResult !== undefined) {
        const [createdTask] = await tx.select().from(tasks).where(eq(tasks.id, id)).limit(1);
        if (!createdTask) throw new Error("replacement child is missing after creation");
        const bootstrap = buildTaskAssignment({
          ...createdTask,
          ref: formatTaskRef(session.projectSlug, createdTask.number),
          resultContract: renderResultContract(await resolveResultPolicy(tx, id)),
        });
        const packet = await buildGoalChildFindingPacket(tx, {
          resultAttemptRef: normalizedFromResult,
          findings: replacementPacketFindings,
          assignment: composeTaskFieldForAgent(createdTask, "content"),
          bootstrap,
        });
        await associateWireframeReferencesInTransaction(tx, {
          kind: "author_controlled_wireframe_text",
          taskId: id,
          actor: { kind: "agent" },
          markdown: replacementPacketFindings
            .flatMap((finding) => [
              finding.title,
              finding.detail ?? "",
              finding.authorizedChange ?? "",
            ])
            .join("\n\n"),
          selectedWireframeRefs: packet.findings.flatMap((finding) => finding.refs ?? []),
        });
        try {
          assertPendingAgentInputPayload(packet.payload);
        } catch (error) {
          if (!(error instanceof RangeError)) throw error;
          const largestFindings = packet.findings
            .map((finding) => ({
              ref: finding.ref,
              bytes: pendingAgentInputPayloadBytes(
                renderGoalChildFindingPacket({
                  resultAttemptRef: normalizedFromResult,
                  findings: [finding],
                  assignment: "",
                }),
              ),
            }))
            .sort((left, right) => right.bytes - left.bytes)
            .slice(0, 3)
            .map((finding) => finding.ref);
          throw new McpToolError(
            `create_child_first_block_too_large:bytes=${String(pendingAgentInputPayloadBytes(packet.payload))},max=${String(PENDING_AGENT_INPUT_MAX_PAYLOAD_BYTES)};largest_findings=${largestFindings.join(",") || "none"}`,
          );
        }
        await tx
          .update(tasks)
          .set({
            metadata: {
              [REPLACEMENT_FIRST_ASSIGNMENT_METADATA_KEY]: packet.payload,
              [REPLACEMENT_FIRST_ASSIGNMENT_SNAPSHOT_KEY]: {
                resultAttemptRef: normalizedFromResult,
                findings: packet.findings,
              },
            },
          })
          .where(eq(tasks.id, id));
      }
      if (artifactReservation === undefined) {
        throw new Error("goal-child artifact ownership reservation missing");
      }
      await insertArtifact(
        tx,
        {
          id: taskArtifactId,
          taskId: goalTaskId,
          agentId: session.agentId,
          type: "task",
          title: input.title,
          refData: { child_task_number: newNumber, child_task_id: id },
        },
        { reservation: artifactReservation, resultInvalidationPostcommit },
      );
      if (lockedGoalie.runtimeId === null) throw new McpToolError("goalie runtime is missing");
      await setCreatedTaskRouting(tx, id, lockedGoalie.runtimeId, {
        autoStart: !task.userManaged,
      });
    });
  } catch (error) {
    if (
      replacementSource !== null &&
      error instanceof Error &&
      namedPgUniqueViolation(error, REPLACEMENT_SOURCE_UNIQUE_INDEX)
    ) {
      const winner = await loadReplacementForAttempt(
        db,
        session.projectId,
        replacementSource.attemptId,
      );
      if (winner === null) throw error;
      throw new McpToolError(
        `create_child_live_replacement:${formatTaskRef(session.projectSlug, winner.number)};from_result=${normalizedFromResult ?? replacementSource.attemptId}`,
      );
    }
    if (!(error instanceof DuplicateCreateClaim)) throw error;
    const taskDbId = await recoverTaskCreateClaim(db, {
      task: withTaskExecutionPolicy(replayTask),
      commandId,
      ingress: "mcp_agent",
      receipt: { scope: "task", scopeId: goalTaskId },
      receiptPayloadHash,
      legacyReceiptPayloadHashes: [legacyReceiptPayloadHash],
    });
    const [created] = await db
      .select({ number: tasks.number })
      .from(tasks)
      .where(eq(tasks.id, taskDbId))
      .limit(1);
    if (!created) throw new McpToolError("committed goal child is missing");
    await requestRoutedTaskStart(db, taskDbId);
    return { task_id: formatTaskRef(session.projectSlug, created.number), taskDbId };
  }
  await flushFrozenResultInvalidationPostcommit(db, resultInvalidationPostcommit);
  await appendTaskEvent(db, {
    taskId: goalTaskId,
    agentId: session.agentId,
    eventType: "ArtifactCreated",
    source: "system",
    payload: {
      type: "ArtifactCreated",
      artifactType: "task",
      title: `Task #${String(newNumber)}: ${input.title}`,
      artifactId: taskArtifactId,
      taskDbId: id,
    },
  });
  await requestRoutedTaskStart(db, id);
  return { task_id: formatTaskRef(session.projectSlug, newNumber), taskDbId: id };
}

/* ————————————————————————————————————————————————————————————————————————— */
/*  update_child                                                         */
/* ————————————————————————————————————————————————————————————————————————— */

export interface UpdateChildInput {
  task_id: string;
  user_managed?: boolean;
  title?: string;
  content?: string;
  brief?: string;
}

/** Edit a still-`created` goal child's title/content/brief. */
export async function mcpUpdateChild(
  db: AppDb,
  session: ResolvedMcpSession,
  input: UpdateChildInput,
): Promise<{ ok: true; taskDbId: string }> {
  const goalTaskId = requireGoalie(session);
  const patch: Partial<{ title: string; content: string; brief: string; userManaged: boolean }> =
    {};
  if (input.user_managed !== undefined) patch.userManaged = input.user_managed;
  if (input.title !== undefined) patch.title = input.title;
  if (input.content !== undefined) patch.content = normalizeMarkdown(input.content);
  if (input.brief !== undefined) patch.brief = normalizeMarkdown(input.brief);
  if (Object.keys(patch).length === 0) {
    throw new McpToolError("no fields to update");
  }
  const child = await resolveGoalChild(db, session, goalTaskId, input.task_id);
  const startDemandOutcome = { armed: false };
  await withNotificationPublicationTransaction(db, async (tx) => {
    const authority = await lockParentCommandAuthority(tx, session, goalTaskId);
    const [lockedChild] = await tx
      .select()
      .from(tasks)
      .where(and(eq(tasks.id, child.id), eq(tasks.projectId, child.projectId)))
      .for(TASK_ROW_LOCK)
      .limit(1);
    const [childState] = await tx
      .select({ phase: taskStates.phase })
      .from(taskStates)
      .where(eq(taskStates.taskId, child.id))
      .for("update")
      .limit(1);
    if (authority.state.phase !== "execute" || authority.state.outcome !== null) {
      throw new McpToolError("goal is no longer executing");
    }
    if (
      lockedChild?.goalTaskId !== goalTaskId ||
      lockedChild.relatedTaskId !== goalTaskId ||
      childState?.phase !== "setup"
    ) {
      throw new McpToolError("can only edit children in `created` status");
    }
    const alreadyApplied = Object.entries(patch).every(
      ([key, value]) => lockedChild[key as keyof typeof patch] === value,
    );
    if (alreadyApplied) return;
    await associateWireframeReferencesInTransaction(tx, {
      kind: "author_controlled_wireframe_text",
      taskId: child.id,
      actor: { kind: "agent" },
      markdown: [patch.title, patch.content, patch.brief].filter(Boolean).join("\n\n"),
    });
    let replacementMetadata: z.infer<typeof replacementFirstAssignmentMetadataSchema> | undefined;
    if (lockedChild.replacementSourceAttemptId !== null && input.user_managed === false) {
      const [source] = await tx
        .select({ userManaged: tasks.userManaged })
        .from(resultAttempts)
        .innerJoin(tasks, eq(tasks.id, resultAttempts.taskId))
        .where(eq(resultAttempts.id, lockedChild.replacementSourceAttemptId))
        .limit(1);
      if (source?.userManaged)
        throw new McpToolError("user_managed must match replacement source (true)");
    }
    if (lockedChild.replacementSourceAttemptId !== null) {
      const parsed = replacementFirstAssignmentMetadataSchema.safeParse(lockedChild.metadata);
      if (!parsed.success) {
        throw new McpToolError("replacement first assignment snapshot is missing");
      }
      const editedChild = { ...lockedChild, ...patch };
      const bootstrap = buildTaskAssignment({
        ...editedChild,
        ref: formatTaskRef(session.projectSlug, editedChild.number),
        resultContract: renderResultContract(await resolveResultPolicy(tx, child.id)),
      });
      const snapshot = parsed.data[REPLACEMENT_FIRST_ASSIGNMENT_SNAPSHOT_KEY];
      const payload = renderGoalChildFindingPacket({
        ...snapshot,
        assignment: composeTaskFieldForAgent(editedChild, "content"),
        bootstrap,
      });
      assertPendingAgentInputPayload(payload);
      replacementMetadata = {
        ...parsed.data,
        [REPLACEMENT_FIRST_ASSIGNMENT_METADATA_KEY]: payload,
      };
    }
    const startDemand = childStartDemandPatch(lockedChild, patch.userManaged);
    startDemandOutcome.armed = startDemand.autoStartRequestedAt != null;
    const updated = await tx
      .update(tasks)
      .set({
        ...patch,
        ...startDemand,
        ...textSeqBump(lockedChild, patch),
        ...(replacementMetadata === undefined ? {} : { metadata: replacementMetadata }),
      })
      .where(
        and(
          eq(tasks.id, child.id),
          eq(tasks.projectId, child.projectId),
          eq(tasks.goalTaskId, goalTaskId),
          eq(tasks.relatedTaskId, goalTaskId),
        ),
      )
      .returning({ id: tasks.id });
    if (updated.length !== 1) throw new McpToolError("child relation changed before the edit");
    await recordTaskCardUpsert(tx, goalCardTarget(child.projectId, goalTaskId));
    await recordTaskCardUpsert(tx, childCardTarget(child.projectId, child.id));
  });
  await publishGoalAndChild(db, goalTaskId, child.id);
  if (startDemandOutcome.armed) await requestRoutedTaskStart(db, child.id);
  return { ok: true, taskDbId: child.id };
}

/* ————————————————————————————————————————————————————————————————————————— */
/*  cancel_child                                                         */
/* ————————————————————————————————————————————————————————————————————————— */

/** Cancel any non-terminal direct child, or retire a closed failed child. */
export async function mcpCancelGoalChild(
  db: AppDb,
  session: ResolvedMcpSession,
  input: {
    task_id: string;
    expected_revision?: number;
    expected_cycle?: number;
    expected_goal_task_id?: string | null;
  },
  identity?: { commandId: string },
): Promise<{ ok: true; taskDbId: string }> {
  if (session.childParent === "collab")
    return mcpCancelCollabChild(db, session, input, identity ?? { commandId: ulid() });
  const goalTaskId = requireGoalie(session);
  const commandId = identity?.commandId ?? ulid();
  const child = await resolveGoalChild(db, session, goalTaskId, input.task_id);
  const requestHash = goalCommandPayloadHash("cancel_child", {
    goalTaskId,
    childTaskId: child.id,
  });
  const childState = await readTaskLifecycleState(db, child.id);
  if (childState === null) throw new McpToolError("child state is missing");

  if (childState.phase === "closed" && childState.outcome === "error") {
    const cleanupEffectIds: string[] = [];
    await withNotificationPublicationTransaction(db, async (tx) => {
      const authority = await lockParentCommandAuthority(tx, session, goalTaskId, child.id);
      if (await goalChildCancelCommandRecorded(tx, goalTaskId, child.id, commandId, requestHash)) {
        return;
      }
      markTaskOwnerAcquisition(tx, child.id);
      const [lockedChild] = await tx
        .select({ ...getColumns(tasks), ...goalChildInputPresence(tx, child.id, goalTaskId) })
        .from(tasks)
        .where(and(eq(tasks.id, child.id), eq(tasks.projectId, child.projectId)))
        .for(TASK_ROW_LOCK)
        .limit(1);
      const [lockedState] = await tx
        .select()
        .from(taskStates)
        .where(eq(taskStates.taskId, child.id))
        .for("update")
        .limit(1);
      await assertReplacementConsumptionBeforeSourceRetirement(tx, child.id);
      if (authority.state.phase !== "execute" || authority.state.outcome !== null) {
        throw new McpToolError("goal is no longer executing");
      }
      const state = lockedState ?? null;
      if (
        lockedChild?.goalTaskId !== goalTaskId ||
        lockedChild.parentTaskId !== goalTaskId ||
        lockedChild.relatedTaskId !== goalTaskId ||
        lockedChild.errorArchivedAt !== null ||
        state?.phase !== "closed" ||
        state.outcome !== "error"
      ) {
        throw new McpToolError("can only cancel a child in `created` status or one that failed");
      }

      const childAgents = await tx
        .select()
        .from(agents)
        .where(eq(agents.taskId, child.id))
        .orderBy(asc(agents.id))
        .for("update");
      const retiredAt = new Date();
      for (const agent of childAgents) {
        if (agent.state === "unknown" && agent.pid === null) continue;
        if (agent.lastLifecycleEventId === null || agent.runtimeId === null) {
          throw new McpToolError("child agent lifecycle owner has no runtime identity");
        }
        await appendAndProjectAgentLifecycle<undefined>(tx, {
          taskId: child.id,
          agentId: agent.id,
          dedupeKey: `goal-child-retired:${commandId}:${String(agent.id)}`,
          previousLifecycleEventId: agent.lastLifecycleEventId,
          source: "agent",
          subjectAlreadyLocked: true,
          payload: {
            type: "AgentLifecycleDisconnected",
            agentId: agent.id,
            runtimeId: agent.runtimeId,
            executionGeneration: agent.executionGeneration,
            spawnIncarnationId: agent.turnIncarnationId,
            state: "unknown",
            runtimeObservedAt: retiredAt.toISOString(),
          },
          lockOwners: () => Promise.resolve(),
          onApplied: async (ownerTx) => {
            await ownerTx
              .update(agents)
              .set({ intentionalStopAt: retiredAt, stopReason: "archive_failure" })
              .where(and(eq(agents.id, agent.id), eq(agents.taskId, child.id)));
            return { value: undefined, taskViewsChanged: true };
          },
        });
      }
      await tx
        .update(tasks)
        .set({ errorArchivedAt: retiredAt })
        .where(and(eq(tasks.id, child.id), eq(tasks.projectId, child.projectId)));
      assertGoalChildEntry(tx, child.id, lockedChild.parentTaskId);
      await settleGoalChildInputs(tx, {
        childTaskId: child.id,
        parentTaskId: lockedChild.parentTaskId,
        projectId: child.projectId,
        hasPendingInputs: lockedChild.hasPendingInputs,
        hasQuestions: lockedChild.hasQuestions,
      });
      await armPrCleanup(tx, child.id);
      await armMemoryStageDiscard(tx, {
        taskId: child.id,
        stamp: { kind: "error_archived", stamp: retiredAt.toISOString() },
      });
      await armTaskDataRetention(tx, child.id);
      await appendGoalChildCancellation(tx, {
        goalTaskId,
        childTaskId: child.id,
        commandId,
        requestHash,
        disposition: "failed_child_retired",
        cycle: authority.state.cycle,
        previousLifecycleEventId: authority.lastLifecycleEventId,
      });
      for (const agent of childAgents) {
        const mustStop = agent.state !== "unknown" || agent.pid !== null;
        if (agent.worktreePath === "" && !mustStop) continue;
        const repository = executionGitRepository(agent.executionRepo);
        const armed = await armOriginKeyEffects(
          tx,
          {
            taskId: child.id,
            originKey: stableTaskEffectOriginKey(
              "archive_retirement",
              `${commandId}:${String(agent.id)}`,
            ),
            originCycle: state.cycle,
          },
          preallocateEffectIntents([
            {
              kind: "worktree_cleanup",
              target: String(agent.id),
              payload: {
                worktreePath: agent.worktreePath,
                runtimeId: agent.runtimeId,
                executionGeneration: agent.executionGeneration,
                spawnIncarnationId: agent.turnIncarnationId,
                ...(repository === null ? {} : { repository }),
                archiveRetirement: {
                  goalTaskId,
                  commandId,
                  retiredAt: retiredAt.toISOString(),
                  mustStop,
                },
              },
            },
          ]),
        );
        cleanupEffectIds.push(...armed.map((effect) => effect.id));
      }
      await recordTaskCardUpsert(tx, goalCardTarget(child.projectId, goalTaskId));
      await recordTaskCardUpsert(tx, childCardTarget(child.projectId, child.id));
    });
    if (cleanupEffectIds.length > 0) {
      const effectIds = [...cleanupEffectIds];
      runAfterCommit(db, "archive retirement cleanup", async (root) => {
        await runEffectSweep(root, {
          kinds: NORMAL_RUNTIME_EFFECT_KINDS,
          effectIds,
          limit: effectIds.length,
        });
      });
    }
    await publishGoalAndChild(db, goalTaskId, child.id);
    return { ok: true, taskDbId: child.id };
  }

  await withTerminalLeaseNotificationTransaction(db, async (tx) => {
    const authority = await lockParentCommandAuthority(tx, session, goalTaskId, child.id);
    if (await goalChildCancelCommandRecorded(tx, goalTaskId, child.id, commandId, requestHash)) {
      return;
    }
    markTaskOwnerAcquisition(tx, child.id);
    const [lockedChild] = await tx
      .select()
      .from(tasks)
      .where(and(eq(tasks.id, child.id), eq(tasks.projectId, child.projectId)))
      .for(TASK_ROW_LOCK)
      .limit(1);
    const [lockedState] = await tx
      .select({ phase: taskStates.phase, outcome: taskStates.outcome })
      .from(taskStates)
      .where(eq(taskStates.taskId, child.id))
      .for("update")
      .limit(1);
    await assertReplacementConsumptionBeforeSourceRetirement(tx, child.id);
    if (authority.state.phase !== "execute" || authority.state.outcome !== null) {
      throw new McpToolError("goal is no longer executing");
    }
    if (
      lockedChild?.goalTaskId !== goalTaskId ||
      lockedChild.relatedTaskId !== goalTaskId ||
      lockedState === undefined ||
      lockedState.phase === "closed"
    ) {
      throw new McpToolError("can only cancel a non-terminal child or retire a failed child");
    }
    const won = await claimTaskCloseTransition(tx, child.id, {
      status: "cancelled",
      cause: "agent",
      commandId,
      ingress: "mcp_agent",
      goalParentPrefix: authority.prefix,
      ownerMutations: [
        {
          ownerKind: "task",
          ownerId: null,
          expected: {
            goalTaskId,
            relatedTaskId: goalTaskId,
          },
          changes: {
            goalTaskId,
            relatedTaskId: goalTaskId,
          },
        },
      ],
    });
    if (!won) throw new McpToolError("child state changed before cancellation");
    await appendGoalChildCancellation(tx, {
      goalTaskId,
      childTaskId: child.id,
      commandId,
      requestHash,
      disposition: "cancelled",
      cycle: authority.state.cycle,
      previousLifecycleEventId: authority.lastLifecycleEventId,
    });
    await recordTaskCardUpsert(tx, goalCardTarget(child.projectId, goalTaskId));
  });
  await publishGoalAndChild(db, goalTaskId, child.id);
  return { ok: true, taskDbId: child.id };
}

/* ————————————————————————————————————————————————————————————————————————— */
/*  promote_task_to_backlog                                                   */
/* ————————————————————————————————————————————————————————————————————————— */

/**
 * Hand a task under this goal to the user's global backlog instead of running
 * it as goal work.
 *
 * The goalie is expected to triage everything its children spin off, and until
 * now its only options were "fold it into a wave" or "cancel it" — so anything
 * worth doing but out of scope had to be cancelled or left to rot under a
 * finished goal. Promotion is the third option: the task survives the goal,
 * shows up in the user's Tasks list, and stops blocking `set_task_progress(100)`.
 *
 * The write:
 *   - `promotedToBacklogAt` — prunes the task and its descendants from goal teardown;
 *   - `goalTaskId = null` — removes it from the goal child list;
 *   - `relatedTaskId = <goal>` — provenance, and what keeps the goalie's
 *     `list_tasks`/`update_task`/`cancel_task` reaching it (they walk the
 *     `relatedTaskId` chain), plus the sidebar's per-goal `promoted` group;
 *   - pending automatic start cleared. Only setup tasks can be promoted.
 */
export async function mcpPromoteTaskToBacklog(
  db: AppDb,
  session: ResolvedMcpSession,
  input: {
    task_id: string;
    reason?: string;
    expected_revision?: number;
    expected_cycle?: number;
    expected_goal_task_id?: string | null;
  },
  _identity?: { commandId: string },
): Promise<{ ok: true; taskDbId: string }> {
  const goalTaskId = requireGoalie(session);
  const ref = parseUncRef(input.task_id);
  if (ref?.kind !== "task" || ref.projectSlug !== session.projectSlug) {
    throw new McpToolError("invalid task_id");
  }
  const num = ref.taskNumber;
  const rows = await db
    .select()
    .from(tasks)
    .where(and(eq(tasks.projectId, session.projectId), eq(tasks.number, num)))
    .limit(1);
  const task = rows[0];
  // Reachability is the same "related-of-related is related" rule the goalie's
  // `cancel_task`/`update_task` use — a direct child qualifies through its own
  // `relatedTaskId = goal`, set at creation.
  if (task?.kind !== "regular" && task?.kind !== "collab") {
    throw new McpToolError("task not found under this goal");
  }
  if (!(await isDescendantTask(db, session.projectId, goalTaskId, task.id))) {
    throw new McpToolError("task not found under this goal");
  }
  // A goalie promotion relates the task to the goal, so its replay stays in reach.
  if (task.promotedToBacklogAt != null) {
    return { ok: true, taskDbId: task.id };
  }
  const taskState = await readTaskLifecycleState(db, task.id);
  if (taskState?.phase !== "setup") {
    throw new McpToolError(
      `can only promote a task during setup (this one is ${taskState?.phase ?? "missing"}) — finish, return or cancel it instead`,
    );
  }
  await withNotificationPublicationTransaction(db, async (tx) => {
    await lockNormalTaskCreation(tx, session.projectId);
    const authority = await lockParentCommandAuthority(tx, session, goalTaskId);
    const [locked] = await tx
      .select()
      .from(tasks)
      .where(and(eq(tasks.id, task.id), eq(tasks.projectId, task.projectId)))
      .for(TASK_ROW_LOCK)
      .limit(1);
    const [lockedState] = await tx
      .select({ phase: taskStates.phase })
      .from(taskStates)
      .where(eq(taskStates.taskId, task.id))
      .for("update")
      .limit(1);
    if (locked?.promotedToBacklogAt != null) return;
    if (authority.state.phase !== "execute" || authority.state.outcome !== null) {
      throw new McpToolError("goal is no longer executing");
    }
    if (
      locked?.promotedToBacklogAt !== null ||
      locked.goalTaskId !== task.goalTaskId ||
      locked.relatedTaskId !== task.relatedTaskId ||
      locked.dormantReleasedAt?.getTime() !== task.dormantReleasedAt?.getTime() ||
      lockedState?.phase !== "setup"
    ) {
      throw new McpToolError("task ownership changed before promotion");
    }
    let detachedBase = {};
    if (locked.goalTaskId) {
      if (locked.remoteId !== authority.goal.remoteId) throw new TaskRepositoryUnavailable();
      detachedBase = await selectTaskRepository(tx, { ...locked, baseBranch: null }, true);
    }
    await tx
      .update(tasks)
      .set({
        promotedToBacklogAt: new Date(),
        relatedTaskId: goalTaskId,
        ...detachedBase,
        goalTaskId: null,
        parentTaskId: null,
        autoStartRequestedAt: null,
        dormantReleasedAt: null,
      })
      .where(and(eq(tasks.id, task.id), eq(tasks.projectId, task.projectId)));
    await recordTaskCardUpsert(tx, goalCardTarget(task.projectId, goalTaskId));
    await recordTaskCardUpsert(tx, childCardTarget(task.projectId, task.id));
  });
  await publishGoalAndChild(db, goalTaskId, task.id);
  return { ok: true, taskDbId: task.id };
}

/**
 * Hand a draft the collab's work created to the user's backlog. The draft
 * keeps its creator as `relatedTaskId` (provenance) and stops nesting under
 * it; `promotedToBacklogAt` prunes it from the collab's ownership, so it no
 * longer blocks completion and survives the collab.
 */
export async function mcpPromoteCollabDraftToBacklog(
  db: AppDb,
  session: ResolvedMcpSession,
  input: { task_id: string },
): Promise<{ ok: true; taskDbId: string; projectId: string }> {
  requireCollabParent(session);
  const task = await resolveAccountTaskRef(db, session, input.task_id);
  if (task?.kind !== "regular" && task?.kind !== "collab")
    throw new McpToolError("task not found under this collab");
  if (!(await isCollabOwnedDraft(db, session, task.id)))
    throw new McpToolError("task not found under this collab");
  const state = await readTaskLifecycleState(db, task.id);
  if (state?.phase !== "setup")
    throw new McpToolError(
      `can only promote a task during setup (this one is ${state?.phase ?? "missing"}) — cancel it instead`,
    );
  await withNotificationPublicationTransaction(db, async (tx) => {
    const authority = await lockParentCommandAuthority(tx, session, session.taskId);
    const [locked] = await tx
      .select()
      .from(tasks)
      .where(eq(tasks.id, task.id))
      .for(TASK_ROW_LOCK)
      .limit(1);
    const [lockedState] = await tx
      .select({ phase: taskStates.phase })
      .from(taskStates)
      .where(eq(taskStates.taskId, task.id))
      .for("update")
      .limit(1);
    if (locked?.promotedToBacklogAt != null) return;
    if (
      (authority.state.phase !== "execute" && authority.state.phase !== "assess") ||
      authority.state.outcome !== null
    )
      throw new McpToolError("collab is no longer active");
    if (
      locked?.parentTaskId !== null ||
      lockedState?.phase !== "setup" ||
      !(await isCollabOwnedDraft(tx, session, task.id))
    )
      throw new McpToolError("task ownership changed before promotion");
    await tx
      .update(tasks)
      .set({
        promotedToBacklogAt: new Date(),
        goalTaskId: null,
        parentTaskId: null,
        autoStartRequestedAt: null,
        dormantReleasedAt: null,
      })
      .where(and(eq(tasks.id, task.id), eq(tasks.projectId, task.projectId)));
    await recordTaskCardUpsert(tx, goalCardTarget(session.projectId, session.taskId));
    await recordTaskCardUpsert(tx, childCardTarget(task.projectId, task.id));
  });
  await publishGoalAndChild(db, session.taskId, task.id);
  return { ok: true, taskDbId: task.id, projectId: task.projectId };
}

/* ————————————————————————————————————————————————————————————————————————— */
/*  accept                                                             */
/* ————————————————————————————————————————————————————————————————————————— */

interface VerifiedGoalChildLineage {
  acceptedHeadSha: string;
  mergeSha: string;
  branchFence: GoalChildAcceptanceFence;
}

export interface AcceptResultHooks {
  beforeLineageIo?: () => Promise<void>;
  verifyResultLineage?: (input: {
    taskId: string;
    attemptId: string;
    mergeSha: string;
    writerFreeze: GoalChildWriterFreeze;
  }) => Promise<VerifiedGoalChildLineage>;
  freezeWriter?: (input: {
    taskId: string;
    projectId: string;
    reviewOwner: { kind: "result_attempt"; id: string };
    goalReviewAuthority: GoalReviewAuthority;
  }) => Promise<GoalChildWriterFreeze>;
}

async function verifyGoalChildResultLineage(
  db: AppDb,
  session: ResolvedMcpSession,
  child: typeof tasks.$inferSelect,
  attemptId: string,
  suppliedMergeSha: string,
  writerFreeze: GoalChildWriterFreeze,
  goalieProcess: GoalReviewProcessWitness,
  reviewAuthority: GoalChildResultReviewAuthority,
): Promise<VerifiedGoalChildLineage> {
  const frozen = await db
    .select({ branch: resultItems.snapshotBranch, headSha: resultItems.snapshotHeadSha })
    .from(resultItems)
    .where(
      and(
        eq(resultItems.attemptId, attemptId),
        eq(resultItems.registeredType, "goal_child_snapshot"),
        eq(resultItems.role, "primary"),
        eq(resultItems.snapshotSourceTaskId, child.id),
      ),
    )
    .limit(1)
    .then((rows) => rows[0]);
  if (!frozen?.branch || !frozen.headSha) {
    throw new McpToolError("goal-child Result branch evidence is stale");
  }
  return verifyGoalChildLineage(
    db,
    session,
    child,
    { branch: frozen.branch, headSha: frozen.headSha },
    suppliedMergeSha,
    writerFreeze,
    goalieProcess,
    reviewAuthority,
  );
}

const GOAL_MERGE_LINEAGE_REFUSAL = "goal merge does not contain the canonical child Result lineage";

/**
 * The first lineage condition the runtime's merge inspection fails, or null.
 *
 * The frozen child head reaches the goal branch in one of two ways. It is the
 * merge's direct second parent, or the second parent is the accepted head of
 * another child of this goal accepted at this same merge and the frozen head
 * is its ancestor. The second form covers a child integrated through a fix-up
 * sibling's merge.
 */
async function goalMergeLineageRefusal(
  db: AppDb,
  input: {
    lineage: GitMergeLineageResult;
    goalTaskId: string;
    childTaskId: string;
    childHead: string;
    suppliedMergeSha: string;
    goalWorktreeHead: string;
  },
): Promise<string | null> {
  const { lineage } = input;
  const childHead = input.childHead.toLowerCase();
  const mergeSha = lineage.mergeCommitSha.toLowerCase();
  if (
    lineage.submittedSha.toLowerCase() !== childHead ||
    !mergeSha.startsWith(input.suppliedMergeSha.toLowerCase())
  ) {
    return `the runtime inspected ${lineage.submittedSha} at ${lineage.mergeCommitSha}, not frozen child head ${input.childHead} at ${input.suppliedMergeSha}`;
  }
  const secondParent = lineage.parentShas[1]?.toLowerCase();
  if (lineage.parentShas.length !== 2 || secondParent === undefined) {
    return `merge ${mergeSha} has ${String(lineage.parentShas.length)} parents; it must be a two-parent merge`;
  }
  if (lineage.mergeIsOnCanonicalFirstParent !== true) {
    return `merge ${mergeSha} is not on the goal branch's first-parent line`;
  }
  if (lineage.canonicalHeadSha?.toLowerCase() !== input.goalWorktreeHead.toLowerCase()) {
    return `goal branch head ${lineage.canonicalHeadSha ?? "(unresolved)"} is not the goal worktree head ${input.goalWorktreeHead}`;
  }
  if (
    lineage.acceptedHeadSha.toLowerCase() !== secondParent ||
    !lineage.acceptedIsAncestorOfMerge
  ) {
    return `the runtime did not verify second parent ${secondParent} as part of merge ${mergeSha}`;
  }
  if (secondParent === childHead) return null;
  if (!lineage.submittedIsAncestor) {
    return `frozen child head ${childHead} is not an ancestor of the merge's second parent ${secondParent}`;
  }
  const [sibling] = await db
    .select({ id: resultReviews.id })
    .from(resultReviews)
    .where(
      and(
        eq(resultReviews.owningGoalTaskId, input.goalTaskId),
        eq(resultReviews.decision, "accept"),
        eq(resultReviews.state, "committed"),
        ne(resultReviews.taskId, input.childTaskId),
        sql`lower(${resultReviews.goalMergeSha}) = ${mergeSha}`,
        sql`lower(${resultReviews.acceptedHeadSha}) = ${secondParent}`,
      ),
    )
    .limit(1);
  if (sibling) return null;
  return `frozen child head ${childHead} is not the merge's direct second parent ${secondParent}, and ${secondParent} is not the accepted head of another goal child accepted at this merge`;
}

async function verifyGoalChildLineage(
  db: AppDb,
  session: ResolvedMcpSession,
  child: typeof tasks.$inferSelect,
  frozen: { branch: string; headSha: string },
  suppliedMergeSha: string,
  writerFreeze: GoalChildWriterFreeze,
  goalieProcess: GoalReviewProcessWitness,
  reviewAuthority: GoalChildResultReviewAuthority,
): Promise<VerifiedGoalChildLineage> {
  const [goalie, childCoordinator] = await Promise.all([
    db
      .select({
        taskId: agents.taskId,
        runtimeId: agents.runtimeId,
        branchName: agents.branchName,
        executionGeneration: agents.executionGeneration,
        spawnIncarnationId: agents.turnIncarnationId,
        state: agents.state,
        executionRepo: agents.executionRepo,
      })
      .from(agents)
      .where(eq(agents.id, session.agentId))
      .limit(1)
      .then((rows) => rows[0]),
    getCoordinatorAgentForTask(db, child.id),
  ]);
  if (
    !childCoordinator?.branchName ||
    childCoordinator.id !== writerFreeze.coordinatorAgentId ||
    childCoordinator.executionGeneration !== writerFreeze.executionGeneration ||
    childCoordinator.branchName !== writerFreeze.branch ||
    childCoordinator.branchName !== frozen.branch ||
    childCoordinator.goalAcceptanceFreezeToken !== writerFreeze.freezeToken ||
    childCoordinator.goalAcceptanceFreezeStopConfirmedAt === null ||
    childCoordinator.state !== "unknown"
  ) {
    throw new McpToolError("goal-child Result branch evidence is stale");
  }
  if (
    goalie?.taskId !== session.scopeTaskId ||
    goalie.executionGeneration !== goalieProcess.executionGeneration ||
    goalie.spawnIncarnationId !== goalieProcess.spawnIncarnationId ||
    !LIVE_AGENT_STATES.includes(goalie.state as never) ||
    !goalie.runtimeId ||
    !goalie.branchName ||
    !isRuntimeConnected(goalie.runtimeId)
  ) {
    throw new McpToolError("goal-child merge lineage cannot be verified on this runtime");
  }
  try {
    await assertGoalChildResultReviewAuthority(db, reviewAuthority);
    const { runtimeId, taskId, spawnIncarnationId, executionGeneration } = goalie;
    const statusAck = await sendRuntimeCommand(
      runtimeId,
      worktreeStatusCommand(
        String(session.agentId),
        goalieProcess.spawnIncarnationId === null
          ? undefined
          : exactAgentCommandIdentity(
              goalieProcess.executionGeneration,
              goalieProcess.spawnIncarnationId,
            ),
      ),
      5_000,
    ).catch(async (error: Error) => {
      if (
        error instanceof CommandAckRejectedError &&
        error.errorClass === "worktree_git_failed" &&
        spawnIncarnationId !== null
      ) {
        await recordWorktreeStatusFailure(db, {
          taskId,
          agentId: session.agentId,
          executionGeneration,
          spawnIncarnationId,
          runtimeId,
          cause: "git_command_failed",
        });
      }
      throw error;
    });
    const status = worktreeStatusResultSchema.parse(statusAck.result);
    if (
      !status.gitBacked ||
      status.dirty !== false ||
      status.branch !== goalie.branchName ||
      !status.head
    ) {
      throw new McpToolError("goal worktree must be clean on its canonical branch");
    }
    // The writer freeze that runs before this STOPPED the child's coordinator
    // and confirmed its exact exit, and the runtime answers WorktreeStatus only
    // from a live agent handle, so a probe of the child could only come back
    // "unknown agent". The frozen submitted head carries the fact instead: no
    // writer survives the freeze to move the branch past it, so the merge is
    // required to carry exactly that commit.
    const childHead = frozen.headSha;
    await assertGoalChildResultReviewAuthority(db, reviewAuthority);
    const repository = executionGitRepository(goalie.executionRepo);
    const childRepository = executionGitRepository(childCoordinator.executionRepo);
    if (!repository || !childRepository || !sameVerifiedGitRepository(repository, childRepository))
      throw new McpToolError("goal and child repository ownership could not be verified");
    const [goalTask] = await db
      .select()
      .from(tasks)
      .where(eq(tasks.id, session.scopeTaskId))
      .limit(1);
    if (!goalTask || goalTask.runtimeId !== goalie.runtimeId)
      throw new McpToolError("goal repository owner is unavailable");
    const selected = await readTaskExecutionRepository(db, goalTask).catch((error: Error) => {
      if (!(error instanceof TaskRepositoryUnavailable)) throw error;
      throw new McpToolError("goal worktree repository pin could not be verified", {
        cause: error,
      });
    });
    if (
      selected.kind !== "pinned" ||
      !goalie.executionRepo ||
      goalie.executionRepo.readOnly ||
      !pinnedRepositoryMatchesSnapshot(selected, goalie.executionRepo)
    )
      throw new McpToolError("goal worktree repository pin could not be verified");
    const resolution = await resolveRepoRuntimeTarget(db, goalTask);
    if (resolution.outcome !== "available") throw new McpToolError(resolution.reason);
    const lineageAck = await sendRepoRuntimeCommand(
      db,
      resolution.target,
      inspectGitMergeCommand({
        agentId: String(session.agentId),
        repoUrl: selected.repoUrl,
        verifiedOwner: selected.verifiedOwner,
        submittedSha: frozen.headSha,
        mergeSha: suppliedMergeSha.trim(),
        canonicalBranchRef: `refs/heads/${goalie.branchName}`,
      }),
      {
        timeoutMs: 5_000,
        pinnedRepository: selected,
        executionFetchCredential: await prepareExecutionFetchCredential(db, selected),
        lockOwners: goalChildLineageDispatchOwner.bind({
          review: reviewAuthority,
          freeze: writerFreeze,
          goalBranch: goalie.branchName,
          headSha: frozen.headSha,
        }),
      },
    );
    const lineage = gitMergeLineageResultSchema.parse(lineageAck.result);
    const refusal = await goalMergeLineageRefusal(db, {
      lineage,
      goalTaskId: requireGoalie(session),
      childTaskId: child.id,
      childHead,
      suppliedMergeSha: suppliedMergeSha.trim(),
      goalWorktreeHead: status.head,
    });
    if (refusal !== null) throw new McpToolError(`${GOAL_MERGE_LINEAGE_REFUSAL}: ${refusal}`);
    const branchFence = await recordGoalChildBranchHead(db, {
      taskId: child.id,
      projectId: child.projectId,
      coordinatorAgentId: childCoordinator.id,
      executionGeneration: childCoordinator.executionGeneration,
      branch: frozen.branch,
      headSha: childHead,
      freezeToken: writerFreeze.freezeToken,
      goalReviewAuthority: {
        goalTaskId: requireGoalie(session),
        goalieAgentId: session.agentId,
        ...goalieProcess,
        resultId: reviewAuthority.resultId,
        attemptId: reviewAuthority.attemptId,
      },
    });
    return {
      acceptedHeadSha: childHead.toLowerCase(),
      mergeSha: lineage.mergeCommitSha.toLowerCase(),
      branchFence,
    };
  } catch (error) {
    if (error instanceof Error && isMcpToolError(error)) throw error;
    if (
      error instanceof CommandAckRejectedError &&
      error.ackError === "InspectGitMerge supplied commit has no child-side parent"
    ) {
      throw new McpToolError(
        `${GOAL_MERGE_LINEAGE_REFUSAL}: merge ${suppliedMergeSha.trim()} has no second parent; it must be a two-parent merge`,
        { cause: error },
      );
    }

    if (error instanceof Error && isTypedRuntimeCommandError(error))
      throw normalizeMcpToolError(error);
    throw new McpToolError("Goal-child merge lineage could not be verified", {
      cause: error,
      failure: true,
    });
  }
}

/**
 * Mark a verified+merged goal child completed and record the merge sha. The
 * "merged" state itself stays derived from git ancestry at read time; the sha
 * is stored for reference only.
 */
export async function mcpAcceptResult(
  db: AppDb,
  session: ResolvedMcpSession,
  input: {
    task_id: string;
    attempt_ref: string;
    merge_commit_sha: string;
    owner_ref: string;
  } & ExactGoalRelationWitness,
  identity?: { commandId: string; goalieAuthority?: GoalieExecutionAuthority },
  hooks?: AcceptResultHooks,
): Promise<{ ok: true; taskDbId: string; pending: boolean }> {
  const goalTaskId = requireGoalie(session);
  const child = await resolveGoalChild(db, session, goalTaskId, input.task_id);
  await assertExpectedGoalRelation(db, session, child, input.expected_goal_task_id);
  const attempt = await resolveResultAttemptRef(db, session, child.id, input.attempt_ref);
  const owner = await resolveResultAttemptRef(db, session, child.id, input.owner_ref);
  if (owner.attemptId !== attempt.attemptId) {
    throw new McpToolError("stale Result review owner");
  }
  const goalieProcess = await loadGoalReviewProcessWitness(
    db,
    session,
    goalTaskId,
    identity?.goalieAuthority,
  );
  const reviewAuthority = {
    taskId: child.id,
    resultId: attempt.resultId,
    attemptId: attempt.attemptId,
    goalTaskId,
    goalieAgentId: session.agentId,
    goalieProcess,
  } satisfies GoalChildResultReviewAuthority;
  if (!/^[0-9a-f]{7,64}$/i.test(input.merge_commit_sha.trim())) {
    throw new McpToolError("merge_commit_sha must identify a git commit");
  }
  const commandId =
    identity?.commandId ?? `mcp:accept-result:${goalTaskId}:${child.id}:${attempt.attemptId}`;
  const ingressRequestHash = goalCompletionReviewRequestHash({
    taskId: child.id,
    resultId: attempt.resultId,
    attemptId: attempt.attemptId,
    goalTaskId,
    goalieAgentId: session.agentId,
    commandId,
    mergeCommitSha: input.merge_commit_sha,
    expectedGoalTaskId: input.expected_goal_task_id,
    reviewOwner: { owner_kind: "result_attempt", owner_id: owner.attemptId },
    goalieProcess,
  });
  const recorded = await findGoalCompletionReviewReplay(db, {
    taskId: child.id,
    resultId: attempt.resultId,
    attemptId: attempt.attemptId,
    commandId,
    requestHash: ingressRequestHash,
    goalTaskId,
    goalieAgentId: session.agentId,
    mergeSha: input.merge_commit_sha.trim().toLowerCase(),
  });
  let lineage: VerifiedGoalChildLineage;
  if (recorded) {
    return { ok: true, taskDbId: child.id, pending: false };
  } else {
    const state = await readTaskLifecycleState(db, child.id);
    const reviewOwnerId =
      state === null ? null : await readDeliverableReviewOwnerId(db, child.id, state.cycle);
    if (state?.phase !== "assess" || reviewOwnerId !== attempt.attemptId) {
      throw new McpToolError("stale Result review owner");
    }
    const resultCoordinator = await getCoordinatorAgentForTask(db, child.id);
    if (!resultCoordinator) throw new McpToolError("goal-child coordinator not found");
    const safetyBlocker = await resultAssessmentSafetyBlocker(db, {
      taskId: child.id,
      coordinatorAgentId: resultCoordinator.id,
      attemptId: attempt.attemptId,
    });
    if (safetyBlocker !== null) {
      throw new McpToolError(resultAssessmentSafetyMessage(safetyBlocker));
    }
    await preflightGoalChildResultAcceptance(db, {
      taskId: child.id,
      resultId: attempt.resultId,
      attemptId: attempt.attemptId,
      goalTaskId,
      goalieAgentId: session.agentId,
      goalieProcess,
    });
    const reserved = await reserveGoalCompletionReviewCommand(db, {
      taskId: child.id,
      resultId: attempt.resultId,
      attemptId: attempt.attemptId,
      commandId,
      requestHash: ingressRequestHash,
      goalTaskId,
      goalieAgentId: session.agentId,
      goalieProcess,
      mergeSha: input.merge_commit_sha.trim().toLowerCase(),
    });
    if (reserved) return { ok: true, taskDbId: child.id, pending: false };
    const freezeInput = {
      taskId: child.id,
      projectId: child.projectId,
      reviewOwner: { kind: "result_attempt", id: owner.attemptId },
      goalReviewAuthority: {
        goalTaskId,
        goalieAgentId: session.agentId,
        ...goalieProcess,
        resultId: attempt.resultId,
        attemptId: attempt.attemptId,
      } satisfies GoalReviewAuthority,
    } as const;
    const writerFreeze = await (hooks?.freezeWriter
      ? hooks.freezeWriter(freezeInput)
      : freezeGoalChildWriter(db, freezeInput));
    await hooks?.beforeLineageIo?.();
    await assertGoalChildResultReviewAuthority(db, reviewAuthority);
    lineage = await (
      hooks?.verifyResultLineage ??
      ((verifyInput) =>
        verifyGoalChildResultLineage(
          db,
          session,
          child,
          verifyInput.attemptId,
          verifyInput.mergeSha,
          verifyInput.writerFreeze,
          goalieProcess,
          reviewAuthority,
        ))
    )({
      taskId: child.id,
      attemptId: attempt.attemptId,
      mergeSha: input.merge_commit_sha,
      writerFreeze,
    });
  }
  const accepted = await acceptResultAttempt(db, {
    taskId: child.id,
    resultId: attempt.resultId,
    attemptId: attempt.attemptId,
    actor: { kind: "agent", id: session.agentId },
    decision: "accept",
    commandId,
    goalAcceptance: {
      goalTaskId,
      goalieProcess,
      acceptedHeadSha: lineage.acceptedHeadSha,
      mergeSha: lineage.mergeSha,
      branchFence: lineage.branchFence,
      ingressRequestHash,
    },
  });
  return {
    ok: true,
    taskDbId: child.id,
    pending: "kind" in accepted,
  };
}

/* Unified goalie validation and review commands. */

type GoalReviewTarget =
  | {
      kind: "result";
      ownerKind: "child";
      child: typeof tasks.$inferSelect;
      resultId: string;
      attemptId: string;
    }
  | { kind: "plan"; ownerKind: "child" | "goal"; child: typeof tasks.$inferSelect; planId: string };

async function resolveGoalReviewTarget(
  db: AppDb,
  session: ResolvedMcpSession,
  refValue: string,
  allowOwnPendingPlan = false,
): Promise<GoalReviewTarget> {
  const goalTaskId = requireGoalie(session);
  const ref = parseUncRef(refValue);
  if (!ref || ref.projectSlug !== session.projectSlug) {
    throw new McpToolError("ref is not in this project");
  }
  if (ref.kind === "resultAttempt") {
    const [row] = await db
      .select({ task: tasks, resultId: taskResults.id, attemptId: resultAttempts.id })
      .from(taskResults)
      .innerJoin(resultAttempts, eq(resultAttempts.resultId, taskResults.id))
      .innerJoin(tasks, eq(tasks.id, taskResults.taskId))
      .where(
        and(
          eq(taskResults.projectId, session.projectId),
          eq(taskResults.number, ref.resultSequence),
          eq(resultAttempts.attemptNumber, ref.attempt),
        ),
      )
      .limit(1);
    if (!row || row.task.goalTaskId !== goalTaskId || row.task.relatedTaskId !== goalTaskId) {
      throw new McpToolError("ref does not name a direct child Result attempt");
    }
    return {
      kind: "result",
      ownerKind: "child",
      child: row.task,
      resultId: row.resultId,
      attemptId: row.attemptId,
    };
  }
  if (ref.kind === "planRevision") {
    const [row] = await db
      .select({ task: tasks, planId: plans.id })
      .from(plans)
      .innerJoin(
        taskPlanCycleClaims,
        and(
          eq(taskPlanCycleClaims.taskId, plans.taskId),
          eq(taskPlanCycleClaims.cycle, plans.cycle),
        ),
      )
      .innerJoin(tasks, eq(tasks.id, plans.taskId))
      .where(
        and(
          eq(tasks.projectId, session.projectId),
          eq(taskPlanCycleClaims.number, ref.planSequence),
          eq(plans.revision, ref.revision),
          eq(plans.isCurrent, true),
        ),
      )
      .limit(1);
    if (allowOwnPendingPlan && row?.task.id === goalTaskId) {
      const state = await readTaskLifecycleState(db, goalTaskId);
      const [plan] = await db.select().from(plans).where(eq(plans.id, row.planId)).limit(1);
      if (state?.phase !== "plan" || plan?.approvalStatus !== "pending")
        throw new McpToolError("own goal Plan must be current and pending");
    } else if (
      !row ||
      row.task.goalTaskId !== goalTaskId ||
      row.task.relatedTaskId !== goalTaskId
    ) {
      throw new McpToolError("ref does not name a direct child Plan revision");
    }
    return {
      kind: "plan",
      ownerKind: row.task.id === goalTaskId ? "goal" : "child",
      child: row.task,
      planId: row.planId,
    };
  }
  throw new McpToolError("ref must name a Result attempt or Plan revision");
}

export async function mcpRequestValidation(
  db: AppDb,
  session: ResolvedMcpSession,
  input: {
    ref: string;
    assignment?: string;
    validations?: readonly { role?: string; assignment: string }[];
  },
  identity: { commandId: string },
) {
  const goalTaskId = requireGoalie(session);
  const target = await resolveGoalReviewTarget(db, session, input.ref, true);
  const topology = await validatorTopologyFor(db, goalTaskId);
  let passes: readonly ValidationRoundPass[];
  if (topology.eligibleRoles.length === 1) {
    if (!input.assignment?.trim() || input.validations !== undefined) {
      throw new McpToolError("request_validation_single_role_requires_assignment");
    }
    passes = [{ assignment: input.assignment }];
  } else {
    if (input.assignment !== undefined || !input.validations || input.validations.length === 0) {
      throw new McpToolError(
        `request_validation_multi_role_requires_validations; eligible roles: ${topology.eligibleRoles.map((role) => role.slug).join(", ")}`,
      );
    }
    passes = input.validations.map((pass) => ({
      ...(pass.role === undefined ? {} : { roleSlug: pass.role }),
      assignment: pass.assignment,
    }));
  }
  if (target.kind === "plan" && target.child.id === goalTaskId) {
    const opened = await requestGoalPlanValidation(db, {
      authority: {
        origin: "goalie",
        goalTaskId,
        planId: target.planId,
        coordinator: { id: session.agentId, executionGeneration: session.executionGeneration },
      },
      commandId: identity.commandId,
      passes,
    });
    const rows = await db
      .select({ pass: validations, wireName: agents.wireName })
      .from(validations)
      .leftJoin(agents, eq(agents.id, validations.validatorAgentId))
      .where(eq(validations.roundId, opened.roundId));
    return {
      ok: true as const,
      round_id: opened.roundId,
      validations: rows.map(({ pass, wireName }) => ({
        ref: formatValidationRef(session.projectSlug, pass.number),
        role: pass.requestedRoleSlug,
        validator: wireName,
        status: pass.status,
      })),
    };
  }
  const roundTarget: ValidationRoundTarget =
    target.kind === "result"
      ? {
          kind: "result",
          taskId: target.child.id,
          resultId: target.resultId,
          attemptId: target.attemptId,
        }
      : { kind: "plan", taskId: target.child.id, planId: target.planId };
  const unavailable = await db
    .select({ roleSlug: validations.requestedRoleSlug })
    .from(validations)
    .where(
      and(
        eq(validations.taskId, target.child.id),
        eq(validations.requesterTaskId, goalTaskId),
        eq(validations.requesterKind, "goalie"),
        eq(validations.purpose, "reverify"),
        eq(validations.status, "unavailable"),
        target.kind === "plan"
          ? eq(validations.planId, target.planId)
          : eq(validations.attemptId, target.attemptId),
      ),
    );
  if (unavailable.length > 0) {
    const repairs = (await planPassesForTarget(db, roundTarget)).filter(
      (pass) => pass.requester.kind === "goalie",
    );
    passes = passes.flatMap((pass) => {
      const role =
        pass.roleSlug === undefined
          ? (topology.defaultRole?.slug ?? topology.eligibleRoles[0]?.slug)
          : normalizeValidatorRoleSlug(pass.roleSlug);
      if (
        !unavailable.some(
          (row) => row.roleSlug !== null && normalizeValidatorRoleSlug(row.roleSlug) === role,
        )
      )
        return [pass];
      const outstanding = repairs.filter((repair) => repair.roleSlug === role);
      return outstanding.length === 0
        ? [pass]
        : outstanding.map((repair) => ({
            ...repair,
            assignment: `${pass.assignment}\n\n${repair.assignment}`,
          }));
    });
  }
  // Every fresh goalie pass runs on a validator added for it. A repair goes
  // back to the reviewer that raised its findings.
  const provisioned: ValidationRoundPass[] = [];
  for (const pass of passes)
    provisioned.push(
      pass.purpose === "reverify"
        ? pass
        : {
            ...pass,
            provision: await prepareValidatorInstance(db, {
              targetTaskId: target.child.id,
              ownerTaskId: goalTaskId,
              ...(pass.roleSlug === undefined ? {} : { roleSlug: pass.roleSlug }),
            }),
          },
    );
  const opened = await openRound(db, {
    target: roundTarget,
    requester: {
      kind: "goalie",
      validatorOwnerTaskId: goalTaskId,
      requestedByAgentId: session.agentId,
      requesterTaskId: goalTaskId,
    },
    passes: provisioned,
    commandId: identity.commandId,
  });
  for (const assignment of opened.assignmentEvents) {
    await publishInsertedTaskEvent(db, assignment);
  }
  await publishAndDispatchArmedSpawns(db, opened.armedSpawns);
  if (provisioned.some((pass) => pass.provision !== undefined))
    await publishTaskEntitySources(db, [{ taskId: goalTaskId, sources: ["agents"] }]);
  const rows = await db
    .select({ id: validations.id, number: validations.number })
    .from(validations)
    .where(
      inArray(
        validations.id,
        opened.validations.map((pass) => pass.validationId),
      ),
    );
  const numberById = new Map(rows.map((row) => [row.id, row.number] as const));
  return {
    ok: true as const,
    round_id: opened.roundId,
    validations: opened.validations.map((pass) => ({
      ref: formatValidationRef(session.projectSlug, numberById.get(pass.validationId) ?? 0),
      role: pass.roleSlug,
      validator: pass.validatorWireName,
      status: pass.status,
    })),
  };
}

async function goalieFindingRefusal(
  db: AppDb | Tx,
  taskId: string,
  target: { targetKind: "plan"; planId: string } | { targetKind: "result"; attemptId: string },
  prefix: "create_child" | "request_changes",
): Promise<void> {
  const pending = await pendingDecisionsForTask(db, taskId);
  if (pending.length > 0) {
    const refs = await formatValidationFindingIds(
      db,
      pending.map((finding) => finding.id),
    );
    throw new McpToolError(
      `${prefix}_pending_finding_decisions:${pending.map((finding) => refs.get(finding.id) ?? finding.id).join(",")}`,
    );
  }
  const undecided = await undecidedFindingsForTarget(db, { taskId, target });
  if (undecided.length > 0) {
    const refs = await formatValidationFindingIds(
      db,
      undecided.map((finding) => finding.id),
    );
    throw new McpToolError(
      `${prefix}_undecided_findings:${undecided.map((finding) => refs.get(finding.id) ?? finding.id).join(",")}`,
    );
  }
}

/**
 * The one ref through which the goalie reaches a child right now: the Plan
 * revision or Result attempt under review, the attempt returned to an
 * executing child, or the task itself while it executes with nothing
 * submitted. Null when the child is not started, between gates, or closed.
 * A dormant child resolves like the phase its wake returns to: the submitted
 * attempt when one is under review, otherwise the episode's return phase.
 */
type GoalChildCurrentRef =
  | { kind: "plan" | "review" | "returned"; id: string; ref: string }
  | { kind: "task"; id: string; ref: string };

const PLAN_REVIEW_GATES: ReadonlySet<string> = new Set([
  "validating",
  "awaiting_user",
  "awaiting_goalie",
]);

async function readGoalChildCurrentRef(
  db: AppDb | Tx,
  projectSlug: string,
  child: { id: string; number: number },
): Promise<GoalChildCurrentRef | null> {
  const state = await readTaskLifecycleState(db, child.id);
  if (state === null) return null;
  if (state.phase === "plan" && PLAN_REVIEW_GATES.has(state.planGate)) {
    const [plan] = await db
      .select({ id: plans.id, revision: plans.revision, sequence: taskPlanCycleClaims.number })
      .from(plans)
      .innerJoin(
        taskPlanCycleClaims,
        and(
          eq(taskPlanCycleClaims.taskId, plans.taskId),
          eq(taskPlanCycleClaims.cycle, plans.cycle),
        ),
      )
      .where(and(eq(plans.taskId, child.id), eq(plans.isCurrent, true)))
      .limit(1);
    if (!plan) return null;
    return {
      kind: "plan",
      id: plan.id,
      ref: formatPlanRevisionRef(projectSlug, plan.sequence, plan.revision),
    };
  }
  const attemptRef = async (attemptId: string) => {
    const [row] = await db
      .select({ number: taskResults.number, attempt: resultAttempts.attemptNumber })
      .from(resultAttempts)
      .innerJoin(taskResults, eq(taskResults.id, resultAttempts.resultId))
      .where(eq(resultAttempts.id, attemptId))
      .limit(1);
    if (!row) throw new McpToolError("Result attempt not found");
    return formatResultAttemptRef(projectSlug, row.number, row.attempt);
  };
  let executing = state.phase === "execute";
  if (state.phase === "assess") {
    const ownerId = await readDeliverableReviewOwnerId(db, child.id, state.cycle);
    if (ownerId !== null) return { kind: "review", id: ownerId, ref: await attemptRef(ownerId) };
    if (state.assessMode !== "dormant") return null;
    const [episode] = await db
      .select({ returnPhase: taskDormantEpisodeOwners.returnPhase })
      .from(taskDormantEpisodeOwners)
      .where(eq(taskDormantEpisodeOwners.taskId, child.id))
      .limit(1);
    executing = episode?.returnPhase === "execute";
  }
  if (executing) {
    const [latest] = await db
      .select({ id: resultAttempts.id, state: resultAttempts.state })
      .from(resultAttempts)
      .where(eq(resultAttempts.taskId, child.id))
      .orderBy(desc(resultAttempts.submittedAt))
      .limit(1);
    if (latest?.state === "changes_requested") {
      return { kind: "returned", id: latest.id, ref: await attemptRef(latest.id) };
    }
    return { kind: "task", id: child.id, ref: formatTaskRef(projectSlug, child.number) };
  }
  return null;
}

async function readGoalChildCurrentRefOrRefuse(
  db: AppDb | Tx,
  projectSlug: string,
  child: { id: string; number: number },
  supplied: { kind: "plan" | "attempt" | "task"; id: string },
): Promise<GoalChildCurrentRef> {
  const current = await readGoalChildCurrentRef(db, projectSlug, child);
  if (current === null) {
    throw new McpToolError(
      `request_changes_no_current_ref:${formatTaskRef(projectSlug, child.number)} is not started, between gates, or closed`,
    );
  }
  const suppliedKind =
    current.kind === "review" || current.kind === "returned" ? "attempt" : current.kind;
  if (suppliedKind !== supplied.kind || current.id !== supplied.id) {
    throw new McpToolError(`request_changes_stale_ref:current=${current.ref}`);
  }
  return current;
}

async function resolveGoalChildTaskRef(
  db: AppDb,
  session: ResolvedMcpSession,
  goalTaskId: string,
  taskNumber: number,
): Promise<typeof tasks.$inferSelect> {
  const [child] = await db
    .select()
    .from(tasks)
    .where(and(eq(tasks.projectId, session.projectId), eq(tasks.number, taskNumber)))
    .limit(1);
  if (child?.goalTaskId !== goalTaskId || child.relatedTaskId !== goalTaskId) {
    throw new McpToolError("ref does not name a direct child task");
  }
  return child;
}

/**
 * A goalie assignment to an executing child is plain input: there is no
 * review to decide. The pending row commits only while the supplied ref is
 * still the child's current one, under the task-state lock the insert holds.
 */
async function deliverGoalChildFollowUp(
  db: AppDb,
  session: ResolvedMcpSession,
  input: {
    child: { id: string; number: number };
    current: { kind: "attempt" | "task"; id: string };
    coordinatorAgentId: number;
    payload: string;
    notificationId: string;
  },
): Promise<DeliveryResult> {
  return deliverOrQueueToAgent(db, {
    taskId: input.child.id,
    targetAgentId: input.coordinatorAgentId,
    payload: input.payload,
    interruptAfterInput: false,
    kind: "goal_feedback_notice",
    refId: input.current.id,
    notificationId: input.notificationId,
    assessmentOwnershipPrepared: true,
    reservePendingInputProduction: async (tx) => {
      await readGoalChildCurrentRefOrRefuse(tx, session.projectSlug, input.child, input.current);
      return true;
    },
  });
}

export async function mcpRequestChanges(
  db: AppDb,
  session: ResolvedMcpSession,
  input: { ref: string; assignment: string },
  identity: { commandId: string },
): Promise<{ ok: true; taskDbId: string; queued?: true; dropped?: DroppedInputCause }> {
  if (session.childParent === "collab")
    return mcpRequestCollabChildChanges(db, session, input, identity);
  const goalTaskId = requireGoalie(session);
  const parsed = parseUncRef(input.ref);
  if (parsed?.kind === "task") {
    if (parsed.projectSlug !== session.projectSlug) {
      throw new McpToolError("ref is not in this project");
    }
    const child = await resolveGoalChildTaskRef(db, session, goalTaskId, parsed.taskNumber);
    await readGoalChildCurrentRefOrRefuse(db, session.projectSlug, child, {
      kind: "task",
      id: child.id,
    });
    await loadGoalReviewProcessWitness(db, session, goalTaskId);
    const coordinator = await getCoordinatorAgentForTask(db, child.id);
    if (!coordinator) throw new McpToolError("child coordinator not found");
    const delivered = await deliverGoalChildFollowUp(db, session, {
      child,
      current: { kind: "task", id: child.id },
      coordinatorAgentId: coordinator.id,
      payload: formatGoalieChildAssignment(input.assignment),
      notificationId: `goal-child-assignment:${child.id}:${identity.commandId}`,
    });
    return { ok: true, taskDbId: child.id, ...deliveryReport(delivered) };
  }
  const target = await resolveGoalReviewTarget(db, session, input.ref);
  // An exact replay of a committed goalie review goes back through the review
  // path, which answers it from its receipt.
  const [replayedReview] =
    target.kind === "result"
      ? await db
          .select({ id: resultReviews.id })
          .from(resultReviews)
          .where(
            and(
              eq(resultReviews.attemptId, target.attemptId),
              eq(resultReviews.commandId, identity.commandId),
            ),
          )
          .limit(1)
      : [];
  const current =
    replayedReview === undefined
      ? await readGoalChildCurrentRefOrRefuse(
          db,
          session.projectSlug,
          target.child,
          target.kind === "plan"
            ? { kind: "plan", id: target.planId }
            : { kind: "attempt", id: target.attemptId },
        )
      : null;
  await goalieFindingRefusal(
    db,
    target.child.id,
    target.kind === "plan"
      ? { targetKind: "plan", planId: target.planId }
      : { targetKind: "result", attemptId: target.attemptId },
    "request_changes",
  );
  const goalieProcess = await loadGoalReviewProcessWitness(db, session, goalTaskId);
  if (target.kind === "plan") {
    const [completed] = await db
      .select({ value: sql<number>`count(*)::integer` })
      .from(validations)
      .where(
        and(
          eq(validations.taskId, target.child.id),
          eq(validations.kind, "plan"),
          eq(validations.status, "completed"),
          eq(validations.purpose, "fresh"),
        ),
      );
    await db
      .update(tasks)
      .set({ planValidationPassOffset: completed?.value ?? 0 })
      .where(eq(tasks.id, target.child.id));
    await recordGoaliePlanRejection(db, {
      taskId: target.child.id,
      planId: target.planId,
      commandId: identity.commandId,
      actor: {
        goalTaskId,
        goalieAgentId: session.agentId,
        goalieExecutionGeneration: session.executionGeneration,
      },
      feedback: input.assignment,
    });
    return { ok: true, taskDbId: target.child.id };
  }
  const coordinator = await getCoordinatorAgentForTask(db, target.child.id);
  if (!coordinator) throw new McpToolError("child coordinator not found");
  const openFindings = (await openFindingsForTask(db, target.child.id)).filter(
    (finding) => finding.lineageDecision === "fix" || finding.lineageDecision === "answer",
  );
  const packet = await buildGoalChildFindingPacket(db, {
    resultAttemptRef: input.ref,
    findings: openFindings.map((finding) => ({
      id: finding.id,
      lineageRootFindingId: finding.lineageRootFindingId,
      severity: finding.severity,
      decision: finding.lineageDecision === "answer" ? "answer" : "fix",
      authorizedChange: finding.lineageAuthorizedChange,
      title: finding.title,
      detail: finding.detail,
      refs: finding.refs,
    })),
    assignment: input.assignment,
  });
  if (current?.kind === "returned") {
    const delivered = await deliverGoalChildFollowUp(db, session, {
      child: target.child,
      current: { kind: "attempt", id: target.attemptId },
      coordinatorAgentId: coordinator.id,
      payload: packet.payload,
      notificationId: `goal-result-findings:${target.attemptId}:${identity.commandId}`,
    });
    return { ok: true, taskDbId: target.child.id, ...deliveryReport(delivered) };
  }
  const review = await requestGoalChildResultChanges(db, {
    taskId: target.child.id,
    resultId: target.resultId,
    attemptId: target.attemptId,
    goalTaskId,
    goalieAgentId: session.agentId,
    targetCoordinatorAgentId: coordinator.id,
    feedback: input.assignment,
    deliveryPayload: packet.payload,
    wireframeRefs: packet.findings.flatMap((finding) => finding.refs ?? []),
    commandId: identity.commandId,
    goalieProcess,
  });
  return { ok: true, taskDbId: target.child.id, ...deliveryReport(review.delivery) };
}

export type GoalieFindingDecision = "answer" | "reject" | "fixed" | "wont_fix" | "needs_decision";

function isOwnGoalFindingDecision(
  decision: GoalieFindingDecision,
): decision is "fixed" | "wont_fix" | "needs_decision" {
  return decision === "fixed" || decision === "wont_fix" || decision === "needs_decision";
}

export async function mcpFindingDecision(
  db: AppDb,
  session: ResolvedMcpSession,
  input: {
    ref: string;
    decision: GoalieFindingDecision;
    option?: number;
    answer?: string;
    comment?: string;
    options?: readonly string[];
  },
  identity: { commandId: string },
): Promise<{ ok: true; validationId: string; ownGoalFinding: boolean }> {
  if (session.childParent === "collab") {
    if (input.decision !== "answer" && input.decision !== "reject")
      throw new McpToolError("own finding decisions use the coordinator tool");
    return mcpCollabFindingDecision(db, session, { ...input, decision: input.decision }, identity);
  }
  const goalTaskId = requireGoalie(session);
  const [goal] = await db
    .select({ id: tasks.id })
    .from(tasks)
    .where(eq(tasks.id, goalTaskId))
    .limit(1);
  if (!goal) throw new McpToolError("goal task not found");
  const parsed = parseUncRef(input.ref);
  if (parsed?.kind !== "validationFinding") {
    throw new McpToolError("ref must name a validation finding");
  }
  const [owner] = await db
    .select({ taskId: validations.taskId })
    .from(validationFindings)
    .innerJoin(validations, eq(validations.id, validationFindings.validationId))
    .where(
      and(
        eq(validations.projectId, session.projectId),
        eq(validations.number, parsed.validationSequence),
        eq(validationFindings.position, parsed.findingPosition - 1),
      ),
    )
    .limit(1);
  if (!owner) throw new McpToolError("validation finding not found");
  const findingId = await resolveValidationFindingRef(db, session, owner.taskId, input.ref);
  if (owner.taskId === goalTaskId) {
    // A finding on the goal's own Plan is the goalie's work to triage, the way
    // a coordinator triages its task's findings; the user owns its escalations.
    if (!isOwnGoalFindingDecision(input.decision)) {
      throw new McpToolError(
        "this finding is on your own goal Plan: record fixed, wont_fix or needs_decision; answer and reject decide child escalations",
      );
    }
    if (input.option !== undefined || input.answer !== undefined) {
      throw new McpToolError("option and answer belong to an answer on a child finding");
    }
    if ((await readTaskLifecycleState(db, goalTaskId))?.phase !== "plan") {
      throw new McpToolError("your own goal Plan findings are decided while the goal is planning");
    }
    const decided = await decideFinding(db, {
      findingId,
      decision: input.decision,
      ...(input.comment === undefined ? {} : { comment: input.comment }),
      ...(input.options === undefined ? {} : { options: [...input.options] }),
      actor: { kind: "coordinator", agentId: session.agentId },
      commandId: identity.commandId,
    });
    return { ok: true, validationId: decided.validationId, ownGoalFinding: true };
  }
  if (input.decision !== "answer" && input.decision !== "reject") {
    throw new McpToolError(
      "fixed, wont_fix and needs_decision apply only to findings on your own goal Plan; answer or reject a child's escalated finding",
    );
  }
  if (input.options !== undefined) {
    throw new McpToolError("options belong to needs_decision on your own goal Plan");
  }
  const decided = await recordGoalieFindingDecision(db, {
    goalTaskId,
    goalieAgentId: session.agentId,
    findingId,
    decision: input.decision,
    ...(input.option === undefined ? {} : { option: input.option }),
    ...(input.answer === undefined ? {} : { answer: input.answer }),
    ...(input.comment === undefined ? {} : { comment: input.comment }),
    commandId: identity.commandId,
  });
  return { ok: true, validationId: decided.validationId, ownGoalFinding: false };
}

export async function mcpAccept(
  db: AppDb,
  session: ResolvedMcpSession,
  input: { ref: string },
  identity: { commandId: string },
  goalieAuthority?: GoalieExecutionAuthority,
): Promise<{ ok: true; taskDbId: string; pending: boolean }> {
  if (session.childParent === "collab") return mcpAcceptCollabChild(db, session, input, identity);
  const goalTaskId = requireGoalie(session);
  const target = await resolveGoalReviewTarget(db, session, input.ref);
  // The goalie decides over validation like a member: accept cancels a live
  // round, resolves pending finding decisions and closes the open findings.
  if (target.kind === "plan") {
    await recordGoaliePlanApproval(db, {
      taskId: target.child.id,
      planId: target.planId,
      commandId: identity.commandId,
      actor: {
        goalTaskId,
        goalieAgentId: session.agentId,
        goalieExecutionGeneration: session.executionGeneration,
      },
    });
    return { ok: true, taskDbId: target.child.id, pending: false };
  }
  const [goalie] = await db
    .select({
      taskId: agents.taskId,
      runtimeId: agents.runtimeId,
      executionGeneration: agents.executionGeneration,
      spawnIncarnationId: agents.turnIncarnationId,
    })
    .from(agents)
    .where(eq(agents.id, session.agentId))
    .limit(1);
  if (!goalie?.runtimeId) throw new McpToolError("goalie runtime is unavailable");
  if (goalieAuthority !== undefined && goalie.runtimeId !== goalieAuthority.runtimeId) {
    throw new McpToolError("goalie session is no longer authoritative");
  }
  const { taskId, runtimeId } = goalie;
  const witness = goalieAuthority ?? goalie;
  const ack = await sendRuntimeCommand(
    runtimeId,
    worktreeStatusCommand(
      String(session.agentId),
      goalieAuthority === undefined
        ? undefined
        : exactAgentCommandIdentity(
            goalieAuthority.executionGeneration,
            goalieAuthority.spawnIncarnationId,
          ),
    ),
    5_000,
  ).catch(async (error: Error) => {
    if (
      error instanceof CommandAckRejectedError &&
      error.errorClass === "worktree_git_failed" &&
      witness.spawnIncarnationId !== null
    ) {
      await recordWorktreeStatusFailure(db, {
        taskId,
        agentId: session.agentId,
        executionGeneration: witness.executionGeneration,
        spawnIncarnationId: witness.spawnIncarnationId,
        runtimeId,
        cause: "git_command_failed",
      });
    }
    throw error;
  });
  const status = worktreeStatusResultSchema.parse(ack.result);
  if (!status.head) throw new McpToolError("goal branch head is unavailable");
  const [goal] = await db
    .select({ number: tasks.number })
    .from(tasks)
    .where(eq(tasks.id, goalTaskId))
    .limit(1);
  if (!goal) throw new McpToolError("goal task not found");
  return mcpAcceptResult(
    db,
    session,
    {
      task_id: formatTaskRef(session.projectSlug, target.child.number),
      attempt_ref: input.ref,
      merge_commit_sha: status.head,
      owner_ref: input.ref,
      expected_goal_task_id: formatTaskRef(session.projectSlug, goal.number),
    },
    goalieAuthority === undefined ? identity : { ...identity, goalieAuthority },
  );
}

/* ————————————————————————————————————————————————————————————————————————— */
/*  set_task_progress                                                    */
/* ————————————————————————————————————————————————————————————————————————— */

/**
 * A lower progress report while the goal sits in deliverable review takes it
 * back to execution through the shared review exit: `TaskResumed` when no
 * Result is submitted, `ResultInvalidated` when one is. A submitted attempt
 * that a member merge or document application owns keeps its settlement.
 */
async function reopenGoalFromReview(
  tx: Tx,
  goalTaskId: string,
  cycle: number,
  opts: { commandId: string; validationPrelock?: ReviewExitValidationPrelock },
): Promise<AssessmentResumeResult> {
  const attemptId = await readDeliverableReviewOwnerId(tx, goalTaskId, cycle);
  if (attemptId !== null) {
    const [merge] = await tx
      .select({ id: resultMemberMergeCommands.id })
      .from(resultMemberMergeCommands)
      .where(
        and(eq(resultMemberMergeCommands.attemptId, attemptId), memberMergeCommandOwnsAttempt()),
      )
      .for("update")
      .limit(1);
    if (merge)
      throw new McpToolError(
        "a member merge of the goal Result is in progress; wait for it to settle",
      );
    await assertNoActiveResultDocumentApplication(tx, { taskId: goalTaskId, attemptId });
  }
  if (await readTaskExecutionPaused(tx, { taskId: goalTaskId }))
    throw new McpToolError("Task paused by user. ask_user if you are blocked");
  const resumed = await resumeTaskFromReviewInTransaction(tx, goalTaskId, {
    userId: "",
    source: "agent",
    ingress: "mcp_agent",
    commandId: `goal-progress-reopen:${opts.commandId}`,
    exitNotice: "goal_reopen",
    ...(opts.validationPrelock === undefined ? {} : { validationPrelock: opts.validationPrelock }),
  });
  if (resumed === null) throw new McpToolError("goal could not leave review; retry");
  return resumed;
}

/**
 * Persist goalie-reported progress on the goal task. While executing, `pct`
 * 0–99 just records progress; in deliverable review it first reopens the goal
 * (`reopenGoalFromReview`). `pct === 100` is the only path to goal assessment: it first
 * server-validates that no non-terminal child remains, then persists progress
 * and appends `TaskAssessmentStarted` in the same transaction. If any child is still live,
 * nothing is persisted and no flip happens.
 *
 * Compatibility revision and cycle fields do not authorize this task-row
 * writer. The live goalie execution generation, exact goal lifecycle head,
 * and a stable presentation command origin provide authority and replay safety.
 */
/** `set_task_progress(100)` on a goal: what the goalie does next. */
export const GOAL_PROGRESS_COMPLETE_NEXT =
  "The goal is in review. Call `submit_result` with your summary and every deliverable.";

export async function mcpSetTaskProgress(
  db: AppDb,
  session: ResolvedMcpSession,
  input: { pct: number; note: string; expected_revision?: number; expected_cycle?: number },
  identity?: { commandId: string },
): Promise<{ ok: true; progress_pct: number; reached: boolean; next?: string }> {
  if (session.childParent === "collab")
    return mcpSetCollabProgress(db, session, input, identity ?? { commandId: ulid() });
  const goalTaskId = requireGoalie(session);
  const commandId = identity?.commandId ?? ulid();
  const payloadHash = goalCommandPayloadHash("set_task_progress", {
    goalTaskId,
    pct: input.pct,
    note: input.note,
  });

  const url = (await buildTaskPath(db, goalTaskId)) ?? "/";
  const effectIds: string[] = [];
  const reopen: { resumed: AssessmentResumeResult | null } = { resumed: null };
  const fresh = await withReviewExitPrelockRetry(db, () =>
    withNotificationPublicationTransaction(db, async (tx) => {
      reopen.resumed = null;
      effectIds.length = 0;
      // A root handle takes the review exit's validation owners before the goal
      // lock; under the runtime MCP fence the fence already holds them.
      const validationPrelock =
        input.pct < 100 && "$client" in db
          ? await prelockReviewExitValidation(tx, goalTaskId)
          : undefined;
      let authority = await lockParentCommandAuthority(tx, session, goalTaskId);
      // Both receipts a command id can own are checked before any write, so a
      // replayed or reused id never reopens a later assessment.
      if (await goalProgressCommandRecorded(tx, goalTaskId, commandId, payloadHash)) return false;
      if (
        input.pct < 100 &&
        authority.state.phase === "assess" &&
        authority.state.assessMode === "deliverable" &&
        authority.state.outcome === null
      ) {
        reopen.resumed = await reopenGoalFromReview(tx, goalTaskId, authority.state.cycle, {
          commandId,
          ...(validationPrelock === undefined ? {} : { validationPrelock }),
        });
        authority = await lockParentCommandAuthority(tx, session, goalTaskId);
      }
      return setGoalProgressInTransaction(tx, authority);
    }),
  );

  async function setGoalProgressInTransaction(
    tx: Tx,
    authority: Awaited<ReturnType<typeof lockParentCommandAuthority>>,
  ): Promise<boolean> {
    const card = goalCardTarget(session.projectId, goalTaskId);
    if (authority.state.phase !== "execute" || authority.state.outcome !== null) {
      throw new McpToolError("goal is not executing");
    }

    if (input.pct === 100) {
      const blockers = await loadGoalCompletionBlockers(tx, session.projectId, goalTaskId);
      if (blockers.length > 0) {
        const liveChildren = blockers.filter((blocker) => blocker.isChild);
        const leftovers = blockers.filter((blocker) => !blocker.isChild);
        const parts: string[] = [];
        if (liveChildren.length > 0) {
          parts.push(
            `still active: ${liveChildren.map((blocker) => `${formatTaskRef(session.projectSlug, blocker.number)} (${blocker.phase})`).join(", ")}` +
              " - finish, return or cancel them first",
          );
        }
        if (leftovers.length > 0) {
          parts.push(
            `pending under this goal: ${leftovers.map((blocker) => formatTaskRef(session.projectSlug, blocker.number)).join(", ")}` +
              " - use `list_tasks` to triage each one: fold it into a wave, `cancel_task` it if it is out of scope," +
              " or `promote_task_to_backlog` to hand it to the user's global backlog" +
              " (`ask_user` before promoting, or if you are blocked for another reason)",
          );
        }
        throw new McpToolError(`cannot mark the goal reached - ${parts.join("; ")}`);
      }
      const intents = preallocateEffectIntents([
        {
          kind: "goal_reached_publish",
          target: goalTaskId,
          payload: { goalTaskId },
        },
      ]);
      const appended = await appendAndProjectTaskLifecycle(tx, {
        taskId: goalTaskId,
        dedupeKey: `goal-progress:${commandId}`,
        previousLifecycleEventId: authority.lastLifecycleEventId,
        source: "agent",
        payload: {
          type: "TaskAssessmentStarted",
          cycle: authority.state.cycle,
          resultId: null,
          goalProgress: {
            commandId,
            requestHash: payloadHash,
            note: input.note,
          },
        },
        lockOwners: (ownerTx) => readLifecycleOwnerIds(ownerTx, goalTaskId, authority.state.cycle),
        onApplied: async (ownerTx, event) => {
          await ownerTx
            .update(tasks)
            .set({ progressPct: 100, progressNote: input.note })
            .where(and(eq(tasks.id, goalTaskId), eq(tasks.projectId, session.projectId)));
          await ownerTx
            .update(taskStates)
            .set({ lifecycleVersion: authority.state.revision + 1 })
            .where(eq(taskStates.taskId, goalTaskId));
          await armLifecycleEffects(
            ownerTx,
            {
              taskId: goalTaskId,
              lifecycleEventId: event.id,
              originCycle: authority.state.cycle,
            },
            intents,
          );
          collectNotificationPublicationKeys(
            ownerTx,
            await raiseNotification(ownerTx, {
              userId: authority.goal.createdBy,
              taskId: goalTaskId,
              category: "goalReached",
              subjectRef: `review:${goalTaskId}`,
              title: "Goal reached",
              body: authority.goal.title,
              url,
            }),
          );
          await recordTaskCardUpsert(ownerTx, card);
          return { value: undefined, taskViewsChanged: true };
        },
      });
      if (!appended.applied) throw new McpToolError("goal assessment fact became obsolete");
      effectIds.push(...intents.map((intent) => intent.id));
      return true;
    } else {
      const now = new Date();
      const notify =
        authority.goal.goalMilestoneNotifiedAt === null ||
        authority.goal.goalMilestoneNotifiedAt.getTime() <=
          now.getTime() - GOAL_MILESTONE_THROTTLE_MS;
      const transition = await mutateTaskPresentationInTransaction(
        tx,
        {
          taskId: goalTaskId,
          commandId,
          kind: "recompute_projections",
          ingress: "mcp_agent",
          payloadHash,
        },
        serializeProjectionMutationInput({
          ownerMutations: [
            {
              ownerKind: "task",
              ownerId: null,
              expected: {
                progressPct: authority.goal.progressPct,
                progressNote: authority.goal.progressNote,
                ...(notify
                  ? { goalMilestoneNotifiedAt: authority.goal.goalMilestoneNotifiedAt }
                  : {}),
              },
              changes: {
                progressPct: input.pct,
                progressNote: input.note,
                ...(notify ? { goalMilestoneNotifiedAt: now } : {}),
              },
            },
          ],
          effects: [],
        }),
      );
      if (transition.replayed) return false;
      if (notify)
        collectNotificationPublicationKeys(
          tx,
          await raiseNotification(tx, {
            userId: authority.goal.createdBy,
            taskId: goalTaskId,
            category: "goalMilestone",
            subjectRef: `goal-progress:${goalTaskId}`,
            title: authority.goal.title,
            body:
              input.note.trim() === ""
                ? `Progress: ${String(input.pct)}%`
                : `${String(input.pct)}% - ${input.note.trim()}`,
            url,
          }),
        );
      return true;
    }
  }

  const reply = {
    ok: true as const,
    progress_pct: input.pct,
    reached: input.pct === 100,
    ...(input.pct === 100 ? { next: GOAL_PROGRESS_COMPLETE_NEXT } : {}),
  };
  if (!fresh) return reply;
  const { resumed } = reopen;
  await publishCommittedTaskMutationWithoutPreImage(db, {
    taskId: goalTaskId,
    signals:
      resumed === null
        ? [{ tag: "taskChanged" }]
        : [...ASSESSMENT_RESUME_SIGNALS, { tag: "taskChanged" }],
  });
  await publishAssessmentResumePostcommit(db, goalTaskId, resumed, { dispatchNotice: true });
  if (effectIds.length > 0) {
    const committedEffectIds = [...effectIds];
    runAfterCommit(db, "goal progress effect dispatch", async (root) => {
      await runEffectSweep(root, {
        kinds: NORMAL_RUNTIME_EFFECT_KINDS,
        effectIds: committedEffectIds,
        limit: committedEffectIds.length,
      }).catch((error) => {
        console.warn(`[goal-progress] notification dispatch for ${goalTaskId}:`, error);
      });
    });
  }
  return reply;
}
