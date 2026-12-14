import type { JsonValue } from "@/lib/json-value";
import { hasUnsettledHeads, unsettledHeadsExistSql } from "@/server/engine/memory/stage-apply";
import {
  admitsGoalDocumentPublicationRepair,
  retireGoalDocumentPublicationRepairs,
} from "./goal-document-repair";
import { formatGoalDocumentPublicationRefusal } from "@/server/engine/messages/goal-documents";
import {
  GoalDocumentPublicationConflictError,
  discoverGoalDocumentPublication,
  goalDocumentPublicationAttribution,
  assertGoalDocumentPublicationManifest,
  assertGoalDocumentPublicationActor,
} from "./goal-document-publication";
import {
  goalDocumentSelectedProposalId,
  resultDocumentApplicationActionId,
  type GoalDocumentManifestEntry,
  type GoalDocumentPublicationActor,
} from "./goal-document-publication-schema";
import {
  assertGoalBaseCurrent,
  hasGoalCreateHeadAuthority,
  goalDocumentProposalInLineage,
  goalDocumentTipRef,
  loadGoalDocumentTip,
  lockGoalDocumentHeads,
  resolveDocumentGoalContext,
  resolveDocumentGoalContextFromTask,
  stageProposalsAtGoalInTransaction,
  settleGoalDocumentHeadsPublished,
  assertGoalDocumentStagingOpen,
  type DocumentGoalContext,
} from "@/server/engine/goal-document-staging";
import {
  currentResultReviewDocumentGoal,
  prepareResultReviewTransaction,
  prelockResultReviewTransaction,
} from "./review-locks";
import { resolveEffectiveDocumentAttachment } from "@/server/engine/document-effective-attachments";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import { RESULT_DOCUMENT_APPLICATION_ALREADY_STARTED_MESSAGE } from "@/lib/result-command-attempt";
import {
  formatDocumentProposalRef,
  formatDocumentRef,
  formatDocumentRevisionRef,
} from "@/lib/unc-ref";
import type { AppDb } from "@/server/db/client";
import {
  accountIntegrations,
  agents,
  documentBindings,
  documentKinds,
  documentObservations,
  documentProposals,
  documentRevisions,
  documents,
  events,
  integrationActionReceipts,
  integrationEntities,
  projectIntegrations,
  projects,
  resultAttempts,
  resultItems,
  taskEffects,
  taskResults,
  tasks,
} from "@/server/db/schema";
import { McpToolError } from "@/server/engine/delivery";
import {
  applyNativeDocumentProposalSnapshotInTransaction,
  moveAcceptedDocumentToLibraryInTransaction,
} from "@/server/engine/documents";
import { insertTaskEventRowIfAbsent, insertTaskEventRowsIfAbsent } from "@/server/engine/events";
import { armResultInputInvalidationIntents } from "./input-invalidation-intents";
import { isEmptyRepositoryReceipt } from "./member-completion-scope";
import { loadPostmergeResultDocumentRepairForReceipt } from "./document-repair";
import { publishDocumentTaskChanges } from "@/server/engine/document-task-publication";
import { publishDocumentChanged } from "@/server/engine/user-signals";

type Tx = Parameters<Parameters<AppDb["transaction"]>[0]>[0];
type ProposalRow = typeof documentProposals.$inferSelect;
type DocumentRow = typeof documents.$inferSelect;

export interface ProposalApplication {
  itemId: string;
  document: DocumentRow;
  projectSlug: string;
  proposal: ProposalRow;
  baseVersion: number | null;
  providerBindingId: string | null;
  /** The applying attempt's cycle; provider receipts carry it, a carried proposal may predate it. */
  attemptCycle: number;
  goalDocumentEntry?: GoalDocumentManifestEntry;
  goalDocumentActor?: GoalDocumentPublicationActor;
  goalAttribution?: Awaited<ReturnType<typeof goalDocumentPublicationAttribution>>;
}

export type ResultDocumentDestination =
  | { kind: "global" }
  | { kind: "goal_stage"; goalTaskId: string };
export interface ResultDocumentProposalCandidate {
  itemId: string | null;
  documentId: string;
  proposalId: string;
}

/** Shared explicit/frozen candidate enumeration. Additional ids admit a caller's frozen head manifest. */
export async function collectResultDocumentProposalCandidates(
  db: AppDb | Tx,
  attemptId: string,
  additionalProposalIds: readonly string[] = [],
  observed?: {
    items?: readonly {
      id: string;
      registeredType: string;
      documentId: string | null;
      documentProposalId: string | null;
    }[];
    effectPayload: JsonValue | null;
  },
): Promise<ResultDocumentProposalCandidate[]> {
  interface CandidateItem {
    itemId: string;
    documentId: string | null;
    proposalId: string | null;
  }
  // Discovery is one snapshot of both explicit items and frozen implicit heads.
  const discovered = observed
    ? undefined
    : (
        await db.execute<{
          items: CandidateItem[];
          effects: { payload: JsonValue }[];
        }>(sql`SELECT
    coalesce((SELECT jsonb_agg(jsonb_build_object(
      'itemId', i.id, 'documentId', i.document_id, 'proposalId', i.document_proposal_id
    ) ORDER BY i.position, i.id) FROM result_items i
      WHERE i.attempt_id = ${attemptId} AND i.role = 'primary' AND i.registered_type = 'document_proposal'), '[]'::jsonb) AS items,
    coalesce((SELECT jsonb_agg(jsonb_build_object('payload', e.payload))
      FROM task_effects e JOIN result_attempts a ON a.id = e.target AND a.task_id = e.task_id
      WHERE e.target = ${attemptId} AND e.effect_kind = 'result_document_apply' AND e.result_document_execution_state IS DISTINCT FROM 'released'), '[]'::jsonb) AS effects
  `)
      ).rows[0];
  const items = observed?.items
    ? observed.items
        .filter((i) => i.registeredType === "document_proposal")
        .map((i) => ({ itemId: i.id, documentId: i.documentId, proposalId: i.documentProposalId }))
    : (discovered?.items ??
      (await db
        .select({
          itemId: resultItems.id,
          documentId: resultItems.documentId,
          proposalId: resultItems.documentProposalId,
        })
        .from(resultItems)
        .where(
          and(
            eq(resultItems.attemptId, attemptId),
            eq(resultItems.role, "primary"),
            eq(resultItems.registeredType, "document_proposal"),
          ),
        )
        .orderBy(asc(resultItems.position), asc(resultItems.id))));
  const candidates: ResultDocumentProposalCandidate[] = items.map((item) => ({
    itemId: item.itemId,
    documentId: requirePresent(
      item.documentId,
      "Result contains a required document source that is unavailable",
    ),
    proposalId: requirePresent(
      item.proposalId,
      "Result contains a required document source that is unavailable",
    ),
  }));
  const effects = observed ? [{ payload: observed.effectPayload }] : (discovered?.effects ?? []);
  const ids = new Set(additionalProposalIds);
  for (const { payload } of effects) {
    if (
      payload &&
      typeof payload === "object" &&
      !Array.isArray(payload) &&
      "proposalIds" in payload &&
      Array.isArray(payload.proposalIds)
    )
      for (const id of payload.proposalIds) if (typeof id === "string") ids.add(id);
  }
  for (const candidate of candidates) ids.delete(candidate.proposalId);
  if (ids.size > 0) {
    const proposals = await db
      .select({ proposalId: documentProposals.id, documentId: documentProposals.documentId })
      .from(documentProposals)
      .where(inArray(documentProposals.id, [...ids]))
      .orderBy(asc(documentProposals.documentId), asc(documentProposals.id));
    if (proposals.length !== ids.size)
      throw new McpToolError("Frozen Result document proposal is unavailable");
    candidates.push(...proposals.map((proposal) => ({ ...proposal, itemId: null })));
  }
  return candidates;
}

/**
 * Whether a plain accept of this attempt is refused because its document
 * proposals wait on the repository merge: a non-empty repository snapshot
 * plus at least one proposal, outside a post-merge repair. Mirrors the
 * acceptance refusal in `review.ts` so surfaces never offer that accept.
 */
