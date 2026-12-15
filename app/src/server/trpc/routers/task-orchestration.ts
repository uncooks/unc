import { extractDirectHumanTaskRefs } from "@/lib/document-ref-ingress";
import { lockDocumentMemberProjects } from "@/server/engine/goal-document-staging";
import { maxRecordKeys } from "@/lib/record-key-count";
import { forgeItemIntentSchema } from "@/server/integrations/forge/contracts";
import { documentRefsInputSchema, MAX_AGENT_OVERRIDES } from "@/server/trpc/input-bounds";
import {
  acquireForgeAttachmentAuthorities,
  channelAttachmentBoundary,
  prepareForgeItemAttachment,
  writeForgeItemAttachment,
} from "@/server/integrations/routing/manual-attachment";
import { announceChannelAttached } from "@/server/integrations/routing/channels";
import type { ForgeItemIntent } from "@/server/db/json-types";
import { insertChatFailureEvent } from "@/server/engine/chat-failure-events";
import {
  forgeFailureDetail,
  forgeFailureReason,
  providerErrorCause,
  publicFailureReason,
  type PublicFailureCause,
} from "@/server/engine/chat-failure-copy";
import { lockProjectRow } from "@/server/engine/project-row-lock";
import { isRepoNotReadyError } from "@/server/git/repo-not-ready";
import { NORMAL_RUNTIME_EFFECT_KINDS } from "@/server/task-state/effects/lanes";
import { assertTrpcMarkdownDiagrams, commentBodyFields } from "@/server/trpc/markdown-diagrams";
import { TaskExecutionPausedError } from "@/server/task-state/pause-policy";
import { browserAgentExecutionPolicy } from "@/server/engine/browser-agent-pause";
import {
  pauseTaskExecution,
  resumeTaskExecution,
  TaskResumeCapacityError,
  TaskExecutionCommandError,
} from "@/server/engine/task-pause";
import { uploads } from "@/server/db/schema";
import { extractUploadIds } from "@/lib/upload-refs";
import { deleteUploads } from "@/server/storage/uploads";

import { isTaskVisibleToUser } from "@/lib/manager-task";

import type { CommandOutcome } from "@/lib/browser-command";
import type { SessionPayload } from "@/server/trpc/init";
import { createManagerTask, managerCreationCommand } from "@/server/engine/manager-task-creation";
import { taskVisibleToUserSql } from "@/server/db/task-visibility";
import { assertGeneralWorkflow } from "@/server/engine/workflow-kind";
import { recordHumanTaskAction } from "@/server/engine/task-participants";
import { readDeliverableReviewOwnerId } from "@/server/engine/task-owner-state";
import { lockReplacementStartFailureParentRows } from "@/server/engine/goal-child-replacement-start-failure";
import { acquireGoalChildEntry } from "@/server/engine/goal-child-entry";
import { withReadConnection } from "@/server/db/read-connection";
import { requestGoalPlanValidation } from "@/server/engine/goal-plan-validation";
import { closeConversationAsMember } from "@/server/engine/conversation-close";
import { withTaskTerminalLeaseRetry } from "@/server/db/retry";
import {
  prepareResultDocumentPublicationChoices,
  getResultDocumentPublicationProvider,
  readResultDocumentPublicationControls,
} from "@/server/engine/results/document-publication";
import { ResultDocumentPublicationError } from "@/server/engine/results/document-publication-error";
import { resultDocumentPublicationRefSchema } from "@/server/engine/results/document-publication-schema";

import { readCodeTargetRecoveryClosedOwner } from "@/server/engine/code-target-launch";
import { CodeTargetRepositoryMismatchError } from "@/server/engine/code-target-launch";
import { withNotificationPublicationTransaction } from "@/server/notifications/notifications";

import { reportPublicFailure } from "@/server/public-error";

import {
  resolveGitCredential,
  type GitActor,
  type ResolvedGitCredential,
} from "@/server/git/credentials";
import { sshKeyBinding, sealedEnvelopeSchema } from "@/lib/sealed-secret";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { requireSecretBinding } from "@/server/kbs/bindings";

import { brokerFor } from "@/server/kbs/key-broker";

import { retryChat, discardChat } from "@/server/engine/chat-retry";
import { chatMentionWitness } from "@/server/engine/validator-mention";
import { isDeepStrictEqual } from "node:util";
import { withDeferredSpawnDispatch } from "@/server/engine/spawn-repair";

import { runAfterCommit } from "@/server/task-state/effects/deferred-dispatch";

import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { stableTaskEffectOriginKey } from "@/server/task-state/effects/arm";
import {
  runBrowserCommand,
  browserCommandRequestHash,
  findCommittedCommand,
  browserCommandKindSchema,
} from "@/server/task-state/command-outcome";
import { browserCommandMetadata } from "@/server/task-state/browser-command-context";
import { armFollowupRepair } from "@/server/scheduler/due-work-producers";
import { runtimeUnavailableMessage } from "@/server/runtime/presence";
import {
  RepoRuntimeTargetError,
  resolveRepoRuntimeTarget,
  type RepoRuntimeTarget,
} from "@/server/engine/repo-runtime";
import { sendTaskFetchRepo } from "@/server/engine/repo-fetch";
import { dispatchValidationCancellationNotices } from "@/server/engine/validation-cancellation-notice";
import {
  MEMBER_VALIDATION_CANCEL_REASONS,
  replanningInstructionsSchema,
} from "@/lib/lifecycle-events";
import { regionCommentLineFields } from "@/lib/region-comment-lines";
import { requestTaskReplanning } from "@/server/engine/replanning";
import { formatTaskRef } from "@/lib/unc-ref";
import { lockGoalChildParentRows } from "@/server/engine/goal-child-locks";
import { readTaskLifecycleState } from "@/server/engine/task-lifecycle-state";
import { TRPCError } from "@trpc/server";
import {
  and,
  asc,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  lt,
  max,
  ne,
  notExists,
  or,
  sql,
} from "drizzle-orm";
import { ulid } from "ulid";
import { z } from "zod";
import {
  agents,
  artifacts,
  documents,
  events,
  findingDecisions,
  pendingAgentInputs,
  plans,
  projects,
  providerEventReceipts,
  resultAttemptPublications,
  resultAttempts,
  runtimes,
  taskEffects,
  taskStates,
  todos,
  taskResults,
  tasks,
  validationRounds,
  validations,
  workflows,
  type ValidationEffort,
} from "@/server/db/schema";
import { finalizeCancel } from "@/server/engine/goal-terminal-cascade";
import { runningTimeFor, stoppedAtFor } from "@/server/db/lifecycle";
import {
  McpToolError,
  isMcpToolError,
  deliverOrQueueToAgent,
  requestPendingInputDrain,
  type DeliveryResult,
} from "@/server/engine/delivery";
import { collectPublicationGate } from "@/server/scheduler/dispatch-collection";
import {
  notePendingInputOutcome,
  publicationGateKey,
  runWithPublicationGateKeys,
} from "@/server/replica/publication-gate";
import { declareTaskEntitySources } from "@/server/task-state/entity-source-declarations";
import { prepareAndDeliverPayloadWithUploads } from "@/server/engine/uploads";
import {
  insertTaskEventRow,
  insertTaskEventRowIfAbsent,
  publishInsertedTaskEvent,
} from "@/server/engine/events";
import { defaultSlackClientFactory } from "@/server/integrations/slack/client";
import {
  answerQuestionAsUser,
  BrowserQuestionActionConflictError,
  dismissQuestionAsUser,
  runBrowserQuestionAction,
} from "@/server/engine/todos";
import { commandIdSchema } from "@/lib/task-state/commands";
import {
  cancelTaskCardMutation,
  commitOptionalTaskCardMutation,
  commitTaskCardMutation,
  lockTaskCardMutation,
  demandTaskCardUpsert,
} from "@/server/task-state/card-publication";
import { hashTaskStatePayload } from "@/server/task-state/payload-hash";
import { insertPendingAgentInput } from "@/server/engine/pending-input-insert";
import {
  terminallyRemovePendingInputsForTask,
  terminallyRemovePendingInputsMatching,
} from "@/server/engine/pending-input-outbox";
import { getCoordinatorAgentForTask } from "@/server/engine/coordinator";
import {
  lockFindingOwnerDecisionInputs,
  withdrawFindingOwnerNotifications,
} from "@/server/engine/finding-owner-notifications";
import { ensureAgentRunningForPendingInput } from "@/server/engine/dormancy-wake";
import {
  admitRunDevServerNudge,
  dispatchRunDevServerNudge,
} from "@/server/engine/quiescence-nudges";
import { executeStopAgent } from "@/server/engine/lifecycle";
import { formatBrowserGitSyncInstruction } from "@/server/engine/messages";
import {
  isTaskKindCompatibleWithWorkflow,
  lockWorkflowForKind,
  resolveTaskKindForWorkflow,
} from "@/server/engine/workflow-kind";
import {
  approvePlanAndRelease,
  preparePlanApproval,
  recordPlanRejection,
} from "@/server/engine/plan";
import { PlanCommentsError, submitPlanComments } from "@/server/engine/plan-comments";
import { spawnCoordinatorAndDeliverTask } from "@/server/engine/scheduled-dispatch";
import {
  BrowserAgentActionConflictError,
  BrowserAgentActionNotFoundError,
  BrowserAgentActionStateError,
  requestBrowserAgentRespawn,
  requestBrowserAgentStop,
} from "@/server/engine/browser-agent-actions";
import { collabStartMode, startsPlanless, taskPolicyForIdentity } from "@/lib/task-policy";
import {
  decideFinding,
  readScopedOwnerAnswer,
  findingViews,
  pendingDecisionsForTask,
  type FindingNote,
  type FindingWithDecision,
} from "@/server/engine/findings";
import {
  applyLockedFindingOwnerAction,
  prelockFindingOwnerActionRecipients,
} from "@/server/engine/finding-owner-action";
import { acceptAndMergeResult } from "@/server/engine/results/member-merge";
import {
  acceptResultAsMember,
  bindExactTaskAction,
  requestResultChangesAsMember,
} from "@/server/engine/results/member-decision";
import { retryResultPublication } from "@/server/engine/results/publication";
import { retryWhileBusy, withDbRetry, withLifecyclePolicyRetry } from "@/server/db/retry";
import { resolveGoalStartWitness } from "@/server/task-state/goal-start-witness";
import { requestValidation, wakeDormantValidationTarget } from "@/server/engine/validation";
import {
  assertChatMentionsRoutable,
  parseAgentMentionTargets,
  resolveChatMentions,
  armMentionRoute,
  routeMentionsAfterCommit,
} from "@/server/engine/chat-mentions";
import { readMentionTask } from "@/server/engine/mention-owners";
import {
  heldOrLockAgentForInput,
  lockTaskOwner,
  lockTaskStateOwner,
  OwnerContext,
  readTaskOwnerFacts,
} from "@/server/task-state/owner-context";
import {
  joinColleague,
  listJoinableRoles,
  notifyColleagueJoined,
} from "@/server/engine/task-colleagues";
import { ensureResultAttemptValidation } from "@/server/engine/results/validation";

import { resolveHasValidator } from "@/server/engine/task-views";
import { preferredValidationEffort } from "@/server/engine/preferred-validation-effort";
import { taskSupportsValidation } from "@/lib/validation-effort";

import { pushCoordinator, pushCoordinatorWithSshKey } from "@/server/engine/push";
import { resolveTaskRuntime, taskBaseBranch } from "@/server/engine/runtime-pinning";
import {
  hasRepo,
  isSameProjectRepository,
  requireRepo,
  RepoRequiredError,
  type RepoConfig,
} from "@/server/engine/repo";
import { createGitProviderForProject } from "@/server/git/provider";
import { GithubAppTokenRefusedError, GitProviderError } from "@/server/git/errors";
import type { PullRequestStatus } from "@/server/git/schemas";
import {
  ingestProviderTerminalEvent,
  providerStatusTerminalInput,
  freezeProviderTerminalRepository,
} from "@/server/engine/results/provider-terminal";

import {
  claimAgentRowWithFence,
  requireExecutionInvalidationTeardown,
  EXECUTION_REPO_INVALIDATED,
  ExecutionRepoUnavailableError,
  TaskRuntimePinChangedError,
} from "@/server/engine/agent-execution-repo";
import { executionRepoIsReadOnly } from "@/server/engine/agent-execution-repo";

import { ADVISORY_WRITE_REFUSAL } from "@/server/engine/push";
import {
  resumeTaskFromFailed,
  resumeTaskFromFailedAndReadCoordinator,
  reviveFailedTaskInTransaction,
  resumeTaskFromReviewInTransaction,
  maybeReopenCoordinatorForFollowup,
} from "@/server/engine/review";
import {
  resetCounterForUserAction,
  resetCounterForUserActionInTransaction,
} from "@/server/engine/system-input-counter";
import { endTaskPollGuardrailEpisodes } from "@/server/engine/poll-guardrails";
import { formatUserWire } from "@/server/ids/wire";

import {
  CommandAckRejectedError,
  compactAgentCommand,
  exportAgentSessionCommand,
  sendRuntimeCommand,
} from "@/server/runtime/commands";
import {
  authorityForRuntime,
  isRuntimeConnected,
  isRuntimeStillConnected,
  runtimeSocketOnAnotherReplica,
} from "@/server/runtime/connection";
import { registerSessionExport, rejectSessionExport } from "@/server/runtime/session-export-waiter";
import {
  registerExport,
  waitForExport,
  failExport,
  getDownloadableExport,
} from "@/server/engine/session-export-store";
import { runtimeSessionExportUrls } from "@/server/engine/session-export";
import { buildEventsOnlyExport } from "@/server/engine/session-export-fallback";
import {
  agentConfigSchema,
  compactAgentOutcomeSchema,
  fetchRepoResultSchema,
  runtimeAdapterTypeSchema,
} from "@/server/runtime/protocol";
import {
  productionTaskEntityMutationBoundary,
  publishCommittedTaskMutation,
  publishTaskEntitySources,
} from "@/server/engine/user-signals";
import { normalizeMarkdown } from "@/lib/normalize-markdown";
import { parseChildConfigKey } from "@/lib/child-workflow-keys";
import {
  collabChildPolicyRefusal,
  resolveChildWorkflowPolicy,
} from "@/server/engine/goal-child-workflows";
import {
  assertExplicitRuntimeEligible,
  assertRuntimeActorAssignment,
  assertRuntimeActorEligible,
  getProjectForUser,
  getTaskForUser,
} from "@/server/trpc/access";
import { router } from "@/server/trpc/init";
import {
  taskProtectedProcedure as protectedProcedure,
  taskBrowserCommandProcedure as browserCommandProcedure,
  taskReviewBrowserCommandProcedure,
} from "@/server/trpc/task-procedure";
import {
  formatDiffCommentsMessage,
  formatFindingDecisionNotice,
  formatGoalieFindingDecisionNotice,
  formatPlanRejectedMessage,
  formatFollowupHeader,
  formatUserChatInput,
  GOAL_PLAN_VALIDATION_ASSIGNMENT,
  USER_QUESTION_CLOSED_BY_CONVERSATION_RESET,
  type PlanRegionComment,
  type PlanRejection,
} from "@/server/engine/messages";
import type { AppDb } from "@/server/db/client";
import type { Tx } from "@/server/task-state/tx";
import type { AgentConfig } from "@/server/db/json-types";
import { jsonValueSchema, type JsonValue } from "@/lib/json-value";
import { getExternalDocumentUrlPolicy } from "@/server/routing/document-url-policy";
import {
  applyDirectHumanTaskRefsInTransaction,
  attachDirectHumanDocumentRefsInTransaction,
  discoverDirectHumanTaskRefsInTransaction,
  prelockDirectHumanTaskRefsInTransaction,
  prepareDirectHumanDocumentRefsInTransaction,
  revalidateDirectHumanDocumentRefsInTransaction,
  validateDirectHumanTaskRefsInTransaction,
} from "@/server/engine/document-ref-ingress";
import {
  lockTaskRefAttachmentAuthorityInTransaction,
  lockTaskRefAttachmentOwnersInTransaction,
} from "@/server/engine/task-ref-attachments";
import {
  lockNormalWorkAccounts,
  lockNormalWorkProjects,
  NormalWorkPreparationChangedError,
  prepareNormalWorkProjectParticipants,
  withNormalWorkProviderPrefix,
} from "@/server/db/normal-work-authority";
import {
  attachHumanTextReferencesInTransaction,
  prepareHumanTextReferencesInTransaction,
  lockPreparedHumanTextReferenceResourcesInTransaction,
  publishHumanTextAttachments,
  reserveHumanTextAttachmentNoticesInTransaction,
  type HumanTextAttachments,
} from "@/server/engine/human-text-attachments";
import { EmittedSystemInputs, type EventRow } from "@/server/engine/pending-input-insert";
import {
  dispatchDocumentAttachmentNotices,
  reserveUncitedDocumentAttachmentNoticesInTransaction,
  restoreCoveredAttachmentNoticesInTransaction,
} from "@/server/engine/document-attachments";
import { isPeopleAddressed } from "@/server/engine/user-mentions";
import {
  applyLockedValidationCancellation,
  closeExactTodoOwner,
  discoverPlanDecisionValidationCancellation,
  discoverStandaloneValidationCancellation,
  projectCurrentValidationRoundCancellation,
  ExactPlanApprovalOwnerConflictError,
  ValidationCancellationConflictError,
  type LockedValidationCancellation,
} from "@/server/engine/validation-rounds";
import { publishValidationCancellationOwnerTasks } from "@/server/engine/validation-cancellation-publication";
import { resolveTaskState, resolveTaskStateSnapshot } from "@/server/task-state/resolve";
import type { AvailableAction, TaskStateDto } from "@/lib/task-state/dto";
import { taskAvailableActionSchema } from "@/lib/task-state/presentation-dto";
import { validationRequestSchema } from "@/lib/task-state/validation-request";
import {
  IllegalTaskPhaseTransitionError,
  StaleTaskStateRevisionError,
  TaskStateReplayConflictError,
} from "@/server/task-state/errors";
import { TaskOwnerMutationConflictError } from "@/server/task-state/owner-mutations";
import {
  runGuardedTerminalCommand,
  TerminalPreconditionFailedError,
} from "@/server/task-state/terminal-writers";
import {
  assertFoldInTarget,
  closeFoldedFollowUpInTransaction,
  finishFoldedFollowUp,
  prelockFoldInParentInTransaction,
} from "@/server/engine/fold-in";
import { archiveFailedTaskClosure } from "@/server/engine/archive-failure";

export interface FindingDecisionCard {
  findingId: string;
  ref: string;
  /** Only findings escalated to the owner reach them. */
  type: "pending_decision";
  severity: "BLOCKER" | "MAJOR" | "MINOR";
  title: string;
  detail: string | null;
  /** The last word on the lineage — here, the agent's case; see `findingNotesForRoots`. */
  note: FindingNote | null;
  /** The coordinator's question to the owner. */
  proposal: string | null;
  /** The coordinator's numbered choices; an answer picks one or writes its own. */
  options: string[];
}

async function findingDecisionCards(
  db: AppDb | Tx,
  taskId: string,
): Promise<FindingDecisionCard[]> {
  const pending = await pendingDecisionsForTask(db, taskId);
  const cards: { finding: FindingWithDecision; type: FindingDecisionCard["type"] }[] = pending.map(
    (finding) => ({ finding, type: "pending_decision" as const }),
  );
  // The engine's gates say WHICH findings wait on the user; the shared view
  // says what each one is, the same way the drawer and the snapshot say it.
  const views = new Map(
    (await findingViews(db, { findingIds: cards.map(({ finding }) => finding.id) })).map(
      (view) => [view.id, view] as const,
    ),
  );
  return cards.map(({ finding, type }) => {
    const view = views.get(finding.id);
    if (!view) throw new Error(`finding ${finding.id} has no view`);
    return {
      findingId: view.id,
      ref: view.ref,
      type,
      severity: view.severity,
      title: view.title,
      detail: view.detail,
      note: view.note,
      proposal: view.proposal,
      options: view.options,
    };
  });
}

/** Why a chat command id cannot replay: what its dedupe key already recorded. */
function chatCommandReuseMessage(
  commandId: string,
  event: typeof events.$inferSelect | undefined,
): string {
  if (event === undefined) return `Command ${commandId} has no recorded chat message`;
  if (event.payload.type !== "UserChat")
    return `Command ${commandId} was already used for a ${event.payload.type} event`;
  return `Command ${commandId} was already used for a different message`;
}

/** Typed provider diagnostics only: the error class and HTTP status, never provider text. */
function gitProviderFailureSummary(error: GitProviderError): string {
  const kind = error.errorClass ?? "provider error";
  return error.statusCode === null ? kind : `${kind}, HTTP ${String(error.statusCode)}`;
}

/**
 * The live provider status of the task's pull request when its merge can still
 * complete the current cycle, or `null` when the task has no pull request, it
 * is open or closed, or an earlier cycle already consumed the merge. A provider
 * read failure refuses the archive: a merged task must complete, never quietly
 * cancel.
 */
async function readArchivePullRequestMerge(
  db: AppDb,
  project: typeof projects.$inferSelect,
  task: typeof tasks.$inferSelect,
  cycle: number,
  actor: GitActor,
): Promise<(Omit<PullRequestStatus, "mergedAt"> & { mergedAt: Date }) | null> {
  if (!hasRepo(project)) return null;
  const [pullRequest] = await db
    .select({ prNumber: artifacts.prNumber })
    .from(artifacts)
    .where(and(eq(artifacts.taskId, task.id), eq(artifacts.type, "pr")))
    .orderBy(desc(artifacts.createdAt), desc(artifacts.id))
    .limit(1);
  let number = pullRequest?.prNumber ?? null;
  if (number === null) {
    const [publication] = await db
      .select({ number: resultAttemptPublications.providerPullRequestNumber })
      .from(resultAttemptPublications)
      .where(eq(resultAttemptPublications.taskId, task.id))
      .orderBy(desc(resultAttemptPublications.createdAt), desc(resultAttemptPublications.id))
      .limit(1);
    number = publication?.number ?? null;
  }
  if (number === null) return null;
  let status: PullRequestStatus;
  try {
    status = await (
      await createGitProviderForProject(db, { projectId: project.id, taskId: task.id, actor })
    ).getPullRequestStatus({ number });
  } catch (error) {
    console.warn(`[archive] PR #${String(number)} status read failed:`, error);
    const detail = forgeFailureDetail(error instanceof Error ? error : null);
    const reason =
      detail && error instanceof GitProviderError
        ? forgeFailureReason({
            ...detail,
            cause: providerErrorCause(error),
            operation: "read pull request status",
          })
        : null;
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message:
        reason ??
        `Could not verify pull request #${String(number)} status from ${project.gitProvider ?? "the git provider"} (${error instanceof GitProviderError ? gitProviderFailureSummary(error) : "unexpected error"}); retry`,
      cause: error,
    });
  }
  if (status.state !== "merged") return null;
  if (status.mergedAt === null) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: `Pull request #${String(number)} is merged but ${project.gitProvider ?? "the git provider"} reports no merge time; retry`,
    });
  }
  const mergedAt = new Date(status.mergedAt);
  if (await isArchiveMergeConsumed(db, project, task.id, cycle, status.id, mergedAt)) return null;
  return { ...status, mergedAt };
}

/**
 * Whether an earlier cycle already took this pull request's merge. A reopened
 * task keeps its previous cycle's PR as the newest one until the new cycle
 * opens its own, so archive must not hand that merge back to ingress: ingress
 * ignores it and the archive would never close. The merge is consumed when a
 * merge receipt for the PR already closed a cycle of this task, or when the
 * provider merged it at or before the reopen that started the current cycle.
 */
async function isArchiveMergeConsumed(
  db: AppDb,
  project: typeof projects.$inferSelect,
  taskId: string,
  cycle: number,
  providerPullRequestId: string,
  mergedAt: Date,
): Promise<boolean> {
  if (project.gitProvider !== null) {
    const [applied] = await db
      .select({ id: providerEventReceipts.id })
      .from(providerEventReceipts)
      .where(
        and(
          eq(providerEventReceipts.projectId, project.id),
          eq(providerEventReceipts.provider, project.gitProvider),
          eq(providerEventReceipts.providerSubjectId, providerPullRequestId),
          eq(providerEventReceipts.eventKind, "pull_request_merged"),
          eq(providerEventReceipts.taskId, taskId),
          isNotNull(providerEventReceipts.ingressLifecycleEventId),
          ne(providerEventReceipts.resolution, "ignored"),
        ),
      )
      .limit(1);
    if (applied !== undefined) return true;
  }
  if (cycle <= 1) return false;
  const [reopened] = await db
    .select({ createdAt: events.createdAt })
    .from(events)
    .where(
      and(
        eq(events.lifecycleSubjectKind, "task"),
        eq(events.lifecycleTaskId, taskId),
        eq(events.eventType, "TaskReopened"),
        sql`(${events.payload}->>'cycle')::integer = ${cycle}`,
      ),
    )
    .orderBy(asc(events.id))
    .limit(1);
  return reopened !== undefined && mergedAt.getTime() <= reopened.createdAt.getTime();
}

