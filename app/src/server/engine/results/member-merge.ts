import { PROVIDER_COMMAND_ACK_SLACK_MS } from "@/server/runtime/command-timeouts";
import { lockProjectCoverage } from "@/server/git/remote-connection";
import {
  providerMergeReceiptSelection,
  providerReviewHasExactBinding,
} from "./provider-merge-checkpoint";
import {
  readTaskExecutionRepository,
  type PinnedExecutionRepository,
} from "@/server/git/task-repository";
import { exactLockedMemberDesignation } from "./publication";
import {
  preparePinnedFence,
  pinnedFenceRemoteSelection,
  lockPinnedPublication,
  type MemberPinnedFenceRemote,
  type PinnedFence,
} from "./pinned-publication-fence";
import { pinnedAction } from "./pinned-request";
import { collectTaskEventPublication } from "@/server/engine/events";
import { insertChatFailureEvent } from "@/server/engine/chat-failure-events";
import {
  forgeFailureDetail,
  forgeFailureReason,
  providerErrorCause,
} from "@/server/engine/chat-failure-copy";
import { UnsentDispatchContentionError } from "@/server/db/unsent-dispatch-contention";
import { NORMAL_RUNTIME_EFFECT_KINDS } from "@/server/task-state/effects/lanes";
import { CommandRecoveringError } from "@/server/task-state/command-refused-error";
import { requestResultDocumentApplicationRecovery } from "./document-application-owner";
import { declareTaskEntitySources } from "@/server/task-state/entity-source-declarations";
import { rearmEffect } from "@/server/task-state/effects/rearm";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import {
  prepareExpiredExternalEffectAdmission,
  withExternalEffect,
  effectExternalFailure,
} from "@/server/task-state/effects/external";
import { recordHumanTaskAction } from "@/server/engine/task-participants";
import { recordForgeSelfOperation } from "@/server/integrations/routing/self-activity";
import { isRuntimeAbsentError } from "@/server/git/runtime-required";
import { isRepositoryRuntimeWaitable } from "@/server/runtime/repository-reach";
import {
  documentApplicationHoldsMemberMerge,
  settleMemberMergeFromProviderReview,
} from "./provider-merge-reconciliation";

import { AccountDeletionStartedError } from "@/server/db/account-deletion-authority";
import { seedTaskOwnerForPublication } from "@/server/task-state/entity-publication";
import { leaseEffectProviderAttempt } from "@/server/task-state/effects/provider-dispatch";
import {
  beginProviderDispatchLease,
  ProviderDispatchLeaseExpired,
  prepareProviderDispatchAccount,
} from "@/server/db/provider-dispatch-lease";
import { retryResultReviewPreparation } from "./review-locks";
import {
  lockNormalWorkProjects,
  ProjectDeletionStartedError,
  withNormalWorkProviderPrefix,
} from "@/server/db/normal-work-authority";
import { lockDocumentBindingAuthorities } from "@/server/integrations/provider-sync-storage";
import { frozenResultInputBindingIds, loadFrozenResultItems } from "./invalidation";
import {
  prepareResultPublicationAuthority,
  prelockResultPublicationAuthority,
  prelockResultPublicationParticipants,
  recheckResultPublicationParticipants,
  assertResultPublicationAuthorityHeld,
} from "./publication-authority";
import { getResultDocumentPublicationProvider } from "./document-publication";
import {
  sameResultDocumentPublication,
  resultDocumentPublicationRefSchema,
} from "./document-publication-schema";
import type { ResultDocumentPublicationRef } from "@/server/db/json-types";
import {
  hasPriorMergeabilityChecking,
  mergeabilityEpisode,
  newMergeabilityEpisode,
  sameHead,
  recentlyProbed,
  sameMergeabilityEpisode,
} from "../mergeability-state";
import { armMergeabilityProbe, type MergeabilityRepository } from "../mergeability-probe";
import {
  applyMergeabilityStatusInTransaction,
  updateWebhookArtifactInTransaction,
} from "@/server/integrations/forge/artifact-state";
import { emptyWebhookCoreResult } from "@/server/integrations/forge/state-result";
import { publishProjectWebhookResult } from "@/server/git/webhook-ingest";
import { analyzeTaskMemoryHeads, LeaseLostError } from "@/server/engine/memory/stage-apply";
import {
  freezeResultMemoryApplication,
  prelockResultMemoryOwner,
  resultMemoryLease,
  repairResultMemoryConflicts,
} from "./memory-application";
import { reportPublicFailure } from "@/server/public-error";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { authorizesPrArtifactRepository } from "../pr-artifact-repository";
import { assertGoalMemberCompletionAllowed } from "./goal-member-acceptance";
import { resultMemberMergeHeldForE2e } from "./member-merge-e2e-hold";
import { appendUserResultDecision } from "./user-decisions";
import { productionTaskEntityMutationBoundary } from "@/server/engine/user-signals";
import type { TaskEntityMutationBoundary } from "@/server/task-state/entity-mutation";
import { withNotificationPublicationTransaction } from "@/server/notifications/notifications";
import {
  browserCommandMetadata,
  recordBrowserCommandAdmission,
} from "@/server/task-state/browser-command-context";
import {
  findCommittedCommand,
  memberMergeCommandOutcome,
} from "@/server/task-state/command-outcome";
import type { CommandOutcome } from "@/lib/browser-command";
import {
  lockTaskCardMutation,
  recordTaskCardUpsert,
  commitOptionalTaskCardMutation,
  commitTaskCardMutation,
} from "@/server/task-state/card-publication";
import {
  armOriginKeyEffects,
  preallocateEffectIntents,
  stableTaskEffectOriginKey,
} from "@/server/task-state/effects/arm";
import type { TaskEffectRow } from "@/server/task-state/effects/claim";
import { EFFECT_INTENT_SPECS } from "@/server/task-state/effects/intents";
import {
  completeEffect,
  effectSuccessColumns,
  lockActiveEffectLeaseForCommit,
  lockEffectLeaseForSend,
  lockActiveEffectLeaseAtGrant,
  renewLease,
  type EffectLeaseRef,
} from "@/server/task-state/effects/lease";
import { dbNowPlus } from "@/server/db/sql-clock";
import type { EffectHandlerResult } from "@/server/task-state/effects/routing";
import { runAfterCommit } from "@/server/task-state/effects/deferred-dispatch";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { randomUUID } from "node:crypto";
import { and, eq, inArray, isNull, lte, ne, notExists, or, sql } from "drizzle-orm";
import { ulid } from "ulid";
import {
  MEMBER_MERGE_BASE_BRANCH_CHANGED,
  RESULT_MERGE_AUTHORITY_LOST_MESSAGE,
  RESULT_MERGE_IN_PROGRESS_MESSAGE,
  RESULT_MERGE_RETRY_MESSAGE,
  RESULT_MERGE_UNRESOLVED_MESSAGE,
} from "@/lib/result-command-attempt";
import type { AppDb } from "@/server/db/client";
import {
  artifacts,
  members,
  projects,
  projectGitRemotes,
  resultAttemptPublications,
  resultAttempts,
  resultItems,
  resultMemberMergeCommands,
  resultReviews,
  providerEventReceipts,
  taskResults,
  taskStates,
  tasks,
  taskEffects,
} from "@/server/db/schema";
import { McpToolError } from "@/server/engine/delivery";
import { ValidationCancellationConflictError } from "@/server/engine/validation-rounds";
import {
  GitProviderError,
  GitProviderMergeRacedError,
  GitProviderMergeRefusedError,
  GitProviderMergeTargetChangedError,
  GitProviderRateLimitedError,
} from "@/server/git/errors";
import {
  describeProviderMergeRefusal,
  mergeConflictMessage,
  PROVIDER_LABEL,
} from "@/server/git/merge-rejection";
import type { PullRequestStatus } from "@/server/git/provider-types";
import { taskStateDbNow } from "@/server/task-state/time";
import type { Tx } from "@/server/task-state/tx";
import { sha256Hex } from "./hash";
import type { ResultReviewCommandResult } from "./review";
import { assertMemberMergeAcceptanceGates } from "./acceptance-gates";
import { rethrowResultAcceptanceRefusalAsWarning } from "./acceptance-refusal";
import { assessModeAdmitsResultDecision } from "@/server/engine/task-owner-state";
import { classifyResultAcceptance, resultAcceptanceAllows } from "./member-completion-scope";
import { RESULT_ACCEPTANCE_AUTHORITY_MESSAGE } from "./member-decision";
import { loadPostmergeResultDocumentRepairForReceipt } from "./document-repair";
import { PROVIDER_STATUS_UNAVAILABLE, RepositoryEvidenceError } from "./repository-evidence";
import {
  type ProviderTerminalRepository,
  ingestProviderTerminalEvent,
  loadProviderStatusReceipt,
  providerStatusTerminalInput,
} from "./provider-terminal";

export interface MemberAcceptAndMergeInput {
  projectId: string;
  taskId: string;
  resultId: string;
  attemptId: string;
  actorUserId: string;
  commandId: string;
  /** Compatibility request fields. Exact publication and attempt owners decide admission. */
  expectedRevision?: number;
  expectedCycle?: number;
  resultPublicationId?: string;
  /** Exact immutable publication selection consumed with the original human reservation. */
  documentPublication?: ResultDocumentPublicationRef;
}

export interface MemberAcceptAndMergeHooks {
  afterCommandReserved?: () => Promise<void>;
  beforeCommandClaim?: () => Promise<void>;
  afterCommandClaimed?: () => Promise<void>;
  afterProviderMerge?: () => Promise<void>;
}

export const MEMBER_MERGE_CLAIM_LEASE_MS = 60_000;
export const MEMBER_MERGE_PROVIDER_TIMEOUT_MS = 20_000;
/**
 * Safety recheck of a merge effect waiting for the document application that
 * commits its command. The application's commit completes the waiting effect;
 * the recheck only resumes reconciliation once no application holds the attempt.
 */
export const MEMBER_MERGE_APPLICATION_RECHECK_MS = 60_000;
/**
 * The minimum age of `provider_mutation_ambiguous_at` before a reconcile-only
 * retry may reject an ambiguous command whose pull request reads open and
 * conflicting.
 */
export const MEMBER_MERGE_AMBIGUOUS_REPAIR_AGE_MS = 10 * 60_000;
export const PROVIDER_MERGE_REJECTED = "provider_merge_rejected";

/**
 * The claim columns a non-pending command must clear, as
 * `result_member_merge_commands_claim_check` requires. A member request whose
 * claim is cleared under it matches no row on its token-guarded updates, and
 * its retry reads the provider and settles from there.
 */
export const RELEASED_CLAIM = {
  claimToken: null,
  claimExpiresAt: null,
  providerCallDeadlineAt: null,
  takeoverReadyAt: null,
} as const;

export interface MemberAcceptAndMergeResult extends ResultReviewCommandResult {
  acceptedHeadSha: string;
  mergeSha: string;
}

type Command = typeof resultMemberMergeCommands.$inferSelect;

/** Automatic resends after the forge refused a merge because its target branch moved. */
export const MERGE_RACE_RETRY_LIMIT = 3;
const RESULT_MERGE_RACED_RETRY_MESSAGE =
  "The target branch moved while merging; nothing merged, retrying";

/** A merge refused because its target moved was released; the effect sends it again. */
class MemberMergeRaceRetryError extends Error {}

function retargetAbandonment(command: Command, baseBranch: string) {
  return {
    code: MEMBER_MERGE_BASE_BRANCH_CHANGED,
    reason: `PR #${String(command.prNumber)} no longer targets ${baseBranch}; point it back at ${baseBranch} and retry`,
  };
}
type Claim =
  | { outcome: "acquired"; token: string }
  /** `reconciling`: the command's state under the claim's locks. */
  | { outcome: "reconcile_only"; reconciling: boolean }
  | { outcome: "in_progress" }
  | { outcome: "committed" }
  | { outcome: "authority_lost" }
  | { outcome: "rejected" };

/** Terminal unsent abandonment releases admission, never exact command replay. */
export function memberMergeCommandOwnsAttempt() {
  return sql`(${resultMemberMergeCommands.state} <> 'rejected' AND NOT (${resultMemberMergeCommands.state} = 'abandoned' AND ${resultMemberMergeCommands.providerMutationState} = 'not_started'))`;
}

function commandOwnsAttempt(command: Command): boolean {
  return (
    command.state !== "rejected" &&
    !(command.state === "abandoned" && command.providerMutationState === "not_started")
  );
}

function commandHash(input: MemberAcceptAndMergeInput, publicationId: string): string {
  const browser = browserCommandMetadata(input.commandId);
  if (browser) return browser.requestHash;
  return sha256Hex(
    JSON.stringify({
      action: "accept_and_merge",
      projectId: input.projectId,
      taskId: input.taskId,
      resultId: input.resultId,
      attemptId: input.attemptId,
      actorUserId: input.actorUserId,
      commandId: input.commandId,
      resultPublicationId: publicationId,
      ...(input.documentPublication ? { documentPublication: input.documentPublication } : {}),
    }),
  );
}

function exactProviderWitness(
  status: PullRequestStatus,
  command: Command,
  providerPullRequestId: string,
): boolean {
  return (
    status.id === providerPullRequestId &&
    status.number === command.prNumber &&
    status.headBranch === command.branch &&
    status.headSha.toLowerCase() === command.submittedHeadSha.toLowerCase()
  );
}

