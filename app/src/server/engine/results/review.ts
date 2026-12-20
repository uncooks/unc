import type { AppDbOrTx } from "@/server/runtime/session-authority";
import {
  applyParentAgentTaskRefsInTransaction,
  validateParentAgentTaskRefsInTransaction,
  publishParentAgentDocumentGrants,
  type ParentAgentDocumentGrants,
  type PreparedParentAgentTaskRefs,
} from "@/server/engine/parent-agent-document-refs";
import {
  RESULT_ACCEPT_BLOCK_MESSAGES,
  resultAcceptBlock,
  resultRequiresPublication,
} from "./accept-block";
import {
  settleConvertedPendingAcceptance,
  type ResultAcceptRepairOwner,
} from "@/server/engine/result-accept-outcome-notice";
import { EffectLeaseLostError } from "@/server/task-state/effects/handler-fence";
import { contentParentTaskIdOf, loadContentParentTaskId } from "../content-parent";
import { childAdmissionMarker } from "../handoff-event";
import {
  prelockCollabParentReview,
  authorizeCollabParentAcceptance,
  authorizeCollabParentCommand,
  type CollabParentAcceptance,
} from "./parent-acceptance";
import { assertGoalChildMemberApproval } from "./member-approval";
import { armConversationBranchRollover } from "./conversation-branch-rollover";
import { resumeAcceptedConversationCheckpoint } from "./provider-merge-checkpoint";
import { CommandRecoveringError } from "@/server/task-state/command-refused-error";
import { memberMergeCommandOwnsAttempt } from "./member-merge";
import {
  loadDocumentApplicationOwner,
  requestResultDocumentApplicationRecovery,
} from "./document-application-owner";
import { recordHumanTaskAction } from "@/server/engine/task-participants";
import * as assessResumeWake from "@/server/engine/assess-resume-wake";
import * as lifecycleEffectArming from "@/server/task-state/effects/arm";
import * as resultInvalidation from "./invalidation";
import * as effectLease from "@/server/task-state/effects/lease";
import * as providerDocumentApplication from "./provider-document-application";
import * as goalBridge from "@/server/engine/goal-bridge";
import * as goalResultReview from "@/server/engine/goal-result-review";
import { admitAndArmTextMentions, type TextMentionRoute } from "@/server/engine/chat-mentions";
import { acquireGoalChildEntry, assertGoalChildEntry } from "@/server/engine/goal-child-entry";
import { GoalDocumentPublicationConflictError } from "./goal-document-publication";
import {
  describeGoalDocumentPublicationRepair,
  recordGoalDocumentPublicationRepairInTransaction,
} from "./goal-document-repair";
import { lockNormalTaskCreation } from "@/server/db/normal-work-authority";
import {
  getResultDocumentPublicationProvider,
  listResultDocumentPublicationProviders,
} from "./document-publication";
import {
  sameResultDocumentPublication,
  resultDocumentPublicationRefSchema,
} from "./document-publication-schema";
import { resultAcceptanceWireSchema } from "./acceptance-wire";
import {
  prepareResultPublicationAuthority,
  assertResultPublicationAuthorityHeld,
} from "./publication-authority";
import type { ResultDocumentPublicationRef } from "@/server/db/json-types";
import { hasUnsettledHeads } from "@/server/engine/memory/stage-apply";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { assertGoalMemberCompletionAllowed } from "./goal-member-acceptance";
import { appendUserResultDecision } from "./user-decisions";
import { runAfterCommit } from "@/server/task-state/effects/deferred-dispatch";
import {
  browserCommandMetadata,
  recordBrowserCommandAdmission,
} from "@/server/task-state/browser-command-context";
import {
  withTerminalLeaseNotificationTransaction,
  withNotificationPublicationTransaction,
} from "@/server/notifications/notifications";
import { GOAL_CHILD_RESULT_ATTEMPT_CAP, goalChildReviewBudget } from "./goal-review-budget";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { ulid } from "ulid";
import type { AppDb } from "@/server/db/client";
import { collectPostcommitPublication } from "@/server/scheduler/dispatch-collection";
import type { DiffCommentRecord } from "@/server/db/json-types";
import {
  projects,
  agents,
  documentBindings,
  documentObservations,
  events,
  members,
  goalChildBranchHeads,
  resultAttemptPublications,
  resultAttempts,
  resultItems,
  resultMemberMergeCommands,
  resultReviews,
  resultValidationLinks,
  validationFindings,
  taskEffects,
  taskResults,
  taskStates,
  tasks,
  validations,
} from "@/server/db/schema";
import {
  deliverOrQueueToAgent,
  McpToolError,
  type DeliveryResult,
  requestPendingInputDrain,
} from "@/server/engine/delivery";
import {
  productionTaskEntityMutationBoundary,
  publishCommittedTaskMutation,
  publishCommittedTaskMutationWithoutPreImage,
} from "@/server/engine/user-signals";
import {
  insertTaskEventRowIfAbsent,
  publishInsertedTaskEvent,
  publishInsertedTaskEventsInOrder,
} from "@/server/engine/events";
import { insertPendingAgentInput, type EventRow } from "@/server/engine/pending-input-insert";
import { getCoordinatorAgentForTask } from "@/server/engine/coordinator";
import { ensureQueuedInputOwner } from "@/server/engine/spawn-repair";
import { claimTaskCloseTransition } from "@/server/engine/close-transition";
import {
  collabCloseBlockedMessage,
  loadGoalCompletionBlockers,
} from "@/server/engine/goal-blockers";
import {
  assessModeAdmitsResultDecision,
  readDeliverableReviewOwnerId,
  readLifecycleOwnerIds,
} from "@/server/engine/task-owner-state";
import {
  appendAndProjectTaskLifecycle,
  LOCKED_TASK_LIFECYCLE_HEAD,
} from "@/server/lifecycle/projector";
import { lifecycleTaskPrefixFromLockedRows } from "@/server/lifecycle/owner-locks";
import { runTaskOwnerLifecycleMutation } from "@/server/engine/validation-lifecycle";
import {
  applyLockedValidationCancellation,
  discoverAndLockValidationCancellation,
  prelockValidationCancellationOwners,
  readCurrentResultValidationCancellationRequest,
  type LockedValidationCancellation,
} from "@/server/engine/validation-rounds";
import {
  closeOrdinaryFindingsOnAcceptance,
  pendingDecisionsForTask,
  settleFindingsOnOwnerAcceptance,
  undecidedFindingsForTarget,
  validationTargetGateState,
} from "@/server/engine/findings";
import { formatValidationFindingRef } from "@/lib/unc-ref";
import {
  RESULT_DOCUMENT_APPLICATION_IN_PROGRESS_MESSAGE,
  RESULT_DOCUMENTS_REQUIRE_REPOSITORY_MERGE_MESSAGE,
} from "@/lib/result-command-attempt";
import { isJsonObject, type JsonValue } from "@/lib/json-value";
import { applyTaskOwnerMutations } from "@/server/task-state/owner-mutations";
import { DORMANCY_PARK_STOP_REASON } from "@/server/engine/dormancy-wake";
import { lockTaskCardMutation, recordTaskCardUpsert } from "@/server/task-state/card-publication";
import {
  armResultNotice,
  withResultNoticeBatch,
} from "@/server/integrations/outbound/result-notices";
import type { Tx } from "@/server/task-state/tx";
import { taskStateDbNow } from "@/server/task-state/time";
import { LIVE_AGENT_STATES } from "@/server/task-state/runtime-capacity";
import { lockGoalChildParentRows } from "@/server/engine/goal-child-locks";
import { publishValidationCancellationOwnerTasks } from "@/server/engine/validation-cancellation-publication";
import {
  insertValidationCancelledEvents,
  RESULT_ACCEPTED_VALIDATION_CANCEL_REASON,
  RESULT_CHANGES_VALIDATION_CANCEL_REASON,
} from "@/server/engine/validation-cancellation-events";
import type { CommandIngress } from "@/lib/task-state/commands";
import { taskLifecycleEventPayloadSchema } from "@/lib/lifecycle-events";
import { loadFrozenResultValidationRequirement } from "./submission";
import { sha256Hex } from "./hash";
import { resolveResultPolicy } from "./policy";
import { loadExternalResultForAttempt, projectExternalResult } from "./external-view";
import {
  classifyResultAcceptance,
  isEmptyRepositoryReceipt,
  resultAcceptanceAllows,
  type ResultAcceptanceAuthority,
} from "./member-completion-scope";
import { isEmptyRepositoryAttempt } from "./empty-repository";
import { hasCommitAfterResultSnapshot, resultAssessmentSafetyBlocker } from "./assessment-safety";
import { resultAcceptanceSafetyRefusal } from "./acceptance-refusal-error";
import {
  assertDocumentSourcesAvailable,
  assertFrozenInputsUnchanged,
  RESULT_INPUTS_CHANGED_MESSAGE_PREFIX,
} from "./acceptance-gates";
import { resultReviewAbandonmentRefusal } from "@/server/engine/messages";
import {
  associateWireframeReferencesInTransaction,
  validateWireframeReferencesInTransaction,
} from "@/server/engine/wireframe-ref-ingress";
import {
  attachHumanTextReferencesInTransaction,
  prevalidateHumanTextReferencesInTransaction,
  emptyHumanTextAttachments,
  publishHumanTextAttachments,
  reserveHumanTextAttachmentNoticesInTransaction,
} from "@/server/engine/human-text-attachments";
import { isSlackTask } from "@/server/integrations/slack/task-identity";
import { seedTaskOwnerForPublication } from "@/server/task-state/entity-publication";
import {
  applyResultDocumentProposalsInTransaction,
  publishResultDocumentApplicationRows,
  readResultDocumentApplicationRows,
  type ResultDocumentApplicationRow,
  recordResultDocumentProposalConflict,
  resultAcceptRequiresRepositoryMerge,
  ResultDocumentProposalConflictError,
} from "./document-application";
import {
  GOAL_TIP_RESUBMIT_NEXT_STEP,
  isPostmergeRepairAttempt,
  loadPostmergeResultDocumentRepairForReceipt,
  RESULT_DOCUMENT_BASE_CONFLICT_MESSAGE,
  staleDocumentProposalBaseMessage,
} from "./document-repair";
export { ResultDocumentProposalConflictError } from "./document-application";

type ReviewActor =
  | { kind: "user"; id: string }
  | { kind: "agent"; id: number }
  | { kind: "system"; ingress: CommandIngress }
  | { kind: "provider" };
interface GoalAcceptanceEvidence {
  goalTaskId: string;
  goalieProcess: GoalReviewProcessWitness;
  acceptedHeadSha: string;
  mergeSha: string;
  branchFence: {
    taskId: string;
    coordinatorAgentId: number;
    executionGeneration: number;
    branch: string;
    headSha: string;
    revision: number;
    freezeToken: string;
  };
  ingressRequestHash?: string;
}
/**
 * The code-review drawer batch behind a browser change request: written onto
 * the `UserDiffComments` transcript event, and part of the request hash.
 */
export interface BrowserDiffCommentDelivery {
  scope: "commit" | "uncommitted" | "task";
  sha?: string;
  commentCount: number;
  feedback?: string;
  comments?: DiffCommentRecord[];
}

export interface GoalReviewProcessWitness {
  executionGeneration: number;
  spawnIncarnationId: string | null;
}

export interface GoalChildResultReviewAuthority {
  taskId: string;
  resultId: string;
  attemptId: string;
  goalTaskId: string;
  goalieAgentId: number;
  goalieProcess: GoalReviewProcessWitness;
}
export interface MemberMergeEvidence {
  prNumber: number;
  branch: string;
  submittedHeadSha: string;
  acceptedHeadSha: string;
  mergeSha: string;
}

export interface ResultReviewCommandResult {
  reviewId: string;
  decision: (typeof resultReviews.$inferSelect)["decision"];
  actionRevision: number;
  replayed: boolean;
}

export interface ResultDocumentApplicationAdmission {
  kind: "document_application_pending";
  effectId: string;
  recovering?: true;
}

export type ResultAcceptanceTransactionResult =
  | ResultReviewCommandResult
  | ResultDocumentApplicationAdmission;

export { GOAL_CHILD_RESULT_ATTEMPT_CAP } from "./goal-review-budget";

interface StoredMemberCompletionResponse {
  reviewId: string;
  decision: "member_completion";
  actionRevision: number;
}
import {
  prelockResultReviewTransaction,
  retryResultReviewPreparation,
  prepareResultReviewTransaction,
  resultReviewTransactionPrelocks,
  assertResultReviewTransactionPrelocksCurrent,
} from "./review-locks";
import { withResultInputInvalidationDrain } from "./input-invalidation-intents";
import { ResultReviewPreparationStaleError } from "../validation-cancellation-errors";

export type ResultAcceptancePreWrite = () => Promise<"ready" | "lost_lease">;

export class ResultAcceptanceLeaseLostError extends Error {
  constructor() {
    super("Result acceptance lease was lost before commit");
    this.name = "ResultAcceptanceLeaseLostError";
  }
}

export interface AcceptResultAttemptTransactionOptions {
  beforeWrite?: ResultAcceptancePreWrite;
  continuation?: { effectId: string; leaseToken: string };
  providerDocumentConfirmations?: readonly import("./document-application").ResultDocumentProviderConfirmation[];
  documentDestination?: import("./document-application").ResultDocumentDestination;
  goalDocumentManifest?: readonly import("./goal-document-publication-schema").GoalDocumentManifestEntry[];
  goalDocumentActor?: import("./goal-document-publication-schema").GoalDocumentPublicationActor;
  /** Cursors the caller's own provider application advanced before this acceptance. */
  frozenInputExclusions?: import("./invalidation").FrozenInputChangeExclusions;
  acceptanceRequestHash?: string;
  /** Receives the `ValidationCancelled` rows the acceptance wrote; publish after commit. */
  validationCancelledEvents?: (typeof events.$inferSelect)[];
  /**
   * The command's review row (null: none) the caller read in this transaction
   * while holding the task lock, so no other claim can have changed it.
   */
  heldReviewCommand?: { review: typeof resultReviews.$inferSelect | null };
}

function reviewRequestHash(input: {
  taskId: string;
  resultId: string;
  attemptId: string;
  actor: ReviewActor;
  decision: (typeof resultReviews.$inferSelect)["decision"];
  feedback?: string;
  commandId: string;
  expectedRevision?: number;
  expectedCycle?: number;
  owningGoalTaskId?: string;
  goalieProcess?: GoalReviewProcessWitness;
  parentAcceptance?: CollabParentAcceptance;
  goalAcceptance?: GoalAcceptanceEvidence;
  memberMergeEvidence?: MemberMergeEvidence;
  documentPublication?: ResultDocumentPublicationRef;
  browserDelivery?: BrowserDiffCommentDelivery;
  feedbackDelivery?: "queue" | "none";
  closeTask?: true;
}): string {
  const browser = "commandId" in input ? browserCommandMetadata(input.commandId) : undefined;
  if (browser)
    return input.feedbackDelivery === "none"
      ? sha256Hex(JSON.stringify({ requestHash: browser.requestHash, feedbackDelivery: "none" }))
      : browser.requestHash;
  return sha256Hex(
    JSON.stringify({
      actor: input.decision === "provider_merge" ? null : input.actor,
      attemptId: input.attemptId,
      commandId: input.commandId,
      decision: input.decision,
      expectedCycle: input.actor.kind === "user" ? null : (input.expectedCycle ?? null),
      expectedRevision: input.actor.kind === "user" ? null : (input.expectedRevision ?? null),
      feedback: input.feedback?.trim() ?? null,
      ...(input.feedbackDelivery === "none" ? { feedbackDelivery: "none" } : {}),
      // The request hash includes these reserved null fields for stable receipt identity.
      overrideReason: null,
      overrideValidation: null,
      browserDelivery: input.browserDelivery ?? null,
      owningGoalTaskId: input.owningGoalTaskId ?? null,
      goalieProcess: input.goalieProcess ?? null,
      ...(input.parentAcceptance ? { parentAcceptance: input.parentAcceptance } : {}),
      ...(input.closeTask ? { closeTask: true } : {}),
      goalAcceptance:
        input.goalAcceptance === undefined
          ? null
          : {
              goalTaskId: input.goalAcceptance.goalTaskId,
              goalieProcess: input.goalAcceptance.goalieProcess,
              acceptedHeadSha: input.goalAcceptance.acceptedHeadSha,
              mergeSha: input.goalAcceptance.mergeSha,
              branchFence: input.goalAcceptance.branchFence,
            },
      memberMergeEvidence: input.memberMergeEvidence ?? null,
      ...(input.documentPublication ? { documentPublication: input.documentPublication } : {}),
      resultId: input.resultId,
      taskId: input.taskId,
    }),
  );
}

export function goalCompletionReviewRequestHash(input: {
  taskId: string;
  resultId: string;
  attemptId: string;
  goalTaskId: string;
  goalieAgentId: number;
  commandId: string;
  mergeCommitSha: string;
  expectedGoalTaskId: string | null;
  reviewOwner: { owner_kind: "result_attempt"; owner_id: string };
  goalieProcess: GoalReviewProcessWitness;
}): string {
  return sha256Hex(
    JSON.stringify({
      attemptId: input.attemptId,
      commandId: input.commandId,
      expectedGoalTaskId: input.expectedGoalTaskId,
      goalTaskId: input.goalTaskId,
      goalieAgentId: input.goalieAgentId,
      goalieProcess: input.goalieProcess,
      mergeCommitSha: input.mergeCommitSha.trim().toLowerCase(),
      resultId: input.resultId,
      reviewOwner: input.reviewOwner,
      taskId: input.taskId,
    }),
  );
}

interface ReviewCommandIdentity {
  authorityKind: "task_actor" | "goal_actor";
  authorityTaskId: string;
  actorKey: string;
  commandId: string;
  projectId?: string;
  taskId: string;
  resultId: string;
  attemptId: string;
  action: (typeof resultReviews.$inferSelect)["decision"];
  expectedCycle?: number;
  expectedRevision?: number;
  mergeSha?: string;
  requestHash: string;
  actor: ReviewActor;
  ingress: CommandIngress;
  actionRevision: number;
  documentPublication: ResultDocumentPublicationRef | null;
  parentAcceptance?: CollabParentAcceptance;
}

function actorKey(actor: ReviewActor): string {
  if (actor.kind === "provider") return "provider";
  if (actor.kind === "system") return `system:${actor.ingress}`;
  return `${actor.kind}:${String(actor.id)}`;
}

function persistedReviewActorKey(review: typeof resultReviews.$inferSelect): string {
  if (review.actorUserId !== null) return `user:${review.actorUserId}`;
  const agentId = review.goalieAgentId ?? review.deletedGoalieAgentId;
  if (agentId !== null) return `agent:${String(agentId)}`;
  return review.decision === "provider_merge" ? "provider" : `system:${review.ingress}`;
}

