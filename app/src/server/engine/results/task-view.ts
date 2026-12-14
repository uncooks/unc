import {
  resultAcceptBlock,
  resultRequiresPublication,
  type ResultAcceptBlock,
} from "./accept-block";
import { lockNormalTaskCreation } from "@/server/db/normal-work-authority";
import { getProjectForUser } from "@/server/trpc/access";
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import {
  isMemberValidationCancellation,
  taskLifecycleEventPayloadSchema,
} from "@/lib/lifecycle-events";
import type {
  ResultDocumentPublicationRef,
  SlackCanvasPublicationRefusalCode,
} from "@/server/db/json-types";
import type { AppDb } from "@/server/db/client";
import {
  agents,
  documentObservations,
  documentRevisions,
  events,
  projects,
  resultAttempts,
  resultAttemptMemberApprovals,
  resultItems,
  resultReviews,
  resultMemberMergeCommands,
  resultValidationLinks,
  slackResultCardProjections,
  taskResults,
  tasks,
  users,
  validations,
} from "@/server/db/schema";
import type { SlackWriteWarningCode } from "@/lib/slack-write-warnings";
import {
  formatResultAttemptRef,
  formatResultItemRef,
  formatResultRef,
  formatValidationRef,
} from "@/lib/unc-ref";
import {
  readResultDocumentPublicationControls,
  type ResultDocumentPublicationControls,
} from "./document-publication";
import { documentPublicationEligible } from "./review";
import { PROVIDER_LABEL } from "@/server/git/merge-rejection";
import { MEMBER_MERGE_BASE_BRANCH_CHANGED } from "@/lib/result-command-attempt";
import { classifyResultAcceptance, resultAcceptanceAllows } from "./member-completion-scope";
import { isPostmergeRepairAttempt } from "./document-repair";
import { isEmptyRepositoryAttempt } from "./empty-repository";
import {
  activeResultDocumentApplicationAttemptIds,
  resultAcceptRequiresRepositoryMerge,
} from "./document-application";
import {
  loadResultPublishFailures,
  loadResultPublishStatuses,
  loadResultPublishedCanvasUrls,
  type ResultPublishStatus,
} from "./publish-status";
import { loadWinningAcceptedResultWitnesses } from "./external-view";
import { loadResultPublicationViews } from "./publication";
import type { ResultPublicationView } from "./types";
import { currentResultItemDisplayMetadata, loadResultItemRefs } from "./item-refs";
import {
  hasUnavailableDocumentResultSource,
  RESULT_SOURCE_UNAVAILABLE,
} from "./source-availability";

export interface ResultTaskItemView {
  id: string;
  ref: string;
  position: number;
  type: typeof resultItems.$inferSelect.registeredType;
  role: typeof resultItems.$inferSelect.role;
  title: string;
  displayMetadata: typeof resultItems.$inferSelect.displayMetadata;
  source?: "source unavailable";
  documentId: string | null;
  documentRevisionId: string | null;
  /** Document ref of a `document_revision` item, with the current project slug. */
  documentRef: string | null;
  /** Exact ref of a `document_revision` item's revision, with the current project slug. */
  documentRevisionRef: string | null;
  /** Exact ref of a `document_revision` item's frozen diff base; null when the task created the document. */
  baseDocumentRevisionRef: string | null;
  documentProposalId: string | null;
  /** Exact ref of a `document_proposal` item's proposal, with the current project slug. */
  documentProposalRef: string | null;
  providerObservationId: string | null;
  providerRevision: null | {
    documentId: string;
    documentRevisionId: string;
    providerRevisionToken: string | null;
  };
  artifactId: string | null;
  artifactTaskId: string | null;
  directTaskId: string | null;
  acceptedResultId: string | null;
  acceptedResultTaskId: string | null;
  actionReceiptId: string | null;
  snapshot: null | {
    sourceTaskId: string | null;
    branch: string;
    headSha: string;
    provider: string | null;
    prNumber: number | null;
    prUrl: string | null;
    mergeCommitSha: string | null;
  };
  /**
   * Canvas publish status of a `document_proposal` item on an accepted attempt
   * whose accept asked to publish; null otherwise.
   */
  publishStatus: ResultPublishStatus | null;
  /** Live URL only with current selected-audience access and confirmed link delivery. */
  canvasUrl?: string | null;
  publishFailureReason: SlackCanvasPublicationRefusalCode | null;
  /** Retry may only requeue this original frozen selection, not select another audience. */
  publicationRetry: ResultDocumentPublicationRef | null;
}