export async function loadCommittedMemberMergeResult(
  db: AppDb,
  commandRowId: string,
): Promise<MemberAcceptAndMergeResult> {
  const [row] = await db
    .select({ command: resultMemberMergeCommands, review: resultReviews })
    .from(resultMemberMergeCommands)
    .innerJoin(resultReviews, eq(resultReviews.id, resultMemberMergeCommands.reviewId))
    .where(
      and(eq(resultMemberMergeCommands.id, commandRowId), eq(resultReviews.state, "committed")),
    )
    .limit(1);
  if (
    row?.command.state !== "committed" ||
    row.review.decision !== "provider_merge" ||
    row.review.providerEventReceiptId === null ||
    row.review.resultPublicationId !== row.command.resultPublicationId ||
    !row.command.acceptedHeadSha ||
    !row.command.mergeSha
  ) {
    throw new McpToolError("committed member merge response is incomplete");
  }
  return {
    reviewId: row.review.id,
    decision: "accept",
    actionRevision: 1,
    acceptedHeadSha: row.command.acceptedHeadSha,
    mergeSha: row.command.mergeSha,
    replayed: true,
  };
}

async function currentMember(
  db: AppDb | Tx,
  projectId: string,
  actorUserId: string,
): Promise<boolean> {
  const [membership] = await db
    .select({ id: members.id })
    .from(projects)
    .innerJoin(
      members,
      and(eq(members.organizationId, projects.accountId), eq(members.userId, actorUserId)),
    )
    .where(eq(projects.id, projectId))
    .limit(1);
  return membership !== undefined;
}

/**
 * Member merge lock order: the task row first, alone, then the Result rows
 * and the command. Admission, request-changes, `claimCommand` and the
 * provider handoff (`finalizeMatched`) take the task row before the command.
 * Dispatch rechecks the exact publication and command claim, then locks the
 * effect lease last. Ambiguity, release and abandonment lock the task before the command.
 */
async function lockMemberMergeTask(tx: Tx, taskId: string): Promise<void> {
  await tx
    .select({ id: tasks.id })
    .from(tasks)
    .where(eq(tasks.id, taskId))
    .for(TASK_ROW_LOCK)
    .limit(1);
}

/** Returns the entity mutation for publication after the caller's transaction commits. */
export async function acceptAndMergeResultInTransaction(
  tx: Tx,
  input: MemberAcceptAndMergeInput,
  boundary: TaskEntityMutationBoundary = productionTaskEntityMutationBoundary(
    // eslint-disable-next-line @typescript-eslint/no-restricted-types -- Drizzle transactions omit only the root handle marker.
    tx as unknown as AppDb,
  ),
) {
  if (
    "publishToCanvas" in input ||
    (input.documentPublication !== undefined &&
      !resultDocumentPublicationRefSchema.safeParse(input.documentPublication).success)
  )
    throw new McpToolError("invalid Result document publication reference");
  const publication = input.documentPublication
    ? await prepareResultPublicationAuthority(tx, {
        taskId: input.taskId,
        resultId: input.resultId,
        attemptId: input.attemptId,
        actorUserId: input.actorUserId,
        commandId: input.commandId,
        publication: input.documentPublication,
      })
    : null;
  if (publication?.phase === "consumed_resume") {
    const [reserved] = await tx
      .select()
      .from(resultMemberMergeCommands)
      .where(
        and(
          eq(resultMemberMergeCommands.taskId, input.taskId),
          eq(resultMemberMergeCommands.actorUserId, input.actorUserId),
          eq(resultMemberMergeCommands.commandId, input.commandId),
        ),
      );
    if (
      !reserved ||
      reserved.resultId !== input.resultId ||
      reserved.attemptId !== input.attemptId ||
      !["pending", "reconciling", "committed"].includes(reserved.state) ||
      !sameResultDocumentPublication(reserved.documentPublication, input.documentPublication)
    )
      throw new McpToolError("publication has no matching durable member merge reservation");
  }
  // Provider authorities precede the task row, as in submission: the
  // acceptance gates lock the frozen inputs' bindings under the task row and
  // recheck that this prelocked set still covers them.
  const frozenItems = await loadFrozenResultItems(tx, input.attemptId);
  const inputBindingIds = await frozenResultInputBindingIds(tx, frozenItems);
  if (publication) await prelockResultPublicationParticipants(tx, publication);
  await withNormalWorkProviderPrefix(tx, async () => {
    await lockDocumentBindingAuthorities(tx, inputBindingIds);
    if (publication) await prelockResultPublicationAuthority(tx, publication);
  });
  // The boundary holds the task row (TASK_ROW_LOCK) before this callback runs.
  const mutation = await boundary.mutateInTransaction(tx, input.taskId, async (tx) => {
    const value = await (async () => {
      let admitted = false;
      let drawnId: string | null = null;
      // One unlocked read finds this command's retained row and whether any
      // live command owns the attempt. Every command insert holds the task row,
      // so a later insert for this attempt cannot slip past the held lock.
      const hintRows = await tx
        .select({
          command: resultMemberMergeCommands,
          applicationId: sql<
            string | null
          >`(SELECT id FROM task_effects application WHERE application.task_id = ${input.taskId} AND application.target = ${input.attemptId} AND application.effect_kind = 'result_document_apply' AND application.result_document_execution_state IS DISTINCT FROM 'released' AND application.result_document_execution_state IS DISTINCT FROM 'settled' LIMIT 1)`,
        })
        .from(sql`(SELECT 1) AS member_merge_probe`)
        .leftJoin(
          resultMemberMergeCommands,
          and(
            eq(resultMemberMergeCommands.taskId, input.taskId),
            or(
              eq(resultMemberMergeCommands.commandId, input.commandId),
              and(
                eq(resultMemberMergeCommands.attemptId, input.attemptId),
                memberMergeCommandOwnsAttempt(),
              ),
            ),
          ),
        )
        .limit(2);
      const hints = hintRows.flatMap((row) => (row.command ? [row.command] : []));
      const retainedHint = hints.find((row) => row.commandId === input.commandId);
      const attemptOwned = hints.some(
        (row) => row.attemptId === input.attemptId && commandOwnsAttempt(row),
      );
      if (!retainedHint && hintRows[0]?.applicationId) {
        const recovering = await requestResultDocumentApplicationRecovery(tx, input);
        if (recovering) return { recoveryEffectId: recovering.id, changed: false };
      }
      if (retainedHint?.resultPublicationId) {
        await tx
          .select({ id: resultAttemptPublications.id })
          .from(resultAttemptPublications)
          .where(eq(resultAttemptPublications.id, retainedHint.resultPublicationId))
          .for("update")
          .limit(1);
        const [retained] = await tx
          .select()
          .from(resultMemberMergeCommands)
          .where(eq(resultMemberMergeCommands.id, retainedHint.id))
          .for("update")
          .limit(1);
        if (
          !retained ||
          retained.resultPublicationId !== retainedHint.resultPublicationId ||
          retained.projectId !== input.projectId ||
          retained.resultId !== input.resultId ||
          retained.attemptId !== input.attemptId ||
          retained.actorUserId !== input.actorUserId ||
          (input.resultPublicationId !== undefined &&
            input.resultPublicationId !== retained.resultPublicationId) ||
          !sameResultDocumentPublication(retained.documentPublication, input.documentPublication) ||
          retained.requestHash !== commandHash(input, retainedHint.resultPublicationId)
        ) {
          throw new McpToolError("another member merge command owns this Result attempt");
        }
        return armMemberMergeCommand(tx, retained, false);
      }
      // The boundary already holds the task row. Keep the Result owner locks
      // below, but leave the project to FK checks.
      const [owner] = await tx
        .select({
          member: sql<boolean>`exists (${tx
            .select({ id: members.id })
            .from(members)
            .where(
              and(
                eq(members.organizationId, projects.accountId),
                eq(members.userId, input.actorUserId),
              ),
            )})`,
          project: { accountId: projects.accountId },
          task: tasks,
          state: taskStates,
          result: taskResults,
          attempt: resultAttempts,
          item: resultItems,
          publication: resultAttemptPublications,
        })
        .from(resultAttemptPublications)
        .innerJoin(resultAttempts, eq(resultAttempts.id, resultAttemptPublications.attemptId))
        .innerJoin(taskResults, eq(taskResults.id, resultAttemptPublications.resultId))
        .innerJoin(resultItems, eq(resultItems.id, resultAttemptPublications.primaryItemId))
        .innerJoin(tasks, eq(tasks.id, resultAttemptPublications.taskId))
        .innerJoin(projects, eq(projects.id, resultAttemptPublications.projectId))
        .innerJoin(taskStates, eq(taskStates.taskId, resultAttemptPublications.taskId))
        .where(
          and(
            eq(resultAttemptPublications.projectId, input.projectId),
            eq(resultAttemptPublications.taskId, input.taskId),
            eq(resultAttemptPublications.resultId, input.resultId),
            eq(resultAttemptPublications.attemptId, input.attemptId),
            ...(input.resultPublicationId
              ? [eq(resultAttemptPublications.id, input.resultPublicationId)]
              : []),
          ),
        )
        .for(TASK_ROW_LOCK, {
          of: [
            resultAttemptPublications,
            resultAttempts,
            taskResults,
            resultItems,
            tasks,
            taskStates,
          ],
        })
        .limit(1);
      if (!owner?.member) {
        throw new McpToolError("Code Result has no mergeable exact publication");
      }
      seedTaskOwnerForPublication(tx, input.taskId, {
        projectId: owner.task.projectId,
        accountId: owner.project.accountId,
      });
      // Validation does not hold a member merge back: the settled merge cancels
      // a running round and settles the attempt's findings.
      const requestHash = commandHash(input, owner.publication.id);
      // A rejected command leaves the attempt to a fresh command id.
      let [command] = attemptOwned
        ? await tx
            .select()
            .from(resultMemberMergeCommands)
            .where(
              and(
                eq(resultMemberMergeCommands.attemptId, input.attemptId),
                memberMergeCommandOwnsAttempt(),
              ),
            )
            .for("update")
            .limit(1)
        : [];
      if (!command) {
        // eslint-disable-next-line @typescript-eslint/no-restricted-types -- Drizzle transactions omit only the root handle marker.
        const stateTx = tx as unknown as AppDb;
        const primaryType = owner.item.registeredType;
        // The attempt's primary repository receipt names a post-merge repair
        // marker only for a repair replacement; without one this reads nothing.
        const postmergeRepair =
          primaryType === "repository_snapshot" &&
          (
            await loadPostmergeResultDocumentRepairForReceipt(stateTx, {
              taskId: input.taskId,
              receipt: owner.item.snapshotProviderReceipt ?? undefined,
            })
          )?.repositoryMerge !== undefined;
        if (
          !resultAcceptanceAllows(
            classifyResultAcceptance(owner.task, primaryType, { postmergeRepair }),
            "member_merge",
            { task: owner.task, primaryType },
          )
        )
          throw new McpToolError(RESULT_ACCEPTANCE_AUTHORITY_MESSAGE);
        const assessing =
          owner.state.phase === "assess" &&
          (await assessModeAdmitsResultDecision(stateTx, input.taskId, owner.state.assessMode));
        const current =
          owner.result.state === "open" &&
          owner.result.currentAttemptId === owner.attempt.id &&
          owner.attempt.state === "submitted" &&
          owner.result.cycle === owner.attempt.cycle &&
          owner.state.cycle === owner.attempt.cycle &&
          assessing;
        if (!current || !(await exactLockedMemberDesignation(tx, owner.task, owner.publication)))
          throw new McpToolError("rendered Result merge action is stale");
        await assertGoalMemberCompletionAllowed(tx, owner.task, owner.attempt.id);
        await assertMemberMergeAcceptanceGates(tx, owner.attempt, {
          frozenItems,
          bindingIds: new Set(inputBindingIds),
        });
        if (publication) {
          if (publication.phase !== "first_admission")
            throw new McpToolError("publication reservation is missing");
          await recheckResultPublicationParticipants(tx, publication);
          assertResultPublicationAuthorityHeld(tx, publication);
          await getResultDocumentPublicationProvider(
            publication.admission.publication.provider,
          ).authorizeAndConsume(tx, {
            ...publication.admission,
            fingerprint: publication.fingerprint,
          });
        }
        command = await tx
          .insert(resultMemberMergeCommands)
          .values({
            id: ulid(),
            projectId: input.projectId,
            taskId: input.taskId,
            resultId: input.resultId,
            attemptId: input.attemptId,
            resultPublicationId: owner.publication.id,
            cycle: owner.attempt.cycle,
            actorUserId: input.actorUserId,
            commandId: input.commandId,
            requestHash,
            documentPublication: input.documentPublication ?? null,
            provider: owner.publication.provider,
            prNumber: owner.publication.providerPullRequestNumber,
            branch: owner.publication.headBranch,
            submittedHeadSha: owner.publication.submittedHeadSha,
          })
          .onConflictDoNothing()
          .returning()
          .then((rows) => rows[0]);
        if (command) {
          await recordHumanTaskAction(tx, {
            taskId: input.taskId,
            userId: input.actorUserId,
            task: owner.task,
          });
          drawnId = await appendUserResultDecision(tx, input.taskId, {
            userId: input.actorUserId,
            commandId: input.commandId,
            resultId: input.resultId,
            attemptId: input.attemptId,
            decision: "merge_requested",
          });
          admitted = true;
          recordBrowserCommandAdmission(browserCommandMetadata(input.commandId));
        }
        if (!command) {
          [command] = await tx
            .select()
            .from(resultMemberMergeCommands)
            .where(
              and(
                eq(resultMemberMergeCommands.attemptId, input.attemptId),
                memberMergeCommandOwnsAttempt(),
              ),
            )
            .limit(1);
        }
      }
      if (
        !command ||
        command.projectId !== input.projectId ||
        command.taskId !== input.taskId ||
        command.resultId !== input.resultId ||
        command.attemptId !== input.attemptId ||
        command.resultPublicationId !== owner.publication.id ||
        command.actorUserId !== input.actorUserId ||
        command.commandId !== input.commandId ||
        command.requestHash !== requestHash ||
        !sameResultDocumentPublication(command.documentPublication, input.documentPublication) ||
        command.provider !== owner.publication.provider ||
        command.prNumber !== owner.publication.providerPullRequestNumber ||
        command.branch !== owner.publication.headBranch ||
        command.submittedHeadSha !== owner.publication.submittedHeadSha
      ) {
        throw new McpToolError("another member merge command owns this Result attempt");
      }
      return armMemberMergeCommand(tx, command, admitted, drawnId);
    })();
    return { value, sources: value.changed ? (["result_member_merge_commands"] as const) : [] };
  });
  if ("recoveryEffectId" in mutation.value) return { ...mutation.value, mutation };
  Object.defineProperty(mutation.value.commandOutcome, "committedVersion", {
    enumerable: true,
    configurable: true,
    get: () =>
      mutation.installs[0]?.cursorRef?.value ?? mutation.installs[0]?.frame?.toVersion ?? null,
  });
  return { ...mutation.value, mutation };
}

