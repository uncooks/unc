import {
  DOCUMENT_REPAIR_REMOVAL_WAIT,
  nextRemovalRecheckAt,
  removalPending,
} from "@/server/engine/agent-data-removal";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import { armResultAcceptOutcomeNotice } from "@/server/engine/result-accept-outcome-notice";
import type { ResultReviewAbandonmentCode } from "@/server/db/schema";
import { authorizeCollabParentPublication } from "./collab-parent-authority";
import {
  prelockCollabParentReview,
  authorizeCollabParentCommand,
  type CollabParentAcceptance,
} from "./parent-acceptance";
import { HandoffRefusal } from "../handoff-authority";
import {
  settleProviderConversationCheckpoint,
  type ProviderMergeReceipt,
} from "./provider-merge-checkpoint";
import {
  beginResultDocumentExecution,
  STALE_RESULT_DOCUMENT_APPLICATION_MESSAGE,
  consumeResultDocumentExecutionProof,
  type ResultDocumentExecutionProof,
  loadDocumentApplicationOwnership,
  lockDocumentApplicationTask,
  releaseUnstartedResultDocumentApplication,
} from "./document-application-owner";
import { completeWaitingMemberMergeEffect } from "./member-merge";
import {
  publishResultDocumentApplicationChanges,
  assertResultDocumentDestination,
  collectResultDocumentProposalCandidates,
  resolveResultDocumentDestination,
  type ResultDocumentDestination,
  applyResultDocumentProposalsInTransaction,
  preflightResultDocumentProposalApplicationInTransaction,
  prepareResultDocumentApplicationOwner,
  type ResultDocumentProposalCandidate,
  recordResultDocumentProposalConflict,
  ResultDocumentProposalConflictError,
  type ProposalApplication,
  type ResultDocumentApplicationPreflight,
  type ResultDocumentProviderConfirmation,
  type ResultDocumentApplicationHandoff,
} from "./document-application";
import { LeaseLostError, hasUnsettledHeads } from "@/server/engine/memory/stage-apply";
import {
  requestResultChangesAs,
  finalizeServerOwnedMemberCompletionInTransaction,
  acceptResultAttemptInTransaction,
  ResultAcceptanceLeaseLostError,
  recordGoalDocumentReviewConflictAfterRollback,
  recordResultReviewDocumentConflictAfterRollback,
} from "./review";
import { resultMemoryApplicationSchema } from "./memory-application-schema";

import {
  describeGoalDocumentPublicationRepair,
  recordGoalDocumentPublicationRepairInTransaction,
} from "./goal-document-repair";
import {
  formatGoalDocumentPublicationRepair,
  formatGoalDocumentPublicationRefusal,
  formatGoalDocumentPublicationAttribution,
} from "@/server/engine/messages/goal-documents";

import {
  goalDocumentManifestEntrySchema,
  goalDocumentPublicationActorSchema,
  goalDocumentSelectedProposalId,
  resultDocumentApplicationActionId,
  resultDocumentApplicationActionIdPatterns,
  type GoalDocumentManifestEntry,
  type GoalDocumentPublicationActor,
} from "./goal-document-publication-schema";
import {
  assertGoalDocumentPublicationActor,
  GoalDocumentPublicationConflictError,
} from "./goal-document-publication";

import { isCanvasAccessCleanupPending } from "@/server/integrations/slack/canvas-content-barrier";
import { getResultDocumentPublicationProvider } from "./document-publication";
import { resultAcceptanceWireSchema, serializeResultAcceptance } from "./acceptance-wire";
import type { ResultDocumentPublicationRef } from "@/server/db/json-types";
import { armMemoryRetentionAfterPinRelease } from "@/server/engine/memory/stage-retention";
import { formatFollowupHeader } from "@/server/engine/messages/followup";
import {
  formatRestrictedMemoryRepairRemainder,
  POSTMERGE_MEMORY_REPAIR_CONTINUE_MESSAGE,
  POSTMERGE_REPAIR_DOCUMENT_CARRY_NOTE,
} from "@/server/engine/messages";
import { armMemoryConflictMaterialize } from "@/server/engine/memory/conflict-materialization";
import { managerResolvedMemoryHeadsSchema } from "./memory-repair-continuation-schema";
import { postmergeMemoryRepairGate } from "./memory-repair-continuation";
import {
  handOffRestrictedMemoryRepair,
  MANAGER_MEMORY_REPAIR_REQUIRED,
} from "../memory/conflict-access";
import { rearmEffect } from "@/server/task-state/effects/rearm";
import { EffectLeaseLostError } from "@/server/task-state/effects/handler-fence";
import { effectRetryReset } from "@/server/task-state/effects/retry-state";
import { dbNowPlus } from "@/server/db/sql-clock";
import { lockNormalTaskCreation, projectAccessSql } from "@/server/db/normal-work-authority";
import { freezeResultMemoryApplication, runResultMemoryApplication } from "./memory-application";

import { reportPublicFailure } from "@/server/public-error";
import { withNotificationPublicationTransaction } from "@/server/notifications/notifications";
import { and, asc, desc, eq, exists, inArray, isNull, like, not, or, sql } from "drizzle-orm";
import { z } from "zod";
import type { JsonValue } from "@/lib/json-value";
import { bumpResultCards } from "@/server/db/result-card-bumps";
import { withResultNoticeBatch } from "@/server/integrations/outbound/result-notices";
import { settleEffectOwnerMutation } from "@/server/task-state/effects/settlement";
import { isSlackTask } from "@/server/integrations/slack/task-identity";
import { insertPendingAgentInput } from "@/server/engine/pending-input-insert";
import {
  formatDocumentProposalRef,
  formatDocumentRef,
  formatDocumentRevisionRef,
  parseDocumentTaskRefSource,
} from "@/lib/unc-ref";
import type { AppDb } from "@/server/db/client";
import { collectPostcommitPublication } from "@/server/scheduler/dispatch-collection";
import {
  accountIntegrations,
  agents,
  documentBindings,
  documentObservations,
  documentProposals,
  goalDocumentHeads,
  documentRevisions,
  documents,
  events,
  integrationActionReceipts,
  integrationActionReceiptSteps,
  resultReviews,
  integrationEntities,
  projectIntegrations,
  projects,
  resultAttempts,
  resultItems,
  resultMemberMergeCommands,
  taskResults,
  taskEffects,
  taskStates,
  tasks,
} from "@/server/db/schema";
import { McpToolError } from "@/server/engine/mcp-tool-error";
import { appendUserResultDecision } from "./user-decisions";
import { getCoordinatorAgentForTask } from "@/server/engine/coordinator";
import { reopenCompletedTaskForAgent } from "@/server/engine/review";
import { ExecutionRepoUnavailableError } from "@/server/engine/agent-execution-repo";
import { CodeTargetRepositoryMismatchError } from "@/server/engine/code-target-launch";
import { TaskRepositoryUnavailable } from "@/server/git/task-repository";
import { insertTaskEventRowIfAbsent, publishInsertedTaskEvent } from "@/server/engine/events";
import {
  mutateEditableSlackCanvas,
  reconcileEditableSlackCanvasReceipt,
  normalizeCanvasBody,
  observationMatchesBaseRevision,
  type CanvasMutationOutcome,
} from "@/server/integrations/slack/canvas-mutation-service";
import { canvasTitleText } from "@/server/integrations/slack/canvas-mirror";
import { providerRegistry } from "@/server/integrations/provider-registry";
import {
  lockProviderActorBindingContext,
  lockProviderSystemBindingContext,
  type LockedProviderSystemBindingTarget,
} from "@/server/integrations/access";
import { lockProjectRow } from "@/server/engine/project-row-lock";
import {
  armOriginKeyEffects,
  preallocateEffectIntents,
  stableTaskEffectOriginKey,
} from "@/server/task-state/effects/arm";
import type { TaskEffectRow } from "@/server/task-state/effects/claim";
import { completeEffect, lockActiveEffectLeaseForCommit } from "@/server/task-state/effects/lease";
import { lockTaskCardRowById } from "@/server/task-state/card-publication";

import { withResultInputInvalidationDrain } from "./input-invalidation-intents";
import type { AcceptResultAttemptInput } from "./review";
import {
  itemizedRepairProposalIds,
  loadPostmergeResultDocumentRepairForAttempt,
  loadPostmergeResultDocumentRepairForReceipt,
  loadRecordedResultDocumentRepair,
  loadResultDocumentApplicationAdmission,
  postmergeRepairCarriesDocuments,
  primaryRepositoryRepairReceipt,
  recordedRepairUnresolvedProposalIds,
  type PostmergeResultDocumentRepairContext,
  recordResultDocumentRepairOpened,
  RESULT_DOCUMENT_BASE_CONFLICT_MESSAGE,
  RESULT_DOCUMENT_PARTIAL_PROVIDER_MESSAGE,
  resultDocumentPostmergeMessage,
} from "./document-repair";

import {
  assertResultRepositoryMergeSatisfactionInTransaction,
  type ResultDocumentEffectAuthorityRef,
  type ResultDocumentEffectLeaseRef,
} from "./repository-merge-satisfaction";
import {
  repositoryMergeSatisfactionSchema,
  type ResultRepositoryMergeSatisfaction,
} from "./repository-merge-satisfaction-schema";

type Tx = Parameters<Parameters<AppDb["transaction"]>[0]>[0];

const acceptancePayloadSchema = resultAcceptanceWireSchema;
const POSTMERGE_REPOSITORY_RETRY_HOURS = 24;

export type { ResultRepositoryMergeSatisfaction } from "./repository-merge-satisfaction";

const effectPayloadSchema = z
  .object({
    projectId: z.string().min(1),
    taskId: z.string().min(1),
    resultId: z.string().min(1),
    attemptId: z.string().min(1),
    goalDocumentManifest: z.array(goalDocumentManifestEntrySchema).optional(),
    goalDocumentActor: goalDocumentPublicationActorSchema.optional(),
    documentDestination: z
      .discriminatedUnion("kind", [
        z.object({ kind: z.literal("global") }).strict(),
        z.object({ kind: z.literal("goal_stage"), goalTaskId: z.string().min(1) }).strict(),
      ])
      .optional(),
    proposalIds: z.array(z.string().min(1)),
    providerProposalIds: z.array(z.string().min(1)),
    repositoryMergeRequired: z.boolean(),
    startedEventId: z.string().min(1),
    memory: resultMemoryApplicationSchema.optional(),
    serverCompletion: z
      .object({
        reviewId: z.string().min(1),
        requestHash: z.string().regex(/^[0-9a-f]{64}$/),
        taskId: z.string().min(1),
        projectId: z.string().min(1),
        actorUserId: z.string().min(1),
        commandId: z.string().min(1),
        expectedRevision: z.number().int().nonnegative(),
        expectedCycle: z.number().int().positive(),
      })
      .strict()
      .optional(),
    repositoryMerge: repositoryMergeSatisfactionSchema.optional(),
    managerResolvedMemoryHeads: managerResolvedMemoryHeadsSchema.optional(),
    acceptance: acceptancePayloadSchema.optional(),
    acceptanceRequestHash: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .optional(),
  })
  .strict();

export type ResultProviderDocumentApplicationEffectPayload = z.infer<typeof effectPayloadSchema>;

export function resultProviderDocumentActionId(attemptId: string, proposalId: string): string {
  return `result-document-apply:${attemptId}:${proposalId}`;
}

interface ProviderApplicationTarget {
  application: ProposalApplication;
  projectId: string;
  taskProjectId: string;
  taskCycle: number;
  executionGeneration: number;
  actorAgentId: number;
  actorTaskId: string;
  baseObservationId: string;
  commandId: string;
  kindOnly: boolean;
  confirmed: ProviderApplicationConfirmation | null;
  resultDocumentEffect?: ResultDocumentEffectAuthorityRef;
}

export type ProviderApplicationConfirmation = ResultDocumentProviderConfirmation;

export interface ProviderResultDocumentApplicationPlan {
  handoff: ResultDocumentApplicationHandoff;
  projectId: string;
  taskCycle: number;
  proposals: ProposalApplication[];
  providerTargets: ProviderApplicationTarget[];
}

function objectString(value: JsonValue | null, key: string): string | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const item = value[key];
  return typeof item === "string" ? item : null;
}

/**
 * Member merge lock order is task row, member merge command, bindings,
 * documents. A repository merge satisfaction check locks the member merge
 * command, and the writes after it lock the task through task-scoped event
 * foreign keys, so every transaction that runs the check takes the task row
 * first, as `reserveCommand` and `claimCommand` do.
 */
async function lockRepositoryMergeTask(tx: Tx, taskId: string): Promise<void> {
  await lockTaskCardRowById(tx, taskId);
}

export async function assertResultRepositoryMergeSatisfactionForAttemptInTransaction(
  tx: Tx,
  input: {
    projectId: string;
    taskId: string;
    resultId: string;
    attemptId: string;
    satisfaction: ResultRepositoryMergeSatisfaction;
  },
  repairOwner?: { receipt: JsonValue | undefined },
): Promise<{
  decidedByUserId: string | null;
  documentPublication: ResultDocumentPublicationRef | null;
  receipt: ProviderMergeReceipt;
}> {
  const repair = repairOwner
    ? await loadPostmergeResultDocumentRepairForReceipt(tx, {
        taskId: input.taskId,
        receipt: repairOwner.receipt,
      })
    : await loadPostmergeResultDocumentRepairForAttempt(tx, {
        taskId: input.taskId,
        attemptId: input.attemptId,
      });
  return assertResultRepositoryMergeSatisfactionInTransaction(tx, {
    ...input,
    ...(repair
      ? {
          satisfactionOwner: {
            resultId: repair.sourceResultId,
            attemptId: repair.sourceAttemptId,
          },
        }
      : {}),
  });
}

async function recordProviderDocumentRepairNeeded(
  tx: Tx,
  input: {
    taskId: string;
    resultId: string;
    attemptId: string;
    proposalIds: readonly string[];
    confirmedProposalIds: readonly string[];
    reason: string;
    repairKind: "partial_provider" | "post_merge";
    mergeCommitSha: string | null;
    /** The proposal whose conflict opened the repair; the repair names it. */
    conflictProposalId?: string;
  },
): Promise<void> {
  const [row] = await tx
    .select({
      proposal: documentProposals,
      documentSeq: documents.seq,
      projectSlug: projects.slug,
    })
    .from(documentProposals)
    .innerJoin(documents, eq(documents.id, documentProposals.documentId))
    .innerJoin(projects, eq(projects.id, documents.projectId))
    .where(
      and(
        inArray(documentProposals.id, [...input.proposalIds]),
        eq(documentProposals.taskId, input.taskId),
      ),
    )
    .orderBy(
      ...(input.conflictProposalId
        ? [desc(sql`${documentProposals.id} = ${input.conflictProposalId}`)]
        : []),
      asc(documentProposals.number),
      asc(documentProposals.id),
    )
    .limit(1);
  if (!row) return;
  const [base] = row.proposal.baseRevisionId
    ? await tx
        .select({ version: documentRevisions.version })
        .from(documentRevisions)
        .where(eq(documentRevisions.id, row.proposal.baseRevisionId))
        .limit(1)
    : [];
  const confirmed = new Set(input.confirmedProposalIds);
  const unresolved = await itemizedRepairProposalIds(
    tx,
    input.attemptId,
    input.proposalIds.filter((id) => !confirmed.has(id)),
  );
  await recordResultDocumentRepairOpened(tx, {
    taskId: input.taskId,
    resultId: input.resultId,
    attemptId: input.attemptId,
    proposalRef: formatDocumentProposalRef(
      row.projectSlug,
      row.documentSeq,
      row.proposal.number,
      base?.version ?? null,
    ),
    reason: input.reason,
    repairKind: input.repairKind,
    confirmedProposalIds: input.proposalIds.filter((id) => confirmed.has(id)),
    unresolvedProposalIds: unresolved,
    mergeCommitSha: input.mergeCommitSha,
  });
}