export interface ResultTaskAttemptView {
  memberApproval?: { actorUserId: string; createdAt: Date } | null;
  canMemberApprove?: boolean;
  id: string;
  ref: string;
  number: number;
  state: typeof resultAttempts.$inferSelect.state;
  /** An accepted admission handed the documents to an apply effect that has not settled. */
  documentApplicationPending: boolean;
  documentApplicationIssue?: string;
  summary: string;
  submittedAt: Date;
  /** Warning codes Slack returned for this attempt's Result cards' latest writes. */
  slackCardWarnings: SlackWriteWarningCode[];
  items: ResultTaskItemView[];
  validation: {
    id: string | null;
    /** The round of the pass shown here: the witness a member cancel names. */
    roundId: string | null;
    ref: string | null;
    eventId?: string | null;
    required: boolean;
    status:
      | "not_required"
      | "pending"
      | "running"
      | "passed"
      | "failed"
      | "cancelled"
      | "unavailable";
    reason: string | null;
    /**
     * `unavailable` because a project member ended the round (cancel, or
     * automatic validation turned off), not because a validator could not run.
     * Only the chip reads it; every `status` reader keeps `unavailable`.
     */
    cancelledByMember: boolean;
  };
  publication: ResultPublicationView;
  reviews: {
    id: string;
    decision: typeof resultReviews.$inferSelect.decision;
    documentPublication: ResultDocumentPublicationRef | null;
    publicationControls: ResultDocumentPublicationControls;
    actor: string;
    ingress: typeof resultReviews.$inferSelect.ingress;
    feedback: string | null;
    acceptedHeadSha: string | null;
    mergeSha: string | null;
    acceptedProviderRevision:
      | null
      | "source unavailable"
      | {
          observationId: string;
          documentId: string;
          documentRevisionId: string;
          documentTitle: string;
          documentVersion: number;
          providerRevisionToken: string | null;
        };
    createdAt: Date;
  }[];
}

export interface ResultMergeIssue {
  commandId: string;
  kind: "unresolved" | "rejected";
  message: string;
}

function memberMergeIssue(
  command:
    | Pick<
        typeof resultMemberMergeCommands.$inferSelect,
        | "commandId"
        | "state"
        | "provider"
        | "providerMutationState"
        | "lastErrorMessage"
        | "lastErrorCode"
      >
    | undefined,
): ResultMergeIssue | null {
  if (command?.state === "pending" && command.lastErrorCode === "external_cause_blocked") {
    return {
      commandId: command.commandId,
      kind: "unresolved",
      message:
        command.lastErrorMessage ??
        "External repository access is blocked; update credentials or Retry",
    };
  }
  if (command?.state === "abandoned") {
    return {
      commandId: command.commandId,
      kind: command.providerMutationState === "not_started" ? "rejected" : "unresolved",
      message:
        command.providerMutationState === "not_started"
          ? command.lastErrorCode === MEMBER_MERGE_BASE_BRANCH_CHANGED && command.lastErrorMessage
            ? command.lastErrorMessage
            : "Merge did not start — retry"
          : "The merge outcome is unresolved; the existing command retains this attempt.",
    };
  }
  if (command?.state === "rejected") {
    return {
      commandId: command.commandId,
      kind: "rejected",
      message: command.lastErrorMessage ?? `${PROVIDER_LABEL[command.provider]} refused the merge`,
    };
  }
  if (command?.state === "pending" && command.providerMutationState === "ambiguous") {
    return {
      commandId: command.commandId,
      kind: "unresolved",
      message: `${PROVIDER_LABEL[command.provider]} did not confirm the merge. unc keeps checking the pull request and settles once it shows as merged.`,
    };
  }
  return null;
}