async function armMemberMergeCommand(
  tx: Tx,
  command: Command,
  admitted: boolean,
  /** The decision event this admission inserted; it answers the outcome without a reread. */
  drawnId: string | null = null,
) {
  let effectId: string | undefined;
  let changed = false;
  if (command.state === "pending" || command.state === "reconciling") {
    const originKey = stableTaskEffectOriginKey("result_member_merge", command.id);
    // A fresh admission changes the task whether or not the effect existed.
    const [existing] = admitted
      ? []
      : await tx
          .select({ id: taskEffects.id })
          .from(taskEffects)
          .where(and(eq(taskEffects.taskId, command.taskId), eq(taskEffects.originKey, originKey)))
          .limit(1);
    const [effect] = await armOriginKeyEffects(
      tx,
      {
        taskId: command.taskId,
        originKey,
        originCycle: command.cycle,
      },
      preallocateEffectIntents([
        {
          kind: "result_member_merge",
          target: command.id,
          payload: { commandRowId: command.id },
        },
      ]),
    );
    if (!effect) throw new Error("Member merge effect is missing");
    effectId = effect.id;
    changed = admitted || !existing;
  }
  const retainedOutcome =
    admitted && drawnId
      ? memberMergeCommandOutcome(command, drawnId, false)
      : await findCommittedCommand(tx, {
          taskId: command.taskId,
          commandId: command.commandId,
          kind: "reviewResult",
          actorId: command.actorUserId,
          requestHash: command.requestHash,
        });
  if (!retainedOutcome) throw new Error("Member merge admission owner is missing");
  const commandOutcome: CommandOutcome = { ...retainedOutcome, replayed: !admitted };
  return { command, effectId, commandOutcome, changed };
}

async function claimCommand(
  db: AppDb,
  target: Pick<Command, "id" | "taskId" | "projectId">,
  effect: EffectLeaseRef,
): Promise<Claim> {
  const { id: commandId, taskId } = target;
  const { value } = await commitOptionalTaskCardMutation(
    db,
    {
      taskId,
      projectId: target.projectId,
      writerKind: "result",
      signals: [],
      entitySources: ["result_member_merge_commands"],
    },
    async (tx, taskLocks) => {
      if (!taskLocks?.holds(tx, taskId, target.projectId)) {
        const [task] = await tx
          .select({ id: tasks.id })
          .from(tasks)
          .where(and(eq(tasks.id, taskId), eq(tasks.projectId, target.projectId)))
          .for(TASK_ROW_LOCK)
          .limit(1);
        if (!task) throw new McpToolError("Result merge command is missing");
      }
      let changed = false;
      const value: Claim = await (async (): Promise<Claim> => {
        // The boundary owns the command's immutable task before this row lock.
        // now() is transaction-stable, so the claim clock can share the lock read.
        const [locked] = await tx
          .select({
            command: resultMemberMergeCommands,
            now: sql`now()`.mapWith(taskStates.phaseChangedAt),
          })
          .from(resultMemberMergeCommands)
          .where(eq(resultMemberMergeCommands.id, commandId))
          .for("update")
          .limit(1);
        if (
          !locked ||
          locked.command.taskId !== taskId ||
          locked.command.projectId !== target.projectId
        )
          throw new McpToolError("Result merge command is missing");
        const { command, now } = locked;
        if (command.state === "committed") return { outcome: "committed" };
        if (command.state === "abandoned") return { outcome: "authority_lost" };
        if (command.state === "rejected") return { outcome: "rejected" };
        if (command.state === "reconciling" || command.providerMutationState !== "not_started") {
          return { outcome: "reconcile_only", reconciling: command.state === "reconciling" };
        }
        if (!(now instanceof Date))
          throw new Error("database timestamp decoder did not return a Date");
        if (command.claimExpiresAt && command.claimExpiresAt > now)
          return { outcome: "in_progress" };
        const [owner] = await tx
          .select({
            publication: resultAttemptPublications,
            attempt: resultAttempts,
            result: taskResults,
            state: taskStates,
          })
          .from(resultAttemptPublications)
          .innerJoin(resultAttempts, eq(resultAttempts.id, resultAttemptPublications.attemptId))
          .innerJoin(taskResults, eq(taskResults.id, resultAttemptPublications.resultId))
          .innerJoin(taskStates, eq(taskStates.taskId, resultAttemptPublications.taskId))
          .where(eq(resultAttemptPublications.id, command.resultPublicationId ?? ""))
          .for("update")
          .limit(1);
        // eslint-disable-next-line @typescript-eslint/no-restricted-types -- Drizzle transactions omit only the root handle marker.
        const stateTx = tx as unknown as AppDb;
        const authority =
          owner &&
          (await currentMember(tx, command.projectId, command.actorUserId)) &&
          owner.publication.taskId === command.taskId &&
          owner.publication.resultId === command.resultId &&
          owner.publication.attemptId === command.attemptId &&
          owner.publication.projectId === command.projectId &&
          owner.publication.provider === command.provider &&
          owner.publication.providerPullRequestNumber === command.prNumber &&
          owner.publication.headBranch === command.branch &&
          owner.publication.submittedHeadSha === command.submittedHeadSha &&
          owner.attempt.cycle === command.cycle &&
          owner.result.cycle === command.cycle &&
          owner.state.cycle === command.cycle &&
          owner.result.state === "open" &&
          owner.result.currentAttemptId === owner.attempt.id &&
          owner.attempt.state === "submitted" &&
          owner.state.phase === "assess" &&
          (await assessModeAdmitsResultDecision(stateTx, command.taskId, owner.state.assessMode));
        if (!authority) {
          // A committed provider merge review of this publication accepted the
          // attempt, which is why authority is gone. That review, and the document
          // application satisfaction written with it, speak for this command, so
          // it moves to `reconciling` and never abandons.
          const [providerMerge] = await tx
            .select({ id: resultReviews.id })
            .from(resultReviews)
            .where(
              and(
                eq(resultReviews.attemptId, command.attemptId),
                eq(resultReviews.resultPublicationId, command.resultPublicationId ?? ""),
                eq(resultReviews.decision, "provider_merge"),
                eq(resultReviews.state, "committed"),
              ),
            )
            .limit(1);
          if (providerMerge) {
            await tx
              .update(resultMemberMergeCommands)
              .set({ state: "reconciling", ...RELEASED_CLAIM })
              .where(eq(resultMemberMergeCommands.id, command.id));
            return { outcome: "reconcile_only", reconciling: true };
          }
          await tx
            .update(resultMemberMergeCommands)
            .set({
              state: "abandoned",
              ...RELEASED_CLAIM,
              lastErrorCode: "authority_lost",
              lastErrorAt: now,
            })
            .where(eq(resultMemberMergeCommands.id, command.id));
          await appendUserResultDecision(tx, command.taskId, {
            userId: command.actorUserId,
            commandId: command.commandId,
            resultId: command.resultId,
            attemptId: command.attemptId,
            decision: "merge_failed",
            reason: "Merge cancelled: this Result is no longer the current one",
          });
          changed = true;
          return { outcome: "authority_lost" };
        }
        if ((await lockActiveEffectLeaseAtGrant(tx, effect)).outcome !== "applied") {
          throw new McpToolError(RESULT_MERGE_RETRY_MESSAGE);
        }
        const token = randomUUID();
        await tx
          .update(resultMemberMergeCommands)
          .set({
            claimedAt: now,
            claimToken: token,
            claimExpiresAt: new Date(now.getTime() + MEMBER_MERGE_CLAIM_LEASE_MS),
            providerCallDeadlineAt: null,
            lastErrorCode: null,
            lastErrorAt: null,
          })
          .where(eq(resultMemberMergeCommands.id, command.id));
        return { outcome: "acquired", token };
      })();
      return { changed, value };
    },
  );
  return value;
}

/** Claim and provider markers preserve mergePending; abandonment declares the command source. */
async function memberMergeMutationTarget(db: AppDb, commandId: string) {
  const [command] = await db
    .select({
      taskId: resultMemberMergeCommands.taskId,
      projectId: resultMemberMergeCommands.projectId,
    })
    .from(resultMemberMergeCommands)
    .where(eq(resultMemberMergeCommands.id, commandId))
    .limit(1);
  if (!command) throw new McpToolError("Result merge command is missing");
  return { ...command, writerKind: "result" as const, signals: [] };
}

async function markDispatchedInTransaction(
  tx: Tx,
  commandId: string,
  scope: { taskId: string; projectId: string },
  token: string,
  effect: EffectLeaseRef,
) {
  const [owner] = await tx
    .select({
      command: resultMemberMergeCommands,
      publication: resultAttemptPublications,
      result: taskResults,
      attempt: resultAttempts,
      state: taskStates,
      item: resultItems,
      task: tasks,
    })
    .from(resultMemberMergeCommands)
    .innerJoin(
      resultAttemptPublications,
      eq(resultAttemptPublications.id, resultMemberMergeCommands.resultPublicationId),
    )
    .innerJoin(resultAttempts, eq(resultAttempts.id, resultAttemptPublications.attemptId))
    .innerJoin(taskResults, eq(taskResults.id, resultAttemptPublications.resultId))
    .innerJoin(taskStates, eq(taskStates.taskId, resultAttemptPublications.taskId))
    .innerJoin(tasks, eq(tasks.id, resultAttemptPublications.taskId))
    .innerJoin(resultItems, eq(resultItems.id, resultAttemptPublications.primaryItemId))
    .where(
      and(
        eq(resultMemberMergeCommands.id, commandId),
        eq(resultMemberMergeCommands.taskId, scope.taskId),
        eq(resultMemberMergeCommands.projectId, scope.projectId),
      ),
    )
    .for(TASK_ROW_LOCK)
    .limit(1);
  if (!owner) {
    const [command] = await tx
      .select({ id: resultMemberMergeCommands.id })
      .from(resultMemberMergeCommands)
      .where(eq(resultMemberMergeCommands.id, commandId))
      .limit(1);
    throw new McpToolError(
      command ? RESULT_MERGE_AUTHORITY_LOST_MESSAGE : RESULT_MERGE_RETRY_MESSAGE,
    );
  }
  const subject = owner.command;
  const now = await taskStateDbNow(tx);
  // eslint-disable-next-line @typescript-eslint/no-restricted-types -- Drizzle transactions omit only the root handle marker.
  const stateTx = tx as unknown as AppDb;
  if (
    owner.command.claimToken !== token ||
    owner.command.state !== "pending" ||
    owner.command.providerMutationState !== "not_started" ||
    !owner.command.claimExpiresAt ||
    owner.command.claimExpiresAt <= now ||
    owner.publication.projectId !== subject.projectId ||
    owner.publication.taskId !== subject.taskId ||
    owner.publication.resultId !== subject.resultId ||
    owner.publication.attemptId !== subject.attemptId ||
    owner.publication.provider !== subject.provider ||
    owner.publication.providerPullRequestNumber !== subject.prNumber ||
    owner.publication.headBranch !== subject.branch ||
    owner.publication.submittedHeadSha !== subject.submittedHeadSha ||
    owner.attempt.cycle !== subject.cycle ||
    owner.result.cycle !== subject.cycle ||
    owner.state.cycle !== subject.cycle ||
    owner.result.state !== "open" ||
    owner.result.currentAttemptId !== subject.attemptId ||
    owner.attempt.state !== "submitted" ||
    owner.state.phase !== "assess" ||
    !(await currentMember(tx, subject.projectId, subject.actorUserId)) ||
    !(await assessModeAdmitsResultDecision(stateTx, subject.taskId, owner.state.assessMode)) ||
    !resultAcceptanceAllows(
      classifyResultAcceptance(owner.task, owner.item.registeredType),
      "member_merge",
      { task: owner.task, primaryType: owner.item.registeredType },
    )
  ) {
    throw new McpToolError(RESULT_MERGE_AUTHORITY_LOST_MESSAGE);
  }
  await assertGoalMemberCompletionAllowed(tx, owner.task, subject.attemptId);
  if (
    (
      await lockEffectLeaseForSend(tx, effect, {
        ackTimeoutMs: MEMBER_MERGE_PROVIDER_TIMEOUT_MS + PROVIDER_COMMAND_ACK_SLACK_MS,
      })
    ).outcome !== "applied"
  ) {
    throw new McpToolError(RESULT_MERGE_RETRY_MESSAGE);
  }
  const lease = await beginProviderDispatchLease(
    tx,
    { kind: "member_merge", id: commandId, claimToken: token },
    MEMBER_MERGE_PROVIDER_TIMEOUT_MS,
  );
  // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Dispatch caller holds account/project/task and invokes this CAS inside its empty-source entity boundary.
  await tx
    .update(resultMemberMergeCommands)
    .set({
      providerCallDeadlineAt: new Date(lease.deadlineAt),
      providerMutationState: "dispatched",
      providerMutationDispatchedAt: sql`clock_timestamp()`,
    })
    .where(
      and(
        eq(resultMemberMergeCommands.id, commandId),
        eq(resultMemberMergeCommands.claimToken, token),
      ),
    );
  return lease;
}