export async function resultAcceptRequiresRepositoryMerge(
  db: AppDb | Tx,
  input: { taskId: string; attemptId: string },
): Promise<boolean> {
  const [repository] = await db
    .select({ receipt: resultItems.snapshotProviderReceipt })
    .from(resultItems)
    .where(
      and(
        eq(resultItems.attemptId, input.attemptId),
        eq(resultItems.role, "primary"),
        eq(resultItems.registeredType, "repository_snapshot"),
      ),
    )
    .limit(1);
  if (!repository || isEmptyRepositoryReceipt(repository.receipt)) return false;
  const repair = await loadPostmergeResultDocumentRepairForReceipt(db, {
    taskId: input.taskId,
    receipt: repository.receipt ?? undefined,
  });
  if (repair?.repositoryMerge !== undefined) return false;
  return (await collectResultDocumentProposalCandidates(db, input.attemptId)).length > 0;
}

export async function resolveResultDocumentDestination(
  db: AppDb | Tx,
  taskId: string,
): Promise<ResultDocumentDestination> {
  const goal = await resolveDocumentGoalContext(db, taskId);
  return goal && goal.goalTaskId !== taskId
    ? { kind: "goal_stage", goalTaskId: goal.goalTaskId }
    : { kind: "global" };
}

export function assertResultDocumentDestination(
  expected: ResultDocumentDestination | undefined,
  current: ResultDocumentDestination,
): void {
  if (
    expected &&
    (expected.kind !== current.kind ||
      (expected.kind === "goal_stage" &&
        current.kind === "goal_stage" &&
        expected.goalTaskId !== current.goalTaskId))
  )
    throw new McpToolError(
      "Result document destination changed; acceptance must be retried without applying documents",
    );
}

export interface ResultDocumentApplicationHandoff {
  kind: "leased_result_document_apply";
  taskId: string;
  resultId: string;
  attemptId: string;
  documentDestination?: ResultDocumentDestination;
  goalDocumentManifest?: GoalDocumentManifestEntry[];
  goalDocumentActor?: GoalDocumentPublicationActor;
  proposalIds: string[];
  providerProposalIds: string[];
  repositoryMergeRequired: boolean;
}

export class ResultDocumentProposalConflictError extends Error {
  constructor(
    readonly conflict: {
      taskId: string;
      resultId: string;
      attemptId: string;
      proposalId: string;
      proposalRef: string;
      documentRef: string;
      documentId: string;
      expectedBaseRevisionId: string | null;
      goalTaskId?: string;
      expectedHeadProposalId?: string | null;
      currentHeadProposalId?: string | null;
      goalTipProposalRef?: string;
    },
  ) {
    super(
      conflict.goalTipProposalRef
        ? `document proposal base is no longer current; rebase onto goal tip ${conflict.goalTipProposalRef}`
        : "document proposal base is no longer current",
    );
    this.name = "ResultDocumentProposalConflictError";
  }
}

export type ResultDocumentApplicationPreflight =
  | { kind: "none" }
  | { kind: "native"; proposals: ProposalApplication[] }
  | { kind: "stage"; proposals: ProposalApplication[]; goal: DocumentGoalContext }
  | { kind: "handoff_required"; handoff: ResultDocumentApplicationHandoff };

export type ResultDocumentApplicationResult =
  | { kind: "none" }
  | { kind: "staged"; goalTaskId: string; proposalIds: string[] }
  | {
      kind: "applied";
      revisions: ResultDocumentAppliedRevision[];
    }
  | { kind: "handoff_required"; handoff: ResultDocumentApplicationHandoff };

/** One applied proposal: the accepted revision and the document's own project. */
export interface ResultDocumentAppliedRevision {
  proposalId: string;
  documentId: string;
  /** The document's project; a proposal may target another project of the account. */
  projectId: string;
  revisionId: string;
}

export const RESULT_DOCUMENT_LIBRARY_MOVE_RATIONALE =
  "Moved to the Library when its Result was accepted.";

export interface ApplyResultDocumentProposalsInput {
  taskId: string;
  resultId: string;
  attemptId: string;
  decidedByUserId: string | null;
  eventSource: "user" | "agent" | "system";
  eventAgentId: number | null;
}

export interface ResultDocumentProviderConfirmation {
  proposalId: string;
  documentId: string;
  revisionId: string;
  observationId: string | null;
  receiptId: string | null;
  kindOnly: boolean;
}

function requirePresent<T>(value: T | null | undefined, message: string): T {
  if (value === null || value === undefined) throw new McpToolError(message);
  return value;
}

function baseConflict(
  input: Pick<ApplyResultDocumentProposalsInput, "taskId" | "resultId" | "attemptId">,
  application: {
    document: DocumentRow;
    projectSlug: string;
    proposal: ProposalRow;
    baseVersion: number | null;
  },
  goalConflict: Pick<
    ResultDocumentProposalConflictError["conflict"],
    "goalTaskId" | "expectedHeadProposalId" | "currentHeadProposalId" | "goalTipProposalRef"
  > = {},
): ResultDocumentProposalConflictError {
  return new ResultDocumentProposalConflictError({
    taskId: input.taskId,
    resultId: input.resultId,
    attemptId: input.attemptId,
    proposalId: application.proposal.id,
    proposalRef: formatDocumentProposalRef(
      application.projectSlug,
      application.document.seq,
      application.proposal.number,
      application.baseVersion,
    ),
    documentRef: formatDocumentRef(application.projectSlug, application.document.seq),
    documentId: application.document.id,
    expectedBaseRevisionId: application.proposal.baseRevisionId,
    ...goalConflict,
  });
}

async function assertCurrentDocumentAuthority(
  tx: Tx,
  input: {
    accountId: string;
    taskProjectId: string;
    taskId: string;
    document: DocumentRow;
    edit: boolean;
  },
): Promise<void> {
  if (
    input.document.projectId === input.taskProjectId &&
    (!input.edit ||
      (input.document.placement === "task" && input.document.sourceTaskId === input.taskId))
  ) {
    return;
  }
  if (input.edit && (await hasGoalCreateHeadAuthority(tx, input.taskId, input.document))) return;
  const attachment = await resolveEffectiveDocumentAttachment(tx, {
    taskId: input.taskId,
    documentId: input.document.id,
    lock: true,
  });
  if (!attachment || (input.edit && attachment.agentAccess !== "edit")) {
    throw new McpToolError(
      input.edit
        ? "document proposal edit authority is no longer active"
        : "Result document source is no longer readable by this task",
    );
  }
}

async function assertCurrentCommittedSource(
  tx: Tx,
  item: Pick<
    typeof resultItems.$inferSelect,
    "registeredType" | "documentRevisionId" | "providerObservationId"
  >,
  document: DocumentRow,
): Promise<void> {
  if (item.registeredType === "document_revision") {
    if (
      item.documentRevisionId === null ||
      document.state !== "live" ||
      document.currentRevisionId !== item.documentRevisionId
    ) {
      throw new McpToolError("Result contains a required document source that is unavailable");
    }
    const [revision] = await tx
      .select({ id: documentRevisions.id })
      .from(documentRevisions)
      .where(
        and(
          eq(documentRevisions.documentId, document.id),
          eq(documentRevisions.id, item.documentRevisionId),
        ),
      )
      .for("share")
      .limit(1);
    if (!revision) {
      throw new McpToolError("Result contains a required document source that is unavailable");
    }
    return;
  }
  if (item.registeredType !== "provider_observation") return;
  if (item.providerObservationId === null || document.state !== "live") {
    throw new McpToolError("Result contains a required document source that is unavailable");
  }
  const [observation] = await tx
    .select({
      id: documentObservations.id,
      availability: documentObservations.availability,
      verifiedCurrentAt: documentObservations.verifiedCurrentAt,
      bindingState: documentBindings.state,
    })
    .from(documentObservations)
    .innerJoin(
      documentBindings,
      and(
        eq(documentBindings.id, documentObservations.bindingId),
        eq(documentBindings.documentId, documentObservations.documentId),
      ),
    )
    .where(
      and(
        eq(documentObservations.documentId, document.id),
        eq(documentObservations.id, item.providerObservationId),
      ),
    )
    .for("share")
    .limit(1);
  if (
    observation?.bindingState !== "live" ||
    observation.availability !== "available" ||
    observation.verifiedCurrentAt === null
  ) {
    throw new McpToolError("Result contains a required document source that is unavailable");
  }
}