async function providerReceiptProposalIds(
  tx: Tx,
  input: { attemptId: string; confirmedOnly?: boolean },
  observed?: { effectPayload: import("@/lib/json-value").JsonValue | null },
): Promise<Set<string>> {
  const candidates = await collectResultDocumentProposalCandidates(
    tx,
    input.attemptId,
    [],
    observed,
  );
  const [effect] = observed
    ? [{ payload: observed.effectPayload }]
    : await tx
        .select({ payload: taskEffects.payload })
        .from(taskEffects)
        .where(
          and(
            eq(taskEffects.target, input.attemptId),
            eq(taskEffects.effectKind, "result_document_apply"),
          ),
        )
        .orderBy(
          desc(taskEffects.resultDocumentGeneration),
          desc(taskEffects.createdAt),
          desc(taskEffects.id),
        )
        .limit(1);
  const frozen = effectPayloadSchema.safeParse(effect?.payload);
  const sources =
    candidates.length === 0
      ? []
      : await tx
          .select({
            proposalId: documentProposals.id,
            projectIntegrationId: documentBindings.projectIntegrationId,
          })
          .from(documentProposals)
          .innerJoin(
            documentBindings,
            and(
              eq(documentBindings.documentId, documentProposals.documentId),
              eq(documentBindings.state, "live"),
            ),
          )
          .where(
            inArray(
              documentProposals.id,
              candidates.map((candidate) => candidate.proposalId),
            ),
          )
          .orderBy(asc(documentProposals.id));
  const owned = new Set<string>();
  for (const source of sources) {
    if (source.projectIntegrationId === null) continue;
    const [receipt] = await tx
      .select({ id: integrationActionReceipts.id })
      .from(integrationActionReceipts)
      .where(
        and(
          eq(integrationActionReceipts.projectIntegrationId, source.projectIntegrationId),
          eq(
            integrationActionReceipts.idempotencyKey,
            resultDocumentApplicationActionId(
              input.attemptId,
              source.proposalId,
              frozen.success
                ? frozen.data.goalDocumentManifest?.find(
                    (entry) => goalDocumentSelectedProposalId(entry) === source.proposalId,
                  )
                : undefined,
            ),
          ),
          ...(input.confirmedOnly
            ? [
                eq(integrationActionReceipts.state, "confirmed"),
                sql`${integrationActionReceipts.resultingObservationId} IS NOT NULL`,
              ]
            : []),
        ),
      )
      .limit(1);
    if (receipt) owned.add(source.proposalId);
  }
  return owned;
}

async function settleRecordedRepairProposalsInTransaction(
  tx: Tx,
  repair: Awaited<ReturnType<typeof loadRecordedResultDocumentRepair>> & {},
): Promise<void> {
  const [uncertain] = await tx
    .select({ id: integrationActionReceiptSteps.id })
    .from(integrationActionReceiptSteps)
    .innerJoin(
      integrationActionReceipts,
      eq(integrationActionReceipts.id, integrationActionReceiptSteps.receiptId),
    )
    .where(
      and(
        eq(integrationActionReceipts.taskId, repair.taskId),
        or(
          ...resultDocumentApplicationActionIdPatterns(repair.payload.attemptId).map((pattern) =>
            like(integrationActionReceipts.idempotencyKey, pattern),
          ),
        ),
        eq(integrationActionReceiptSteps.state, "dispatch_unknown"),
      ),
    )
    .limit(1);
  if (uncertain)
    throw new ResultDocumentOutcomeUnknownError("Document repair waits for receipt reconciliation");
  const confirmed = new Set(repair.payload.confirmedProposalIds);
  for (const proposalId of [
    ...repair.payload.confirmedProposalIds,
    ...(await recordedRepairUnresolvedProposalIds(tx, repair)),
  ]) {
    const [row] = await tx
      .select({
        proposal: documentProposals,
        document: documents,
        projectSlug: projects.slug,
        receipt: integrationActionReceipts,
        observation: documentObservations,
        revision: documentRevisions,
      })
      .from(documentProposals)
      .innerJoin(documents, eq(documents.id, documentProposals.documentId))
      .innerJoin(projects, eq(projects.id, documents.projectId))
      .leftJoin(
        integrationActionReceipts,
        and(
          eq(integrationActionReceipts.taskId, repair.taskId),
          eq(
            integrationActionReceipts.idempotencyKey,
            resultProviderDocumentActionId(repair.payload.attemptId, proposalId),
          ),
        ),
      )
      .leftJoin(
        documentObservations,
        eq(documentObservations.id, integrationActionReceipts.resultingObservationId),
      )
      .leftJoin(
        documentRevisions,
        eq(documentRevisions.id, documentObservations.documentRevisionId),
      )
      .where(
        and(
          eq(documentProposals.id, proposalId),
          eq(documentProposals.taskId, repair.taskId),
          // A post-merge repair replacement may freeze a proposal carried from
          // the merged cycle; the attempt's own item binds it.
          or(
            eq(
              documentProposals.taskCycle,
              sql<number>`(
              SELECT cycle FROM result_attempts WHERE id = ${repair.payload.attemptId}
            )`,
            ),
            exists(
              tx
                .select({ id: resultItems.id })
                .from(resultItems)
                .where(
                  and(
                    eq(resultItems.attemptId, repair.payload.attemptId),
                    eq(resultItems.registeredType, "document_proposal"),
                    eq(resultItems.documentProposalId, documentProposals.id),
                  ),
                ),
            ),
          ),
        ),
      )
      .for("update", { of: [documentProposals, documents] })
      .limit(1);
    if (!row) throw new McpToolError("recorded Result document repair proposal is unavailable");
    if (row.proposal.state !== "pending") {
      if (
        (confirmed.has(proposalId) && row.proposal.state === "applied") ||
        (!confirmed.has(proposalId) && row.proposal.state === "conflicted")
      ) {
        continue;
      }
      throw new McpToolError("recorded Result document repair proposal changed");
    }
    const [base] = row.proposal.baseRevisionId
      ? await tx
          .select({ version: documentRevisions.version })
          .from(documentRevisions)
          .where(eq(documentRevisions.id, row.proposal.baseRevisionId))
          .limit(1)
      : [];
    const proposalRef = formatDocumentProposalRef(
      row.projectSlug,
      row.document.seq,
      row.proposal.number,
      base?.version ?? null,
    );
    if (confirmed.has(proposalId)) {
      if (
        row.receipt?.state !== "confirmed" ||
        row.receipt.providerOperation !== "document_write" ||
        row.receipt.baseDocumentRevisionId !== row.proposal.baseRevisionId ||
        row.receipt.resultingObservationId === null ||
        row.observation?.documentId !== row.document.id ||
        row.revision?.documentId !== row.document.id
      ) {
        throw new McpToolError("recorded provider confirmation changed before repair");
      }
      const [applied] = await tx
        .update(documentProposals)
        .set({
          state: "applied",
          appliedRevisionId: row.revision.id,
          decidedAt: new Date(),
        })
        .where(
          and(
            eq(documentProposals.id, proposalId),
            eq(documentProposals.state, "pending"),
            isNull(documentProposals.decidedAt),
          ),
        )
        .returning({ id: documentProposals.id });
      if (!applied) {
        const [replayed] = await tx
          .select({ state: documentProposals.state })
          .from(documentProposals)
          .where(eq(documentProposals.id, proposalId))
          .limit(1);
        if (replayed?.state === "applied") continue;
        throw new McpToolError("recorded provider confirmation lost repair ownership");
      }
      await insertTaskEventRowIfAbsent(tx, {
        taskId: repair.taskId,
        agentId: null,
        eventType: "ResultDocumentProposalApplied",
        source: "system",
        dedupeKey: `result-document-application:${repair.payload.attemptId}:${proposalId}`,
        payload: {
          type: "ResultDocumentProposalApplied",
          resultId: repair.payload.resultId,
          attemptId: repair.payload.attemptId,
          proposalRef,
          revisionRef: formatDocumentRevisionRef(
            row.projectSlug,
            row.document.seq,
            row.revision.version,
          ),
        },
      });
      continue;
    }
    const [conflicted] = await tx
      .update(documentProposals)
      .set({ state: "conflicted", decidedAt: new Date() })
      .where(
        and(
          eq(documentProposals.id, proposalId),
          eq(documentProposals.state, "pending"),
          isNull(documentProposals.decidedAt),
        ),
      )
      .returning({ id: documentProposals.id });
    if (!conflicted) {
      const [replayed] = await tx
        .select({ state: documentProposals.state })
        .from(documentProposals)
        .where(eq(documentProposals.id, proposalId))
        .limit(1);
      if (replayed?.state === "conflicted") continue;
      throw new McpToolError("recorded proposal lost repair ownership");
    }
    await insertTaskEventRowIfAbsent(tx, {
      taskId: repair.taskId,
      agentId: null,
      eventType: "ResultDocumentProposalConflict",
      source: "system",
      dedupeKey: `result-document-application:${repair.payload.attemptId}:${proposalId}:conflict`,
      payload: {
        type: "ResultDocumentProposalConflict",
        resultId: repair.payload.resultId,
        attemptId: repair.payload.attemptId,
        proposalRef,
        currentRevisionRef:
          row.document.version === null
            ? null
            : formatDocumentRevisionRef(row.projectSlug, row.document.seq, row.document.version),
      },
    });
  }
}

/** A provider authority moved between discovery and its lock; rediscover. */
class ProviderApplicationPrelockStaleError extends Error {
  constructor() {
    super("provider document application authority changed while locking");
  }
}

const PROVIDER_PRELOCK_ATTEMPTS = 3;

/**
 * Lock every provider authority the attempt's document proposals can reach,
 * before any task row: every installation (sorted), then each binding context
 * (installation, binding, project), then the task's project. Installation
 * writers lock the installation before its bindings and projects, so taking
 * all installations first leaves no writer holding a later one while it waits
 * on a project held here. Quota policy holds a project and then waits on task
 * rows, so no project may follow the task lock.
 *
 * Returns the locked targets by document binding id. `loadProviderTarget`
 * refuses a binding outside this map before it locks anything.
 */
async function prelockProviderApplicationAuthorities(
  tx: Tx,
  input: { taskId: string; attemptId: string },
): Promise<Map<string, LockedProviderSystemBindingTarget>> {
  const candidates = await collectResultDocumentProposalCandidates(tx, input.attemptId);
  const discovered =
    candidates.length === 0
      ? []
      : await tx
          .select({
            documentBindingId: documentBindings.id,
            accountIntegrationId: accountIntegrations.id,
            provider: accountIntegrations.provider,
            lifecycleRevision: accountIntegrations.lifecycleRevision,
            accessRevision: accountIntegrations.accessRevision,
            bindingId: projectIntegrations.id,
            bindingRevision: projectIntegrations.bindingRevision,
            projectId: projectIntegrations.projectId,
          })
          .from(documentProposals)
          .innerJoin(
            documentBindings,
            and(
              eq(documentBindings.documentId, documentProposals.documentId),
              eq(documentBindings.state, "live"),
            ),
          )
          .innerJoin(
            accountIntegrations,
            eq(accountIntegrations.id, documentBindings.accountIntegrationId),
          )
          .innerJoin(
            projectIntegrations,
            eq(projectIntegrations.id, documentBindings.projectIntegrationId),
          )
          .where(
            inArray(
              documentProposals.id,
              candidates.map((candidate) => candidate.proposalId),
            ),
          )
          .orderBy(
            asc(accountIntegrations.id),
            asc(projectIntegrations.id),
            asc(documentBindings.id),
          );
  const integrationIds = [...new Set(discovered.map((row) => row.accountIntegrationId))].sort();
  if (integrationIds.length > 0) {
    await tx
      .select({ id: accountIntegrations.id })
      .from(accountIntegrations)
      .where(inArray(accountIntegrations.id, integrationIds))
      .orderBy(asc(accountIntegrations.id))
      .for("update");
  }
  const targets = new Map<string, LockedProviderSystemBindingTarget>();
  const lockedBindings = new Set<string>();
  for (const row of discovered) {
    const target: LockedProviderSystemBindingTarget = {
      accountIntegrationId: row.accountIntegrationId,
      bindingId: row.bindingId,
      projectId: row.projectId,
      provider: row.provider,
      lifecycleRevision: row.lifecycleRevision,
      accessRevision: row.accessRevision,
      bindingRevision: row.bindingRevision,
    };
    if (!lockedBindings.has(row.bindingId)) {
      if (!(await lockProviderSystemBindingContext(tx, target))) {
        throw new ProviderApplicationPrelockStaleError();
      }
      lockedBindings.add(row.bindingId);
    }
    targets.set(row.documentBindingId, target);
  }
  const [task] = await tx
    .select({ projectId: tasks.projectId })
    .from(tasks)
    .where(eq(tasks.id, input.taskId))
    .limit(1);
  if (task) await lockProjectRow(tx, task.projectId, "share");
  return targets;
}