/** The Result view reports an ambiguous merge, so this declares the command source. */
async function markAmbiguous(db: AppDb, commandId: string, token: string): Promise<void> {
  await commitTaskCardMutation(
    db,
    {
      ...(await memberMergeMutationTarget(db, commandId)),
      entitySources: ["result_member_merge_commands"],
    },
    async (tx) => {
      await tx
        .update(resultMemberMergeCommands)
        .set({
          providerMutationState: "ambiguous",
          providerMutationAmbiguousAt: new Date(),
          claimToken: null,
          claimExpiresAt: null,
          providerCallDeadlineAt: null,
          lastErrorCode: "provider_merge_outcome_unknown",
          lastErrorAt: new Date(),
        })
        .where(
          and(
            eq(resultMemberMergeCommands.id, commandId),
            eq(resultMemberMergeCommands.claimToken, token),
          ),
        );
    },
  );
}

/**
 * A send proven not to have merged permits another PUT once the effect runs
 * again: a PUT never sent (throttle refusal, no runtime socket, a failure the
 * runtime certified as before the PUT) or a PUT the forge refused because the
 * target branch moved.
 */
async function releaseUnsentMerge(
  db: AppDb,
  commandId: string,
  token: string,
  lastErrorCode:
    | "provider_rate_limited"
    | "runtime_required"
    | "provider_refused"
    | "owner_contention"
    | "provider_merge_raced"
    | "provider_preflight_failed",
): Promise<void> {
  await commitTaskCardMutation(
    db,
    {
      ...(await memberMergeMutationTarget(db, commandId)),
      entitySources: ["result_member_merge_commands"],
    },
    async (tx) => {
      await tx
        .update(resultMemberMergeCommands)
        .set({
          providerMutationState: "not_started",
          providerMutationDispatchedAt: null,
          providerMutationAmbiguousAt: null,
          ...RELEASED_CLAIM,
          lastErrorCode,
          lastErrorMessage: null,
          lastErrorAt: await taskStateDbNow(tx),
          ...(lastErrorCode === "provider_merge_raced"
            ? { mergeRaceRetries: sql`${resultMemberMergeCommands.mergeRaceRetries} + 1` }
            : {}),
        })
        .where(
          and(
            eq(resultMemberMergeCommands.id, commandId),
            eq(resultMemberMergeCommands.claimToken, token),
            eq(resultMemberMergeCommands.state, "pending"),
            eq(resultMemberMergeCommands.providerMutationState, "dispatched"),
          ),
        );
    },
  );
}

async function releaseClaimAfterStatusFailure(
  db: AppDb,
  commandId: string,
  token: string,
): Promise<void> {
  await commitTaskCardMutation(
    db,
    {
      ...(await memberMergeMutationTarget(db, commandId)),
      entitySources: [],
    },
    async (tx) => {
      await tx
        .update(resultMemberMergeCommands)
        .set({
          claimToken: null,
          claimExpiresAt: null,
          providerCallDeadlineAt: null,
          lastErrorCode: PROVIDER_STATUS_UNAVAILABLE,
          lastErrorAt: new Date(),
        })
        .where(
          and(
            eq(resultMemberMergeCommands.id, commandId),
            eq(resultMemberMergeCommands.state, "pending"),
            eq(resultMemberMergeCommands.claimToken, token),
          ),
        );
    },
  );
}

/** Retain the exact command for credential Retry while releasing its unsent provider claim. */
export async function recordBlockedMemberMerge(
  db: AppDbOrTx,
  effect: TaskEffectRow,
  attemptReason?: string,
): Promise<void> {
  await db.transaction(async (tx) => {
    const [command] = await tx
      .select()
      .from(resultMemberMergeCommands)
      .where(
        and(
          eq(resultMemberMergeCommands.id, effect.target),
          eq(resultMemberMergeCommands.taskId, effect.taskId),
          eq(resultMemberMergeCommands.state, "pending"),
          eq(resultMemberMergeCommands.providerMutationState, "not_started"),
        ),
      )
      .for("update", { skipLocked: true });
    if (!command) return;
    const card = await lockTaskCardMutation(tx, {
      projectId: command.projectId,
      taskId: command.taskId,
      writerKind: "result",
    });
    await productionTaskEntityMutationBoundary().mutateInTransaction(
      tx,
      command.taskId,
      async (ownerTx) => {
        await ownerTx
          .update(resultMemberMergeCommands)
          .set({
            claimToken: null,
            claimExpiresAt: null,
            providerCallDeadlineAt: null,
            takeoverReadyAt: null,
            lastErrorCode: "external_cause_blocked",
            lastErrorMessage:
              attemptReason ?? "External repository access is blocked; update credentials or Retry",
            lastErrorAt: await taskStateDbNow(ownerTx),
          })
          .where(eq(resultMemberMergeCommands.id, command.id));
        await appendUserResultDecision(ownerTx, command.taskId, {
          userId: command.actorUserId,
          commandId: command.commandId,
          resultId: command.resultId,
          attemptId: command.attemptId,
          decision: "merge_failed",
          reason:
            attemptReason ??
            "Merge not attempted: repository access is blocked. Reconnect the credential, then retry",
        });
        if (attemptReason) await recordMemberMergeFailure(ownerTx, command, attemptReason);
        await recordTaskCardUpsert(ownerTx, card);
        return { value: undefined, sources: ["result_member_merge_commands"] };
      },
    );
  });
}

/** Abandon an undispatched command under the exact expected claim token. */
export async function abandonMemberMergeClaim(
  db: AppDb,
  commandId: string,
  token: string | null,
  /**
   * A specific reason for the decision and the Result. `unsentDispatch` also
   * matches the exact-token `dispatched` row whose send the runtime certified
   * never happened.
   */
  detail?: { code: string; reason: string; unsentDispatch?: boolean },
): Promise<void> {
  await commitOptionalTaskCardMutation(
    db,
    {
      ...(await memberMergeMutationTarget(db, commandId)),
      entitySources: ["result_member_merge_commands"],
    },
    async (tx) => {
      const rows = await tx
        .update(resultMemberMergeCommands)
        .set({
          state: "abandoned",
          claimToken: null,
          claimExpiresAt: null,
          providerCallDeadlineAt: null,
          providerMutationState: "not_started",
          providerMutationDispatchedAt: null,
          providerMutationAmbiguousAt: null,
          lastErrorCode: detail?.code ?? "authority_lost",
          lastErrorMessage: detail?.reason ?? null,
          lastErrorAt: new Date(),
        })
        .where(
          and(
            eq(resultMemberMergeCommands.id, commandId),
            eq(resultMemberMergeCommands.state, "pending"),
            token === null
              ? isNull(resultMemberMergeCommands.claimToken)
              : eq(resultMemberMergeCommands.claimToken, token),
            detail?.unsentDispatch && token !== null
              ? inArray(resultMemberMergeCommands.providerMutationState, [
                  "not_started",
                  "dispatched",
                ])
              : eq(resultMemberMergeCommands.providerMutationState, "not_started"),
          ),
        )
        .returning();
      for (const command of rows) {
        await appendUserResultDecision(tx, command.taskId, {
          userId: command.actorUserId,
          commandId: command.commandId,
          resultId: command.resultId,
          attemptId: command.attemptId,
          decision: "merge_failed",
          reason:
            detail?.reason ??
            `Merge could not be sent to ${PROVIDER_LABEL[command.provider]}. Retry`,
        });
      }
      return { changed: rows.length > 0, value: undefined };
    },
  );
}

/** The task/command/effect prefix is held by settlement or external unblock. */
export async function reviveMemberMergeForReconciliation(
  tx: AppDbOrTx,
  effect: TaskEffectRow,
  now: Date,
): Promise<boolean> {
  if (effect.effectKind !== "result_member_merge" || effect.state !== "dead") return false;
  const [command] = await tx
    .select()
    .from(resultMemberMergeCommands)
    .where(eq(resultMemberMergeCommands.id, effect.target))
    .for("update");
  // A closed task's merge is not reconciled on a timer; retention abandons the command.
  const [owner] = await tx
    .select({ phase: taskStates.phase })
    .from(taskStates)
    .where(eq(taskStates.taskId, effect.taskId));
  if (
    owner?.phase === "closed" ||
    !command ||
    command.taskId !== effect.taskId ||
    command.cycle !== effect.originCycle ||
    effect.originKey !== stableTaskEffectOriginKey("result_member_merge", command.id) ||
    !["pending", "reconciling"].includes(command.state) ||
    (command.providerMutationState === "not_started" && command.state !== "reconciling")
  )
    return false;
  const gate = await prepareExpiredExternalEffectAdmission(tx, effect, now);
  if (gate?.blocked) return false;
  // Preserve ambiguity and provider evidence. Only the failure episode restarts.
  // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- The task/command/effect prefix owns this retry metadata; reconciliation does not change the Result view.
  await tx
    .update(taskEffects)
    .set({
      retryAttempts: 0,
      retryFirstFailedAt: null,
      retryNotBefore: null,
      retryGaveUpAt: null,
      retryLastError: null,
    })
    .where(and(eq(taskEffects.id, effect.id), eq(taskEffects.state, "dead")));
  const revived = await rearmEffect(tx, effect.id, {
    reset: false,
    availableAt: new Date(now.getTime() + 24 * 60 * 60 * 1000),
    predicate: eq(taskEffects.state, "dead"),
  });
  return revived.length > 0;
}

/** Settle unsent ownership, or keep dispatched ownership on a read-only recovery lane. */
export async function repairDeadMemberMergeInTransaction(
  tx: AppDbOrTx,
  effect: TaskEffectRow,
  now?: Date,
): Promise<void> {
  if ("$client" in tx) throw new Error("Member merge death repair requires its owner transaction");
  if (effect.effectKind !== "result_member_merge" || effect.state !== "dead") return;
  const clock = now ?? (await dueWorkTime(tx));
  const [command] = await tx
    .select()
    .from(resultMemberMergeCommands)
    .where(eq(resultMemberMergeCommands.id, effect.target))
    .for("update");
  if (
    !command ||
    command.taskId !== effect.taskId ||
    command.cycle !== effect.originCycle ||
    effect.originKey !== stableTaskEffectOriginKey("result_member_merge", command.id)
  )
    return;
  if (command.state === "pending" && command.providerMutationState === "not_started") {
    // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Death settlement holds the task/command/effect prefix; successful CAS declares the command source below.
    const rows = await tx
      .update(resultMemberMergeCommands)
      .set({
        state: "abandoned",
        ...RELEASED_CLAIM,
        lastErrorCode: "merge_owner_dead",
        lastErrorAt: clock,
      })
      .where(
        and(
          eq(resultMemberMergeCommands.id, command.id),
          eq(resultMemberMergeCommands.state, "pending"),
          eq(resultMemberMergeCommands.providerMutationState, "not_started"),
        ),
      )
      .returning();
    if (rows.length) {
      await appendUserResultDecision(tx, command.taskId, {
        userId: command.actorUserId,
        commandId: command.commandId,
        resultId: command.resultId,
        attemptId: command.attemptId,
        decision: "merge_failed",
        reason: `Merge could not be sent to ${PROVIDER_LABEL[command.provider]}. Retry`,
      });
      if (
        effect.lastError !== "external_cause_blocked" &&
        effect.retryLastError !== "external_cause_blocked"
      ) {
        await recordMemberMergeFailure(
          tx,
          command,
          "The merge could not be sent before retries ran out. Retry Accept and merge",
        );
      }
      await declareTaskEntitySources(tx, command.taskId, ["result_member_merge_commands"]);
    }
    return;
  }
  await reviveMemberMergeForReconciliation(tx, effect, clock);
}

async function recordMemberMergeFailure(
  tx: Tx,
  command: typeof resultMemberMergeCommands.$inferSelect,
  reason: string,
): Promise<void> {
  const [attempt] = await tx
    .select({ agentId: resultAttempts.coordinatorAgentId })
    .from(resultAttempts)
    .where(
      and(
        eq(resultAttempts.id, command.attemptId),
        eq(resultAttempts.resultId, command.resultId),
        eq(resultAttempts.taskId, command.taskId),
        eq(resultAttempts.cycle, command.cycle),
      ),
    )
    .limit(1);
  const inserted = await insertChatFailureEvent(tx, {
    taskId: command.taskId,
    agentId: attempt?.agentId ?? null,
    payload: { type: "SystemExternalFailed", operation: "member_merge", reason },
    dedupeKey: `member-merge-failed:${command.id}`,
  });
  if (inserted.inserted) await collectTaskEventPublication(tx, inserted.row);
}

export const MEMBER_MERGE_OWNER_MISSING = "reconcile_owner_missing";

export const MEMBER_MERGE_CLOSED_UNMERGED = "reconcile_closed_unmerged";

/**
 * Abandon a pending or reconciling command of a closed task that no live merge
 * effect owns. Nothing can settle it any more: its task is closed and no retry
 * runs. Its group's retention settles it; the closed task records no decision.
 */