function reviewCommandIdentity(input: {
  projectId?: string;
  taskId: string;
  resultId: string;
  attemptId: string;
  actor: ReviewActor;
  decision: (typeof resultReviews.$inferSelect)["decision"];
  commandId: string;
  requestHash: string;
  expectedCycle?: number;
  expectedRevision?: number;
  owningGoalTaskId?: string;
  mergeSha?: string;
  documentPublication?: ResultDocumentPublicationRef;
  parentAcceptance?: CollabParentAcceptance;
}): ReviewCommandIdentity {
  const goalAuthority = input.owningGoalTaskId !== undefined && input.actor.kind === "agent";
  return {
    authorityKind: goalAuthority ? "goal_actor" : "task_actor",
    authorityTaskId: input.owningGoalTaskId ?? input.taskId,
    actorKey: actorKey(input.actor),
    commandId: input.commandId,
    projectId: input.projectId,
    taskId: input.taskId,
    resultId: input.resultId,
    attemptId: input.attemptId,
    action: input.decision,
    expectedCycle: input.expectedCycle,
    expectedRevision: input.expectedRevision,
    mergeSha: input.mergeSha,
    requestHash: input.requestHash,
    actor: input.actor,
    ingress:
      input.actor.kind === "user"
        ? "browser"
        : input.actor.kind === "agent"
          ? "mcp_agent"
          : input.actor.kind === "provider"
            ? "git_webhook"
            : input.actor.ingress,
    actionRevision: input.expectedRevision ?? 1,
    documentPublication: input.documentPublication ?? null,
    parentAcceptance: input.parentAcceptance,
  };
}

function reviewAuthorityWhere(input: ReviewCommandIdentity) {
  return input.authorityKind === "goal_actor"
    ? and(
        sql`${resultReviews.owningGoalTaskId} IS NOT NULL`,
        eq(resultReviews.commandId, input.commandId),
      )
    : and(
        isNull(resultReviews.owningGoalTaskId),
        eq(resultReviews.taskId, input.authorityTaskId),
        eq(resultReviews.commandId, input.commandId),
        sql`CASE
          WHEN ${resultReviews.actorUserId} IS NOT NULL THEN 'user:' || ${resultReviews.actorUserId}
          WHEN coalesce(${resultReviews.goalieAgentId}, ${resultReviews.deletedGoalieAgentId}) IS NOT NULL THEN 'agent:' || coalesce(${resultReviews.goalieAgentId}, ${resultReviews.deletedGoalieAgentId})::text
          WHEN ${resultReviews.decision} = 'provider_merge' THEN 'provider'
          ELSE 'system:' || ${resultReviews.ingress}
        END = ${input.actorKey}`,
      );
}

function assertReviewIdentity(
  review: typeof resultReviews.$inferSelect,
  input: ReviewCommandIdentity,
): void {
  if (
    (input.projectId !== undefined && review.projectId !== input.projectId) ||
    review.taskId !== input.taskId ||
    review.resultId !== input.resultId ||
    review.attemptId !== input.attemptId ||
    review.decision !== input.action ||
    review.requestHash !== input.requestHash ||
    (review.parentAcceptance?.parentTaskId ?? null) !==
      (input.parentAcceptance?.parentTaskId ?? null) ||
    (review.parentAcceptance?.admissionId ?? null) !==
      (input.parentAcceptance?.admissionId ?? null) ||
    (review.parentAcceptance?.actorAgentId ?? null) !==
      (input.parentAcceptance?.actorAgentId ?? null) ||
    review.goalMergeSha !== (review.state !== "committed" ? null : (input.mergeSha ?? null)) ||
    persistedReviewActorKey(review) !== input.actorKey ||
    review.actionRevision !== input.actionRevision ||
    !sameResultDocumentPublication(review.documentPublication, input.documentPublication) ||
    (input.authorityKind === "goal_actor"
      ? review.owningGoalTaskId !== input.authorityTaskId
      : review.owningGoalTaskId !== null)
  ) {
    throw new McpToolError("command_id already belongs to a different Result review");
  }
}

async function loadReviewCommand(tx: AppDb | Tx, input: ReviewCommandIdentity) {
  const [review] = await tx
    .select()
    .from(resultReviews)
    .where(reviewAuthorityWhere(input))
    .limit(1);
  if (!review) return null;
  assertReviewIdentity(review, input);
  return review;
}

function replayFromReview(
  review: typeof resultReviews.$inferSelect,
): ResultReviewCommandResult | null {
  if (review.state === "abandoned")
    throw new McpToolError(resultReviewAbandonmentRefusal(review.abandonmentCode));
  if (review.state === "pending") return null;
  return {
    reviewId: review.id,
    decision: review.decision,
    actionRevision: review.actionRevision,
    replayed: true,
  };
}

async function findReviewReplay(
  tx: AppDb | Tx,
  input: ReviewCommandIdentity,
): Promise<ResultReviewCommandResult | null> {
  const review = await loadReviewCommand(tx, input);
  return review ? replayFromReview(review) : null;
}

export interface MemberReviewCommandProbe {
  /** The row, for a same-transaction accept that holds the task lock since this read. */
  review: typeof resultReviews.$inferSelect;
  state: (typeof resultReviews.$inferSelect)["state"];
  actionRevision: number;
  /** The committed decision's replay; null while the command is still pending. */
  replay: ResultReviewCommandResult | null;
}

/**
 * The review row a member's command id already owns, checked with the same
 * identity the engine claims it with. The action revision is the one the row
 * froze, so a caller retrying after a lost response resumes or replays the
 * command without binding the task's current state, which has moved on. A row
 * under this command id with different arguments throws the engine's
 * `command_id already belongs to a different Result review`.
 */
export async function findMemberReviewCommand(
  db: AppDb | Tx,
  input: {
    taskId: string;
    resultId: string;
    attemptId: string;
    actorUserId: string;
    decision: "accept" | "changes_requested";
    commandId: string;
    feedback?: string;
    documentPublication?: ResultDocumentPublicationRef;
    closeTask?: true;
    browserDelivery?: BrowserDiffCommentDelivery;
  },
): Promise<MemberReviewCommandProbe | null> {
  const { actorUserId, ...rest } = input;
  const actor: ReviewActor = { kind: "user", id: actorUserId };
  const identity = reviewCommandIdentity({
    ...rest,
    actor,
    requestHash: reviewRequestHash({ ...rest, actor }),
  });
  const [review] = await db
    .select()
    .from(resultReviews)
    .where(reviewAuthorityWhere(identity))
    .limit(1);
  if (!review) return null;
  assertReviewIdentity(review, { ...identity, actionRevision: review.actionRevision });
  return {
    review,
    state: review.state,
    actionRevision: review.actionRevision,
    replay: replayFromReview(review),
  };
}

/** `held` is this command's row (or its absence) already read under the task lock. */
async function heldOrLoadReviewCommand(
  tx: AppDb | Tx,
  input: ReviewCommandIdentity,
  held: { review: typeof resultReviews.$inferSelect | null } | undefined,
) {
  if (!held) return loadReviewCommand(tx, input);
  if (held.review) assertReviewIdentity(held.review, input);
  return held.review;
}

async function claimReviewCommand(
  tx: AppDb,
  input: ReviewCommandIdentity,
  held?: { review: typeof resultReviews.$inferSelect | null },
): Promise<{
  receipt: typeof resultReviews.$inferSelect;
  replay: ResultReviewCommandResult | null;
}> {
  let review = await heldOrLoadReviewCommand(tx, input, held);
  if (!review) {
    if (!input.projectId) throw new McpToolError("Result review project authority is required");
    const inserted = await tx
      .insert(resultReviews)
      .values({
        id: ulid(),
        projectId: input.projectId,
        taskId: input.taskId,
        resultId: input.resultId,
        attemptId: input.attemptId,
        decision: input.action,
        ...reviewActorColumns(input.actor),
        ingress: input.ingress,
        owningGoalTaskId: input.authorityKind === "goal_actor" ? input.authorityTaskId : null,
        commandId: input.commandId,
        requestHash: input.requestHash,
        actionRevision: input.actionRevision,
        documentPublication: input.documentPublication,
        parentAcceptance: input.parentAcceptance ?? null,
        state: "pending",
      })
      .onConflictDoNothing()
      .returning();
    if (inserted[0]) recordBrowserCommandAdmission(browserCommandMetadata(input.commandId));
    review = inserted[0] ?? (await loadReviewCommand(tx, input));
  }
  if (!review) throw new McpToolError("Result review command identity could not be reserved");
  assertReviewIdentity(review, input);
  return { receipt: review, replay: replayFromReview(review) };
}

async function bindReviewCommand(
  tx: AppDb,
  reviewId: string,
  changes: Partial<typeof resultReviews.$inferInsert> = {},
): Promise<void> {
  const bound = await tx
    .update(resultReviews)
    .set({ ...changes, state: "committed" })
    .where(and(eq(resultReviews.id, reviewId), eq(resultReviews.state, "pending")))
    .returning({ id: resultReviews.id });
  if (bound.length !== 1) {
    throw new McpToolError("Result review command identity changed during commit");
  }
}

export async function findGoalCompletionReviewReplay(
  db: AppDb,
  input: {
    taskId: string;
    resultId: string;
    attemptId: string;
    commandId: string;
    requestHash: string;
    goalTaskId: string;
    goalieAgentId: number;
    mergeSha: string;
  },
): Promise<ResultReviewCommandResult | null> {
  const identity = reviewCommandIdentity({
    ...input,
    actor: { kind: "agent", id: input.goalieAgentId },
    decision: "accept",
    owningGoalTaskId: input.goalTaskId,
    mergeSha: input.mergeSha,
  });
  return findReviewReplay(db, identity);
}

export async function reserveGoalCompletionReviewCommand(
  db: AppDb,
  input: Parameters<typeof findGoalCompletionReviewReplay>[1] & {
    goalieProcess: GoalReviewProcessWitness;
  },
): Promise<ResultReviewCommandResult | null> {
  return db.transaction(async (rawTx) => {
    // eslint-disable-next-line @typescript-eslint/no-restricted-types -- Drizzle transactions intentionally omit only the root handle marker.
    const tx = rawTx as unknown as AppDb;
    const { goalie } = await lockGoalChildParentRows(rawTx, {
      goalTaskId: input.goalTaskId,
      goalieAgentId: input.goalieAgentId,
    });
    const [task] = await tx
      .select({
        projectId: tasks.projectId,
        goalTaskId: tasks.goalTaskId,
        relatedTaskId: tasks.relatedTaskId,
      })
      .from(tasks)
      .where(eq(tasks.id, input.taskId))
      .for(TASK_ROW_LOCK)
      .limit(1);
    if (!task) throw new McpToolError("task not found");
    const [state] = await tx
      .select({ phase: taskStates.phase, assessMode: taskStates.assessMode })
      .from(taskStates)
      .where(eq(taskStates.taskId, input.taskId))
      .for("update")
      .limit(1);
    await loadLockedAttempt(tx, input);
    if (
      task.goalTaskId !== input.goalTaskId ||
      task.relatedTaskId !== input.goalTaskId ||
      state?.phase !== "assess" ||
      !(await assessModeAdmitsResultDecision(tx, input.taskId, state.assessMode)) ||
      !goalie ||
      goalie.taskId !== input.goalTaskId ||
      goalie.wireName !== "coordinator" ||
      goalie.executionGeneration !== input.goalieProcess.executionGeneration ||
      goalie.turnIncarnationId !== input.goalieProcess.spawnIncarnationId ||
      !LIVE_AGENT_STATES.includes(goalie.state as never)
    ) {
      throw new McpToolError("goal-child Result review authority is stale");
    }
    const claimed = await claimReviewCommand(
      tx,
      reviewCommandIdentity({
        ...input,
        projectId: task.projectId,
        actor: { kind: "agent", id: input.goalieAgentId },
        decision: "accept",
        owningGoalTaskId: input.goalTaskId,
        mergeSha: input.mergeSha,
      }),
    );
    return claimed.replay;
  });
}

async function findingRefs(db: AppDb, findings: readonly { id: string }[]): Promise<string[]> {
  if (findings.length === 0) return [];
  const rows = await db
    .select({
      id: validationFindings.id,
      position: validationFindings.position,
      validationNumber: validations.number,
      projectSlug: projects.slug,
    })
    .from(validationFindings)
    .innerJoin(validations, eq(validations.id, validationFindings.validationId))
    .innerJoin(projects, eq(projects.id, validations.projectId))
    .where(
      inArray(
        validationFindings.id,
        findings.map((finding) => finding.id),
      ),
    );
  const byId = new Map(
    rows.map((row) => [
      row.id,
      formatValidationFindingRef(row.projectSlug, row.validationNumber, row.position + 1),
    ]),
  );
  return findings.map((finding) => byId.get(finding.id) ?? finding.id);
}

async function assertNoPendingFindingDecisions(db: AppDb, taskId: string): Promise<void> {
  const pending = await pendingDecisionsForTask(db, taskId);
  if (pending.length > 0) {
    throw new McpToolError(
      `accept_pending_finding_decisions:${(await findingRefs(db, pending)).join(",")}`,
    );
  }
}

export async function preflightGoalChildResultAcceptance(
  db: AppDb,
  input: GoalChildResultReviewAuthority & {},
): Promise<void> {
  await db.transaction(async (rawTx) => {
    // eslint-disable-next-line @typescript-eslint/no-restricted-types -- Drizzle transactions intentionally omit only the root handle marker.
    const tx = rawTx as unknown as AppDb;
    const { goalie } = await lockGoalChildParentRows(rawTx, {
      goalTaskId: input.goalTaskId,
      goalieAgentId: input.goalieAgentId,
    });
    const [relation] = await tx
      .select({
        goalTaskId: tasks.goalTaskId,
        relatedTaskId: tasks.relatedTaskId,
        parentTaskId: tasks.parentTaskId,
        userManaged: tasks.userManaged,
      })
      .from(tasks)
      .where(eq(tasks.id, input.taskId))
      .for(TASK_ROW_LOCK)
      .limit(1);
    const [state] = await tx
      .select({
        phase: taskStates.phase,
        assessMode: taskStates.assessMode,
      })
      .from(taskStates)
      .where(eq(taskStates.taskId, input.taskId))
      .for("update")
      .limit(1);
    await loadLockedAttempt(tx, input);
    await assertNoLiveReplacementForAttempt(tx, input.attemptId);
    if (relation) await assertGoalChildMemberApproval(tx, relation, input.attemptId);
    if (
      relation?.goalTaskId !== input.goalTaskId ||
      relation.relatedTaskId !== input.goalTaskId ||
      state?.phase !== "assess" ||
      !(await assessModeAdmitsResultDecision(tx, input.taskId, state.assessMode)) ||
      !goalie ||
      goalie.taskId !== input.goalTaskId ||
      goalie.wireName !== "coordinator" ||
      goalie.executionGeneration !== input.goalieProcess.executionGeneration ||
      goalie.turnIncarnationId !== input.goalieProcess.spawnIncarnationId ||
      !LIVE_AGENT_STATES.includes(goalie.state as never)
    ) {
      throw new McpToolError("goal-child Result review authority is stale");
    }
  });
}

export async function assertGoalChildResultReviewAuthority(
  db: AppDb,
  input: GoalChildResultReviewAuthority,
): Promise<void> {
  await db.transaction((tx) => lockGoalChildResultReviewAuthority(tx, input));
}

/** The dispatch fence already owns its transaction and joins the same parent-first chain. */
export async function lockGoalChildResultReviewAuthority(
  rawTx: AppDbOrTx,
  input: GoalChildResultReviewAuthority,
) {
  // eslint-disable-next-line @typescript-eslint/no-restricted-types -- Drizzle transactions intentionally omit only the root handle marker.
  const tx = rawTx as unknown as AppDb;
  const { goalie } = await lockGoalChildParentRows(rawTx, {
    goalTaskId: input.goalTaskId,
    goalieAgentId: input.goalieAgentId,
  });
  const [relation] = await tx
    .select({ goalTaskId: tasks.goalTaskId, relatedTaskId: tasks.relatedTaskId })
    .from(tasks)
    .where(eq(tasks.id, input.taskId))
    .for(TASK_ROW_LOCK)
    .limit(1);
  const [state] = await tx
    .select({
      phase: taskStates.phase,
      assessMode: taskStates.assessMode,
    })
    .from(taskStates)
    .where(eq(taskStates.taskId, input.taskId))
    .for("update")
    .limit(1);
  await loadLockedAttempt(tx, input);
  await assertNoLiveReplacementForAttempt(tx, input.attemptId);
  if (
    relation?.goalTaskId !== input.goalTaskId ||
    relation.relatedTaskId !== input.goalTaskId ||
    state?.phase !== "assess" ||
    !(await assessModeAdmitsResultDecision(tx, input.taskId, state.assessMode)) ||
    !goalie ||
    goalie.taskId !== input.goalTaskId ||
    goalie.wireName !== "coordinator" ||
    goalie.executionGeneration !== input.goalieProcess.executionGeneration ||
    goalie.turnIncarnationId !== input.goalieProcess.spawnIncarnationId ||
    !LIVE_AGENT_STATES.includes(goalie.state as never)
  ) {
    throw new McpToolError("goal-child Result review authority is stale");
  }
  return goalie;
}

async function loadLockedAttempt(
  tx: AppDb,
  input: { taskId: string; resultId: string; attemptId: string },
) {
  const [row] = await tx
    .select({ result: taskResults, attempt: resultAttempts })
    .from(resultAttempts)
    .innerJoin(taskResults, eq(taskResults.id, resultAttempts.resultId))
    .where(
      and(
        eq(resultAttempts.taskId, input.taskId),
        eq(resultAttempts.resultId, input.resultId),
        eq(resultAttempts.id, input.attemptId),
      ),
    )
    .for("update")
    .limit(1);
  if (
    row?.result.state !== "open" ||
    row.result.currentAttemptId !== input.attemptId ||
    row.attempt.state !== "submitted"
  ) {
    throw new McpToolError("Result attempt is stale");
  }
  return row;
}

async function assertNoLiveReplacementForAttempt(tx: AppDb, attemptId: string): Promise<void> {
  const [replacement] = await tx
    .select({ id: tasks.id })
    .from(tasks)
    .where(eq(tasks.replacementSourceAttemptId, attemptId))
    .limit(1);
  if (replacement) throw new McpToolError("result_attempt_has_live_replacement");
}

/** Retire a submitted attempt inside the caller's task-locked replanning transaction.
 * Acceptance reservations retain priority, including provider work outside the transaction.
 * The caller owns lifecycle transition, input delivery and publication.
 */