export interface ResultTaskView {
  id: string;
  ref: string;
  wire: string;
  cycle: number;
  state: typeof taskResults.$inferSelect.state;
  acceptedAt: Date | null;
  acceptanceCause: typeof taskResults.$inferSelect.acceptanceCause;
  canMemberComplete: boolean;
  /** A plain accept is offered: the class admits it and no merge must precede its documents. */
  canMemberAccept: boolean;
  /** The current attempt's document proposals apply only after its repository merge. */
  memberAcceptRequiresMerge: boolean;
  /**
   * Why plain Accept is withheld from a Result that owes a pull request: its
   * validation is running, or its pull request is not designated yet. Null when
   * Accept is offered or the merge gate above already withholds it.
   */
  memberAcceptBlock: ResultAcceptBlock | null;
  canMemberApprove?: boolean;
  canMemberAcceptAndMerge: boolean;
  /**
   * Set when the viewer could Accept and merge but the current attempt's pull
   * request is not designated yet; mirrors the attempt's publication
   * projection, whose `failed` also covers a failure awaiting backoff retry.
   */
  memberMergeAwaitsPublication: "pending" | "failed" | null;
  mergePending: boolean;
  /**
   * `unresolved`: the provider did not confirm the pending merge, which keeps
   * reconciling. `rejected`: the provider refused the latest merge, and Accept
   * and merge is available again.
   */
  mergeIssue: ResultMergeIssue | null;
  /** Current document acceptance with a registered publication option for the authenticated viewer. */
  canMemberAcceptAndPublish: boolean;
  /**
   * Accept and close is offered: a plain accept is, and accepting is a
   * conversation checkpoint on a task a member may close.
   */
  canMemberAcceptAndClose: boolean;
  attempts: ResultTaskAttemptView[];
  currentAttemptId: string | null;
  currentAttemptRef: string | null;
}

function validationStatus(required: boolean, row: typeof validations.$inferSelect | undefined) {
  // A live pass outranks the frozen automatic requirement: a manual pass on an
  // attempt submitted without one is still validating. Queued is admitted but
  // not yet bound to a runtime.
  if (row?.status === "queued") return "pending" as const;
  if (row?.status === "running") return "running" as const;
  if (!required) return "not_required" as const;
  if (!row) return "pending" as const;
  if (row.status === "completed") return "passed" as const;
  return "cancelled" as const;
}