export async function abandonOrphanedMemberMerge(db: AppDb, commandId: string): Promise<boolean> {
  return (await resolveClosedMemberMerge(db, commandId)) === true;
}

interface ClosedMergeReview {
  reviewId: string;
  acceptedHeadSha: string;
  mergeSha: string;
}

/** A recovery read can lose to a receipt while the provider request is in flight. */
async function resolveClosedMemberMerge(db: AppDb, commandId: string, owner?: EffectLeaseRef) {
  const target = await memberMergeMutationTarget(db, commandId);
  const { value } = await commitOptionalTaskCardMutation<boolean | ClosedMergeReview>(
    db,
    {
      ...target,
      entitySources: ["result_member_merge_commands"],
    },
    async (tx) => {
      await lockMemberMergeTask(tx, target.taskId);
      const [closed] = await tx
        .select({ taskId: taskStates.taskId })
        .from(taskStates)
        .where(and(eq(taskStates.taskId, target.taskId), eq(taskStates.phase, "closed")))
        .limit(1);
      if (!closed) return { changed: false, value: false };
      if (owner) {
        const [current] = await tx
          .select()
          .from(resultMemberMergeCommands)
          .where(eq(resultMemberMergeCommands.id, commandId))
          .for("update");
        if (
          !current ||
          current.taskId !== target.taskId ||
          (await lockActiveEffectLeaseForCommit(tx, owner)).outcome !== "applied"
        )
          throw new McpToolError(RESULT_MERGE_RETRY_MESSAGE);
        // The receipt can release the claim before this read returns. A
        // committed review owns settlement, including any document hold.
        if (current.state === "reconciling" || current.state === "committed") {
          const [proof] = await tx
            .select({ review: resultReviews, receipt: providerMergeReceiptSelection() })
            .from(resultReviews)
            .innerJoin(
              providerEventReceipts,
              eq(providerEventReceipts.id, resultReviews.providerEventReceiptId),
            )
            .where(
              and(
                eq(resultReviews.attemptId, current.attemptId),
                eq(resultReviews.resultPublicationId, current.resultPublicationId ?? ""),
                eq(resultReviews.decision, "provider_merge"),
                eq(resultReviews.state, "committed"),
                eq(providerEventReceipts.resolution, "matched"),
              ),
            )
            .limit(1);
          if (
            !proof ||
            proof.review.acceptedHeadSha !== current.submittedHeadSha ||
            !proof.review.goalMergeSha ||
            !(await providerReviewHasExactBinding(tx, proof.receipt, proof.review))
          )
            throw new McpToolError(RESULT_MERGE_UNRESOLVED_MESSAGE);
          return {
            changed: false,
            value: {
              reviewId: proof.review.id,
              acceptedHeadSha: proof.review.acceptedHeadSha,
              mergeSha: proof.review.goalMergeSha,
            },
          };
        }
      }
      const rows = await tx
        .update(resultMemberMergeCommands)
        .set({
          state: "abandoned",
          ...RELEASED_CLAIM,
          lastErrorCode: owner ? MEMBER_MERGE_CLOSED_UNMERGED : MEMBER_MERGE_OWNER_MISSING,
          lastErrorAt: new Date(),
        })
        .where(
          and(
            eq(resultMemberMergeCommands.id, commandId),
            eq(resultMemberMergeCommands.taskId, target.taskId),
            inArray(resultMemberMergeCommands.state, ["pending", "reconciling"]),
            notExists(
              tx
                .select({ id: taskEffects.id })
                .from(taskEffects)
                .where(
                  and(
                    eq(taskEffects.taskId, target.taskId),
                    eq(taskEffects.effectKind, "result_member_merge"),
                    eq(taskEffects.target, commandId),
                    inArray(taskEffects.state, ["pending", "leased", "ambiguous"]),
                    ...(owner ? [ne(taskEffects.id, owner.id)] : []),
                  ),
                ),
            ),
          ),
        )
        .returning({ id: resultMemberMergeCommands.id });
      return { changed: rows.length > 0, value: rows.length > 0 };
    },
  );
  return value;
}

/**
 * End a command whose merge the provider refused, or whose ambiguous merge an
 * open, verified-conflicting pull request proves never landed. Rejection releases
 * command ownership; enabled conflict notices request changes on the exact head.
 */
interface ConflictEvidence {
  project: MergeabilityRepository &
    Pick<typeof projects.$inferSelect, "accountId" | "nudgeOnMergeConflict">;
  fence: PinnedFence;
  snapshot: typeof artifacts.$inferSelect;
  status: PullRequestStatus;
  parent: TaskEffectRow;
}

async function memberConflictEvidence(
  tx: Tx,
  input: ConflictEvidence,
  definitive: boolean,
  boundary: TaskEntityMutationBoundary,
) {
  const { snapshot, status, project, parent } = input;
  const source = input.fence.repository;
  const [current] = await tx
    .select()
    .from(artifacts)
    .where(eq(artifacts.id, snapshot.id))
    .for("update");
  // Publication stores no episode; the first status read of the head starts one. A poll
  // can do that during the merge, and the refusal settles that round while it is open.
  const firstRound =
    definitive &&
    !mergeabilityEpisode(snapshot.refData) &&
    current?.refData.merge_conflict === "checking";
  if (
    !current ||
    !authorizesPrArtifactRepository(current, source, status) ||
    !(firstRound || sameMergeabilityEpisode(current.refData, snapshot.refData)) ||
    !sameHead(current.refData.headSha, status.headSha) ||
    current.refData.providerId !== status.id ||
    current.prNumber !== status.number
  )
    return null;
  let data = current.refData;
  let episode = mergeabilityEpisode(data);
  if (!episode || episode.targetBranch !== status.targetBranch) {
    data = newMergeabilityEpisode(data, status.targetBranch);
    episode = mergeabilityEpisode(data);
  }
  if (!episode) throw new Error("Missing mergeability episode");
  const { probedAt } = episode;
  // Earlier evidence ends, but the head and target are the same: the probe limit still applies.
  const newRound = () => {
    data = newMergeabilityEpisode(data, status.targetBranch);
    const next = mergeabilityEpisode(data);
    if (!next) throw new Error("Missing new mergeability episode");
    return probedAt ? { ...next, probedAt } : next;
  };
  const resolved = status.state !== "open" || status.mergeable === true;
  let verifiedClean = false;
  if (resolved) episode = newRound();
  else if (definitive) return { artifact: current, evidence: "refusal" as const };
  else if (status.mergeable === null && status.mergeabilityState === "checking") {
    if (sameMergeabilityEpisode(data, snapshot.refData)) episode.checkingObserved = true;
  } else if (status.mergeable === false) {
    if (
      hasPriorMergeabilityChecking(snapshot.refData, data) &&
      status.mergeabilityState === "settled"
    )
      return { artifact: current, evidence: "provider" as const };
    const now = await dueWorkTime(tx);
    if (episode.probeId) {
      const [probe] = await tx
        .select()
        .from(taskEffects)
        .where(eq(taskEffects.id, episode.probeId));
      if (probe?.state === "succeeded" && probe.result && "mergeable" in probe.result) {
        const payload = EFFECT_INTENT_SPECS.repository_mergeability_probe.payloadSchema.parse(
          probe.payload,
        );
        if (
          (payload.parentEffectId ??
            ("adoptedParentEffectId" in probe.result
              ? probe.result.adoptedParentEffectId
              : undefined)) === parent.id &&
          payload.generation === episode.generation &&
          payload.observation === episode.observation &&
          sameHead(probe.result.headSha, status.headSha)
        ) {
          // Neither verdict is permanent evidence for later base drift.
          const recent = recentlyProbed(episode, now);
          if (recent && !probe.result.mergeable)
            return { artifact: current, evidence: "git" as const };
          episode = newRound();
          verifiedClean = recent;
        }
      }
    }
    if (!recentlyProbed(episode, now))
      episode = {
        ...episode,
        ...(await armMergeabilityProbe(
          tx,
          project,
          current,
          episode,
          status.targetBranch,
          parent.id,
        )),
      };
  }
  await updateWebhookArtifactInTransaction(
    tx,
    current,
    `member-merge-observation:${parent.id}`,
    () => ({
      ...data,
      mergeabilityEpisode: { ...episode },
      ...(resolved || verifiedClean ? { merge_conflict: "false" } : {}),
    }),
    undefined,
    undefined,
    boundary,
  );
  return null;
}

async function rejectCommand(
  db: AppDb,
  commandId: string,
  guard: { kind: "refused"; token: string } | { kind: "ambiguous_conflict" },
  message: string,
  publicReason: string,
  effect: EffectLeaseRef,
  conflict?: ConflictEvidence,
): Promise<boolean> {
  const target = await memberMergeMutationTarget(db, commandId);
  let core = emptyWebhookCoreResult();
  let sourceValid = false;
  const { value } = await commitOptionalTaskCardMutation(
    db,
    {
      ...target,
      entitySources: ["result_member_merge_commands"],
      beforeTaskLock: async (tx) => {
        if (conflict) {
          await lockPinnedPublication(tx, conflict.fence);
          sourceValid = true;
        }
      },
    },
    async (tx) => {
      await lockMemberMergeTask(tx, target.taskId);
      const [lockedCommand] = await tx
        .select({ id: resultMemberMergeCommands.id })
        .from(resultMemberMergeCommands)
        .where(eq(resultMemberMergeCommands.id, commandId))
        .for("update");
      if (!lockedCommand) return { changed: false, value: false };
      const now = await taskStateDbNow(tx);
      const lease = await lockActiveEffectLeaseForCommit(tx, effect);
      if (
        lease.outcome !== "applied" ||
        lease.effect.effectKind !== "result_member_merge" ||
        lease.effect.target !== commandId ||
        lease.effect.taskId !== target.taskId
      )
        return { changed: false, value: false };
      const proof =
        conflict && sourceValid
          ? await memberConflictEvidence(
              tx,
              conflict,
              guard.kind === "refused",
              productionTaskEntityMutationBoundary(db),
            )
          : null;
      if (guard.kind === "ambiguous_conflict" && !proof) return { changed: false, value: false };
      const rows = await tx
        .update(resultMemberMergeCommands)
        .set({
          state: "rejected",
          ...RELEASED_CLAIM,
          lastErrorCode: PROVIDER_MERGE_REJECTED,
          lastErrorMessage: message,
          lastErrorAt: now,
        })
        .where(
          and(
            eq(resultMemberMergeCommands.id, commandId),
            eq(resultMemberMergeCommands.state, "pending"),
            ...(guard.kind === "refused"
              ? [
                  eq(resultMemberMergeCommands.providerMutationState, "dispatched"),
                  eq(resultMemberMergeCommands.claimToken, guard.token),
                ]
              : [
                  eq(resultMemberMergeCommands.providerMutationState, "ambiguous"),
                  lte(
                    resultMemberMergeCommands.providerMutationAmbiguousAt,
                    new Date(now.getTime() - MEMBER_MERGE_AMBIGUOUS_REPAIR_AGE_MS),
                  ),
                ]),
          ),
        )
        .returning();
      for (const command of rows) {
        const reason =
          proof && conflict
            ? mergeConflictMessage(command.provider, conflict.status.targetBranch)
            : publicReason;
        await appendUserResultDecision(tx, command.taskId, {
          userId: command.actorUserId,
          commandId: command.commandId,
          resultId: command.resultId,
          attemptId: command.attemptId,
          decision: "merge_failed",
          reason,
        });
        await recordMemberMergeFailure(tx, command, reason);
      }
      if (rows.length && proof && conflict) {
        core = await applyMergeabilityStatusInTransaction(
          tx,
          conflict.project,
          proof.artifact,
          "conflict",
          {
            prNumber: conflict.status.number,
            targetBranch: conflict.status.targetBranch,
            headSha: conflict.status.headSha,
            evidence: proof.evidence,
            mergeabilityState: conflict.status.mergeabilityState,
            repository: conflict.fence.repository,
            verifiedPr: conflict.status,
          },
          undefined,
          productionTaskEntityMutationBoundary(db),
        );
      }
      return { changed: rows.length > 0, value: rows.length > 0 };
    },
  );
  if (value && conflict)
    console.info("[member-merge] merge_conflict_refused", {
      commandId,
      taskId: target.taskId,
      prNumber: conflict.status.number,
      headSha: conflict.status.headSha,
      reason: guard.kind,
    });
  // A publication failure cannot turn a committed rejection into an ambiguous mutation.
  try {
    await publishProjectWebhookResult(db, core);
  } catch (error) {
    reportPublicFailure(error, "member-merge-conflict-publication");
  }
  return value;
}

/**
 * Ingest the merged status as a terminal receipt. A validator owner busy with
 * its own write fails the ingress before anything commits; the command stays
 * `reconciling` under its id, so the member's retry replays it.
 */
async function ingestMergedStatus(
  db: AppDb,
  input: Parameters<typeof ingestProviderTerminalEvent>[1],
  options?: Parameters<typeof ingestProviderTerminalEvent>[2],
): Promise<Awaited<ReturnType<typeof ingestProviderTerminalEvent>>> {
  try {
    return await ingestProviderTerminalEvent(db, input, options);
  } catch (error) {
    if (error instanceof ValidationCancellationConflictError) {
      throw new McpToolError(RESULT_MERGE_UNRESOLVED_MESSAGE);
    }
    throw error;
  }
}