const effortInputSchema = z.string().min(1).max(256).optional();

async function admitBrowserFirstStart(
  db: AppDb,
  input: {
    taskId: string;
    task: typeof tasks.$inferSelect;
    taskState: NonNullable<Awaited<ReturnType<typeof resolveTaskState>>>;
    action: z.infer<typeof taskAvailableActionSchema>;
    commandId: string;
  },
): Promise<{ replayed: boolean; action: AvailableAction }> {
  if (
    input.action.kind !== "start_task" ||
    input.action.ownerKind !== "task" ||
    input.action.ownerId !== null
  ) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "Expected rendered start action" });
  }
  if (input.taskState.phase === "setup")
    return { replayed: false, action: bindExactTaskAction(input.taskState, input.action) };
  const [recorded] = await db
    .select()
    .from(events)
    .where(
      and(
        eq(events.taskId, input.taskId),
        eq(events.dedupeKey, `task-first-start:${input.commandId}`),
      ),
    )
    .limit(1);
  if (recorded !== undefined) {
    const expectedType = startsPlanless(input.task)
      ? "TaskExecutionStarted"
      : "TaskPlanningStarted";
    if (
      recorded.eventType !== expectedType ||
      recorded.source !== "user" ||
      recorded.lifecycleTaskId !== input.taskId
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: `Command ${input.commandId} already recorded ${recorded.eventType} from ${recorded.source}; expected ${expectedType} from user`,
      });
    }
    return { replayed: true, action: bindExactTaskAction(input.taskState, input.action) };
  }
  throw new TRPCError({
    code: "CONFLICT",
    message: `Start is no longer offered: task is in ${input.taskState.phase}, not setup`,
  });
}

/**
 * The rejection's content once blank feedback is dropped, or null when nothing
 * is left. Feedback sent with comments becomes their last, excerpt-less entry.
 */
function planRejectionInput(input: {
  feedback?: string;
  comments?: readonly PlanRegionComment[];
}): PlanRejection | null {
  const feedback = input.feedback?.trim() ?? "";
  const [first, ...rest] = input.comments ?? [];
  if (!first) return feedback ? { kind: "feedback", feedback } : null;
  return {
    kind: "comments",
    comments: [first, ...rest, ...(feedback ? [{ quote: "", body: feedback }] : [])],
  };
}

function isExactTaskActionConflict(error: Error): boolean {
  if (
    error instanceof StaleTaskStateRevisionError ||
    error instanceof TaskStateReplayConflictError ||
    error instanceof TaskOwnerMutationConflictError ||
    error instanceof ExactPlanApprovalOwnerConflictError
  ) {
    return true;
  }
  return [
    "StaleTaskStateRevisionError",
    "TaskStateReplayConflictError",
    "TaskOwnerMutationConflictError",
    "ExactPlanApprovalOwnerConflictError",
  ].includes(error.name);
}

function exactPlanActionOwner(
  expectedKind: "approve_plan" | "reject_plan",
  action: z.infer<typeof taskAvailableActionSchema>,
  state: TaskStateDto,
): string {
  if (action.kind !== expectedKind) {
    throw new TRPCError({ code: "BAD_REQUEST", message: `Expected ${expectedKind} action` });
  }
  if (
    action.ownerKind !== "plan" ||
    action.ownerId === null ||
    action.ownerId !== state.currentPlanId
  ) {
    throw new TRPCError({
      code: "CONFLICT",
      message: `Plan ${String(action.ownerId)} is no longer current (current: ${state.currentPlanId ?? "none"})`,
    });
  }
  return action.ownerId;
}

/** Capture the repository and coordinator before runtime or credential admission. */
async function resolveGitActionTarget(
  db: AppDb,
  project: typeof projects.$inferSelect,
  task: typeof tasks.$inferSelect,
) {
  const coord = await getCoordinatorAgentForTask(db, task.id);
  if (!coord) throw new TRPCError({ code: "NOT_FOUND", message: "No coordinator for this task" });
  if (executionRepoIsReadOnly(coord)) {
    throw new TRPCError({ code: "PRECONDITION_FAILED", message: ADVISORY_WRITE_REFUSAL });
  }
  // Repo-required, and surfaced as a precondition rather than a 500: a
  // repo-less project has nothing to fetch from and no branch to rebase onto.
  let repo: RepoConfig;
  try {
    repo = requireRepo(project);
  } catch (err) {
    if (err instanceof RepoRequiredError) {
      throw new TRPCError({ code: "PRECONDITION_FAILED", message: err.message });
    }
    throw err;
  }
  return { coord, repo };
}

async function fetchGitActionRepo(
  db: AppDb,
  target: RepoRuntimeTarget,
  agentId: number,
  repo: RepoConfig & {
    credential: ResolvedGitCredential;
  },
) {
  return sendTaskFetchRepo(db, target, {
    agentId: String(agentId),
    repoUrl: repo.repoUrl,
    credential: repo.credential,
  });
}

async function recordFetchNotice(
  db: AppDb,
  project: typeof projects.$inferSelect,
  task: typeof tasks.$inferSelect,
  requestId: string,
  operation: "fetch" | "git_setup",
  cause: PublicFailureCause,
  owner: Awaited<ReturnType<typeof resolveGitActionTarget>>["coord"],
): Promise<void> {
  const result = await db.transaction(async (tx) => {
    if (!(await lockProjectRow(tx, project.id, "share"))) return null;
    const [currentProject] = await tx
      .select({
        repoUrl: projects.repoUrl,
        gitProvider: projects.gitProvider,
        forgeRepoId: projects.forgeRepoId,
      })
      .from(projects)
      .where(eq(projects.id, project.id));
    // The project row changes before the coordinator generation is invalidated.
    if (
      !currentProject ||
      currentProject.repoUrl !== project.repoUrl ||
      !isSameProjectRepository(project, currentProject)
    )
      return null;
    const [current] = await tx.select().from(tasks).where(eq(tasks.id, task.id)).for(TASK_ROW_LOCK);
    if (!current || current.projectId !== project.id || current.runtimeId !== task.runtimeId)
      return null;
    const coord = await getCoordinatorAgentForTask(tx, task.id);
    if (
      !coord ||
      executionRepoIsReadOnly(coord) ||
      coord.id !== owner.id ||
      coord.executionGeneration !== owner.executionGeneration ||
      (current.runtimeId === null && coord.runtimeId !== owner.runtimeId)
    )
      return null;
    return insertChatFailureEvent(tx, {
      taskId: task.id,
      agentId: coord.id,
      payload: { type: "SystemExternalFailed", operation, reason: publicFailureReason(cause) },
      dedupeKey: `fetch-${operation === "fetch" ? "failed" : "warning"}:${task.id}:${requestId}`,
      publication: "caller",
    });
  });
  if (!result) {
    console.info("[git-fetch] Ignored notice for a stale target", {
      taskId: task.id,
      operation,
      cause,
    });
    return;
  }
  if (result.inserted) await publishInsertedTaskEvent(db, result.row);
}

/** Only repository admission and FetchRepo belong to this failure stage. */
async function runGitFetchStage(
  db: AppDb,
  project: typeof projects.$inferSelect,
  task: typeof tasks.$inferSelect,
  actor: GitActor,
  requestId = crypto.randomUUID(),
): Promise<Awaited<ReturnType<typeof resolveGitActionTarget>>> {
  let admission: Awaited<ReturnType<typeof resolveGitActionTarget>> | undefined;
  let ack;
  try {
    admission = await resolveGitActionTarget(db, project, task);
    const { coord, repo } = admission;
    const resolution = await resolveRepoRuntimeTarget(db, task, coord);
    if (resolution.outcome !== "available") {
      throw new RepoRuntimeTargetError(resolution.outcome, resolution.reason);
    }
    const credential = await resolveGitCredential(db, {
      projectId: project.id,
      op: "fetch",
      actor,
    });
    ack = await fetchGitActionRepo(db, resolution.target, coord.id, { ...repo, credential });
  } catch (error) {
    let cause: PublicFailureCause | null = null;
    if (error instanceof RepoRuntimeTargetError) cause = "runtime_unavailable";
    else if (error instanceof GithubAppTokenRefusedError) cause = "permission_denied";
    else if (error instanceof Error && isRepoNotReadyError(error)) cause = "access_missing";
    else if (error instanceof CommandAckRejectedError)
      cause = error.errorClass === "auth_rejected" ? "access_missing" : "git_command_failed";
    if (cause && admission)
      await recordFetchNotice(db, project, task, requestId, "fetch", cause, admission.coord);
    if (error instanceof RepoRuntimeTargetError) {
      throw new TRPCError({
        code: error.outcome === "unreachable" ? "FORBIDDEN" : "PRECONDITION_FAILED",
        message: error.message,
      });
    }
    throw error;
  }
  const result = fetchRepoResultSchema.safeParse(ack.result);
  const warning = result.data?.warnings?.[0];
  if (warning)
    await recordFetchNotice(
      db,
      project,
      task,
      requestId,
      "git_setup",
      warning.cause,
      admission.coord,
    );
  return admission;
}

async function recordAcceptedRuntimeHumanAction(db: AppDb, taskId: string, userId: string) {
  await commitTaskCardMutation(
    db,
    { taskId, writerKind: "task", entitySources: [], signals: [] },
    (tx) => recordHumanTaskAction(tx, { taskId, userId }),
  );
}

/**
 * Fetch `origin` into the task's pinned bare repository. Nothing else: no
 * prompt, no interrupt, the agent is not told anything. The supervisor
 * recomputes ahead/behind from local refs every couple of seconds, so the GIT
 * header's counts catch up on their own. Callers must have done the
 * ownership/project check.
 */
export async function requestGitFetch(
  db: AppDb,
  opts: {
    project: typeof projects.$inferSelect;
    task: typeof tasks.$inferSelect;
    userId?: string;
    requestId?: string;
  },
): Promise<void> {
  await runGitFetchStage(
    db,
    opts.project,
    opts.task,
    opts.userId ? { userId: opts.userId } : null,
    opts.requestId,
  );
  if (opts.userId) await recordAcceptedRuntimeHumanAction(db, opts.task.id, opts.userId);
}

/**
 * Ask a task's coordinator to bring `origin/<base>` into its branch — by rebase
 * (default) or by merge. The shared core of the `gitRebase` / `gitMerge`
 * procedures — also reused by `amendGoalBase` (task.ts), which can provide a
 * proposed goal base before persisting it. Fetches origin first
 * (agents have no git credentials), then delivers the prompt exactly
 * like a user chat message sent with interrupt. Assumes the caller has already
 * done the ownership/project check; requires a reachable, connected repository host.
 */
export async function requestGitRebase(
  db: AppDb,
  opts: {
    project: typeof projects.$inferSelect;
    task: typeof tasks.$inferSelect;
    userId: string;
    /** Proposed override for an amend. `null` means project default; omitted
     * uses the task's currently persisted override. */
    proposedBaseBranch?: string | null;
    requestId?: string;
    /** Which verb the coordinator is asked for. Everything else — the
     * pre-fetch, the delivery, the interrupt — is identical. */
    mode?: "rebase" | "merge";
  },
): Promise<{ baseBranch: string }> {
  const { project, task, userId, proposedBaseBranch, mode = "rebase" } = opts;
  const { coord, repo } = await runGitFetchStage(db, project, task, { userId }, opts.requestId);

  const baseBranch =
    proposedBaseBranch === undefined
      ? taskBaseBranch(task, repo)
      : (proposedBaseBranch ?? repo.defaultBranch);

  // "local", never "current": the fetch above is the freshness, and an agent
  // reading "current" goes looking for a fetch it has no credentials to run.
  const text = formatBrowserGitSyncInstruction(mode, baseBranch);

  const chatEvent = await commitTaskCardMutation(
    db,
    {
      taskId: task.id,
      writerKind: "task",
      entitySources: [],
      signals: [],
    },
    async (tx) => {
      await recordHumanTaskAction(tx, { taskId: task.id, userId });
      return insertTaskEventRow(tx, {
        taskId: task.id,
        agentId: coord.id,
        eventType: "UserChat",
        source: "user",
        payload: {
          type: "UserChat",
          userId,
          text,
        },
      });
    },
  );
  if (chatEvent) await publishInsertedTaskEvent(db, chatEvent);

  await resetCounterForUserAction(db, coord.id);
  const delivery = await deliverOrQueueToAgent(db, {
    kind: "git_sync_request",
    taskId: task.id,
    targetAgentId: coord.id,
    payload: text,
    interruptAfterInput: true,
    recordSystemInput: false,
    triggeringEventId: chatEvent?.id ?? null,
  });
  if (delivery.outcome === "dropped") {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: `Coordinator input refused: ${delivery.cause}`,
    });
  }

  return { baseBranch };
}

/** Effort-dial input, shared by `setValidationEffort` / `setGoalChildValidationEffort`. */
const validationEffortSchema = z.enum(["off", "light", "medium", "full"]);

/**
 * Shared core of `setValidationEffort`: guards + write + taskChanged publish
 * for `tasks.validationEffort`. Non-'off' effort requires a validator role on
 * the task's workflow; there is no validator-less fallback. Code, Other and
 * Collab tasks qualify (`taskSupportsValidation`).
 * Goal tasks are rejected: they have no task-level pass; per-child effort
 * lives in `tasks.goalChildValidationEffort` (see
 * `setGoalChildValidationEffort`).
 */
async function applyValidationEffort(
  db: AppDb,
  userId: string,
  input: { projectId: string; taskId: string; effort: ValidationEffort },
): Promise<void> {
  await getProjectForUser(db, userId, input.projectId);
  const rows = await db
    .select()
    .from(tasks)
    .where(and(eq(tasks.id, input.taskId), taskVisibleToUserSql(userId)))
    .limit(1);
  const task = rows[0];
  if (task?.projectId !== input.projectId) {
    throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
  }
  if (task.kind === "goal") {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message:
        "Goal tasks have no task-level validation pass — set per-child effort with setGoalChildValidationEffort",
    });
  }
  if (!taskSupportsValidation(task)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Only Code, Other and Collab tasks support validation; Manager tasks have none",
    });
  }
  if (input.effort !== "off" && !(await resolveHasValidator(db, task))) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message:
        "This task's workflow has no validator role available — exactly one is required before enabling validation",
    });
  }
  let cancellation: LockedValidationCancellation | null = null;
  await commitOptionalTaskCardMutation(
    db,
    {
      taskId: input.taskId,
      projectId: input.projectId,
      writerKind: "task",
      entitySources: ["tasks", "validations", "todos", "reducer", "result_attempts"],
      signals: [{ tag: "taskChanged" }, { tag: "validationChanged" }, { tag: "todoChanged" }],
      beforeTaskLock: async (tx) => {
        if (input.effort !== "off") return;
        const [activeAutomatic] = await tx
          .select({
            roundId: validationRounds.id,
            targetKind: validationRounds.targetKind,
            planId: validationRounds.planId,
            resultId: validationRounds.resultId,
            attemptId: validationRounds.attemptId,
          })
          .from(validationRounds)
          .innerJoin(validations, eq(validations.roundId, validationRounds.id))
          .where(
            and(
              eq(validationRounds.taskId, input.taskId),
              eq(validationRounds.status, "running"),
              eq(validations.automatic, true),
            ),
          )
          .orderBy(validationRounds.id)
          .limit(1);
        if (!activeAutomatic) return;
        const target =
          activeAutomatic.targetKind === "plan" && activeAutomatic.planId !== null
            ? {
                kind: "plan" as const,
                taskId: input.taskId,
                planId: activeAutomatic.planId,
              }
            : activeAutomatic.resultId !== null && activeAutomatic.attemptId !== null
              ? {
                  kind: "result" as const,
                  taskId: input.taskId,
                  resultId: activeAutomatic.resultId,
                  attemptId: activeAutomatic.attemptId,
                }
              : null;
        if (target === null) throw new Error("active validation round has an invalid target");
        cancellation = await discoverPlanDecisionValidationCancellation(tx, {
          roundId: activeAutomatic.roundId,
          target,
          reason: MEMBER_VALIDATION_CANCEL_REASONS.effortOff,
        });
      },
    },
    async (tx) => {
      const [lockedTask] = await tx
        .select()
        .from(tasks)
        .where(
          and(
            taskVisibleToUserSql(userId),
            eq(tasks.id, input.taskId),
            eq(tasks.projectId, input.projectId),
          ),
        )
        .limit(1);
      if (!lockedTask) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
      }
      await recordHumanTaskAction(tx, { taskId: input.taskId, userId });
      if (lockedTask.validationEffort === input.effort) {
        return { changed: false, value: undefined };
      }
      if (lockedTask.validationEffort !== "off" && input.effort === "off") {
        const [activeAutomatic] = await tx
          .select({ id: validationRounds.id })
          .from(validationRounds)
          .innerJoin(validations, eq(validations.roundId, validationRounds.id))
          .where(
            and(
              eq(validationRounds.taskId, input.taskId),
              eq(validationRounds.status, "running"),
              eq(validations.automatic, true),
            ),
          )
          .limit(1);
        if (
          activeAutomatic !== undefined &&
          (cancellation === null || cancellation.round.id !== activeAutomatic.id)
        ) {
          throw new ValidationCancellationConflictError(
            "active automatic validation changed while validation was turned off",
          );
        }
      }
      const [highest] = await tx
        .select({ value: max(validations.number) })
        .from(validations)
        .where(eq(validations.projectId, input.projectId));
      if (lockedTask.validationEffort !== "off" && input.effort === "off") {
        if (cancellation !== null) {
          await projectCurrentValidationRoundCancellation(tx, cancellation);
          await applyLockedValidationCancellation(tx, cancellation);
        }
      }
      await tx
        .update(tasks)
        .set({
          validationEffort: input.effort,
          automaticReverificationCutoffValidationNumber:
            input.effort === "off"
              ? (highest?.value ?? null)
              : lockedTask.validationEffort === "off"
                ? null
                : lockedTask.automaticReverificationCutoffValidationNumber,
        })
        .where(and(eq(tasks.id, input.taskId), taskVisibleToUserSql(userId)));
      return { changed: true, value: undefined };
    },
  );
}

const answerQuestionActionSchema = taskAvailableActionSchema.refine(
  (action) => action.kind === "answer_question",
  "Expected an answer_question action",
);
const dismissQuestionActionSchema = taskAvailableActionSchema.refine(
  (action) => action.kind === "dismiss_question",
  "Expected a dismiss_question action",
);
const abandonActionIdentitySchema = z
  .object({
    kind: z.literal("abandon"),
    ownerKind: z.literal("task"),
    ownerId: z.null(),
  })
  .strict();

// eslint-disable-next-line @typescript-eslint/no-restricted-types -- caught values require narrowing
function throwQuestionActionConflict(error: unknown): never {
  if (
    error instanceof BrowserQuestionActionConflictError ||
    error instanceof StaleTaskStateRevisionError ||
    error instanceof IllegalTaskPhaseTransitionError ||
    error instanceof TaskStateReplayConflictError ||
    error instanceof TaskOwnerMutationConflictError
  ) {
    throw new TRPCError({ code: "CONFLICT", message: error.message });
  }
  throw error;
}

/** One refusal, worded once, for every place an archived failure declines input. */
function archivedTaskInputRefusal(): TRPCError {
  return new TRPCError({
    code: "PRECONDITION_FAILED",
    message: "This task was archived after it failed. Duplicate it to continue.",
  });
}

const workerAgentOverridesSchema = z.record(z.string().min(1), agentConfigSchema);
const workerAgentOverridesInputSchema = workerAgentOverridesSchema.check(
  maxRecordKeys(MAX_AGENT_OVERRIDES),
);
/** The JSON shape JSONB stores: `undefined` fields are dropped. */
function asStoredJson(overrides: object): JsonValue {
  return jsonValueSchema.parse(JSON.parse(JSON.stringify(overrides)));
}

async function closeOpenUserQuestions(tx: Tx, taskId: string): Promise<void> {
  const open = await tx
    .select({ id: todos.id, resolution: todos.resolution, completedAt: todos.completedAt })
    .from(todos)
    .where(
      and(
        eq(todos.taskId, taskId),
        eq(todos.kind, "question"),
        eq(todos.targetType, "user"),
        eq(todos.completed, false),
        isNull(todos.pendingAnswer),
      ),
    )
    .for("update");
  const completedAt = new Date();
  for (const row of open) {
    await closeExactTodoOwner(tx, taskId, {
      todoId: row.id,
      expectedResolution: row.resolution,
      expectedCompletedAt: row.completedAt,
      resolution: USER_QUESTION_CLOSED_BY_CONVERSATION_RESET,
      completedAt,
    });
  }
}

/** Close open user questions when their conversation is deliberately reset. */
async function retireResetUserQuestions(db: AppDb, taskId: string): Promise<void> {
  await commitTaskCardMutation(
    db,
    {
      taskId,
      writerKind: "question",
      entitySources: ["todos.questions"],
      signals: [{ tag: "todoChanged" }, { tag: "userQuestionChanged" }, { tag: "taskChanged" }],
    },
    (tx) => closeOpenUserQuestions(tx, taskId),
  );
}

/** Test-only pause points in `resetConversation`, for race specs. */
export const resetConversationTestHooks: {
  afterAgentRead?: () => Promise<void>;
} = {};

/**
 * Fence the torn-down incarnations of a conversation reset. Under the task
 * lock, every reset agent moves to the next execution generation (CAS on the
 * generation its StopAgent was sent at), so a runtime MCP write from the old
 * process either committed before this transaction or is refused by the
 * generation fence. Open user questions are closed in the same
 * transaction, catching any the old process created before the fence.
 */
async function fenceResetIncarnations(
  db: AppDb,
  taskId: string,
  opts: { retireQuestions: boolean; agents: { id: number; executionGeneration: number }[] },
): Promise<void> {
  if (!opts.retireQuestions && opts.agents.length === 0) return;
  await commitTaskCardMutation(
    db,
    {
      taskId,
      writerKind: "agent",
      entitySources: opts.retireQuestions ? ["agents", "todos.questions"] : ["agents"],
      signals: [
        { tag: "agentChanged" },
        { tag: "taskChanged" },
        ...(opts.retireQuestions
          ? [{ tag: "todoChanged" as const }, { tag: "userQuestionChanged" as const }]
          : []),
      ],
    },
    async (tx) => {
      for (const agent of opts.agents) {
        await tx
          .update(agents)
          .set({ executionGeneration: agent.executionGeneration + 1 })
          .where(
            and(
              eq(agents.id, agent.id),
              eq(agents.taskId, taskId),
              eq(agents.executionGeneration, agent.executionGeneration),
              or(isNull(agents.errorType), ne(agents.errorType, EXECUTION_REPO_INVALIDATED)),
            ),
          );
      }
      if (opts.retireQuestions) await closeOpenUserQuestions(tx, taskId);
    },
  );
}