async function readResultDocumentApplicationOwner(
  tx: Tx,
  input: Pick<ApplyResultDocumentProposalsInput, "taskId" | "resultId" | "attemptId">,
) {
  const [owner] = await tx
    .select({
      taskProjectId: tasks.projectId,
      task: tasks,
      effectPayload: sql<JsonValue | null>`(SELECT payload FROM task_effects WHERE task_id = ${input.taskId} AND target = ${input.attemptId} AND effect_kind = 'result_document_apply' AND result_document_execution_state IS DISTINCT FROM 'released' ORDER BY result_document_generation DESC NULLS LAST, created_at DESC, id DESC LIMIT 1)`,
      accountId: projects.accountId,
      cycle: resultAttempts.cycle,
      attemptState: resultAttempts.state,
      resultState: taskResults.state,
      currentAttemptId: taskResults.currentAttemptId,
      unsettledHeads: unsettledHeadsExistSql(tx, input.taskId),
    })
    .from(resultAttempts)
    .innerJoin(taskResults, eq(taskResults.id, resultAttempts.resultId))
    .innerJoin(tasks, eq(tasks.id, resultAttempts.taskId))
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(
      and(
        eq(resultAttempts.taskId, input.taskId),
        eq(resultAttempts.resultId, input.resultId),
        eq(resultAttempts.id, input.attemptId),
      ),
    )
    .for("update", { of: resultAttempts })
    .limit(1);
  if (
    owner?.resultState !== "open" ||
    owner.attemptState !== "submitted" ||
    owner.currentAttemptId !== input.attemptId
  ) {
    throw new McpToolError("Result attempt is stale");
  }

  const reviewedGoal = currentResultReviewDocumentGoal(tx, input.taskId);
  const documentGoal = reviewedGoal
    ? reviewedGoal.context
    : await resolveDocumentGoalContextFromTask(tx, owner.task);
  const goalContext =
    documentGoal && documentGoal.goalTaskId !== input.taskId ? documentGoal : null;
  const documentDestination: ResultDocumentDestination = goalContext
    ? { kind: "goal_stage", goalTaskId: goalContext.goalTaskId }
    : { kind: "global" };
  return { owner, documentGoal, goalContext, documentDestination };
}

const documentApplicationOwnerTransactions = new WeakMap<object, Tx>();
export async function prepareResultDocumentApplicationOwner(
  tx: Tx,
  input: Pick<ApplyResultDocumentProposalsInput, "taskId" | "resultId" | "attemptId">,
) {
  const value = await readResultDocumentApplicationOwner(tx, input);
  const proof = { ...value, ...input };
  documentApplicationOwnerTransactions.set(proof, tx);
  return proof;
}

/**
 * Lock and check the full document portion of an exact submitted Result. This
 * function performs no provider I/O and returns an explicit leased-engine
 * handoff when native atomic application cannot finish the Result.
 */