export async function lockResultForReplanning(
  rawTx: Tx,
  input: {
    taskId: string;
    resultId: string;
    attemptId: string;
    cycle: number;
    userId: string;
    commandId: string;
    feedback: string;
  },
) {
  // eslint-disable-next-line @typescript-eslint/no-restricted-types -- Domain helpers share the transaction's database API.
  const tx = rawTx as unknown as AppDb;
  const row = await loadLockedAttempt(tx, input);
  if (row.attempt.cycle !== input.cycle) throw new McpToolError("Result cycle changed");
  await assertNoLiveReplacementForAttempt(tx, input.attemptId);
  await assertNoActiveResultDocumentApplication(tx, input);
  const [reservation] = await tx
    .select({ id: resultReviews.id })
    .from(resultReviews)
    .where(and(eq(resultReviews.attemptId, input.attemptId), eq(resultReviews.state, "pending")))
    .for("update")
    .limit(1);
  const [merge] = await tx
    .select({ id: resultMemberMergeCommands.id })
    .from(resultMemberMergeCommands)
    .where(
      and(
        eq(resultMemberMergeCommands.attemptId, input.attemptId),
        inArray(resultMemberMergeCommands.state, ["pending", "reconciling", "committed"]),
      ),
    )
    .for("update")
    .limit(1);
  if (reservation || merge)
    throw new McpToolError("A reserved Result review must finish before replanning");
  const actor = { kind: "user" as const, id: input.userId };
  const identity = reviewCommandIdentity({
    ...input,
    projectId: row.attempt.projectId,
    actor,
    decision: "changes_requested",
    requestHash: reviewRequestHash({ ...input, actor, decision: "changes_requested" }),
  });
  const claimed = await claimReviewCommand(tx, identity);
  if (claimed.replay) throw new McpToolError("Result review identity already committed");
  return { attemptId: input.attemptId, reviewId: claimed.receipt.id, feedback: input.feedback };
}

export async function retireLockedResultForReplanning(
  rawTx: Tx,
  locked: Awaited<ReturnType<typeof lockResultForReplanning>>,
  eventId: string,
): Promise<void> {
  // eslint-disable-next-line @typescript-eslint/no-restricted-types -- Domain helpers share the transaction's database API.
  const tx = rawTx as unknown as AppDb;
  const changed = await tx
    .update(resultAttempts)
    .set({ state: "changes_requested", updatedAt: new Date() })
    .where(and(eq(resultAttempts.id, locked.attemptId), eq(resultAttempts.state, "submitted")))
    .returning({ id: resultAttempts.id });
  if (changed.length !== 1) throw new McpToolError("Result attempt is stale");
  await bindReviewCommand(tx, locked.reviewId, {
    feedback: locked.feedback,
    actionEventId: eventId,
  });
  await armResultNotice(rawTx, { attemptId: locked.attemptId });
}

async function latestLinkedValidation(tx: AppDb, attemptId: string) {
  const [row] = await tx
    .select({ validation: validations })
    .from(resultValidationLinks)
    .innerJoin(validations, eq(validations.id, resultValidationLinks.validationId))
    .where(eq(resultValidationLinks.attemptId, attemptId))
    .orderBy(desc(validations.createdAt), desc(validations.id))
    .for("update", { of: validations })
    .limit(1);
  return row?.validation ?? null;
}

function reviewActorColumns(actor: ReviewActor) {
  if (actor.kind === "user") return { actorUserId: actor.id, goalieAgentId: null };
  if (actor.kind === "agent") return { actorUserId: null, goalieAgentId: actor.id };
  return { actorUserId: null, goalieAgentId: null };
}

function reviewIngress(input: AcceptResultAttemptInput): CommandIngress {
  if (input.actor.kind === "system") return input.actor.ingress;
  return input.actor.kind === "user" ? "browser" : "mcp_agent";
}

interface RequestResultChangesInput {
  taskId: string;
  resultId: string;
  attemptId: string;
  feedback: string;
  commandId: string;
  expectedRevision?: number;
  expectedCycle?: number;
  authorControlledFeedback?: string;
  /**
   * A browser change request grants the task the documents
   * `authorControlledFeedback` cites, as chat does.
   */
  grantsDocuments?: boolean;
  externalBestEffort?: true;

  /** Browser feedback routes agent mentions like task chat; validators only join. */
  mentionRoute?: TextMentionRoute;
}

async function findActiveResultDocumentApplication(
  tx: AppDb | Tx,
  input: { taskId: string; attemptId: string },
): Promise<Pick<typeof taskEffects.$inferSelect, "id" | "leaseToken" | "payload"> | null> {
  return loadDocumentApplicationOwner(tx, input.taskId, input.attemptId);
}

export async function assertNoActiveResultDocumentApplication(
  tx: AppDb | Tx,
  input: { taskId: string; attemptId: string },
  repairOwner?: ResultReviewRepairOwner,
): Promise<void> {
  const application = await findActiveResultDocumentApplication(tx, input);
  if (!application) return;
  if (repairOwner?.effectKind === "result_document_apply") {
    if (
      application.id === repairOwner.effectId &&
      application.leaseToken === repairOwner.leaseToken
    )
      return;
    throw new EffectLeaseLostError(repairOwner.effectId);
  }
  throw new McpToolError(RESULT_DOCUMENT_APPLICATION_IN_PROGRESS_MESSAGE);
}

/**
 * An accept may only resume the document apply its own command armed. The
 * effect payload freezes that command's id and request hash.
 */
async function assertActiveResultDocumentApplicationOwnedBy(
  tx: AppDb | Tx,
  input: { taskId: string; attemptId: string; commandId: string; requestHash: string },
  heldApplication?: Awaited<ReturnType<typeof findActiveResultDocumentApplication>>,
): Promise<void> {
  const application =
    heldApplication === undefined
      ? await findActiveResultDocumentApplication(tx, input)
      : heldApplication;
  if (!application) return;
  const payload = application.payload as JsonValue;
  const acceptance = isJsonObject(payload) ? payload.acceptance : null;
  if (
    !isJsonObject(payload) ||
    acceptance === undefined ||
    !isJsonObject(acceptance) ||
    acceptance.commandId !== input.commandId ||
    payload.acceptanceRequestHash !== input.requestHash
  ) {
    throw new McpToolError(RESULT_DOCUMENT_APPLICATION_IN_PROGRESS_MESSAGE);
  }
}

/** A member's change request from the browser; the diff-comment audit rides along. */
export async function requestResultChanges(
  db: AppDb,
  input: RequestResultChangesInput & {
    actorUserId: string;
    browserDelivery?: BrowserDiffCommentDelivery;
  },
): Promise<ResultReviewCommandResult> {
  const { actorUserId, browserDelivery, ...rest } = input;
  return requestResultChangesAs(db, {
    ...rest,
    actor: { kind: "user", id: actorUserId },
    browserDelivery,
  });
}

/**
 * Request changes on the submitted attempt as a member or as the system. A
 * system actor is a provider signal (failed CI, merge conflict) on the
 * reviewed head: the review row carries no member, the lifecycle fact is
 * system-sourced and the coordinator feedback is queued the same way.
 */
export interface RequestResultChangesAsInput extends RequestResultChangesInput {
  actor: Extract<ReviewActor, { kind: "user" | "system" | "agent" }>;
  parentAcceptance?: CollabParentAcceptance;
  browserDelivery?: BrowserDiffCommentDelivery;
}

export type ResultReviewRepairOwner =
  | ResultAcceptRepairOwner
  | { effectKind: "result_member_merge"; effectId: string; leaseToken: string };

export interface RequestResultChangesOptions {
  mergeFailureReason?: string;
  beforeTaskLock?: (tx: Tx) => Promise<void>;
  taskAlreadyLocked?: boolean;
  requireHeldPrelock?: boolean;
  feedback?: "queue" | "none";
  repairOwner?: ResultReviewRepairOwner;
  onQueued?: (tx: Tx, pendingInputId: string | null) => Promise<void>;
  allowNoRecipient?: boolean;
  /** Prefix shared with the collab MCP fence, or acquired here by a direct caller. */
  prepareParentTaskRefs?: (tx: Tx) => Promise<PreparedParentAgentTaskRefs | undefined>;
  beforeWrite?: (tx: Tx) => Promise<void>;
  recipientAgentId?: number;
}

/** Work collected in a transaction. Run only after the owning transaction commits. */
export type ResultReviewPostcommitCollector = ((db: AppDb) => Promise<void>)[];
export interface ResultReviewTransaction<T> {
  outcome: T;
  postcommit: ResultReviewPostcommitCollector;
}
export async function publishResultReviewPostcommit(
  db: AppDb,
  collector: ResultReviewPostcommitCollector,
): Promise<void> {
  for (const publish of collector) await publish(db);
}

/** External reference checks stay outside the caller's lifecycle transaction. */
export async function prevalidateResultChanges(
  db: AppDb,
  input: RequestResultChangesAsInput,
  options: Readonly<RequestResultChangesOptions> = {},
): Promise<void> {
  if (!input.feedback.trim()) throw new McpToolError("feedback is required");
  const replay = await findReviewReplay(
    db,
    reviewCommandIdentity({
      taskId: input.taskId,
      resultId: input.resultId,
      attemptId: input.attemptId,
      commandId: input.commandId,
      actor: input.actor,
      parentAcceptance: input.parentAcceptance,
      decision: "changes_requested",
      requestHash: reviewRequestHash({
        ...input,
        decision: "changes_requested",
        feedbackDelivery: options.feedback,
      }),
    }),
  );
  if (replay) return;
  if (input.actor.kind === "user" && input.authorControlledFeedback !== undefined) {
    const actor = input.actor;
    await db.transaction(async (tx) => {
      if (input.grantsDocuments) {
        await prevalidateHumanTextReferencesInTransaction(tx, {
          markdown: input.authorControlledFeedback ?? "",
          taskId: input.taskId,
          userId: actor.id,
          externalBestEffort: input.externalBestEffort,
        });
      } else {
        await validateWireframeReferencesInTransaction(tx, {
          kind: "author_controlled_wireframe_text",
          markdown: input.authorControlledFeedback ?? "",
          taskId: input.taskId,
          actor: { kind: "human", userId: actor.id },
        });
      }
    });
  }
}

export async function requestResultChangesAs(
  db: AppDb,
  input: RequestResultChangesAsInput,
  options: Readonly<RequestResultChangesOptions> = {},
): Promise<ResultReviewCommandResult> {
  if (!input.grantsDocuments) await prevalidateResultChanges(db, input, options);
  const committed = await retryResultReviewPreparation(() =>
    withResultInputInvalidationDrain(db, () =>
      withNotificationPublicationTransaction(db, (tx) =>
        requestResultChangesAsInTransaction(tx, input, options),
      ),
    ),
  );
  await publishResultReviewPostcommit(db, committed.postcommit);
  return committed.outcome;
}

export async function requestResultChangesAsInTransaction(
  rawTx: Tx,
  input: RequestResultChangesAsInput,
  options: Readonly<RequestResultChangesOptions> = {},
): Promise<ResultReviewTransaction<ResultReviewCommandResult>> {
  return withResultNoticeBatch(rawTx, () =>
    requestResultChangesAsInTransactionBody(rawTx, input, options),
  );
}