async function settleMemberMergeFromProviderStatus(
  db: AppDb,
  command: Command,
  status: PullRequestStatus,
  providerPullRequestId: string,
  repository: ProviderTerminalRepository,
  pin: { selected: PinnedExecutionRepository; fence: PinnedFence },
): Promise<MemberAcceptAndMergeResult | "application_pending"> {
  if (
    status.sourceRepositoryId !== pin.fence.anchor.forgeRepoId ||
    status.targetRepositoryId !== pin.fence.anchor.forgeRepoId ||
    status.targetBranch !== pin.fence.owner.baseBranch ||
    !status.mergeCommitSha ||
    status.state !== "merged" ||
    !exactProviderWitness(status, command, providerPullRequestId)
  ) {
    throw new McpToolError(RESULT_MERGE_RETRY_MESSAGE);
  }
  await commitOptionalTaskCardMutation(
    db,
    {
      taskId: command.taskId,
      projectId: command.projectId,
      writerKind: "result",
      signals: [],
      entitySources: [],
      // Child acceptance takes project coverage before the goal task. The
      // settlement fence reuses this transaction's coverage after the task lock.
      beforeTaskLock: async (tx) => {
        await lockProjectCoverage(tx, pin.fence.anchor.accountId, [command.projectId]);
      },
    },
    async (tx) => {
      // A concurrent receipt can release this exact claim during the PUT.
      // Recheck the read-only settlement fence, including the committed review.
      const owner = pin.fence.owner;
      const [handoff] = await tx
        .select({ id: resultMemberMergeCommands.id })
        .from(resultMemberMergeCommands)
        .where(
          and(
            eq(resultMemberMergeCommands.id, command.id),
            eq(resultMemberMergeCommands.state, "reconciling"),
          ),
        );
      const fence =
        handoff && "terminal" in owner && owner.producer.kind === "member"
          ? { ...pin.fence, owner: { ...owner, producer: { ...owner.producer, claim: null } } }
          : pin.fence;
      await lockPinnedPublication(tx, fence, { usePostLockClock: true });
      await tx
        .update(resultMemberMergeCommands)
        .set({ state: "reconciling", ...RELEASED_CLAIM })
        .where(
          and(
            eq(resultMemberMergeCommands.id, command.id),
            eq(resultMemberMergeCommands.state, "pending"),
          ),
        );
      return { changed: true, value: undefined };
    },
  );
  // A retry replays the command's first status receipt: the delivery id is
  // fixed per command and the stored `occurredAt` keeps the payload hash.
  const statusReceipt = await loadProviderStatusReceipt(db, {
    projectId: command.projectId,
    provider: command.provider,
    commandRowId: command.id,
  });
  const terminal = await ingestMergedStatus(
    db,
    providerStatusTerminalInput({
      repository,
      projectId: command.projectId,
      provider: command.provider,
      commandRowId: command.id,
      taskId: command.taskId,
      providerPullRequestId: status.id,
      number: status.number,
      headBranch: status.headBranch,
      terminalHeadSha: status.headSha,
      mergeCommitSha: status.mergeCommitSha,
      occurredAt: statusReceipt?.occurredAt ?? new Date(),
    }),
    {
      archiveTaskPin: {
        repository: pin.selected,
        memberCommandId: command.id,
        assertRequestEvidence: async (tx, task, lock) => {
          const o = pin.fence.owner;
          if (!("terminal" in o) || o.producer.kind !== "member")
            throw new McpToolError(RESULT_MERGE_AUTHORITY_LOST_MESSAGE);
          await lockPinnedPublication(
            tx,
            { ...pin.fence, owner: { ...o, producer: { ...o.producer, claim: null } } },
            { terminalTask: { task, lock }, usePostLockClock: true },
          );
        },
      },
    },
  );
  // The review this status read committed, or the one an earlier webhook
  // receipt of the same merge committed. Ingress ignores the status receipt as
  // a repeated merge then, so it carries no review of its own.
  const [review] = await db
    .select({ id: resultReviews.id })
    .from(resultReviews)
    .where(
      and(
        eq(resultReviews.attemptId, command.attemptId),
        eq(resultReviews.resultPublicationId, command.resultPublicationId ?? ""),
        eq(resultReviews.decision, "provider_merge"),
        eq(resultReviews.state, "committed"),
      ),
    )
    .orderBy(sql`(${resultReviews.providerEventReceiptId} = ${terminal.receiptId}) DESC NULLS LAST`)
    .limit(1);
  if (!review) throw new McpToolError(RESULT_MERGE_UNRESOLVED_MESSAGE);

  const settled = await settleMemberMergeFromProviderReview(db, {
    command,
    reviewId: review.id,
    fallback: { acceptedHeadSha: status.headSha, mergeSha: status.mergeCommitSha },
  });
  // The Result's document application commits the command with its acceptance.
  if (settled === "application_pending") return settled;
  if (settled !== "committed") throw new McpToolError(RESULT_MERGE_UNRESOLVED_MESSAGE);
  return await loadCommittedMemberMergeResult(db, command.id);
}

type DocumentApplicationWait = "settled" | "wait_deferred" | "proceed" | "lost_lease";

/**
 * Hold the merge effect, without a failure, while a document application that
 * commits this command still holds its attempt. The command is already
 * committed: complete the effect. No such application: `proceed` to
 * reconciliation. A readiness-only lease did no merge work, so it refunds its
 * claim and the merge keeps the attempt that sent it.
 *
 * Lock order: the task row (mutation boundary), the command, then the effect.
 */
async function waitForMemberMergeDocumentApplication(
  db: AppDb,
  effect: TaskEffectRow,
  options: { readinessOnly: boolean },
): Promise<DocumentApplicationWait> {
  const leaseToken = effect.leaseToken;
  if (!leaseToken) return "lost_lease";
  const ref = { id: effect.id, leaseToken };
  const refund = options.readinessOnly
    ? { attempts: sql<number>`greatest(1, ${taskEffects.attempts} - 1)` }
    : {};
  const boundary = productionTaskEntityMutationBoundary(db);
  return boundary.settle(
    db.transaction((tx) =>
      boundary.mutateInTransaction(tx, effect.taskId, async (ownerTx) => {
        const [command] = await ownerTx
          .select()
          .from(resultMemberMergeCommands)
          .where(eq(resultMemberMergeCommands.id, effect.target))
          .for("update")
          .limit(1);
        const lockLease = options.readinessOnly
          ? lockActiveEffectLeaseForCommit
          : lockActiveEffectLeaseAtGrant;
        if ((await lockLease(ownerTx, ref)).outcome !== "applied")
          return { value: "lost_lease" as const, sources: [] };
        if (command?.state === "committed") {
          if ((await completeEffect(ownerTx, ref)).outcome !== "applied")
            return { value: "lost_lease" as const, sources: [] };
          if (options.readinessOnly)
            await ownerTx.update(taskEffects).set(refund).where(eq(taskEffects.id, effect.id));
          return { value: "settled" as const, sources: ["task_effects" as const] };
        }
        if (command?.state !== "reconciling") return { value: "proceed" as const, sources: [] };
        const [owner] = await ownerTx
          .select({
            attempt: { id: resultAttempts.id, state: resultAttempts.state },
            resultOwner: {
              state: taskResults.state,
              currentAttemptId: taskResults.currentAttemptId,
            },
          })
          .from(resultAttempts)
          .innerJoin(taskResults, eq(taskResults.id, command.resultId))
          .where(eq(resultAttempts.id, command.attemptId))
          .limit(1);
        if (!owner || !(await documentApplicationHoldsMemberMerge(ownerTx, { command, ...owner })))
          return { value: "proceed" as const, sources: [] };
        const rearmed = await rearmEffect(ownerTx, effect.id, {
          availableAt: dbNowPlus(
            sql`${MEMBER_MERGE_APPLICATION_RECHECK_MS} * interval '1 millisecond'`,
          ),
          predicate: and(eq(taskEffects.state, "leased"), eq(taskEffects.leaseToken, leaseToken)),
          changes: { attemptState: "claimed", dispatchedAt: null, ...refund },
        });
        if (rearmed.length !== 1) return { value: "lost_lease" as const, sources: [] };
        return { value: "wait_deferred" as const, sources: [] };
      }),
    ),
    [effect.taskId],
  );
}

/**
 * A writer that commits a member merge command completes the command's merge
 * effect while it waits for that commit. A leased effect settles in its own
 * transaction, which sees the committed command.
 */
export async function completeWaitingMemberMergeEffect(
  tx: Tx,
  input: { taskId: string; commandRowId: string },
): Promise<void> {
  // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- the caller holds the task and the committed command; only an unleased merge effect of that command settles.
  const completed = await tx
    .update(taskEffects)
    .set(effectSuccessColumns())
    .where(
      and(
        eq(taskEffects.taskId, input.taskId),
        eq(taskEffects.effectKind, "result_member_merge"),
        eq(taskEffects.target, input.commandRowId),
        eq(taskEffects.state, "pending"),
      ),
    )
    .returning({ id: taskEffects.id });
  if (completed.length) await declareTaskEntitySources(tx, input.taskId, ["task_effects"]);
}

export async function acceptAndMergeResult(db: AppDb, input: MemberAcceptAndMergeInput) {
  const boundary = productionTaskEntityMutationBoundary(db);
  const admitted = await rethrowResultAcceptanceRefusalAsWarning(
    db,
    `browser:${input.commandId}`,
    () =>
      boundary.settle(
        retryResultReviewPreparation(() =>
          withNotificationPublicationTransaction(db, async (tx) => {
            const value = await acceptAndMergeResultInTransaction(tx, input, boundary);
            return { ...value.mutation, value };
          }),
        ),
        [input.taskId],
      ),
  );
  if ("recoveryEffectId" in admitted) throw new CommandRecoveringError();
  if (admitted.effectId && !resultMemberMergeHeldForE2e(input.taskId)) {
    const effectId = admitted.effectId;
    runAfterCommit(db, `result member merge ${admitted.command.id}`, async (root) => {
      await runEffectSweep(root, { kinds: NORMAL_RUNTIME_EFFECT_KINDS, effectIds: [effectId] });
    });
  }
  const settled =
    admitted.command.state === "committed"
      ? await loadCommittedMemberMergeResult(db, admitted.command.id)
      : {};
  return { ...settled, commandOutcome: admitted.commandOutcome };
}

/** Publish the exact command's finite I/O high-water before crossing any provider boundary. */
async function leaseMemberMergeProviderAttempt(
  db: AppDb,
  commandId: string,
  claimToken?: string,
  dispatchEffect?: EffectLeaseRef,
  statusEffect?: EffectLeaseRef,
) {
  return db.transaction(async (tx) => {
    const [scope] = await tx
      .select({
        accountId: projects.accountId,
        projectId: resultMemberMergeCommands.projectId,
        mutation: resultMemberMergeCommands.providerMutationState,
        taskId: resultMemberMergeCommands.taskId,
      })
      .from(resultMemberMergeCommands)
      .innerJoin(projects, eq(projects.id, resultMemberMergeCommands.projectId))
      .where(eq(resultMemberMergeCommands.id, commandId))
      .limit(1);
    if (!scope) throw new McpToolError(RESULT_MERGE_RETRY_MESSAGE);
    await prepareProviderDispatchAccount(tx, scope.accountId);
    // Discovery grants no exception: begin rechecks the exact journal under its row lock.
    if (scope.mutation === "not_started") await lockNormalWorkProjects(tx, [scope.projectId]);
    else
      await tx
        .select({ id: projects.id })
        .from(projects)
        .where(eq(projects.id, scope.projectId))
        .for("share");
    if (dispatchEffect && claimToken) {
      const mutation = await productionTaskEntityMutationBoundary(db).mutateInTransaction(
        tx,
        scope.taskId,
        async (ownerTx) => ({
          value: await markDispatchedInTransaction(
            ownerTx,
            commandId,
            scope,
            claimToken,
            dispatchEffect,
          ),
          sources: [],
        }),
      );
      return mutation.value;
    }
    await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(eq(tasks.id, scope.taskId))
      .for(TASK_ROW_LOCK);
    const lease = await beginProviderDispatchLease(
      tx,
      { kind: "member_merge", id: commandId, ...(claimToken === undefined ? {} : { claimToken }) },
      MEMBER_MERGE_PROVIDER_TIMEOUT_MS,
    );
    if (
      statusEffect &&
      (
        await lockEffectLeaseForSend(tx, statusEffect, {
          ackTimeoutMs: MEMBER_MERGE_PROVIDER_TIMEOUT_MS + PROVIDER_COMMAND_ACK_SLACK_MS,
        })
      ).outcome !== "applied"
    ) {
      throw new McpToolError(RESULT_MERGE_RETRY_MESSAGE);
    }
    return lease;
  });
}

/** A settled merge, a handoff to the document application, or a readiness-only lease's settlement. */
type MemberMergeExecution =
  | MemberAcceptAndMergeResult
  | "application_pending"
  | Exclude<DocumentApplicationWait, "proceed">;

async function loadMemberMergeOwner(db: AppDb, effect: TaskEffectRow) {
  const payload = EFFECT_INTENT_SPECS.result_member_merge.payloadSchema.parse(effect.payload);
  const [frozen] = await db
    .select({
      command: resultMemberMergeCommands,
      task: tasks,
      project: {
        id: projects.id,
        accountId: projects.accountId,
        nudgeOnMergeConflict: projects.nudgeOnMergeConflict,
      },
      providerPullRequestId: resultAttemptPublications.providerPullRequestId,
      baseBranch: resultAttemptPublications.baseBranch,
    })
    .from(resultMemberMergeCommands)
    .innerJoin(tasks, eq(tasks.id, resultMemberMergeCommands.taskId))
    .innerJoin(projects, eq(projects.id, resultMemberMergeCommands.projectId))
    .innerJoin(
      resultAttemptPublications,
      eq(resultAttemptPublications.id, resultMemberMergeCommands.resultPublicationId),
    )
    .where(eq(resultMemberMergeCommands.id, payload.commandRowId))
    .limit(1);
  return frozen;
}