async function loadProviderTarget(
  tx: Tx,
  owner: { projectId: string; taskCycle: number },
  attemptId: string,
  application: ProposalApplication,
  prelocked: ReadonlyMap<string, LockedProviderSystemBindingTarget>,
  resultDocumentEffectLease?: ResultDocumentEffectLeaseRef,
): Promise<ProviderApplicationTarget> {
  // A binding that went live after discovery holds no lock yet; locking it
  // now would put its installation and project after the task.
  const prelockedTarget =
    application.providerBindingId === null
      ? undefined
      : prelocked.get(application.providerBindingId);
  if (!prelockedTarget) throw new ProviderApplicationPrelockStaleError();
  const goalActor = application.goalDocumentEntry && application.goalDocumentActor;
  if (goalActor && !resultDocumentEffectLease)
    throw new McpToolError(formatGoalDocumentPublicationRefusal("lease"));
  const goalExecution = goalActor
    ? await assertGoalDocumentPublicationActor(tx, {
        taskId: application.goalDocumentEntry?.goalTaskId ?? "",
        attemptId,
        actor: goalActor,
      })
    : null;
  const authorAgentId = goalExecution?.agentId ?? application.proposal.createdByAgentId;
  const proposalTaskId = application.goalDocumentEntry?.goalTaskId ?? application.proposal.taskId;
  if (authorAgentId === null || proposalTaskId === null) {
    throw new McpToolError("provider document application actor is unavailable");
  }
  const [provider] = await tx
    .select({
      binding: documentBindings,
      observation: documentObservations,
      entity: integrationEntities,
      integration: accountIntegrations,
      projectBinding: projectIntegrations,
      executionGeneration: agents.executionGeneration,
      agentTaskId: agents.taskId,
    })
    .from(documentBindings)
    .innerJoin(
      documentObservations,
      eq(documentObservations.id, documentBindings.currentObservationId),
    )
    .innerJoin(
      integrationEntities,
      eq(integrationEntities.id, documentBindings.integrationEntityId),
    )
    .innerJoin(
      accountIntegrations,
      eq(accountIntegrations.id, documentBindings.accountIntegrationId),
    )
    .innerJoin(
      projectIntegrations,
      eq(projectIntegrations.id, documentBindings.projectIntegrationId),
    )
    .innerJoin(agents, eq(agents.id, authorAgentId))
    .where(
      and(
        eq(documentBindings.id, application.providerBindingId ?? ""),
        eq(documentBindings.projectId, application.document.projectId),
        eq(documentBindings.documentId, application.document.id),
        eq(documentBindings.state, "live"),
        eq(documentBindings.lifecycleRevision, accountIntegrations.lifecycleRevision),
        eq(documentBindings.projectBindingRevision, projectIntegrations.bindingRevision),
        eq(projectIntegrations.projectId, application.document.projectId),
        isNull(accountIntegrations.disabledAt),
        isNull(projectIntegrations.disabledAt),
        eq(integrationEntities.availability, "available"),
      ),
    )
    .for("share", {
      of: [
        documentBindings,
        documentObservations,
        integrationEntities,
        accountIntegrations,
        projectIntegrations,
        agents,
      ],
    })
    .limit(1);
  if (
    provider?.integration.provider !== "slack" ||
    provider.agentTaskId !== proposalTaskId ||
    provider.observation.availability !== "available" ||
    provider.observation.verifiedCurrentAt === null
  ) {
    throw new McpToolError("provider document application authority or base is unavailable");
  }
  providerRegistry.require(provider.integration.provider, "document_read");
  providerRegistry.require(provider.integration.provider, "document_mutate");
  const commandId = resultDocumentApplicationActionId(
    attemptId,
    application.proposal.id,
    application.goalDocumentEntry,
  );
  const resultDocumentEffect = resultDocumentEffectLease
    ? {
        ...resultDocumentEffectLease,
        proposalId: application.proposal.id,
        documentId: application.document.id,
        commandId,
        ...(application.goalDocumentEntry
          ? { goalDocumentHeadId: application.goalDocumentEntry.headId }
          : {}),
        ...(goalActor?.acceptingUserId ? { acceptingUserId: goalActor.acceptingUserId } : {}),
      }
    : undefined;
  if (
    provider.integration.id !== prelockedTarget.accountIntegrationId ||
    provider.integration.lifecycleRevision !== prelockedTarget.lifecycleRevision ||
    provider.integration.accessRevision !== prelockedTarget.accessRevision ||
    provider.projectBinding.id !== prelockedTarget.bindingId ||
    provider.projectBinding.bindingRevision !== prelockedTarget.bindingRevision ||
    application.document.projectId !== prelockedTarget.projectId
  ) {
    throw new ProviderApplicationPrelockStaleError();
  }
  const providerAuthority = await lockProviderActorBindingContext(
    tx,
    {
      accountIntegrationId: provider.integration.id,
      bindingId: provider.projectBinding.id,
      projectId: application.document.projectId,
      provider: provider.integration.provider,
      lifecycleRevision: provider.integration.lifecycleRevision,
      accessRevision: provider.integration.accessRevision,
      bindingRevision: provider.projectBinding.bindingRevision,
    },
    {
      kind: "agent",
      agentId: authorAgentId,
      taskId: proposalTaskId,
      taskProjectId: owner.projectId,
      taskCycle: owner.taskCycle,
      executionGeneration: provider.executionGeneration,
      ...(resultDocumentEffect === undefined ? {} : { resultDocumentEffect }),
    },
  );
  if (!providerAuthority) {
    throw new McpToolError("provider document application authority is unavailable");
  }

  if (application.proposal.baseRevisionId === null) {
    throw new McpToolError("provider document creation is not supported by Result application");
  }
  const [baseRevision] = await tx
    .select({
      id: documentRevisions.id,
      title: documentRevisions.title,
      canonicalMarkdown: documentRevisions.canonicalMarkdown,
    })
    .from(documentRevisions)
    .where(
      and(
        eq(documentRevisions.documentId, application.document.id),
        eq(documentRevisions.id, application.proposal.baseRevisionId),
      ),
    )
    .limit(1);
  if (!baseRevision) {
    throw new McpToolError("provider document application base revision is unavailable");
  }
  const [receipt] = await tx
    .select()
    .from(integrationActionReceipts)
    .where(
      and(
        eq(integrationActionReceipts.projectIntegrationId, provider.projectBinding.id),
        eq(integrationActionReceipts.idempotencyKey, commandId),
      ),
    )
    .limit(1);
  const proposedTitle = canvasTitleText(application.proposal.title);
  const proposedBody = normalizeCanvasBody(application.proposal.canonicalMarkdown);
  const kindOnly =
    proposedTitle === canvasTitleText(baseRevision.title) &&
    proposedBody === normalizeCanvasBody(baseRevision.canonicalMarkdown);
  let confirmed: ProviderApplicationConfirmation | null = null;
  let baseObservationId = provider.observation.id;
  if (receipt) {
    if (
      kindOnly ||
      receipt.projectId !== application.document.projectId ||
      receipt.accountId !== application.proposal.accountId ||
      receipt.accountIntegrationId !== provider.integration.id ||
      receipt.projectIntegrationId !== provider.projectBinding.id ||
      receipt.integrationEntityId !== provider.entity.id ||
      receipt.documentBindingId !== provider.binding.id ||
      receipt.baseDocumentRevisionId !== application.proposal.baseRevisionId ||
      receipt.providerOperation !== "document_write" ||
      receipt.target !== provider.entity.externalId ||
      receipt.targetKind !== "external" ||
      receipt.providerScopeId !== provider.entity.providerScopeId ||
      receipt.actorKind !== "agent" ||
      receipt.authorizingAgentId !== authorAgentId ||
      receipt.actingTaskProjectId !== owner.projectId ||
      receipt.taskId !== proposalTaskId ||
      receipt.taskCycle !== owner.taskCycle ||
      receipt.agentExecutionGeneration !== provider.executionGeneration ||
      objectString(receipt.preparedPayload, "title") !== proposedTitle ||
      objectString(receipt.preparedPayload, "body") !== proposedBody ||
      receipt.baseObservationId === null
    ) {
      throw new McpToolError("provider document application receipt conflicts with the Result");
    }
    baseObservationId = receipt.baseObservationId;
    if (
      !(await observationMatchesBaseRevision(tx, {
        observationId: baseObservationId,
        bindingId: provider.binding.id,
        documentId: application.document.id,
        base: baseRevision,
      }))
    ) {
      throw new McpToolError("provider document application receipt base is unavailable");
    }
    if (receipt.state === "confirmed") {
      if (receipt.resultingObservationId === null) {
        throw new McpToolError("confirmed provider document receipt has no read-back");
      }
      const [readBack] = await tx
        .select({
          observationId: documentObservations.id,
          revisionId: documentRevisions.id,
          title: documentRevisions.title,
          body: documentRevisions.canonicalMarkdown,
        })
        .from(documentObservations)
        .innerJoin(
          documentRevisions,
          eq(documentRevisions.id, documentObservations.documentRevisionId),
        )
        .where(
          and(
            eq(documentObservations.id, receipt.resultingObservationId),
            eq(documentObservations.bindingId, provider.binding.id),
            eq(documentObservations.documentId, application.document.id),
          ),
        )
        .limit(1);
      const mergedTitle = objectString(receipt.mergePlan, "title");
      const mergedBody = objectString(receipt.mergePlan, "body");
      if (
        !readBack ||
        mergedTitle === null ||
        mergedBody === null ||
        canvasTitleText(readBack.title) !== canvasTitleText(mergedTitle) ||
        normalizeCanvasBody(readBack.body) !== normalizeCanvasBody(mergedBody)
      ) {
        throw new McpToolError("confirmed provider document read-back conflicts with the Result");
      }
      confirmed = {
        proposalId: application.proposal.id,
        documentId: application.document.id,
        revisionId: readBack.revisionId,
        observationId: readBack.observationId,
        receiptId: receipt.id,
        kindOnly: false,
      };
    }
  } else if (
    !(await observationMatchesBaseRevision(tx, {
      observationId: provider.observation.id,
      bindingId: provider.binding.id,
      documentId: application.document.id,
      base: baseRevision,
    }))
  ) {
    throw new McpToolError("provider document application base observation is unavailable");
  }
  return {
    application,
    projectId: application.document.projectId,
    taskProjectId: owner.projectId,
    taskCycle: owner.taskCycle,
    executionGeneration: provider.executionGeneration,
    actorAgentId: authorAgentId,
    actorTaskId: proposalTaskId,
    baseObservationId,
    commandId,
    kindOnly,
    confirmed,
    ...(resultDocumentEffect === undefined ? {} : { resultDocumentEffect }),
  };
}

export async function preflightProviderResultDocumentApplication(
  db: AppDb,
  input: { taskId: string; resultId: string; attemptId: string },
  options: Readonly<{
    repositoryMerge?: ResultRepositoryMergeSatisfaction;
    resultDocumentEffectLease?: ResultDocumentEffectLeaseRef;
    documentDestination?: ResultDocumentDestination;
    goalDocumentManifest?: readonly GoalDocumentManifestEntry[];
    goalDocumentActor?: GoalDocumentPublicationActor;
  }> = {},
): Promise<ProviderResultDocumentApplicationPlan> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await preflightProviderResultDocumentApplicationOnce(db, input, options);
    } catch (error) {
      if (!(error instanceof ProviderApplicationPrelockStaleError)) throw error;
      if (attempt >= PROVIDER_PRELOCK_ATTEMPTS) {
        throw new McpToolError("provider document application authority is unavailable");
      }
    }
  }
}

function preflightProviderResultDocumentApplicationOnce(
  db: AppDb,
  input: { taskId: string; resultId: string; attemptId: string },
  options: Readonly<{
    repositoryMerge?: ResultRepositoryMergeSatisfaction;
    resultDocumentEffectLease?: ResultDocumentEffectLeaseRef;
    documentDestination?: ResultDocumentDestination;
    goalDocumentManifest?: readonly GoalDocumentManifestEntry[];
    goalDocumentActor?: GoalDocumentPublicationActor;
  }>,
): Promise<ProviderResultDocumentApplicationPlan> {
  return db.transaction(async (tx) => {
    const destination = await resolveResultDocumentDestination(tx, input.taskId);
    assertResultDocumentDestination(options.documentDestination, destination);
    const prelocked =
      destination.kind === "goal_stage"
        ? new Map<string, LockedProviderSystemBindingTarget>()
        : await prelockProviderApplicationAuthorities(tx, input);
    if (options.repositoryMerge) await lockRepositoryMergeTask(tx, input.taskId);
    await tx.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, input.taskId)).for("share");
    const documentOwner = await prepareResultDocumentApplicationOwner(tx, input);
    assertResultDocumentDestination(destination, documentOwner.documentDestination);
    const owner = {
      projectId: documentOwner.owner.taskProjectId,
      taskCycle: documentOwner.owner.cycle,
    };
    if (options.repositoryMerge) {
      await assertResultRepositoryMergeSatisfactionForAttemptInTransaction(tx, {
        projectId: owner.projectId,
        ...input,
        satisfaction: options.repositoryMerge,
      });
    }
    const receiptOwnedIds =
      destination.kind === "goal_stage"
        ? new Set<string>()
        : await providerReceiptProposalIds(tx, input, {
            effectPayload: documentOwner.owner.effectPayload,
          });
    const applications: ProposalApplication[] = [];
    const candidates: ResultDocumentProposalCandidate[] = [];
    const preflight = await preflightResultDocumentProposalApplicationInTransaction(tx, input, {
      providerReceiptOwnedProposalIds: receiptOwnedIds,
      owner: documentOwner,
      collectCandidates: candidates,
      collectApplications: applications,
      forceHandoff: true,
      documentDestination: options.documentDestination,
      goalDocumentManifest: options.goalDocumentManifest,
      goalDocumentActor: options.goalDocumentActor,
    });
    if (preflight.kind !== "handoff_required") {
      throw new McpToolError("Result has no provider document application handoff");
    }
    if (
      preflight.handoff.repositoryMergeRequired &&
      preflight.handoff.proposalIds.length > 0 &&
      !options.repositoryMerge
    ) {
      throw new McpToolError(
        "repository-backed Result document application requires repository merge integration",
      );
    }
    if (!preflight.handoff.repositoryMergeRequired && options.repositoryMerge) {
      throw new McpToolError("repository merge satisfaction has no frozen repository item");
    }
    const providerIds = new Set(preflight.handoff.providerProposalIds);
    const proposalOrder = candidates.map((candidate) => candidate.proposalId);
    if (
      proposalOrder.length !== preflight.handoff.proposalIds.length ||
      proposalOrder.some((id, index) => id !== preflight.handoff.proposalIds[index])
    ) {
      throw new McpToolError("Result document application order changed");
    }
    // Check the complete discovered set before loading any target: a binding
    // can become live while preflight waits on an installation. Rediscovery
    // must precede all per-target authority locks, not depend on item order.
    for (const application of applications) {
      if (
        providerIds.has(application.proposal.id) &&
        (application.providerBindingId === null || !prelocked.has(application.providerBindingId))
      ) {
        throw new ProviderApplicationPrelockStaleError();
      }
    }
    const providerTargets: ProviderApplicationTarget[] = [];
    for (const application of applications) {
      if (providerIds.has(application.proposal.id)) {
        providerTargets.push(
          await loadProviderTarget(
            tx,
            owner,
            input.attemptId,
            application,
            prelocked,
            options.resultDocumentEffectLease,
          ),
        );
      }
    }
    if (providerTargets.length !== preflight.handoff.providerProposalIds.length) {
      throw new McpToolError("Result provider document application set changed");
    }
    return {
      handoff: preflight.handoff,
      projectId: owner.projectId,
      taskCycle: owner.taskCycle,
      proposals: applications,
      providerTargets,
    };
  });
}

/** Uncertain read-back is not evidence of a conflict and never opens proposal repair. */
class ResultDocumentOutcomeUnknownError extends Error {}
class ResultDocumentConfirmedConflictError extends McpToolError {
  constructor(
    message: string,
    /** The proposal whose provider write the provider refused. */
    readonly proposalId: string,
  ) {
    super(message);
  }
}

/**
 * Terminal effect authority covers a closed task's repository-satisfied or goal
 * publication. A post-merge repair replacement applies in its reopened cycle
 * under ordinary agent authority, for dispatch and receipt read-back alike.
 */
function usesTerminalDocumentEffectAuthority(
  payload: Pick<
    ResultProviderDocumentApplicationEffectPayload,
    "repositoryMerge" | "goalDocumentManifest"
  >,
  postmergeRepair: PostmergeResultDocumentRepairContext | null,
): boolean {
  return (
    (payload.repositoryMerge !== undefined || Boolean(payload.goalDocumentManifest?.length)) &&
    !postmergeRepair
  );
}