async function requestResultChangesAsInTransactionBody(
  rawTx: Tx,
  input: RequestResultChangesAsInput,
  options: Readonly<RequestResultChangesOptions> = {},
): Promise<ResultReviewTransaction<ResultReviewCommandResult>> {
  const db = rawTx as never as AppDb;
  if (!input.feedback.trim()) throw new McpToolError("feedback is required");
  const actor = input.actor;
  const source =
    actor.kind === "system"
      ? ("system" as const)
      : actor.kind === "agent"
        ? ("agent" as const)
        : ("user" as const);
  const requestHash = reviewRequestHash({
    ...input,
    actor,
    decision: "changes_requested",
    feedbackDelivery: options.feedback,
  });
  const commandIdentity = reviewCommandIdentity({
    taskId: input.taskId,
    resultId: input.resultId,
    attemptId: input.attemptId,
    commandId: input.commandId,
    actor,
    parentAcceptance: input.parentAcceptance,
    decision: "changes_requested",
    requestHash,
  });
  const replay = await findReviewReplay(db, commandIdentity);
  const parentTaskRefs = replay ? undefined : await options.prepareParentTaskRefs?.(rawTx);
  if (input.parentAcceptance)
    await prelockCollabParentReview(
      rawTx,
      { ...input, parentAcceptance: input.parentAcceptance },
      "changes_requested",
    );
  await options.beforeTaskLock?.(rawTx);
  if (input.parentAcceptance) {
    if (input.actor.kind !== "agent" || input.actor.id !== input.parentAcceptance.actorAgentId)
      throw new McpToolError("parent change request actor conflicts");
    await authorizeCollabParentCommand(rawTx, input.taskId, input.parentAcceptance);
  } else if (input.actor.kind === "agent")
    throw new McpToolError("agent change request requires parent authority");
  if (replay) return { outcome: replay, postcommit: [] };
  if (options.repairOwner) {
    const [owner] = await rawTx
      .select({ projectId: tasks.projectId })
      .from(tasks)
      .where(eq(tasks.id, input.taskId));
    if (!owner) throw new McpToolError("task not found");
    await lockNormalTaskCreation(rawTx, owner.projectId);
  }
  const prelockInput = {
    ...input,
    decision: "changes_requested" as const,
    ...(actor.kind === "user" &&
    input.grantsDocuments &&
    input.authorControlledFeedback !== undefined
      ? {
          humanFeedback: {
            userId: actor.id,
            markdown: input.authorControlledFeedback,
            externalBestEffort: input.externalBestEffort,
          },
        }
      : {}),
  };
  if (!resultReviewTransactionPrelocks(rawTx, prelockInput)) {
    if (options.requireHeldPrelock)
      throw new ResultReviewPreparationStaleError("Result review prelock is required; retry");
    await prelockResultReviewTransaction(
      rawTx,
      await prepareResultReviewTransaction(rawTx, prelockInput),
      { noWait: options.taskAlreadyLocked },
    );
  }
  const reviewPrelocks = resultReviewTransactionPrelocks(rawTx, prelockInput);
  const [task] = await rawTx
    .select({ id: tasks.id })
    .from(tasks)
    .where(eq(tasks.id, input.taskId))
    .for(TASK_ROW_LOCK)
    .limit(1);
  if (!task) throw new McpToolError("task not found");
  const lockedReplay = await findReviewReplay(db, commandIdentity);
  if (lockedReplay) return { outcome: lockedReplay, postcommit: [] };
  if (reviewPrelocks) await assertResultReviewTransactionPrelocksCurrent(rawTx, reviewPrelocks);
  await assertNoLiveReplacementForAttempt(db, input.attemptId);
  await assertNoActiveResultDocumentApplication(db, input, options.repairOwner);
  const coordinator =
    options.recipientAgentId === undefined
      ? await getCoordinatorAgentForTask(db, input.taskId)
      : (
          await db
            .select()
            .from(agents)
            .where(and(eq(agents.id, options.recipientAgentId), eq(agents.taskId, input.taskId)))
            .limit(1)
        )[0];
  if (!coordinator && !options.allowNoRecipient)
    throw new McpToolError("coordinator not found for Result feedback");
  const [projectOwner] = await db
    .select({ projectId: resultAttempts.projectId })
    .from(resultAttempts)
    .where(
      and(
        eq(resultAttempts.taskId, input.taskId),
        eq(resultAttempts.resultId, input.resultId),
        eq(resultAttempts.id, input.attemptId),
      ),
    )
    .limit(1);
  if (!projectOwner) throw new McpToolError("Result attempt is stale");
  const reservation = await claimReviewCommand(db, {
    ...commandIdentity,
    projectId: projectOwner.projectId,
  });
  if (reservation.replay) return { outcome: reservation.replay, postcommit: [] };
  const reviewId = reservation.receipt.id;
  const noticeIdentity =
    actor.kind === "system"
      ? `provider-result-feedback:${reviewId}`
      : `browser-result-feedback:${reviewId}`;
  const notificationId = input.parentAcceptance?.admissionId
    ? childAdmissionMarker(input.parentAcceptance.admissionId, noticeIdentity).dedupeKey
    : noticeIdentity;
  let auditEvent: Awaited<ReturnType<typeof insertTaskEventRowIfAbsent>> | null = null;
  // Agent and goalie actors emit their own `SystemInput` for the queued
  // feedback. It has to reach the wire after the transaction commits: a client
  // reconnects at `?after=<maxStoredEventId>`, so an unpublished row is lost.
  const feedbackNotices: EventRow[] = [];
  // Assigned per transaction attempt: only the committed one publishes.
  let attachments = emptyHumanTextAttachments();
  let documentGrants: ParentAgentDocumentGrants | null = null;
  let cancelledPassEvents: (typeof events.$inferSelect)[] = [];
  let validationOwnerTaskIds: string[] = [];
  const boundary = productionTaskEntityMutationBoundary(db);
  const tx = rawTx;
  const cancellationRequest = reviewPrelocks?.prepared.cancellationRequest ?? null;
  const cancellationPrelock = reviewPrelocks?.cancellationPrelock ?? null;
  const mutation = await boundary.mutateInTransaction(tx, input.taskId, async (ownerTx) => ({
    value: await runTaskOwnerLifecycleMutation<
      {
        row: Awaited<ReturnType<typeof loadLockedAttempt>>;
        receipt: typeof resultReviews.$inferSelect;
        linked: typeof validations.$inferSelect | null;
        coordinator: typeof agents.$inferSelect | null;
        validationCancellation: LockedValidationCancellation | null;
      },
      ResultReviewCommandResult,
      Extract<
        import("@/lib/lifecycle-events").TaskLifecycleEventPayload,
        { type: "ResultChangesRequested" }
      >
    >(ownerTx, {
      taskId: input.taskId,
      commandId: input.commandId,
      dedupeKey: `result-changes-requested:${reviewId}`,
      source,
      cardWriterKind: "result",
      commitCard: false,
      payload: (state) => ({
        type: "ResultChangesRequested",
        cycle: state.cycle,
        resultId: input.resultId,
        attemptId: input.attemptId,
        reviewId,
      }),
      precedingFacts: (state) =>
        state.activeResultValidationRoundId === null
          ? []
          : [
              {
                dedupeKey: `result-validation-cancel:${state.activeResultValidationRoundId}:${input.commandId}`,
                source,
                payload: {
                  type: "ResultValidationCancelled" as const,
                  cycle: state.cycle,
                  roundId: state.activeResultValidationRoundId,
                  owner: {
                    kind: "result" as const,
                    resultId: input.resultId,
                    attemptId: input.attemptId,
                  },
                },
              },
            ],
      exactAgentIds: coordinator ? [coordinator.id] : [],
      lockOwners: async (tx, context) => {
        // eslint-disable-next-line @typescript-eslint/no-restricted-types -- Drizzle transactions intentionally omit only the root handle marker.
        const stateTx = tx as unknown as AppDb;
        const row = await loadLockedAttempt(stateTx, input);
        await options.beforeWrite?.(tx);
        await assertNoActiveResultDocumentApplication(tx, input, options.repairOwner);
        await assertNoLiveReplacementForAttempt(stateTx, input.attemptId);
        if (
          context.state.phase !== "assess" ||
          context.state.deliverableReviewOwner?.kind !== "result_attempt" ||
          context.state.deliverableReviewOwner.id !== input.attemptId
        ) {
          throw new McpToolError("Result attempt is stale");
        }
        const receipt = await loadReviewCommand(stateTx, commandIdentity);
        if (receipt?.state !== "pending") {
          throw new McpToolError("Result review command receipt is inconsistent");
        }
        const linked = await latestLinkedValidation(stateTx, input.attemptId);
        if (
          context.state.activeResultValidationRoundId !== null &&
          linked?.roundId !== context.state.activeResultValidationRoundId
        ) {
          throw new McpToolError("active validation belongs to another Result attempt");
        }
        const validationCancellation =
          cancellationRequest && cancellationPrelock
            ? await discoverAndLockValidationCancellation(
                tx,
                cancellationRequest,
                cancellationPrelock,
              )
            : null;
        const [mergeCommand] = await tx
          .select()
          .from(resultMemberMergeCommands)
          .where(
            and(
              eq(resultMemberMergeCommands.attemptId, input.attemptId),
              memberMergeCommandOwnsAttempt(),
            ),
          )
          .for("update")
          .limit(1);
        if (mergeCommand && mergeCommand.providerMutationState !== "not_started") {
          throw new McpToolError("a dispatched Result merge must finish before requesting changes");
        }
        if (mergeCommand?.state === "pending") {
          await tx
            .update(resultMemberMergeCommands)
            .set({
              state: "abandoned",
              claimedAt: null,
              claimToken: null,
              claimExpiresAt: null,
              providerCallDeadlineAt: null,
              takeoverReadyAt: null,
              lastErrorCode: "authority_lost",
              lastErrorAt: new Date(),
            })
            .where(
              and(
                eq(resultMemberMergeCommands.id, mergeCommand.id),
                eq(resultMemberMergeCommands.state, "pending"),
                eq(resultMemberMergeCommands.providerMutationState, "not_started"),
              ),
            );
          await appendUserResultDecision(tx, input.taskId, {
            userId: mergeCommand.actorUserId,
            commandId: mergeCommand.commandId,
            resultId: mergeCommand.resultId,
            attemptId: mergeCommand.attemptId,
            decision: "merge_failed",
            reason: options.mergeFailureReason ?? "Merge cancelled: changes were requested",
          });
        }
        const [lockedCoordinator] = coordinator
          ? await tx
              .select()
              .from(agents)
              .where(
                and(
                  eq(agents.id, coordinator.id),
                  eq(agents.taskId, input.taskId),
                  eq(agents.executionGeneration, coordinator.executionGeneration),
                ),
              )
              .for("update")
              .limit(1)
          : [];
        if (coordinator && !lockedCoordinator)
          throw new McpToolError("coordinator changed during Result feedback");
        return {
          snapshot: {
            currentPlanId: context.state.currentPlanId,
            activePlanValidationRoundId: context.state.activePlanValidationRoundId,
            currentResultId: row.result.id,
            currentResultAttemptId: row.attempt.id,
            activeResultValidationRoundId: context.state.activeResultValidationRoundId,
            currentRepositoryHead: null,
          },
          locked: {
            row,
            receipt,
            linked,
            coordinator: lockedCoordinator ?? null,
            validationCancellation,
          },
        };
      },
      onApplied: async (tx, event, context) => {
        attachments = emptyHumanTextAttachments();
        if (parentTaskRefs) {
          const admission = await validateParentAgentTaskRefsInTransaction(
            tx,
            parentTaskRefs,
            input.taskId,
          );
          await validateWireframeReferencesInTransaction(tx, {
            kind: "author_controlled_wireframe_text",
            taskId: input.taskId,
            markdown: input.feedback.trim(),
            actor: { kind: "agent" },
            preparedWireframeCitations: admission?.preparedWireframeCitations,
            preparedWireframeCitationsOnly: true,
          });
          documentGrants = await applyParentAgentTaskRefsInTransaction(tx, admission);
        }
        if (
          actor.kind === "user" &&
          input.authorControlledFeedback !== undefined &&
          input.grantsDocuments
        ) {
          attachments = await attachHumanTextReferencesInTransaction(
            tx,
            {
              userId: actor.id,
              taskId: input.taskId,
              markdown: input.authorControlledFeedback,
              externalBestEffort: input.externalBestEffort,
            },
            { deferNotices: true },
          );
        } else if (actor.kind === "user" && input.authorControlledFeedback !== undefined) {
          await associateWireframeReferencesInTransaction(tx, {
            kind: "author_controlled_wireframe_text",
            markdown: input.authorControlledFeedback,
            taskId: input.taskId,
            actor: { kind: "human", userId: actor.id },
          });
        }
        if (context.locked.validationCancellation) {
          await applyLockedValidationCancellation(tx, context.locked.validationCancellation);
          cancelledPassEvents = await insertValidationCancelledEvents(
            tx,
            context.locked.validationCancellation,
          );
          validationOwnerTaskIds = context.locked.validationCancellation.validatorAgents.map(
            (agent) => agent.taskId,
          );
        }
        const changed = await tx
          .update(resultAttempts)
          .set({ state: "changes_requested", updatedAt: new Date() })
          .where(and(eq(resultAttempts.id, input.attemptId), eq(resultAttempts.state, "submitted")))
          .returning({ id: resultAttempts.id });
        if (changed.length !== 1) throw new McpToolError("Result attempt is stale");
        if (options.repairOwner?.effectKind === "result_document_apply")
          await settleConvertedPendingAcceptance(tx, {
            repairOwner: options.repairOwner,
            taskId: input.taskId,
            attemptId: input.attemptId,
            changesReviewId: context.locked.receipt.id,
            feedback: input.feedback.trim(),
          });
        if (context.state.assessMode === "dormant") {
          // The decision ends the dormant episode without a wake, so the
          // task drops the park bookkeeping the wake would have cleared.
          await tx
            .update(tasks)
            .set({
              dormantReleasedAt: null,
              dormancyStartedAt: null,
              dormancyBlockedReason: null,
              updatedAt: new Date(),
            })
            .where(eq(tasks.id, input.taskId));
        }
        // eslint-disable-next-line @typescript-eslint/no-restricted-types -- Drizzle transactions intentionally omit only the root handle marker.
        await bindReviewCommand(tx as unknown as AppDb, context.locked.receipt.id, {
          feedback: input.feedback.trim(),
          actionEventId: event.id,
        });
        if (input.mentionRoute && actor.kind === "user")
          await admitAndArmTextMentions(tx, {
            taskId: input.taskId,
            cycle: context.state.cycle,
            eventId: event.id,
            commandId: input.commandId,
            userId: actor.id,
            route: input.mentionRoute,
            surface: "result_changes",
            validation: "join_only",
          });
        // The park stamped these when it stopped the coordinator, and the
        // ActiveAgents reconciliation re-stops any agent still carrying an
        // `intentionalStopAt` on every snapshot. Ending the episode has to
        // drop the agent's half of the park too, or the coordinator this
        // feedback is addressed to is killed again the moment its runtime
        // reconnects. Only this park's own marker is cleared: a user stop
        // or any other reason keeps its hold.
        const parkedCoordinator =
          options.feedback !== "none" &&
          context.locked.coordinator?.stopReason === DORMANCY_PARK_STOP_REASON;
        // Acceptance freezes commit before document staging. Returning this exact
        // attempt to execution releases its fence before feedback can respawn it.
        const frozenCoordinator =
          context.locked.coordinator?.goalAcceptanceFreezeToken ===
          `goal-acceptance:${input.taskId}:result_attempt:${input.attemptId}`;
        auditEvent =
          input.browserDelivery && actor.kind === "user"
            ? await insertTaskEventRowIfAbsent(tx, {
                taskId: input.taskId,
                agentId: null,
                eventType: "UserDiffComments",
                source: "user",
                dedupeKey: `result-review:${reviewId}`,
                payload: {
                  type: "UserDiffComments",
                  commandId: input.commandId,
                  resultId: input.resultId,
                  attemptId: input.attemptId,
                  userId: actor.id,
                  scope: input.browserDelivery.scope,
                  ...(input.browserDelivery.sha ? { sha: input.browserDelivery.sha } : {}),
                  commentCount: input.browserDelivery.commentCount,
                  ...(input.browserDelivery.feedback
                    ? { feedback: input.browserDelivery.feedback }
                    : {}),
                  ...(input.browserDelivery.comments?.length
                    ? { comments: input.browserDelivery.comments }
                    : {}),
                },
              })
            : null;
        if (actor.kind === "user")
          await recordHumanTaskAction(tx, {
            taskId: input.taskId,
            userId: actor.id,
            task: context.task,
            mentionSource: {
              markdown: input.browserDelivery
                ? [
                    input.browserDelivery.feedback ?? "",
                    ...(input.browserDelivery.comments ?? []).map((comment) => comment.body),
                  ]
                : [input.authorControlledFeedback ?? input.feedback],
            },
          });
        await applyTaskOwnerMutations(tx, context.task, [
          ...(frozenCoordinator && context.locked.coordinator
            ? [
                {
                  ownerKind: "agent" as const,
                  ownerId: context.locked.coordinator.id,
                  expected: {
                    goalAcceptanceFreezeToken: context.locked.coordinator.goalAcceptanceFreezeToken,
                    goalAcceptanceFreezeStopConfirmedAt:
                      context.locked.coordinator.goalAcceptanceFreezeStopConfirmedAt,
                  },
                  changes: {
                    goalAcceptanceFreezeToken: null,
                    goalAcceptanceFreezeStopConfirmedAt: null,
                  },
                },
              ]
            : []),
          ...((parkedCoordinator ||
            (frozenCoordinator &&
              context.locked.coordinator?.stopReason === "goal acceptance freeze")) &&
          context.locked.coordinator
            ? [
                {
                  ownerKind: "agent" as const,
                  ownerId: context.locked.coordinator.id,
                  expected: {
                    intentionalStopAt: context.locked.coordinator.intentionalStopAt,
                    stopReason: context.locked.coordinator.stopReason,
                  },
                  changes: { intentionalStopAt: null, stopReason: null },
                },
              ]
            : []),
        ]);
        const feedbackRecipient =
          options.feedback !== "none" ? (context.locked.coordinator ?? null) : null;
        const coveredAttachmentNotices = await reserveHumanTextAttachmentNoticesInTransaction(
          tx,
          attachments,
          feedbackRecipient
            ? { targetAgentId: feedbackRecipient.id, text: input.feedback.trim() }
            : undefined,
        );
        if (options.feedback !== "none" && context.locked.coordinator) {
          const queued = await insertPendingAgentInput(
            tx,
            {
              id: notificationId,
              taskId: input.taskId,
              targetAgentId: context.locked.coordinator.id,
              payload: input.feedback.trim(),
              coveredAttachmentNotices,
              kind: "review_notice",
              refId: input.attemptId,
              triggeringEventId: event.id,
              notificationId,
            },
            auditEvent?.inserted === true
              ? { coveredByEventId: auditEvent.row.id }
              : { emit: { kind: "review_notice" } },
          );
          if (queued.event) feedbackNotices.push(queued.event);
        }
        await options.onQueued?.(
          tx,
          options.feedback !== "none" && context.locked.coordinator ? notificationId : null,
        );
        return {
          value: {
            reviewId,
            decision: "changes_requested",
            actionRevision: commandIdentity.expectedRevision ?? 1,
            replayed: false,
          },
          compatibilityPatch: {
            activeResultValidationRoundId: null,
            deliverableReviewOwner: null,
            attention: context.state.attention.filter((item) => item !== "deliverable_review"),
          },
        };
      },
    }),
    sources: ["reducer", "result_attempts", "result_reviews", "validations", "todos"],
  }));

  const committed = mutation.value;
  if (committed.replayed) {
    const replayed = await findReviewReplay(db, commandIdentity);
    if (!replayed) throw new McpToolError("Result review command receipt is inconsistent");
    return { outcome: replayed, postcommit: [] };
  }
  const postcommit: ResultReviewPostcommitCollector = [
    async (db) => {
      const settlement = await productionTaskEntityMutationBoundary(db).settleForPublication(
        Promise.resolve({
          ...mutation,
          installs: mutation.installs.map((install) => ({ ...install, notificationDb: db })),
        }),
        [input.taskId],
      );
      const finalAudit = auditEvent;
      await publishInsertedTaskEventsInOrder(db, [
        finalAudit?.inserted ? finalAudit.row : null,
        ...feedbackNotices,
        ...cancelledPassEvents,
      ]);
      // The review row and the queued feedback are durable at this point; the
      // publish, respawn, and drain are best effort and must not turn a committed
      // decision into a caller-visible failure (a webhook would otherwise queue
      // the same signal again as plain input).
      try {
        await publishCommittedTaskMutation(db, {
          taskId: input.taskId,
          signals: [{ tag: "taskChanged" }, { tag: "validationChanged" }, { tag: "todoChanged" }],
          slices: ["results"],
          settlement,
        });
        await publishValidationCancellationOwnerTasks(db, validationOwnerTaskIds, [input.taskId]);
        await publishHumanTextAttachments(db, attachments);
        await publishParentAgentDocumentGrants(db, documentGrants);
        if (options.feedback !== "none" && coordinator)
          runAfterCommit(db, "result change-request feedback", async (db) => {
            await ownCoordinatorSpawnForQueuedFeedback(db, input.taskId, coordinator.id);
            await requestPendingInputDrain(db, coordinator.id, { kind: "dispatch" });
          });
      } catch (error) {
        console.warn(
          `[result-review] postcommit feedback delivery for task ${input.taskId}:`,
          error,
        );
      }
    },
  ];
  return { outcome: committed.value, postcommit };
}

export type ResultChangesPostCommit = ResultReviewPostcommitCollector;
export async function requestResultChangesInTransaction(
  tx: Tx,
  input: RequestResultChangesAsInput,
  options: Readonly<RequestResultChangesOptions> & { feedback: "none" },
): Promise<{ review: ResultReviewCommandResult; postCommit: ResultChangesPostCommit | null }> {
  const result = await requestResultChangesAsInTransaction(tx, input, {
    ...options,
    taskAlreadyLocked: true,
  });
  return {
    review: result.outcome,
    postCommit: result.postcommit.length ? result.postcommit : null,
  };
}

/**
 * The queued feedback needs a live coordinator. A park stops the coordinator
 * and a change request on the parked review ends the episode without a wake,
 * so the request itself owns the respawn the way a direct delivery would;
 * the drain then holds the row until the process is back.
 */
export async function ownCoordinatorSpawnForQueuedFeedback(
  db: AppDb,
  taskId: string,
  coordinatorAgentId: number,
): Promise<void> {
  await ensureQueuedInputOwner(db, { taskId, agentId: coordinatorAgentId });
}