interface TaskChatInput {
  projectId: string;
  taskId: string;
  text: string;
  commandId: string;
  documentRefs?: string[];
  channelRefs?: ForgeItemIntent[];
  foldInTaskId?: string;
}
interface TaskChatContext {
  db: AppDb;
  session: SessionPayload;
}
interface TaskChatResult {
  ok: boolean;
  delivered: boolean;
  warnings?: string[];
  commandOutcome: CommandOutcome;
}
async function sendTaskChat(ctx: TaskChatContext, input: TaskChatInput): Promise<TaskChatResult> {
  const kind = "sendCoordinatorInput";
  if (!normalizeMarkdown(input.text).trim())
    throw new TRPCError({ code: "BAD_REQUEST", message: "Message cannot be empty" });
  // One collector for the whole command: the admission transaction hands
  // its publications to it, and the flush starts the delivery job before
  // they run.
  return runBrowserCommand(ctx, input, kind, () =>
    withDeferredSpawnDispatch(ctx.db, async () => {
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const channelRefs = [
        ...new Map(
          (input.channelRefs ?? []).map(
            (ref) =>
              [JSON.stringify([ref.host, ref.repoId, ref.targetKind, ref.number]), ref] as const,
          ),
        ).values(),
      ];
      if (channelRefs.length) {
        const { task } = await getTaskForUser(ctx.db, ctx.session.user.id, input.taskId);
        if (task.projectId !== project.id)
          throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
      }
      const forgeAttachments = await channelAttachmentBoundary(() =>
        Promise.all(
          channelRefs.map((expectedTarget) =>
            prepareForgeItemAttachment(ctx.db, {
              projectId: project.id,
              taskId: input.taskId,
              ref: `${expectedTarget.targetKind}/${expectedTarget.number}`,
              expectedTarget,
            }),
          ),
        ),
      );
      const foldInTaskId = input.foldInTaskId;
      const text = normalizeMarkdown(input.text);
      const composerDedupeKey = `composer-input:${ctx.session.user.id}:${input.commandId}`;
      const urlPolicy = getExternalDocumentUrlPolicy();
      const userWire = formatUserWire(ctx.session.user.name);
      const mentionsWritten = parseAgentMentionTargets(text).length > 0;
      // A message that pills another person and names no agent is between people:
      // recorded and notified, never delivered to an agent. A fold-in hands work
      // to the coordinator, so it always delivers.
      const peopleOnly =
        !mentionsWritten &&
        foldInTaskId === undefined &&
        isPeopleAddressed(text, ctx.session.user.id);
      const refInput = {
        kind: "direct_human_message",
        taskId: input.taskId,
        userId: ctx.session.user.id,
        normalizedText: text,
        selectedDocumentRefs: input.documentRefs,
        urlPolicy,
        unresolvable: "throw",
        host: { projectId: project.id, accountId: project.accountId },
      } as const;
      const parsedRefs = extractDirectHumanTaskRefs(refInput);
      const plainDocumentScope =
        !forgeAttachments.length &&
        foldInTaskId === undefined &&
        parsedRefs.every(({ ref }) => ref.kind === "document" || ref.kind === "documentRevision");
      // The revival writer takes the whole task row; nothing else here does.
      const readFullTask = async (tx: Tx) => {
        const [row] = await tx
          .select()
          .from(tasks)
          .where(and(eq(tasks.id, input.taskId), taskVisibleToUserSql(ctx.session.user.id)))
          .limit(1);
        if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
        return row;
      };
      const commit = async (tx: Tx) => {
        const owners = OwnerContext.open(tx);
        const emitted = new EmittedSystemInputs();
        const foldInTarget =
          foldInTaskId === undefined
            ? null
            : await assertFoldInTarget(tx, {
                projectId: project.id,
                parentTaskId: input.taskId,
                followUpTaskId: foldInTaskId,
              });
        // A library document does not bring another task owner into the lock set.
        // Reuse the specialized proof for stand-alone hosts without another kind of input.
        const candidate = plainDocumentScope
          ? await prepareDirectHumanDocumentRefsInTransaction(tx, refInput)
          : null;
        const [standaloneHost] = candidate?.documents.length
          ? await tx
              .select({ id: tasks.id })
              .from(tasks)
              .where(
                and(
                  eq(tasks.id, input.taskId),
                  eq(tasks.projectId, project.id),
                  taskVisibleToUserSql(ctx.session.user.id),
                  isNull(tasks.parentTaskId),
                  isNull(tasks.goalTaskId),
                  isNull(tasks.relatedTaskId),
                  notExists(
                    tx
                      .select({ id: documents.id })
                      .from(documents)
                      .where(
                        and(
                          inArray(
                            documents.id,
                            candidate.documents.map(({ documentId }) => documentId),
                          ),
                          ne(documents.placement, "library"),
                        ),
                      ),
                  ),
                ),
              )
              .limit(1)
          : [];
        const directDocuments =
          standaloneHost || candidate?.documents.length === 0 ? candidate : null;
        const prepared = directDocuments
          ? null
          : await discoverDirectHumanTaskRefsInTransaction(tx, {
              ...refInput,
              extraTaskIds:
                foldInTarget && foldInTaskId
                  ? [foldInTaskId, ...foldInTarget.validatorTaskIds]
                  : undefined,
            });
        // Forge authority participates in the same project batch as the cited sources.
        const forgeProofs = await (async () => {
          if (!prepared) {
            if (!directDocuments) throw new Error("missing chat reference preparation");
            if (directDocuments.documents.length) {
              await lockDocumentMemberProjects(
                tx,
                [
                  project.id,
                  ...directDocuments.documents.map(({ documentProjectId }) => documentProjectId),
                ],
                ctx.session.user.id,
                "attachment task not found",
                [project.accountId],
              );
            } else {
              await lockNormalWorkAccounts(tx, { accountIds: [project.accountId] });
              await lockNormalWorkProjects(tx, [project.id]);
            }
            return [];
          }
          if (!forgeAttachments.length && !foldInTarget) {
            await prelockDirectHumanTaskRefsInTransaction(tx, prepared);
            return [];
          }
          await prepareNormalWorkProjectParticipants(tx, prepared.projectIds, [project.accountId]);
          const proofs = await withNormalWorkProviderPrefix(tx, async () => {
            if (prepared.refs) await lockTaskRefAttachmentAuthorityInTransaction(tx, prepared.refs);
            return acquireForgeAttachmentAuthorities(tx, forgeAttachments, ctx.session.user.id);
          });
          if (foldInTarget && foldInTaskId)
            await prelockFoldInParentInTransaction(
              tx,
              prepared.taskIds,
              foldInTaskId,
              foldInTarget,
            );
          if (prepared.refs) await lockTaskRefAttachmentOwnersInTransaction(tx, prepared.refs);
          return proofs;
        })();
        const lockedTask = await lockTaskOwner(tx, owners, input.taskId, "no_key_update");
        if (
          lockedTask?.projectId !== input.projectId ||
          !isTaskVisibleToUser(lockedTask, ctx.session.user.id)
        )
          throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
        if (lockedTask.errorArchivedAt !== null) {
          if (forgeProofs.length)
            throw new TRPCError({ code: "CONFLICT", message: "task_terminal" });
          throw archivedTaskInputRefusal();
        }

        // A replay cannot acquire an attachment, including a reference that resolved later.
        const [recordedChat] = prepared?.refs
          ? await tx
              .select({ id: events.id })
              .from(events)
              .where(and(eq(events.taskId, input.taskId), eq(events.dedupeKey, composerDedupeKey)))
              .limit(1)
          : [];
        const admission =
          prepared && !recordedChat
            ? await validateDirectHumanTaskRefsInTransaction(tx, prepared, input.taskId)
            : null;
        if (directDocuments?.documents.length) {
          if (lockedTask.parentTaskId !== null || lockedTask.goalTaskId !== null)
            throw new NormalWorkPreparationChangedError();
          await revalidateDirectHumanDocumentRefsInTransaction(tx, refInput, directDocuments);
        }
        // The close can take the card counter only after the joint owner/resource batch.
        const foldIn =
          foldInTarget && foldInTaskId
            ? await closeFoldedFollowUpInTransaction(tx, {
                parentTaskId: input.taskId,
                followUpTaskId: foldInTaskId,
                target: foldInTarget,
                commandId: input.commandId,
              })
            : null;

        const card = await lockTaskCardMutation(
          tx,
          { projectId: input.projectId, taskId: input.taskId, writerKind: "task" },
          { owners },
        );
        // A fresh statement after the lock grant: whatever a competitor
        // committed while this transaction waited is visible here.
        const factsInput = {
          taskId: input.taskId,
          userId: ctx.session.user.id,
          checkAttachmentClaim: (directDocuments?.documents.length ?? 0) > 0,
        };
        let observed = await readTaskOwnerFacts(tx, owners, factsInput);
        if (observed.facts.attachmentHostChanged) throw new NormalWorkPreparationChangedError();
        if (observed.facts.attachmentClaimed)
          throw new McpToolError("Attachment destination is being retained; retry");
        if (
          !peopleOnly &&
          observed.state?.phase === "closed" &&
          observed.state.outcome === "error"
        ) {
          if (forgeProofs.length)
            throw new TRPCError({ code: "CONFLICT", message: "task_terminal" });
          await reviveFailedTaskInTransaction(tx, await readFullTask(tx), {
            participantUserId: ctx.session.user.id,
            userId: ctx.session.user.id,
            source: "user",
            commandId: `composer-revive:${input.commandId}`,
            owners,
          });
          // The reopen invalidated the context; admission reads the reopened rows.
          await lockTaskOwner(tx, owners, input.taskId, "no_key_update");
          observed = await readTaskOwnerFacts(tx, owners, factsInput);
        }
        // Membership read after the task lock: a removed member cannot post.
        if (!observed.facts.memberExists)
          throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
        const mentionTask = mentionsWritten ? await readMentionTask(tx, input.taskId) : null;
        if (mentionsWritten && !mentionTask)
          throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
        const mentions = mentionTask
          ? await resolveChatMentions(tx, mentionTask, text, owners)
          : null;
        const routeMentions = mentions !== null && !mentions.coordinatorAddressed;
        if (
          forgeProofs.length &&
          observed.state?.phase === "closed" &&
          (routeMentions || peopleOnly)
        )
          throw new TRPCError({ code: "CONFLICT", message: "task_terminal" });
        if (routeMentions && mentionTask)
          await assertChatMentionsRoutable(tx, mentionTask, mentions, owners);

        const lockedState = await lockTaskStateOwner(tx, owners, input.taskId, "update");
        const facts = owners.held(tx, "taskFacts", input.taskId, {
          lock: "none",
          fields: ["coordinatorId"],
        });
        const coordId = facts
          ? facts.coordinatorId
          : ((await getCoordinatorAgentForTask(tx, input.taskId))?.id ?? null);
        if (forgeProofs.length && lockedState?.phase === "closed" && coordId === null)
          throw new TRPCError({ code: "CONFLICT", message: "task_terminal" });
        if (!lockedState || coordId === null) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: "Coordinator not found",
          });
        }
        const dedupeKey = composerDedupeKey;
        // A chat in Result review leaves the review in place; the coordinator is told so.
        const resultReview =
          !peopleOnly &&
          lockedState.phase === "assess" &&
          (await readDeliverableReviewOwnerId(tx, input.taskId, lockedState.cycle)) !== null;
        // Only a user-cancelled closure can carry a code-target recovery owner.
        const recoveryFollowup =
          !peopleOnly &&
          lockedState.phase === "closed" &&
          lockedState.outcome === "abandoned" &&
          lockedState.closureCause === "user"
            ? await readCodeTargetRecoveryClosedOwner(tx, input.taskId)
            : null;
        const coordinatorDelivery = !peopleOnly && !routeMentions;
        const followsUp =
          coordinatorDelivery &&
          lockedState.phase === "closed" &&
          (lockedState.outcome === "success" || recoveryFollowup !== null);
        const attachedChannels = [];
        if (forgeProofs.length) {
          const [admitted] = await tx
            .select({ id: events.id })
            .from(events)
            .where(and(eq(events.taskId, input.taskId), eq(events.dedupeKey, dedupeKey)));
          if (!admitted) {
            if (lockedState.phase === "closed" && !followsUp)
              throw new TRPCError({ code: "CONFLICT", message: "task_terminal" });
            for (const [index, prepared] of forgeAttachments.entries()) {
              const proof = forgeProofs[index];
              if (!proof) throw new Error("manual_attachment_proof_missing");
              const attached = await writeForgeItemAttachment(tx, prepared, proof, {
                taskId: input.taskId,
                via: "message",
              });
              attachedChannels.push(attached);
              if (!coordinatorDelivery && attached.created)
                await announceChannelAttached(tx, lockedTask, attached.channelId);
            }
          }
        }
        const insertedEvent = await insertTaskEventRowIfAbsent(tx, {
          owners,
          taskId: input.taskId,
          agentId: peopleOnly ? null : coordId,
          eventType: "UserChat",
          source: "user",
          dedupeKey,
          payload: {
            type: "UserChat",
            commandId: input.commandId,
            command: browserCommandMetadata(input.commandId),
            userId: ctx.session.user.id,
            text,
            ...(peopleOnly ? { audience: "people" as const } : {}),
            ...(attachedChannels.length
              ? {
                  attachedChannelIds: attachedChannels.map(({ channelId }) => channelId),
                  channelAttachmentNotice: attachedChannels
                    .map(({ notice }) => notice)
                    .filter(Boolean)
                    .join("\n\n"),
                }
              : {}),
            ...((
              forgeProofs.length
                ? followsUp
                : !peopleOnly &&
                  lockedState.phase === "closed" &&
                  (lockedState.outcome === "success" || recoveryFollowup !== null)
            )
              ? {
                  followupIntent: {
                    kind: "closed_success_followup" as const,
                    cycle: lockedState.cycle,
                  },
                }
              : {}),
          },
        });
        if (insertedEvent.inserted)
          await recordHumanTaskAction(tx, {
            taskId: input.taskId,
            userId: ctx.session.user.id,
            mentionSource: { markdown: [text] },
          });
        if (insertedEvent.inserted && mentions) {
          await armMentionRoute(tx, {
            taskId: input.taskId,
            cycle: lockedState.cycle,
            eventId: insertedEvent.row.id,
            commandId: input.commandId,
            text,
            userWire,
            userId: ctx.session.user.id,
            mentions,
            witness: await chatMentionWitness(tx, input.taskId, owners),
          });
        }
        if (
          insertedEvent.row?.payload.type === "UserChat" &&
          insertedEvent.row.payload.followupIntent
        )
          await armFollowupRepair(tx, insertedEvent.row.id);
        const event =
          insertedEvent.row ??
          (
            await tx
              .select()
              .from(events)
              .where(and(eq(events.taskId, input.taskId), eq(events.dedupeKey, dedupeKey)))
              .limit(1)
          )[0];
        if (event?.payload.type !== "UserChat" || event.payload.text !== text) {
          throw new TRPCError({
            code: "CONFLICT",
            message: chatCommandReuseMessage(input.commandId, event),
          });
        }
        const closedSuccessFollowup =
          event.payload.followupIntent?.kind === "closed_success_followup";
        const followupAlreadyEnqueued = event.followupInputEnqueuedAt !== null;
        const notificationId = closedSuccessFollowup
          ? `successful-followup-chat:${event.id}`
          : `composer-input:${event.id}`;
        // A just-inserted event has a fresh id, so no input can carry its notification id.
        const [existing] = insertedEvent.inserted
          ? []
          : await tx
              .select({ id: pendingAgentInputs.id })
              .from(pendingAgentInputs)
              .where(eq(pendingAgentInputs.notificationId, notificationId))
              .limit(1);
        // A routed mention message reaches the coordinator only as a summary
        // notice, written after this transaction by `routeChatMentions`.
        // A cancelled task without a recovery owner owes no chat delivery.
        let inputRefused = false;
        let rowId =
          routeMentions || peopleOnly
            ? undefined
            : (existing?.id ??
              (closedSuccessFollowup && !followupAlreadyEnqueued ? notificationId : undefined));
        const deferNotices = !routeMentions && !peopleOnly && !rowId;
        const attachmentNotices = !insertedEvent.inserted
          ? []
          : prepared
            ? await applyDirectHumanTaskRefsInTransaction(tx, {
                prepared,
                admission,
                emitted,
                taskId: input.taskId,
                deferNotices,
              })
            : directDocuments?.documents.length
              ? await attachDirectHumanDocumentRefsInTransaction(tx, {
                  ...refInput,
                  prepared: directDocuments,
                  emitted,
                  deferNotices,
                })
              : [];
        if (routeMentions || peopleOnly) {
          if (insertedEvent.inserted) await demandTaskCardUpsert(tx, card);
          else await cancelTaskCardMutation(tx, card);
        } else if (deferNotices && insertedEvent.inserted) {
          const agentPayload = formatUserChatInput(event, userWire, {
            resultReview,
          });
          // The message carries `text` verbatim inside its envelope.
          const coveredAttachmentNotices =
            await reserveUncitedDocumentAttachmentNoticesInTransaction(
              tx,
              attachmentNotices,
              emitted,
              { authoredText: text, delivered: { targetAgentId: coordId, text } },
            );
          const inserted = await insertPendingAgentInput(
            tx,
            {
              id: ulid(),
              taskId: input.taskId,
              targetAgentId: coordId,
              payload: agentPayload,
              kind: "user_chat",
              triggeringEventId: event.id,
              notificationId,
              coveredAttachmentNotices,
            },
            { coveredByEventId: event.id },
            { owners },
          );
          rowId = inserted.row?.id;
          inputRefused = inserted.refused === "task_closed";
          if (!inserted.row)
            await restoreCoveredAttachmentNoticesInTransaction(
              tx,
              coveredAttachmentNotices,
              emitted,
            );
          // The owner card refill below reads every field; declared here, the
          // attachment source rides in this commit's frame instead of a refill
          // transaction of its own.
          for (const notice of attachmentNotices)
            if (notice.publicationOwner !== "creation")
              await declareTaskEntitySources(tx, notice.taskId, ["task_attachments"]);
          // This commit's browser publications wait for the row's SendInput frame.
          if (inserted.row)
            collectPublicationGate(tx, { agentId: coordId, triggeringEventId: event.id });
          // The pending insert holds the coordinator FOR UPDATE in this context.
          const coord = await heldOrLockAgentForInput(tx, owners, coordId);
          if (!coord) throw new Error("coordinator disappeared under its row lock");
          await resetCounterForUserActionInTransaction(tx, coord, {
            commandId: `composer:${input.commandId}`,
            owners,
          });
          await demandTaskCardUpsert(tx, card);
        } else if (closedSuccessFollowup && insertedEvent.inserted) {
          await demandTaskCardUpsert(tx, card);
        } else {
          await cancelTaskCardMutation(tx, card);
        }
        // System inputs this commit emitted publish in its publication group.
        emitted.collectIn(tx);
        return {
          emitted,
          attachmentNotices,
          mentions,
          routeMentions,
          coordId,
          event,
          rowId,
          notificationId,
          foldIn,
          inserted: insertedEvent.inserted,
          inputAlreadyEnqueued: followupAlreadyEnqueued && existing === undefined,
          inputRefused,
          closedSuccess:
            closedSuccessFollowup &&
            lockedState.phase === "closed" &&
            (lockedState.outcome === "success" || recoveryFollowup !== null),
          cycle: lockedState.cycle,
          resultReview,
        };
      };
      const committed = await channelAttachmentBoundary(() =>
        retryWhileBusy(() => withLifecyclePolicyRetry(ctx.db, () => ctx.db.transaction(commit)), {
          isBusy: (error) => error instanceof NormalWorkPreparationChangedError,
        }),
      );
      const { emitted, attachmentNotices, mentions, routeMentions } = committed;
      const foldInClose = committed.foldIn;
      if (foldInClose) {
        runAfterCommit(ctx.db, "fold-in follow-up close", async (db) => {
          await finishFoldedFollowUp(db, foldInClose);
        });
      }
      await emitted.publish(ctx.db);
      // With a coordinator row the chat delivery below drains the coordinator's
      // queue, notice rows included, in one pass, and the commit's frame carries
      // the attachment source: nothing is left to do here.
      if (
        attachmentNotices.length &&
        (committed.rowId === undefined || routeMentions || committed.closedSuccess)
      ) {
        const notices = attachmentNotices;
        runAfterCommit(ctx.db, "chat document attachment notices", async (db) => {
          await dispatchDocumentAttachmentNotices(db, notices);
        });
      }
      const routeAdmittedMentions = async (db: typeof ctx.db) => {
        const [effect] = await db
          .select({ id: taskEffects.id })
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.taskId, input.taskId),
              eq(
                taskEffects.originKey,
                stableTaskEffectOriginKey("chat_mentions", committed.event.id),
              ),
              eq(taskEffects.effectKind, "chat_mention_route"),
            ),
          )
          .limit(1);
        if (effect)
          await runEffectSweep(db, {
            kinds: NORMAL_RUNTIME_EFFECT_KINDS,
            effectIds: [effect.id],
            limit: 1,
          });
      };
      if (mentions && (routeMentions || !committed.rowId)) {
        runAfterCommit(ctx.db, "chat mention routing", routeAdmittedMentions);
      }
      if (routeMentions) return { ok: true as const, delivered: false, warnings: [] as string[] };
      if (peopleOnly) return { ok: true as const, delivered: false };
      if (!committed.rowId) {
        return {
          ok: true as const,
          delivered: !committed.inputAlreadyEnqueued && !committed.inputRefused,
        };
      }
      const pendingInputId = committed.rowId;
      const gateRow = { agentId: committed.coordId, triggeringEventId: committed.event.id };
      const deliverChat = async (db: typeof ctx.db): Promise<DeliveryResult | undefined> => {
        if (mentions) await routeAdmittedMentions(db);
        if (committed.closedSuccess) {
          const agentPayload = formatUserChatInput(committed.event, userWire);
          // The admission held no full task or coordinator row; the reopen reads its own.
          const [task] = await db
            .select()
            .from(tasks)
            .where(and(eq(tasks.id, input.taskId), taskVisibleToUserSql(ctx.session.user.id)))
            .limit(1);
          const coord = await getCoordinatorAgentForTask(db, input.taskId);
          if (!task || !coord) return;
          const followup = await maybeReopenCoordinatorForFollowup(db, task, project, coord, {
            userId: ctx.session.user.id,
            source: "user",
            pendingUserChat: {
              id: pendingInputId,
              notificationId: committed.notificationId,
              triggeringEventId: committed.event.id,
              userText: agentPayload,
              defaultBranch: hasRepo(project) ? taskBaseBranch(task, requireRepo(project)) : null,
            },
          });
          if (followup.outcome !== "reopened" && followup.outcome !== "already_open") {
            return;
          }
          if (followup.inputAlreadyEnqueued) {
            return;
          }
          if (followup.spawnFailed) return;
          const deliveryPayload =
            followup.newBranch.length === 0
              ? agentPayload
              : formatFollowupHeader({
                  codeTargetBranch: task.codeTarget?.branch,
                  prRef: followup.prRef,
                  prUrl: followup.prUrl,
                  newBranch: followup.newBranch,
                  defaultBranch: hasRepo(project)
                    ? taskBaseBranch(task, requireRepo(project))
                    : null,
                  userText: agentPayload,
                });
          return prepareAndDeliverPayloadWithUploads(db, {
            kind: "user_chat",
            taskId: input.taskId,
            targetAgentId: followup.freshCoord.id,
            payload: deliveryPayload,
            interruptAfterInput: false,
            recordSystemInput: false,
            triggeringEventId: committed.event.id,
            notificationId: committed.notificationId,
            reservedNotificationId: committed.notificationId,
            pendingInputId: committed.rowId,
          });
        }
        return prepareAndDeliverPayloadWithUploads(db, {
          kind: "user_chat",
          taskId: input.taskId,
          targetAgentId: committed.coordId,
          payload: formatUserChatInput(committed.event, userWire, {
            resultReview: committed.resultReview,
          }),
          interruptAfterInput: false,
          recordSystemInput: false,
          triggeringEventId: committed.event.id,
          notificationId: committed.notificationId,
          reservedNotificationId: committed.notificationId,
          pendingInputId: committed.rowId,
        });
      };
      runAfterCommit(ctx.db, "coordinator chat delivery", (db) =>
        // The drain lanes carry the row's publication gate onto their jobs.
        runWithPublicationGateKeys([publicationGateKey(gateRow)], async () => {
          let result: DeliveryResult | undefined;
          try {
            result = await deliverChat(db);
          } catch (error) {
            notePendingInputOutcome(gateRow, "rejected");
            throw error;
          }
          // A send released the gate at its frame; any other settlement releases it here.
          if (result?.outcome === "queued") notePendingInputOutcome(gateRow, "queued_for_wake");
          else if (result?.outcome === "dropped") notePendingInputOutcome(gateRow, "dropped");
          else if (result === undefined) notePendingInputOutcome(gateRow, "rejected");
        }),
      );
      return { ok: true as const, delivered: false };
    }),
  );
}