async function prepareMemberMergePin(
  db: AppDb,
  command: Command,
  selected: PinnedExecutionRepository,
  target: { baseBranch: string; providerPullRequestId: string },
  effect: EffectLeaseRef,
  claim: string | null,
  memberScope?: MemberPinnedFenceRemote,
) {
  return {
    selected,
    fence: await preparePinnedFence(
      db,
      {
        terminal: true,
        taskId: command.taskId,
        projectId: command.projectId,
        cycle: command.cycle,
        baseBranch: target.baseBranch,
        headBranch: command.branch,
        producer: {
          kind: "member",
          effect,
          commandId: command.id,
          claim,
          number: command.prNumber,
          sha: command.submittedHeadSha,
          requestId: target.providerPullRequestId,
        },
      },
      memberScope,
    ),
  };
}

/** A fixture can settle only the exact leased owner while normal dispatch is held. */
export async function settleMemberMergeForE2e(
  db: AppDb,
  effect: TaskEffectRow,
  status: PullRequestStatus,
) {
  if (
    !resultMemberMergeHeldForE2e(effect.taskId) ||
    !effect.leaseToken ||
    effect.effectKind !== "result_member_merge"
  )
    throw new McpToolError(RESULT_MERGE_AUTHORITY_LOST_MESSAGE);
  const frozen = await loadMemberMergeOwner(db, effect);
  if (
    !frozen ||
    frozen.command.id !== effect.target ||
    frozen.task.id !== effect.taskId ||
    frozen.command.cycle !== effect.originCycle
  )
    throw new McpToolError(RESULT_MERGE_AUTHORITY_LOST_MESSAGE);
  const selected = await readTaskExecutionRepository(db, frozen.task);
  if (selected.kind !== "pinned") throw new McpToolError(RESULT_MERGE_AUTHORITY_LOST_MESSAGE);
  const ref = { id: effect.id, leaseToken: effect.leaseToken };
  const claim = await claimCommand(db, frozen.command, ref);
  if (claim.outcome === "committed") return loadCommittedMemberMergeResult(db, frozen.command.id);
  if (claim.outcome !== "acquired" && claim.outcome !== "reconcile_only")
    throw new McpToolError(RESULT_MERGE_AUTHORITY_LOST_MESSAGE);
  const pin = await prepareMemberMergePin(
    db,
    frozen.command,
    selected,
    frozen,
    ref,
    claim.outcome === "acquired" ? claim.token : null,
  );
  return settleMemberMergeFromProviderStatus(
    db,
    frozen.command,
    status,
    frozen.providerPullRequestId,
    pin.fence.repository,
    pin,
  );
}

async function executeReservedMemberMerge(
  db: AppDb,
  effect: TaskEffectRow,
  hooks: MemberAcceptAndMergeHooks,
): Promise<MemberMergeExecution> {
  const frozen = await loadMemberMergeOwner(db, effect);
  if (
    !frozen ||
    effect.effectKind !== "result_member_merge" ||
    effect.target !== frozen.command.id ||
    effect.taskId !== frozen.command.taskId ||
    effect.originCycle !== frozen.command.cycle ||
    effect.originKey !== stableTaskEffectOriginKey("result_member_merge", frozen.command.id) ||
    !effect.leaseToken
  ) {
    throw new McpToolError(RESULT_MERGE_AUTHORITY_LOST_MESSAGE);
  }
  const ref = { id: effect.id, leaseToken: effect.leaseToken };
  // A recheck of a merge that already landed reads no provider while the
  // document application that commits its command still holds the attempt.
  if (frozen.command.state === "reconciling" || frozen.command.state === "committed") {
    const ready = await waitForMemberMergeDocumentApplication(db, effect, {
      readinessOnly: true,
    });
    if (ready !== "proceed") return ready;
  }
  await db.transaction(async (tx) => {
    if ((await lockActiveEffectLeaseAtGrant(tx, ref)).outcome !== "applied") {
      throw new McpToolError(RESULT_MERGE_RETRY_MESSAGE);
    }
    await renewLease(tx, ref, 60);
  });
  // Reconciliation of a dispatched merge never requests changes. Analysis runs
  // before claimCommand obtains its independent ownership lease.
  if (
    frozen.command.state === "pending" &&
    frozen.command.providerMutationState === "not_started"
  ) {
    const memory = await db.transaction(async (tx) => {
      await prelockResultMemoryOwner(tx, frozen.command.taskId, { memberMergePreflight: true });
      return freezeResultMemoryApplication(tx, frozen.command.taskId);
    });
    if (memory.manifest.length) {
      const analysis = await analyzeTaskMemoryHeads(db, {
        ...memory,
        lease: resultMemoryLease(db, effect),
        memberMergePreflight: true,
      });
      if (analysis.conflicts.length) {
        await repairResultMemoryConflicts(
          db,
          effect,
          {
            taskId: frozen.command.taskId,
            projectId: frozen.command.projectId,
            resultId: frozen.command.resultId,
            attemptId: frozen.command.attemptId,
            premergeCommandId: frozen.command.id,
          },
          analysis.conflicts,
        );
        throw new MemoryPremergeConflictError();
      }
    }
  }
  const selected = await readTaskExecutionRepository(db, frozen.task, frozen.project);
  if (selected.kind !== "pinned") throw new McpToolError(RESULT_MERGE_AUTHORITY_LOST_MESSAGE);
  await hooks.beforeCommandClaim?.();
  const claim = await claimCommand(db, frozen.command, ref);
  if (claim.outcome === "committed")
    return await loadCommittedMemberMergeResult(db, frozen.command.id);
  if (claim.outcome === "authority_lost")
    throw new McpToolError(RESULT_MERGE_AUTHORITY_LOST_MESSAGE);
  if (claim.outcome === "in_progress") throw new McpToolError(RESULT_MERGE_IN_PROGRESS_MESSAGE);
  if (claim.outcome === "rejected")
    throw new McpToolError(
      `${frozen.command.provider} already rejected the merge of PR #${String(frozen.command.prNumber)}`,
    );
  // A webhook handoff can commit after the snapshot and probe above, arming
  // an application that holds the attempt; recheck before any forge read.
  if (claim.outcome === "reconcile_only" && claim.reconciling) {
    const ready = await waitForMemberMergeDocumentApplication(db, effect, {
      readinessOnly: true,
    });
    if (ready !== "proceed") return ready;
    // A reopen can cancel the application after the merge landed. Finish
    // bookkeeping from the exact committed review, never a new-cycle GET.
    const c = frozen.command;
    const [closed] = await db
      .select({ review: resultReviews, receipt: providerMergeReceiptSelection() })
      .from(resultReviews)
      .innerJoin(
        providerEventReceipts,
        eq(providerEventReceipts.id, resultReviews.providerEventReceiptId),
      )
      .innerJoin(resultAttempts, eq(resultAttempts.id, resultReviews.attemptId))
      .innerJoin(taskResults, eq(taskResults.id, resultAttempts.resultId))
      .innerJoin(taskStates, eq(taskStates.taskId, taskResults.taskId))
      .where(
        and(
          eq(resultReviews.attemptId, c.attemptId),
          eq(resultReviews.resultPublicationId, c.resultPublicationId ?? ""),
          eq(resultReviews.decision, "provider_merge"),
          eq(resultReviews.state, "committed"),
          eq(resultAttempts.state, "cancelled"),
          eq(taskResults.id, c.resultId),
          eq(taskResults.taskId, c.taskId),
          eq(taskResults.state, "cancelled"),
          eq(taskResults.cycle, c.cycle),
          sql`${taskStates.cycle} > ${c.cycle}`,
        ),
      )
      .limit(1);
    if (closed) {
      const { review, receipt } = closed;
      if (
        review.acceptedHeadSha !== c.submittedHeadSha ||
        !review.goalMergeSha ||
        !(await providerReviewHasExactBinding(db, receipt, review))
      )
        throw new McpToolError(RESULT_MERGE_AUTHORITY_LOST_MESSAGE);
      const settled = await settleMemberMergeFromProviderReview(db, {
        command: c,
        reviewId: review.id,
        fallback: { acceptedHeadSha: review.acceptedHeadSha, mergeSha: review.goalMergeSha },
      });
      if (settled !== "committed") throw new McpToolError(RESULT_MERGE_UNRESOLVED_MESSAGE);
      return loadCommittedMemberMergeResult(db, c.id);
    }
  }

  const [fresh] = await db
    .select({ command: resultMemberMergeCommands, remote: pinnedFenceRemoteSelection })
    .from(resultMemberMergeCommands)
    .leftJoin(
      tasks,
      and(
        eq(tasks.id, resultMemberMergeCommands.taskId),
        eq(tasks.projectId, resultMemberMergeCommands.projectId),
      ),
    )
    .leftJoin(
      projectGitRemotes,
      and(
        eq(projectGitRemotes.id, tasks.remoteId),
        eq(projectGitRemotes.projectId, resultMemberMergeCommands.projectId),
      ),
    )
    .where(eq(resultMemberMergeCommands.id, frozen.command.id))
    .limit(1);
  if (!fresh) throw new McpToolError(RESULT_MERGE_RETRY_MESSAGE);
  const freshCommand = fresh.command;
  let pin: Awaited<ReturnType<typeof prepareMemberMergePin>>;
  let statusLease: Awaited<ReturnType<typeof leaseMemberMergeProviderAttempt>>;
  try {
    pin = await prepareMemberMergePin(
      db,
      freshCommand,
      selected,
      frozen,
      ref,
      claim.outcome === "acquired" ? claim.token : null,
      { taskId: freshCommand.taskId, projectId: freshCommand.projectId, remote: fresh.remote },
    );
    statusLease =
      claim.outcome === "reconcile_only"
        ? await leaseEffectProviderAttempt(db, ref, MEMBER_MERGE_PROVIDER_TIMEOUT_MS)
        : await leaseMemberMergeProviderAttempt(db, freshCommand.id, claim.token, undefined, ref);
  } catch (error) {
    if (claim.outcome === "acquired")
      await releaseClaimAfterStatusFailure(db, freshCommand.id, claim.token);
    throw error;
  }
  const repository = pin.fence.repository;
  const conflictCandidates = await db
    .select()
    .from(artifacts)
    .where(
      and(
        eq(artifacts.taskId, freshCommand.taskId),
        eq(artifacts.type, "pr"),
        eq(artifacts.prNumber, freshCommand.prNumber),
      ),
    );
  const conflictSnapshot = conflictCandidates.find((artifact) =>
    authorizesPrArtifactRepository(artifact, {
      ...repository,
      pullRequestId: frozen.providerPullRequestId,
    }),
  );
  let status: PullRequestStatus;
  try {
    status = await pinnedAction(
      db,
      pin.fence,
      { number: freshCommand.prNumber },
      "getPullRequest",
      (p) => p.getPullRequestStatus({ number: freshCommand.prNumber, dispatchLease: statusLease }),
    );
    if (
      status.sourceRepositoryId !== repository.forgeRepoId ||
      status.targetRepositoryId !== repository.forgeRepoId
    )
      throw new McpToolError(RESULT_MERGE_AUTHORITY_LOST_MESSAGE);
    await db.transaction((tx) =>
      lockPinnedPublication(tx, pin.fence, {
        usePostLockClock: true,
        memberStatusRead: status.state !== "merged" ? "response" : undefined,
      }),
    );
  } catch (error) {
    if (claim.outcome === "acquired") {
      await releaseClaimAfterStatusFailure(db, freshCommand.id, claim.token);
    }
    if (error instanceof UnsentDispatchContentionError) throw error;
    const runtimeAbsent =
      error instanceof Error &&
      (isRuntimeAbsentError(error) ||
        (error.cause instanceof Error && isRuntimeAbsentError(error.cause)));
    throw new McpToolError(
      `PR #${String(freshCommand.prNumber)} status could not be read from ${freshCommand.provider}${runtimeAbsent ? " because no runtime is connected" : ""}; the merge was not sent`,
      {
        cause: runtimeAbsent
          ? error
          : new RepositoryEvidenceError(PROVIDER_STATUS_UNAVAILABLE, {
              cause: error,
              forgeDetail: forgeFailureDetail(error instanceof Error ? error : null),
            }),
      },
    );
  }
  if (!exactProviderWitness(status, freshCommand, frozen.providerPullRequestId)) {
    if (claim.outcome === "acquired")
      await abandonMemberMergeClaim(db, freshCommand.id, claim.token);
    throw new McpToolError(RESULT_MERGE_RETRY_MESSAGE);
  }
  // The exact status check for a closed task is read-only.
  // End the command before touching a tracked PR; a later merge arrives by receipt.
  if (claim.outcome === "reconcile_only" && status.state !== "merged") {
    const closed = await resolveClosedMemberMerge(db, freshCommand.id, ref);
    if (closed === true) throw new McpToolError(RESULT_MERGE_AUTHORITY_LOST_MESSAGE);
    if (closed) {
      const settled = await settleMemberMergeFromProviderReview(db, {
        command: freshCommand,
        reviewId: closed.reviewId,
        fallback: { acceptedHeadSha: closed.acceptedHeadSha, mergeSha: closed.mergeSha },
      });
      if (settled === "application_pending") return settled;
      if (settled !== "committed") throw new McpToolError(RESULT_MERGE_UNRESOLVED_MESSAGE);
      return loadCommittedMemberMergeResult(db, freshCommand.id);
    }
  }
  const conflict = conflictSnapshot
    ? {
        project: {
          ...frozen.project,
          repoUrl: repository.repoUrl,
          gitProvider: repository.provider,
          forgeRepoId: repository.forgeRepoId,
        },
        fence: pin.fence,
        snapshot: conflictSnapshot,
        status,
        parent: effect,
      }
    : undefined;
  if (
    conflict &&
    (status.state !== "open" ||
      status.mergeable === true ||
      (status.mergeable === null && status.mergeabilityState === "checking"))
  ) {
    await db.transaction(async (tx) => {
      await lockPinnedPublication(tx, conflict.fence);
      await lockMemberMergeTask(tx, freshCommand.taskId);
      if ((await lockActiveEffectLeaseForCommit(tx, ref)).outcome !== "applied")
        throw new McpToolError(RESULT_MERGE_RETRY_MESSAGE);
      await memberConflictEvidence(tx, conflict, false, productionTaskEntityMutationBoundary(db));
    });
  }
  if (status.state === "merged") {
    return await settleMemberMergeFromProviderStatus(
      db,
      freshCommand,
      status,
      frozen.providerPullRequestId,
      repository,
      pin,
    );
  }
  if (claim.outcome === "reconcile_only") {
    // An ambiguous merge request on a pull request that is still open and
    // conflicts with its base never merged and cannot merge now.
    if (
      freshCommand.state === "pending" &&
      freshCommand.providerMutationState === "ambiguous" &&
      status.state === "open" &&
      status.mergeable === false &&
      (await rejectCommand(
        db,
        freshCommand.id,
        { kind: "ambiguous_conflict" },
        mergeConflictMessage(freshCommand.provider, frozen.baseBranch),
        mergeConflictMessage(freshCommand.provider, frozen.baseBranch),
        ref,
        conflict,
      ))
    ) {
      throw new McpToolError(
        `${freshCommand.provider} PR #${String(freshCommand.prNumber)} conflicts with ${frozen.baseBranch} and cannot merge`,
      );
    }
    throw new McpToolError(RESULT_MERGE_UNRESOLVED_MESSAGE);
  }
  if (status.state !== "open") throw new McpToolError(RESULT_MERGE_RETRY_MESSAGE);
  // Forges merge into the pull request's current base, so a retargeted pull
  // request must not receive the merge authorized into the frozen base.
  if (status.targetBranch !== frozen.baseBranch) {
    await abandonMemberMergeClaim(
      db,
      freshCommand.id,
      claim.token,
      retargetAbandonment(freshCommand, frozen.baseBranch),
    );
    throw new McpToolError(RESULT_MERGE_RETRY_MESSAGE);
  }
  await hooks.afterCommandClaimed?.();
  await recordForgeSelfOperation(db, {
    accountId: frozen.project.accountId,
    provider: freshCommand.provider,
    host: repository.host,
    repoId: repository.forgeRepoId,
    kind: "pr_merge",
    target: String(freshCommand.prNumber),
    sha: status.headSha,
  });
  let mergeLease: Awaited<ReturnType<typeof leaseMemberMergeProviderAttempt>>;
  try {
    mergeLease = await leaseMemberMergeProviderAttempt(db, freshCommand.id, claim.token, ref);
  } catch (error) {
    if (error instanceof Error && error.message === RESULT_MERGE_AUTHORITY_LOST_MESSAGE) {
      await abandonMemberMergeClaim(db, freshCommand.id, claim.token);
    }
    throw error;
  }
  const preMergeMergeable = status.mergeable;
  try {
    const mutation = {
      number: freshCommand.prNumber,
      expectedHeadSha: status.headSha,
      expectedBaseBranch: frozen.baseBranch,
      traceId: freshCommand.commandId,
      deadlineAt: new Date(mergeLease.deadlineAt).getTime(),
      dispatchLease: mergeLease,
    };
    status = await pinnedAction(
      db,
      pin.fence,
      { number: freshCommand.prNumber },
      "mergePullRequest",
      (p) => p.mergePullRequest(mutation),
    );
  } catch (error) {
    if (error instanceof UnsentDispatchContentionError) {
      await releaseUnsentMerge(db, freshCommand.id, claim.token, "owner_contention");
      throw error;
    }
    if (error instanceof GitProviderRateLimitedError) {
      await releaseUnsentMerge(db, freshCommand.id, claim.token, "provider_rate_limited");
      throw new McpToolError(
        `${freshCommand.provider} rate limit reached while merging PR #${String(freshCommand.prNumber)}; the merge was not sent`,
        { cause: error },
      );
    }
    // No runtime socket carried the PUT, so nothing can have merged; the
    // effect handler waits for a serving runtime.
    if (error instanceof Error && isRuntimeAbsentError(error)) {
      await releaseUnsentMerge(db, freshCommand.id, claim.token, "runtime_required");
      throw error;
    }
    // The runtime's own read found the pull request retargeted and sent nothing.
    if (error instanceof GitProviderMergeTargetChangedError) {
      await abandonMemberMergeClaim(db, freshCommand.id, claim.token, {
        ...retargetAbandonment(freshCommand, frozen.baseBranch),
        unsentDispatch: true,
      });
      throw new McpToolError(RESULT_MERGE_RETRY_MESSAGE, { cause: error });
    }
    // The target branch moved under the merge: nothing merged, so send it again,
    // a bounded number of times before the refusal stands.
    if (
      error instanceof GitProviderMergeRacedError &&
      freshCommand.mergeRaceRetries < MERGE_RACE_RETRY_LIMIT
    ) {
      await releaseUnsentMerge(db, freshCommand.id, claim.token, "provider_merge_raced");
      throw new MemberMergeRaceRetryError();
    }
    // The runtime failed before sending the merge request.
    if (error instanceof GitProviderError && error.mutationUnsent) {
      await releaseUnsentMerge(db, freshCommand.id, claim.token, "provider_preflight_failed");
      throw new McpToolError(
        `${PROVIDER_LABEL[freshCommand.provider]} PR #${String(freshCommand.prNumber)} could not be checked before merging; the merge was not sent`,
        { cause: error },
      );
    }
    // A refusal of the merge request itself proves nothing merged.
    if (error instanceof GitProviderMergeRefusedError) {
      const forgeDetail = forgeFailureDetail(error);
      // A race past its resend cap proves nothing merged, neither a conflict
      // nor an invalid request.
      const raced = error instanceof GitProviderMergeRacedError;
      const publicCause = raced ? "merge_refused" : providerErrorCause(error);
      const publicReason = forgeFailureReason({
        provider: freshCommand.provider,
        cause:
          freshCommand.provider === "github" && forgeDetail?.httpStatus === 409
            ? "merge_head_changed"
            : publicCause === "merge_conflict"
              ? "merge_refused"
              : publicCause,
        ...forgeDetail,
        errorClass: "merge_refused",
        operation: "merge the pull request",
      });
      const hasConflictStatus =
        !raced && preMergeMergeable === false && [405, 406, 422].includes(error.statusCode);
      const message =
        forgeDetail && !hasConflictStatus
          ? forgeDetail.errorClass === "merge_refused" && forgeDetail.httpStatus === undefined
            ? `${PROVIDER_LABEL[freshCommand.provider]} refused the merge: ${forgeDetail.providerMessage ?? "check the pull request on the forge and retry"}`
            : publicReason
          : describeProviderMergeRefusal({
              provider: freshCommand.provider,
              error,
              baseBranch: frozen.baseBranch,
              mergeable: preMergeMergeable,
            });
      if (
        await rejectCommand(
          db,
          freshCommand.id,
          { kind: "refused", token: claim.token },
          message,
          publicReason,
          ref,
          hasConflictStatus ? conflict : undefined,
        )
      ) {
        throw new McpToolError(message, { cause: error });
      }
    }
    const external = await effectExternalFailure(
      error instanceof Error ? error : new Error("merge failed"),
      "mergePullRequest",
    );
    if (external?.failure.disposition === "access") {
      await releaseUnsentMerge(db, freshCommand.id, claim.token, "provider_refused");
      throw error;
    }
    await markAmbiguous(db, freshCommand.id, claim.token);
    throw new McpToolError(RESULT_MERGE_UNRESOLVED_MESSAGE, { cause: error });
  }
  if (
    !exactProviderWitness(status, freshCommand, frozen.providerPullRequestId) ||
    status.state !== "merged" ||
    !status.mergeCommitSha
  ) {
    await markAmbiguous(db, freshCommand.id, claim.token);
    throw new McpToolError(RESULT_MERGE_UNRESOLVED_MESSAGE);
  }
  await hooks.afterProviderMerge?.();
  return await settleMemberMergeFromProviderStatus(
    db,
    freshCommand,
    status,
    frozen.providerPullRequestId,
    repository,
    pin,
  );
}