export async function requestGoalChildResultChanges(
  db: AppDb,
  input: {
    taskId: string;
    resultId: string;
    attemptId: string;
    goalTaskId: string;
    goalieAgentId: number;
    targetCoordinatorAgentId: number;
    feedback: string;
    deliveryPayload?: string;
    wireframeRefs?: readonly string[];
    commandId: string;
    goalieProcess: GoalReviewProcessWitness;
    repairOwner?: ResultReviewRepairOwner;
    onQueued?: (tx: Tx, pendingInputId: string) => Promise<void>;
    beforeWrite?: (tx: Tx) => Promise<void>;
  },
): Promise<ResultReviewCommandResult & { delivery: DeliveryResult }> {
  if (!input.feedback.trim()) throw new McpToolError("findings are required");
  const actor = input.repairOwner
    ? ({ kind: "system", ingress: "effect_callback" } as const)
    : ({ kind: "agent", id: input.goalieAgentId } as const);
  const requestHash = reviewRequestHash({
    taskId: input.taskId,
    resultId: input.resultId,
    attemptId: input.attemptId,
    feedback: input.feedback,
    commandId: input.commandId,
    actor,
    decision: "changes_requested",
    owningGoalTaskId: input.goalTaskId,
    goalieProcess: input.goalieProcess,
  });
  const notificationId = `goal-result-findings:${input.attemptId}:${input.commandId}`;
  const commandIdentity = reviewCommandIdentity({
    taskId: input.taskId,
    resultId: input.resultId,
    attemptId: input.attemptId,
    commandId: input.commandId,
    actor,
    decision: "changes_requested",
    owningGoalTaskId: input.goalTaskId,
    requestHash,
  });
  const replay = await findReviewReplay(db, commandIdentity);
  if (replay) {
    const delivered = await deliverOrQueueToAgent(db, {
      taskId: input.taskId,
      targetAgentId: input.targetCoordinatorAgentId,
      payload: input.deliveryPayload ?? input.feedback.trim(),
      interruptAfterInput: false,
      kind: "review_notice",
      refId: input.attemptId,
      notificationId,
      reservedNotificationId: notificationId,
      assessmentOwnershipPrepared: true,
    });
    return { ...replay, delivery: delivered };
  }

  await db.transaction((tx) =>
    validateWireframeReferencesInTransaction(tx, {
      kind: "author_controlled_wireframe_text",
      markdown: input.feedback,
      selectedWireframeRefs: input.wireframeRefs,
      taskId: input.taskId,
      actor: { kind: "agent" },
    }),
  );

  let committed: ResultReviewCommandResult | null = null;
  const memoryFeedbackEvents: EventRow[] = [];
  let cancellationRequest: Awaited<
    ReturnType<typeof readCurrentResultValidationCancellationRequest>
  > = null;
  let cancellationPrelock: Awaited<ReturnType<typeof prelockValidationCancellationOwners>> | null =
    null;
  let parentLocks: Awaited<ReturnType<typeof lockGoalChildParentRows>> | null = null;
  let cancelledPassEvents: (typeof events.$inferSelect)[] = [];
  const delivered = await deliverOrQueueToAgent(db, {
    taskId: input.taskId,
    targetAgentId: input.targetCoordinatorAgentId,
    payload: input.deliveryPayload ?? input.feedback.trim(),
    interruptAfterInput: false,
    kind: "review_notice",
    refId: input.attemptId,
    notificationId,
    assessmentExpected: {
      ownerKind: "result_attempt",
      ownerId: input.attemptId,
    },
    assessmentLifecycleOwnedByCallback: true,
    pendingInputId: notificationId,
    additionalAssessmentPublicationTaskIds: [input.goalTaskId],
    onAssessmentPrelock: async (stateTx) => {
      if (input.repairOwner) {
        const [owner] = await stateTx
          .select({ projectId: tasks.projectId })
          .from(tasks)
          .where(eq(tasks.id, input.taskId));
        if (!owner) throw new McpToolError("task not found");
        await lockNormalTaskCreation(stateTx, owner.projectId);
      }
      cancellationRequest = await readCurrentResultValidationCancellationRequest(stateTx, {
        taskId: input.taskId,
        reason: RESULT_CHANGES_VALIDATION_CANCEL_REASON,
        policy: "result_changes_exact_round",
      });
      // Goal rows and the goalie order before the child task, which the
      // cancellation prelock takes.
      parentLocks = await lockGoalChildParentRows(stateTx, {
        goalTaskId: input.goalTaskId,
        goalieAgentId: input.goalieAgentId,
      });
      cancellationPrelock = cancellationRequest
        ? await prelockValidationCancellationOwners(stateTx, cancellationRequest)
        : null;
    },
    onAssessmentReserved: (stateTx) =>
      withResultNoticeBatch(stateTx, async () => {
        // eslint-disable-next-line @typescript-eslint/no-restricted-types -- Drizzle transactions intentionally omit only the root handle marker.
        const tx = stateTx as unknown as AppDb;
        if (!parentLocks) throw new McpToolError("goal-child parent lock is missing");
        const row = await loadLockedAttempt(tx, input);
        await assertNoActiveResultDocumentApplication(tx, input, input.repairOwner);
        await input.beforeWrite?.(stateTx);
        await assertNoLiveReplacementForAttempt(tx, input.attemptId);
        const budget = await goalChildReviewBudget(tx, row.attempt.resultId, row.attempt.id);
        if (!input.repairOwner && !budget.requestChangesAllowed) {
          throw new McpToolError(
            `request_changes_attempt_cap:attempt=${String(row.attempt.attemptNumber)},cap=${String(GOAL_CHILD_RESULT_ATTEMPT_CAP)}; use accept or create_child(from_result=<attempt ref>) or ask_user`,
          );
        }
        // Sequential: `tx` is one connection.
        const undecided = await undecidedFindingsForTarget(tx, {
          taskId: input.taskId,
          target: { targetKind: "result", attemptId: input.attemptId },
        });
        const pending = await pendingDecisionsForTask(tx, input.taskId);
        if (pending.length > 0) {
          throw new McpToolError(
            `request_changes_pending_finding_decisions:${(await findingRefs(tx, pending)).join(",")}`,
          );
        }
        if (undecided.length > 0) {
          throw new McpToolError(
            `request_changes_undecided_findings:${(await findingRefs(tx, undecided)).join(",")}`,
          );
        }
        const [completedFresh] = await tx
          .select({ value: sql<number>`count(*)::integer` })
          .from(validations)
          .where(
            and(
              eq(validations.taskId, input.taskId),
              eq(validations.kind, "result"),
              eq(validations.status, "completed"),
              eq(validations.purpose, "fresh"),
            ),
          );
        await tx
          .update(tasks)
          .set({ resultValidationPassOffset: completedFresh?.value ?? 0 })
          .where(eq(tasks.id, input.taskId));
        const claimed = await claimReviewCommand(tx, {
          ...commandIdentity,
          projectId: row.attempt.projectId,
        });
        if (claimed.replay) {
          committed = claimed.replay;
          return;
        }
        const [relation] = await tx
          .select({ goalTaskId: tasks.goalTaskId, relatedTaskId: tasks.relatedTaskId })
          .from(tasks)
          .where(eq(tasks.id, input.taskId))
          .for(TASK_ROW_LOCK)
          .limit(1);
        const goalie = parentLocks.goalie;
        const [parentState] = await stateTx
          .select({ phase: taskStates.phase, outcome: taskStates.outcome })
          .from(taskStates)
          .where(eq(taskStates.taskId, input.goalTaskId));
        if (!parentState || parentState.phase === "closed")
          throw new McpToolError("goal-child parent is closed");
        if (
          relation?.goalTaskId !== input.goalTaskId ||
          relation.relatedTaskId !== input.goalTaskId ||
          !goalie ||
          goalie.taskId !== input.goalTaskId ||
          goalie.wireName !== "coordinator" ||
          (!input.repairOwner &&
            (goalie.executionGeneration !== input.goalieProcess.executionGeneration ||
              goalie.turnIncarnationId !== input.goalieProcess.spawnIncarnationId ||
              !LIVE_AGENT_STATES.includes(goalie.state as never)))
        ) {
          throw new McpToolError("goal-child Result review authority is stale");
        }
        await associateWireframeReferencesInTransaction(stateTx, {
          kind: "author_controlled_wireframe_text",
          markdown: input.feedback,
          selectedWireframeRefs: input.wireframeRefs,
          taskId: input.taskId,
          actor: { kind: "agent" },
        });
        const [lifecycleState] = await tx
          .select()
          .from(taskStates)
          .where(eq(taskStates.taskId, input.taskId))
          .for("update")
          .limit(1);
        const reviewOwnerId =
          lifecycleState === undefined
            ? null
            : await readDeliverableReviewOwnerId(tx, input.taskId, lifecycleState.cycle);
        if (
          lifecycleState?.phase !== "assess" ||
          reviewOwnerId !== input.attemptId ||
          !(await assessModeAdmitsResultDecision(tx, input.taskId, lifecycleState.assessMode))
        ) {
          throw new McpToolError("goal-child Result review authority is stale");
        }
        const validationCancellation =
          cancellationRequest && cancellationPrelock
            ? await discoverAndLockValidationCancellation(
                stateTx,
                cancellationRequest,
                cancellationPrelock,
              )
            : null;
        const card = await lockTaskCardMutation(stateTx, {
          projectId: row.attempt.projectId,
          taskId: input.taskId,
          writerKind: "result",
        });
        let predecessor = lifecycleState.lastLifecycleEventId;
        if (validationCancellation) {
          const cancelled = await appendAndProjectTaskLifecycle(stateTx, {
            taskId: input.taskId,
            dedupeKey: `result-validation-cancel:${validationCancellation.round.id}:${input.commandId}`,
            previousLifecycleEventId: predecessor,
            source: input.repairOwner ? "system" : "agent",
            payload: {
              type: "ResultValidationCancelled",
              cycle: lifecycleState.cycle,
              roundId: validationCancellation.round.id,
              owner: { kind: "result", resultId: input.resultId, attemptId: input.attemptId },
            },
            lockOwners: async (ownerTx) => ({
              ...(await readLifecycleOwnerIds(ownerTx, input.taskId, lifecycleState.cycle)),
              currentResultId: input.resultId,
              currentResultAttemptId: input.attemptId,
              activeResultValidationRoundId: validationCancellation.round.id,
            }),
            onApplied: async (ownerTx) => {
              await applyLockedValidationCancellation(ownerTx, validationCancellation);
              return { value: undefined, taskViewsChanged: true };
            },
          });
          if (!cancelled.applied) {
            throw new McpToolError("linked Result validation is no longer active");
          }
          predecessor = cancelled.event.id;
          cancelledPassEvents = await insertValidationCancelledEvents(
            stateTx,
            validationCancellation,
          );
        }
        const reviewId = claimed.receipt.id;
        const [taskForWake] = await stateTx.select().from(tasks).where(eq(tasks.id, input.taskId));
        const wake =
          input.repairOwner && taskForWake
            ? await assessResumeWake.planAssessResumeWake(stateTx, taskForWake, input.commandId)
            : null;
        if (input.repairOwner && !wake)
          throw new McpToolError("memory repair coordinator cannot wake");
        const changesLifecycle = await appendAndProjectTaskLifecycle(stateTx, {
          taskId: input.taskId,
          dedupeKey: `result-changes-requested:${input.commandId}`,
          previousLifecycleEventId: predecessor,
          source: input.repairOwner ? "system" : "agent",
          payload: {
            type: "ResultChangesRequested",
            cycle: lifecycleState.cycle,
            resultId: input.resultId,
            attemptId: input.attemptId,
            reviewId,
          },
          lockOwners: async (ownerTx) => ({
            ...(await readLifecycleOwnerIds(ownerTx, input.taskId, lifecycleState.cycle)),
            currentResultId: input.resultId,
            currentResultAttemptId: input.attemptId,
            activeResultValidationRoundId: validationCancellation
              ? null
              : (await readLifecycleOwnerIds(ownerTx, input.taskId, lifecycleState.cycle))
                  .activeResultValidationRoundId,
          }),
          onApplied: () => Promise.resolve({ value: undefined, taskViewsChanged: true }),
        });
        if (!changesLifecycle.applied) throw new McpToolError("Result attempt is stale");
        const changed = await tx
          .update(resultAttempts)
          .set({ state: "changes_requested", updatedAt: new Date() })
          .where(and(eq(resultAttempts.id, input.attemptId), eq(resultAttempts.state, "submitted")))
          .returning({ id: resultAttempts.id });
        if (changed.length !== 1) throw new McpToolError("Result attempt is stale");
        if (input.repairOwner?.effectKind === "result_document_apply")
          await settleConvertedPendingAcceptance(stateTx, {
            repairOwner: input.repairOwner,
            taskId: input.taskId,
            attemptId: input.attemptId,
            changesReviewId: reviewId,
            feedback: input.feedback.trim(),
          });
        await bindReviewCommand(tx, claimed.receipt.id, {
          actionEventId: changesLifecycle.event.id,
          feedback: input.feedback.trim(),
        });
        if (lifecycleState.assessMode === "dormant") {
          // The decision ends the dormant episode without a wake, so the task
          // drops the park bookkeeping the wake would have cleared, and the
          // coordinator drops this park's stop marker so the reconciliation
          // does not stop it again once the findings respawn it.
          await stateTx
            .update(tasks)
            .set({
              dormantReleasedAt: null,
              dormancyStartedAt: null,
              dormancyBlockedReason: null,
              updatedAt: new Date(),
            })
            .where(eq(tasks.id, input.taskId));
          const [parked] = await stateTx
            .select()
            .from(agents)
            .where(
              and(
                eq(agents.id, input.targetCoordinatorAgentId),
                eq(agents.taskId, input.taskId),
                eq(agents.stopReason, DORMANCY_PARK_STOP_REASON),
              ),
            )
            .for("update")
            .limit(1);
          if (parked && !wake && taskForWake) {
            await applyTaskOwnerMutations(stateTx, taskForWake, [
              {
                ownerKind: "agent",
                ownerId: parked.id,
                expected: {
                  intentionalStopAt: parked.intentionalStopAt,
                  stopReason: parked.stopReason,
                },
                changes: { intentionalStopAt: null, stopReason: null },
              },
            ]);
          }
        }
        if (wake && taskForWake) {
          await applyTaskOwnerMutations(stateTx, taskForWake, wake.mutations);
          await lifecycleEffectArming.armLifecycleEffects(
            stateTx,
            {
              taskId: input.taskId,
              lifecycleEventId: changesLifecycle.event.id,
              originCycle: lifecycleState.cycle,
            },
            lifecycleEffectArming.preallocateEffectIntents(wake.effects),
          );
        }
        await armResultNotice(stateTx, { attemptId: input.attemptId });
        await recordTaskCardUpsert(stateTx, card);
        if (input.onQueued) {
          const queued = await insertPendingAgentInput(
            stateTx,
            {
              id: notificationId,
              taskId: input.taskId,
              targetAgentId: input.targetCoordinatorAgentId,
              payload: input.deliveryPayload ?? input.feedback.trim(),
              kind: "review_notice",
              refId: input.attemptId,
              notificationId,
            },
            { emit: { kind: "review_notice" } },
          );
          if (queued.event) memoryFeedbackEvents.push(queued.event);
          await input.onQueued(stateTx, notificationId);
        }
        committed = {
          reviewId,
          decision: "changes_requested",
          actionRevision: 1,
          replayed: false,
        };
      }),
  });
  const finalReview = committed as ResultReviewCommandResult | null;
  if (finalReview === null) throw new McpToolError("child is not in Result assessment");
  for (const row of [...cancelledPassEvents, ...memoryFeedbackEvents])
    await publishInsertedTaskEvent(db, row);
  return {
    reviewId: finalReview.reviewId,
    decision: finalReview.decision,
    actionRevision: finalReview.actionRevision,
    replayed: finalReview.replayed,
    delivery: delivered,
  };
}

async function validationAllowsAcceptance(
  tx: AppDb,
  attemptId: string,
  linked: Awaited<ReturnType<typeof latestLinkedValidation>>,
): Promise<void> {
  if (!(await loadFrozenResultValidationRequirement(tx, attemptId))) return;
  if (linked?.status !== "completed") {
    throw new McpToolError("this Result attempt requires a completed linked validation");
  }
}

/** The stopped child and frozen branch remain the publication owner until settlement. */
export async function assertGoalChildBranchFence(
  tx: AppDb | Tx,
  input: { taskId: string; attemptId: string; evidence: GoalAcceptanceEvidence },
): Promise<void> {
  const evidence = input.evidence;
  const [frozen] = await tx
    .select({
      id: resultItems.id,
      branch: resultItems.snapshotBranch,
    })
    .from(resultItems)
    .where(
      and(
        eq(resultItems.attemptId, input.attemptId),
        eq(resultItems.registeredType, "goal_child_snapshot"),
        eq(resultItems.role, "primary"),
        eq(resultItems.snapshotSourceTaskId, input.taskId),
        sql`${resultItems.snapshotBranch} IS NOT NULL`,
        sql`${resultItems.snapshotHeadSha} IS NOT NULL`,
      ),
    )
    .limit(1);
  const [childCoordinator] = await tx
    .select({
      id: agents.id,
      executionGeneration: agents.executionGeneration,
      branchName: agents.branchName,
      state: agents.state,
      freezeToken: agents.goalAcceptanceFreezeToken,
      freezeConfirmedAt: agents.goalAcceptanceFreezeStopConfirmedAt,
    })
    .from(agents)
    .where(
      and(
        eq(agents.id, evidence.branchFence.coordinatorAgentId),
        eq(agents.taskId, input.taskId),
        eq(agents.wireName, "coordinator"),
      ),
    )
    .for("update")
    .limit(1);
  const [branchFence] = await tx
    .select()
    .from(goalChildBranchHeads)
    .where(eq(goalChildBranchHeads.taskId, input.taskId))
    .for("update")
    .limit(1);
  if (
    !frozen?.branch ||
    !childCoordinator ||
    branchFence?.taskId !== evidence.branchFence.taskId ||
    branchFence.coordinatorAgentId !== evidence.branchFence.coordinatorAgentId ||
    branchFence.executionGeneration !== evidence.branchFence.executionGeneration ||
    branchFence.branch !== evidence.branchFence.branch ||
    branchFence.headSha !== evidence.branchFence.headSha ||
    branchFence.revision !== evidence.branchFence.revision ||
    branchFence.headSha !== evidence.acceptedHeadSha ||
    frozen.branch !== branchFence.branch ||
    childCoordinator.executionGeneration !== branchFence.executionGeneration ||
    childCoordinator.branchName !== branchFence.branch ||
    childCoordinator.state !== "unknown" ||
    childCoordinator.freezeToken !== evidence.branchFence.freezeToken ||
    childCoordinator.freezeConfirmedAt === null
  )
    throw new McpToolError("goal-child branch head advanced before Result acceptance");
}

export const ACCEPT_AND_CLOSE_CHECKPOINT_ONLY_MESSAGE =
  "Accept and close applies only to a conversation checkpoint Result.";

export interface AcceptResultAttemptInput {
  taskId: string;
  resultId: string;
  attemptId: string;
  actor: ReviewActor;
  decision: "accept";
  commandId: string;
  expectedRevision?: number;
  expectedCycle?: number;
  parentAcceptance?: CollabParentAcceptance;
  goalAcceptance?: GoalAcceptanceEvidence;
  memberMergeEvidence?: MemberMergeEvidence;
  memberMergeClaim?: { commandRowId: string; claimToken: string };
  /** Exact immutable publication selection, persisted in the review and command hash. */
  documentPublication?: ResultDocumentPublicationRef;
  /**
   * A member's Accept and close on a conversation checkpoint: the acceptance
   * closes the task on this Result instead of resuming the conversation.
   */
  closeTask?: true;
}

/** A destination is offered only for an authenticated member with a supported registered choice. */
export async function documentPublicationEligible(
  db: AppDb | Tx,
  input: { taskId: string; attemptId: string; actorUserId?: string; sourceChannelId?: string },
): Promise<boolean> {
  if (!input.actorUserId) return false;
  for (const provider of listResultDocumentPublicationProviders()) {
    if ((await provider.readOptions(db, { ...input, actorUserId: input.actorUserId })).length)
      return true;
  }
  return false;
}

/**
 * Whether any member could publish the attempt's documents: the shared Slack
 * card offers Publish on it, and the press checks the member's destinations.
 */
export async function documentPublicationPossible(
  db: AppDb | Tx,
  input: { taskId: string; attemptId: string },
): Promise<boolean> {
  for (const provider of listResultDocumentPublicationProviders()) {
    if (await provider.documentsPublishable(db, input)) return true;
  }
  return false;
}

function validateAcceptResultAttemptInput(input: AcceptResultAttemptInput): void {
  if (
    "publishToCanvas" in input ||
    (input.documentPublication !== undefined &&
      !resultDocumentPublicationRefSchema.safeParse(input.documentPublication).success)
  )
    throw new McpToolError("invalid Result document publication reference");
  if (!resultAcceptanceWireSchema.shape.decision.safeParse(input.decision).success)
    throw new McpToolError("Expected an accept decision");
  if (
    input.documentPublication !== undefined &&
    (input.actor.kind !== "user" || input.goalAcceptance !== undefined)
  ) {
    throw new McpToolError("only a member's accept can publish documents");
  }
  if (
    input.closeTask !== undefined &&
    (input.actor.kind !== "user" ||
      input.goalAcceptance !== undefined ||
      input.parentAcceptance !== undefined ||
      input.memberMergeEvidence !== undefined)
  ) {
    throw new McpToolError("Accept and close is a member's plain accept");
  }
  if (
    input.memberMergeEvidence !== undefined &&
    (input.actor.kind !== "user" || input.memberMergeClaim === undefined)
  ) {
    throw new McpToolError("member merge evidence requires the exact durable member claim");
  }
  if (input.memberMergeEvidence === undefined && input.memberMergeClaim !== undefined) {
    throw new McpToolError("member merge claim requires provider merge evidence");
  }
  if (
    input.actor.kind === "agent" &&
    input.goalAcceptance === undefined &&
    input.parentAcceptance === undefined
  ) {
    throw new McpToolError("agent Result acceptance requires goal-child authority");
  }
}

function acceptanceAuthority(input: AcceptResultAttemptInput): ResultAcceptanceAuthority {
  if (input.parentAcceptance) return "collab_parent";
  if (input.goalAcceptance !== undefined) return "goal_child";
  if (input.memberMergeEvidence !== undefined) return "member_merge";
  if (input.actor.kind === "system") return "automatic";
  return "ordinary_member";
}

async function assertCurrentProjectMember(
  tx: AppDb,
  projectId: string,
  userId: string,
): Promise<void> {
  const [membership] = await tx
    .select({ id: members.id })
    .from(projects)
    .innerJoin(
      members,
      and(eq(members.organizationId, projects.accountId), eq(members.userId, userId)),
    )
    .where(eq(projects.id, projectId))
    // Only the member row: callers hold task rows already, and the project
    // row comes before tasks.
    .for("share", { of: members })
    .limit(1);
  if (!membership) throw new McpToolError("project membership is no longer active");
}

/** The frozen type of the attempt's first primary item; it selects the acceptance class. */
async function loadPrimaryItemType(db: AppDb, attemptId: string): Promise<string | null> {
  const [primaryItem] = await db
    .select({ type: resultItems.registeredType })
    .from(resultItems)
    .where(and(eq(resultItems.attemptId, attemptId), eq(resultItems.role, "primary")))
    .orderBy(resultItems.position)
    .limit(1);
  return primaryItem?.type ?? null;
}

export async function acceptResultAttemptInTransaction(
  rawTx: Tx,
  input: AcceptResultAttemptInput,
  options: AcceptResultAttemptTransactionOptions = {},
): Promise<ResultAcceptanceTransactionResult> {
  return withResultNoticeBatch(rawTx, () =>
    acceptResultAttemptInTransactionBody(rawTx, input, options),
  );
}