async function loadOne(
  db: AppDb,
  task: typeof tasks.$inferSelect,
  result: typeof taskResults.$inferSelect,
  projectSlug: string,
  viewer?: { userId: string; sourceChannelId?: string },
): Promise<ResultTaskView> {
  const attemptRows = await db
    .select()
    .from(resultAttempts)
    .where(eq(resultAttempts.resultId, result.id))
    .orderBy(asc(resultAttempts.attemptNumber));
  const attemptIds = attemptRows.map((row) => row.id);
  const approvals =
    task.parentTaskId && attemptIds.length
      ? await db
          .select()
          .from(resultAttemptMemberApprovals)
          .where(
            and(
              inArray(resultAttemptMemberApprovals.attemptId, attemptIds),
              eq(resultAttemptMemberApprovals.parentTaskId, task.parentTaskId),
            ),
          )
          .orderBy(
            asc(resultAttemptMemberApprovals.createdAt),
            asc(resultAttemptMemberApprovals.id),
          )
      : [];
  // Sequential: the task detail slices pass their repeatable-read transaction
  // here, and a transaction is one connection.
  const items =
    attemptIds.length === 0
      ? []
      : await db
          .select()
          .from(resultItems)
          .where(inArray(resultItems.attemptId, attemptIds))
          .orderBy(asc(resultItems.position));
  const links =
    attemptIds.length === 0
      ? []
      : await db
          .select({ attemptId: resultValidationLinks.attemptId, validation: validations })
          .from(resultValidationLinks)
          .innerJoin(validations, eq(validations.id, resultValidationLinks.validationId))
          .where(inArray(resultValidationLinks.attemptId, attemptIds))
          .orderBy(desc(validations.createdAt));
  const reviews =
    attemptIds.length === 0
      ? []
      : await db
          .select({ review: resultReviews, userName: users.name, agentName: agents.wireName })
          .from(resultReviews)
          .leftJoin(users, eq(users.id, resultReviews.actorUserId))
          .leftJoin(agents, eq(agents.id, resultReviews.goalieAgentId))
          .where(
            and(
              inArray(resultReviews.attemptId, attemptIds),
              inArray(resultReviews.state, ["committed", "abandoned"]),
            ),
          )
          .orderBy(asc(resultReviews.createdAt), asc(resultReviews.id));
  const lifecycleEvents = await db
    .select({ id: events.id, payload: events.payload })
    .from(events)
    .where(
      and(
        eq(events.taskId, task.id),
        inArray(events.eventType, [
          "ValidationUnavailable",
          "ResultValidationStarted",
          "ResultValidationCompleted",
          "ResultValidationErrored",
          "ResultValidationCancelled",
        ]),
      ),
    )
    .orderBy(desc(events.createdAt), desc(events.id));
  const observationIds = [
    ...items.flatMap((item) => (item.providerObservationId ? [item.providerObservationId] : [])),
    ...reviews.flatMap((row) =>
      row.review.providerObservationId ? [row.review.providerObservationId] : [],
    ),
  ];
  const observations =
    observationIds.length === 0
      ? []
      : await db
          .select({
            id: documentObservations.id,
            documentId: documentObservations.documentId,
            documentRevisionId: documentObservations.documentRevisionId,
            providerRevisionToken: documentObservations.providerRevisionToken,
            documentTitle: documentRevisions.title,
            documentVersion: documentRevisions.version,
          })
          .from(documentObservations)
          .innerJoin(
            documentRevisions,
            eq(documentRevisions.id, documentObservations.documentRevisionId),
          )
          .where(inArray(documentObservations.id, observationIds));
  const itemRefs = await loadResultItemRefs(db, items);
  const relatedResultIds = items.flatMap((item) =>
    item.acceptedResultId ? [item.acceptedResultId] : [],
  );
  const relatedResults =
    relatedResultIds.length === 0
      ? []
      : await db
          .select({ id: taskResults.id, taskId: taskResults.taskId })
          .from(taskResults)
          .where(inArray(taskResults.id, relatedResultIds));
  const requiredByAttempt = new Map(
    attemptRows.map((attempt) => [attempt.id, attempt.validationRequired]),
  );
  const primaryType =
    items.find((item) => item.attemptId === result.currentAttemptId && item.role === "primary")
      ?.registeredType ?? null;
  const acceptanceClass = classifyResultAcceptance(task, primaryType, {
    postmergeRepair:
      primaryType === "repository_snapshot" &&
      result.currentAttemptId !== null &&
      (await isPostmergeRepairAttempt(db, {
        taskId: task.id,
        attemptId: result.currentAttemptId,
      })),
    emptyRepository:
      primaryType === "repository_snapshot" &&
      result.currentAttemptId !== null &&
      (await isEmptyRepositoryAttempt(db, result.currentAttemptId)),
  });
  const applyingAttemptIds = await activeResultDocumentApplicationAttemptIds(db, {
    taskId: task.id,
    attemptIds,
  });
  const slackCardWarnings = new Map<string, Set<SlackWriteWarningCode>>();
  if (attemptIds.length > 0)
    for (const card of await db
      .select({
        attemptId: slackResultCardProjections.attemptId,
        warnings: slackResultCardProjections.providerWarnings,
      })
      .from(slackResultCardProjections)
      .where(inArray(slackResultCardProjections.attemptId, attemptIds))) {
      const codes = slackCardWarnings.get(card.attemptId) ?? new Set();
      for (const code of card.warnings ?? []) codes.add(code);
      slackCardWarnings.set(card.attemptId, codes);
    }
  const publicationViews = await loadResultPublicationViews(
    db,
    attemptRows.map((attempt) => ({ taskId: task.id, attemptId: attempt.id })),
  );
  // The attempt holds at most one command outside `rejected`, always newer
  // than its rejected ones.
  const [latestMerge] = await db
    .select({
      commandId: resultMemberMergeCommands.commandId,
      state: resultMemberMergeCommands.state,
      provider: resultMemberMergeCommands.provider,
      providerMutationState: resultMemberMergeCommands.providerMutationState,
      lastErrorMessage: resultMemberMergeCommands.lastErrorMessage,
      lastErrorCode: resultMemberMergeCommands.lastErrorCode,
    })
    .from(resultMemberMergeCommands)
    .where(eq(resultMemberMergeCommands.attemptId, result.currentAttemptId ?? ""))
    .orderBy(desc(resultMemberMergeCommands.createdAt), desc(resultMemberMergeCommands.id))
    .limit(1);
  const mergePending =
    latestMerge?.state === "pending" ||
    latestMerge?.state === "reconciling" ||
    (latestMerge?.state === "abandoned" && latestMerge.providerMutationState !== "not_started");
  const currentPublication = result.currentAttemptId
    ? publicationViews.get(`${task.id}:${result.currentAttemptId}`)
    : undefined;
  const acceptanceContext = { task, primaryType };
  const memberAcceptAllowed = resultAcceptanceAllows(
    acceptanceClass,
    "ordinary_member",
    acceptanceContext,
  );
  const memberAcceptRequiresMerge =
    result.currentAttemptId !== null &&
    (await resultAcceptRequiresRepositoryMerge(db, {
      taskId: task.id,
      attemptId: result.currentAttemptId,
    }));
  const memberAcceptBlock =
    memberAcceptAllowed &&
    !memberAcceptRequiresMerge &&
    result.state === "open" &&
    result.currentAttemptId !== null &&
    resultRequiresPublication(task, acceptanceClass)
      ? await resultAcceptBlock(
          db,
          { taskId: task.id, attemptId: result.currentAttemptId },
          { publication: currentPublication },
        )
      : null;
  const canMemberAccept =
    memberAcceptAllowed && !memberAcceptRequiresMerge && memberAcceptBlock === null;
  const currentHasDocumentProposal = items.some(
    (item) =>
      item.attemptId === result.currentAttemptId && item.registeredType === "document_proposal",
  );
  // Publication eligibility, not a plain-accept offer: Accept, merge and
  // publish uses it while the merge is required.
  const canMemberAcceptAndPublish =
    memberAcceptAllowed &&
    currentHasDocumentProposal &&
    result.currentAttemptId !== null &&
    (await documentPublicationEligible(db, {
      taskId: task.id,
      attemptId: result.currentAttemptId,
      actorUserId: viewer?.userId,
      sourceChannelId: viewer?.sourceChannelId,
    }));
  // The result slice hands its transaction as `db`: one statement at a time.
  const publishStatusesByAttempt = new Map<
    string,
    Awaited<ReturnType<typeof loadResultPublishStatuses>>
  >();
  const canvasUrlsByAttempt = new Map<
    string,
    Awaited<ReturnType<typeof loadResultPublishedCanvasUrls>>
  >();
  const publishFailuresByAttempt = new Map<
    string,
    Awaited<ReturnType<typeof loadResultPublishFailures>>
  >();
  for (const attempt of attemptRows.filter((row) => row.state === "accepted")) {
    publishStatusesByAttempt.set(attempt.id, await loadResultPublishStatuses(db, attempt.id));
    canvasUrlsByAttempt.set(attempt.id, await loadResultPublishedCanvasUrls(db, attempt.id));
    publishFailuresByAttempt.set(attempt.id, await loadResultPublishFailures(db, attempt.id));
  }
  const reviewPublications = reviews.flatMap(({ review }) =>
    review.documentPublication ? [{ id: review.id, publication: review.documentPublication }] : [],
  );
  const publicationControlsByReview = new Map<
    string,
    Awaited<ReturnType<typeof readResultDocumentPublicationControls>>
  >();
  if (viewer) {
    for (const review of reviewPublications) {
      publicationControlsByReview.set(
        review.id,
        await readResultDocumentPublicationControls(db, {
          taskId: task.id,
          actorUserId: viewer.userId,
          publication: review.publication,
        }),
      );
    }
  }
  const resultRef = formatResultRef(projectSlug, result.number);
  const attemptRef = (attemptNumber: number) =>
    formatResultAttemptRef(projectSlug, result.number, attemptNumber);
  let currentAttemptRef: string | null = null;
  if (result.currentAttemptId !== null) {
    const currentAttempt = attemptRows.find((attempt) => attempt.id === result.currentAttemptId);
    if (!currentAttempt) throw new Error(`Result ${result.id} current attempt is missing`);
    currentAttemptRef = attemptRef(currentAttempt.attemptNumber);
  }
  return {
    id: result.id,
    ref: resultRef,
    wire: resultRef,
    cycle: result.cycle,
    state: result.state,
    acceptedAt: result.acceptedAt,
    acceptanceCause: result.acceptanceCause,
    canMemberComplete: acceptanceClass === "member_review",
    canMemberAccept,
    memberAcceptRequiresMerge,
    memberAcceptBlock,
    canMemberApprove:
      acceptanceClass === "goal_child_member_approval" &&
      result.state === "open" &&
      attemptRows.some(
        (attempt) => attempt.id === result.currentAttemptId && attempt.state === "submitted",
      ) &&
      !approvals.some((approval) => approval.attemptId === result.currentAttemptId),
    canMemberAcceptAndMerge:
      resultAcceptanceAllows(acceptanceClass, "member_merge", acceptanceContext) &&
      currentPublication?.state === "designated",
    memberMergeAwaitsPublication:
      resultAcceptanceAllows(acceptanceClass, "member_merge", acceptanceContext) &&
      (currentPublication?.state === "pending" || currentPublication?.state === "failed")
        ? currentPublication.state
        : null,
    canMemberAcceptAndPublish,
    canMemberAcceptAndClose:
      canMemberAccept &&
      task.executionPolicy.retention === "conversation" &&
      task.executionPolicy.resultRequirement === "optional" &&
      task.kind !== "goal" &&
      task.goalTaskId === null,
    mergePending,
    mergeIssue: memberMergeIssue(latestMerge),
    currentAttemptId: result.currentAttemptId,
    currentAttemptRef,
    attempts: attemptRows.map((attempt) => {
      // A live pass (queued or running) outranks a newer terminal one: a pass
      // that joined the round may finish before the one still running.
      const attemptLinks = links.filter((link) => link.attemptId === attempt.id);
      const validation = (
        attemptLinks.find(
          (link) => link.validation.status === "queued" || link.validation.status === "running",
        ) ?? attemptLinks[0]
      )?.validation;
      const latestValidationFact = lifecycleEvents
        .map((row) => ({
          id: row.id,
          parsed: taskLifecycleEventPayloadSchema.safeParse(row.payload),
        }))
        .find(
          ({ parsed }) =>
            parsed.success &&
            (parsed.data.type === "ValidationUnavailable" ||
              parsed.data.type === "ResultValidationStarted" ||
              parsed.data.type === "ResultValidationCompleted" ||
              parsed.data.type === "ResultValidationErrored" ||
              parsed.data.type === "ResultValidationCancelled") &&
            parsed.data.owner.kind === "result" &&
            parsed.data.owner.attemptId === attempt.id,
        );
      const unavailableFact =
        latestValidationFact?.parsed.success &&
        latestValidationFact.parsed.data.type === "ValidationUnavailable"
          ? latestValidationFact.parsed.data
          : null;
      const unavailableReason = unavailableFact?.reason ?? null;
      const publication = publicationViews.get(`${task.id}:${attempt.id}`);
      if (!publication) throw new Error(`Result attempt ${attempt.id} has no publication view`);
      const required = requiredByAttempt.get(attempt.id) ?? true;
      const approval = approvals.find((approval) => approval.attemptId === attempt.id);
      return {
        id: attempt.id,
        ref: attemptRef(attempt.attemptNumber),
        number: attempt.attemptNumber,
        state: attempt.state,
        memberApproval: approval
          ? { actorUserId: approval.actorUserId, createdAt: approval.createdAt }
          : null,
        canMemberApprove:
          acceptanceClass === "goal_child_member_approval" &&
          attempt.state === "submitted" &&
          result.state === "open" &&
          attempt.id === result.currentAttemptId &&
          !approval,
        documentApplicationPending: applyingAttemptIds.has(attempt.id),
        ...(!applyingAttemptIds.has(attempt.id) &&
        reviews.filter((row) => row.review.attemptId === attempt.id).at(-1)?.review.state ===
          "abandoned"
          ? { documentApplicationIssue: "Document application did not start — retry acceptance." }
          : {}),
        summary: attempt.summary,
        submittedAt: attempt.submittedAt,
        slackCardWarnings: [...(slackCardWarnings.get(attempt.id) ?? [])].sort(),
        items: items
          .filter((item) => item.attemptId === attempt.id)
          .map((item) => {
            const observation = observations.find(
              (candidate) => candidate.id === item.providerObservationId,
            );
            const revision =
              item.registeredType === "document_revision" && item.documentRevisionId
                ? itemRefs.revisions.get(item.documentRevisionId)
                : undefined;
            return {
              id: item.id,
              ref: formatResultItemRef(
                projectSlug,
                result.number,
                attempt.attemptNumber,
                item.position + 1,
              ),
              position: item.position,
              type: item.registeredType,
              role: item.role,
              title: item.title,
              displayMetadata: currentResultItemDisplayMetadata(item, itemRefs),
              ...(hasUnavailableDocumentResultSource(item)
                ? { source: RESULT_SOURCE_UNAVAILABLE }
                : {}),
              documentId: item.documentId,
              documentRevisionId: item.documentRevisionId,
              documentRef: revision?.documentRef ?? null,
              documentRevisionRef: revision?.revisionRef ?? null,
              baseDocumentRevisionRef: item.baseDocumentRevisionId
                ? (itemRefs.revisions.get(item.baseDocumentRevisionId)?.revisionRef ?? null)
                : null,
              documentProposalId: item.documentProposalId,
              documentProposalRef: item.documentProposalId
                ? (itemRefs.proposals.get(item.documentProposalId) ?? null)
                : null,
              providerObservationId: item.providerObservationId,
              providerRevision: observation
                ? {
                    documentId: observation.documentId,
                    documentRevisionId: observation.documentRevisionId,
                    providerRevisionToken: observation.providerRevisionToken,
                  }
                : null,
              artifactId: item.artifactId,
              artifactTaskId: item.artifactTaskId,
              directTaskId: item.directTaskId,
              acceptedResultId: item.acceptedResultId,
              acceptedResultTaskId:
                relatedResults.find((candidate) => candidate.id === item.acceptedResultId)
                  ?.taskId ?? null,
              actionReceiptId: item.actionReceiptId,
              snapshot:
                item.snapshotBranch && item.snapshotHeadSha
                  ? {
                      sourceTaskId: item.snapshotSourceTaskId,
                      branch: item.snapshotBranch,
                      headSha: item.snapshotHeadSha,
                      provider: item.snapshotProvider,
                      prNumber: item.snapshotPrNumber,
                      prUrl: item.snapshotPrUrl,
                      mergeCommitSha: item.snapshotMergeCommitSha,
                    }
                  : null,
              canvasUrl:
                item.registeredType === "document_proposal" && item.documentId !== null
                  ? (canvasUrlsByAttempt.get(attempt.id)?.get(item.documentId) ?? null)
                  : null,
              publishFailureReason:
                item.registeredType === "document_proposal" && item.documentId !== null
                  ? (publishFailuresByAttempt.get(attempt.id)?.get(item.documentId)
                      ?.failureReason ?? null)
                  : null,
              publicationRetry:
                item.registeredType === "document_proposal" && item.documentId !== null
                  ? (publishFailuresByAttempt.get(attempt.id)?.get(item.documentId)
                      ?.documentPublication ?? null)
                  : null,
              publishStatus:
                item.registeredType === "document_proposal" && item.documentId !== null
                  ? (publishStatusesByAttempt.get(attempt.id)?.get(item.documentId) ?? null)
                  : null,
            };
          }),
        validation: {
          id: validation?.id ?? null,
          roundId: validation?.roundId ?? null,
          ref:
            validation === undefined ? null : formatValidationRef(projectSlug, validation.number),
          eventId: latestValidationFact?.id ?? null,
          required,
          status: unavailableReason ? "unavailable" : validationStatus(required, validation),
          reason: unavailableReason,
          cancelledByMember:
            unavailableFact !== null && isMemberValidationCancellation(unavailableFact),
        },
        publication,
        reviews: reviews
          .filter((row) => row.review.state === "committed")
          .filter((row) => row.review.attemptId === attempt.id)
          .map((row) => ({
            id: row.review.id,
            decision: row.review.decision,
            documentPublication: row.review.documentPublication,
            publicationControls: publicationControlsByReview.get(row.review.id) ?? {
              canRetry: false,
              failureReason: null,
            },
            actor:
              row.userName ??
              row.agentName ??
              (row.review.deletedGoalieAgentId !== null
                ? "deleted coordinator"
                : row.review.decision === "provider_merge"
                  ? "Provider"
                  : "System"),
            ingress: row.review.ingress,
            feedback: row.review.feedback,
            acceptedHeadSha: row.review.acceptedHeadSha,
            mergeSha: row.review.goalMergeSha,
            acceptedProviderRevision: (() => {
              const observation = observations.find(
                (candidate) => candidate.id === row.review.providerObservationId,
              );
              if (observation) {
                return {
                  observationId: observation.id,
                  documentId: observation.documentId,
                  documentRevisionId: observation.documentRevisionId,
                  documentTitle: observation.documentTitle,
                  documentVersion: observation.documentVersion,
                  providerRevisionToken: observation.providerRevisionToken,
                };
              }
              const item = items.find((candidate) => candidate.id === row.review.itemId);
              return item && hasUnavailableDocumentResultSource(item)
                ? RESULT_SOURCE_UNAVAILABLE
                : null;
            })(),
            createdAt: row.review.createdAt,
          })),
      };
    }),
  };
}