class MemoryPremergeConflictError extends Error {}

async function handleResultMemberMergeEffectInner(
  db: AppDb,
  effect: TaskEffectRow,
  hooks: MemberAcceptAndMergeHooks = {},
): Promise<EffectHandlerResult> {
  if (resultMemberMergeHeldForE2e(effect.taskId))
    return { outcome: "retryable", error: "E2E Result merge is held" };
  try {
    let executed = await executeReservedMemberMerge(db, effect, hooks);
    if (executed === "application_pending") {
      const waited = await waitForMemberMergeDocumentApplication(db, effect, {
        readinessOnly: false,
      });
      // Settlement saw the application hold the attempt; it ended before this wait.
      if (waited === "proceed") throw new McpToolError(RESULT_MERGE_RETRY_MESSAGE);
      executed = waited;
    }
    if (executed === "settled") return { outcome: "settled" };
    if (executed === "wait_deferred") return { outcome: "wait_deferred" };
    if (executed === "lost_lease") return { outcome: "lost_lease" };
    return { outcome: "succeeded" };
  } catch (error) {
    if (error instanceof UnsentDispatchContentionError)
      return { outcome: "contention_waiting" as const, site: error.site };
    if (error instanceof MemoryPremergeConflictError) return { outcome: "settled" };
    // A forge race is not a forge failure: plain backoff, no external cause.
    if (error instanceof MemberMergeRaceRetryError)
      return { outcome: "retryable", error: RESULT_MERGE_RACED_RETRY_MESSAGE };
    if (error instanceof LeaseLostError) return { outcome: "lost_lease" };
    const [command] = await db
      .select({
        state: resultMemberMergeCommands.state,
        mutation: resultMemberMergeCommands.providerMutationState,
        lastErrorCode: resultMemberMergeCommands.lastErrorCode,
        lastErrorMessage: resultMemberMergeCommands.lastErrorMessage,
        accountId: projects.accountId,
      })
      .from(resultMemberMergeCommands)
      .leftJoin(projects, eq(projects.id, resultMemberMergeCommands.projectId))
      .where(eq(resultMemberMergeCommands.id, effect.target))
      .limit(1);
    if (!command || command.state === "abandoned") {
      const retargeted =
        command?.lastErrorCode === MEMBER_MERGE_BASE_BRANCH_CHANGED
          ? command.lastErrorMessage
          : null;
      return {
        outcome: "compensated",
        error: retargeted ?? RESULT_MERGE_AUTHORITY_LOST_MESSAGE,
      };
    }
    if (command.state === "rejected") {
      return {
        outcome: "compensated",
        error: command.lastErrorMessage ?? PROVIDER_MERGE_REJECTED,
        external: await effectExternalFailure(
          error instanceof Error ? error : new Error("merge refused"),
          "mergePullRequest",
        ),
      };
    }
    // A runtime lost between claim and send waits for one, uncharged, while
    // some serving runtime can still take the work.
    if (
      error instanceof Error &&
      isRuntimeAbsentError(error) &&
      command.accountId !== null &&
      (await isRepositoryRuntimeWaitable(db, command.accountId))
    )
      return {
        outcome: "waiting",
        reason: "member merge waits for a runtime to reach the repository",
      };
    const external = await effectExternalFailure(
      error instanceof Error ? error : new Error("merge failed"),
      "getPullRequest",
    );
    const evidence = error instanceof McpToolError ? error.cause : undefined;
    const preflightReason =
      command.mutation === "not_started" &&
      evidence instanceof RepositoryEvidenceError &&
      evidence.code === PROVIDER_STATUS_UNAVAILABLE &&
      external?.admission.blocked === false &&
      (external.failure.disposition === "access" || external.failure.disposition === "transient")
        ? `The merge was not sent. ${forgeFailureReason({
            ...evidence.forgeDetail,
            cause:
              external.failure.disposition === "access"
                ? "access_missing"
                : providerErrorCause(evidence),
            operation: "read pull request status",
          })}`
        : null;
    return {
      outcome: "retryable",
      ...(preflightReason ? { storedFailureNotice: { reason: preflightReason } } : {}),
      external:
        command.mutation === "ambiguous" && external?.failure.disposition === "unit"
          ? {
              ...external,
              // A missing post-PUT read proves no mutation outcome; retry status only.
              failure: { ...external.failure, disposition: "transient" },
            }
          : external,
      error:
        preflightReason ??
        (error instanceof AccountDeletionStartedError ||
        error instanceof ProjectDeletionStartedError ||
        error instanceof ProviderDispatchLeaseExpired
          ? RESULT_MERGE_RETRY_MESSAGE
          : reportPublicFailure(error, "member-merge")),
    };
  }
}

export function handleResultMemberMergeEffect(
  db: AppDb,
  effect: TaskEffectRow,
  hooks: MemberAcceptAndMergeHooks = {},
) {
  return withExternalEffect(db, effect, () =>
    handleResultMemberMergeEffectInner(db, effect, hooks),
  );
}