async function acceptResultAttemptInTransactionBody(
  rawTx: Tx,
  input: AcceptResultAttemptInput,
  options: AcceptResultAttemptTransactionOptions = {},
): Promise<ResultAcceptanceTransactionResult> {
  validateAcceptResultAttemptInput(input);
  let collabParentEntry: Awaited<ReturnType<typeof authorizeCollabParentAcceptance>> | undefined;
  if (input.parentAcceptance) {
    if (
      input.goalAcceptance ||
      input.actor.kind !== "agent" ||
      input.actor.id !== input.parentAcceptance.actorAgentId
    )
      throw new McpToolError("collab parent acceptance actor conflicts");
    await prelockCollabParentReview(
      rawTx,
      { ...input, parentAcceptance: input.parentAcceptance },
      "accept",
    );
    collabParentEntry = await authorizeCollabParentAcceptance(
      rawTx,
      input.taskId,
      input.parentAcceptance,
    );
  }
  // A member or the goalie decides over validation: their accept cancels a
  // running round and settles every finding. Automatic acceptance keeps the gates.
  const ownerAcceptance =
    input.actor.kind === "user" ||
    input.goalAcceptance !== undefined ||
    input.parentAcceptance !== undefined;
  const ingressRequestHash = input.goalAcceptance?.ingressRequestHash;
  if (ingressRequestHash !== undefined && !/^[0-9a-f]{64}$/.test(ingressRequestHash)) {
    throw new McpToolError("goal Result review request hash is invalid");
  }
  const requestHash =
    options.acceptanceRequestHash ?? ingressRequestHash ?? reviewRequestHash(input);
  if (!/^[0-9a-f]{64}$/.test(requestHash)) {
    throw new McpToolError("Result review request hash is invalid");
  }
  const commandIdentity = reviewCommandIdentity({
    ...input,
    projectId: undefined,
    expectedRevision: input.goalAcceptance === undefined ? input.expectedRevision : undefined,
    expectedCycle: input.goalAcceptance === undefined ? input.expectedCycle : undefined,
    owningGoalTaskId: input.goalAcceptance?.goalTaskId,
    mergeSha: input.goalAcceptance?.mergeSha ?? input.memberMergeEvidence?.mergeSha,
    requestHash,
  });
  // eslint-disable-next-line @typescript-eslint/no-restricted-types -- Drizzle transactions intentionally omit only the root handle marker.
  const tx = rawTx as unknown as AppDb;
  const stateTx = rawTx;
  let memberMergePublicationId: string | null = null;
  const historical = await heldOrLoadReviewCommand(tx, commandIdentity, options.heldReviewCommand);
  const completed = historical ? replayFromReview(historical) : null;
  if (completed) return completed;
  const publicationAdmission =
    input.documentPublication && input.actor.kind === "user"
      ? {
          taskId: input.taskId,
          resultId: input.resultId,
          attemptId: input.attemptId,
          actorUserId: input.actor.id,
          commandId: input.commandId,
          publication: input.documentPublication,
        }
      : undefined;
  const publication = publicationAdmission
    ? await prepareResultPublicationAuthority(rawTx, publicationAdmission)
    : null;
  let continuationEffect: typeof taskEffects.$inferSelect | undefined;
  if (publication?.phase === "consumed_resume") {
    if (historical?.state !== "pending")
      throw new McpToolError("publication has no durable pending review");
    const application = await findActiveResultDocumentApplication(rawTx, input);
    const payload = (application?.payload ?? null) as JsonValue;
    const frozen = isJsonObject(payload)
      ? resultAcceptanceWireSchema.safeParse(payload.acceptance ?? null)
      : null;
    if (
      !application ||
      !isJsonObject(payload) ||
      payload.acceptanceRequestHash !== requestHash ||
      !frozen?.success ||
      frozen.data.commandId !== input.commandId ||
      frozen.data.taskId !== input.taskId ||
      frozen.data.resultId !== input.resultId ||
      frozen.data.attemptId !== input.attemptId ||
      frozen.data.actor.kind !== "user" ||
      frozen.data.actor.id !== publication.admission.actorUserId ||
      !sameResultDocumentPublication(frozen.data.documentPublication, input.documentPublication)
    )
      throw new McpToolError("publication continuation conflicts with its durable effect");
    if (!options.continuation)
      return { kind: "document_application_pending", effectId: application.id };
    [continuationEffect] = await rawTx
      .select()
      .from(taskEffects)
      .where(eq(taskEffects.id, application.id));
    if (
      !continuationEffect ||
      options.continuation.effectId !== application.id ||
      continuationEffect.state !== "leased" ||
      continuationEffect.leaseToken !== options.continuation.leaseToken ||
      !continuationEffect.leaseExpiresAt ||
      continuationEffect.leaseExpiresAt <= (await taskStateDbNow(rawTx)) ||
      !options.beforeWrite
    )
      throw new ResultAcceptanceLeaseLostError();
  }
  const prelockIdentity = {
    ...input,
    decision: "accept" as const,
    publicationAdmission,
    actorUserId: input.actor.kind === "user" ? input.actor.id : undefined,
  };
  if (
    (input.actor.kind === "user" || input.parentAcceptance !== undefined) &&
    input.goalAcceptance === undefined &&
    (input.memberMergeEvidence === undefined || publicationAdmission !== undefined) &&
    !resultReviewTransactionPrelocks(rawTx, prelockIdentity)
  )
    await prelockResultReviewTransaction(
      rawTx,
      await prepareResultReviewTransaction(rawTx, prelockIdentity),
    );
  const reviewPrelocks =
    (input.actor.kind === "user" || input.parentAcceptance !== undefined) &&
    input.goalAcceptance === undefined &&
    (input.memberMergeEvidence === undefined || publicationAdmission !== undefined)
      ? resultReviewTransactionPrelocks(rawTx, prelockIdentity)
      : undefined;
  const cancellationRequest = reviewPrelocks
    ? reviewPrelocks.prepared.cancellationRequest
    : await readCurrentResultValidationCancellationRequest(rawTx, {
        taskId: input.taskId,
        reason: RESULT_ACCEPTED_VALIDATION_CANCEL_REASON,
        ...(ownerAcceptance ? { findingClosedReason: "accepted" as const } : {}),
      });
  const lockedGoalParent =
    input.goalAcceptance === undefined || input.actor.kind !== "agent"
      ? null
      : (
          await acquireGoalChildEntry(
            rawTx,
            input.taskId,
            input.goalAcceptance.goalTaskId,
            input.actor.id,
          )
        )?.locked;
  const cancellationPrelock = reviewPrelocks
    ? reviewPrelocks.cancellationPrelock
    : cancellationRequest
      ? await prelockValidationCancellationOwners(rawTx, cancellationRequest)
      : null;
  const [lockedTask] = await tx
    .select()
    .from(tasks)
    .where(eq(tasks.id, input.taskId))
    .for(TASK_ROW_LOCK)
    .limit(1);
  if (!lockedTask) throw new McpToolError("task not found");
  if (input.goalAcceptance !== undefined && input.actor.kind === "agent") {
    if (lockedTask.parentTaskId !== input.goalAcceptance.goalTaskId)
      throw new McpToolError("child parent relation changed");
    assertGoalChildEntry(rawTx, input.taskId, lockedTask.parentTaskId);
  }
  if (reviewPrelocks) await assertResultReviewTransactionPrelocksCurrent(rawTx, reviewPrelocks);
  await assertNoLiveReplacementForAttempt(tx, input.attemptId);
  if (input.actor.kind === "user") {
    if (publication) {
      const held = reviewPrelocks?.prepared.publicationPreparation;
      if (!held) throw new McpToolError("publication review prefix is missing");
      assertResultPublicationAuthorityHeld(rawTx, held);
    } else await assertCurrentProjectMember(tx, lockedTask.projectId, input.actor.id);
    if (input.memberMergeClaim) {
      const memberMergeEvidence = input.memberMergeEvidence;
      if (!memberMergeEvidence) {
        throw new McpToolError("member merge claim requires provider merge evidence");
      }
      const [memberMerge] = await tx
        .select()
        .from(resultMemberMergeCommands)
        .where(eq(resultMemberMergeCommands.id, input.memberMergeClaim.commandRowId))
        .for("update")
        .limit(1);
      const memberMergeNow = await taskStateDbNow(stateTx);
      if (
        memberMerge?.state !== "pending" ||
        memberMerge.providerMutationState !== "dispatched" ||
        memberMerge.claimToken !== input.memberMergeClaim.claimToken ||
        !memberMerge.claimExpiresAt ||
        memberMerge.claimExpiresAt <= memberMergeNow ||
        memberMerge.projectId !== lockedTask.projectId ||
        memberMerge.taskId !== input.taskId ||
        memberMerge.resultId !== input.resultId ||
        memberMerge.attemptId !== input.attemptId ||
        memberMerge.resultPublicationId === null ||
        memberMerge.actorUserId !== input.actor.id ||
        memberMerge.commandId !== input.commandId ||
        memberMerge.cycle !== input.expectedCycle ||
        memberMerge.prNumber !== memberMergeEvidence.prNumber ||
        memberMerge.branch !== memberMergeEvidence.branch ||
        memberMerge.submittedHeadSha !== memberMergeEvidence.submittedHeadSha
      ) {
        throw new McpToolError("member merge claim does not match the exact Result action");
      }
      memberMergePublicationId = memberMerge.resultPublicationId;
    }
  }
  const applicationOwner = await findActiveResultDocumentApplication(tx, input);
  if (!historical && !options.continuation && applicationOwner) {
    const recovering = await requestResultDocumentApplicationRecovery(rawTx, {
      taskId: input.taskId,
      resultId: input.resultId,
      attemptId: input.attemptId,
      ...(input.actor.kind === "user" ? { actorUserId: input.actor.id } : {}),
    });
    if (recovering)
      return { kind: "document_application_pending", effectId: recovering.id, recovering: true };
  }
  // Every gate below reads these frozen rows: acceptance class, document
  // sources, and the frozen-input locks and change check.
  const frozenItems = await resultInvalidation.loadFrozenResultItems(rawTx, input.attemptId);
  const primaryItems = frozenItems.filter((item) => item.role === "primary");
  const primaryType = primaryItems[0]?.registeredType ?? null;
  const postmergeRepair = await loadPostmergeResultDocumentRepairForReceipt(tx, {
    taskId: input.taskId,
    receipt: primaryItems.find((item) => item.registeredType === "repository_snapshot")
      ?.snapshotProviderReceipt,
  });
  const repairSatisfaction = postmergeRepair?.repositoryMerge;
  const acceptanceClass = classifyResultAcceptance(lockedTask, primaryType, {
    postmergeRepair: repairSatisfaction !== undefined,
    emptyRepository: isEmptyRepositoryReceipt(
      primaryItems.find((item) => item.registeredType === "repository_snapshot")
        ?.snapshotProviderReceipt,
    ),
  });
  if (
    !resultAcceptanceAllows(acceptanceClass, acceptanceAuthority(input), {
      task: lockedTask,
      primaryType,
    })
  ) {
    throw new McpToolError("this Result acceptance must use its designated lifecycle authority");
  }
  // A plain member Accept of a Result that owes a pull request waits for that
  // pull request, so accepting never closes the task unpublished. Only a fresh
  // admission is gated: a committed or pending review, and the document
  // application finalizer, continue what was already admitted. Documents that
  // wait on the merge keep their own refusal below.
  if (
    !historical &&
    !options.continuation &&
    acceptanceAuthority(input) === "ordinary_member" &&
    resultRequiresPublication(lockedTask, acceptanceClass) &&
    !(await resultAcceptRequiresRepositoryMerge(rawTx, {
      taskId: input.taskId,
      attemptId: input.attemptId,
    }))
  ) {
    const block = await resultAcceptBlock(rawTx, {
      taskId: input.taskId,
      attemptId: input.attemptId,
    });
    if (block !== null) throw new McpToolError(RESULT_ACCEPT_BLOCK_MESSAGES[block]);
  }
  const claimed = await claimReviewCommand(
    tx,
    { ...commandIdentity, projectId: lockedTask.projectId },
    options.heldReviewCommand && { review: historical },
  );
  if (claimed.replay) {
    if (options.beforeWrite && (await options.beforeWrite()) === "lost_lease") {
      throw new ResultAcceptanceLeaseLostError();
    }
    return claimed.replay;
  }
  await assertActiveResultDocumentApplicationOwnedBy(
    tx,
    {
      taskId: input.taskId,
      attemptId: input.attemptId,
      commandId: input.commandId,
      requestHash,
    },
    applicationOwner,
  );
  if (input.actor.kind === "user") {
    await assertGoalMemberCompletionAllowed(tx, lockedTask, input.attemptId);
  }
  const row = await loadLockedAttempt(tx, input);
  const [state] = await tx
    .select()
    .from(taskStates)
    .where(eq(taskStates.taskId, input.taskId))
    .for("update")
    .limit(1);
  if (!state) throw new McpToolError("task state not found");
  const lockedTaskPrefix = lifecycleTaskPrefixFromLockedRows(rawTx, lockedTask, state);
  const reviewOwnerId = await readDeliverableReviewOwnerId(tx, input.taskId, state.cycle);
  if (
    input.memberMergeEvidence !== undefined &&
    (state.lifecycleVersion !== input.expectedRevision || state.cycle !== input.expectedCycle)
  ) {
    throw new McpToolError("rendered task state is stale");
  }
  if (
    reviewOwnerId !== input.attemptId ||
    state.phase !== "assess" ||
    !(await assessModeAdmitsResultDecision(tx, input.taskId, state.assessMode))
  ) {
    throw new McpToolError("Result assessment owner is stale");
  }
  const conversationCheckpoint =
    lockedTask.executionPolicy.retention === "conversation" &&
    lockedTask.executionPolicy.resultRequirement === "optional";
  let closeTask = input.closeTask === true;
  if (closeTask) {
    if (!conversationCheckpoint || lockedTask.kind === "goal" || lockedTask.goalTaskId !== null)
      throw new McpToolError(ACCEPT_AND_CLOSE_CHECKPOINT_ONLY_MESSAGE);
    // The same gate member Close applies: a collaboration closes only once its
    // children are finished and its created tasks triaged. Admission refuses
    // while a blocker exists. A continuation runs after its documents were
    // applied, so a blocker that appeared since admission settles the
    // acceptance as a checkpoint and leaves the task open for a later Close.
    if (lockedTask.kind === "collab") {
      const blockers = await loadGoalCompletionBlockers(rawTx, lockedTask.projectId, lockedTask.id);
      if (blockers.length && !options.continuation)
        throw new McpToolError(collabCloseBlockedMessage(blockers));
      if (blockers.length) closeTask = false;
    }
  }
  if (row.attempt.coordinatorAgentId !== null) {
    const safetyBlocker = await resultAssessmentSafetyBlocker(tx, {
      taskId: input.taskId,
      coordinatorAgentId: row.attempt.coordinatorAgentId,
      attemptId: input.attemptId,
    });
    // A member's decision stands on its own. The coordinator still owes its
    // review dream, and its closure teardown waits for that dream to finish.
    const memberClosesBeforeDream =
      safetyBlocker === "coordinator_dream_pending" && input.actor.kind === "user";
    if (safetyBlocker !== null && !memberClosesBeforeDream) {
      throw resultAcceptanceSafetyRefusal(safetyBlocker, {
        taskId: input.taskId,
        attemptId: input.attemptId,
      });
    }
  }
  if (input.goalAcceptance !== undefined) {
    const evidence = input.goalAcceptance;
    const [parentState] = await rawTx
      .select({ phase: taskStates.phase })
      .from(taskStates)
      .where(eq(taskStates.taskId, evidence.goalTaskId));
    if (!parentState || parentState.phase === "closed")
      throw new McpToolError("goal-child parent is closed");
    if (options.continuation) {
      const deferredApplication = options.continuation;
      const lease = await effectLease.lockActiveEffectLeaseForCommit(rawTx, {
        id: deferredApplication.effectId,
        leaseToken: deferredApplication.leaseToken,
      });
      if (lease.outcome !== "applied") throw new ResultAcceptanceLeaseLostError();
    }
    if (
      input.actor.kind !== "agent" ||
      lockedTask.goalTaskId !== evidence.goalTaskId ||
      lockedTask.relatedTaskId !== evidence.goalTaskId
    ) {
      throw new McpToolError("goal-child Result review authority is stale");
    }
    const goalie = lockedGoalParent?.goalie;
    if (
      !goalie ||
      goalie.taskId !== evidence.goalTaskId ||
      goalie.wireName !== "coordinator" ||
      (!options.continuation &&
        (goalie.executionGeneration !== evidence.goalieProcess.executionGeneration ||
          goalie.turnIncarnationId !== evidence.goalieProcess.spawnIncarnationId ||
          !LIVE_AGENT_STATES.includes(goalie.state as never)))
    )
      throw new McpToolError("goal-child Result review authority is stale");
    await assertGoalChildMemberApproval(tx, lockedTask, input.attemptId);
    await assertGoalChildBranchFence(tx, {
      taskId: input.taskId,
      attemptId: input.attemptId,
      evidence,
    });
  }

  if (input.memberMergeEvidence !== undefined) {
    const evidence = input.memberMergeEvidence;
    const [frozen] = await tx
      .select({
        prNumber: resultAttemptPublications.providerPullRequestNumber,
        branch: resultAttemptPublications.headBranch,
        headSha: resultAttemptPublications.submittedHeadSha,
        itemBranch: resultItems.snapshotBranch,
        itemHeadSha: resultItems.snapshotHeadSha,
      })
      .from(resultAttemptPublications)
      .innerJoin(resultItems, eq(resultItems.id, resultAttemptPublications.primaryItemId))
      .where(
        and(
          eq(resultAttemptPublications.id, memberMergePublicationId ?? ""),
          eq(resultAttemptPublications.attemptId, input.attemptId),
          eq(resultItems.registeredType, "repository_snapshot"),
          eq(resultItems.role, "primary"),
        ),
      )
      .limit(1);
    if (
      !frozen ||
      frozen.prNumber !== evidence.prNumber ||
      frozen.branch !== evidence.branch ||
      frozen.headSha !== evidence.submittedHeadSha ||
      frozen.itemBranch !== evidence.branch ||
      frozen.itemHeadSha !== evidence.submittedHeadSha
    ) {
      throw new McpToolError("member merge evidence does not match the frozen Result");
    }
  }
  if (!ownerAcceptance) {
    const linked = await latestLinkedValidation(tx, input.attemptId);
    if (linked?.roundId) {
      const gate = await validationTargetGateState(tx, {
        taskId: input.taskId,
        roundId: linked.roundId,
        target: { targetKind: "result", attemptId: input.attemptId },
      });
      if (gate.refusalCode !== null) throw new McpToolError(gate.refusalCode);
    } else {
      await assertNoPendingFindingDecisions(tx, input.taskId);
    }
    await validationAllowsAcceptance(tx, input.attemptId, linked);
  }
  const acceptanceCause =
    input.actor.kind === "system"
      ? "automatic_acceptance"
      : input.actor.kind === "user"
        ? "member_acceptance"
        : input.parentAcceptance
          ? "parent_acceptance"
          : "goalie_acceptance";
  assertDocumentSourcesAvailable(primaryItems, {
    taskId: input.taskId,
    attemptId: input.attemptId,
  });
  if (publication) {
    const held = reviewPrelocks?.prepared.publicationPreparation;
    if (!held) throw new McpToolError("publication review prefix is missing");
    assertResultPublicationAuthorityHeld(rawTx, held);
    await getResultDocumentPublicationProvider(
      publication.admission.publication.provider,
    ).authorizeAndConsume(
      rawTx,
      {
        ...publication.admission,
        fingerprint: publication.fingerprint,
      },
      { deferBaseCheckToResultGate: true },
    );
  }
  await assertFrozenInputsUnchanged(rawTx, row.attempt, frozenItems, options.frozenInputExclusions);
  // An owner decision cancels validation and settles findings before the
  // document handoff, so a deferred acceptance leaves no live round behind.
  // The task-state row is held FOR UPDATE since the owner check above, and
  // nothing in this transaction wrote it since.
  const lifecycleState = state;
  let cancellationPredecessor = lifecycleState.lastLifecycleEventId;
  const validationCancellation =
    cancellationRequest && cancellationPrelock
      ? await discoverAndLockValidationCancellation(rawTx, cancellationRequest, cancellationPrelock)
      : null;
  if (validationCancellation) {
    const cancelledLifecycle = await appendAndProjectTaskLifecycle(rawTx, {
      lockedTaskPrefix,
      taskId: input.taskId,
      dedupeKey: `result-validation-cancel:${validationCancellation.round.id}:${input.commandId}`,
      previousLifecycleEventId: cancellationPredecessor,
      source: input.actor.kind === "user" ? "user" : "agent",
      payload: {
        type: "ResultValidationCancelled",
        cycle: lifecycleState.cycle,
        roundId: validationCancellation.round.id,
        owner: { kind: "result", resultId: input.resultId, attemptId: input.attemptId },
      },
      lockOwners: async (ownerTx) => ({
        ...(await readLifecycleOwnerIds(ownerTx, input.taskId, lifecycleState.cycle)),
        currentResultId: input.resultId,
        currentResultAttemptId: input.attemptId,
        activeResultValidationRoundId: validationCancellation.round.id,
      }),
      onApplied: async (ownerTx) => {
        await applyLockedValidationCancellation(ownerTx, validationCancellation);
        return { value: undefined, taskViewsChanged: true };
      },
    });
    if (!cancelledLifecycle.applied) {
      throw new McpToolError("linked Result validation is no longer active");
    }
    cancellationPredecessor = cancelledLifecycle.event.id;
  }
  if (validationCancellation) {
    options.validationCancelledEvents?.push(
      ...(await insertValidationCancelledEvents(rawTx, validationCancellation)),
    );
  }
  if (ownerAcceptance) {
    await settleFindingsOnOwnerAcceptance(rawTx, {
      taskId: input.taskId,
      attemptId: input.attemptId,
    });
  }
  const documentApplication = await applyResultDocumentProposalsInTransaction(
    rawTx,
    {
      taskId: input.taskId,
      resultId: input.resultId,
      attemptId: input.attemptId,
      decidedByUserId: input.actor.kind === "user" ? input.actor.id : null,
      eventSource:
        input.actor.kind === "user" ? "user" : input.actor.kind === "agent" ? "agent" : "system",
      eventAgentId: input.actor.kind === "agent" ? input.actor.id : null,
    },
    {
      providerConfirmations: options.providerDocumentConfirmations,
      documentDestination: options.documentDestination,
      goalDocumentManifest: options.goalDocumentManifest,
      goalDocumentActor: options.goalDocumentActor,
      repositoryMergeSatisfied: repairSatisfaction !== undefined,
      moveToLibrary: await isSlackTask(tx, input.taskId),
    },
  );
  if (documentApplication.kind === "handoff_required") {
    if (
      documentApplication.handoff.repositoryMergeRequired &&
      documentApplication.handoff.proposalIds.length > 0 &&
      repairSatisfaction === undefined
    ) {
      throw new McpToolError(RESULT_DOCUMENTS_REQUIRE_REPOSITORY_MERGE_MESSAGE);
    }
    const providerApplication = providerDocumentApplication;
    const effect = await providerApplication.prepareProviderResultDocumentApplicationInTransaction(
      rawTx,
      {
        projectId: lockedTask.projectId,
        taskId: input.taskId,
        resultId: input.resultId,
        attemptId: input.attemptId,
        eventSource:
          input.actor.kind === "user" ? "user" : input.actor.kind === "agent" ? "agent" : "system",
        eventAgentId: input.actor.kind === "agent" ? input.actor.id : null,
        acceptance: input,
        acceptanceRequestHash: requestHash,
        ...(repairSatisfaction ? { repositoryMerge: repairSatisfaction } : {}),
      },
    );
    if (input.actor.kind === "user") {
      const userId = input.actor.id;
      await productionTaskEntityMutationBoundary(tx).mutateInTransaction(
        rawTx,
        input.taskId,
        async (ownerTx) => {
          await recordHumanTaskAction(ownerTx, { taskId: input.taskId, userId, task: lockedTask });
          return { value: undefined, sources: [] };
        },
      );
    }
    if (input.actor.kind === "user" && input.memberMergeEvidence === undefined) {
      await appendUserResultDecision(rawTx, input.taskId, {
        userId: input.actor.id,
        commandId: input.commandId,
        resultId: input.resultId,
        attemptId: input.attemptId,
        decision: "accepted",
      });
    }
    return { kind: "document_application_pending", effectId: effect.id };
  }
  if (documentApplication.kind === "applied" && input.documentPublication !== undefined) {
    await getResultDocumentPublicationProvider(input.documentPublication.provider).armApplied(
      rawTx,
      {
        taskId: input.taskId,
        attemptId: input.attemptId,
        publication: input.documentPublication,
        revisions: documentApplication.revisions.map((revision) => ({
          documentId: revision.documentId,
          documentProjectId: revision.projectId,
          revisionId: revision.revisionId,
        })),
      },
    );
  }
  const submittedProviderObservation = alias(
    documentObservations,
    "submitted_result_provider_observation",
  );
  const [acceptedProviderEvidence] = await tx
    .select({
      itemId: resultItems.id,
      observationId: documentObservations.id,
    })
    .from(resultItems)
    .innerJoin(
      submittedProviderObservation,
      and(
        eq(submittedProviderObservation.documentId, resultItems.documentId),
        eq(submittedProviderObservation.id, resultItems.providerObservationId),
      ),
    )
    .innerJoin(
      documentBindings,
      and(
        eq(documentBindings.projectId, submittedProviderObservation.projectId),
        eq(documentBindings.id, submittedProviderObservation.bindingId),
        eq(documentBindings.documentId, submittedProviderObservation.documentId),
        eq(documentBindings.state, "live"),
      ),
    )
    .innerJoin(
      documentObservations,
      and(
        eq(documentObservations.projectId, documentBindings.projectId),
        eq(documentObservations.bindingId, documentBindings.id),
        eq(documentObservations.documentId, documentBindings.documentId),
        eq(documentObservations.id, documentBindings.currentObservationId),
        eq(documentObservations.availability, "available"),
        sql`${documentObservations.verifiedCurrentAt} IS NOT NULL`,
      ),
    )
    .where(
      and(
        eq(resultItems.attemptId, input.attemptId),
        eq(resultItems.registeredType, "provider_observation"),
        eq(resultItems.role, "primary"),
      ),
    )
    .limit(1);
  const acceptedResult = await loadExternalResultForAttempt(
    tx,
    input.taskId,
    input.attemptId,
    frozenItems,
  );
  if (!acceptedResult) throw new McpToolError("Result attempt projection is missing");
  const reviewId = claimed.receipt.id;
  if (!ownerAcceptance) {
    await closeOrdinaryFindingsOnAcceptance(rawTx, {
      taskId: input.taskId,
      commandId: `${input.commandId}:close-findings`,
      target: { targetKind: "result", attemptId: input.attemptId },
    });
  }
  const acceptedLifecycle = await appendAndProjectTaskLifecycle(rawTx, {
    lockedTaskPrefix,
    taskId: input.taskId,
    dedupeKey: `result-accepted:${input.commandId}`,
    previousLifecycleEventId: LOCKED_TASK_LIFECYCLE_HEAD,
    source:
      input.actor.kind === "user" ? "user" : input.actor.kind === "agent" ? "agent" : "system",
    payload: {
      type: "ResultAccepted",
      cycle: lifecycleState.cycle,
      resultId: input.resultId,
      attemptId: input.attemptId,
      reviewId,
    },
    lockOwners: async (ownerTx) => ({
      ...(await readLifecycleOwnerIds(ownerTx, input.taskId, lifecycleState.cycle)),
      currentResultId: input.resultId,
      currentResultAttemptId: input.attemptId,
    }),
    onApplied: async (ownerTx) => {
      if (input.actor.kind === "user")
        await recordHumanTaskAction(ownerTx, {
          taskId: input.taskId,
          userId: input.actor.id,
          task: lockedTask,
        });
      return { value: undefined, taskViewsChanged: true };
    },
  });
  if (!acceptedLifecycle.applied) throw new McpToolError("Result acceptance owner is stale");
  if (options.beforeWrite && (await options.beforeWrite()) === "lost_lease") {
    throw new ResultAcceptanceLeaseLostError();
  }
  // Accept and close closes below, once the accepted Result and its bound
  // review are readable by the terminal hooks.
  if (conversationCheckpoint && !closeTask) {
    await resumeAcceptedConversationCheckpoint(rawTx, {
      task: lockedTask,
      cycle: lifecycleState.cycle,
      acceptanceEventId: acceptedLifecycle.event.id,
      dedupeKey: `result-accepted:${input.commandId}`,
    });
    const merge =
      input.memberMergeEvidence ??
      (repairSatisfaction
        ? {
            mergeSha: repairSatisfaction.mergeCommitSha,
            acceptedHeadSha: repairSatisfaction.terminalHeadSha,
          }
        : undefined);
    if (merge)
      await armConversationBranchRollover(rawTx, {
        task: lockedTask,
        cycle: lifecycleState.cycle,
        resultId: input.resultId,
        attemptId: input.attemptId,
        reviewId,
        acceptanceEventId: acceptedLifecycle.event.id,
        mergeSha: merge.mergeSha,
        acceptedHeadSha: merge.acceptedHeadSha,
      });
  } else if (!closeTask) {
    const terminalCause = input.actor.kind === "user" ? "user" : "agent";
    const terminal = await claimTaskCloseTransition(rawTx, input.taskId, {
      status: "completed",
      cause: terminalCause,
      commandId: `${input.commandId}:close`,
      ingress: reviewIngress(input),
      actionOwner: { ownerKind: "result_attempt", ownerId: input.attemptId },
      eagerDevNotification: false,
      acceptedResult,
      heldTask: lockedTask,
      ...((lockedGoalParent?.prefix ?? collabParentEntry?.locked.prefix)
        ? {
            goalParentPrefix:
              lockedGoalParent?.prefix ?? collabParentEntry?.locked.prefix ?? undefined,
          }
        : {}),
    });
    if (!terminal) throw new McpToolError("task terminal state changed during Result acceptance");
  }
  const acceptedAttempts = await tx
    .update(resultAttempts)
    .set({ state: "accepted", updatedAt: new Date() })
    .where(and(eq(resultAttempts.id, input.attemptId), eq(resultAttempts.state, "submitted")))
    .returning({ id: resultAttempts.id });
  const acceptedResults = await tx
    .update(taskResults)
    .set({
      state: "accepted",
      acceptanceCause,
      acceptanceActorKind:
        input.actor.kind === "provider" || input.actor.kind === "system" ? null : input.actor.kind,
      acceptanceActorId:
        input.actor.kind === "provider" || input.actor.kind === "system"
          ? null
          : String(input.actor.id),
      acceptedAt: new Date(),
      updatedAt: new Date(),
    })
    .where(and(eq(taskResults.id, input.resultId), eq(taskResults.state, "open")))
    .returning({ id: taskResults.id });
  if (acceptedAttempts.length !== 1 || acceptedResults.length !== 1) {
    throw new McpToolError("Result acceptance lost its exact current attempt");
  }
  if (input.actor.kind === "user" && input.memberMergeEvidence === undefined) {
    await appendUserResultDecision(rawTx, input.taskId, {
      userId: input.actor.id,
      commandId: input.commandId,
      resultId: input.resultId,
      attemptId: input.attemptId,
      decision: "accepted",
    });
  }
  await bindReviewCommand(tx, claimed.receipt.id, {
    actionEventId: acceptedLifecycle.event.id,
    itemId: acceptedProviderEvidence?.itemId,
    providerObservationId: acceptedProviderEvidence?.observationId,
    acceptedHeadSha:
      input.goalAcceptance?.acceptedHeadSha ?? input.memberMergeEvidence?.acceptedHeadSha,
    goalMergeSha: input.goalAcceptance?.mergeSha ?? input.memberMergeEvidence?.mergeSha,
  });
  if (closeTask) {
    // The attempt, its Result and the review bound to `ResultAccepted` are
    // written above, so the terminal hooks resolve this Result as the winner
    // and send it as the Result channels' snapshot. The accepted attempt no
    // longer parks a review, so this is the member's task close, as Close does.
    const terminal = await claimTaskCloseTransition(rawTx, input.taskId, {
      status: "completed",
      cause: "user",
      commandId: `${input.commandId}:close`,
      ingress: reviewIngress(input),
      actionOwner: { ownerKind: "task", ownerId: null },
      eagerDevNotification: false,
      acceptedResult,
      heldTask: lockedTask,
      ...((lockedGoalParent?.prefix ?? collabParentEntry?.locked.prefix)
        ? {
            goalParentPrefix:
              lockedGoalParent?.prefix ?? collabParentEntry?.locked.prefix ?? undefined,
          }
        : {}),
      closingResult: {
        cycle: lifecycleState.cycle,
        resultId: input.resultId,
        attemptId: input.attemptId,
        reviewId,
      },
    });
    if (!terminal) throw new McpToolError("task terminal state changed during Result acceptance");
  }
  await armResultNotice(rawTx, { attemptId: input.attemptId });
  return {
    reviewId,
    decision: input.decision,
    actionRevision: commandIdentity.expectedRevision ?? 1,
    replayed: false,
  };
}