/**
 * Reconcile every frozen receipt before running memory application or
 * allocating a fresh provider step. Read-back uses the authority its dispatch
 * used: `terminalAuthority` is the effect's one choice for both.
 */
async function reconcileOutstandingResultDocumentReceipts(
  db: AppDb,
  effect: TaskEffectRow,
  payload: ResultProviderDocumentApplicationEffectPayload,
  options: { terminalAuthority: boolean; deletedParentReadback?: true },
): Promise<void> {
  let confirmedConflictProposalId: string | null = null;
  for (const proposalId of payload.providerProposalIds) {
    const entry = payload.goalDocumentManifest?.find(
      (candidate) => goalDocumentSelectedProposalId(candidate) === proposalId,
    );
    const commandId = resultDocumentApplicationActionId(payload.attemptId, proposalId, entry);
    const [receipt] = await db
      .select()
      .from(integrationActionReceipts)
      .where(
        and(
          eq(integrationActionReceipts.taskId, effect.taskId),
          eq(integrationActionReceipts.idempotencyKey, commandId),
        ),
      )
      .limit(1);
    if (!receipt || receipt.state === "confirmed") continue;
    // A recorded repair settles its conflicted proposals before the reopen,
    // which can still wait for task cleanup. The conflict was confirmed from
    // this receipt then, and its agent authority now refuses a non-pending
    // proposal, so reading it back again would fail every retry.
    const [proposal] = await db
      .select({ state: documentProposals.state })
      .from(documentProposals)
      .where(eq(documentProposals.id, proposalId))
      .limit(1);
    if (proposal?.state === "conflicted") continue;
    if (
      !receipt.authorizingAgentId ||
      !receipt.baseDocumentRevisionId ||
      !receipt.baseObservationId ||
      !receipt.documentBindingId ||
      !receipt.actingTaskProjectId ||
      receipt.taskCycle === null ||
      receipt.agentExecutionGeneration === null
    )
      throw new ResultDocumentOutcomeUnknownError("Document receipt identity needs manager repair");
    const [binding] = await db
      .select({ documentId: documentBindings.documentId })
      .from(documentBindings)
      .where(eq(documentBindings.id, receipt.documentBindingId));
    const title = objectString(receipt.preparedPayload, "title");
    const body = objectString(receipt.preparedPayload, "body");
    if (!binding?.documentId || title === null || body === null || !effect.leaseToken)
      throw new ResultDocumentOutcomeUnknownError("Document receipt payload needs manager repair");
    const outcome = await reconcileEditableSlackCanvasReceipt(db, {
      projectId: receipt.projectId,
      documentId: binding.documentId,
      baseRevisionId: receipt.baseDocumentRevisionId,
      baseObservationId: receipt.baseObservationId,
      commandId,
      proposed: { title, body },
      actor: {
        kind: "agent",
        agentId: receipt.authorizingAgentId,
        taskId: effect.taskId,
        taskProjectId: receipt.actingTaskProjectId,
        taskCycle: receipt.taskCycle,
        executionGeneration: receipt.agentExecutionGeneration,
        // A detached review can reconcile existing sends using only the child actor.
        // This read-back entry point cannot allocate or dispatch any provider write.
        parentAcceptance: options.deletedParentReadback
          ? undefined
          : payload.acceptance?.parentAcceptance,
        ...(!options.terminalAuthority
          ? {}
          : {
              resultDocumentEffect: {
                effectId: effect.id,
                leaseToken: effect.leaseToken,
                projectId: payload.projectId,
                taskId: payload.taskId,
                resultId: payload.resultId,
                attemptId: payload.attemptId,
                proposalId,
                documentId: binding.documentId,
                commandId,
                ...(entry ? { goalDocumentHeadId: entry.headId } : {}),
              },
            }),
      },
      excludedResultAttemptId: payload.attemptId,
    });
    if (outcome.kind === "ambiguous_conflict")
      throw new ResultDocumentOutcomeUnknownError("Provider document outcome is still unknown");
    if (outcome.kind === "conflict" || outcome.kind === "stale_version")
      confirmedConflictProposalId ??= proposalId;
  }
  // A confirmed conflict cannot classify a different receipt whose outcome is still unknown.
  if (confirmedConflictProposalId !== null)
    throw new ResultDocumentConfirmedConflictError(
      "Provider document base changed before Result application",
      confirmedConflictProposalId,
    );
}

type ProviderMutation = (
  db: AppDb,
  input: Parameters<typeof mutateEditableSlackCanvas>[1],
) => Promise<CanvasMutationOutcome>;

export async function executeProviderResultDocumentApplication(
  db: AppDb,
  input: {
    taskId: string;
    resultId: string;
    attemptId: string;
    repositoryMerge?: ResultRepositoryMergeSatisfaction;
    resultDocumentEffectLease?: ResultDocumentEffectLeaseRef;
    documentDestination?: ResultDocumentDestination;
    goalDocumentManifest?: readonly GoalDocumentManifestEntry[];
    goalDocumentActor?: GoalDocumentPublicationActor;
    acceptance?: { parentAcceptance?: CollabParentAcceptance };
  },
  deps: Readonly<{
    mutateProviderDocument?: ProviderMutation;
    execution?: { proof: ResultDocumentExecutionProof; effect: TaskEffectRow };
  }> = {},
): Promise<{
  kind: "provider_confirmed";
  plan: ProviderResultDocumentApplicationPlan;
  confirmations: ProviderApplicationConfirmation[];
}> {
  if (deps.execution) {
    const { effect, proof } = deps.execution;
    if (
      effect.taskId !== input.taskId ||
      effect.target !== input.attemptId ||
      (input.resultDocumentEffectLease &&
        (input.resultDocumentEffectLease.effectId !== effect.id ||
          input.resultDocumentEffectLease.leaseToken !== effect.leaseToken))
    )
      throw new ResultAcceptanceLeaseLostError();
    consumeResultDocumentExecutionProof(proof, effect, "documents");
  } else if (input.resultDocumentEffectLease) {
    const [effect] = await db
      .select()
      .from(taskEffects)
      .where(eq(taskEffects.id, input.resultDocumentEffectLease.effectId));
    if (!effect || effect.leaseToken !== input.resultDocumentEffectLease.leaseToken)
      throw new ResultAcceptanceLeaseLostError();
    const proof = await beginResultDocumentExecution(db, effect);
    if (proof && "outcome" in proof) throw new ResultAcceptanceLeaseLostError();
    if (proof) consumeResultDocumentExecutionProof(proof, effect, "documents");
  }
  const plan = await preflightProviderResultDocumentApplication(db, input, {
    repositoryMerge: input.repositoryMerge,
    resultDocumentEffectLease: input.resultDocumentEffectLease,
    documentDestination: input.documentDestination,
    goalDocumentManifest: input.goalDocumentManifest,
    goalDocumentActor: input.goalDocumentActor,
  });
  const confirmations: ProviderApplicationConfirmation[] = [];
  const mutate =
    deps.mutateProviderDocument ??
    ((database, mutationInput) => mutateEditableSlackCanvas(database, mutationInput));
  for (const target of plan.providerTargets) {
    if (target.confirmed) {
      confirmations.push(target.confirmed);
      continue;
    }
    if (target.kindOnly) {
      confirmations.push({
        proposalId: target.application.proposal.id,
        documentId: target.application.document.id,
        revisionId: target.application.proposal.baseRevisionId ?? "",
        observationId: target.baseObservationId,
        receiptId: null,
        kindOnly: true,
      });
      continue;
    }
    const proposal = target.application.proposal;
    if (proposal.baseRevisionId === null) {
      throw new McpToolError("provider document creation is not supported by Result application");
    }
    const outcome = await mutate(db, {
      projectId: target.projectId,
      documentId: target.application.document.id,
      baseRevisionId: proposal.baseRevisionId,
      baseObservationId: target.baseObservationId,
      commandId: target.commandId,
      expectedDocumentVersion: target.application.document.version ?? undefined,
      mergeOwnPullImport: true,
      rationale: target.application.goalAttribution
        ? formatGoalDocumentPublicationAttribution({
            ...target.application.goalAttribution,
            rationale: proposal.rationale,
          })
        : proposal.rationale,
      proposed: { title: proposal.title, body: proposal.canonicalMarkdown },
      actor: {
        kind: "agent",
        agentId: target.actorAgentId,
        taskId: target.actorTaskId,
        taskProjectId: target.taskProjectId,
        taskCycle: target.taskCycle,
        executionGeneration: target.executionGeneration,
        parentAcceptance: input.acceptance?.parentAcceptance,
        ...(target.resultDocumentEffect === undefined
          ? {}
          : { resultDocumentEffect: target.resultDocumentEffect }),
      },
      excludedResultAttemptId: input.attemptId,
    });
    if (outcome.kind !== "saved") {
      if (outcome.kind === "ambiguous_conflict")
        throw new ResultDocumentOutcomeUnknownError("Provider document outcome is still unknown");
      if (target.application.goalDocumentEntry) {
        const [current] = await db
          .select({ revisionId: documents.currentRevisionId })
          .from(documents)
          .where(eq(documents.id, target.application.document.id))
          .limit(1);
        throw new GoalDocumentPublicationConflictError({
          taskId: input.taskId,
          resultId: input.resultId,
          attemptId: input.attemptId,
          entry: target.application.goalDocumentEntry,
          currentRevisionId: current?.revisionId ?? null,
        });
      }
      throw new ResultDocumentConfirmedConflictError(
        outcome.kind === "stale_version"
          ? "provider document base changed before Result application"
          : "provider document application requires conflict repair",
        proposal.id,
      );
    }
    confirmations.push({
      proposalId: proposal.id,
      documentId: target.application.document.id,
      revisionId: outcome.revisionId,
      observationId: outcome.observationId,
      receiptId: null,
      kindOnly: false,
    });
  }
  const confirmedPlan = await preflightProviderResultDocumentApplication(db, input, {
    repositoryMerge: input.repositoryMerge,
    resultDocumentEffectLease: input.resultDocumentEffectLease,
    documentDestination: input.documentDestination,
    goalDocumentManifest: input.goalDocumentManifest,
    goalDocumentActor: input.goalDocumentActor,
  });
  const confirmedByProposal = new Map(
    confirmations.map((confirmation) => [confirmation.proposalId, confirmation]),
  );
  const durableConfirmations = confirmedPlan.providerTargets.map((target) => {
    if (target.confirmed) return target.confirmed;
    const local = confirmedByProposal.get(target.application.proposal.id);
    if (target.kindOnly && local?.kindOnly) return local;
    throw new McpToolError("provider document confirmation is unavailable after dispatch");
  });
  return { kind: "provider_confirmed", plan: confirmedPlan, confirmations: durableConfirmations };
}

async function recordPostmergeGoalDocumentRepairInTransaction(
  tx: Tx,
  error: GoalDocumentPublicationConflictError,
  mergeCommitSha: string,
): Promise<void> {
  const refs = await describeGoalDocumentPublicationRepair(tx, error);
  const { conflict } = error;
  if (!refs || !conflict.currentRevisionId) throw error;
  await recordResultDocumentRepairOpened(tx, {
    taskId: conflict.taskId,
    resultId: conflict.resultId,
    attemptId: conflict.attemptId,
    proposalRef: refs.headProposalRef,
    reason: refs.feedback,
    repairKind: "post_merge",
    confirmedProposalIds: [],
    unresolvedProposalIds: [],
    mergeCommitSha,
    goalDocumentRepair: {
      goalTaskId: conflict.taskId,
      headId: conflict.entry.headId,
      documentId: conflict.entry.documentId,
      headProposalId: conflict.entry.proposalId,
      headGeneration: conflict.entry.generation,
      currentRevisionId: conflict.currentRevisionId,
      currentRevisionRef: refs.currentRevisionRef,
      headProposalRef: refs.headProposalRef,
    },
  });
}