export async function preflightResultDocumentProposalApplicationInTransaction(
  rawTx: Tx,
  input: Pick<ApplyResultDocumentProposalsInput, "taskId" | "resultId" | "attemptId">,
  options: Readonly<{
    owner?: Awaited<ReturnType<typeof prepareResultDocumentApplicationOwner>>;
    collectCandidates?: ResultDocumentProposalCandidate[];
    providerReceiptOwnedProposalIds?: ReadonlySet<string>;
    collectApplications?: ProposalApplication[];
    forceHandoff?: boolean;
    documentDestination?: ResultDocumentDestination;
    goalDocumentManifest?: readonly GoalDocumentManifestEntry[];
    goalDocumentActor?: GoalDocumentPublicationActor;
    acceptingUserId?: string | null;
    additionalProposalIds?: readonly string[];
    /** Prepare only: preserve a matched merge and defer exact goal drift to its repair continuation. */
    collectGoalPublicationConflicts?: GoalDocumentPublicationConflictError[];
  }> = {},
): Promise<ResultDocumentApplicationPreflight> {
  const tx = rawTx;
  const proof = options.owner ?? (await prepareResultDocumentApplicationOwner(tx, input));
  if (
    documentApplicationOwnerTransactions.get(proof) !== tx ||
    proof.taskId !== input.taskId ||
    proof.resultId !== input.resultId ||
    proof.attemptId !== input.attemptId
  )
    throw new Error("Document application owner belongs to another transaction or attempt");
  const { owner, goalContext, documentDestination } = proof;
  assertResultDocumentDestination(options.documentDestination, documentDestination);
  if (goalContext) await assertGoalDocumentStagingOpen(tx, goalContext);

  const items = await tx
    .select({
      id: resultItems.id,
      position: resultItems.position,
      registeredType: resultItems.registeredType,
      documentId: resultItems.documentId,
      documentProposalId: resultItems.documentProposalId,
      documentRevisionId: resultItems.documentRevisionId,
      providerObservationId: resultItems.providerObservationId,
      snapshotProviderReceipt: resultItems.snapshotProviderReceipt,
    })
    .from(resultItems)
    .where(and(eq(resultItems.attemptId, input.attemptId), eq(resultItems.role, "primary")))
    .orderBy(asc(resultItems.position), asc(resultItems.id))
    .for("update");
  // An empty repository snapshot is never published, so there is no merge for
  // its documents to wait on.
  const repositoryMergeRequired = items.some(
    (item) =>
      item.registeredType === "repository_snapshot" &&
      !isEmptyRepositoryReceipt(item.snapshotProviderReceipt),
  );
  const publication = options.goalDocumentManifest
    ? {
        goalDocumentManifest: [...options.goalDocumentManifest],
        goalDocumentActor: options.goalDocumentActor,
      }
    : await discoverGoalDocumentPublication(
        tx,
        {
          ...input,
          acceptingUserId: options.acceptingUserId ?? null,
        },
        { kind: owner.task.kind, cycle: owner.cycle, effectPayload: owner.effectPayload },
      );
  const goalDocumentManifest = publication.goalDocumentManifest.map((entry) => ({ ...entry }));
  const goalDocumentActor = publication.goalDocumentActor;
  if (goalDocumentManifest.length) {
    if (!goalDocumentActor) throw new McpToolError(formatGoalDocumentPublicationRefusal("actor"));
    await assertGoalDocumentPublicationActor(tx, {
      taskId: input.taskId,
      attemptId: input.attemptId,
      actor: goalDocumentActor,
      lock: true,
    });
  }

  for (const entry of goalDocumentManifest) {
    const explicit = items.find(
      (item) => item.registeredType === "document_proposal" && item.documentId === entry.documentId,
    );
    if (explicit?.documentProposalId && explicit.documentProposalId !== entry.proposalId) {
      if (
        entry.publicationProposalId &&
        entry.publicationProposalId !== explicit.documentProposalId
      )
        throw new McpToolError(formatGoalDocumentPublicationRefusal("selection"));
      entry.publicationProposalId = explicit.documentProposalId;
    }
  }
  const publicationFields = goalDocumentManifest.length
    ? { goalDocumentManifest, goalDocumentActor }
    : {};
  const candidates = await collectResultDocumentProposalCandidates(
    tx,
    input.attemptId,
    [
      ...(options.additionalProposalIds ?? []),
      ...goalDocumentManifest.map(goalDocumentSelectedProposalId),
    ],
    { items, effectPayload: owner.effectPayload },
  );
  options.collectCandidates?.push(...candidates);
  const proposalDocumentIds = new Set(candidates.map((candidate) => candidate.documentId));
  if (proposalDocumentIds.size !== candidates.length)
    throw new McpToolError("Result requires one final proposal per document");
  for (const candidate of candidates)
    if (candidate.itemId === null) {
      items.push({
        id: `head:${candidate.proposalId}`,
        position: items.length,
        registeredType: "document_proposal",
        documentId: candidate.documentId,
        documentProposalId: candidate.proposalId,
        documentRevisionId: null,
        providerObservationId: null,
        snapshotProviderReceipt: null,
      });
    }
  // Memory Phase A precedes global base validation and all document writes.
  // Goal publication freezes document/head identities before handing off this phase.
  const memoryPending = owner.unsettledHeads;
  const memoryApplicationHandoff = async (): Promise<ResultDocumentApplicationPreflight> => {
    const proposals = items.filter((item) => item.registeredType === "document_proposal");
    const docIds = proposals.flatMap((item) => item.documentId ?? []);
    const bound = docIds.length
      ? await tx
          .select({ documentId: documentBindings.documentId })
          .from(documentBindings)
          .where(
            and(inArray(documentBindings.documentId, docIds), eq(documentBindings.state, "live")),
          )
      : [];
    const providers = new Set(bound.map((row) => row.documentId));
    return {
      kind: "handoff_required",
      handoff: {
        kind: "leased_result_document_apply",
        ...input,
        documentDestination,
        ...publicationFields,
        proposalIds: proposals.flatMap((item) => item.documentProposalId ?? []),
        providerProposalIds:
          documentDestination.kind === "goal_stage"
            ? []
            : proposals.flatMap((item) =>
                item.documentId && providers.has(item.documentId)
                  ? (item.documentProposalId ?? [])
                  : [],
              ),
        repositoryMergeRequired,
      },
    };
  };
  if (memoryPending && !goalDocumentManifest.length) return memoryApplicationHandoff();
  const documentItems = items.filter((item) =>
    ["document_revision", "document_proposal", "provider_observation"].includes(
      item.registeredType,
    ),
  );
  for (const item of documentItems) {
    if (item.documentId === null) {
      throw new McpToolError("Result contains a required document source that is unavailable");
    }
  }
  const memoryHandoff = options.forceHandoff ?? false;
  if (documentItems.length === 0)
    return memoryHandoff
      ? {
          kind: "handoff_required",
          handoff: {
            kind: "leased_result_document_apply",
            ...input,
            documentDestination,
            ...publicationFields,
            proposalIds: [],
            providerProposalIds: [],
            repositoryMergeRequired,
          },
        }
      : { kind: "none" };

  const documentIds = [
    ...new Set(
      documentItems.map((item) =>
        requirePresent(
          item.documentId,
          "Result contains a required document source that is unavailable",
        ),
      ),
    ),
  ].sort();
  // Entry prelocks establish provider authority before task ownership.
  // Bindings take confirmation's final mode before their documents.
  await tx
    .select({ id: documentBindings.id })
    .from(documentBindings)
    .where(inArray(documentBindings.documentId, documentIds))
    .orderBy(asc(documentBindings.id))
    .for("update");
  const lockedDocuments = await tx
    .select({ document: documents, projectSlug: projects.slug, accountId: projects.accountId })
    .from(documents)
    .innerJoin(projects, eq(projects.id, documents.projectId))
    .where(inArray(documents.id, documentIds))
    .orderBy(asc(documents.id))
    .for("update", { of: documents });
  const documentById = new Map(lockedDocuments.map((row) => [row.document.id, row]));
  if (documentById.size !== documentIds.length) {
    throw new McpToolError("Result contains a required document source that is unavailable");
  }

  for (const item of documentItems) {
    const locked = documentById.get(
      requirePresent(
        item.documentId,
        "Result contains a required document source that is unavailable",
      ),
    );
    if (!locked || locked.accountId !== owner.accountId)
      throw new McpToolError("Result contains a required document source that is unavailable");
    if (!goalDocumentManifest.some((entry) => entry.documentId === locked.document.id))
      await assertCurrentDocumentAuthority(tx, {
        accountId: owner.accountId,
        taskProjectId: owner.taskProjectId,
        taskId: input.taskId,
        document: locked.document,
        edit: item.registeredType === "document_proposal",
      });
  }

  if (goalContext) await lockGoalDocumentHeads(tx, goalContext.goalTaskId, documentIds);
  if (goalDocumentManifest.length) {
    if (!goalDocumentActor) throw new McpToolError(formatGoalDocumentPublicationRefusal("actor"));
    await assertGoalDocumentPublicationManifest(tx, input.taskId, goalDocumentManifest);
  }
  if (memoryPending) return memoryApplicationHandoff();
  const proposalItems = documentItems.filter((item) => item.registeredType === "document_proposal");
  const proposalIds = proposalItems.flatMap((item) => item.documentProposalId ?? []).sort();
  if (proposalIds.length !== proposalItems.length) {
    throw new McpToolError("Result contains a required document source that is unavailable");
  }
  const lockedProposals =
    proposalIds.length === 0
      ? []
      : await tx
          .select()
          .from(documentProposals)
          .where(inArray(documentProposals.id, proposalIds))
          .orderBy(asc(documentProposals.id))
          .for("update");
  const proposalById = new Map(lockedProposals.map((proposal) => [proposal.id, proposal]));

  const applications: ProposalApplication[] = [];
  for (const item of documentItems) {
    const documentId = requirePresent(
      item.documentId,
      "Result contains a required document source that is unavailable",
    );
    const locked = documentById.get(documentId);
    if (!locked || locked.accountId !== owner.accountId) {
      throw new McpToolError("Result contains a required document source that is unavailable");
    }
    if (item.registeredType !== "document_proposal") {
      await assertCurrentCommittedSource(tx, item, locked.document);
      continue;
    }
    const proposalId = requirePresent(
      item.documentProposalId,
      "Result contains a required document source that is unavailable",
    );
    const proposal = proposalById.get(proposalId);
    const goalDocumentEntry = goalDocumentManifest.find(
      (entry) =>
        entry.documentId === documentId && goalDocumentSelectedProposalId(entry) === proposalId,
    );

    if (
      !proposal ||
      proposal.documentId !== locked.document.id ||
      proposal.documentProjectId !== locked.document.projectId ||
      proposal.accountId !== owner.accountId ||
      proposal.taskProjectId !== owner.taskProjectId ||
      // A post-merge repair replacement carries proposals from the merged cycle.
      (!goalDocumentEntry &&
        (proposal.taskId !== input.taskId || proposal.taskCycle > owner.cycle)) ||
      (proposal.state !== "pending" &&
        !(
          (goalContext || goalDocumentEntry) &&
          (proposal.state === "staged" || proposal.state === "conflicted")
        )) ||
      proposal.appliedRevisionId !== null ||
      (proposal.state === "pending" && proposal.decidedAt !== null) ||
      proposal.kind === null ||
      (!goalDocumentEntry && proposal.createdByAgentId === null)
    ) {
      throw new McpToolError("document proposal is no longer pending for this Result attempt");
    }
    if (
      goalDocumentEntry &&
      (proposal.state === "staged"
        ? proposal.id !== goalDocumentEntry.proposalId
        : proposal.state !== "pending" ||
          proposal.taskId !== input.taskId ||
          proposal.taskCycle !== owner.cycle ||
          proposal.baseProposalId !== goalDocumentEntry.proposalId)
    )
      throw new McpToolError(formatGoalDocumentPublicationRefusal("base"));
    if (goalDocumentEntry && proposal.id !== goalDocumentEntry.proposalId) {
      const tip = await loadGoalDocumentTip(tx, input.taskId, locked.document.id);
      if (
        !tip ||
        (proposal.baseRevisionId !== tip.proposal.baseRevisionId &&
          !(await admitsGoalDocumentPublicationRepair(tx, {
            taskId: input.taskId,
            head: tip.head,
            document: locked.document,
            baseRevisionId: proposal.baseRevisionId,
            baseProposalId: proposal.baseProposalId,
            receiptOwned: options.providerReceiptOwnedProposalIds?.has(proposal.id) === true,
          })))
      )
        throw new McpToolError(formatGoalDocumentPublicationRefusal("base"));
    }
    const [kind] = await tx
      .select({ name: documentKinds.name })
      .from(documentKinds)
      .where(
        and(
          eq(documentKinds.projectId, locked.document.projectId),
          eq(documentKinds.name, proposal.kind),
        ),
      )
      .for("share")
      .limit(1);
    if (!kind) throw new McpToolError(`unknown document kind "${proposal.kind}" at approval`);

    const [binding] = await tx
      .select({ id: documentBindings.id })
      .from(documentBindings)
      .where(
        and(
          eq(documentBindings.documentId, locked.document.id),
          eq(documentBindings.state, "live"),
        ),
      )
      .for("share")
      .limit(1);
    const providerReceiptOwnsApplication =
      binding !== undefined && options.providerReceiptOwnedProposalIds?.has(proposal.id) === true;
    let baseVersion: number | null = null;
    if (proposal.baseRevisionId !== null) {
      const [base] = await tx
        .select({ version: documentRevisions.version })
        .from(documentRevisions)
        .where(
          and(
            eq(documentRevisions.documentId, locked.document.id),
            eq(documentRevisions.id, proposal.baseRevisionId),
          ),
        )
        .limit(1);
      if (!base) throw new McpToolError("Result document base is unavailable");
      baseVersion = base.version;
    }
    if (goalContext) {
      const tip = await loadGoalDocumentTip(tx, goalContext, locked.document.id);
      const replay =
        proposal.state === "staged" &&
        tip &&
        (await goalDocumentProposalInLineage(tx, tip, proposal.id));
      if (!replay) {
        if (proposal.state === "staged")
          throw new McpToolError("staged proposal is not part of this goal");
        try {
          if (tip && proposal.baseRevisionId !== tip.proposal.baseRevisionId)
            throw new McpToolError(formatGoalDocumentPublicationRefusal("base"));
          assertGoalBaseCurrent(proposal, tip?.head ?? null, locked.document);
        } catch {
          throw baseConflict(
            input,
            { document: locked.document, projectSlug: locked.projectSlug, proposal, baseVersion },
            {
              goalTaskId: goalContext.goalTaskId,
              expectedHeadProposalId: proposal.baseProposalId,
              currentHeadProposalId: tip?.proposal.id ?? null,
              ...(tip
                ? {
                    goalTipProposalRef: await goalDocumentTipRef(
                      tx,
                      tip,
                      locked.projectSlug,
                      locked.document.seq,
                    ),
                  }
                : {}),
            },
          );
        }
        if (proposal.state === "conflicted")
          throw new McpToolError("document proposal is no longer pending for this Result attempt");
      }
    } else if (
      proposal.baseRevisionId === null
        ? locked.document.state !== "reserved" || locked.document.currentRevisionId !== null
        : locked.document.state !== "live" ||
          (!providerReceiptOwnsApplication &&
            locked.document.currentRevisionId !== proposal.baseRevisionId)
    ) {
      if (goalDocumentEntry) {
        const conflict = new GoalDocumentPublicationConflictError({
          taskId: input.taskId,
          resultId: input.resultId,
          attemptId: input.attemptId,
          entry: goalDocumentEntry,
          currentRevisionId: locked.document.currentRevisionId,
        });
        if (!options.collectGoalPublicationConflicts) throw conflict;
        options.collectGoalPublicationConflicts.push(conflict);
      } else {
        throw baseConflict(input, {
          document: locked.document,
          projectSlug: locked.projectSlug,
          proposal,
          baseVersion,
        });
      }
    }
    applications.push({
      itemId: item.id,
      document: locked.document,
      projectSlug: locked.projectSlug,
      proposal,
      baseVersion,
      providerBindingId: binding?.id ?? null,
      attemptCycle: owner.cycle,
      ...(goalDocumentEntry
        ? {
            goalDocumentEntry,
            goalDocumentActor,
            goalAttribution: await goalDocumentPublicationAttribution(
              tx,
              proposal,
              locked.document,
            ),
          }
        : {}),
    });
  }

  options.collectApplications?.push(...applications);
  if (applications.length === 0 && !memoryHandoff) return { kind: "none" };
  if (goalContext && !memoryHandoff)
    return { kind: "stage", proposals: applications, goal: goalContext };
  const providerProposalIds =
    documentDestination.kind === "goal_stage"
      ? []
      : applications
          .filter((application) => application.providerBindingId !== null)
          .map((application) => application.proposal.id);

  if (
    memoryHandoff ||
    goalDocumentManifest.length > 0 ||
    providerProposalIds.length > 0 ||
    repositoryMergeRequired
  ) {
    return {
      kind: "handoff_required",
      handoff: {
        kind: "leased_result_document_apply",
        taskId: input.taskId,
        resultId: input.resultId,
        attemptId: input.attemptId,
        documentDestination,
        ...publicationFields,
        proposalIds: applications.map((application) => application.proposal.id),
        providerProposalIds,
        repositoryMergeRequired,
      },
    };
  }
  return { kind: "native", proposals: applications };
}