/**
 * The accepted task's goal, owner and proposal documents, read in the
 * acceptance transaction under its task lock; the owner seeds the commit's
 * publication group.
 */
async function readAcceptedPublicationFacts(
  tx: Tx,
  input: Pick<AcceptResultAttemptInput, "taskId" | "attemptId">,
): Promise<{ goalTaskId: string | null; documents: ResultDocumentApplicationRow[] }> {
  const [task] = await tx
    .select({
      goalTaskId: tasks.goalTaskId,
      projectId: tasks.projectId,
      accountId: projects.accountId,
    })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(eq(tasks.id, input.taskId))
    .limit(1);
  if (task) {
    seedTaskOwnerForPublication(tx, input.taskId, {
      projectId: task.projectId,
      accountId: task.accountId,
    });
  }
  return {
    goalTaskId: task?.goalTaskId ?? null,
    documents: await readResultDocumentApplicationRows(tx, input.attemptId),
  };
}

/** Caller owns the outer transaction, invalidation drain, and notification publication. */
export async function acceptResultAttemptWithPostcommitInTransaction(
  tx: Tx,
  input: AcceptResultAttemptInput,
  options: Pick<AcceptResultAttemptTransactionOptions, "heldReviewCommand"> = {},
): Promise<ResultReviewTransaction<ResultAcceptanceTransactionResult>> {
  const validationCancelledEvents: (typeof events.$inferSelect)[] = [];
  const outcome = await acceptResultAttemptInTransaction(tx, input, {
    ...options,
    validationCancelledEvents,
  });
  // A pending admission committed and armed the document apply effect, which
  // finishes the acceptance; the caller receives the effect id as its handle.
  const replayed = "kind" in outcome ? false : outcome.replayed;
  const pending = "kind" in outcome;
  // Commit-time facts, read under this transaction's task lock: the group's
  // publications reuse them instead of reading after COMMIT.
  const accepted =
    !pending && !replayed ? await readAcceptedPublicationFacts(tx, input) : undefined;
  const publishAcceptance = async (db: AppDb) => {
    if (pending || !replayed) {
      await publishCommittedTaskMutationWithoutPreImage(db, {
        taskId: input.taskId,
        signals: [{ tag: "taskChanged" }, { tag: "taskListChanged" }],
        slices: ["results"],
      });
    }
    for (const row of validationCancelledEvents) await publishInsertedTaskEvent(db, row);
    if (accepted) {
      await publishResultDocumentApplicationRows(db, accepted.documents);
      await publishValidationCancellationOwnerTasks(
        db,
        accepted.goalTaskId ? [accepted.goalTaskId] : [],
        [input.taskId],
      );
    }
  };
  // Inside a collected root commit the acceptance publishes in that commit's group.
  const collected = collectPostcommitPublication(
    tx,
    `task-entity:${input.taskId}:zz-publish:result-accept:${input.attemptId}`,
    publishAcceptance,
  );
  return {
    outcome,
    postcommit: [
      async (db) => {
        if (!collected) await publishAcceptance(db);
      },
    ],
  };
}

/** Call only after the accepting transaction rolls back (including capability execute). */
export async function recordResultReviewDocumentConflictAfterRollback(
  db: AppDb,
  error: ResultDocumentProposalConflictError,
  options: { repairOwner?: ResultAcceptRepairOwner } = {},
): Promise<void> {
  if (!(await recordResultDocumentProposalConflict(db, error))) return;
  const ownsSubmittedReview = async () => {
    const [owner] = await db
      .select({
        resultState: taskResults.state,
        attemptState: resultAttempts.state,
        currentAttemptId: taskResults.currentAttemptId,
      })
      .from(resultAttempts)
      .innerJoin(taskResults, eq(taskResults.id, resultAttempts.resultId))
      .where(
        and(
          eq(resultAttempts.id, error.conflict.attemptId),
          eq(resultAttempts.resultId, error.conflict.resultId),
          eq(resultAttempts.taskId, error.conflict.taskId),
        ),
      )
      .limit(1);
    return (
      owner?.resultState === "open" &&
      owner.attemptState === "submitted" &&
      owner.currentAttemptId === error.conflict.attemptId
    );
  };
  if (!(await ownsSubmittedReview())) return;
  try {
    await requestResultChangesAs(
      db,
      {
        taskId: error.conflict.taskId,
        resultId: error.conflict.resultId,
        attemptId: error.conflict.attemptId,
        actor: { kind: "system", ingress: "git_webhook" },
        feedback: error.conflict.goalTipProposalRef
          ? staleDocumentProposalBaseMessage({
              ref: error.conflict.proposalRef,
              goalTipProposalRef: error.conflict.goalTipProposalRef,
              nextStep: GOAL_TIP_RESUBMIT_NEXT_STEP,
            })
          : RESULT_DOCUMENT_BASE_CONFLICT_MESSAGE(error.conflict.documentRef),
        commandId: `result-document-base-conflict:${error.conflict.attemptId}:${error.conflict.proposalId}${error.conflict.goalTaskId ? `:${error.conflict.currentHeadProposalId ?? "global"}` : ""}`,
      },
      options,
    );
  } catch (failure) {
    // A concurrent exact-attempt decision may finish while this recovery waits
    // on its prefix locks. Recovery never addresses a replacement attempt.
    if (!(await ownsSubmittedReview())) return;
    throw failure;
  }
}