export interface TaskResultViews {
  /** The task's newest open Result. */
  currentResult: ResultTaskView | null;
  /** The closed-success task's winning accepted Result (`loadWinningAcceptedResultWitnesses`). */
  winningAcceptedResult: ResultTaskView | null;
  /**
   * Every accepted attempt of the task, newest Result first: ids only, so a
   * transcript card can say "Accepted" of a conversation checkpoint accepted
   * while its task stays open, which neither view above carries.
   */
  acceptedAttemptIds: string[];
}

export async function loadTaskResultViews(
  db: AppDb,
  taskId: string,
  viewer?: { userId: string; sourceChannelId?: string },
): Promise<TaskResultViews> {
  const [taskRow] = await db
    .select({ task: tasks, projectSlug: projects.slug })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(eq(tasks.id, taskId))
    .limit(1);
  if (!taskRow) return { currentResult: null, winningAcceptedResult: null, acceptedAttemptIds: [] };
  const task = taskRow.task;
  // Sequential: the task detail slices pass their repeatable-read transaction
  // here, and a transaction is one connection.
  const currentRows = await db
    .select()
    .from(taskResults)
    .where(and(eq(taskResults.taskId, taskId), eq(taskResults.state, "open")))
    .orderBy(desc(taskResults.number))
    .limit(1);
  const witnesses = await loadWinningAcceptedResultWitnesses(db, [taskId]);
  const winner = witnesses.get(taskId);
  const acceptedRows = winner
    ? await db
        .select()
        .from(taskResults)
        .where(and(eq(taskResults.taskId, taskId), eq(taskResults.id, winner.resultId)))
        .limit(1)
    : [];
  const currentResult = currentRows[0]
    ? await loadOne(db, task, currentRows[0], taskRow.projectSlug, viewer)
    : null;
  const winningAcceptedResult = acceptedRows[0]
    ? await loadOne(db, task, acceptedRows[0], taskRow.projectSlug, viewer)
    : null;
  const acceptedAttemptRows = await db
    .select({ attemptId: resultAttempts.id })
    .from(taskResults)
    .innerJoin(resultAttempts, eq(resultAttempts.id, taskResults.currentAttemptId))
    .where(
      and(
        eq(taskResults.taskId, taskId),
        eq(taskResults.state, "accepted"),
        eq(resultAttempts.state, "accepted"),
      ),
    )
    .orderBy(desc(taskResults.number));
  return {
    currentResult,
    winningAcceptedResult,
    acceptedAttemptIds: acceptedAttemptRows.map((row) => row.attemptId),
  };
}