/** Persist a strict-base conflict after the accepting transaction rolls back. */
export async function recordResultDocumentProposalConflict(
  db: AppDb,
  error: ResultDocumentProposalConflictError,
): Promise<boolean> {
  const prepared = await prepareResultReviewTransaction(db, {
    ...error.conflict,
    decision: "accept",
  });
  const changedDocumentId = await db.transaction(async (tx) => {
    const input = error.conflict;
    await prelockResultReviewTransaction(tx, prepared);
    await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(eq(tasks.id, input.taskId))
      .for(TASK_ROW_LOCK);
    const [owner] = await tx
      .select({
        currentAttemptId: taskResults.currentAttemptId,
        resultState: taskResults.state,
        attemptState: resultAttempts.state,
      })
      .from(resultAttempts)
      .innerJoin(taskResults, eq(taskResults.id, resultAttempts.resultId))
      .where(
        and(
          eq(resultAttempts.taskId, input.taskId),
          eq(resultAttempts.resultId, input.resultId),
          eq(resultAttempts.id, input.attemptId),
        ),
      )
      .for("update", { of: resultAttempts })
      .limit(1);
    if (
      owner?.resultState !== "open" ||
      owner.attemptState !== "submitted" ||
      owner.currentAttemptId !== input.attemptId
    ) {
      return null;
    }
    const [document] = await tx
      .select({
        currentRevisionId: documents.currentRevisionId,
        state: documents.state,
        version: documents.version,
        seq: documents.seq,
        projectSlug: projects.slug,
      })
      .from(documents)
      .innerJoin(projects, eq(projects.id, documents.projectId))
      .where(eq(documents.id, input.documentId))
      .for("update", { of: documents })
      .limit(1);
    if (!document) return null;
    if (input.goalTaskId) {
      const context = await resolveDocumentGoalContext(tx, input.taskId);
      if (context?.goalTaskId !== input.goalTaskId) return null;
      await lockGoalDocumentHeads(tx, input.goalTaskId, [input.documentId]);
      const tip = await loadGoalDocumentTip(tx, input.goalTaskId, input.documentId);
      if (tip?.proposal.id === input.expectedHeadProposalId) return null;
      if (
        !tip &&
        input.expectedHeadProposalId === null &&
        document.currentRevisionId === input.expectedBaseRevisionId
      )
        return null;
      input.currentHeadProposalId = tip?.proposal.id ?? null;
      input.goalTipProposalRef = tip
        ? await goalDocumentTipRef(tx, tip, document.projectSlug, document.seq)
        : undefined;
    }
    const [proposal] = await tx
      .select({ state: documentProposals.state })
      .from(documentProposals)
      .where(
        and(
          eq(documentProposals.id, input.proposalId),
          eq(documentProposals.documentId, input.documentId),
        ),
      )
      .for("update")
      .limit(1);
    if (
      (proposal?.state !== "pending" && proposal?.state !== "conflicted") ||
      (!input.goalTaskId &&
        (input.expectedBaseRevisionId === null
          ? document.state === "reserved" && document.currentRevisionId === null
          : document.state === "live" &&
            document.currentRevisionId === input.expectedBaseRevisionId))
    ) {
      return null;
    }
    if (proposal.state === "conflicted") {
      const [recorded] = await tx
        .select({ id: events.id })
        .from(events)
        .where(
          and(
            eq(events.taskId, input.taskId),
            eq(
              events.dedupeKey,
              `result-document-application:${input.attemptId}:${input.proposalId}:conflict`,
            ),
          ),
        )
        .limit(1);
      return recorded ? input.documentId : null;
    }
    const changed = await tx
      .update(documentProposals)
      .set({ state: "conflicted", decidedAt: new Date() })
      .where(
        and(
          eq(documentProposals.id, input.proposalId),
          eq(documentProposals.state, "pending"),
          isNull(documentProposals.appliedRevisionId),
          isNull(documentProposals.decidedAt),
        ),
      )
      .returning({ id: documentProposals.id });
    if (changed.length !== 1) return null;
    const currentRevisionRef =
      document.state === "live" && document.version !== null
        ? formatDocumentRevisionRef(document.projectSlug, document.seq, document.version)
        : null;
    await insertTaskEventRowIfAbsent(tx, {
      taskId: input.taskId,
      agentId: null,
      eventType: "ResultDocumentProposalConflict",
      source: "system",
      dedupeKey: `result-document-application:${input.attemptId}:${input.proposalId}:conflict`,
      payload: {
        type: "ResultDocumentProposalConflict",
        resultId: input.resultId,
        attemptId: input.attemptId,
        proposalRef: input.proposalRef,
        currentRevisionRef,
      },
    });
    return input.documentId;
  });
  if (changedDocumentId !== null) {
    await publishDocumentTaskChanges(db, {
      documentIds: [changedDocumentId],
      sources: ["document_proposals"],
    });
  }
  return changedDocumentId !== null;
}