/** Global publication repair belongs to the goal, never the accepted child's conflict recorder. */
export async function recordGoalDocumentReviewConflictAfterRollback(
  db: AppDb,
  error: GoalDocumentPublicationConflictError,
  options: { repairOwner?: ResultAcceptRepairOwner } = {},
): Promise<void> {
  const refs = await describeGoalDocumentPublicationRepair(db, error);
  if (!refs) return;
  const input = error.conflict;
  const stillSubmitted = async () => {
    const [owner] = await db
      .select({
        attemptState: resultAttempts.state,
        resultState: taskResults.state,
        currentAttemptId: taskResults.currentAttemptId,
      })
      .from(resultAttempts)
      .innerJoin(taskResults, eq(taskResults.id, resultAttempts.resultId))
      .where(
        and(
          eq(resultAttempts.id, input.attemptId),
          eq(resultAttempts.taskId, input.taskId),
          eq(resultAttempts.resultId, input.resultId),
        ),
      )
      .limit(1);
    return (
      owner?.attemptState === "submitted" &&
      owner.resultState === "open" &&
      owner.currentAttemptId === input.attemptId
    );
  };
  if (!(await stillSubmitted())) return;
  try {
    await requestResultChangesAs(
      db,
      {
        taskId: input.taskId,
        resultId: input.resultId,
        attemptId: input.attemptId,
        actor: { kind: "system", ingress: "git_webhook" },
        feedback: refs.feedback,
        commandId: `goal-document-repair:${input.attemptId}:${input.entry.headId}:${String(input.entry.generation)}:${input.currentRevisionId ?? "unavailable"}`,
      },
      {
        ...options,
        beforeWrite: async (tx) => {
          if (!(await recordGoalDocumentPublicationRepairInTransaction(tx, error, refs)))
            throw error;
        },
      },
    );
  } catch (failure) {
    if (!(await stillSubmitted())) return;
    throw failure;
  }
}

/** A proposal conflict is recorded only after the accepting transaction rolls back. */
export async function withResultReviewDocumentConflictHandling<T>(
  db: AppDb,
  run: () => Promise<T>,
): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof GoalDocumentPublicationConflictError) {
      await recordGoalDocumentReviewConflictAfterRollback(db, error);
      throw new McpToolError(error.message);
    }
    if (!(error instanceof ResultDocumentProposalConflictError)) throw error;
    await recordResultReviewDocumentConflictAfterRollback(db, error);
    throw new McpToolError(error.message);
  }
}

export async function acceptResultAttempt(
  db: AppDb,
  input: AcceptResultAttemptInput,
  options: { beforeTaskLock?: (tx: Tx) => Promise<void> } = {},
): Promise<ResultAcceptanceTransactionResult> {
  validateAcceptResultAttemptInput(input);
  const committed = await withResultReviewDocumentConflictHandling(db, () =>
    retryResultReviewPreparation(() =>
      withResultInputInvalidationDrain(db, () =>
        withTerminalLeaseNotificationTransaction(db, async (tx) => {
          if (input.parentAcceptance)
            await prelockCollabParentReview(
              tx,
              { ...input, parentAcceptance: input.parentAcceptance },
              "accept",
            );
          await options.beforeTaskLock?.(tx);
          return acceptResultAttemptWithPostcommitInTransaction(tx, input);
        }),
      ),
    ),
  );
  await publishResultReviewPostcommit(db, committed.postcommit);
  if ("kind" in committed.outcome && committed.outcome.recovering)
    throw new CommandRecoveringError(RESULT_DOCUMENT_APPLICATION_IN_PROGRESS_MESSAGE);
  return committed.outcome;
}

export interface ServerOwnedCompletionContinuation {
  reviewId?: string;
  requestHash?: string;
  taskId: string;
  projectId: string;
  actorUserId: string;
  commandId: string;
  expectedRevision: number;
  expectedCycle: number;
  resultId: string;
  attemptId: string;
}
export async function finalizeServerOwnedMemberCompletionInTransaction(
  rawTx: Tx,
  input: ServerOwnedCompletionContinuation,
): Promise<ResultReviewCommandResult> {
  // eslint-disable-next-line @typescript-eslint/no-restricted-types -- nested engine APIs share the owner transaction.
  const tx = rawTx as unknown as AppDb;
  const { resultId, attemptId } = input;
  const [state] = await tx
    .select()
    .from(taskStates)
    .where(eq(taskStates.taskId, input.taskId))
    .for("update");
  const [result] = await tx.select().from(taskResults).where(eq(taskResults.id, resultId));
  const [attempt] = await tx.select().from(resultAttempts).where(eq(resultAttempts.id, attemptId));
  const [project] = await tx
    .select({ slug: projects.slug })
    .from(projects)
    .where(eq(projects.id, input.projectId));
  if (
    state?.phase !== "assess" ||
    state.cycle !== input.expectedCycle ||
    !result ||
    result.currentAttemptId !== attemptId ||
    result.state !== "open" ||
    !attempt ||
    attempt.state !== "submitted" ||
    attempt.coordinatorAgentId !== null ||
    !project
  )
    throw new McpToolError("server-owned completion owner is stale");
  if (await hasUnsettledHeads(rawTx, input.taskId))
    throw new McpToolError("server-owned completion has unsettled memories");
  const ownerSnapshot = {
    ...(await readLifecycleOwnerIds(tx, input.taskId, state.cycle)),
    currentResultId: resultId,
    currentResultAttemptId: attemptId,
    activeResultValidationRoundId: null,
  };
  const reviewId = input.reviewId ?? ulid();
  const requestHash =
    input.requestHash ??
    reviewRequestHash({
      taskId: input.taskId,
      resultId,
      attemptId,
      actor: { kind: "user", id: input.actorUserId },
      decision: "member_completion",
      commandId: input.commandId,
    });
  const storedResponse: StoredMemberCompletionResponse = {
    reviewId,
    decision: "member_completion",
    actionRevision: input.expectedRevision + 1,
  };
  const acceptedResult = projectExternalResult(
    {
      id: attemptId,
      resultId,
      attemptNumber: attempt.attemptNumber,
      summary: attempt.summary,
      resultNumber: result.number,
      projectSlug: project.slug,
    },
    [],
    {
      attemptId,
      state: "not_applicable",
      retryable: false,
      failure: null,
      designation: null,
    },
  );
  const acceptedLifecycle = await appendAndProjectTaskLifecycle(rawTx, {
    taskId: input.taskId,
    dedupeKey: `result-accepted:${input.commandId}`,
    previousLifecycleEventId: state.lastLifecycleEventId,
    source: "user",
    payload: {
      type: "ResultAccepted",
      cycle: state.cycle,
      resultId,
      attemptId,
      reviewId,
    },
    lockOwners: () => Promise.resolve(ownerSnapshot),
    onApplied: () => Promise.resolve({ value: undefined, taskViewsChanged: true }),
  });
  if (!acceptedLifecycle.applied) throw new McpToolError("member acceptance owner is stale");
  const terminal = await claimTaskCloseTransition(rawTx, input.taskId, {
    status: "completed",
    cause: "user",
    commandId: `${input.commandId}:close`,
    ingress: "browser",
    actionOwner: { ownerKind: "result_attempt", ownerId: attemptId },
    eagerDevNotification: false,
    acceptedResult,
  });
  if (!terminal) throw new McpToolError("task terminal state changed during member completion");
  const acceptedAttempts = await tx
    .update(resultAttempts)
    .set({ state: "accepted", updatedAt: new Date() })
    .where(and(eq(resultAttempts.id, attemptId), eq(resultAttempts.state, "submitted")))
    .returning({ id: resultAttempts.id });
  const acceptedResults = await tx
    .update(taskResults)
    .set({
      state: "accepted",
      acceptanceCause: "member_completion",
      acceptanceActorKind: "user",
      acceptanceActorId: input.actorUserId,
      acceptedAt: new Date(),
      updatedAt: new Date(),
    })
    .where(and(eq(taskResults.id, resultId), eq(taskResults.state, "open")))
    .returning({ id: taskResults.id });
  if (acceptedAttempts.length !== 1 || acceptedResults.length !== 1) {
    throw new McpToolError("member completion lost its server-owned Result");
  }
  const [closedState] = await tx
    .select({ lastLifecycleEventId: taskStates.lastLifecycleEventId })
    .from(taskStates)
    .where(eq(taskStates.taskId, input.taskId))
    .limit(1);
  if (!closedState?.lastLifecycleEventId) {
    throw new McpToolError("task lifecycle event not found after member completion");
  }
  recordBrowserCommandAdmission(browserCommandMetadata(input.commandId));
  if (input.reviewId)
    await bindReviewCommand(tx, input.reviewId, { actionEventId: acceptedLifecycle.event.id });
  else
    await tx.insert(resultReviews).values({
      id: reviewId,
      projectId: input.projectId,
      taskId: input.taskId,
      resultId,
      attemptId,
      decision: "member_completion",
      actorUserId: input.actorUserId,
      ingress: "browser",
      actionEventId: acceptedLifecycle.event.id,
      feedback: null,
      commandId: input.commandId,
      requestHash,
      actionRevision: storedResponse.actionRevision,
    });
  await appendUserResultDecision(rawTx, input.taskId, {
    userId: input.actorUserId,
    commandId: input.commandId,
    resultId,
    attemptId,
    decision: "accepted",
  });
  return { ...storedResponse, replayed: false };
}

/**
 * Only automated work accepts its own Result: the persisted
 * `executionPolicy.autonomous` flag, never the trigger. Interactive tasks,
 * loop-triggered ones included, wait for a member's review, where manual
 * validation stays available.
 */
export function resultPolicyAutoAccepts(
  policy: Awaited<ReturnType<typeof resolveResultPolicy>>,
): boolean {
  return !policy.conversation && policy.autonomous;
}

/** An autonomous optional itemless Result is accepted in its submission transaction. */
export function resultPolicyRequiresAtomicAutoAccept(
  policy: Awaited<ReturnType<typeof resolveResultPolicy>>,
): boolean {
  return (
    resultPolicyAutoAccepts(policy) &&
    policy.requirement === "optional" &&
    policy.primaryKind === "itemless"
  );
}

export async function maybeAutoAcceptResultAttempt(
  db: AppDb,
  input: { taskId: string; attemptId: string; ingress: CommandIngress },
): Promise<void> {
  const policy = await resolveResultPolicy(db, input.taskId);
  if (!resultPolicyAutoAccepts(policy)) return;
  const [attempt] = await db
    .select({
      resultId: resultAttempts.resultId,
      coordinatorAgentId: resultAttempts.coordinatorAgentId,
      state: resultAttempts.state,
    })
    .from(resultAttempts)
    .where(and(eq(resultAttempts.taskId, input.taskId), eq(resultAttempts.id, input.attemptId)))
    .limit(1);
  if (!attempt?.coordinatorAgentId || attempt.state !== "submitted") return;
  // Same admission as the accept transaction: a repository Result settles
  // through its merge, unless it is a post-merge repair replacement.
  const [task] = await db.select().from(tasks).where(eq(tasks.id, input.taskId)).limit(1);
  if (!task) return;
  if (
    !resultAcceptanceAllows(
      classifyResultAcceptance(task, await loadPrimaryItemType(db, input.attemptId), {
        postmergeRepair: await isPostmergeRepairAttempt(db, input),
        emptyRepository: await isEmptyRepositoryAttempt(db, input.attemptId),
      }),
      "automatic",
    )
  ) {
    return;
  }
  // An earlier auto-accept already armed the document apply; it finishes the
  // acceptance. A different ingress would be a foreign command to that effect.
  if (await findActiveResultDocumentApplication(db, input)) return;
  if (
    (await resultAssessmentSafetyBlocker(db, {
      taskId: input.taskId,
      coordinatorAgentId: attempt.coordinatorAgentId,
      attemptId: input.attemptId,
    })) !== null
  ) {
    return;
  }
  try {
    await acceptResultAttempt(db, {
      taskId: input.taskId,
      resultId: attempt.resultId,
      attemptId: input.attemptId,
      actor: { kind: "system", ingress: input.ingress },
      decision: "accept",
      commandId: `result-auto-accept:${input.attemptId}`,
    });
  } catch (error) {
    if (
      error instanceof McpToolError &&
      (error.message === "this Result attempt requires a passing linked validation" ||
        // A pending intent invalidates this attempt; the resubmission gets its own auto-accept.
        error.message.startsWith(RESULT_INPUTS_CHANGED_MESSAGE_PREFIX))
    ) {
      return;
    }
    throw error;
  }
}

/**
 * Whether the child task's own configured Result validation still owes a
 * verdict. Scoped to passes parked on this task: a goal child's goal-layer
 * validations share the attempt but sit on the goal task, so
 * `validationTaskId` is what separates the two. A required pass that has not
 * been created yet counts as owing, and `ValidationUnavailable` is how one that
 * can never run stops blocking — the same shape the non-goal path uses.
 */
async function childOwnResultValidationPending(
  db: AppDb | Tx,
  input: { taskId: string; attemptId: string },
  validationRequired?: boolean,
): Promise<boolean> {
  if (!(validationRequired ?? (await loadFrozenResultValidationRequirement(db, input.attemptId))))
    return false;
  const [own] = await db
    .select({ status: validations.status })
    .from(resultValidationLinks)
    .innerJoin(validations, eq(validations.id, resultValidationLinks.validationId))
    .where(
      and(
        eq(resultValidationLinks.attemptId, input.attemptId),
        eq(resultValidationLinks.validationTaskId, input.taskId),
      ),
    )
    .orderBy(desc(validations.createdAt), desc(validations.id))
    .limit(1);
  if (own) return own.status === "running";
  const facts = await db
    .select({ payload: events.payload })
    .from(events)
    .where(and(eq(events.taskId, input.taskId), eq(events.eventType, "ValidationUnavailable")));
  return !facts
    .map((event) => taskLifecycleEventPayloadSchema.safeParse(event.payload))
    .some(
      (parsed) =>
        parsed.success &&
        parsed.data.type === "ValidationUnavailable" &&
        parsed.data.owner.kind === "result" &&
        parsed.data.owner.attemptId === input.attemptId,
    );
}

/** What the goalie Result notice decided from reads alone. */
export type GoalieResultNoticeCheck =
  | { kind: "skip"; outcome: "not_applicable" | "deferred" }
  /** Work landed after the snapshot: the attempt is invalidated, and the goalie reviews nothing. */
  | { kind: "stale_snapshot"; coordinatorAgentId: number }
  /** `validationRequired` is the attempt's frozen validation requirement. */
  | { kind: "notify"; goalTaskId: string; validationRequired: boolean };

/**
 * The read-only half of `maybeNotifyGoalieOfResultAttempt`, so a caller can run
 * it inside its own transaction. `child` is the child's parent relation when the
 * caller already read it.
 */
export async function checkGoalieResultAttemptNotice(
  db: AppDb | Tx,
  input: { taskId: string; attemptId: string },
  child?: Parameters<typeof contentParentTaskIdOf>[1],
): Promise<GoalieResultNoticeCheck> {
  // A content parent exists only when the parent owns the child's content.
  const contentParent = child
    ? await contentParentTaskIdOf(db, child)
    : await loadContentParentTaskId(db, input.taskId);
  if (contentParent === null) return { kind: "skip", outcome: "not_applicable" };
  const goalTaskId = contentParent;
  const [current] = await db
    .select({
      attemptId: resultAttempts.id,
      attemptState: resultAttempts.state,
      coordinatorAgentId: resultAttempts.coordinatorAgentId,
      validationRequired: resultAttempts.validationRequired,
    })
    .from(taskResults)
    .innerJoin(resultAttempts, eq(resultAttempts.id, taskResults.currentAttemptId))
    .where(and(eq(taskResults.taskId, input.taskId), eq(taskResults.state, "open")))
    .limit(1);
  if (current?.attemptId !== input.attemptId || current.attemptState !== "submitted") {
    return { kind: "skip", outcome: "not_applicable" };
  }
  if (current.coordinatorAgentId == null) return { kind: "skip", outcome: "deferred" };
  if (
    await hasCommitAfterResultSnapshot(db, {
      taskId: input.taskId,
      attemptId: input.attemptId,
    })
  ) {
    return { kind: "stale_snapshot", coordinatorAgentId: current.coordinatorAgentId };
  }
  // The snapshot check above already ran, so the blocker skips it.
  if (
    (await resultAssessmentSafetyBlocker(db, {
      taskId: input.taskId,
      coordinatorAgentId: current.coordinatorAgentId,
    })) !== null
  ) {
    return { kind: "skip", outcome: "deferred" };
  }
  if (await childOwnResultValidationPending(db, input, current.validationRequired))
    return { kind: "skip", outcome: "deferred" };
  return { kind: "notify", goalTaskId, validationRequired: current.validationRequired };
}

export async function maybeNotifyGoalieOfResultAttempt(
  db: AppDb,
  input: { taskId: string; attemptId: string },
  options: { strictDelivery?: boolean } = {},
): Promise<"delivered" | "durably_queued" | "deferred" | "not_applicable"> {
  const checked = await checkGoalieResultAttemptNotice(db, input);
  if (checked.kind === "skip") return checked.outcome;
  if (checked.kind === "stale_snapshot") {
    await invalidateResultAttemptForPostSnapshotWork(db, {
      taskId: input.taskId,
      attemptId: input.attemptId,
      coordinatorAgentId: checked.coordinatorAgentId,
    });
    return "not_applicable";
  }
  const { goalTaskId } = checked;
  const bridge = goalBridge;
  if (options.strictDelivery) {
    return bridge.notifyGoalieOfChildStrict(db, {
      goalTaskId,
      childTaskId: input.taskId,
      attemptId: input.attemptId,
      reason: "review",
    });
  }
  const notice = await bridge.notifyGoalieOfChild(db, {
    goalTaskId,
    childTaskId: input.taskId,
    attemptId: input.attemptId,
    reason: "review",
  });
  if (notice === "dropped") {
    const { armGoalResultReviewRetry } = goalResultReview;
    await armGoalResultReviewRetry(db, {
      childTaskId: input.taskId,
      goalTaskId,
      attemptId: input.attemptId,
    });
  }
  return "deferred";
}

export async function invalidateResultAttemptForPostSnapshotWork(
  db: AppDb,
  input: {
    taskId: string;
    attemptId: string;
    coordinatorAgentId: number;
    automaticQuiescence?: boolean;
  },
): Promise<boolean> {
  return resultInvalidation.invalidateChangedFrozenResultInputs(db, {
    taskId: input.taskId,
    attemptId: input.attemptId,
    automaticQuiescence: input.automaticQuiescence,
  });
}