/**
 * One Result by id, for the ref path.
 *
 * `loadTaskResultViews` carries only the task's newest open Result and the
 * winning accepted one, so a ref naming a cancelled Result or an accepted one
 * that lost resolves to a real row the slice does not contain. This reads the
 * named row instead, and nothing about the slice's payload changes.
 *
 * The lookup is filtered by `taskResults.projectId` and returns null on a miss.
 * The id is an opaque ULID a caller supplies, so without that predicate a member
 * of project A could pass A's project id with B's Result id and read B's
 * summaries, items, reviews and publication data. Membership on the passed
 * project is necessary and not sufficient; the row has to belong to it.
 */
export async function loadResultTaskViewById(
  db: AppDb,
  input: { projectId: string; resultId: string; viewerUserId?: string; sourceChannelId?: string },
): Promise<ResultTaskView | null> {
  return db.transaction(async (tx) => {
    await lockNormalTaskCreation(tx, input.projectId);
    const readDb = tx as AppDb & typeof tx;
    if (input.viewerUserId) await getProjectForUser(readDb, input.viewerUserId, input.projectId);
    const [row] = await readDb
      .select({ result: taskResults, task: tasks, projectSlug: projects.slug })
      .from(taskResults)
      .innerJoin(tasks, eq(tasks.id, taskResults.taskId))
      .innerJoin(projects, eq(projects.id, taskResults.projectId))
      .where(and(eq(taskResults.id, input.resultId), eq(taskResults.projectId, input.projectId)))
      .limit(1);
    if (!row) return null;
    return loadOne(
      readDb,
      row.task,
      row.result,
      row.projectSlug,
      input.viewerUserId
        ? { userId: input.viewerUserId, sourceChannelId: input.sourceChannelId }
        : undefined,
    );
  });
}