export async function prepareProviderResultDocumentApplicationInTransaction(
  tx: Tx,
  input: {
    projectId: string;
    taskId: string;
    resultId: string;
    attemptId: string;
    eventSource: "user" | "agent" | "system";
    eventAgentId: number | null;
    serverCompletion?: Omit<
      import("./review").ServerOwnedCompletionContinuation,
      "resultId" | "attemptId"
    > & { reviewId: string; requestHash: string };
    acceptance?: AcceptResultAttemptInput;
    acceptanceRequestHash?: string;
    repositoryMerge?: ResultRepositoryMergeSatisfaction;
    /** Recovery only: preserve a stale merged Result and ask for a fresh goal Result. */
    goalDocumentResubmission?: true;
  },
  taskLocks?: import("@/server/task-state/entity-mutation").TaskEntityMutationTaskLocks,
): Promise<TaskEffectRow> {
  if (input.acceptance?.parentAcceptance) {
    await prelockCollabParentReview(
      tx,
      { ...input, parentAcceptance: input.acceptance.parentAcceptance },
      "accept",
    );
    await authorizeCollabParentCommand(tx, input.taskId, input.acceptance.parentAcceptance);
  }
  if (!taskLocks?.holds(tx, input.taskId)) await lockDocumentApplicationTask(tx, input.taskId);
  const ownership = await loadDocumentApplicationOwnership(tx, input.taskId, input.attemptId);
  const applicationOwner = ownership.owner;
  if (applicationOwner) {
    const frozen = effectPayloadSchema.safeParse(applicationOwner.payload);
    if (
      frozen.success &&
      ((input.acceptance &&
        frozen.data.acceptance?.commandId === input.acceptance.commandId &&
        frozen.data.acceptanceRequestHash === input.acceptanceRequestHash) ||
        (input.serverCompletion &&
          frozen.data.serverCompletion?.reviewId === input.serverCompletion.reviewId) ||
        (!input.acceptance &&
          !input.serverCompletion &&
          input.repositoryMerge &&
          JSON.stringify(frozen.data.repositoryMerge) === JSON.stringify(input.repositoryMerge)))
    )
      return applicationOwner;
    throw new McpToolError("Another document application generation owns this Result attempt");
  }
  const generation = ownership.nextGeneration;
  let preflight: ResultDocumentApplicationPreflight;
  const goalConflicts: GoalDocumentPublicationConflictError[] = [];
  if (input.goalDocumentResubmission) {
    if (!input.repositoryMerge || input.acceptance || input.serverCompletion)
      throw new McpToolError("goal document resubmission requires its matched merge");
    const [owner] = await tx
      .select({ cycle: taskStates.cycle, attemptCycle: resultAttempts.cycle })
      .from(tasks)
      .innerJoin(taskStates, eq(taskStates.taskId, tasks.id))
      .innerJoin(resultAttempts, eq(resultAttempts.taskId, tasks.id))
      .where(
        and(
          eq(tasks.id, input.taskId),
          eq(tasks.projectId, input.projectId),
          eq(tasks.kind, "goal"),
          eq(taskStates.phase, "closed"),
          eq(taskStates.outcome, "success"),
          eq(resultAttempts.id, input.attemptId),
          eq(resultAttempts.resultId, input.resultId),
        ),
      )
      .limit(1);
    if (!owner || owner.cycle !== owner.attemptCycle)
      throw new McpToolError("goal document repair cycle changed");
    // The owning goal task is held; staging cannot advance this snapshot.
    const heads = await tx
      .select()
      .from(goalDocumentHeads)
      .where(
        and(eq(goalDocumentHeads.goalTaskId, input.taskId), eq(goalDocumentHeads.state, "pending")),
      )
      .orderBy(goalDocumentHeads.documentId);
    const first = heads[0];
    if (!first) throw new McpToolError("goal document repair has no pending heads");
    const [source] = await tx
      .select({
        slug: projects.slug,
        seq: documents.seq,
        number: documentProposals.number,
        version: documentRevisions.version,
      })
      .from(documentProposals)
      .innerJoin(documents, eq(documents.id, documentProposals.documentId))
      .innerJoin(projects, eq(projects.id, documents.projectId))
      .leftJoin(documentRevisions, eq(documentRevisions.id, documentProposals.baseRevisionId))
      .where(eq(documentProposals.id, first.proposalId))
      .limit(1);
    if (!source) throw new McpToolError("goal document repair source is missing");
    await recordResultDocumentRepairOpened(tx, {
      applicationGeneration: generation,
      taskId: input.taskId,
      resultId: input.resultId,
      attemptId: input.attemptId,
      proposalRef: formatDocumentProposalRef(
        source.slug,
        source.seq,
        source.number,
        source.version,
      ),
      reason: resultDocumentPostmergeMessage(input.repositoryMerge.mergeCommitSha),
      repairKind: "post_merge",
      confirmedProposalIds: [],
      unresolvedProposalIds: [],
      mergeCommitSha: input.repositoryMerge.mergeCommitSha,
      goalDocumentResubmission: true,
    });
    preflight = {
      kind: "handoff_required",
      handoff: {
        kind: "leased_result_document_apply",
        taskId: input.taskId,
        resultId: input.resultId,
        attemptId: input.attemptId,
        documentDestination: { kind: "global" },
        proposalIds: [],
        providerProposalIds: [],
        repositoryMergeRequired: true,
        goalDocumentManifest: heads.map((head) => ({
          goalTaskId: input.taskId,
          headId: head.id,
          documentId: head.documentId,
          proposalId: head.proposalId,
          generation: head.generation,
        })),
      },
    };
  } else {
    try {
      preflight = await preflightResultDocumentProposalApplicationInTransaction(tx, input, {
        forceHandoff: true,
        ...(input.repositoryMerge && !input.acceptance
          ? { collectGoalPublicationConflicts: goalConflicts }
          : {}),
        acceptingUserId:
          input.acceptance?.actor.kind === "user"
            ? input.acceptance.actor.id
            : (input.serverCompletion?.actorUserId ??
              input.repositoryMerge?.memberMerge?.actorUserId ??
              null),
      });
    } catch (error) {
      if (
        !input.repositoryMerge ||
        !(error instanceof ResultDocumentProposalConflictError) ||
        error.conflict.goalTaskId
      ) {
        throw error;
      }
      const proposalItems = await collectResultDocumentProposalCandidates(tx, input.attemptId);
      const proposalIds = proposalItems.map((item) => item.proposalId);
      if (proposalIds.length === 0) {
        throw new McpToolError(
          "Result document application ownership changed after repository merge",
        );
      }
      const documentIds = proposalItems.map((item) => item.documentId);
      const providerDocuments = await tx
        .select({ documentId: documentBindings.documentId })
        .from(documentBindings)
        .where(
          and(
            inArray(documentBindings.documentId, documentIds),
            eq(documentBindings.state, "live"),
          ),
        );
      const providerDocumentIds = new Set(providerDocuments.map((binding) => binding.documentId));
      preflight = {
        kind: "handoff_required",
        handoff: {
          kind: "leased_result_document_apply",
          taskId: input.taskId,
          resultId: input.resultId,
          attemptId: input.attemptId,
          proposalIds,
          providerProposalIds: proposalItems.flatMap((item) =>
            item.proposalId && item.documentId && providerDocumentIds.has(item.documentId)
              ? [item.proposalId]
              : [],
          ),
          repositoryMergeRequired: true,
        },
      };
      await recordResultDocumentRepairOpened(tx, {
        applicationGeneration: generation,
        taskId: input.taskId,
        resultId: input.resultId,
        attemptId: input.attemptId,
        proposalRef: error.conflict.proposalRef,
        reason: error.message,
        repairKind: "post_merge",
        confirmedProposalIds: [],
        unresolvedProposalIds: proposalIds,
        mergeCommitSha: input.repositoryMerge.mergeCommitSha,
      });
    }
  }
  if (input.repositoryMerge && goalConflicts[0]) {
    await recordPostmergeGoalDocumentRepairInTransaction(
      tx,
      goalConflicts[0],
      input.repositoryMerge.mergeCommitSha,
    );
  }
  if (preflight.kind !== "handoff_required") {
    throw new McpToolError("Result has no provider document application handoff");
  }
  if (
    preflight.handoff.repositoryMergeRequired &&
    preflight.handoff.proposalIds.length > 0 &&
    !input.repositoryMerge
  ) {
    throw new McpToolError(
      "repository-backed Result document application requires repository merge integration",
    );
  }
  if (!preflight.handoff.repositoryMergeRequired && input.repositoryMerge) {
    throw new McpToolError("repository merge satisfaction has no frozen repository item");
  }
  const coordinates = and(
    eq(resultAttempts.id, input.attemptId),
    eq(resultAttempts.taskId, input.taskId),
    eq(resultAttempts.resultId, input.resultId),
  );
  const scope = { cycle: resultAttempts.cycle, projectId: resultAttempts.projectId };
  const repairItem = input.repositoryMerge?.memberMerge
    ? primaryRepositoryRepairReceipt(tx, input.attemptId).as("member_repair_item")
    : undefined;
  const [owner]: { cycle: number; projectId: string; receipt?: JsonValue | null }[] = repairItem
    ? await tx
        .select({ ...scope, receipt: repairItem.receipt })
        .from(resultAttempts)
        .leftJoinLateral(repairItem, sql`true`)
        .where(coordinates)
        .limit(1)
    : await tx.select(scope).from(resultAttempts).where(coordinates).limit(1);
  if (!owner || owner.projectId !== input.projectId)
    throw new McpToolError("Result attempt is stale");
  if (input.repositoryMerge) {
    await assertResultRepositoryMergeSatisfactionForAttemptInTransaction(
      tx,
      {
        projectId: input.projectId,
        taskId: input.taskId,
        resultId: input.resultId,
        attemptId: input.attemptId,
        satisfaction: input.repositoryMerge,
      },
      repairItem ? { receipt: owner.receipt } : undefined,
    );
  }
  const started = await insertTaskEventRowIfAbsent(tx, {
    taskId: input.taskId,
    agentId: input.eventAgentId,
    eventType: "ResultDocumentApplicationStarted",
    source: input.eventSource,
    dedupeKey: `result-document-application:${input.attemptId}:started`,
    payload: {
      type: "ResultDocumentApplicationStarted",
      resultId: input.resultId,
      attemptId: input.attemptId,
    },
  });
  let startedEventId = started.inserted ? started.row.id : null;
  if (startedEventId === null) {
    const [existing] = await tx
      .select({ id: events.id, payload: events.payload, eventType: events.eventType })
      .from(events)
      .where(
        and(
          eq(events.taskId, input.taskId),
          eq(events.dedupeKey, `result-document-application:${input.attemptId}:started`),
        ),
      )
      .limit(1);
    if (
      existing?.eventType !== "ResultDocumentApplicationStarted" ||
      existing.payload.type !== "ResultDocumentApplicationStarted" ||
      existing.payload.resultId !== input.resultId ||
      existing.payload.attemptId !== input.attemptId
    ) {
      throw new McpToolError("Result document application start event conflicts");
    }
    startedEventId = existing.id;
  }
  const payload: ResultProviderDocumentApplicationEffectPayload = {
    projectId: input.projectId,
    taskId: input.taskId,
    resultId: input.resultId,
    attemptId: input.attemptId,
    documentDestination: preflight.handoff.documentDestination ?? { kind: "global" },
    ...(preflight.handoff.goalDocumentManifest
      ? { goalDocumentManifest: preflight.handoff.goalDocumentManifest }
      : {}),
    ...(preflight.handoff.goalDocumentActor
      ? { goalDocumentActor: preflight.handoff.goalDocumentActor }
      : {}),
    proposalIds: preflight.handoff.proposalIds,
    providerProposalIds: preflight.handoff.providerProposalIds,
    repositoryMergeRequired: preflight.handoff.repositoryMergeRequired,
    startedEventId,
    memory: await freezeResultMemoryApplication(tx, input.taskId),
    ...(input.serverCompletion
      ? {
          serverCompletion: {
            reviewId: input.serverCompletion.reviewId,
            requestHash: input.serverCompletion.requestHash,
            taskId: input.serverCompletion.taskId,
            projectId: input.serverCompletion.projectId,
            actorUserId: input.serverCompletion.actorUserId,
            commandId: input.serverCompletion.commandId,
            expectedRevision: input.serverCompletion.expectedRevision,
            expectedCycle: input.serverCompletion.expectedCycle,
          },
        }
      : {}),
    ...(input.repositoryMerge === undefined
      ? {}
      : {
          repositoryMerge: input.repositoryMerge,
        }),
    ...(input.acceptance === undefined
      ? {}
      : {
          acceptance: serializeResultAcceptance(input.acceptance),
          ...(input.acceptanceRequestHash === undefined
            ? {}
            : { acceptanceRequestHash: input.acceptanceRequestHash }),
        }),
  };
  const [effect] = await armOriginKeyEffects(
    tx,
    {
      taskId: input.taskId,
      originKey: stableTaskEffectOriginKey(
        input.goalDocumentResubmission ? "goal_document_resubmission" : "result_document_apply",
        `${input.attemptId}:${String(generation)}`,
      ),
      originCycle: owner.cycle,
    },
    preallocateEffectIntents([
      {
        kind: "result_document_apply",
        target: input.attemptId,
        payload,
      },
    ]),
  );
  if (!effect) throw new McpToolError("Result document application effect was not armed");
  const reviewSelector = input.serverCompletion
    ? eq(resultReviews.id, input.serverCompletion.reviewId)
    : input.acceptanceRequestHash
      ? eq(resultReviews.requestHash, input.acceptanceRequestHash)
      : undefined;
  const [review] = reviewSelector
    ? await tx
        .select({ id: resultReviews.id })
        .from(resultReviews)
        .where(
          and(
            eq(resultReviews.taskId, input.taskId),
            eq(resultReviews.attemptId, input.attemptId),
            reviewSelector,
            eq(resultReviews.state, "pending"),
          ),
        )
        .limit(1)
    : [];
  await tx
    .update(taskEffects)
    .set({
      resultDocumentGeneration: generation,
      resultDocumentExecutionState: "not_started",
      resultDocumentReviewId: review?.id ?? null,
    })
    .where(eq(taskEffects.id, effect.id));
  await bumpResultCards(tx, input.attemptId);
  return {
    ...effect,
    resultDocumentGeneration: generation,
    resultDocumentExecutionState: "not_started",
    resultDocumentReviewId: review?.id ?? null,
  };
}

/**
 * Complete the document side of an already-proven repository merge. The
 * provider review remains the merge authority; this function only admits the
 * exact frozen proposal set and advances its Result projection after every
 * proposal commits.
 */
export async function finalizeRepositorySatisfiedResultDocumentApplicationInTransaction(
  tx: Tx,
  input: {
    projectId: string;
    taskId: string;
    resultId: string;
    attemptId: string;
    satisfaction: ResultRepositoryMergeSatisfaction;
    confirmations: readonly ResultDocumentProviderConfirmation[];
    goalDocumentManifest?: readonly GoalDocumentManifestEntry[];
    goalDocumentActor?: GoalDocumentPublicationActor;
  },
): Promise<void> {
  const authority = await assertResultRepositoryMergeSatisfactionForAttemptInTransaction(tx, input);
  if (await hasUnsettledHeads(tx, input.taskId))
    throw new McpToolError("Result memories are not settled");
  const applied = await applyResultDocumentProposalsInTransaction(
    tx,
    {
      taskId: input.taskId,
      resultId: input.resultId,
      attemptId: input.attemptId,
      decidedByUserId: authority.decidedByUserId,
      eventSource: authority.decidedByUserId === null ? "system" : "user",
      eventAgentId: null,
    },
    {
      providerConfirmations: input.confirmations,
      goalDocumentManifest: input.goalDocumentManifest,
      goalDocumentActor: input.goalDocumentActor,
      repositoryMergeSatisfied: true,
      moveToLibrary: await isSlackTask(tx, input.taskId),
    },
  );
  if (applied.kind !== "applied") {
    throw new McpToolError("repository-satisfied document application did not finish");
  }
  // The matched member command's frozen choice, re-read under its row lock by
  // the satisfaction check, so a crash between settle and apply keeps it.
  if (authority.documentPublication) {
    await getResultDocumentPublicationProvider(authority.documentPublication.provider).armApplied(
      tx,
      {
        taskId: input.taskId,
        attemptId: input.attemptId,
        publication: authority.documentPublication,
        revisions: applied.revisions.map((revision) => ({
          documentId: revision.documentId,
          documentProjectId: revision.projectId,
          revisionId: revision.revisionId,
        })),
      },
    );
  }
  await settleProviderConversationCheckpoint(tx, {
    taskId: input.taskId,
    resultId: input.resultId,
    attemptId: input.attemptId,
    reviewId: input.satisfaction.reviewId,
    receipt: authority.receipt,
  });
  // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- the leased effect and exact merge receipt are the Result owner.
  const acceptedAttempts = await tx
    .update(resultAttempts)
    .set({ state: "accepted", updatedAt: new Date() })
    .where(and(eq(resultAttempts.id, input.attemptId), eq(resultAttempts.state, "submitted")))
    .returning({ id: resultAttempts.id });
  if (acceptedAttempts.length > 0) await bumpResultCards(tx, input.attemptId);
  // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- the leased effect and exact merge receipt are the Result owner.
  const acceptedResults = await tx
    .update(taskResults)
    .set({
      state: "accepted",
      acceptanceCause: "provider_merge",
      acceptanceActorKind: null,
      acceptanceActorId: null,
      acceptedAt: new Date(),
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(taskResults.id, input.resultId),
        eq(taskResults.currentAttemptId, input.attemptId),
        eq(taskResults.state, "open"),
      ),
    )
    .returning({ id: taskResults.id });
  if (acceptedAttempts.length !== 1 || acceptedResults.length !== 1) {
    throw new McpToolError("repository-satisfied Result application lost its exact owner");
  }
  const memberMerge = input.satisfaction.memberMerge;
  if (memberMerge) {
    const committed = await tx
      .update(resultMemberMergeCommands)
      .set({
        state: "committed",
        reviewId: input.satisfaction.reviewId,
        acceptedHeadSha: input.satisfaction.terminalHeadSha,
        mergeSha: input.satisfaction.mergeCommitSha,
        committedAt: new Date(),
        claimToken: null,
        claimExpiresAt: null,
        providerCallDeadlineAt: null,
        lastErrorCode: null,
        lastErrorAt: null,
      })
      .where(
        and(
          eq(resultMemberMergeCommands.id, memberMerge.commandRowId),
          inArray(resultMemberMergeCommands.state, ["pending", "reconciling"]),
          eq(resultMemberMergeCommands.resultPublicationId, input.satisfaction.publicationId),
          eq(resultMemberMergeCommands.requestHash, memberMerge.requestHash),
        ),
      )
      .returning({ id: resultMemberMergeCommands.id });
    if (committed.length !== 1) {
      throw new McpToolError("member merge command lost document application ownership");
    }
    await completeWaitingMemberMergeEffect(tx, {
      taskId: input.taskId,
      commandRowId: memberMerge.commandRowId,
    });
    await appendUserResultDecision(tx, input.taskId, {
      userId: memberMerge.actorUserId,
      commandId: memberMerge.commandId,
      resultId: input.resultId,
      attemptId: input.attemptId,
      decision: "merged",
    });
  }
}