/** Task privacy precedes retained replay; membership applies to fresh admission. */
function taskExecutionCommand(paused: boolean) {
  return browserCommandProcedure
    .input(
      z.strictObject({
        projectId: z.string().min(1),
        taskId: z.string().min(1),
        commandId: commandIdSchema,
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const [task] = await ctx.db
        .select({ id: tasks.id })
        .from(tasks)
        .where(
          and(
            eq(tasks.id, input.taskId),
            eq(tasks.projectId, input.projectId),
            taskVisibleToUserSql(ctx.session.user.id),
          ),
        )
        .limit(1);
      if (!task) throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
      return runBrowserCommand(ctx, input, paused ? "pauseTask" : "resumeTask", async () => {
        await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
        try {
          await (paused ? pauseTaskExecution : resumeTaskExecution)(ctx.db, {
            taskId: input.taskId,
            userId: ctx.session.user.id,
            commandId: input.commandId,
          });
          return { ok: true as const, paused };
        } catch (error) {
          if (error instanceof TaskResumeCapacityError)
            throw new TRPCError({
              code: "PRECONDITION_FAILED",
              message: error.message,
              cause: error,
            });
          if (error instanceof TaskExecutionCommandError)
            throw new TRPCError({
              code: error.code === "invalid_state" ? "BAD_REQUEST" : "CONFLICT",
              message: error.message,
              cause: error,
            });
          throw error;
        }
      });
    });
}

export const taskOrchestrationRouter = router({
  pauseTask: taskExecutionCommand(true),
  resumeTask: taskExecutionCommand(false),
  createManager: browserCommandProcedure
    .input(
      z.strictObject({
        projectId: z.string().min(1),
        commandId: commandIdSchema,
        /** Becomes the task's content; its first line is the title. */
        brief: z.string().min(1).max(65535),
        draftId: z.uuid().optional(),
        documentRefs: documentRefsInputSchema.optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const brief = normalizeMarkdown(input.brief).trim();
      if (!brief) throw new TRPCError({ code: "BAD_REQUEST", message: "Brief cannot be empty" });
      await assertTrpcMarkdownDiagrams([{ field: "brief", markdown: brief }]);
      const result = await createManagerTask(
        ctx.db,
        {
          projectId: input.projectId,
          userId: ctx.session.user.id,
          creationCommandId: managerCreationCommand(ctx.session.user.id, input.commandId),
          requestHash: browserCommandRequestHash(input),
          brief,
          documentRefs: input.documentRefs,
        },
        input.draftId === undefined
          ? undefined
          : async (tx, task) => {
              const scope = and(
                eq(uploads.projectId, input.projectId),
                eq(uploads.draftId, input.draftId ?? ""),
                eq(uploads.uploadedBy, ctx.session.user.id),
              );
              const referenced = extractUploadIds(brief);
              if (referenced.length > 0)
                await tx
                  .update(uploads)
                  .set({ taskId: task.id, draftId: null })
                  .where(and(scope, inArray(uploads.id, referenced)));
              await deleteUploads(tx, scope);
            },
      );
      return {
        taskId: result.task.id,
        number: result.task.number,
        commandOutcome: {
          kind: "createManager" as const,
          commandId: input.commandId,
          replayed: result.replayed,
          committedVersion: null,
          state: "accepted" as const,
          settleBy: "slice" as const,
        },
      };
    }),

  closeConversation: browserCommandProcedure
    .input(
      z.strictObject({
        projectId: z.string().min(1),
        taskId: z.string().min(1),
        commandId: commandIdSchema,
        action: taskAvailableActionSchema,
      }),
    )
    .mutation(({ ctx, input }) =>
      runBrowserCommand(ctx, input, "closeConversation", () =>
        closeConversationAsMember(ctx.db, { ...input, userId: ctx.session.user.id }),
      ),
    ),

  updateStatus: protectedProcedure
    .input(
      z
        .object({
          projectId: z.string().min(1),
          id: z.string().min(1),
          commandId: z.string().min(1).max(512),
          action: abandonActionIdentitySchema,
          /**
           * Cancel only a task still in this phase: a cross-project move must
           * never stop a run someone started meanwhile. Checked again against
           * the locked state row; Archive omits it.
           */
          expectedPhase: z.literal("setup").optional(),
          /**
           * What a cross-project move copied: cancel only while the source
           * still has exactly this identity, text revision and plan approval.
           * Checked against the locked task row together with `expectedPhase`.
           */
          expectedSource: z
            .object({
              kind: z.string().min(1),
              workflowId: z.string().min(1).nullable(),
              deliveryCode: z.enum(["required", "not_required"]),
              textSeq: z.number().int().nonnegative(),
              requirePlanApproval: z.boolean(),
            })
            .strict()
            .optional(),
        })
        .strict()
        .refine(
          (input) => input.expectedSource === undefined || input.expectedPhase !== undefined,
          {
            message: "expectedSource needs expectedPhase",
            path: ["expectedSource"],
          },
        ),
    )
    .mutation(async ({ ctx, input }) => {
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const [task] = await ctx.db
        .select()
        .from(tasks)
        .where(and(eq(tasks.id, input.id), taskVisibleToUserSql(ctx.session.user.id)))
        .limit(1);
      if (task?.projectId !== input.projectId) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
      }
      const [recordedLifecycle] = await ctx.db
        .select({
          eventType: events.eventType,
          source: events.source,
          lifecycleTaskId: events.lifecycleTaskId,
          payload: events.payload,
        })
        .from(events)
        .where(
          and(
            eq(events.taskId, input.id),
            eq(events.dedupeKey, `task-lifecycle-command:${input.commandId}`),
          ),
        )
        .limit(1);
      if (recordedLifecycle !== undefined) {
        if (
          recordedLifecycle.eventType !== "TaskCancelled" ||
          recordedLifecycle.source !== "user" ||
          recordedLifecycle.lifecycleTaskId !== input.id ||
          recordedLifecycle.payload.type !== "TaskCancelled" ||
          recordedLifecycle.payload.cause !== "user"
        ) {
          throw new TRPCError({
            code: "CONFLICT",
            message: `Command ${input.commandId} was already used for ${recordedLifecycle.eventType} (${recordedLifecycle.source})`,
          });
        }
        return { ...task, outcome: "abandoned" as const };
      }
      // A retry of an archive that completed the task through its merged
      // pull request replays through that receipt, not the abandon fact.
      const archiveDeliveryId = `provider-status:archive:${input.id}:${input.commandId}`;
      const [archiveReceipt] = await ctx.db
        .select({
          ingressLifecycleEventId: providerEventReceipts.ingressLifecycleEventId,
          resolution: providerEventReceipts.resolution,
        })
        .from(providerEventReceipts)
        .where(
          and(
            eq(providerEventReceipts.projectId, input.projectId),
            eq(providerEventReceipts.deliveryId, archiveDeliveryId),
          ),
        )
        .limit(1);
      if (archiveReceipt !== undefined) {
        // Only a receipt that closed the task replays as a completion; a
        // recorded but ignored or unmatched one never completed anything.
        if (
          archiveReceipt.ingressLifecycleEventId === null ||
          archiveReceipt.resolution === "ignored"
        ) {
          throw new TRPCError({
            code: "CONFLICT",
            message: `Archive command ${input.commandId} was recorded as ${archiveReceipt.resolution} and did not close the task`,
          });
        }
        return { ...task, outcome: "success" as const };
      }

      const state = await resolveTaskState(ctx.db, input.id);
      if (state === null) throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
      const offered = state.availableActions.some(
        (candidate) =>
          candidate.kind === input.action.kind &&
          candidate.ownerKind === input.action.ownerKind &&
          candidate.ownerId === input.action.ownerId,
      );
      if (state.phase === "closed") {
        throw new TRPCError({
          code: "CONFLICT",
          message: `${input.action.kind} is no longer offered: task is already closed (${state.outcome ?? "no outcome"})`,
        });
      }
      const { expectedPhase, expectedSource } = input;
      const sourceUnchanged = (current: typeof task) =>
        expectedSource === undefined ||
        (current.kind === expectedSource.kind &&
          current.workflowId === expectedSource.workflowId &&
          current.deliveryCode === expectedSource.deliveryCode &&
          current.textSeq === expectedSource.textSeq &&
          current.requirePlanApproval === expectedSource.requirePlanApproval);
      if (!sourceUnchanged(task)) {
        throw new TRPCError({
          code: "CONFLICT",
          message: `${input.action.kind} is no longer offered: task changed since it was read`,
        });
      }
      if (expectedPhase !== undefined && state.phase !== expectedPhase) {
        throw new TRPCError({
          code: "CONFLICT",
          message: `${input.action.kind} is no longer offered: task is in ${state.phase}, not ${expectedPhase}`,
        });
      }
      if (!offered) {
        const offeredKinds = state.availableActions.map((candidate) => candidate.kind);
        throw new TRPCError({
          code: "CONFLICT",
          message: `${input.action.kind} is no longer offered: task is in ${state.phase} (offered: ${offeredKinds.length > 0 ? offeredKinds.join(", ") : "none"})`,
        });
      }

      // Archiving a task whose pull request the provider reports as merged
      // completes it through the provider-merge ingress instead of abandoning
      // it, unless an earlier cycle already consumed that merge. The provider
      // is asked live; an unreadable status refuses the archive rather than
      // guessing. A setup-only cancel has no pull request and never takes
      // this path: its guard lives on the abandon close below.
      const merge =
        expectedPhase === undefined
          ? {
              repository: await ctx.db.transaction((tx) =>
                freezeProviderTerminalRepository(tx, project.id, project),
              ),
              status: await readArchivePullRequestMerge(ctx.db, project, task, state.cycle, {
                userId: ctx.session.user.id,
              }),
            }
          : null;
      if (merge !== null && merge.status !== null) {
        const { repository, status: mergedStatus } = merge;
        const gitProvider = project.gitProvider;
        if (gitProvider === null) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: "Project has no git provider",
          });
        }
        const ingested = await ingestProviderTerminalEvent(ctx.db, {
          ...providerStatusTerminalInput({
            repository,
            projectId: project.id,
            provider: gitProvider,
            commandRowId: input.commandId,
            taskId: task.id,
            providerPullRequestId: mergedStatus.id,
            number: mergedStatus.number,
            headBranch: mergedStatus.headBranch,
            terminalHeadSha: mergedStatus.headSha,
            mergeCommitSha: mergedStatus.mergeCommitSha,
            occurredAt: mergedStatus.mergedAt,
            deliveryId: archiveDeliveryId,
          }),
          participantUserId: ctx.session.user.id,
        });
        // The merge fact must close this task through this command; a task
        // closed meanwhile, or a receipt the reducer ignored, is not a completion
        // this archive can claim.
        if (!ingested.applied || ingested.ingressLifecycleEventId === null) {
          throw new TRPCError({
            code: "CONFLICT",
            message: `Pull request #${String(mergedStatus.number)} merge did not close this task (task closed meanwhile or merge receipt ignored)`,
          });
        }
        const [completed] = await ctx.db
          .select()
          .from(tasks)
          .where(and(eq(tasks.id, input.id), taskVisibleToUserSql(ctx.session.user.id)))
          .limit(1);
        if (!completed) throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
        return { ...completed, outcome: "success" as const };
      }

      try {
        await runGuardedTerminalCommand(ctx.db, {
          participantUserId: ctx.session.user.id,
          beforeTaskLock: async (tx) => {
            if (task.parentTaskId !== null) {
              await acquireGoalChildEntry(tx, task.id, task.parentTaskId);
            }
          },
          taskId: input.id,
          commandId: input.commandId,
          ingress: "browser",
          actionOwner: { ownerKind: "task", ownerId: null },
          proposal: {
            type: "close",
            fromPhase: state.phase,
            closure: { outcome: "abandoned", cause: "user" },
          },
          ...(expectedPhase !== undefined
            ? {
                precondition: (_tx, locked) =>
                  Promise.resolve(
                    locked.state.phase === expectedPhase && sourceUnchanged(locked.task),
                  ),
              }
            : {}),
        });
      } catch (error) {
        if (
          error instanceof TerminalPreconditionFailedError ||
          (error instanceof Error && error.name === "TerminalPreconditionFailedError")
        ) {
          throw new TRPCError({
            code: "CONFLICT",
            message: `${input.action.kind} is no longer offered: task left ${expectedPhase ?? "its phase"} or changed since it was read`,
            cause: error,
          });
        }
        if (error instanceof Error && isExactTaskActionConflict(error)) {
          throw new TRPCError({ code: "CONFLICT", message: error.message, cause: error });
        }
        throw error;
      }
      await finalizeCancel(ctx.db, task, project.repoUrl);
      const [updated] = await ctx.db
        .select()
        .from(tasks)
        .where(and(eq(tasks.id, input.id), taskVisibleToUserSql(ctx.session.user.id)))
        .limit(1);
      if (!updated) throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
      return { ...updated, outcome: "abandoned" as const };
    }),

  /**
   * The user closing the book on a task that failed. Terminal: an archived
   * failure never reopens, never respawns, never revives from chat or Slack —
   * `duplicate_as_new` is the way forward. Shaped like `updateStatus` because
   * it is the same kind of thing: a rendered, revision-bound task action.
   *
   * The marker rides inside the kernel command rather than a plain UPDATE.
   * `availableActions` reads it, and the wire contract promises that an equal
   * revision means an equal action set, so it may not move on its own.
   *
   * The command also retires the task's exact agent rows in that transaction.
   * The task and agent owner locks serialize this with concurrent spawns.
   */
  archiveFailure: protectedProcedure
    .input(
      z
        .object({
          projectId: z.string().min(1),
          id: z.string().min(1),
          commandId: z.string().min(1).max(512),
          action: taskAvailableActionSchema,
        })
        .strict(),
    )
    .mutation(async ({ ctx, input }) => {
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const [task] = await ctx.db
        .select()
        .from(tasks)
        .where(and(eq(tasks.id, input.id), taskVisibleToUserSql(ctx.session.user.id)))
        .limit(1);
      if (task?.projectId !== input.projectId) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
      }
      if (
        input.action.kind !== "archive_failure" ||
        input.action.ownerKind !== "task" ||
        input.action.ownerId !== null
      ) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "archiveFailure accepts the rendered archive action only",
        });
      }

      const state = await resolveTaskState(ctx.db, input.id);
      if (!state) throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
      bindExactTaskAction(state, input.action);
      let archived: Awaited<ReturnType<typeof archiveFailedTaskClosure>>;
      try {
        archived = await archiveFailedTaskClosure(ctx.db, {
          actorUserId: ctx.session.user.id,
          taskId: input.id,
          projectId: input.projectId,
          repoUrl: project.repoUrl,
          commandId: input.commandId,
          ingress: "browser",
          actionOwner: { ownerKind: "task", ownerId: null },
        });
      } catch (error) {
        if (error instanceof Error && isExactTaskActionConflict(error)) {
          throw new TRPCError({ code: "CONFLICT", message: error.message });
        }
        throw error;
      }
      switch (archived.outcome) {
        case "archived":
        case "replayed":
          return { ok: true as const };
        case "stale":
          throw new TRPCError({ code: "CONFLICT", message: archived.reason });
        case "refused":
          // The rendered action is the client's proof that this was offered, so
          // a refusal here means the state moved underneath it.
          throw new TRPCError({ code: "CONFLICT", message: archived.reason });
      }
    }),

  /**
   * The user retrying a failed task without a message. Reopens the error
   * closure to the phase it failed from; a task that failed before start
   * retries canonical first start.
   */
  retryFailure: protectedProcedure
    .input(
      z
        .object({
          projectId: z.string().min(1),
          id: z.string().min(1),
          commandId: z.string().min(1).max(512),
          action: taskAvailableActionSchema,
        })
        .strict(),
    )
    .mutation(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const [task] = await ctx.db
        .select()
        .from(tasks)
        .where(and(eq(tasks.id, input.id), taskVisibleToUserSql(ctx.session.user.id)))
        .limit(1);
      if (task?.projectId !== input.projectId) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
      }
      if (
        input.action.kind !== "retry_error" ||
        input.action.ownerKind !== "task" ||
        input.action.ownerId !== null
      ) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "retryFailure accepts the rendered retry action only",
        });
      }
      const state = await resolveTaskState(ctx.db, input.id);
      if (!state) throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
      bindExactTaskAction(state, input.action);
      const outcome = await resumeTaskFromFailed(ctx.db, input.id, {
        participantUserId: ctx.session.user.id,
        userId: ctx.session.user.id,
        source: "user",
        commandId: input.commandId,
      });
      switch (outcome) {
        case "reopened":
        case "lost_race":
          return { ok: true as const };
        case "archived":
          throw new TRPCError({ code: "CONFLICT", message: "Archived failures cannot be retried" });
        case "not_applicable": {
          const current = await resolveTaskState(ctx.db, input.id);
          if (current === null)
            throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
          throw new TRPCError({
            code: "CONFLICT",
            message:
              current.phase === "closed" && current.outcome === "error"
                ? "Task failed without a recorded failure to retry"
                : `Task is ${current.phase === "closed" ? `closed (${current.outcome ?? "no outcome"})` : `in ${current.phase}`}; only a failed task can be retried`,
          });
        }
      }
    }),
  setWorkflowId: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        taskId: z.string().min(1),
        workflowId: z.string().min(1).nullable(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const [ownedTask] = await ctx.db
        .select({ projectId: tasks.projectId })
        .from(tasks)
        .where(and(eq(tasks.id, input.taskId), taskVisibleToUserSql(ctx.session.user.id)))
        .limit(1);
      if (ownedTask?.projectId !== input.projectId) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
      }
      await commitTaskCardMutation(
        ctx.db,
        {
          taskId: input.taskId,
          projectId: input.projectId,
          writerKind: "task",
          signals: [{ tag: "taskChanged" }],
        },
        async (tx) => {
          const rows = await tx
            .select()
            .from(tasks)
            .where(and(eq(tasks.id, input.taskId), taskVisibleToUserSql(ctx.session.user.id)))
            .limit(1)
            .for(TASK_ROW_LOCK);
          const task = rows[0];
          if (task?.projectId !== input.projectId) {
            throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
          }
          const state = await resolveTaskState(tx, input.taskId);
          if (state === null) {
            throw new Error("Existing task is missing authoritative state");
          }
          if (state.phase === "closed") {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: "Cannot change workflow of a finished task",
            });
          }
          if (input.workflowId != null) {
            const wf = await lockWorkflowForKind(tx, input.workflowId, "share");
            if (wf?.projectId !== input.projectId) {
              throw new TRPCError({
                code: "BAD_REQUEST",
                message: `Workflow ${input.workflowId} is not in this project`,
              });
            }
            assertGeneralWorkflow(wf);
            if (wf.deletedAt != null) {
              throw new TRPCError({
                code: "BAD_REQUEST",
                message: `Workflow "${wf.name}" is archived`,
              });
            }
            // Task kind is a creation-time snapshot. Reassignment may not silently
            // reinterpret it by moving it between standard/goal/collab workflows.
            if (!isTaskKindCompatibleWithWorkflow(task.kind, wf)) {
              throw new TRPCError({
                code: "BAD_REQUEST",
                message: `A ${task.kind} task cannot use ${resolveTaskKindForWorkflow(wf)} workflow "${wf.name}"`,
              });
            }
          } else if (task.kind === "goal" || task.kind === "collab" || task.kind === "manager") {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: `${task.kind} tasks require a matching workflow`,
            });
          }
          const preferredEffort = await preferredValidationEffort(tx, {
            userId: ctx.session.user.id,
            taskId: task.id,
            kind: task.kind,
            deliveryCode: task.deliveryCode,
            currentEffort: task.validationEffort,
            workflowId: input.workflowId,
          });
          await recordHumanTaskAction(tx, { taskId: input.taskId, userId: ctx.session.user.id });
          await tx
            .update(tasks)
            .set({
              workflowId: input.workflowId,
              ...(preferredEffort !== null
                ? {
                    validationEffort: preferredEffort,
                    automaticReverificationCutoffValidationNumber: null,
                  }
                : {}),
            })
            .where(and(eq(tasks.id, input.taskId), taskVisibleToUserSql(ctx.session.user.id)));
        },
      );
    }),

  setRequirePlanApproval: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        taskId: z.string().min(1),
        requirePlanApproval: z.boolean(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const rows = await ctx.db
        .select()
        .from(tasks)
        .where(and(eq(tasks.id, input.taskId), taskVisibleToUserSql(ctx.session.user.id)))
        .limit(1);
      const task = rows[0];
      if (task?.projectId !== input.projectId) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
      }
      await commitTaskCardMutation(
        ctx.db,
        {
          taskId: input.taskId,
          projectId: input.projectId,
          writerKind: "task",
          signals: [{ tag: "taskChanged" }],
        },
        async (tx) => {
          const [current] = await tx
            .select()
            .from(tasks)
            .where(and(eq(tasks.id, input.taskId), taskVisibleToUserSql(ctx.session.user.id)))
            .for("no key update")
            .limit(1);
          if (!current) throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
          // A collab's start mode follows its approval, but only before it
          // starts: a started task keeps the lifecycle it began with.
          const collabSetup =
            current.kind === "collab" &&
            (await resolveTaskState(tx, current.id))?.phase === "setup";
          await recordHumanTaskAction(tx, { taskId: input.taskId, userId: ctx.session.user.id });
          await tx
            .update(tasks)
            .set(
              taskPolicyForIdentity(current, {
                planApproval: input.requirePlanApproval,
                ...(collabSetup ? { startMode: collabStartMode(input.requirePlanApproval) } : {}),
              }),
            )
            .where(and(eq(tasks.id, input.taskId), taskVisibleToUserSql(ctx.session.user.id)));
        },
      );
    }),

  setRunDevServer: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        taskId: z.string().min(1),
        runDevServer: z.boolean(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const rows = await ctx.db
        .select()
        .from(tasks)
        .where(and(eq(tasks.id, input.taskId), taskVisibleToUserSql(ctx.session.user.id)))
        .limit(1);
      const task = rows[0];
      if (task?.projectId !== input.projectId) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
      }
      if (task.deliveryCode === "not_required") {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Answer tasks do not support a dev server",
        });
      }
      const nudge = await commitTaskCardMutation(
        ctx.db,
        {
          taskId: input.taskId,
          projectId: input.projectId,
          writerKind: "task",
          signals: [{ tag: "taskChanged" }],
        },
        async (tx) => {
          const [previous] = await tx
            .select({ runDevServer: tasks.runDevServer })
            .from(tasks)
            .where(and(eq(tasks.id, input.taskId), taskVisibleToUserSql(ctx.session.user.id)))
            .for(TASK_ROW_LOCK)
            .limit(1);
          await recordHumanTaskAction(tx, { taskId: input.taskId, userId: ctx.session.user.id });
          await tx
            .update(tasks)
            .set({ runDevServer: input.runDevServer })
            .where(and(eq(tasks.id, input.taskId), taskVisibleToUserSql(ctx.session.user.id)));
          if (!previous || previous.runDevServer === input.runDevServer) return null;
          // Turning preview on in a Result review reminds the coordinator now;
          // turning it off withdraws a reminder that has not been sent yet. A
          // row already claimed for dispatch is refused by the delivery fence,
          // which rereads this flag under the task lock.
          if (input.runDevServer) return admitRunDevServerNudge(tx, input.taskId);
          await terminallyRemovePendingInputsMatching(tx, {
            where: and(
              eq(pendingAgentInputs.taskId, input.taskId),
              eq(pendingAgentInputs.kind, "run_dev_server_nudge"),
              isNull(pendingAgentInputs.dispatchClaimedAt),
            ),
            reason: "dropped",
            cause: "refused",
          });
          return null;
        },
      );
      if (nudge) await dispatchRunDevServerNudge(ctx.db, nudge);
    }),

  setValidationEffort: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        taskId: z.string().min(1),
        effort: validationEffortSchema,
      }),
    )
    .mutation(async ({ ctx, input }) => {
      try {
        await applyValidationEffort(ctx.db, ctx.session.user.id, input);
      } catch (error) {
        if (error instanceof ValidationCancellationConflictError) {
          throw new TRPCError({ code: "CONFLICT", message: error.message });
        }
        throw error;
      }
    }),

  /**
   * Per-child validation effort overrides on a goal or collab task, keyed by
   * child workflow id (`tasks.goalChildValidationEffort` jsonb): `create_child`
   * consults the map instead of the creator's preferred effort. `effort: null`
   * deletes the key; the map is nulled when it empties. The read, kind check
   * and single-key merge run under the task lock, so concurrent edits of two
   * workflows both land and a kind switch is never undone by a stale view.
   */
  setGoalChildValidationEffort: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        taskId: z.string().min(1),
        workflowId: z.string().min(1),
        effort: validationEffortSchema.nullable(),
        // The parent kind the control was built for. Absent keeps the goal
        // contract: only a goal accepts the edit.
        parentKind: z.enum(["goal", "collab"]).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const [visible] = await ctx.db
        .select({ projectId: tasks.projectId })
        .from(tasks)
        .where(and(eq(tasks.id, input.taskId), taskVisibleToUserSql(ctx.session.user.id)))
        .limit(1);
      if (visible?.projectId !== input.projectId) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
      }
      await commitTaskCardMutation(
        ctx.db,
        {
          taskId: input.taskId,
          projectId: input.projectId,
          writerKind: "task",
          signals: [{ tag: "taskChanged" }],
        },
        async (tx) => {
          const [task] = await tx
            .select()
            .from(tasks)
            .where(and(eq(tasks.id, input.taskId), taskVisibleToUserSql(ctx.session.user.id)))
            .limit(1)
            .for(TASK_ROW_LOCK);
          if (task?.projectId !== input.projectId) {
            throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
          }
          const changedElsewhere = () =>
            new TRPCError({
              code: "CONFLICT",
              message:
                "Subtask workflow settings changed in another view. Review the current settings and try again.",
            });
          // A view that names its parent kind conflicts with any other kind;
          // an unqualified (goal-contract) request keeps its BAD_REQUEST.
          if (input.parentKind && input.parentKind !== task.kind) throw changedElsewhere();
          if (task.kind !== "goal" && task.kind !== "collab") {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: "Per-child validation effort overrides exist only on goal and collab tasks",
            });
          }
          if (!input.parentKind && task.kind !== "goal") throw changedElsewhere();
          if (task.kind === "collab" && input.effort !== null) {
            const refusal = await collabChildPolicyRefusal(tx, task, [input.workflowId], {
              effort: input.effort,
            });
            if (refusal !== null) throw new TRPCError({ code: "BAD_REQUEST", message: refusal });
          }
          const entries = Object.entries(task.goalChildValidationEffort ?? {}).filter(
            ([key]) => key !== input.workflowId,
          );
          if (input.effort !== null) entries.push([input.workflowId, input.effort]);
          const next: Record<string, ValidationEffort> = Object.fromEntries(entries);
          await recordHumanTaskAction(tx, { taskId: input.taskId, userId: ctx.session.user.id });
          await tx
            .update(tasks)
            .set({ goalChildValidationEffort: Object.keys(next).length > 0 ? next : null })
            .where(and(eq(tasks.id, input.taskId), taskVisibleToUserSql(ctx.session.user.id)));
        },
      );
    }),

  // Persist task-scoped agent config maps. Plain role-id keys are selected in
  // task setup and applied by `preCreateWorkflowAgents` at worker pre-creation.
  // On a goal task, composite workflow:role keys are also its LIVE child-
  // workflow allow-list/config policy and remain editable from the right
  // sidebar while the goal runs. An empty map clears the column back to null.
  setWorkerAgentOverrides: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        taskId: z.string().min(1),
        overrides: workerAgentOverridesInputSchema,
        // The stored map this edit was built from. The write replaces the whole
        // map, so a caller holding an older map must not overwrite entries
        // another view changed since.
        expected: workerAgentOverridesInputSchema,
        // The parent kind a Subtasks control edited child-workflow keys for.
        // Absent keeps the goal contract: only a goal accepts key changes.
        childPolicyKind: z.enum(["goal", "collab"]).optional(),
        // Per project, what the Subtasks control showed before the edit and
        // what it left. Only the server knows which workflows a project owns,
        // so a view with a stale workflow list cannot widen a restriction it
        // could not see.
        childGroups: z
          .array(
            z.object({
              projectId: z.string().min(1),
              wasUnrestricted: z.literal(true).optional(),
              staysRestricted: z.literal(true).optional(),
            }),
          )
          .max(100)
          .optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const hasOverrides = Object.keys(input.overrides).length > 0;
      const [ownedTask] = await ctx.db
        .select({ projectId: tasks.projectId, kind: tasks.kind })
        .from(tasks)
        .where(and(eq(tasks.id, input.taskId), taskVisibleToUserSql(ctx.session.user.id)))
        .limit(1);
      if (ownedTask?.projectId !== input.projectId) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
      }
      await commitTaskCardMutation(
        ctx.db,
        {
          taskId: input.taskId,
          projectId: input.projectId,
          writerKind: "task",
          signals: [{ tag: "taskChanged" }],
        },
        async (tx) => {
          const rows = await tx
            .select()
            .from(tasks)
            .where(and(eq(tasks.id, input.taskId), taskVisibleToUserSql(ctx.session.user.id)))
            .limit(1)
            .for(TASK_ROW_LOCK);
          const task = rows[0];
          if (task?.projectId !== input.projectId) {
            throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
          }
          // Both sides go through the input schema, so a stored key the schema
          // strips or defaults compares the way the browser received it, and
          // through JSON, which drops `undefined` fields the way JSONB storage does.
          const stored = workerAgentOverridesSchema.safeParse(task.workerAgentOverrides ?? {});
          const current = stored.success ? stored.data : (task.workerAgentOverrides ?? {});
          if (!isDeepStrictEqual(asStoredJson(current), asStoredJson(input.expected))) {
            throw new TRPCError({
              code: "CONFLICT",
              message:
                "Worker settings changed in another view. Review the current settings and try again.",
            });
          }
          // Child-workflow keys that this write adds or changes, and whether it
          // touches that namespace at all (removals included).
          const childKeys = (map: object) =>
            Object.keys(map).filter((key) => parseChildConfigKey(key) !== null);
          const currentMap: Record<string, object | undefined> = current;
          const changedChildKeys = childKeys(input.overrides).filter((key) => {
            const before = currentMap[key];
            const after = input.overrides[key];
            return (
              before === undefined ||
              after === undefined ||
              !isDeepStrictEqual(asStoredJson(before), asStoredJson(after))
            );
          });
          const removesChildKeys = childKeys(current).some((key) => !(key in input.overrides));
          if (changedChildKeys.length > 0 || removesChildKeys) {
            // Fence by the kind the control was built for: a view still showing
            // a collab must not rewrite the policy of a task that became a goal
            // or a regular task meanwhile.
            const intended = input.childPolicyKind ?? (task.kind === "goal" ? "goal" : null);
            if (intended !== task.kind) {
              throw new TRPCError({
                code: "CONFLICT",
                message:
                  "Subtask workflow settings changed in another view. Review the current settings and try again.",
              });
            }
          }
          if ((task.kind === "goal" || task.kind === "collab") && input.childGroups?.length) {
            const parent = { kind: task.kind, projectId: task.projectId };
            for (const claim of input.childGroups) {
              const restrictedNow = claim.wasUnrestricted
                ? (await resolveChildWorkflowPolicy(
                    tx,
                    { ...parent, workerAgentOverrides: current },
                    claim.projectId,
                  )) !== null
                : false;
              const restrictedAfter = claim.staysRestricted
                ? (await resolveChildWorkflowPolicy(
                    tx,
                    { ...parent, workerAgentOverrides: input.overrides },
                    claim.projectId,
                  )) !== null
                : true;
              if (restrictedNow || !restrictedAfter) {
                throw new TRPCError({
                  code: "CONFLICT",
                  message:
                    "Subtask workflow settings changed in another view. Review the current settings and try again.",
                });
              }
            }
          }
          if (task.kind === "collab") {
            const refusal = await collabChildPolicyRefusal(
              tx,
              task,
              changedChildKeys.flatMap((key) => parseChildConfigKey(key)?.workflowId ?? []),
            );
            if (refusal !== null) {
              throw new TRPCError({
                code: "BAD_REQUEST",
                message: `${refusal}; collab child policies need active standard or goal workflows of this or a linked project`,
              });
            }
          }
          if (task.kind === "goal") {
            const childWorkflowIds = [
              ...new Set(
                Object.keys(input.overrides)
                  .map((key) => parseChildConfigKey(key)?.workflowId)
                  .filter((id): id is string => id !== undefined),
              ),
            ].sort();
            for (const workflowId of childWorkflowIds) {
              const wf = await lockWorkflowForKind(tx, workflowId, "share");
              const refusal =
                wf?.projectId !== input.projectId
                  ? `Child workflow ${workflowId} is not in this project`
                  : wf.deletedAt !== null
                    ? `Child workflow "${wf.name}" is archived`
                    : wf.isManagerWorkflow
                      ? "The Manager workflow is protected"
                      : wf.isGoalWorkflow
                        ? `Child workflow "${wf.name}" is a goal workflow`
                        : wf.isCollabWorkflow
                          ? `Child workflow "${wf.name}" is a collab workflow`
                          : null;
              if (refusal !== null) {
                throw new TRPCError({
                  code: "BAD_REQUEST",
                  message: `${refusal}; goal child policies need active standard workflows`,
                });
              }
            }
          }
          await recordHumanTaskAction(tx, { taskId: input.taskId, userId: ctx.session.user.id });
          await tx
            .update(tasks)
            .set({ workerAgentOverrides: hasOverrides ? input.overrides : null })
            .where(and(eq(tasks.id, input.taskId), taskVisibleToUserSql(ctx.session.user.id)));
        },
      );
      if (ownedTask.kind === "goal") {
        const childTasks = await ctx.db
          .select({ id: tasks.id })
          .from(tasks)
          .where(eq(tasks.goalTaskId, input.taskId));
        await publishTaskEntitySources(
          ctx.db,
          childTasks.map((child) => ({
            taskId: child.id,
            sources: ["tasks.goal_policy"] as const,
          })),
        );
      }
    }),

  findingDecisionCards: protectedProcedure
    .input(z.object({ projectId: z.string().min(1), taskId: z.string().min(1) }).strict())
    .query(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const [task] = await ctx.db
        .select({ projectId: tasks.projectId })
        .from(tasks)
        .where(and(eq(tasks.id, input.taskId), taskVisibleToUserSql(ctx.session.user.id)))
        .limit(1);
      if (task?.projectId !== input.projectId) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
      }
      return findingDecisionCards(ctx.db, input.taskId);
    }),

  cancelValidation: protectedProcedure
    .input(
      z
        .object({
          projectId: z.string().min(1),
          taskId: z.string().min(1),
          roundId: z.string().min(1),
          target: z.discriminatedUnion("targetKind", [
            z.object({ targetKind: z.literal("plan"), planId: z.string().min(1) }).strict(),
            z
              .object({
                targetKind: z.literal("result"),
                resultId: z.string().min(1),
                attemptId: z.string().min(1),
              })
              .strict(),
          ]),
          commandId: commandIdSchema,
        })
        .strict(),
    )
    .mutation(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const [ownedTask] = await ctx.db
        .select({ projectId: tasks.projectId })
        .from(tasks)
        .where(and(eq(tasks.id, input.taskId), taskVisibleToUserSql(ctx.session.user.id)))
        .limit(1);
      if (ownedTask?.projectId !== input.projectId) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
      }
      const target =
        input.target.targetKind === "plan"
          ? {
              kind: "plan" as const,
              taskId: input.taskId,
              planId: input.target.planId,
            }
          : {
              kind: "result" as const,
              taskId: input.taskId,
              resultId: input.target.resultId,
              attemptId: input.target.attemptId,
            };
      const requestHash = hashTaskStatePayload({
        projectId: input.projectId,
        taskId: input.taskId,
        roundId: input.roundId,
        target: input.target,
      });
      const boundary = productionTaskEntityMutationBoundary(ctx.db);
      try {
        const settlement = await boundary.settleForPublication(
          withNotificationPublicationTransaction(ctx.db, async (tx) => {
            const locked = await discoverStandaloneValidationCancellation(tx, {
              roundId: input.roundId,
              target,
              reason: MEMBER_VALIDATION_CANCEL_REASONS.cancelled,
              replay: { commandId: input.commandId, requestHash },
            });
            const replayed =
              locked.round.cancellationCommandId === input.commandId &&
              locked.round.cancellationRequestHash === requestHash;
            if (!replayed) {
              const [state] = await tx
                .select({ phase: taskStates.phase })
                .from(taskStates)
                .where(eq(taskStates.taskId, input.taskId))
                .limit(1);
              if (!state) {
                throw new ValidationCancellationConflictError(
                  `Task ${input.taskId} has no lifecycle state; nothing to cancel`,
                );
              }
              if (state.phase === "closed") {
                throw new ValidationCancellationConflictError("Task is closed; nothing to cancel");
              }
              if (target.kind === "plan") {
                const [currentPlan] = await tx
                  .select({ id: plans.id })
                  .from(plans)
                  .where(
                    and(
                      eq(plans.taskId, input.taskId),
                      eq(plans.id, target.planId),
                      eq(plans.isCurrent, true),
                    ),
                  )
                  .limit(1);
                if (!currentPlan) {
                  throw new ValidationCancellationConflictError(
                    `Plan ${target.planId} is no longer current; its validation cannot be cancelled`,
                  );
                }
              } else {
                const [currentResult] = await tx
                  .select({ id: taskResults.id })
                  .from(taskResults)
                  .where(
                    and(
                      eq(taskResults.taskId, input.taskId),
                      eq(taskResults.id, target.resultId),
                      eq(taskResults.currentAttemptId, target.attemptId),
                      eq(taskResults.state, "open"),
                    ),
                  )
                  .limit(1);
                if (!currentResult) {
                  const [result] = await tx
                    .select({
                      state: taskResults.state,
                      currentAttemptId: taskResults.currentAttemptId,
                    })
                    .from(taskResults)
                    .where(
                      and(
                        eq(taskResults.taskId, input.taskId),
                        eq(taskResults.id, target.resultId),
                      ),
                    )
                    .limit(1);
                  throw new ValidationCancellationConflictError(
                    result === undefined
                      ? `Result ${target.resultId} is not on this task`
                      : result.currentAttemptId !== target.attemptId
                        ? `Result attempt ${target.attemptId} is no longer current (current: ${result.currentAttemptId ?? "none"})`
                        : `Result ${target.resultId} is ${result.state}; its validation cannot be cancelled`,
                  );
                }
              }
            }
            return boundary.mutateInTransaction(tx, input.taskId, async (ownerTx) => {
              if (!replayed) await projectCurrentValidationRoundCancellation(ownerTx, locked);
              const cancelled = await applyLockedValidationCancellation(ownerTx, locked);
              const validationOwnerTaskIds = locked.validatorAgents.map((agent) => agent.taskId);
              if (cancelled.replayed) {
                return {
                  value: {
                    cancelled,
                    validationOwnerTaskIds,
                  },
                  sources: [],
                };
              }
              await recordHumanTaskAction(ownerTx, {
                taskId: input.taskId,
                userId: ctx.session.user.id,
              });
              const [highest] = await ownerTx
                .select({ value: max(validations.number) })
                .from(validations)
                .where(eq(validations.projectId, input.projectId));
              await ownerTx
                .update(tasks)
                .set({
                  validationEffort: "off",
                  automaticReverificationCutoffValidationNumber: highest?.value ?? null,
                })
                .where(
                  and(
                    taskVisibleToUserSql(ctx.session.user.id),
                    eq(tasks.id, input.taskId),
                    eq(tasks.projectId, input.projectId),
                  ),
                );
              return {
                value: {
                  cancelled,
                  validationOwnerTaskIds,
                },
                sources: ["tasks", "validations", "todos", "reducer", "result_attempts"] as const,
              };
            });
          }),
          [input.taskId],
        );
        if (!settlement.value.cancelled.replayed) {
          await publishCommittedTaskMutation(ctx.db, {
            taskId: input.taskId,
            projectId: input.projectId,
            signals: [{ tag: "taskChanged" }, { tag: "validationChanged" }, { tag: "todoChanged" }],
            settlement,
          });
          await publishValidationCancellationOwnerTasks(
            ctx.db,
            settlement.value.validationOwnerTaskIds,
            [input.taskId],
          );
          await dispatchValidationCancellationNotices(ctx.db, input.taskId);
        }
        const state = await resolveTaskState(ctx.db, input.taskId);
        if (!state) throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
        return {
          ok: true as const,
          roundId: input.roundId,
          replayed: settlement.value.cancelled.replayed,
          state,
        };
      } catch (error) {
        if (error instanceof ValidationCancellationConflictError) {
          throw new TRPCError({ code: "CONFLICT", message: error.message });
        }
        throw error;
      }
    }),

  answerValidationFinding: protectedProcedure
    .input(
      z
        .object({
          projectId: z.string().min(1),
          taskId: z.string().min(1),
          findingId: z.string().min(1),
          /** Option N (1-based) of the escalation; exclusive with `answer`. */
          option: z.number().int().min(1).max(4).optional(),
          answer: z.string().trim().min(1).max(8192).optional(),
          note: z.string().trim().min(1).max(8192).optional(),
          commandId: commandIdSchema,
        })
        .strict(),
    )
    .mutation(async ({ ctx, input }) => {
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      await assertTrpcMarkdownDiagrams([
        { field: "answer", markdown: input.answer },
        { field: "note", markdown: input.note },
      ]);
      const [discovered] = await ctx.db
        .select({ projectId: tasks.projectId, goalTaskId: tasks.goalTaskId })
        .from(tasks)
        .where(and(eq(tasks.id, input.taskId), taskVisibleToUserSql(ctx.session.user.id)))
        .limit(1);
      if (discovered?.projectId !== input.projectId) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
      }
      const taskIds = discovered.goalTaskId
        ? [discovered.goalTaskId, input.taskId]
        : [input.taskId];
      const scope = { taskId: input.taskId, projectId: input.projectId };
      async function readAnswer(tx: Tx) {
        const bound = await readScopedOwnerAnswer(tx, input.findingId, scope, input);
        if (!bound) throw new TRPCError({ code: "NOT_FOUND", message: "Finding not found" });
        return bound;
      }
      try {
        const decisionNotices: EventRow[] = [];
        const decisionPendingInputs: { id: string; agentId: number }[] = [];
        const decisionReplay = { value: false };
        // Assigned per transaction attempt: only the committed one publishes.
        let decisionAttachments: HumanTextAttachments[] = [];
        const boundary = productionTaskEntityMutationBoundary(ctx.db);
        const settlement = await boundary.settleForPublication(
          ctx.db.transaction(async (tx) => {
            decisionAttachments = [];
            const prepared = await readAnswer(tx);
            const authoredMarkdown = [input.answer, input.note].filter(Boolean).join("\n\n");
            await prepareHumanTextReferencesInTransaction(
              tx,
              taskIds.map((taskId) => ({
                taskId,
                userId: ctx.session.user.id,
                markdown: authoredMarkdown,
              })),
              { extraTaskIds: taskIds },
            );
            // Take the parent prefix before the boundary can lock the child.
            let parentRecipient: {
              task: typeof tasks.$inferSelect;
              coordinator: { id: number; executionGeneration: number };
            } | null = null;
            if (discovered.goalTaskId !== null) {
              if (discovered.goalTaskId === input.taskId) {
                throw new McpToolError("Invalid goal-child relationship");
              }
              const discoveredGoalie = await getCoordinatorAgentForTask(tx, discovered.goalTaskId);
              const locked = await lockGoalChildParentRows(tx, {
                goalTaskId: discovered.goalTaskId,
                goalieAgentId: discoveredGoalie?.id ?? null,
              });
              const [goal] = await tx
                .select()
                .from(tasks)
                .where(eq(tasks.id, discovered.goalTaskId))
                .limit(1);
              if (
                !locked.goal ||
                !locked.goalState ||
                !goal ||
                goal.projectId !== input.projectId ||
                goal.kind !== "goal"
              ) {
                throw new McpToolError("Invalid goal-child relationship");
              }
              const goalState = await readTaskLifecycleState(tx, goal.id);
              if (!goalState) throw new McpToolError("Goal lifecycle state not found");
              if (goalState.phase !== "closed") {
                if (
                  !locked.goalie ||
                  locked.goalie.taskId !== goal.id ||
                  locked.goalie.wireName !== "coordinator"
                ) {
                  throw new McpToolError("This goal has no coordinator to receive the decision");
                }
                parentRecipient = { task: goal, coordinator: locked.goalie };
              }
            }
            return boundary.mutateBatchInTransaction(tx, taskIds, async (ownerTx) => {
              const [task] = await ownerTx
                .select()
                .from(tasks)
                .where(and(eq(tasks.id, input.taskId), taskVisibleToUserSql(ctx.session.user.id)))
                .limit(1);
              if (task?.projectId !== input.projectId) {
                throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
              }
              if (
                task.goalTaskId !== discovered.goalTaskId ||
                (task.goalTaskId !== null && task.relatedTaskId !== task.goalTaskId)
              ) {
                throw new McpToolError("Goal-child relationship changed; retry the decision");
              }
              await ownerTx
                .select({ taskId: taskStates.taskId })
                .from(taskStates)
                .where(eq(taskStates.taskId, task.id))
                .for("update");
              const [coordinator] = await ownerTx
                .select({
                  id: agents.id,
                  executionGeneration: agents.executionGeneration,
                })
                .from(agents)
                .where(and(eq(agents.taskId, input.taskId), eq(agents.wireName, "coordinator")))
                .for("update")
                .limit(1);
              if (!coordinator) {
                throw new McpToolError("This task has no coordinator to receive the decision");
              }
              const { taskId: scopeTaskId, answer } = await readAnswer(ownerTx);
              if (scopeTaskId !== prepared.taskId || answer !== prepared.answer)
                throw new McpToolError("finding answer changed; retry the decision");
              const note = input.note ?? null;
              const decide = (mode: "fresh" | "replay") =>
                decideFinding(
                  ownerTx,
                  {
                    findingId: input.findingId,
                    commandId: input.commandId,
                    actor: { kind: "user", userId: ctx.session.user.id },
                    decision: "answer",
                    authorizedChange: answer,
                    ...(note ? { comment: note } : {}),
                  },
                  { scope, mode },
                );
              const readDecision = async () => {
                const [decision] = await ownerTx
                  .select({ id: findingDecisions.id })
                  .from(findingDecisions)
                  .where(
                    and(
                      eq(findingDecisions.commandScopeTaskId, scopeTaskId),
                      eq(findingDecisions.commandId, input.commandId),
                    ),
                  )
                  .limit(1);
                return decision;
              };
              if (await readDecision()) {
                await decide("replay");
                decisionReplay.value = true;
                return { value: [], targets: [] };
              }
              const ownerDecisionInputs = await lockFindingOwnerDecisionInputs(
                ownerTx,
                input.findingId,
              );
              const cards = await findingDecisionCards(ownerTx, input.taskId);
              const card = cards.find((candidate) => candidate.findingId === input.findingId);
              if (!card) throw new McpToolError("finding decision is no longer pending");
              await decide("fresh");
              const decision = await readDecision();
              if (!decision) throw new Error("Finding decision was not recorded");
              await recordHumanTaskAction(ownerTx, {
                taskId: input.taskId,
                userId: ctx.session.user.id,
                mentionSource: { markdown: [input.answer ?? "", input.note ?? ""] },
              });
              await withdrawFindingOwnerNotifications(ownerTx, {
                findingId: input.findingId,
                inputs: ownerDecisionInputs,
              });
              const recipients = [
                { task, coordinator, isGoalie: false },
                ...(parentRecipient ? [{ ...parentRecipient, isGoalie: true }] : []),
              ];
              await lockPreparedHumanTextReferenceResourcesInTransaction(
                ownerTx,
                recipients.map(({ task }) => ({
                  userId: ctx.session.user.id,
                  taskId: task.id,
                  markdown: authoredMarkdown,
                })),
              );
              for (const recipient of recipients) {
                const attachments = await attachHumanTextReferencesInTransaction(
                  ownerTx,
                  {
                    userId: ctx.session.user.id,
                    taskId: recipient.task.id,
                    markdown: authoredMarkdown,
                  },
                  { deferNotices: true },
                );
                decisionAttachments.push(attachments);
                const notificationId = recipient.isGoalie
                  ? `finding-decision:${decision.id}:goalie:${recipient.coordinator.id}`
                  : `finding-decision:${decision.id}`;
                const payload = recipient.isGoalie
                  ? formatGoalieFindingDecisionNotice({
                      ref: card.ref,
                      answer,
                      note,
                      childTaskRef: formatTaskRef(project.slug, task.number),
                    })
                  : formatFindingDecisionNotice({ ref: card.ref, action: "answer", answer, note });
                const coveredAttachmentNotices =
                  await reserveHumanTextAttachmentNoticesInTransaction(ownerTx, attachments, {
                    targetAgentId: recipient.coordinator.id,
                    text: payload,
                  });
                const queued = await insertPendingAgentInput(
                  ownerTx,
                  {
                    id: notificationId,
                    taskId: recipient.task.id,
                    targetAgentId: recipient.coordinator.id,
                    payload,
                    kind: "finding_notice",
                    refId: input.findingId,
                    triggeringEventId: null,
                    notificationId,
                    coveredAttachmentNotices,
                  },
                  { emit: { kind: "finding_notice" } },
                  { ignoreConflict: true },
                );
                // An existing row already owns this delivery: its notices stay owed.
                if (!queued.row)
                  await restoreCoveredAttachmentNoticesInTransaction(
                    ownerTx,
                    coveredAttachmentNotices,
                    attachments.emitted,
                  );
                if (queued.event) decisionNotices.push(queued.event);
                if (queued.row) {
                  decisionPendingInputs.push({
                    id: queued.row.id,
                    agentId: recipient.coordinator.id,
                  });
                }
              }
              return {
                value: recipients.map(({ task: recipientTask, coordinator: recipient }) => ({
                  taskId: recipientTask.id,
                  ...recipient,
                })),
                targets: recipients.map((recipient) => ({
                  taskId: recipient.task.id,
                  sources: recipient.isGoalie
                    ? ["task_effects.runtime_input" as const]
                    : ["validations" as const, "task_effects.runtime_input" as const],
                })),
              };
            });
          }),
          taskIds,
        );

        if (!decisionReplay.value) {
          await publishHumanTextAttachments(ctx.db, decisionAttachments);
          // Both inputs commit with the decision. One failed wake-up must not
          // suppress the other recipient's drain; each input remains retryable.
          for (const notice of decisionNotices) await publishInsertedTaskEvent(ctx.db, notice);
          for (const recipient of settlement.value) {
            try {
              const pending = decisionPendingInputs.find((row) => row.agentId === recipient.id);
              if (pending) await ensureAgentRunningForPendingInput(ctx.db, pending.id);
              await requestPendingInputDrain(ctx.db, recipient.id, { kind: "dispatch" });
            } catch (error) {
              console.warn(
                `[finding-decision] postcommit feedback delivery for task ${recipient.taskId}:`,
                error,
              );
            }
          }
          for (const recipient of settlement.value) {
            await publishCommittedTaskMutation(ctx.db, {
              taskId: recipient.taskId,
              projectId: input.projectId,
              signals:
                recipient.taskId === input.taskId
                  ? [{ tag: "taskChanged" }, { tag: "validationChanged" }]
                  : [{ tag: "taskChanged" }],
              settlement,
            });
          }
        }
        return { ok: true as const };
      } catch (error) {
        if (error instanceof Error && isMcpToolError(error) && !error.failure) {
          throw new TRPCError({ code: "CONFLICT", message: error.message });
        }
        throw error;
      }
    }),

  actOnValidationFinding: protectedProcedure
    .input(
      z
        .object({
          projectId: z.string().min(1),
          taskId: z.string().min(1),
          findingRef: z.string().min(1).max(512),
          action: z.enum(["comment", "reject"]),
          text: z.string().trim().min(1).max(8192),
          commandId: commandIdSchema,
        })
        .strict(),
    )
    .mutation(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      await assertTrpcMarkdownDiagrams([{ field: "text", markdown: input.text }]);
      const [ownedTask] = await ctx.db
        .select({ projectId: tasks.projectId })
        .from(tasks)
        .where(and(eq(tasks.id, input.taskId), taskVisibleToUserSql(ctx.session.user.id)))
        .limit(1);
      if (ownedTask?.projectId !== input.projectId) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
      }
      try {
        const boundary = productionTaskEntityMutationBoundary(ctx.db);
        // The prelock takes the tasks before their reviewing validators, as
        // validation cancellation and fenced validator tools do. A retry
        // replays or proceeds.
        const committed = await withDbRetry(() =>
          ctx.db.transaction(async (tx) => {
            const prelock = await prelockFindingOwnerActionRecipients(tx, {
              ...input,
              userId: ctx.session.user.id,
            });
            return boundary.mutateBatchInTransaction(tx, prelock.taskIds, async (ownerTx) => {
              const [task] = await ownerTx
                .select({ projectId: tasks.projectId })
                .from(tasks)
                .where(and(eq(tasks.id, input.taskId), taskVisibleToUserSql(ctx.session.user.id)))
                .limit(1);
              if (task?.projectId !== input.projectId) {
                throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
              }
              const result = await applyLockedFindingOwnerAction(
                ownerTx,
                { ...input, userId: ctx.session.user.id },
                prelock,
              );
              return {
                value: { result, taskIds: prelock.taskIds },
                targets: prelock.taskIds.map((taskId) => ({
                  taskId,
                  sources:
                    taskId === input.taskId
                      ? (["validations", "task_effects.runtime_input"] as const)
                      : (["task_effects.runtime_input"] as const),
                })),
              };
            });
          }),
        );
        const settlement = await boundary.settleForPublication(
          Promise.resolve(committed),
          committed.value.taskIds,
        );
        if (!settlement.value.result.replayed) {
          await publishHumanTextAttachments(ctx.db, settlement.value.result.attachments);
          for (const event of settlement.value.result.events) {
            await publishInsertedTaskEvent(ctx.db, event);
          }
          for (const agentId of settlement.value.result.recipientAgentIds) {
            try {
              await requestPendingInputDrain(ctx.db, agentId, { kind: "ensure" });
            } catch (error) {
              console.warn(
                `[finding-owner-action] postcommit delivery for agent ${String(agentId)}:`,
                error,
              );
            }
          }
          for (const taskId of settlement.value.taskIds) {
            await publishCommittedTaskMutation(ctx.db, {
              taskId,
              projectId: input.projectId,
              signals:
                taskId === input.taskId
                  ? [{ tag: "taskChanged" }, { tag: "validationChanged" }]
                  : [{ tag: "taskChanged" }],
              settlement,
            });
          }
        }
        return {
          ok: true as const,
          findingRef: input.findingRef,
          replayed: settlement.value.result.replayed,
        };
      } catch (error) {
        if (error instanceof Error && isMcpToolError(error) && !error.failure) {
          throw new TRPCError({ code: "CONFLICT", message: error.message });
        }
        throw error;
      }
    }),

  commandOutcomes: browserCommandProcedure
    .input(
      z
        .object({
          projectId: z.string().min(1),
          taskId: z.string().min(1),
          commands: z
            .array(
              z
                .object({
                  kind: browserCommandKindSchema,
                  commandId: commandIdSchema,
                  requestHash: z.string().regex(/^[a-f0-9]{64}$/),
                })
                .strict(),
            )
            .max(100),
        })
        .strict(),
    )
    .query(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const [target] = await ctx.db.select().from(tasks).where(eq(tasks.id, input.taskId)).limit(1);
      if (
        target?.projectId !== input.projectId ||
        !isTaskVisibleToUser(target, ctx.session.user.id)
      )
        throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
      const outcomes = [];
      for (const command of input.commands) {
        outcomes.push(
          await findCommittedCommand(ctx.db, {
            ...command,
            taskId: input.taskId,
            actorId: ctx.session.user.id,
          }),
        );
      }
      return { outcomes };
    }),

  approvePlan: browserCommandProcedure
    .input(
      z
        .object({
          projectId: z.string().min(1),
          taskId: z.string().min(1),
          action: taskAvailableActionSchema,
          commandId: z.string().min(1).max(512),
          validationRoundId: z.string().min(1).nullable().optional(),
        })
        .strict(),
    )
    .mutation(async ({ ctx, input }) => {
      return runBrowserCommand(ctx, input, "approvePlan", async () => {
        try {
          const { planId, preparation } = await withReadConnection(ctx.db, async (db) => {
            await getProjectForUser(db, ctx.session.user.id, input.projectId);
            const snapshot = await resolveTaskStateSnapshot(db, input.taskId);
            if (snapshot?.task.projectId !== input.projectId)
              throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
            const planId = exactPlanActionOwner("approve_plan", input.action, snapshot.state);
            const preparation = await preparePlanApproval(db, {
              taskId: input.taskId,
              planId,
              userId: ctx.session.user.id,
              validationRoundId: input.validationRoundId,
            });
            return { planId, preparation };
          });
          // Split into record (plan row + approval bookkeeping) and release
          // (wake coordinator + flip planning→running) halves — see
          // `engine/plan.ts` — so exact approved-plan release can be retried.
          await approvePlanAndRelease(
            ctx.db,
            {
              taskId: input.taskId,
              planId,
              userId: ctx.session.user.id,
              commandId: input.commandId,
              validationRoundId: input.validationRoundId,
              ingress: "browser",
            },
            preparation,
          );
        } catch (error) {
          if (error instanceof Error && isMcpToolError(error) && !error.failure) {
            throw new TRPCError({ code: "CONFLICT", message: error.message, cause: error });
          }
          throw error;
        }
        return { ok: true as const };
      });
    }),

  /** Request an exact current Plan or follow-up planning cycle with new instructions. */
  requestReplanning: protectedProcedure
    .input(
      z
        .object({
          projectId: z.string().min(1),
          taskId: z.string().min(1),
          instructions: replanningInstructionsSchema,
          expectedCycle: z.number().int().positive().optional(),
          action: taskAvailableActionSchema,
          commandId: z.string().min(1).max(512),
        })
        .strict(),
    )
    .mutation(async ({ ctx, input }) => {
      const planAction =
        input.action.kind === "request_replanning" &&
        input.action.ownerKind === "plan" &&
        input.action.ownerId !== null;
      const followupAction =
        input.action.kind === "request_followup_planning" &&
        input.action.ownerKind === "task" &&
        input.action.ownerId === null &&
        input.expectedCycle !== undefined;
      if (!planAction && !followupAction)
        throw new TRPCError({
          code: "CONFLICT",
          message: "An exact current Plan or follow-up cycle action is required",
        });
      await withReadConnection(ctx.db, async (db) => {
        await getProjectForUser(db, ctx.session.user.id, input.projectId);
        const [task] = await db
          .select({ projectId: tasks.projectId })
          .from(tasks)
          .where(eq(tasks.id, input.taskId))
          .limit(1);
        if (task?.projectId !== input.projectId)
          throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
      });
      const replanned = await requestTaskReplanning(ctx.db, {
        ...input,
        planId: input.action.ownerId,
        userId: ctx.session.user.id,
        mentionRoute: { text: input.instructions, userWire: `user_${ctx.session.user.name}` },
      });
      routeMentionsAfterCommit(ctx.db, input.taskId, input.instructions);
      return replanned;
    }),

  rejectPlan: browserCommandProcedure
    .input(
      z
        .object({
          projectId: z.string().min(1),
          taskId: z.string().min(1),
          feedback: z.string().min(1).max(8192).optional(),
          comments: z
            .array(
              z.object({
                // Empty quote = an excerpt-less comment (not bound to a plan region).
                quote: z.string().max(8192),
                body: z.string().min(1).max(8192),
                ...regionCommentLineFields,
              }),
            )
            .max(50)
            .optional(),
          action: taskAvailableActionSchema,
          commandId: z.string().min(1).max(512),
          validationRoundId: z.string().min(1).nullable().optional(),
        })
        .strict(),
    )
    .mutation(async ({ ctx, input }) => {
      const rejectionContent = planRejectionInput(input);
      if (!rejectionContent) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Provide feedback or at least one comment",
        });
      }
      await assertTrpcMarkdownDiagrams([
        { field: "feedback", markdown: input.feedback },
        ...commentBodyFields("comments", input.comments),
      ]);
      return runBrowserCommand(ctx, input, "rejectPlan", async () => {
        await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
        const trows = await ctx.db
          .select()
          .from(tasks)
          .where(and(eq(tasks.id, input.taskId), taskVisibleToUserSql(ctx.session.user.id)))
          .limit(1);
        const task = trows[0];
        if (task?.projectId !== input.projectId) {
          throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
        }
        const state = await resolveTaskState(ctx.db, input.taskId);
        if (!state) throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
        const planId = exactPlanActionOwner("reject_plan", input.action, state);
        const commandId = input.commandId;
        const rejectionPayload = formatPlanRejectedMessage(rejectionContent);
        const previewSource =
          input.feedback ??
          (input.comments ?? []).map((c, i) => `[${String(i + 1)}] ${c.body}`).join(" ");
        let rejection: Awaited<ReturnType<typeof recordPlanRejection>>;
        try {
          rejection = await recordPlanRejection(ctx.db, {
            taskId: input.taskId,
            planId,
            commandId,
            validationRoundId: input.validationRoundId,
            ingress: "browser",
            userId: ctx.session.user.id,
            grantsDocuments: true,
            deliveryPayload: rejectionPayload,
            feedbackPreview:
              previewSource.length > 200 ? `${previewSource.slice(0, 200)}…` : previewSource,
            ...(input.feedback ? { feedback: input.feedback } : {}),
            ...(input.feedback
              ? {
                  mentionRoute: {
                    text: input.feedback,
                    userWire: `user_${ctx.session.user.name}`,
                  },
                }
              : {}),
            authorControlledMarkdown: [
              ...(input.feedback ? [input.feedback] : []),
              ...(input.comments ?? []).map((comment) => comment.body),
            ].join("\n\n"),
            ...(input.comments?.length
              ? { commentCount: input.comments.length, comments: input.comments }
              : {}),
          });
        } catch (error) {
          if (error instanceof Error && isMcpToolError(error) && !error.failure) {
            throw new TRPCError({ code: "CONFLICT", message: error.message, cause: error });
          }
          throw error;
        }
        if (rejection.won) routeMentionsAfterCommit(ctx.db, input.taskId, input.feedback);
        return { ok: true as const };
      });
    }),

  /**
   * Deliver region comments on a pending plan WITHOUT rejecting it.
   *
   * `rejectPlan` is the other half of the same footer: it carries the same
   * `{quote, body}` rows, but it is a lifecycle command — the plan ends up
   * `rejected` and can never be approved afterwards. This one changes no owner,
   * so the plan the person is still deciding on is still there when the
   * coordinator answers.
   */
  commentOnPlan: browserCommandProcedure
    .input(
      z
        .object({
          projectId: z.string().min(1),
          taskId: z.string().min(1),
          /** The exact plan on screen — refused once it stops being current. */
          planId: z.string().min(1),
          comments: z
            .array(
              z.object({
                // Empty quote = an excerpt-less comment (not bound to a plan region).
                quote: z.string().max(8192),
                body: z.string().min(1).max(8192),
                ...regionCommentLineFields,
              }),
            )
            .min(1)
            .max(50),
          commandId: commandIdSchema,
        })
        .strict(),
    )
    .mutation(async ({ ctx, input }) => {
      await assertTrpcMarkdownDiagrams(commentBodyFields("comments", input.comments));
      return runBrowserCommand(ctx, input, "commentOnPlan", async () => {
        await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
        try {
          const { eventId, replayed } = await submitPlanComments(ctx.db, {
            ...input,
            userId: ctx.session.user.id,
          });
          return { ok: true as const, eventId, replayed };
        } catch (error) {
          if (!(error instanceof PlanCommentsError)) throw error;
          throw new TRPCError({
            code:
              error.kind === "conflict"
                ? "CONFLICT"
                : error.kind === "no_coordinator"
                  ? "PRECONDITION_FAILED"
                  : "NOT_FOUND",
            message: error.message,
          });
        }
      });
    }),

  /**
   * Deliver a batch of code-review line comments to the coordinator.
   *
   * A separate mutation from `rejectPlan`, which cannot be reused for this:
   * it is plan-lifecycle-only — it throws `NOT_FOUND: "No pending plan"` when
   * none is pending, flips a `plans` row, delivers a message whose text is
   * literally "Plan rejected…", accepts only `{quote, body}`, and never touches
   * task status. A reviewer commenting on a commit has rejected no plan, and
   * their task is typically sitting in `review` waiting to be sent back to work.
   *
   * Delivery is modelled on the goalie's send-child-back-to-work
   * (`mcpReturnGoalChildToWork`): flip `review → running`, clear the
   * circuit-breaker counter for a user action, then deliver.
   *
   * Result-backed review persists the rendered feedback on the exact attempt
   * before delivery. Both paths store the comments on the `UserDiffComments`
   * transcript event.
   */
  submitReviewComments: browserCommandProcedure
    .input(
      z
        .object({
          projectId: z.string().min(1),
          taskId: z.string().min(1),
          commandId: commandIdSchema,
          resultReview: z
            .object({
              resultId: z.string().min(1),
              attemptId: z.string().min(1),
              action: taskAvailableActionSchema,
            })
            .strict()
            .optional(),
          scope: z.enum(["commit", "uncommitted", "task"]),
          /** Required for scope `commit`. */
          sha: z.string().min(4).max(64).optional(),
          comments: z
            .array(
              z.object({
                file: z.string().min(1).max(4096),
                line: z.number().int().positive(),
                /** Line comments anchor to the new side only. */
                side: z.literal("new"),
                body: z.string().min(1).max(8192),
              }),
            )
            .max(200),
          feedback: z.string().min(1).max(8192).optional(),
        })
        .refine((v) => v.comments.length > 0 || Boolean(v.feedback), {
          message: "Provide a comment or some feedback",
        })
        .refine((v) => v.scope !== "commit" || Boolean(v.sha), {
          message: "scope 'commit' needs a sha",
        }),
    )
    .mutation(async ({ ctx, input }) => {
      await assertTrpcMarkdownDiagrams([
        { field: "feedback", markdown: input.feedback },
        ...commentBodyFields("comments", input.comments),
      ]);
      return runBrowserCommand(ctx, input, "submitReviewComments", async () => {
        await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
        const trows = await ctx.db
          .select()
          .from(tasks)
          .where(and(eq(tasks.id, input.taskId), taskVisibleToUserSql(ctx.session.user.id)))
          .limit(1);
        const task = trows[0];
        if (task?.projectId !== input.projectId) {
          throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
        }

        const reviewPayload = formatDiffCommentsMessage({
          scope:
            input.scope === "commit"
              ? { kind: "commit", sha: input.sha ?? "" }
              : input.scope === "uncommitted"
                ? { kind: "uncommitted" }
                : { kind: "task" },
          comments: input.comments,
          feedback: input.feedback,
        });

        // A task in `review` is exactly the one a reviewer is looking at, and
        // comments are the signal that it is not done.
        if (input.resultReview) {
          const witness = input.resultReview;
          if (
            witness.action.kind !== "reject_deliverable" ||
            witness.action.ownerKind !== "result" ||
            witness.action.ownerId !== witness.attemptId
          ) {
            throw new TRPCError({ code: "BAD_REQUEST", message: "Expected exact Result action" });
          }
          const resultReview = await requestResultChangesAsMember(ctx.db, {
            taskId: input.taskId,
            resultId: witness.resultId,
            attemptId: witness.attemptId,
            actorUserId: ctx.session.user.id,
            action: witness.action,
            feedback: reviewPayload,
            authorControlledFeedback: [
              ...(input.feedback ? [input.feedback] : []),
              ...input.comments.map((comment) => comment.body),
            ].join("\n\n"),
            grantsDocuments: true,
            commandId: input.commandId,
            ...(input.feedback
              ? {
                  mentionRoute: {
                    text: input.feedback,
                    userWire: `user_${ctx.session.user.name}`,
                  },
                }
              : {}),
            browserDelivery: {
              scope: input.scope,
              ...(input.sha ? { sha: input.sha } : {}),
              commentCount: input.comments.length,
              ...(input.feedback ? { feedback: input.feedback } : {}),
              ...(input.comments.length ? { comments: input.comments } : {}),
            },
          });
          routeMentionsAfterCommit(ctx.db, input.taskId, input.feedback);
          return { ok: true as const, ...resultReview };
        } else {
          const state = await resolveTaskState(ctx.db, input.taskId);
          if (state?.deliverableReviewOwner?.kind === "result_attempt") {
            throw new TRPCError({
              code: "CONFLICT",
              message: "Exact rendered Result review target is required",
            });
          }
        }

        const coord = await getCoordinatorAgentForTask(ctx.db, input.taskId);
        if (!coord) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: "This task has no coordinator to send comments to",
          });
        }
        const authorControlledMarkdown = [
          ...(input.feedback ? [input.feedback] : []),
          ...input.comments.map((comment) => comment.body),
        ].join("\n\n");
        const reviewBoundary = productionTaskEntityMutationBoundary(ctx.db);
        const reviewSettlement = await reviewBoundary.settleForPublication(
          ctx.db.transaction(async (tx) => {
            await prepareHumanTextReferencesInTransaction(tx, {
              userId: ctx.session.user.id,
              taskId: input.taskId,
              markdown: authorControlledMarkdown,
            });
            return reviewBoundary.mutateInTransaction(tx, input.taskId, async (ownerTx) => {
              const [task] = await ownerTx
                .select({ id: tasks.id })
                .from(tasks)
                .where(and(eq(tasks.id, input.taskId), taskVisibleToUserSql(ctx.session.user.id)))
                .for(TASK_ROW_LOCK)
                .limit(1);
              if (!task) throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
              const [lockedCoordinator] = await ownerTx
                .select()
                .from(agents)
                .where(and(eq(agents.id, coord.id), eq(agents.taskId, input.taskId)))
                .for("update")
                .limit(1);
              if (!lockedCoordinator) {
                throw new TRPCError({
                  code: "PRECONDITION_FAILED",
                  message: "This task has no coordinator to send comments to",
                });
              }
              const lockedState = await resolveTaskState(ownerTx, input.taskId);
              if (lockedState?.deliverableReviewOwner?.kind === "result_attempt") {
                throw new TRPCError({
                  code: "CONFLICT",
                  message: "Exact rendered Result review target is required",
                });
              }
              await resumeTaskFromReviewInTransaction(ownerTx, input.taskId, {
                userId: ctx.session.user.id,
                source: "user",
                commandId: `diff-review-resume:${input.commandId}`,
              });
              await resetCounterForUserActionInTransaction(ownerTx, lockedCoordinator, {
                commandId: `diff-review-counter:${input.commandId}`,
              });
              const attachments = await attachHumanTextReferencesInTransaction(
                ownerTx,
                {
                  userId: ctx.session.user.id,
                  taskId: input.taskId,
                  markdown: authorControlledMarkdown,
                },
                { deferNotices: true },
              );
              await ownerTx
                .update(agents)
                .set({ state: "idle", ...stoppedAtFor("idle"), ...runningTimeFor("idle") })
                .where(
                  and(
                    eq(agents.id, coord.id),
                    inArray(agents.state, ["idle", "working", "dreaming"]),
                  ),
                );
              const insertedEvent = await insertTaskEventRowIfAbsent(ownerTx, {
                taskId: input.taskId,
                agentId: null,
                eventType: "UserDiffComments",
                dedupeKey: `diff-comments:${input.commandId}`,
                source: "user",
                payload: {
                  type: "UserDiffComments",
                  commandId: input.commandId,
                  command: browserCommandMetadata(input.commandId),
                  userId: ctx.session.user.id,
                  scope: input.scope,
                  ...(input.sha ? { sha: input.sha } : {}),
                  commentCount: input.comments.length,
                  ...(input.feedback ? { feedback: input.feedback } : {}),
                  ...(input.comments.length ? { comments: input.comments } : {}),
                },
              });
              const event = insertedEvent.row;
              if (!event)
                throw new TRPCError({
                  code: "CONFLICT",
                  message: `Diff comments command ${input.commandId} was already recorded`,
                });
              await recordHumanTaskAction(ownerTx, {
                taskId: input.taskId,
                userId: ctx.session.user.id,
                mentionSource: {
                  markdown: [
                    input.feedback ?? "",
                    ...input.comments.map((comment) => comment.body),
                  ],
                },
              });
              const notificationId = `code-diff-comments:${ulid()}`;
              const coveredAttachmentNotices = await reserveHumanTextAttachmentNoticesInTransaction(
                ownerTx,
                attachments,
                { targetAgentId: coord.id, text: reviewPayload },
              );
              const queued = await insertPendingAgentInput(
                ownerTx,
                {
                  id: notificationId,
                  taskId: input.taskId,
                  targetAgentId: coord.id,
                  payload: reviewPayload,
                  coveredAttachmentNotices,
                  kind: "code_comments",
                  refId: event.id,
                  triggeringEventId: event.id,
                  notificationId,
                },
                { coveredByEventId: event.id },
              );
              if (!queued.row)
                throw new TRPCError({
                  code: "CONFLICT",
                  message: `Coordinator agent ${String(coord.id)} already has these comments queued`,
                });
              return {
                value: {
                  event,
                  systemInput: queued.event,
                  pendingInputId: queued.row.id,
                  attachments,
                },
                sources: ["agents"] as const,
              };
            });
          }),
          [input.taskId],
        );
        const persisted = reviewSettlement.value;
        await publishHumanTextAttachments(ctx.db, persisted.attachments);
        if (persisted.systemInput) await publishInsertedTaskEvent(ctx.db, persisted.systemInput);
        await publishInsertedTaskEvent(ctx.db, persisted.event);
        runAfterCommit(ctx.db, "diff review feedback", async (db) => {
          await ensureAgentRunningForPendingInput(db, persisted.pendingInputId);
          await requestPendingInputDrain(db, coord.id, { kind: "dispatch" });
        });
        return { ok: true as const };
      });
    }),

  prepareResultDocumentPublication: protectedProcedure
    .input(
      z.strictObject({
        projectId: z.string().min(1),
        taskId: z.string().min(1),
        resultId: z.string().min(1),
        attemptId: z.string().min(1),
        provider: z.string().min(1).max(64),
        requestNonce: z.string().min(1).max(128),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const [task] = await ctx.db
        .select({ projectId: tasks.projectId })
        .from(tasks)
        .where(and(eq(tasks.id, input.taskId), taskVisibleToUserSql(ctx.session.user.id)));
      if (task?.projectId !== input.projectId)
        throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
      try {
        return await prepareResultDocumentPublicationChoices(ctx.db, input.provider, {
          taskId: input.taskId,
          resultId: input.resultId,
          attemptId: input.attemptId,
          requestNonce: input.requestNonce,
          authenticatedSurface: { kind: "web", actorUserId: ctx.session.user.id },
        });
      } catch (error) {
        if (error instanceof ResultDocumentPublicationError)
          throw new TRPCError({ code: "CONFLICT", message: error.message });
        throw error;
      }
    }),

  resultDocumentPublicationControls: protectedProcedure
    .input(
      z.strictObject({
        projectId: z.string().min(1),
        taskId: z.string().min(1),
        documentPublication: resultDocumentPublicationRefSchema,
      }),
    )
    .query(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const [task] = await ctx.db
        .select({ projectId: tasks.projectId })
        .from(tasks)
        .where(and(eq(tasks.id, input.taskId), taskVisibleToUserSql(ctx.session.user.id)));
      if (task?.projectId !== input.projectId)
        throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
      return readResultDocumentPublicationControls(ctx.db, {
        taskId: input.taskId,
        actorUserId: ctx.session.user.id,
        publication: input.documentPublication,
      });
    }),

  retryResultDocumentPublication: protectedProcedure
    .input(
      z.strictObject({
        projectId: z.string().min(1),
        taskId: z.string().min(1),
        documentPublication: resultDocumentPublicationRefSchema,
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const [task] = await ctx.db
        .select({ projectId: tasks.projectId })
        .from(tasks)
        .where(and(eq(tasks.id, input.taskId), taskVisibleToUserSql(ctx.session.user.id)));
      if (task?.projectId !== input.projectId)
        throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
      const provider = getResultDocumentPublicationProvider(input.documentPublication.provider);
      if (!provider.retry)
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `${input.documentPublication.provider} publications cannot be retried`,
        });
      try {
        // The registered provider owns its root transaction and complete Canvas-first prefix.
        return await provider.retry(ctx.db, {
          taskId: input.taskId,
          actorUserId: ctx.session.user.id,
          publication: input.documentPublication,
        });
      } catch (error) {
        if (error instanceof ResultDocumentPublicationError)
          throw new TRPCError({ code: "CONFLICT", message: error.message });
        throw error;
      }
    }),

  reviewResult: taskReviewBrowserCommandProcedure
    .input(
      z.union([
        z.strictObject({
          projectId: z.string().min(1),
          taskId: z.string().min(1),
          resultId: z.string().min(1),
          attemptId: z.string().min(1),
          commandId: commandIdSchema,
          decision: z.enum(["accept", "approve", "accept_and_merge"]),
          resultPublicationId: z.string().min(1).optional(),
          /** Accept and close: a plain accept that also closes a conversation checkpoint task. */
          closeTask: z.literal(true).optional(),
          action: taskAvailableActionSchema,
        }),
        z.strictObject({
          projectId: z.string().min(1),
          taskId: z.string().min(1),
          resultId: z.string().min(1),
          attemptId: z.string().min(1),
          commandId: commandIdSchema,
          decision: z.enum(["accept_and_publish", "accept_merge_and_publish"]),
          resultPublicationId: z.string().min(1).optional(),
          documentPublication: resultDocumentPublicationRefSchema,
          action: taskAvailableActionSchema,
        }),
      ]),
    )
    .mutation(async ({ ctx, input }) => {
      return runBrowserCommand(
        ctx,
        input,
        "reviewResult",
        async (access) => {
          if (!access?.member)
            throw new TRPCError({ code: "NOT_FOUND", message: "Project not found" });
          const { task } = access;
          if (task?.projectId !== input.projectId) {
            throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
          }
          try {
            const state = await resolveTaskState(ctx.db, input.taskId);
            if (!state) throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
            const action = bindExactTaskAction(state, input.action);
            if (
              input.action.kind !==
                (input.decision === "approve" ? "approve_deliverable" : "accept_deliverable") ||
              input.action.ownerKind !== "result" ||
              input.action.ownerId !== input.attemptId
            ) {
              throw new TRPCError({ code: "BAD_REQUEST", message: "Expected exact Result action" });
            }
            const closeTask = "closeTask" in input ? input.closeTask : undefined;
            if (closeTask && input.decision !== "accept") {
              throw new TRPCError({
                code: "BAD_REQUEST",
                message: "Accept and close takes a plain accept",
              });
            }
            if (
              input.decision === "accept_and_merge" ||
              input.decision === "accept_merge_and_publish"
            ) {
              // The admission transaction refuses an attempt whose acceptance
              // class needs another authority, against its locked rows.
              if (!input.resultPublicationId) {
                throw new TRPCError({
                  code: "BAD_REQUEST",
                  message: "Accept and merge requires the exact Result publication",
                });
              }
              return await acceptAndMergeResult(ctx.db, {
                projectId: input.projectId,
                taskId: input.taskId,
                resultId: input.resultId,
                attemptId: input.attemptId,
                actorUserId: ctx.session.user.id,
                commandId: input.commandId,
                expectedRevision: action.expectedRevision,
                expectedCycle: state.cycle,
                resultPublicationId: input.resultPublicationId,
                ...("documentPublication" in input
                  ? { documentPublication: input.documentPublication }
                  : {}),
              });
            }
            return await acceptResultAsMember(ctx.db, {
              taskId: input.taskId,
              resultId: input.resultId,
              attemptId: input.attemptId,
              actorUserId: ctx.session.user.id,
              commandId: input.commandId,
              action: input.action,
              ...("documentPublication" in input
                ? { documentPublication: input.documentPublication }
                : {}),
              ...(closeTask ? { closeTask } : {}),
            });
          } catch (error) {
            if (error instanceof Error && isMcpToolError(error) && !error.failure) {
              throw new TRPCError({ code: "CONFLICT", message: error.message });
            }
            throw error;
          }
        },
        { reviewAccess: { projectId: input.projectId } },
      );
    }),

  retryResultPublication: protectedProcedure
    .input(
      z
        .object({
          projectId: z.string().min(1),
          taskId: z.string().min(1),
          resultId: z.string().min(1),
          attemptId: z.string().min(1),
        })
        .strict(),
    )
    .mutation(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      try {
        return await retryResultPublication(ctx.db, { ...input, actorUserId: ctx.session.user.id });
      } catch (error) {
        if (error instanceof Error && isMcpToolError(error) && !error.failure) {
          throw new TRPCError({ code: "CONFLICT", message: error.message });
        }
        throw error;
      }
    }),

  answerUserQuestion: browserCommandProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        taskId: z.string().min(1),
        todoSeq: z.number().int().positive(),
        commandId: commandIdSchema,
        action: answerQuestionActionSchema,
        answers: z.array(z.string().min(1).max(65535)).min(1).max(20),
        /** The `documentAccess.version` the panel rendered; required for an access request. */
        expectedDocumentAccessVersion: z.number().int().positive().optional(),
        expectedChannelAttachmentVersion: z.int().positive().optional(),
        attachChannelRefs: z.array(z.string().min(1).max(4096)).max(20).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await assertTrpcMarkdownDiagrams(
        input.answers.map((answer, i) => ({ field: `answers[${String(i)}]`, markdown: answer })),
      );
      return runBrowserCommand(ctx, input, "answerUserQuestion", async () => {
        try {
          const state = await withReadConnection(ctx.db, async (db) => {
            await getProjectForUser(db, ctx.session.user.id, input.projectId);
            const snapshot = await resolveTaskStateSnapshot(db, input.taskId);
            if (snapshot?.task.projectId !== input.projectId)
              throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
            const state = snapshot.state;
            return state;
          });
          const action = bindExactTaskAction(state, input.action);
          return await runBrowserQuestionAction(
            ctx.db,
            {
              taskId: input.taskId,
              todoSeq: input.todoSeq,
              command: {
                commandId: input.commandId,
                action,
              },
            },
            async (browserAction) => {
              const userName = ctx.session.user.name;
              const userWire = `user_${userName}`;
              const resetAsker: {
                agentId: number | null;
                outcome?: import("@/lib/browser-command").CommandOutcome;
              } = { agentId: null };
              await channelAttachmentBoundary(() =>
                answerQuestionAsUser(ctx.db, {
                  projectId: input.projectId,
                  onCommittedCounterReset: (agentId, outcome) => {
                    resetAsker.outcome = outcome;
                    resetAsker.agentId = agentId;
                  },
                  todoSeq: input.todoSeq,
                  answers: input.answers,
                  userWire,
                  userId: ctx.session.user.id,
                  taskId: input.taskId,
                  // The request boundary is where Slack egress is granted. Without
                  // this the inline ask-card update has no client and the *Answer*
                  // button survives until the next notification pass.
                  clientFactory: defaultSlackClientFactory,
                  // Human attribution, no clock. This command is idempotent by
                  // `commandId` and the delivered line is hashed into its replay
                  // identity, so a `Date.now()` here makes a retried request look
                  // like a different intent. `answerQuestionCore` stamps it from the
                  // completion instant it writes, which every replay reads back.
                  provenance: {},
                  mentionRoute: { text: input.answers.join("\n\n"), userWire },
                  ...(input.expectedDocumentAccessVersion !== undefined
                    ? { expectedDocumentAccessVersion: input.expectedDocumentAccessVersion }
                    : {}),
                  expectedChannelAttachmentVersion: input.expectedChannelAttachmentVersion,
                  attachChannelRefs: input.attachChannelRefs,
                  browserAction: {
                    ...browserAction,
                    command: {
                      commandId: input.commandId,
                      action,
                    },
                  },
                }),
              );
              routeMentionsAfterCommit(ctx.db, input.taskId, input.answers.join("\n\n"));

              const answerCoord = await resumeTaskFromFailedAndReadCoordinator(
                ctx.db,
                input.taskId,
                {
                  userId: ctx.session.user.id,
                  source: "user",
                },
              );
              // User action — clear the circuit-breaker counter and recover from a
              // nudge_loop errored coord after the exact question claim. Without this, a coord that
              // tripped nudge_loop never respawns even though the task flips to running.
              if (answerCoord && answerCoord.id !== resetAsker.agentId) {
                await resetCounterForUserAction(ctx.db, answerCoord.id);
              }
              return {
                ok: true as const,
                ...(resetAsker.outcome ? { commandOutcome: resetAsker.outcome } : {}),
              };
            },
          );
        } catch (error) {
          throwQuestionActionConflict(error);
        }
      });
    }),

  dismissUserQuestion: browserCommandProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        taskId: z.string().min(1),
        todoSeq: z.number().int().positive(),
        commandId: commandIdSchema,
        action: dismissQuestionActionSchema,
        message: z.string().min(1).max(65535),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await assertTrpcMarkdownDiagrams([{ field: "message", markdown: input.message }]);
      return runBrowserCommand(ctx, input, "dismissUserQuestion", async () => {
        try {
          await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
          const trows = await ctx.db
            .select()
            .from(tasks)
            .where(and(eq(tasks.id, input.taskId), taskVisibleToUserSql(ctx.session.user.id)))
            .limit(1);
          const task = trows[0];
          if (task?.projectId !== input.projectId) {
            throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
          }
          const state = await resolveTaskState(ctx.db, input.taskId);
          if (!state) throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
          const action = bindExactTaskAction(state, input.action);
          return await runBrowserQuestionAction(
            ctx.db,
            {
              taskId: input.taskId,
              todoSeq: input.todoSeq,
              command: {
                commandId: input.commandId,
                action,
              },
            },
            async (browserAction) => {
              const userName = ctx.session.user.name;
              const userWire = `user_${userName}`;
              await dismissQuestionAsUser(ctx.db, {
                todoSeq: input.todoSeq,
                message: input.message,
                userWire,
                mentionRoute: { text: input.message, userWire },
                taskId: input.taskId,
                userId: ctx.session.user.id,
                browserAction: {
                  ...browserAction,
                  command: {
                    commandId: input.commandId,
                    action,
                  },
                },
              });
              routeMentionsAfterCommit(ctx.db, input.taskId, input.message);

              await resumeTaskFromFailed(ctx.db, input.taskId, {
                userId: ctx.session.user.id,
                source: "user",
              });
              // User action — clear the circuit-breaker counter and recover from a
              // nudge_loop errored coord after the exact question claim. Same
              // rationale as answerUserQuestion above.
              const dismissCoord = await getCoordinatorAgentForTask(ctx.db, input.taskId);
              if (dismissCoord) {
                await resetCounterForUserAction(ctx.db, dismissCoord.id);
              }
              return { ok: true as const };
            },
          );
        } catch (error) {
          throwQuestionActionConflict(error);
        }
      });
    }),

  sendCoordinatorInput: browserCommandProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        taskId: z.string().min(1),
        text: z.string().min(1).max(65535),
        commandId: commandIdSchema,
        documentRefs: documentRefsInputSchema.optional(),
        channelRefs: z.array(forgeItemIntentSchema).max(20).optional(),
        /** A follow-up of this task to close as abandoned in the same commit
         *  as this message (`engine/fold-in.ts`). */
        foldInTaskId: z.string().min(1).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await assertTrpcMarkdownDiagrams([
        { field: "text", markdown: normalizeMarkdown(input.text) },
      ]);
      return sendTaskChat(ctx, input);
    }),

  retryChatDelivery: browserCommandProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        taskId: z.string().min(1),
        eventId: z.string().min(1),
        commandId: commandIdSchema,
      }),
    )
    .mutation(async ({ ctx, input }) =>
      runBrowserCommand(ctx, input, "retryChatDelivery", async () => {
        await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
        const committed = await retryChat(ctx.db, input, ctx.session.user, "retryChatDelivery");
        const targetAgentId = committed.targetAgentId;
        if (targetAgentId)
          runAfterCommit(ctx.db, "chat delivery retry", async (db) => {
            await requestPendingInputDrain(db, targetAgentId, { kind: "ensure" });
          });
        return { ok: true as const };
      }),
    ),
  retryChatRouting: browserCommandProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        taskId: z.string().min(1),
        eventId: z.string().min(1),
        commandId: commandIdSchema,
      }),
    )
    .mutation(async ({ ctx, input }) =>
      runBrowserCommand(ctx, input, "retryChatRouting", async () => {
        await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
        const committed = await retryChat(ctx.db, input, ctx.session.user, "retryChatRouting");
        const effectId = committed.effectId;
        if (effectId)
          runAfterCommit(ctx.db, "chat routing retry", async (db) => {
            await runEffectSweep(db, {
              kinds: NORMAL_RUNTIME_EFFECT_KINDS,
              effectIds: [effectId],
              limit: 1,
            });
          });
        return { ok: true as const };
      }),
    ),
  cancelPendingChatInput: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        taskId: z.string().min(1),
        eventId: z.string().min(1),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      return { ok: true as const, ...(await discardChat(ctx.db, input, ctx.session.user.id)) };
    }),

  resetConversation: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        taskId: z.string().min(1),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const trows = await ctx.db
        .select()
        .from(tasks)
        .where(and(eq(tasks.id, input.taskId), taskVisibleToUserSql(ctx.session.user.id)))
        .limit(1);
      const task = trows[0];
      if (task?.projectId !== input.projectId) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
      }
      await retireResetUserQuestions(ctx.db, input.taskId);

      // Hard-stop all alive agents and clear sessionId so respawn doesn't --resume.
      // Also clear the loop circuit-breaker counter and errorType — this is a
      // user action that explicitly tears the conversation down, so any
      // accumulated nudge budget is moot.
      await endTaskPollGuardrailEpisodes(ctx.db, input.taskId);
      const agentRows = await ctx.db.select().from(agents).where(eq(agents.taskId, input.taskId));
      await resetConversationTestHooks.afterAgentRead?.();
      const resetIncarnations: { id: number; executionGeneration: number }[] = [];
      for (const selectedAgent of agentRows) {
        const agent =
          selectedAgent.errorType === EXECUTION_REPO_INVALIDATED
            ? await requireExecutionInvalidationTeardown(ctx.db, selectedAgent)
            : selectedAgent;
        // Preserve repository invalidation while clearing the transcript. The
        // exact generation/marker CAS rechecks concurrent invalidation and keeps
        // recovery behind normal execution-target validation. Unknown is set
        // before StopAgent so its exit cannot cascade into task failure.
        const claim = await claimAgentRowWithFence(ctx.db, {
          agent,
          values: ({ observed, invalidated }) => ({
            state: invalidated ? "errored" : "unknown",
            pid: null,
            // The hard stop ends the process, and its dev server and browsers with it.
            devServerId: null,
            devServerUrl: null,
            playwrightSessions: null,
            sessionId: null,
            sessionProvisional: false,
            promptSnapshot: null,
            promptSnapshotFingerprint: null,
            shutdownRequestedAt: null,
            dreamingRequestedAt: null,
            dreamingQueuedAt: null,
            systemInputCount: 0,
            ...(invalidated
              ? {
                  errorType: EXECUTION_REPO_INVALIDATED,
                  intentionalStopAt: observed.intentionalStopAt ?? new Date(),
                  stopReason: EXECUTION_REPO_INVALIDATED,
                  ...stoppedAtFor("errored"),
                  ...runningTimeFor("errored"),
                }
              : {
                  errorType: null,
                  ...stoppedAtFor("unknown"),
                  ...runningTimeFor("unknown"),
                }),
          }),
        }).catch((err: Error) => {
          if (err instanceof TaskRuntimePinChangedError) {
            throw new TRPCError({ code: "CONFLICT", message: err.message, cause: err });
          }
          throw err;
        });
        // Decided off the row the claim actually observed and stopped at the
        // generation it claimed, not off the pre-loop SELECT: if the claim
        // retried, the snapshot's generation belongs to an incarnation that no
        // longer exists and the runtime would reject the stop
        // (`runtime/src/engine/mod.rs`) while the live process stayed up.
        const stopTarget = claim.updated ?? claim.observed;
        const before = claim.observed;
        // Invalidated rows already sit at their superseding generation, which
        // their teardown gate checks exactly; they are not bumped again.
        if (claim.updated && !claim.invalidated) {
          resetIncarnations.push({
            id: claim.updated.id,
            executionGeneration: claim.updated.executionGeneration,
          });
        }
        const hadProcess =
          before.state !== "unknown" && before.state !== "errored" && before.pid != null;
        if (hadProcess && stopTarget.runtimeId && isRuntimeConnected(stopTarget.runtimeId)) {
          try {
            await executeStopAgent(stopTarget);
          } catch (err) {
            console.warn(`[task] shutdown agent ${String(agent.id)} on reset:`, err);
          }
        }
      }

      // After every StopAgent went out at its claimed generation: bump the
      // generations and close any question the stopped coordinator created meanwhile.
      // Ahead of the input cleanup, so an answer to such a question either
      // committed already (its input is removed below) or finds it closed.
      await fenceResetIncarnations(ctx.db, input.taskId, {
        retireQuestions: true,
        agents: resetIncarnations,
      });

      // A conversation reset deliberately abandons every queued input. Settle a
      // replacement first assignment in the same transaction as its removal,
      // with the goal parent locked before the child task.
      let replacementNotices = new EmittedSystemInputs();
      await withTaskTerminalLeaseRetry(ctx.db, () =>
        ctx.db.transaction(async (tx) => {
          replacementNotices = new EmittedSystemInputs();

          const parentLocks = await lockReplacementStartFailureParentRows(tx, input.taskId);
          await terminallyRemovePendingInputsForTask(tx, {
            taskId: input.taskId,
            reason: "deliberate_stop",
            commandIdPrefix: `reset-conversation:${input.taskId}:${crypto.randomUUID()}`,
            replacementFailureError:
              "conversation reset before consuming the replacement initial assignment",
            parentLocks,
            emitted: replacementNotices,
          });
        }),
      );
      await replacementNotices.publish(ctx.db);

      // Attribute the reset to the exact coordinator, if it exists.
      const primaryAgent = await getCoordinatorAgentForTask(ctx.db, input.taskId);

      // Append ConversationReset event
      const resetEvent = await commitTaskCardMutation(
        ctx.db,
        {
          taskId: input.taskId,
          writerKind: "task",
          entitySources: [],
          signals: [],
        },
        async (tx) => {
          await recordHumanTaskAction(tx, { taskId: input.taskId, userId: ctx.session.user.id });
          return insertTaskEventRow(tx, {
            taskId: input.taskId,
            agentId: primaryAgent?.id ?? null,
            eventType: "ConversationReset",
            source: "system",
            payload: { type: "ConversationReset" },
          });
        },
      );
      if (resetEvent) await publishInsertedTaskEvent(ctx.db, resetEvent);

      // Set eventsVisibleAfterId to the event just before the reset event
      if (resetEvent) {
        const prevRows = await ctx.db
          .select({ id: events.id })
          .from(events)
          .where(
            and(
              eq(events.taskId, input.taskId),
              lt(events.id, resetEvent.id),
              ne(events.eventType, "TaskStateTransition"),
            ),
          )
          .orderBy(desc(events.id))
          .limit(1);
        const prevId = prevRows[0]?.id ?? null;
        if (prevId) {
          const transcriptBoundary = productionTaskEntityMutationBoundary(ctx.db);
          await transcriptBoundary.settle(
            ctx.db.transaction((tx) =>
              transcriptBoundary.mutateInTransaction(tx, input.taskId, async (ownerTx) => {
                await ownerTx
                  .update(tasks)
                  .set({ eventsVisibleAfterId: prevId })
                  .where(
                    and(eq(tasks.id, input.taskId), taskVisibleToUserSql(ctx.session.user.id)),
                  );
                return { value: undefined, sources: ["tasks"] };
              }),
            ),
            [input.taskId],
          );
        }
      }

      return { ok: true as const };
    }),

  /**
   * Stop one agent. Used by the Stop item in the per-agent actions menu so
   * users can terminate one agent without archiving the whole task.
   */
  stopAgent: browserCommandProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        taskId: z.string().min(1),
        agentId: z.number().int().positive(),
        commandId: commandIdSchema,
      }),
    )
    .mutation(async ({ ctx, input }) => {
      return runBrowserCommand(ctx, input, "stopAgent", async () => {
        await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
        try {
          return await requestBrowserAgentStop(ctx.db, {
            ...input,
            userId: ctx.session.user.id,
          });
        } catch (err) {
          if (err instanceof BrowserAgentActionNotFoundError) {
            throw new TRPCError({ code: "NOT_FOUND", message: err.message });
          }
          if (err instanceof BrowserAgentActionStateError) {
            throw new TRPCError({ code: "BAD_REQUEST", message: err.message });
          }
          if (err instanceof BrowserAgentActionConflictError) {
            throw new TRPCError({ code: "CONFLICT", message: err.message });
          }
          throw err;
        }
      });
    }),

  /**
   * Ask an agent to compact its own conversation history. Each adapter has its
   * own way in (a slash command for Claude's TUI, `thread/compact/start` for
   * Codex, `/session/<id>/summarize` for opencode), so the runtime decides what
   * compaction means and this only carries the intent.
   *
   * `queued` is a success: the agent was mid-turn and the CLI compacts once the
   * turn ends.
   */
  compactAgent: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        taskId: z.string().min(1),
        agentId: z.number().int().positive(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const task = (
        await ctx.db
          .select()
          .from(tasks)
          .where(and(eq(tasks.id, input.taskId), taskVisibleToUserSql(ctx.session.user.id)))
          .limit(1)
      )[0];
      if (task?.projectId !== input.projectId) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
      }
      const agent = (
        await ctx.db.select().from(agents).where(eq(agents.id, input.agentId)).limit(1)
      )[0];
      if (agent?.taskId !== input.taskId) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Agent not found on this task" });
      }
      // Compaction acts on a live conversation, so unlike `stopAgent` this does
      // gate on a running process: there is nothing to compact otherwise.
      if (agent.state === "unknown" || agent.state === "errored" || agent.pid == null) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: `Agent ${String(agent.id)} is ${agent.state} with no live process; nothing to compact`,
        });
      }
      if (!agent.runtimeId || !isRuntimeConnected(agent.runtimeId)) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: agent.runtimeId
            ? await runtimeUnavailableMessage(
                ctx.db,
                agent.runtimeId,
                "The agent runtime is not connected",
              )
            : "The agent runtime is not connected",
        });
      }

      const authority = authorityForRuntime(agent.runtimeId);
      if (!authority)
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "The agent runtime is not connected",
        });
      const witness = {
        taskId: input.taskId,
        agentId: agent.id,
        runtimeId: agent.runtimeId,
        executionGeneration: agent.executionGeneration,
      };
      try {
        const ack = await sendRuntimeCommand(
          agent.runtimeId,
          compactAgentCommand(String(agent.id), agent.executionGeneration),
          undefined,
          authority,
          undefined,
          browserAgentExecutionPolicy.before({ db: ctx.db, authority }, witness),
          browserAgentExecutionPolicy.fence({ db: ctx.db, authority }, witness),
        );
        // An accepting ack already means the runtime took the command; only the
        // applied/queued nuance comes from `result`. Treat a missing or
        // unreadable result as `applied` rather than reporting a success as a
        // failure.
        await recordAcceptedRuntimeHumanAction(ctx.db, input.taskId, ctx.session.user.id);
        const outcome = compactAgentOutcomeSchema.safeParse(ack.result);
        return outcome.success ? outcome.data : { status: "applied" as const };
      } catch (err) {
        if (err instanceof TaskExecutionPausedError)
          throw new TRPCError({ code: "PRECONDITION_FAILED", message: err.message, cause: err });
        console.error("[compaction] failed:", err);
        // Runtime ack text stays server-side; only its typed code or class is shown.
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message:
            err instanceof CommandAckRejectedError
              ? `Runtime ${agent.runtimeId} refused compaction of agent ${String(agent.id)} (${err.errorCode ?? err.errorClass ?? "rejected"})`
              : `Compaction of agent ${String(agent.id)} failed on runtime ${agent.runtimeId}`,
          cause: err,
        });
      }
    }),

  /** Export any agent's session, with an events-only ZIP when its runtime cannot contribute. */
  exportAgentSession: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        taskId: z.string().min(1),
        agentId: z.number().int().positive(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const task = (
        await ctx.db
          .select()
          .from(tasks)
          .where(and(eq(tasks.id, input.taskId), taskVisibleToUserSql(ctx.session.user.id)))
          .limit(1)
      )[0];
      if (task?.projectId !== input.projectId) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
      }
      const agent = (
        await ctx.db.select().from(agents).where(eq(agents.id, input.agentId)).limit(1)
      )[0];
      if (agent?.taskId !== input.taskId) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Agent not found on this task" });
      }
      if (agent.sessionProvisional) {
        throw new TRPCError({
          code: "CONFLICT",
          message: `Agent ${String(agent.id)} session is not resumable yet: the runtime has not confirmed its session id`,
        });
      }

      const exportId = ulid();
      const filename = `unc-session-${input.taskId}-${String(agent.id)}.zip`;
      const adapter = agent.agentConfig.type;
      const meta = {
        exportId,
        taskId: input.taskId,
        agentId: agent.id,
        requestedBy: ctx.session.user.id,
        accountId: project.accountId,
        projectId: project.id,
        filename,
        createdAt: Date.now(),
      };

      // Same derivation `PurgeAgentSession` uses. The agent's own immutable
      // execution target wins over the project's current repo, and a `scratch`
      // target means repo-less — which the runtime reads as "scratch workspace
      // layout", not "fall back to the project repo".
      const repoUrl =
        agent.executionRepo?.kind === "git"
          ? agent.executionRepo.repoUrl
          : agent.executionRepo?.kind === "scratch"
            ? null
            : project.repoUrl;

      const manifestBase = {
        exportId,
        taskId: input.taskId,
        agentId: agent.id,
        agentName: agent.wireName,
        adapter,
        sessionId: agent.sessionId,
        exportedAt: new Date().toISOString(),
      };

      if (agent.runtimeId && isRuntimeConnected(agent.runtimeId)) {
        const { eventsUrl, uploadUrl } = await runtimeSessionExportUrls(exportId);
        await registerExport(ctx.db, meta);
        const completion = registerSessionExport(meta);
        // The waiter is settled by the runtime's POST; a rejection here is
        // handled below, so keep an early failure from surfacing as an
        // unhandled rejection.
        completion.catch(() => undefined);
        const runtimeId = agent.runtimeId;
        try {
          const relayed = runtimeSocketOnAnotherReplica(runtimeId);
          await sendRuntimeCommand(
            runtimeId,
            exportAgentSessionCommand({
              agentId: String(agent.id),
              adapter,
              sessionId: agent.sessionId,
              repoUrl,
              exportId,
              eventsUrl,
              uploadUrl,
              manifest: JSON.stringify(manifestBase),
            }),
          );
          if (
            !(await waitForExport(ctx.db, exportId, completion, () =>
              isRuntimeStillConnected(ctx.db, runtimeId, relayed),
            ))
          )
            throw new Error("Runtime export unavailable");
          rejectSessionExport(exportId, "durable export completed");
          return { url: `/api/session-export/${exportId}/download`, filename };
        } catch (err) {
          await failExport(ctx.db, exportId);
          rejectSessionExport(exportId, "superseded by events-only fallback");
          if (await getDownloadableExport(ctx.db, exportId))
            return { url: `/api/session-export/${exportId}/download`, filename };
          const fallbackId = ulid();
          return buildEventsOnlyExport(
            ctx.db,
            { ...meta, exportId: fallbackId },
            { ...manifestBase, exportId: fallbackId },
            [`Runtime transcript unavailable: ${reportPublicFailure(err, "session-export")}`],
          );
        }
      }

      return buildEventsOnlyExport(ctx.db, meta, manifestBase, [
        "The agent's runtime is not connected — this export contains the event feed only.",
      ]);
    }),

  /**
   * Manually start (respawn) an `unknown` or `errored` agent. Bypasses the
   * auto-respawn cap and resets the per-agent restart counter so the agent
   * gets a fresh window of automatic recovery if it errors again.
   */
  respawnAgent: browserCommandProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        taskId: z.string().min(1),
        agentId: z.number().int().positive(),
        commandId: commandIdSchema,
        /** Sent by the Claude auth panel's Start after an API-key save. */
        apiKeyRecovery: z.literal(true).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      return runBrowserCommand(ctx, input, "respawnAgent", async () => {
        await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
        try {
          const result = await requestBrowserAgentRespawn(ctx.db, {
            participantUserId: ctx.session.user.id,
            ...input,
            userId: ctx.session.user.id,
          });
          return result;
        } catch (err) {
          if (err instanceof BrowserAgentActionNotFoundError) {
            throw new TRPCError({ code: "NOT_FOUND", message: err.message });
          }
          if (err instanceof BrowserAgentActionStateError) {
            throw new TRPCError({ code: "BAD_REQUEST", message: err.message });
          }
          if (err instanceof BrowserAgentActionConflictError) {
            throw new TRPCError({ code: "CONFLICT", message: err.message });
          }
          if (
            (err instanceof Error && isMcpToolError(err) && !err.failure) ||
            err instanceof ExecutionRepoUnavailableError
          ) {
            throw new TRPCError({ code: "PRECONDITION_FAILED", message: err.message });
          }
          throw err;
        }
      });
    }),

  startTask: browserCommandProcedure
    .input(
      z
        .object({
          projectId: z.string().min(1),
          taskId: z.string().min(1),
          adapterType: runtimeAdapterTypeSchema,
          model: z.string().min(1).max(256),
          effort: effortInputSchema,
          runtimeId: z.string().min(1).optional(),
          action: taskAvailableActionSchema,
          commandId: z.string().min(1).max(512),
        })
        .strict(),
    )
    .mutation(async ({ ctx, input }) => {
      return runBrowserCommand(ctx, input, "startTask", async () => {
        const { project, task, goalStartWitness, wf, rt } = await withReadConnection(
          ctx.db,
          async (reader) => {
            const project = await getProjectForUser(reader, ctx.session.user.id, input.projectId);
            const accountId = project.accountId;

            const snapshot = await resolveTaskStateSnapshot(reader, input.taskId);
            const task = snapshot?.task;
            if (task?.projectId !== input.projectId) {
              throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
            }
            const taskState = snapshot?.state ?? null;
            if (taskState === null) {
              throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Task state missing" });
            }
            await admitBrowserFirstStart(reader, {
              taskId: task.id,
              task,
              taskState,
              action: input.action,
              commandId: input.commandId,
            });
            const isInitialSetup = taskState.phase === "setup";
            const goalStartWitness = await resolveGoalStartWitness(reader, task);
            if (!task.workflowId) {
              throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Task has no workflow" });
            }

            const wf = snapshot?.workflow;
            if (!wf) {
              throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Workflow not found" });
            }

            const explicitRuntimeId = input.runtimeId;
            if (isInitialSetup && explicitRuntimeId) {
              await assertExplicitRuntimeEligible(
                reader,
                explicitRuntimeId,
                accountId,
                ctx.session.user.id,
              );
            }

            let rt: typeof runtimes.$inferSelect;
            try {
              rt = await resolveTaskRuntime(
                reader,
                {
                  ...task,
                  accountId,
                  actorAdmission: isInitialSetup
                    ? {
                        accountId,
                        userId: ctx.session.user.id,
                        assertEligible: assertRuntimeActorEligible,
                      }
                    : undefined,
                },
                { explicitRuntimeId },
              );
            } catch (err) {
              if (err instanceof Error && isMcpToolError(err) && !err.failure) {
                throw new TRPCError({ code: "PRECONDITION_FAILED", message: err.message });
              }
              throw err;
            }
            if (isInitialSetup) assertRuntimeActorAssignment(rt, accountId, ctx.session.user.id);
            return { project, task, goalStartWitness, wf, rt };
          },
        );

        // The parent goal's child-workflow config initializes Task Setup, but a
        // direct start is an explicit child-task choice and takes precedence.
        // Routed start has no such input and resolves the parent default through
        // the canonical first-start path.
        const spawnConfig: AgentConfig = {
          type: input.adapterType,
          model: input.model,
          ...(input.effort === undefined ? {} : { effort: input.effort }),
        };

        // Canonical first start records the coordinator and runtime pin, arms
        // the spawn and assignment, and initializes workflow agents. Spawn
        // failure retains INTERNAL_SERVER_ERROR shaping and the recorded
        // failure event's message.
        const admission: { outcome?: import("@/lib/browser-command").CommandOutcome } = {};
        let result: { agentId: number; spawned: true };
        try {
          result = await spawnCoordinatorAndDeliverTask(ctx.db, {
            actorUserId: ctx.session.user.id,
            participantUserId: ctx.session.user.id,
            task,
            project,
            coordinatorRoleId: wf.coordinatorRoleId,
            rt,
            spawnConfig,
            autoResumeOnQuota: project.autoResumeOnQuota,
            action: {
              commandId: input.commandId,
            },
            ingress: "browser",
            onCommittedFirstStart: ({ eventId, effectId }) => {
              admission.outcome = {
                kind: "startTask",
                commandId: input.commandId,
                replayed: false,
                committedVersion: null,
                state: "accepted",
                eventId,
                attemptId: effectId,
              };
            },
            goalStartWitness,
          });
        } catch (err) {
          if (err instanceof TRPCError && err.code === "FORBIDDEN") throw err;
          if (
            err instanceof Error &&
            (err instanceof CodeTargetRepositoryMismatchError ||
              err.name === "CodeTargetRepositoryMismatchError")
          )
            throw new TRPCError({
              code: "PRECONDITION_FAILED",
              message: err.message,
            });
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: "Spawn failed",
            cause: err,
          });
        }

        return { ...result, ...(admission.outcome ? { commandOutcome: admission.outcome } : {}) };
      });
    }),

  spawnCoordinator: browserCommandProcedure
    .input(
      z
        .object({
          projectId: z.string().min(1),
          taskId: z.string().min(1),
          adapterType: runtimeAdapterTypeSchema,
          model: z.string().min(1).max(256),
          effort: effortInputSchema,
          runtimeId: z.string().min(1).optional(),
          action: taskAvailableActionSchema,
          commandId: z.string().min(1).max(512),
        })
        .strict(),
    )
    .mutation(async ({ ctx, input }) => {
      return runBrowserCommand(ctx, input, "spawnCoordinator", async () => {
        const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
        const accountId = project.accountId;

        const trows = await ctx.db
          .select()
          .from(tasks)
          .where(and(eq(tasks.id, input.taskId), taskVisibleToUserSql(ctx.session.user.id)))
          .limit(1);
        const task = trows[0];
        if (task?.projectId !== input.projectId) {
          throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
        }
        if (!task.workflowId) {
          throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Task has no workflow" });
        }
        const goalStartWitness = await resolveGoalStartWitness(ctx.db, task);
        const taskState = await resolveTaskState(ctx.db, task.id);
        if (taskState === null) {
          throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Task state missing" });
        }
        await admitBrowserFirstStart(ctx.db, {
          taskId: task.id,
          task,
          taskState,
          action: input.action,
          commandId: input.commandId,
        });
        const firstStartAction = {
          commandId: input.commandId,
        };

        const wfRows = await ctx.db
          .select()
          .from(workflows)
          .where(eq(workflows.id, task.workflowId))
          .limit(1);
        const wf = wfRows[0];
        if (!wf) {
          throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Workflow not found" });
        }

        // Check if agent is already alive. Resolve by the unique (task_id,
        // wire_name) identity, not roleId: `wf.coordinatorRoleId` can change after
        // the coordinator was spawned (role re-version), and a roleId-based lookup
        // would then miss the live coordinator row, fall through to the INSERT
        // branch below, and collide on the agents_task_wire_name_unique index (500).
        const existingAgentRows = await ctx.db
          .select()
          .from(agents)
          .where(and(eq(agents.taskId, input.taskId), eq(agents.wireName, "coordinator")))
          .limit(1);
        const existingAgent = existingAgentRows[0];
        const [recordedFirstStart] = await ctx.db
          .select({ id: events.id })
          .from(events)
          .where(
            and(
              eq(events.taskId, task.id),
              eq(events.dedupeKey, `task-first-start:${input.commandId}`),
            ),
          )
          .limit(1);

        // Liveness = the codebase's canonical definition (worktree-sweep.ts
        // "keep-agent-live"): a non-`unknown`, non-`errored` state on a connected
        // runtime. We deliberately do NOT gate on `pid != null`: a mid-spawn agent
        // — the `state:"working", pid:null` row written before the runtime's pid
        // ack lands — is live, and treating it as dead would respawn it and
        // duplicate the coordinator on a race.
        // Genuinely dead agents (`unknown`/`errored`) still (re)spawn below.
        if (
          existingAgent &&
          existingAgent.state !== "unknown" &&
          existingAgent.state !== "errored" &&
          existingAgent.runtimeId &&
          isRuntimeConnected(existingAgent.runtimeId) &&
          recordedFirstStart === undefined
        ) {
          throw new TRPCError({ code: "CONFLICT", message: "Coordinator is already running" });
        }

        if (recordedFirstStart === undefined && input.runtimeId) {
          await assertExplicitRuntimeEligible(
            ctx.db,
            input.runtimeId,
            accountId,
            ctx.session.user.id,
          );
        }

        // If the task is already pinned (e.g. coordinator is being respawned
        // after exit), the same runtime is reused; passing a different
        // `input.runtimeId` is rejected.
        let rt: typeof runtimes.$inferSelect;
        try {
          rt = await resolveTaskRuntime(
            ctx.db,
            {
              ...task,
              actorAdmission:
                recordedFirstStart === undefined
                  ? {
                      accountId,
                      userId: ctx.session.user.id,
                      assertEligible: assertRuntimeActorEligible,
                    }
                  : undefined,
            },
            { explicitRuntimeId: input.runtimeId },
          );
        } catch (err) {
          if (err instanceof Error && isMcpToolError(err) && !err.failure) {
            throw new TRPCError({ code: "PRECONDITION_FAILED", message: err.message });
          }
          throw err;
        }
        if (recordedFirstStart === undefined)
          assertRuntimeActorAssignment(rt, accountId, ctx.session.user.id);

        // Model identity is immutable across a session-resume respawn: when the
        // existing coordinator has a live CLI session, preserve its agentConfig and
        // ignore the caller-supplied adapter/model. The composer locks the model
        // selectors whenever a session is present, so any input.model sent for a
        // resume is meaningless and must never overwrite the agent's real model (a
        // stale/default "sonnet" could otherwise silently switch the model).
        // Only a fresh start (no agent, or sessionId null after /clear)
        // applies the input model.
        const spawnConfig: AgentConfig =
          existingAgent?.sessionId != null && recordedFirstStart === undefined
            ? existingAgent.agentConfig
            : {
                type: input.adapterType,
                model: input.model,
                ...(input.effort === undefined ? {} : { effort: input.effort }),
              };
        if (!existingAgent || taskState.phase === "setup" || recordedFirstStart !== undefined) {
          if (taskState.phase !== "setup" && recordedFirstStart === undefined) {
            throw new TRPCError({
              code: "CONFLICT",
              message: `Task is in ${taskState.phase} but has no coordinator agent to spawn`,
            });
          }
          try {
            const result = await spawnCoordinatorAndDeliverTask(ctx.db, {
              actorUserId: ctx.session.user.id,
              participantUserId: ctx.session.user.id,
              task,
              project,
              coordinatorRoleId: wf.coordinatorRoleId,
              rt,
              spawnConfig,
              autoResumeOnQuota: project.autoResumeOnQuota,
              action: firstStartAction,
              ingress: "browser",
              goalStartWitness,
              ...(existingAgent ? { existingAgent } : {}),
            });
            return result;
          } catch (err) {
            if (err instanceof TRPCError && err.code === "FORBIDDEN") throw err;
            if (
              err instanceof Error &&
              (err instanceof CodeTargetRepositoryMismatchError ||
                err.name === "CodeTargetRepositoryMismatchError")
            )
              throw new TRPCError({
                code: "PRECONDITION_FAILED",
                message: err.message,
              });
            throw new TRPCError({
              code: "INTERNAL_SERVER_ERROR",
              message: "Spawn failed",
              cause: err,
            });
          }
        }
        await requestBrowserAgentRespawn(ctx.db, {
          participantUserId: ctx.session.user.id,
          projectId: input.projectId,
          taskId: input.taskId,
          agentId: existingAgent.id,
          commandId: input.commandId,
          userId: ctx.session.user.id,
          coordinatorConfig: spawnConfig,
        });
        return { agentId: existingAgent.id, spawned: true as const };
      });
    }),

  /** Project roles that may join this task from the sidebar `+` or a chat mention. */
  listJoinableRoles: protectedProcedure
    .input(z.object({ projectId: z.string().min(1), taskId: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const [task] = await ctx.db
        .select({ projectId: tasks.projectId })
        .from(tasks)
        .where(and(eq(tasks.id, input.taskId), taskVisibleToUserSql(ctx.session.user.id)))
        .limit(1);
      if (task?.projectId !== input.projectId) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
      }
      return listJoinableRoles(ctx.db, input.taskId);
    }),

  /** Add a colleague of `roleId` to the task and tell the coordinator. */
  addColleague: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        taskId: z.string().min(1),
        roleId: z.string().min(1),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const [task] = await ctx.db
        .select()
        .from(tasks)
        .where(and(eq(tasks.id, input.taskId), taskVisibleToUserSql(ctx.session.user.id)))
        .limit(1);
      if (task?.projectId !== input.projectId) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
      }
      try {
        const outcome = await joinColleague(ctx.db, {
          participantUserId: ctx.session.user.id,
          taskId: task.id,
          roleId: input.roleId,
        });
        if (outcome.joined) {
          await notifyColleagueJoined(ctx.db, {
            task,
            agent: outcome.agent,
            role: outcome.role,
            userWire: formatUserWire(ctx.session.user.name),
          });
        }
        return { ok: true as const, wireName: outcome.agent.wireName, joined: outcome.joined };
      } catch (err) {
        if (err instanceof Error && isMcpToolError(err) && !err.failure) {
          throw new TRPCError({ code: "PRECONDITION_FAILED", message: err.message });
        }
        throw err;
      }
    }),

  /**
   * Run a control-plane-driven validation pass on demand (validator path only).
   * The client gates this on `hasValidator`; a validator-less workflow has
   * nobody to dispatch to and shows no button at all.
   *
   * Both kinds are manual-requestable, and neither reads `validationEffort`:
   * the dial bounds the AUTOMATIC gates, so a user can start a pass on a task
   * with effort `off` or past its budget. The pass carries `automatic: false`,
   * which is what keeps it from ever failing the task.
   */
  requestValidation: protectedProcedure
    .input(
      z
        .object({
          projectId: z.string().min(1),
          taskId: z.string().min(1),
          kind: z.enum(["plan", "result"]),
          request: validationRequestSchema,
          commandId: z.string().min(1).max(512),
        })
        .strict(),
    )
    .mutation(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const trows = await ctx.db
        .select()
        .from(tasks)
        .where(and(eq(tasks.id, input.taskId), taskVisibleToUserSql(ctx.session.user.id)))
        .limit(1);
      const task = trows[0];
      if (task?.projectId !== input.projectId) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
      }
      try {
        const goalRequest = "kind" in input.request ? input.request : null;
        const regularRequest = "kind" in input.request ? undefined : input.request;
        if (task.kind === "goal" && (input.kind !== "plan" || !goalRequest))
          throw new McpToolError("goal Plan validation requires an exact pending Plan witness");
        if (task.kind !== "goal" && goalRequest)
          throw new McpToolError("goal Plan witness requires a goal task");
        const res =
          task.kind === "goal" && goalRequest
            ? await requestGoalPlanValidation(ctx.db, {
                authority: {
                  origin: "browser",
                  goalTaskId: task.id,
                  planId: goalRequest.target.planId,
                  coordinator: goalRequest.coordinator,
                  validatorRoleId: goalRequest.validatorRoleId,
                },
                requesterUserId: ctx.session.user.id,
                commandId: input.commandId,
                passes: [{ assignment: GOAL_PLAN_VALIDATION_ASSIGNMENT }],
              })
            : await requestValidation(ctx.db, {
                participantUserId: ctx.session.user.id,
                taskId: input.taskId,
                kind: input.kind,
                automatic: false,
                commandId: input.commandId,
                ingress: "browser",
                renderedRequest: regularRequest,
                requesterUserId: ctx.session.user.id,
              });
        const state = await resolveTaskState(ctx.db, input.taskId);
        if (state === null) {
          throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
        }
        return { ok: true as const, ...res, state };
      } catch (err) {
        if (err instanceof Error && isMcpToolError(err) && !err.failure) {
          throw new TRPCError({
            code: err.message.startsWith("rendered ") ? "CONFLICT" : "PRECONDITION_FAILED",
            message: err.message,
          });
        }
        throw err;
      }
    }),

  retryResultValidation: protectedProcedure
    .input(
      z
        .object({
          projectId: z.string().min(1),
          taskId: z.string().min(1),
          resultId: z.string().min(1),
          attemptId: z.string().min(1),
          commandId: z.string().min(1).max(512),
        })
        .strict(),
    )
    .mutation(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const [owner] = await ctx.db
        .select({
          projectId: tasks.projectId,
          resultId: resultAttempts.resultId,
          state: resultAttempts.state,
          currentAttemptId: taskResults.currentAttemptId,
          resultState: taskResults.state,
        })
        .from(tasks)
        .innerJoin(resultAttempts, eq(resultAttempts.taskId, tasks.id))
        .innerJoin(taskResults, eq(taskResults.id, resultAttempts.resultId))
        .where(
          and(
            eq(tasks.id, input.taskId),
            eq(resultAttempts.id, input.attemptId),
            eq(resultAttempts.resultId, input.resultId),
          ),
        )
        .limit(1);
      const attemptRefusal =
        owner?.projectId !== input.projectId
          ? `Result attempt ${input.attemptId} is not on this task`
          : owner.currentAttemptId !== input.attemptId
            ? `Result attempt ${input.attemptId} is no longer current (current: ${owner.currentAttemptId ?? "none"})`
            : owner.resultState !== "open"
              ? `Result ${input.resultId} is ${owner.resultState}, not open`
              : owner.state !== "submitted"
                ? `Result attempt ${input.attemptId} is ${owner.state}, not submitted`
                : null;
      if (attemptRefusal !== null) {
        throw new TRPCError({ code: "CONFLICT", message: attemptRefusal });
      }
      const state = await resolveTaskState(ctx.db, input.taskId);
      if (state?.phase !== "assess") {
        throw new TRPCError({
          code: "CONFLICT",
          message: `Task is in ${state?.phase ?? "no phase"}; Result validation needs assess`,
        });
      }
      const reviewOwner = state.deliverableReviewOwner;
      if (reviewOwner?.kind !== "result_attempt" || reviewOwner.id !== input.attemptId) {
        throw new TRPCError({
          code: "CONFLICT",
          message: `Review owner is ${reviewOwner === null ? "none" : `${reviewOwner.kind} ${reviewOwner.id}`}, not Result attempt ${input.attemptId}`,
        });
      }
      const validationId = await ensureResultAttemptValidation(ctx.db, {
        taskId: input.taskId,
        attemptId: input.attemptId,
        nextPass: { commandId: input.commandId, userId: ctx.session.user.id },
      });
      // On a parked review the pass's assignment row wakes the task.
      if (validationId !== null) await wakeDormantValidationTarget(ctx.db, input.taskId);
      return {
        ok: true as const,
        status: validationId === null ? ("unavailable" as const) : ("started" as const),
        validationId,
      };
    }),

  gitFetch: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        taskId: z.string().min(1),
        requestId: z.uuid().optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const trows = await ctx.db
        .select()
        .from(tasks)
        .where(and(eq(tasks.id, input.taskId), taskVisibleToUserSql(ctx.session.user.id)))
        .limit(1);
      const task = trows[0];
      if (task?.projectId !== input.projectId) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
      }
      await requestGitFetch(ctx.db, {
        project,
        task,
        userId: ctx.session.user.id,
        requestId: input.requestId,
      });
      return { fetched: true as const };
    }),

  gitPush: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        taskId: z.string().min(1),
        requestId: z.uuid().optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const trows = await ctx.db
        .select()
        .from(tasks)
        .where(and(eq(tasks.id, input.taskId), taskVisibleToUserSql(ctx.session.user.id)))
        .limit(1);
      const task = trows[0];
      if (task?.projectId !== input.projectId) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
      }
      try {
        await pushCoordinator(ctx.db, input.taskId, ctx.session.user.id, input.requestId);
      } catch (err) {
        throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Push failed", cause: err });
      }
      return { started: true as const };
    }),

  // SECURITY: `sshPrivateKey` is forwarded to the runtime once (consumed by an
  // in-memory git credential) and never persisted on this side. Do not add logging
  // that includes `input` to this mutation.
  gitPushWithSshKey: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        taskId: z.string().min(1),
        requestId: z.uuid().optional(),
        sshPrivateKey: sealedEnvelopeSchema,
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      requireSecretBinding(input.sshPrivateKey, sshKeyBinding(project.repoUrl ?? ""));
      const key = await (await brokerFor(ctx.db, project.accountId)).publicKey(project.accountId);
      if (input.sshPrivateKey.kid !== key.kid)
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "SSH key envelope must use the project's active account key",
        });
      const trows = await ctx.db
        .select()
        .from(tasks)
        .where(and(eq(tasks.id, input.taskId), taskVisibleToUserSql(ctx.session.user.id)))
        .limit(1);
      const task = trows[0];
      if (task?.projectId !== input.projectId) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
      }
      try {
        await pushCoordinatorWithSshKey(
          ctx.db,
          input.taskId,
          input.sshPrivateKey,
          ctx.session.user.id,
          input.requestId,
        );
      } catch (err) {
        throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Push failed", cause: err });
      }
      return { started: true as const };
    }),

  gitRebase: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        taskId: z.string().min(1),
        requestId: z.uuid().optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const trows = await ctx.db
        .select()
        .from(tasks)
        .where(and(eq(tasks.id, input.taskId), taskVisibleToUserSql(ctx.session.user.id)))
        .limit(1);
      const task = trows[0];
      if (task?.projectId !== input.projectId) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
      }
      const { baseBranch } = await requestGitRebase(ctx.db, {
        project,
        task,
        userId: ctx.session.user.id,
        requestId: input.requestId,
      });

      return { rebaseRequested: true as const, baseBranch };
    }),

  gitMerge: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        taskId: z.string().min(1),
        requestId: z.uuid().optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const trows = await ctx.db
        .select()
        .from(tasks)
        .where(and(eq(tasks.id, input.taskId), taskVisibleToUserSql(ctx.session.user.id)))
        .limit(1);
      const task = trows[0];
      if (task?.projectId !== input.projectId) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
      }
      const { baseBranch } = await requestGitRebase(ctx.db, {
        project,
        task,
        userId: ctx.session.user.id,
        requestId: input.requestId,
        mode: "merge",
      });

      return { mergeRequested: true as const, baseBranch };
    }),
});