/**
 * Attempts whose changes are still being applied: each has a
 * `result_document_apply` effect that has not settled. The web Result view and
 * the Slack card both read "Applying changes" from this.
 */
export async function activeResultDocumentApplicationAttemptIds(
  db: AppDb | Tx,
  input: { taskId: string; attemptIds: readonly string[] },
): Promise<Set<string>> {
  if (input.attemptIds.length === 0) return new Set();
  const rows = await db
    .select({ attemptId: taskEffects.target })
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.taskId, input.taskId),
        eq(taskEffects.effectKind, "result_document_apply"),
        inArray(taskEffects.target, [...input.attemptIds]),
        sql`(${taskEffects.resultDocumentExecutionState} IN ('not_started', 'started') OR (${taskEffects.resultDocumentExecutionState} IS NULL AND (${taskEffects.state} IN ('pending', 'leased', 'ambiguous', 'dead') OR (${taskEffects.state} = 'succeeded' AND EXISTS (SELECT 1 FROM result_attempts application_attempt WHERE application_attempt.id = ${taskEffects.target} AND application_attempt.state <> 'accepted')))))`,
      ),
    );
  return new Set(rows.map((row) => row.attemptId));
}

export interface ResultDocumentApplicationRow {
  documentId: string | null;
  projectId: string;
}

/** The attempt's proposal documents; inside the acceptance transaction for its publication. */
export async function readResultDocumentApplicationRows(
  db: AppDb | Tx,
  attemptId: string,
): Promise<ResultDocumentApplicationRow[]> {
  const rows = await db.execute<{ documentId: string | null; projectId: string | null }>(sql`
    WITH candidates AS (
      SELECT i.document_proposal_id AS proposal_id FROM result_items i
      WHERE i.attempt_id = ${attemptId} AND i.role = 'primary'
        AND i.registered_type = 'document_proposal'
      UNION
      SELECT ids.value #>> '{}' FROM task_effects e
      JOIN result_attempts a ON a.id = e.target AND a.task_id = e.task_id
      CROSS JOIN LATERAL jsonb_array_elements(
        CASE WHEN jsonb_typeof(e.payload->'proposalIds') = 'array'
          THEN e.payload->'proposalIds' ELSE '[]'::jsonb END
      ) ids(value)
      WHERE e.target = ${attemptId} AND e.effect_kind = 'result_document_apply' AND e.result_document_execution_state IS DISTINCT FROM 'released'
        AND jsonb_typeof(ids.value) = 'string'
    )
    SELECT DISTINCT d.id AS "documentId", d.project_id AS "projectId"
    FROM candidates c LEFT JOIN document_proposals p ON p.id = c.proposal_id
    LEFT JOIN documents d ON d.id = p.document_id
  `);
  return rows.rows.map((row) => ({
    documentId: requirePresent(row.documentId, "Frozen Result document proposal is unavailable"),
    projectId: requirePresent(row.projectId, "Frozen Result document proposal is unavailable"),
  }));
}

export async function publishResultDocumentApplicationChanges(
  db: AppDb,
  attemptId: string,
): Promise<void> {
  await publishResultDocumentApplicationRows(
    db,
    await readResultDocumentApplicationRows(db, attemptId),
  );
}

/** Publish an accepted attempt's document changes from its proposal rows. */
export async function publishResultDocumentApplicationRows(
  db: AppDb,
  rows: readonly ResultDocumentApplicationRow[],
): Promise<void> {
  const documentIds = rows.flatMap((row) => row.documentId ?? []);
  if (documentIds.length === 0) return;
  for (const projectId of [...new Set(rows.map((row) => row.projectId))].sort()) {
    await publishDocumentChanged(db, projectId);
  }
  await publishDocumentTaskChanges(db, {
    documentIds,
    sources: ["documents", "document_revisions", "document_changelog", "document_proposals"],
  });
}