export async function transitionRecordedResultDocumentRepair(
  db: AppDb,
  effect: TaskEffectRow,
  payload: ResultProviderDocumentApplicationEffectPayload,
): Promise<
  | { outcome: "settled" }
  | { outcome: "lost_lease" }
  | { outcome: "retryable"; error: string }
  | { outcome: "retry_scheduled" }
  | null
> {
  if (!effect.leaseToken) return { outcome: "lost_lease" };
  const repair = await loadRecordedResultDocumentRepair(db, {
    taskId: payload.taskId,
    attemptId: payload.attemptId,
    applicationEffectId: effect.id,
    applicationGeneration: effect.resultDocumentGeneration ?? 0,
  });
  if (!repair) return null;
  if (
    repair.payload.resultId !== payload.resultId ||
    repair.payload.mergeCommitSha !== (payload.repositoryMerge?.mergeCommitSha ?? null)
  ) {
    return { outcome: "retryable", error: "Result document repair owner conflicts" };
  }
  const leaseToken = effect.leaseToken;
  // A post-merge repair replacement is accepted in the open cycle its repair
  // reopened, so its document repair requests changes there instead of
  // reopening the closed merge cycle.
  const replacementMergeSha =
    repair.payload.repairKind === "post_merge" &&
    repair.payload.memoryHeads === undefined &&
    (await loadPostmergeResultDocumentRepairForAttempt(db, {
      taskId: payload.taskId,
      attemptId: payload.attemptId,
    })) !== null
      ? repair.payload.mergeCommitSha
      : null;
  if (repair.payload.repairKind === "partial_provider" || replacementMergeSha !== null) {
    const prepared = await db.transaction(async (tx) => {
      const lease = await lockActiveEffectLeaseForCommit(tx, { id: effect.id, leaseToken });
      if (lease.outcome !== "applied") return false;
      await settleRecordedRepairProposalsInTransaction(tx, repair);
      return true;
    });
    if (!prepared) return { outcome: "lost_lease" };
    const proposalRef = parseDocumentTaskRefSource(repair.payload.proposalRef);
    const feedback =
      repair.payload.confirmedProposalIds.length > 0
        ? RESULT_DOCUMENT_PARTIAL_PROVIDER_MESSAGE
        : replacementMergeSha !== null
          ? resultDocumentPostmergeMessage(replacementMergeSha)
          : proposalRef?.kind === "documentProposal"
            ? RESULT_DOCUMENT_BASE_CONFLICT_MESSAGE(
                formatDocumentRef(proposalRef.projectSlug, proposalRef.documentSequence),
              )
            : repair.payload.reason;

    await requestResultChangesAs(
      db,
      {
        taskId: payload.taskId,
        resultId: payload.resultId,
        attemptId: payload.attemptId,
        actor: { kind: "system", ingress: "git_webhook" },
        feedback,
        commandId: `result-document-repair:${repair.eventId}`,
      },
      {
        mergeFailureReason:
          "Merge not attempted: approved documents need repair before they can be applied",
        repairOwner: {
          effectKind: "result_document_apply",
          effectId: effect.id,
          leaseToken,
          reason: "document_repair",
        },
      },
    );
    const completed = await settleEffectOwnerMutation(db, effect, async (tx) => {
      const completed = await completeEffect(tx, { id: effect.id, leaseToken });
      if (completed.outcome === "applied")
        await armMemoryRetentionAfterPinRelease(tx, payload.taskId);
      return completed;
    });
    return { outcome: completed.outcome === "applied" ? "settled" : "lost_lease" };
  }

  const satisfaction = payload.repositoryMerge;
  if (!satisfaction) {
    return { outcome: "retryable", error: "post-merge document repair lost merge satisfaction" };
  }
  const prepared = await db.transaction(async (tx) => {
    await lockNormalTaskCreation(tx, payload.projectId);
    await lockRepositoryMergeTask(tx, payload.taskId);
    if (repair.payload.goalDocumentResubmission) {
      const [state] = await tx
        .select({ cycle: taskStates.cycle, phase: taskStates.phase })
        .from(taskStates)
        .where(eq(taskStates.taskId, payload.taskId));
      if (state?.cycle !== effect.originCycle || state.phase !== "closed")
        return "lost_lease" as const;
    }
    const lease = await lockActiveEffectLeaseForCommit(tx, { id: effect.id, leaseToken });
    if (lease.outcome !== "applied") return "lost_lease" as const;
    await assertResultRepositoryMergeSatisfactionInTransaction(tx, {
      projectId: payload.projectId,
      taskId: payload.taskId,
      resultId: payload.resultId,
      attemptId: payload.attemptId,
      satisfaction,
    });
    await settleRecordedRepairProposalsInTransaction(tx, repair);
    const gate = repair.payload.memoryHeads
      ? await postmergeMemoryRepairGate(
          tx,
          repair.payload.memoryHeads,
          payload.managerResolvedMemoryHeads,
        )
      : { blocked: false, unresolved: [], managerContinuation: false };
    if (gate.blocked) {
      await handOffRestrictedMemoryRepair(tx, payload.taskId);
      await rearmEffect(tx, effect.id, {
        availableAt: dbNowPlus(sql`interval '30 seconds'`),
        predicate: eq(taskEffects.leaseToken, leaseToken),
        changes: {
          lastError: MANAGER_MEMORY_REPAIR_REQUIRED,
          attemptState: null,
          ...effectRetryReset,
        },
      });
      return "manager_wait" as const;
    }
    return gate;
  });
  if (prepared === "lost_lease") return { outcome: "lost_lease" };
  if (prepared === "manager_wait") return { outcome: "retry_scheduled" };
  const coordinator = await getCoordinatorAgentForTask(db, payload.taskId);
  if (!coordinator) {
    return { outcome: "retryable", error: "post-merge document repair coordinator is missing" };
  }
  const [task] = await db.select().from(tasks).where(eq(tasks.id, payload.taskId)).limit(1);
  const carriesDocuments =
    task !== undefined &&
    payload.proposalIds.length > 0 &&
    (await postmergeRepairCarriesDocuments(db, task, repair.payload));
  const repairMessage = prepared.managerContinuation
    ? POSTMERGE_MEMORY_REPAIR_CONTINUE_MESSAGE
    : payload.managerResolvedMemoryHeads?.length
      ? formatRestrictedMemoryRepairRemainder(prepared.unresolved.map((head) => head.seq))
      : repair.payload.goalDocumentRepair
        ? formatGoalDocumentPublicationRepair(repair.payload.goalDocumentRepair)
        : (repair.payload.memoryMessage ??
          resultDocumentPostmergeMessage(satisfaction.mergeCommitSha));
  const message = carriesDocuments
    ? `${repairMessage}\n\n${POSTMERGE_REPAIR_DOCUMENT_CARRY_NOTE}`
    : repairMessage;
  const reopened = await reopenCompletedTaskForAgent(db, payload.taskId, coordinator, {
    userId: "result-document-repair",
    source: "system",
    recordedResultDocumentRepair: {
      eventId: repair.eventId,
      resultId: payload.resultId,
      attemptId: payload.attemptId,
      effectId: effect.id,
      leaseToken,
    },
    atomicInput: {
      commit: async (tx, owner) => {
        const active = await lockActiveEffectLeaseForCommit(tx, { id: effect.id, leaseToken });
        if (active.outcome !== "applied") throw new LeaseLostError();
        if (repair.payload.goalDocumentResubmission) {
          const [state] = await tx
            .select({ cycle: taskStates.cycle })
            .from(taskStates)
            .where(eq(taskStates.taskId, payload.taskId));
          // TaskReopened's domain callback precedes the new cycle projection.
          if (state?.cycle !== effect.originCycle)
            throw new McpToolError("goal document repair cycle changed");
        }
        if (
          repair.payload.memoryHeads &&
          (
            await postmergeMemoryRepairGate(
              tx,
              repair.payload.memoryHeads,
              payload.managerResolvedMemoryHeads,
            )
          ).blocked
        )
          throw new McpToolError(MANAGER_MEMORY_REPAIR_REQUIRED);
        await assertResultRepositoryMergeSatisfactionInTransaction(tx, {
          projectId: payload.projectId,
          taskId: payload.taskId,
          resultId: payload.resultId,
          attemptId: payload.attemptId,
          satisfaction,
        });
        await settleRecordedRepairProposalsInTransaction(tx, repair);
        let goalRepairFeedback: string | undefined;
        if (repair.payload.goalDocumentRepair) {
          const record = repair.payload.goalDocumentRepair;
          const [current] = await tx
            .select({ revisionId: documents.currentRevisionId })
            .from(documents)
            .where(eq(documents.id, record.documentId))
            .limit(1);
          const conflict = new GoalDocumentPublicationConflictError({
            taskId: payload.taskId,
            resultId: payload.resultId,
            attemptId: payload.attemptId,
            entry: {
              goalTaskId: record.goalTaskId,
              headId: record.headId,
              documentId: record.documentId,
              proposalId: record.headProposalId,
              generation: record.headGeneration,
            },
            currentRevisionId: current?.revisionId ?? null,
          });
          const refs = await describeGoalDocumentPublicationRepair(tx, conflict);
          if (
            !refs ||
            !(await recordGoalDocumentPublicationRepairInTransaction(tx, conflict, refs))
          )
            throw conflict;
          goalRepairFeedback = refs.feedback;
        }
        if (!repair.payload.goalDocumentResubmission) {
          // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- the exact repair event and leased effect own the old attempt transition during TaskReopened.
          const changedAttempt = await tx
            .update(resultAttempts)
            .set({ state: "changes_requested", updatedAt: new Date() })
            .where(
              and(
                eq(resultAttempts.id, payload.attemptId),
                eq(resultAttempts.resultId, payload.resultId),
                eq(resultAttempts.state, "submitted"),
              ),
            )
            .returning({ id: resultAttempts.id });
          // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- the exact repair event and leased effect retire the old Result during TaskReopened.
          const changedResult = await tx
            .update(taskResults)
            .set({ state: "cancelled", updatedAt: new Date() })
            .where(
              and(
                eq(taskResults.id, payload.resultId),
                eq(taskResults.currentAttemptId, payload.attemptId),
                eq(taskResults.state, "open"),
              ),
            )
            .returning({ id: taskResults.id });
          if (changedAttempt.length !== 1 || changedResult.length !== 1) {
            throw new McpToolError("post-merge document repair lost its Result owner");
          }
        }
        if (satisfaction.memberMerge) {
          const committed = await tx
            .update(resultMemberMergeCommands)
            .set({
              state: "committed",
              reviewId: satisfaction.reviewId,
              acceptedHeadSha: satisfaction.terminalHeadSha,
              mergeSha: satisfaction.mergeCommitSha,
              committedAt: new Date(),
              claimToken: null,
              claimExpiresAt: null,
              providerCallDeadlineAt: null,
              lastErrorCode: null,
              lastErrorAt: null,
            })
            .where(
              and(
                eq(resultMemberMergeCommands.id, satisfaction.memberMerge.commandRowId),
                inArray(resultMemberMergeCommands.state, ["pending", "reconciling"]),
                eq(resultMemberMergeCommands.resultPublicationId, satisfaction.publicationId),
                eq(resultMemberMergeCommands.requestHash, satisfaction.memberMerge.requestHash),
              ),
            )
            .returning({ id: resultMemberMergeCommands.id });
          if (committed.length !== 1) {
            const [replayed] = await tx
              .select({
                state: resultMemberMergeCommands.state,
                reviewId: resultMemberMergeCommands.reviewId,
                acceptedHeadSha: resultMemberMergeCommands.acceptedHeadSha,
                mergeSha: resultMemberMergeCommands.mergeSha,
              })
              .from(resultMemberMergeCommands)
              .where(
                and(
                  eq(resultMemberMergeCommands.id, satisfaction.memberMerge.commandRowId),
                  eq(resultMemberMergeCommands.resultPublicationId, satisfaction.publicationId),
                  eq(resultMemberMergeCommands.requestHash, satisfaction.memberMerge.requestHash),
                ),
              )
              .limit(1);
            if (
              replayed?.state !== "committed" ||
              replayed.reviewId !== satisfaction.reviewId ||
              replayed.acceptedHeadSha?.toLowerCase() !==
                satisfaction.terminalHeadSha.toLowerCase() ||
              replayed.mergeSha?.toLowerCase() !== satisfaction.mergeCommitSha.toLowerCase()
            ) {
              throw new McpToolError("member merge command lost document repair ownership");
            }
          }
          await completeWaitingMemberMergeEffect(tx, {
            taskId: payload.taskId,
            commandRowId: satisfaction.memberMerge.commandRowId,
          });
          await appendUserResultDecision(tx, payload.taskId, {
            userId: satisfaction.memberMerge.actorUserId,
            commandId: satisfaction.memberMerge.commandId,
            resultId: payload.resultId,
            attemptId: payload.attemptId,
            decision: "merged",
          });
        }
        const frozen = await owner.freezeInput(
          repair.payload.memoryHeads
            ? formatFollowupHeader({
                memoryRepair: true,
                newBranch: owner.branchName,
                userText: message,
              })
            : (goalRepairFeedback ?? message),
        );
        const queued = await insertPendingAgentInput(
          tx,
          {
            id: `result-document-repair:${repair.eventId}:input`,
            taskId: payload.taskId,
            targetAgentId: owner.agent.id,
            payload: frozen.payload,
            documentManifest: frozen.documentManifest,
            kind: "document_repair_notice",
            refId: repair.eventId,
            triggeringEventId: repair.eventId,
            notificationId: `result-document-repair:${repair.eventId}`,
          },
          { emit: { kind: "document_repair_notice" } },
        );
        owner.emitted.add(queued.event);
        if (prepared.unresolved.length)
          await armMemoryConflictMaterialize(tx, {
            taskId: payload.taskId,
            pendingInputId: `result-document-repair:${repair.eventId}:input`,
            recipientAgentId: owner.agent.id,
            heads: prepared.unresolved,
          });
        if (
          (await lockActiveEffectLeaseForCommit(tx, { id: effect.id, leaseToken })).outcome !==
          "applied"
        )
          throw new LeaseLostError();
        const completed = await completeEffect(tx, { id: effect.id, leaseToken });
        if (completed.outcome === "applied")
          await armMemoryRetentionAfterPinRelease(tx, payload.taskId);
        if (completed.outcome !== "applied") throw new LeaseLostError();
        await bumpResultCards(tx, payload.attemptId);
      },
    },
  }).catch((error: Error) => {
    if (
      error instanceof ExecutionRepoUnavailableError ||
      error instanceof CodeTargetRepositoryMismatchError ||
      error instanceof TaskRepositoryUnavailable
    )
      return { outcome: "repository_refused", reason: error.message } as const;
    throw error;
  });
  if (reopened.outcome === "blocked_pending_disposition" && reopened.removalWait) {
    const scheduled = await settleEffectOwnerMutation(db, effect, async (tx) => {
      // Hold the agent through the rearm so a concurrent removal completion
      // either wakes this effect or has already taken away the dependency.
      const [owner] = await tx
        .select({ runtimeId: agents.runtimeId })
        .from(agents)
        .where(and(eq(agents.taskId, payload.taskId), eq(agents.id, coordinator.id)))
        .for("update");
      const row = owner?.runtimeId
        ? await removalPending(tx, owner.runtimeId, coordinator.id)
        : undefined;
      const active = await lockActiveEffectLeaseForCommit(tx, { id: effect.id, leaseToken });
      if (active.outcome !== "applied") return { outcome: "lost_lease" };
      const now = await dueWorkTime(tx);
      const [rearmed] = await rearmEffect(tx, effect.id, {
        availableAt: row ? nextRemovalRecheckAt(now, row.retryAt) : now,
        predicate: eq(taskEffects.leaseToken, leaseToken),
        clearRetryGate: true,
        changes: {
          ...effectRetryReset,
          attempts: sql`greatest(0, ${taskEffects.attempts} - 1)`,
          lastError: row
            ? row.lastError
              ? `${DOCUMENT_REPAIR_REMOVAL_WAIT}: ${row.lastError}`
              : DOCUMENT_REPAIR_REMOVAL_WAIT
            : null,
        },
      });
      return { outcome: rearmed ? "applied" : "lost_lease", effect: rearmed };
    });
    return { outcome: scheduled.outcome === "applied" ? "retry_scheduled" : "lost_lease" };
  }
  if (reopened.outcome === "repository_refused") {
    const scheduled = await settleEffectOwnerMutation(db, effect, async (tx) => {
      const active = await lockActiveEffectLeaseForCommit(tx, { id: effect.id, leaseToken });
      if (active.outcome !== "applied") return { outcome: "lost_lease" };
      const [rearmed] = await rearmEffect(tx, effect.id, {
        availableAt: dbNowPlus(sql`${POSTMERGE_REPOSITORY_RETRY_HOURS} * interval '1 hour'`),
        predicate: eq(taskEffects.leaseToken, leaseToken),
        reset: true,
        clearRetryGate: true,
        changes: {
          ...effectRetryReset,
          lastError: `${reopened.reason}. Start a new task if the recorded repository cannot be restored.`,
        },
      });
      return { outcome: rearmed ? "applied" : "lost_lease", effect: rearmed };
    });
    return { outcome: scheduled.outcome === "applied" ? "retry_scheduled" : "lost_lease" };
  }
  if (reopened.outcome === "reopened") {
    return { outcome: "settled" };
  }
  return {
    outcome: "retryable",
    error:
      reopened.outcome === "already_open"
        ? "post-merge document repair found an unowned follow-up cycle"
        : reopened.outcome === "blocked_pending_disposition"
          ? "post-merge document repair is waiting for the task to finish closing"
          : "post-merge document repair task is not reopenable",
  };
}