/** Apply every native proposal and its audit facts inside the caller's acceptance transaction. */
export async function applyResultDocumentProposalsInTransaction(
  tx: Tx,
  input: ApplyResultDocumentProposalsInput,
  options: Readonly<{
    providerConfirmations?: readonly ResultDocumentProviderConfirmation[];
    documentDestination?: ResultDocumentDestination;
    goalDocumentManifest?: readonly GoalDocumentManifestEntry[];
    goalDocumentActor?: GoalDocumentPublicationActor;
    acceptingUserId?: string | null;
    repositoryMergeSatisfied?: boolean;
    /**
     * Slack task acceptance: every applied proposal document placed on the
     * accepting task moves to the Library in this transaction. Documents in
     * the Library or placed on another task keep their placement.
     */
    moveToLibrary?: boolean;
  }> = {},
): Promise<ResultDocumentApplicationResult> {
  const providerConfirmations = options.providerConfirmations;
  const receiptOwnedProposalIds = new Set(
    providerConfirmations?.flatMap((confirmation) =>
      confirmation.receiptId === null ? [] : [confirmation.proposalId],
    ) ?? [],
  );
  const applications: ProposalApplication[] = [];
  const preflight = await preflightResultDocumentProposalApplicationInTransaction(tx, input, {
    providerReceiptOwnedProposalIds: receiptOwnedProposalIds,
    collectApplications: applications,
    forceHandoff: providerConfirmations !== undefined,
    documentDestination: options.documentDestination,
    goalDocumentManifest: options.goalDocumentManifest,
    goalDocumentActor: options.goalDocumentActor,
    acceptingUserId: input.decidedByUserId,
  });
  const stagingGoal =
    preflight.kind === "stage"
      ? preflight.goal
      : preflight.kind === "handoff_required" &&
          preflight.handoff.documentDestination?.kind === "goal_stage" &&
          providerConfirmations !== undefined
        ? await resolveDocumentGoalContext(tx, input.taskId)
        : null;
  if (stagingGoal) {
    if (await hasUnsettledHeads(tx, input.taskId))
      throw new McpToolError("Result memories are not settled");
    if (providerConfirmations && providerConfirmations.length > 0)
      throw new McpToolError("Goal-staged documents cannot have provider confirmations");
    await stageProposalsAtGoalInTransaction(tx, {
      goal: stagingGoal,
      proposalIds: applications.map((application) => application.proposal.id),
    });
    return {
      kind: "staged",
      goalTaskId: stagingGoal.goalTaskId,
      proposalIds: applications.map((application) => application.proposal.id),
    };
  }
  if (providerConfirmations === undefined) {
    if (preflight.kind === "stage")
      throw new McpToolError("Goal document staging destination is unavailable");
    if (preflight.kind !== "native") return preflight;
  } else {
    if (
      preflight.kind !== "handoff_required" ||
      (preflight.handoff.repositoryMergeRequired &&
        preflight.handoff.proposalIds.length > 0 &&
        !options.repositoryMergeSatisfied)
    ) {
      throw new McpToolError("Result provider document application ownership changed");
    }
    const providerProposalIds = applications
      .filter((application) => application.providerBindingId !== null)
      .map((application) => application.proposal.id);
    if (
      providerConfirmations.length !== providerProposalIds.length ||
      providerConfirmations.some(
        (confirmation, index) => confirmation.proposalId !== providerProposalIds[index],
      )
    ) {
      throw new McpToolError("Result provider document confirmations changed");
    }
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
  if (!started.inserted && providerConfirmations === undefined) {
    throw new McpToolError(RESULT_DOCUMENT_APPLICATION_ALREADY_STARTED_MESSAGE);
  }

  const revisions: ResultDocumentAppliedRevision[] = [];
  const appliedEvents: Parameters<typeof insertTaskEventRowsIfAbsent>[1][number][] = [];
  for (const application of applications) {
    const confirmation = providerConfirmations?.find(
      (candidate) => candidate.proposalId === application.proposal.id,
    );
    const moveToLibrary =
      options.moveToLibrary === true &&
      application.document.placement === "task" &&
      application.document.taskId === input.taskId;
    let committedRevisionId: string;
    let committedRevisionVersion: number;
    if (application.providerBindingId === null) {
      const committed = await applyNativeDocumentProposalSnapshotInTransaction(tx, {
        documentId: application.document.id,
        baseRevisionId: application.proposal.baseRevisionId,
        title: application.proposal.title,
        kind: requirePresent(application.proposal.kind, "document proposal kind is unavailable"),
        canonicalMarkdown: application.proposal.canonicalMarkdown,
        rationale: application.proposal.rationale,
        actingTaskId: input.taskId,
        moveToLibrary,
        authorAgentId: application.goalDocumentEntry
          ? application.proposal.createdByAgentId
          : requirePresent(
              application.proposal.createdByAgentId,
              "document proposal author is unavailable",
            ),
        ...(application.goalDocumentEntry
          ? {
              proposalAttribution: {
                ...(application.goalAttribution ?? {
                  creatorWireName: application.proposal.createdByAgentWireName,
                  sourceTaskNumber: application.document.sourceTaskNumber,
                  sourceTaskTitle: application.document.sourceTaskTitle,
                }),
                acceptingUserId: input.decidedByUserId,
              },
            }
          : {}),
      });
      committedRevisionId = committed.revision.id;
      committedRevisionVersion = committed.revision.version;
    } else if (confirmation?.kindOnly) {
      if (
        confirmation.documentId !== application.document.id ||
        confirmation.revisionId !== application.proposal.baseRevisionId ||
        confirmation.observationId === null ||
        confirmation.receiptId !== null
      ) {
        throw new McpToolError("Result provider kind confirmation conflicts");
      }
      const [authority] = await tx
        .select({ bindingId: documentBindings.id })
        .from(documentBindings)
        .innerJoin(
          accountIntegrations,
          eq(accountIntegrations.id, documentBindings.accountIntegrationId),
        )
        .innerJoin(
          projectIntegrations,
          eq(projectIntegrations.id, documentBindings.projectIntegrationId),
        )
        .innerJoin(
          integrationEntities,
          eq(integrationEntities.id, documentBindings.integrationEntityId),
        )
        .innerJoin(
          agents,
          eq(
            agents.id,
            application.goalDocumentActor?.agentId ??
              requirePresent(
                application.proposal.createdByAgentId,
                "document proposal author is unavailable",
              ),
          ),
        )
        .where(
          and(
            eq(documentBindings.id, application.providerBindingId),
            eq(documentBindings.projectId, application.document.projectId),
            eq(documentBindings.documentId, application.document.id),
            eq(documentBindings.state, "live"),
            eq(documentBindings.currentObservationId, confirmation.observationId),
            eq(documentBindings.lifecycleRevision, accountIntegrations.lifecycleRevision),
            eq(documentBindings.projectBindingRevision, projectIntegrations.bindingRevision),
            eq(projectIntegrations.projectId, application.document.projectId),
            isNull(accountIntegrations.disabledAt),
            isNull(projectIntegrations.disabledAt),
            eq(integrationEntities.availability, "available"),
            eq(
              agents.taskId,
              application.goalDocumentEntry?.goalTaskId ?? application.proposal.taskId ?? "",
            ),
          ),
        )
        .for("update", {
          of: [
            documentBindings,
            accountIntegrations,
            projectIntegrations,
            integrationEntities,
            agents,
          ],
        })
        .limit(1);
      if (!authority) {
        throw new McpToolError("provider document kind authority changed before acceptance");
      }
      const committed = await applyNativeDocumentProposalSnapshotInTransaction(tx, {
        documentId: application.document.id,
        baseRevisionId: application.proposal.baseRevisionId,
        title: application.proposal.title,
        kind: requirePresent(application.proposal.kind, "document proposal kind is unavailable"),
        canonicalMarkdown: application.proposal.canonicalMarkdown,
        rationale: application.proposal.rationale,
        actingTaskId: input.taskId,
        moveToLibrary,
        authorAgentId: application.goalDocumentEntry
          ? application.proposal.createdByAgentId
          : requirePresent(
              application.proposal.createdByAgentId,
              "document proposal author is unavailable",
            ),
        ...(application.goalDocumentEntry
          ? {
              proposalAttribution: {
                ...(application.goalAttribution ?? {
                  creatorWireName: application.proposal.createdByAgentWireName,
                  sourceTaskNumber: application.document.sourceTaskNumber,
                  sourceTaskTitle: application.document.sourceTaskTitle,
                }),
                acceptingUserId: input.decidedByUserId,
              },
            }
          : {}),
        providerKindOnly: {
          excludedResultAttemptId: input.attemptId,
          bindingId: application.providerBindingId,
          baseObservationId: confirmation.observationId,
        },
      });
      committedRevisionId = committed.revision.id;
      committedRevisionVersion = committed.revision.version;
    } else {
      if (
        !confirmation ||
        confirmation.documentId !== application.document.id ||
        confirmation.observationId === null ||
        confirmation.receiptId === null
      ) {
        throw new McpToolError("Result provider confirmation is unavailable");
      }
      const [confirmed] = await tx
        .select({
          receiptId: integrationActionReceipts.id,
          observationId: documentObservations.id,
          revisionId: documentRevisions.id,
          revisionVersion: documentRevisions.version,
          revisionTitle: documentRevisions.title,
          revisionKind: documentRevisions.kind,
          revisionBody: documentRevisions.canonicalMarkdown,
          currentRevisionId: documents.currentRevisionId,
          currentObservationId: documentBindings.currentObservationId,
        })
        .from(integrationActionReceipts)
        .innerJoin(
          documentObservations,
          eq(documentObservations.id, integrationActionReceipts.resultingObservationId),
        )
        .innerJoin(documentRevisions, eq(documentRevisions.id, confirmation.revisionId))
        .innerJoin(documents, eq(documents.id, application.document.id))
        .innerJoin(documentBindings, eq(documentBindings.id, application.providerBindingId))
        .innerJoin(
          accountIntegrations,
          eq(accountIntegrations.id, integrationActionReceipts.accountIntegrationId),
        )
        .innerJoin(
          projectIntegrations,
          eq(projectIntegrations.id, integrationActionReceipts.projectIntegrationId),
        )
        .innerJoin(
          integrationEntities,
          eq(integrationEntities.id, integrationActionReceipts.integrationEntityId),
        )
        .innerJoin(agents, eq(agents.id, integrationActionReceipts.authorizingAgentId))
        .where(
          and(
            eq(integrationActionReceipts.id, confirmation.receiptId),
            eq(integrationActionReceipts.state, "confirmed"),
            eq(
              integrationActionReceipts.idempotencyKey,
              resultDocumentApplicationActionId(
                input.attemptId,
                application.proposal.id,
                application.goalDocumentEntry,
              ),
            ),
            eq(integrationActionReceipts.providerOperation, "document_write"),
            eq(integrationActionReceipts.projectId, application.document.projectId),
            eq(integrationActionReceipts.accountId, application.proposal.accountId),
            eq(
              integrationActionReceipts.taskId,
              application.goalDocumentEntry?.goalTaskId ?? application.proposal.taskId ?? "",
            ),
            eq(
              integrationActionReceipts.taskCycle,
              application.goalDocumentActor?.cycle ?? application.attemptCycle,
            ),
            eq(
              integrationActionReceipts.authorizingAgentId,
              application.goalDocumentActor?.agentId ?? application.proposal.createdByAgentId ?? 0,
            ),
            eq(integrationActionReceipts.documentBindingId, application.providerBindingId),
            eq(
              integrationActionReceipts.baseDocumentRevisionId,
              application.proposal.baseRevisionId ?? "",
            ),
            eq(integrationActionReceipts.resultingObservationId, confirmation.observationId),
            eq(documentObservations.bindingId, application.providerBindingId),
            eq(documentObservations.documentId, application.document.id),
            eq(documentObservations.documentRevisionId, confirmation.revisionId),
            eq(documentObservations.availability, "available"),
            eq(documentRevisions.documentId, application.document.id),
            eq(documents.currentRevisionId, confirmation.revisionId),
            eq(documentBindings.currentObservationId, confirmation.observationId),
            eq(documentBindings.state, "live"),
            eq(documentBindings.accountIntegrationId, accountIntegrations.id),
            eq(documentBindings.projectIntegrationId, projectIntegrations.id),
            eq(documentBindings.integrationEntityId, integrationEntities.id),
            eq(documentBindings.lifecycleRevision, accountIntegrations.lifecycleRevision),
            eq(documentBindings.projectBindingRevision, projectIntegrations.bindingRevision),
            isNull(accountIntegrations.disabledAt),
            isNull(projectIntegrations.disabledAt),
            eq(integrationEntities.availability, "available"),
            eq(
              agents.taskId,
              application.goalDocumentEntry?.goalTaskId ?? application.proposal.taskId ?? "",
            ),
            eq(agents.executionGeneration, integrationActionReceipts.agentExecutionGeneration),
          ),
        )
        .for("update", {
          of: [
            documents,
            documentBindings,
            accountIntegrations,
            projectIntegrations,
            integrationEntities,
            agents,
          ],
        })
        .limit(1);
      if (!confirmed) {
        throw new McpToolError("confirmed provider document identity changed before acceptance");
      }
      const proposalKind = requirePresent(
        application.proposal.kind,
        "document proposal kind is unavailable",
      );
      if (confirmed.revisionKind === proposalKind) {
        committedRevisionId = confirmed.revisionId;
        committedRevisionVersion = confirmed.revisionVersion;
        // The provider write already committed the accepted version, so the
        // Library move is the next version, after the accepted one.
        if (moveToLibrary) {
          await moveAcceptedDocumentToLibraryInTransaction(tx, {
            documentId: application.document.id,
            actingTaskId: input.taskId,
            authorAgentId: requirePresent(
              application.proposal.createdByAgentId,
              "document proposal author is unavailable",
            ),
            rationale: RESULT_DOCUMENT_LIBRARY_MOVE_RATIONALE,
            excludedResultAttemptId: input.attemptId,
          });
        }
      } else {
        const committed = await applyNativeDocumentProposalSnapshotInTransaction(tx, {
          documentId: application.document.id,
          baseRevisionId: confirmed.revisionId,
          title: confirmed.revisionTitle,
          kind: proposalKind,
          canonicalMarkdown: confirmed.revisionBody,
          rationale: application.proposal.rationale,
          actingTaskId: input.taskId,
          moveToLibrary,
          authorAgentId: application.goalDocumentEntry
            ? application.proposal.createdByAgentId
            : requirePresent(
                application.proposal.createdByAgentId,
                "document proposal author is unavailable",
              ),
          ...(application.goalDocumentEntry
            ? {
                proposalAttribution: {
                  ...(application.goalAttribution ?? {
                    creatorWireName: application.proposal.createdByAgentWireName,
                    sourceTaskNumber: application.document.sourceTaskNumber,
                    sourceTaskTitle: application.document.sourceTaskTitle,
                  }),
                  acceptingUserId: input.decidedByUserId,
                },
              }
            : {}),
          providerKindOnly: {
            excludedResultAttemptId: input.attemptId,
            bindingId: application.providerBindingId,
            baseObservationId: confirmed.observationId,
          },
        });
        committedRevisionId = committed.revision.id;
        committedRevisionVersion = committed.revision.version;
      }
    }
    const proposalRef = formatDocumentProposalRef(
      application.projectSlug,
      application.document.seq,
      application.proposal.number,
      application.baseVersion,
    );
    const revisionRef = formatDocumentRevisionRef(
      application.projectSlug,
      application.document.seq,
      committedRevisionVersion,
    );
    appliedEvents.push({
      taskId: input.taskId,
      agentId: input.eventAgentId,
      eventType: "ResultDocumentProposalApplied",
      source: input.eventSource,
      dedupeKey: `result-document-application:${input.attemptId}:${application.proposal.id}`,
      payload: {
        type: "ResultDocumentProposalApplied",
        resultId: input.resultId,
        attemptId: input.attemptId,
        proposalRef,
        revisionRef,
      },
    });
    revisions.push({
      proposalId: application.proposal.id,
      documentId: application.document.id,
      projectId: application.document.projectId,
      revisionId: committedRevisionId,
    });
  }

  if (revisions.length > 0) {
    const decidedAt = new Date().toISOString();
    const decided = await tx.execute<{ id: string }>(sql`
      UPDATE document_proposals AS p SET state = 'applied',
        applied_revision_id = v.revision_id, decided_by_user_id = ${input.decidedByUserId}::text,
        decided_at = ${decidedAt}::timestamptz
      FROM (VALUES ${sql.join(
        revisions.map((r) => {
          const application = applications.find((a) => a.proposal.id === r.proposalId);
          if (!application) throw new Error("Applied proposal has no preflight owner");
          return sql`(${r.proposalId}::text, ${r.documentId}::text, ${r.revisionId}::text, ${application.proposal.state}::text)`;
        }),
        sql`, `,
      )}) AS v(id, document_id, revision_id, state)
      WHERE p.id = v.id AND p.document_id = v.document_id AND p.state = v.state
        AND p.applied_revision_id IS NULL AND (p.state = 'staged' OR p.decided_at IS NULL)
      RETURNING p.id
    `);
    if (decided.rows.length !== revisions.length) {
      throw new McpToolError("document proposal changed during Result acceptance");
    }
    const applied = await insertTaskEventRowsIfAbsent(tx, appliedEvents);
    if (applied.length !== appliedEvents.length)
      throw new McpToolError("document proposal application already recorded");
  }

  const goalPublications = applications.flatMap((application) => {
    const entry = application.goalDocumentEntry;
    const revision = revisions.find((row) => row.proposalId === application.proposal.id);
    return entry && revision
      ? [{ headId: entry.headId, generation: entry.generation, revisionId: revision.revisionId }]
      : [];
  });
  if (goalPublications.length) {
    await settleGoalDocumentHeadsPublished(tx, {
      goalTaskId: input.taskId,
      publications: goalPublications,
    });
    await retireGoalDocumentPublicationRepairs(
      tx,
      input.taskId,
      applications.flatMap((application) =>
        application.goalDocumentEntry ? [application.goalDocumentEntry] : [],
      ),
    );
  }

  // The applied documents are held here, so no other task row may follow
  // them: the drainer invalidates every other including task after commit.
  await armResultInputInvalidationIntents(
    tx,
    revisions.map((revision) => ({
      source: "document_revision" as const,
      projectId: revision.projectId,
      documentId: revision.documentId,
      revisionId: revision.revisionId,
      excludedAttemptId: input.attemptId,
    })),
  );
  return { kind: "applied", revisions };
}