async function refuseUnstartedDocumentApplication(
  db: AppDb,
  effect: TaskEffectRow,
  reason: ResultReviewAbandonmentCode,
): Promise<{ outcome: "settled" } | { outcome: "retryable"; error: string }> {
  const result = await settleEffectOwnerMutation(db, effect, async (tx) => {
    await lockDocumentApplicationTask(tx, effect.taskId);
    if (
      !effect.leaseToken ||
      (await lockActiveEffectLeaseForCommit(tx, { id: effect.id, leaseToken: effect.leaseToken }))
        .outcome !== "applied"
    )
      return { outcome: "lost_lease" };
    const released = await releaseUnstartedResultDocumentApplication(tx, effect, reason);
    return { outcome: released ? "applied" : "retained" };
  });
  return result.outcome === "applied"
    ? { outcome: "settled" }
    : { outcome: "retryable", error: `Manager repair required: ${reason}` };
}

/** Only the exact review tombstone proves a deleted parent. */
async function hasDeletedParentApplicationReview(
  db: AppDb | Tx,
  effect: TaskEffectRow,
  payload: ResultProviderDocumentApplicationEffectPayload,
): Promise<boolean> {
  const acceptance = payload.acceptance;
  const authority = acceptance?.parentAcceptance;
  if (
    !authority ||
    !payload.acceptanceRequestHash ||
    effect.effectKind !== "result_document_apply" ||
    effect.resultDocumentExecutionState !== "started" ||
    !effect.resultDocumentReviewId ||
    effect.taskId !== payload.taskId ||
    effect.target !== payload.attemptId
  )
    return false;
  const [review] = await db
    .select({ id: resultReviews.id })
    .from(resultReviews)
    .where(
      and(
        eq(resultReviews.id, effect.resultDocumentReviewId),
        eq(resultReviews.taskId, effect.taskId),
        eq(resultReviews.resultId, payload.resultId),
        eq(resultReviews.attemptId, effect.target),
        eq(resultReviews.commandId, acceptance.commandId),
        eq(resultReviews.requestHash, payload.acceptanceRequestHash),
        eq(resultReviews.decision, "accept"),
        eq(resultReviews.state, "abandoned"),
        eq(resultReviews.abandonmentCode, "parent_deleted"),
        eq(resultReviews.deletedGoalieAgentId, authority.actorAgentId),
        eq(resultReviews.parentAcceptance, authority),
        isNull(resultReviews.goalieAgentId),
      ),
    )
    .limit(1);
  return review !== undefined;
}

/** The started effect can outlive the parent. Keep it due while deletion creates its tombstone. */
async function shouldWaitForDeletedParentReview(
  db: AppDb,
  effect: TaskEffectRow,
  payload: ResultProviderDocumentApplicationEffectPayload,
): Promise<boolean> {
  const parent = payload.acceptance?.parentAcceptance;
  if (!parent || !effect.leaseToken) return false;
  // Execution may have crossed the start fence since the dispatcher claimed the row.
  const [started] = await db
    .select()
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.id, effect.id),
        eq(taskEffects.state, "leased"),
        eq(taskEffects.leaseToken, effect.leaseToken),
        eq(taskEffects.resultDocumentExecutionState, "started"),
      ),
    )
    .limit(1);
  if (!started) return false;
  const [deleting] = await db
    .select({ id: tasks.id })
    .from(tasks)
    .where(and(eq(tasks.id, parent.parentTaskId), not(projectAccessSql(tasks.projectId))))
    .limit(1);
  // Deletion may commit between the failed publication check and this probe.
  return deleting !== undefined || (await hasDeletedParentApplicationReview(db, started, payload));
}

async function settleDeletedParentDocumentApplication(
  db: AppDb,
  effect: TaskEffectRow,
  payload: ResultProviderDocumentApplicationEffectPayload,
  terminalAuthority: boolean,
) {
  const leaseToken = effect.leaseToken;
  if (!leaseToken) return { outcome: "lost_lease" as const };

  let confirmedConflict = false;
  try {
    await reconcileOutstandingResultDocumentReceipts(db, effect, payload, {
      terminalAuthority,
      deletedParentReadback: true,
    });
  } catch (error) {
    if (!(error instanceof ResultDocumentConfirmedConflictError)) throw error;
    confirmedConflict = true;
  }
  const repair = await transitionRecordedResultDocumentRepair(db, effect, payload);
  if (repair) return repair;

  const proposalByAction = new Map(
    payload.providerProposalIds.map((proposalId) => [
      resultDocumentApplicationActionId(
        payload.attemptId,
        proposalId,
        payload.goalDocumentManifest?.find(
          (entry) => goalDocumentSelectedProposalId(entry) === proposalId,
        ),
      ),
      proposalId,
    ]),
  );
  const disposition = await settleEffectOwnerMutation(db, effect, async (tx) => {
    const lease = await lockActiveEffectLeaseForCommit(tx, { id: effect.id, leaseToken });
    if (
      lease.outcome !== "applied" ||
      lease.effect.resultDocumentGeneration !== effect.resultDocumentGeneration ||
      !(await hasDeletedParentApplicationReview(tx, lease.effect, payload))
    )
      return { outcome: "lost_lease" as const };

    const receipts =
      proposalByAction.size > 0
        ? await tx
            .select({
              actionId: integrationActionReceipts.idempotencyKey,
              state: integrationActionReceipts.state,
              observationId: integrationActionReceipts.resultingObservationId,
              stepState: integrationActionReceiptSteps.state,
            })
            .from(integrationActionReceipts)
            .leftJoin(
              integrationActionReceiptSteps,
              eq(integrationActionReceiptSteps.receiptId, integrationActionReceipts.id),
            )
            .where(
              and(
                eq(integrationActionReceipts.taskId, effect.taskId),
                inArray(integrationActionReceipts.idempotencyKey, [...proposalByAction.keys()]),
              ),
            )
        : [];
    if (
      receipts.some(
        (receipt) =>
          receipt.stepState === "dispatch_unknown" ||
          (receipt.state === "confirmed" && receipt.observationId === null),
      )
    )
      return { outcome: "receipt_unknown" as const };
    const confirmed = new Set(
      receipts
        .filter((receipt) => receipt.state === "confirmed")
        .map((receipt) => proposalByAction.get(receipt.actionId)),
    );
    if (
      confirmedConflict ||
      confirmed.size > 0 ||
      receipts.some((receipt) => receipt.stepState === "confirmed")
    ) {
      await recordProviderDocumentRepairNeeded(tx, {
        taskId: payload.taskId,
        resultId: payload.resultId,
        attemptId: payload.attemptId,
        proposalIds: payload.proposalIds,
        confirmedProposalIds: payload.proposalIds.filter((id) => confirmed.has(id)),
        reason: "linked parent unavailable",
        repairKind: "partial_provider",
        mergeCommitSha: null,
      });
      return { outcome: "repair_pending" as const };
    }

    // Native documents commit with acceptance; independently published memory stages
    // retain their applied markers. The abandoned review and execution history stay intact.
    return completeEffect(tx, { id: effect.id, leaseToken }, "linked parent unavailable");
  });
  switch (disposition.outcome) {
    case "applied":
      return { outcome: "settled" as const };
    case "receipt_unknown":
      return { outcome: "retryable" as const, error: "Provider document outcome is still unknown" };
    case "repair_pending":
      return {
        outcome: "retryable" as const,
        error: "Linked parent application needs document repair",
      };
    default:
      return { outcome: "lost_lease" as const };
  }
}

export async function handleResultDocumentApplyEffect(
  db: AppDb,
  effect: TaskEffectRow,
): Promise<
  | { outcome: "settled" }
  | { outcome: "lost_lease" }
  | { outcome: "waiting"; reason: string }
  | { outcome: "retry_scheduled" }
  | { outcome: "retryable"; error: string }
  | { outcome: "compensated"; error: string }
> {
  const parsed = effectPayloadSchema.safeParse(effect.payload);
  if (
    !parsed.success ||
    parsed.data.taskId !== effect.taskId ||
    parsed.data.attemptId !== effect.target
  ) {
    return refuseUnstartedDocumentApplication(
      db,
      effect,
      "Result document application effect is malformed",
    );
  }
  if (effect.leaseToken === null) return { outcome: "lost_lease" };
  const parentAcceptance = parsed.data.acceptance?.parentAcceptance;
  const checkParentPublication = async () => {
    if (!parentAcceptance) return;
    await db.transaction(async (tx) => {
      await authorizeCollabParentPublication(tx, parsed.data.taskId, parentAcceptance);
    });
  };
  if (parentAcceptance && effect.resultDocumentExecutionState === "not_started") {
    try {
      await checkParentPublication();
    } catch (error) {
      if (!(error instanceof HandoffRefusal)) throw error;
      return refuseUnstartedDocumentApplication(db, effect, "linked parent unavailable");
    }
  }
  if (
    (parsed.data.repositoryMergeRequired &&
      parsed.data.proposalIds.length > 0 &&
      parsed.data.repositoryMerge === undefined) ||
    (!parsed.data.repositoryMergeRequired && parsed.data.repositoryMerge !== undefined)
  ) {
    return refuseUnstartedDocumentApplication(
      db,
      effect,
      "Result document application repository ownership conflicts",
    );
  }
  if (!parsed.data.acceptance && !parsed.data.repositoryMerge && !parsed.data.serverCompletion) {
    return refuseUnstartedDocumentApplication(
      db,
      effect,
      "Result document application effect has no settlement command",
    );
  }
  if (
    parsed.data.serverCompletion &&
    (parsed.data.acceptance ||
      parsed.data.repositoryMerge ||
      parsed.data.serverCompletion.taskId !== parsed.data.taskId ||
      parsed.data.serverCompletion.projectId !== parsed.data.projectId ||
      parsed.data.serverCompletion.expectedCycle !== effect.originCycle)
  )
    return refuseUnstartedDocumentApplication(
      db,
      effect,
      "server-owned application identity conflicts",
    );
  if (parsed.data.acceptance && !parsed.data.acceptanceRequestHash) {
    return refuseUnstartedDocumentApplication(
      db,
      effect,
      "Result document application effect has no acceptance request hash",
    );
  }
  if (
    parsed.data.acceptance &&
    (parsed.data.acceptance.taskId !== parsed.data.taskId ||
      parsed.data.acceptance.resultId !== parsed.data.resultId ||
      parsed.data.acceptance.attemptId !== parsed.data.attemptId)
  ) {
    return refuseUnstartedDocumentApplication(
      db,
      effect,
      "Result document application acceptance identity conflicts",
    );
  }
  // A follow-up reopen cancels a Result still open from an earlier cycle. Its
  // documents never apply then, and a recorded repair has nothing to repair.
  // A reopen landing after this read makes the repair fail once; the retry
  // compensates here. Only an exact closed-cycle goal resubmission record may
  // recover a cancelled source; its documents still require a fresh acceptance.
  const repairIdentity = {
    taskId: parsed.data.taskId,
    attemptId: parsed.data.attemptId,
    applicationEffectId: effect.id,
    applicationGeneration: effect.resultDocumentGeneration ?? 0,
  };
  const { resultOwner, recordedRepair } = parsed.data.repositoryMerge?.memberMerge
    ? await loadResultDocumentApplicationAdmission(db, {
        ...repairIdentity,
        resultId: parsed.data.resultId,
      })
    : await (async () => {
        const [resultOwner] = await db
          .select({ state: taskResults.state })
          .from(taskResults)
          .where(
            and(
              eq(taskResults.id, parsed.data.resultId),
              eq(taskResults.taskId, parsed.data.taskId),
            ),
          )
          .limit(1);
        const recordedRepair = await loadRecordedResultDocumentRepair(db, repairIdentity);
        return { resultOwner, recordedRepair };
      })();
  const [closedGoal] = recordedRepair?.payload.goalDocumentResubmission
    ? await db
        .select({ cycle: taskStates.cycle })
        .from(tasks)
        .innerJoin(taskStates, eq(taskStates.taskId, tasks.id))
        .where(
          and(
            eq(tasks.id, parsed.data.taskId),
            eq(tasks.kind, "goal"),
            eq(taskStates.phase, "closed"),
            eq(taskStates.outcome, "success"),
          ),
        )
        .limit(1)
    : [];
  const resubmissionOwnsClosedCycle =
    recordedRepair?.payload.goalDocumentResubmission &&
    recordedRepair.payload.resultId === parsed.data.resultId &&
    recordedRepair.payload.mergeCommitSha === parsed.data.repositoryMerge?.mergeCommitSha &&
    closedGoal?.cycle === effect.originCycle;
  if (
    (resultOwner?.state === "cancelled" || recordedRepair?.payload.goalDocumentResubmission) &&
    !resubmissionOwnsClosedCycle
  ) {
    // A settled repair also leaves the Result cancelled, so only a live lease
    // may compensate.
    const leaseToken = effect.leaseToken;
    if (!leaseToken) return { outcome: "lost_lease" };
    const lease = await db.transaction((tx) =>
      lockActiveEffectLeaseForCommit(tx, { id: effect.id, leaseToken }),
    );
    if (lease.outcome !== "applied") return { outcome: "lost_lease" };
    return { outcome: "compensated", error: "Result was cancelled before its documents applied" };
  }

  const postmergeRepair = parsed.data.repositoryMerge
    ? await loadPostmergeResultDocumentRepairForAttempt(db, {
        taskId: parsed.data.taskId,
        attemptId: parsed.data.attemptId,
      })
    : null;
  const terminalAuthority = usesTerminalDocumentEffectAuthority(parsed.data, postmergeRepair);
  let repositorySatisfactionVerified = false;
  try {
    if (await hasDeletedParentApplicationReview(db, effect, parsed.data))
      return await settleDeletedParentDocumentApplication(
        db,
        effect,
        parsed.data,
        terminalAuthority,
      );
    await reconcileOutstandingResultDocumentReceipts(db, effect, parsed.data, {
      terminalAuthority,
    });
    if (effect.resultDocumentExecutionState !== "not_started") await checkParentPublication();
    const repairTransition = await transitionRecordedResultDocumentRepair(db, effect, parsed.data);
    if (repairTransition) return repairTransition;
    const executionProof = await beginResultDocumentExecution(db, effect);
    if (executionProof && "outcome" in executionProof) {
      const released = await refuseUnstartedDocumentApplication(db, effect, "result_invalidated");
      return released.outcome === "settled"
        ? { outcome: "compensated", error: STALE_RESULT_DOCUMENT_APPLICATION_MESSAGE }
        : released;
    }
    if (parsed.data.repositoryMerge) {
      const repositoryMerge = parsed.data.repositoryMerge;
      await db.transaction(async (tx) => {
        await lockRepositoryMergeTask(tx, parsed.data.taskId);
        await assertResultRepositoryMergeSatisfactionForAttemptInTransaction(tx, {
          projectId: parsed.data.projectId,
          taskId: parsed.data.taskId,
          resultId: parsed.data.resultId,
          attemptId: parsed.data.attemptId,
          satisfaction: repositoryMerge,
        });
      });
      repositorySatisfactionVerified = true;
    }
    const memories = await runResultMemoryApplication(db, effect, parsed.data, { executionProof });
    if (memories) return memories;
    const outcome = await executeProviderResultDocumentApplication(
      db,
      {
        ...parsed.data,
        documentDestination: parsed.data.documentDestination ?? { kind: "global" },
        goalDocumentManifest: parsed.data.goalDocumentManifest,
        goalDocumentActor: parsed.data.goalDocumentActor,
        ...(!terminalAuthority
          ? {}
          : {
              resultDocumentEffectLease: {
                effectId: effect.id,
                leaseToken: effect.leaseToken,
                projectId: parsed.data.projectId,
                taskId: parsed.data.taskId,
                resultId: parsed.data.resultId,
                attemptId: parsed.data.attemptId,
              },
            }),
      },
      executionProof ? { execution: { proof: executionProof, effect } } : {},
    );
    const frozen = parsed.data;
    if (
      outcome.plan.handoff.proposalIds.length !== frozen.proposalIds.length ||
      outcome.plan.handoff.proposalIds.some((id, index) => id !== frozen.proposalIds[index]) ||
      outcome.plan.handoff.providerProposalIds.length !== frozen.providerProposalIds.length ||
      outcome.plan.handoff.providerProposalIds.some(
        (id, index) => id !== frozen.providerProposalIds[index],
      )
    ) {
      throw new ResultDocumentOutcomeUnknownError(
        "Result document application effect ownership changed; reconcile original receipts",
      );
    }
    const leaseToken = effect.leaseToken;
    const attemptId = parsed.data.attemptId;
    const publishDocumentApplicationFinalized = async (
      root: AppDb,
      cancelledEvents: readonly (typeof events.$inferSelect)[],
    ) => {
      for (const row of cancelledEvents) await publishInsertedTaskEvent(root, row);
      await publishResultDocumentApplicationChanges(root, attemptId);
    };
    let validationCancelledEvents: (typeof events.$inferSelect)[] = [];
    const finalized = await withResultInputInvalidationDrain(db, () =>
      withNotificationPublicationTransaction(db, (tx) =>
        withResultNoticeBatch(tx, async () => {
          validationCancelledEvents = [];
          // Set once this transaction holds the effect row `FOR UPDATE` under a live lease.
          let leaseHeld = false;
          if (parsed.data.repositoryMerge && !parsed.data.acceptance) {
            await lockRepositoryMergeTask(tx, parsed.data.taskId);
            assertResultDocumentDestination(
              parsed.data.documentDestination ?? { kind: "global" },
              await resolveResultDocumentDestination(tx, parsed.data.taskId),
            );
            const lease = await lockActiveEffectLeaseForCommit(tx, { id: effect.id, leaseToken });
            if (lease.outcome !== "applied") return { outcome: "lost_lease" as const };
            leaseHeld = true;
            await finalizeRepositorySatisfiedResultDocumentApplicationInTransaction(tx, {
              projectId: parsed.data.projectId,
              taskId: parsed.data.taskId,
              resultId: parsed.data.resultId,
              attemptId: parsed.data.attemptId,
              satisfaction: parsed.data.repositoryMerge,
              confirmations: outcome.confirmations,
              goalDocumentManifest: parsed.data.goalDocumentManifest,
              goalDocumentActor: parsed.data.goalDocumentActor,
            });
          } else if (parsed.data.serverCompletion) {
            await lockRepositoryMergeTask(tx, parsed.data.taskId);
            assertResultDocumentDestination(
              parsed.data.documentDestination ?? { kind: "global" },
              await resolveResultDocumentDestination(tx, parsed.data.taskId),
            );
            if (
              (await lockActiveEffectLeaseForCommit(tx, { id: effect.id, leaseToken })).outcome !==
              "applied"
            )
              return { outcome: "lost_lease" as const };
            leaseHeld = true;

            await finalizeServerOwnedMemberCompletionInTransaction(tx, {
              ...parsed.data.serverCompletion,
              resultId: parsed.data.resultId,
              attemptId: parsed.data.attemptId,
            });
          } else {
            const acceptance = parsed.data.acceptance;
            const acceptanceRequestHash = parsed.data.acceptanceRequestHash;
            if (!acceptance || !acceptanceRequestHash) {
              throw new McpToolError("Result document application acceptance is unavailable");
            }

            const accepted = await acceptResultAttemptInTransaction(tx, acceptance, {
              acceptanceRequestHash,
              continuation: { effectId: effect.id, leaseToken },
              validationCancelledEvents,
              providerDocumentConfirmations: outcome.confirmations,
              documentDestination: parsed.data.documentDestination ?? { kind: "global" },
              goalDocumentManifest: parsed.data.goalDocumentManifest,
              goalDocumentActor: parsed.data.goalDocumentActor,
              // This application's own commits advance these cursors; every other
              // frozen input stays gated.
              frozenInputExclusions: {
                excludedRevisionIds: outcome.confirmations.map(
                  (confirmation) => confirmation.revisionId,
                ),
                excludedObservationIds: outcome.confirmations.flatMap((confirmation) =>
                  confirmation.observationId === null ? [] : [confirmation.observationId],
                ),
                excludedReceiptIds: outcome.confirmations.flatMap((confirmation) =>
                  confirmation.receiptId === null ? [] : [confirmation.receiptId],
                ),
              },
              beforeWrite: async () => {
                const lease = await lockActiveEffectLeaseForCommit(tx, {
                  id: effect.id,
                  leaseToken,
                });
                if (lease.outcome !== "applied") return "lost_lease";
                leaseHeld = true;
                return "ready";
              },
            });
            if ("kind" in accepted) {
              throw new McpToolError(
                "Result document application attempted to defer during finalization",
              );
            }
            if (!accepted.replayed)
              await armResultAcceptOutcomeNotice(tx, {
                applyEffectId: effect.id,
                status: "acceptance_confirmed",
              });
          }
          // The effect row stays locked from the earlier fence until commit, so no
          // claim or lease recovery can replace this lease in between.
          if (
            !leaseHeld &&
            (await lockActiveEffectLeaseForCommit(tx, { id: effect.id, leaseToken })).outcome !==
              "applied"
          )
            throw new LeaseLostError();
          await tx
            .update(taskEffects)
            .set({ resultDocumentExecutionState: "settled" })
            .where(eq(taskEffects.id, effect.id));
          const completed = await completeEffect(tx, { id: effect.id, leaseToken });
          if (completed.outcome === "applied")
            await armMemoryRetentionAfterPinRelease(tx, parsed.data.taskId);
          if (completed.outcome !== "applied") return { outcome: "lost_lease" as const };
          await bumpResultCards(tx, parsed.data.attemptId);
          const settledEvents = validationCancelledEvents;
          // Inside a collected root commit the application publishes in that commit's group.
          const collected = collectPostcommitPublication(
            tx,
            `task-entity:${parsed.data.taskId}:zz-publish:document-application:${parsed.data.attemptId}`,
            (root) => publishDocumentApplicationFinalized(root, settledEvents),
          );
          return { outcome: "settled" as const, collected };
        }),
      ),
    );
    if (finalized.outcome === "lost_lease") return finalized;
    if (!finalized.collected) {
      await publishDocumentApplicationFinalized(db, validationCancelledEvents);
    }
    return { outcome: "settled" };
  } catch (error) {
    if (
      error instanceof HandoffRefusal &&
      (error.code === "source_unavailable" || error.code === "target_deleted")
    ) {
      if (await shouldWaitForDeletedParentReview(db, effect, parsed.data))
        return { outcome: "waiting", reason: "linked parent deletion pending" };
      return { outcome: "compensated", error: "linked parent unavailable" };
    }
    if (error instanceof ResultDocumentOutcomeUnknownError)
      return { outcome: "retryable", error: error.message };
    if (isCanvasAccessCleanupPending(error)) return { outcome: "waiting", reason: error.code };

    if (
      error instanceof ResultAcceptanceLeaseLostError ||
      error instanceof LeaseLostError ||
      error instanceof EffectLeaseLostError
    ) {
      return { outcome: "lost_lease" };
    }
    if (
      error instanceof GoalDocumentPublicationConflictError ||
      (error instanceof ResultDocumentProposalConflictError && error.conflict.goalTaskId)
    ) {
      if (
        error instanceof GoalDocumentPublicationConflictError &&
        parsed.data.repositoryMerge &&
        !parsed.data.acceptance &&
        repositorySatisfactionVerified
      ) {
        const mergeCommitSha = parsed.data.repositoryMerge.mergeCommitSha;
        const leaseToken = effect.leaseToken;
        await db.transaction(async (tx) => {
          await lockRepositoryMergeTask(tx, parsed.data.taskId);
          const active = await lockActiveEffectLeaseForCommit(tx, { id: effect.id, leaseToken });
          if (active.outcome !== "applied") throw new LeaseLostError();
          await recordPostmergeGoalDocumentRepairInTransaction(tx, error, mergeCommitSha);
        });
        return { outcome: "retryable", error: error.message };
      }
      const recordConflict =
        error instanceof GoalDocumentPublicationConflictError
          ? recordGoalDocumentReviewConflictAfterRollback(db, error, {
              repairOwner: {
                effectKind: "result_document_apply",
                effectId: effect.id,
                leaseToken: effect.leaseToken,
                reason: "document_conflict",
              },
            })
          : recordResultReviewDocumentConflictAfterRollback(db, error, {
              repairOwner: {
                effectKind: "result_document_apply",
                effectId: effect.id,
                leaseToken: effect.leaseToken,
                reason: "document_conflict",
              },
            });
      try {
        await recordConflict;
      } catch (failure) {
        if (failure instanceof EffectLeaseLostError) return { outcome: "lost_lease" };
        throw failure;
      }
      const [attempt] = await db
        .select({ state: resultAttempts.state })
        .from(resultAttempts)
        .where(eq(resultAttempts.id, parsed.data.attemptId))
        .limit(1);
      if (attempt?.state === "submitted")
        return { outcome: "retryable", error: "Goal document conflict recovery must be retried" };
      const leaseToken = effect.leaseToken;
      const completed = await settleEffectOwnerMutation(db, effect, (tx) =>
        completeEffect(tx, { id: effect.id, leaseToken }),
      );
      return { outcome: completed.outcome === "applied" ? "settled" : "lost_lease" };
    }
    const repairNeeded =
      error instanceof ResultDocumentProposalConflictError ||
      error instanceof ResultDocumentConfirmedConflictError;
    let confirmedProposalIds: string[] = [];
    if (repairNeeded) {
      confirmedProposalIds = await db.transaction(async (tx) => [
        ...(await providerReceiptProposalIds(tx, {
          attemptId: parsed.data.attemptId,
          confirmedOnly: true,
        })),
      ]);
    }
    const recordedRepair =
      repairNeeded &&
      ((parsed.data.repositoryMerge !== undefined && repositorySatisfactionVerified) ||
        parsed.data.repositoryMerge === undefined);
    const reason =
      error instanceof ResultDocumentProposalConflictError
        ? "document proposal base is no longer current"
        : reportPublicFailure(error, "provider-document-application");
    if (error instanceof ResultDocumentProposalConflictError) {
      console.warn("[provider-document-application] proposal base conflict", {
        effectId: effect.id,
        reason,
      });
    }
    if (recordedRepair) {
      await db.transaction((tx) =>
        recordProviderDocumentRepairNeeded(tx, {
          taskId: parsed.data.taskId,
          resultId: parsed.data.resultId,
          attemptId: parsed.data.attemptId,
          proposalIds: parsed.data.proposalIds,
          confirmedProposalIds,
          reason,
          repairKind: parsed.data.repositoryMerge ? "post_merge" : "partial_provider",
          mergeCommitSha: parsed.data.repositoryMerge?.mergeCommitSha ?? null,
          conflictProposalId:
            error instanceof ResultDocumentProposalConflictError
              ? error.conflict.proposalId
              : error instanceof ResultDocumentConfirmedConflictError
                ? error.proposalId
                : undefined,
        }),
      );
    }
    if (error instanceof ResultDocumentProposalConflictError) {
      await recordResultDocumentProposalConflict(db, error);
    }
    return {
      outcome: "retryable",
      error: reason,
    };
  }
}
