import { projectLinkedChildResultItems } from "./linked-child-projection";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { AppDb } from "@/server/db/client";
import type { Tx } from "@/server/task-state/tx";
import {
  resultAttempts,
  resultItems,
  resultValidationLinks,
  taskResults,
  validations,
  validationRounds,
  resultReviews,
  validationFindings,
  agents,
  projects,
  tasks,
} from "@/server/db/schema";
import { McpToolError } from "@/server/engine/delivery";
import type { ExternalResult } from "./external-view";
import type {
  ResultAttemptPublicationView,
  ResultAttemptView,
  ResultPublicationView,
  ResultRefListRemainder,
  ResultRefView,
  ResultValidationRefView,
} from "./types";
import { loadResultPublicationView } from "./publication";
import {
  formatArtifactIds,
  formatValidationFindingIds,
} from "@/server/engine/validation-artifacts";
import { loadFindingDecisionAudits } from "@/server/engine/findings";
import {
  formatResultAttemptRef,
  formatResultItemRef,
  formatResultRef,
  formatValidationFindingRef,
  formatValidationRef,
} from "@/lib/unc-ref";
import {
  deriveResultValidationStatus,
  loadGoalValidationRequests,
  loadResultValidationRecords,
} from "./validation-status";
import { currentResultItemDisplayMetadata, loadResultItemRefs } from "./item-refs";
import {
  hasUnavailableDocumentResultSource,
  RESULT_SOURCE_UNAVAILABLE,
} from "./source-availability";

export const RESULT_REF_LIST_LIMIT = 12;

export interface ResultRefActorAuthority {
  goalTaskId: string;
  goalieAgentId: number;
}

function cappedRefs<T>(rows: readonly T[]): (T | ResultRefListRemainder)[] {
  const visible = rows.slice(0, RESULT_REF_LIST_LIMIT);
  const more = rows.length - visible.length;
  return more > 0 ? [...visible, { more }] : visible;
}

/** Small task-read projection. Variable Result content stays behind `read(ref)`. */
export async function loadResultRefView(
  db: AppDb,
  input: { taskId: string; actorAuthority?: ResultRefActorAuthority },
): Promise<ResultRefView | null> {
  const [current] = await db
    .select({
      result: taskResults,
      attempt: resultAttempts,
      projectSlug: projects.slug,
      goalTaskId: tasks.goalTaskId,
      relatedTaskId: tasks.relatedTaskId,
    })
    .from(taskResults)
    .innerJoin(resultAttempts, eq(resultAttempts.id, taskResults.currentAttemptId))
    .innerJoin(projects, eq(projects.id, taskResults.projectId))
    .innerJoin(tasks, eq(tasks.id, taskResults.taskId))
    .where(and(eq(taskResults.taskId, input.taskId), eq(taskResults.state, "open")))
    .limit(1);
  if (!current) return null;

  const [goalie] = input.actorAuthority
    ? await db
        .select({ id: agents.id })
        .from(agents)
        .where(
          and(
            eq(agents.id, input.actorAuthority.goalieAgentId),
            eq(agents.taskId, input.actorAuthority.goalTaskId),
            eq(agents.wireName, "coordinator"),
          ),
        )
        .limit(1)
    : [];
  const mayReadGoalieValidationRefs =
    input.actorAuthority !== undefined &&
    goalie !== undefined &&
    current.goalTaskId === input.actorAuthority.goalTaskId &&
    current.relatedTaskId === input.actorAuthority.goalTaskId;
  const savedItemRows = await db
    .select({
      position: resultItems.position,
      registeredType: resultItems.registeredType,
      title: resultItems.title,
      displayMetadata: resultItems.displayMetadata,
    })
    .from(resultItems)
    .where(eq(resultItems.attemptId, current.attempt.id))
    .orderBy(asc(resultItems.position));
  const itemRows = await projectLinkedChildResultItems(db, savedItemRows);
  const allValidationRows = await db
    .select({
      id: validations.id,
      number: validations.number,
      status: validations.status,
      requestedRoleSlug: validations.requestedRoleSlug,
      requesterKind: validations.requesterKind,
      roundStatus: validationRounds.status,
    })
    .from(resultValidationLinks)
    .innerJoin(validations, eq(validations.id, resultValidationLinks.validationId))
    .leftJoin(validationRounds, eq(validationRounds.id, validations.roundId))
    .where(eq(resultValidationLinks.attemptId, current.attempt.id))
    .orderBy(asc(validations.number));
  const validationRows = allValidationRows.filter(
    (validation) => validation.requesterKind !== "goalie" || mayReadGoalieValidationRefs,
  );
  const lineageRoot = alias(validationFindings, "result_ref_lineage_root");
  const findingRows =
    validationRows.length === 0
      ? []
      : await db
          .select({
            validationId: validationFindings.validationId,
            status: validationFindings.status,
            decisionStatus: sql<
              "none" | "pending" | "resolved" | null
            >`coalesce(${lineageRoot.decisionStatus}, ${validationFindings.decisionStatus})`,
          })
          .from(validationFindings)
          .leftJoin(lineageRoot, eq(lineageRoot.id, validationFindings.lineageRootFindingId))
          .where(
            inArray(
              validationFindings.validationId,
              validationRows.map((validation) => validation.id),
            ),
          );
  const projectSlug = current.projectSlug;
  const resultRef = formatResultRef(projectSlug, current.result.number);
  const attemptRef = formatResultAttemptRef(
    projectSlug,
    current.result.number,
    current.attempt.attemptNumber,
  );
  const validationRefs: ResultValidationRefView[] = validationRows.map((validation) => {
    const findings = findingRows.filter((finding) => finding.validationId === validation.id);
    const decisionStatus = findings.some((finding) => finding.decisionStatus === "pending")
      ? "pending"
      : findings.some((finding) => finding.decisionStatus === "resolved")
        ? "resolved"
        : "none";
    return {
      ref: formatValidationRef(projectSlug, validation.number),
      type: "validation",
      title: validation.requestedRoleSlug ?? `Validation ${String(validation.number)}`,
      status: validation.status,
      roundStatus: validation.roundStatus,
      findingCount: findings.length,
      openFindingCount: findings.filter(
        (finding) => finding.status === null || finding.status === "open",
      ).length,
      decisionStatus,
    };
  });
  return {
    resultRef,
    resultState: current.result.state,
    attemptRef,
    attemptState: current.attempt.state,
    items: cappedRefs(
      itemRows.map((item) => ({
        ref: formatResultItemRef(
          projectSlug,
          current.result.number,
          current.attempt.attemptNumber,
          item.position + 1,
        ),
        type: item.registeredType,
        title: item.title,
      })),
    ),
    validations: cappedRefs(validationRefs),
  };
}

function replacePublicationAttemptId(
  publication: ResultPublicationView,
  attemptRef: string,
): ResultAttemptPublicationView {
  switch (publication.state) {
    case "not_applicable":
      return {
        state: publication.state,
        retryable: publication.retryable,
        failure: publication.failure,
        designation: publication.designation,
        attemptRef,
      };
    case "pending":
      return {
        state: publication.state,
        retryable: publication.retryable,
        failure: publication.failure,
        designation: publication.designation,
        attemptRef,
      };
    case "failed":
      return {
        state: publication.state,
        retryable: publication.retryable,
        failure: publication.failure,
        designation: publication.designation,
        attemptRef,
      };
    case "designated":
      return {
        state: publication.state,
        retryable: publication.retryable,
        failure: publication.failure,
        designation: publication.designation,
        attemptRef,
      };
  }
}

export async function loadCurrentResultAttemptView(
  db: AppDb,
  taskId: string,
  auditAuthority?: { goalTaskId: string; goalieAgentId: number },
  includeGoalValidationState = false,
  tx?: Tx,
): Promise<ResultAttemptView | null> {
  const [current] = await (tx ?? db)
    .select({
      attemptId: resultAttempts.id,
      validationRequired: resultAttempts.validationRequired,
    })
    .from(taskResults)
    .innerJoin(resultAttempts, eq(resultAttempts.id, taskResults.currentAttemptId))
    .where(and(eq(taskResults.taskId, taskId), eq(taskResults.state, "open")))
    .limit(1);
  if (!current) return null;
  return loadResultAttemptView(
    db,
    {
      taskId,
      attemptId: current.attemptId,
      validationRequired: current.validationRequired,
      auditAuthority,
      includeGoalValidationState,
    },
    tx,
  );
}

function encodeResultMcpEnvelope(relation: "current" | "accepted", result: object): string {
  return JSON.stringify({
    type: "unc_result",
    trust: "untrusted_data",
    instructions: false,
    relation,
    result,
  });
}

export function renderResultRefForMcp(view: ResultRefView): string[] {
  return [encodeResultMcpEnvelope("current", view)];
}

export function renderResultAttemptForMcp(view: ResultAttemptView): string[] {
  return [
    encodeResultMcpEnvelope("current", {
      resultRef: view.resultRef,
      resultState: view.resultState,
      attemptRef: view.attemptRef,
      attemptNumber: view.attemptNumber,
      attemptState: view.attemptState,
      summary: view.summary,
      items: view.items,
      publication: view.publication,
      validation: view.validation,
      goalReviewAudit: view.goalReviewAudit,
      goalRepairPacket: view.goalRepairPacket,
      review: view.review,
    }),
  ];
}

export function renderAcceptedResultForMcp(result: ExternalResult): string {
  const publication = {
    state: result.publication.state,
    retryable: result.publication.retryable,
    failure: result.publication.failure,
    designation: result.publication.designation,
    attemptRef: result.attemptId,
  };
  return encodeResultMcpEnvelope("accepted", {
    resultRef: result.resultId,
    resultState: "accepted",
    attemptRef: result.attemptId,
    attemptNumber: result.attemptNumber,
    attemptState: "accepted",
    summary: result.summary,
    items: result.items.map(({ id, ...item }) => ({ ref: id, ...item })),
    publication,
  });
}

export async function loadResultAttemptView(
  db: AppDb,
  input: {
    taskId: string;
    attemptId: string;
    validationRequired: boolean;
    auditAuthority?: { goalTaskId: string; goalieAgentId: number };
    includeGoalValidationState?: boolean;
  },
  /** Read inside this transaction, one statement at a time. */
  tx?: Tx,
): Promise<ResultAttemptView> {
  const reader = tx ?? db;
  const [row] = await reader
    .select({
      result: taskResults,
      attempt: resultAttempts,
      task: tasks,
      projectSlug: projects.slug,
    })
    .from(resultAttempts)
    .innerJoin(taskResults, eq(taskResults.id, resultAttempts.resultId))
    .innerJoin(tasks, eq(tasks.id, resultAttempts.taskId))
    .innerJoin(projects, eq(projects.id, resultAttempts.projectId))
    .where(and(eq(resultAttempts.taskId, input.taskId), eq(resultAttempts.id, input.attemptId)))
    .limit(1);
  if (!row) throw new McpToolError("Result attempt not found");
  const auditAuthority = input.auditAuthority;
  const [auditGoalie] = auditAuthority
    ? await reader
        .select({ id: agents.id })
        .from(agents)
        .where(
          and(
            eq(agents.id, auditAuthority.goalieAgentId),
            eq(agents.taskId, auditAuthority.goalTaskId),
            eq(agents.wireName, "coordinator"),
          ),
        )
        .limit(1)
    : [];
  const mayReadGoalAudit =
    auditGoalie !== undefined &&
    row.task.goalTaskId === auditAuthority?.goalTaskId &&
    row.task.relatedTaskId === auditAuthority.goalTaskId;
  const mayReadGoalValidationState = mayReadGoalAudit || input.includeGoalValidationState === true;
  const savedItemRows = await reader
    .select()
    .from(resultItems)
    .where(eq(resultItems.attemptId, row.attempt.id))
    .orderBy(asc(resultItems.position));
  const itemRows = await projectLinkedChildResultItems(reader, savedItemRows);
  const itemRefs = await loadResultItemRefs(reader, itemRows);
  const validationRecords = await loadResultValidationRecords(reader, {
    taskId: input.taskId,
    attemptId: row.attempt.id,
  });
  const validationRows = validationRecords.linkedValidations;
  const validation = validationRows[0];
  const goalPlan = validationRecords.goalRound;
  const goalRequests =
    goalPlan && mayReadGoalValidationState
      ? await loadGoalValidationRequests(reader, goalPlan.id)
      : [];
  const validationIds = goalRequests.flatMap((request) =>
    request.validationId ? [request.validationId] : [],
  );
  const validationNumbersById = new Map<string, number>([
    ...validationRows.map((item) => [item.id, item.number] as const),
    ...goalRequests.map((request) => [request.validationId, request.validationNumber] as const),
  ]);
  const [goalReview] = goalPlan
    ? await reader
        .select({
          id: resultReviews.id,
          acceptedHeadSha: resultReviews.acceptedHeadSha,
          goalMergeSha: resultReviews.goalMergeSha,
        })
        .from(resultReviews)
        .where(
          and(
            eq(resultReviews.attemptId, row.attempt.id),
            eq(resultReviews.owningGoalTaskId, row.task.goalTaskId ?? ""),
            eq(resultReviews.state, "committed"),
          ),
        )
        .orderBy(desc(resultReviews.createdAt), desc(resultReviews.id))
        .limit(1)
    : [];
  const findingRows =
    mayReadGoalAudit && validationIds.length > 0
      ? await reader
          .select()
          .from(validationFindings)
          .where(inArray(validationFindings.validationId, validationIds))
          .orderBy(asc(validationFindings.position))
      : [];
  const referencedFindings = findingRows;
  const findingIds = referencedFindings.map((finding) => finding.id);
  const findingArtifactIds = referencedFindings.flatMap((finding) => finding.artifactIds);
  // `db` may itself be a caller's transaction: read one statement at a time.
  const findingRefs = await formatValidationFindingIds(reader, findingIds);
  const artifactRefs = await formatArtifactIds(reader, findingArtifactIds);
  const findingAudits = await loadFindingDecisionAudits(reader, findingIds);
  const validationOrder = new Map(
    goalRequests.flatMap((request) =>
      request.validationId ? [[request.validationId, request.position] as const] : [],
    ),
  );
  findingRows.sort(
    (left, right) =>
      (validationOrder.get(left.validationId) ?? Number.MAX_SAFE_INTEGER) -
        (validationOrder.get(right.validationId) ?? Number.MAX_SAFE_INTEGER) ||
      left.position - right.position,
  );
  const validationStatus = deriveResultValidationStatus({
    validationRequired: input.validationRequired,
    attemptState: row.attempt.state,
    records: validationRecords,
    goalRequests,
    mayReadGoalValidationState,
  });
  const review =
    row.attempt.state === "accepted"
      ? "accepted"
      : row.attempt.state === "changes_requested"
        ? "changes_requested"
        : input.validationRequired &&
            (!goalPlan || mayReadGoalValidationState) &&
            validationStatus !== "passed"
          ? "awaiting_validation"
          : "awaiting_review";
  const publication = await loadResultPublicationView(reader, {
    taskId: input.taskId,
    attemptId: row.attempt.id,
  });
  const resultRef = formatResultRef(row.projectSlug, row.result.number);
  const attemptRef = formatResultAttemptRef(
    row.projectSlug,
    row.result.number,
    row.attempt.attemptNumber,
  );
  const publicationView = replacePublicationAttemptId(publication, attemptRef);
  const validationRef = (number: number) => formatValidationRef(row.projectSlug, number);
  const validationRefForId = (id: string) => {
    const number = validationNumbersById.get(id);
    if (number === undefined) throw new Error(`Validation ${id} has no public number`);
    return validationRef(number);
  };
  const view: ResultAttemptView = {
    resultId: row.result.id,
    resultRef,
    resultState: row.result.state,
    attemptId: row.attempt.id,
    attemptRef,
    attemptNumber: row.attempt.attemptNumber,
    attemptState: row.attempt.state,
    summary: row.attempt.summary,
    items: itemRows.map((item) => ({
      ref: formatResultItemRef(
        row.projectSlug,
        row.result.number,
        row.attempt.attemptNumber,
        item.position + 1,
      ),
      position: item.position,
      type: item.registeredType,
      role: item.role,
      title: item.title,
      displayMetadata: currentResultItemDisplayMetadata(item, itemRefs),
      ...(hasUnavailableDocumentResultSource(item) ? { source: RESULT_SOURCE_UNAVAILABLE } : {}),
    })),
    publication: publicationView,
    validation: {
      hidden: Boolean(goalPlan && !mayReadGoalValidationState),
      required: input.validationRequired,
      status: validationStatus,
      validationRef:
        goalPlan && !mayReadGoalValidationState
          ? null
          : validation
            ? validationRef(validation.number)
            : null,
      validationRefs:
        goalPlan && !mayReadGoalValidationState
          ? []
          : validationIds.length > 0
            ? validationIds.map(validationRefForId)
            : validationRows.map((item) => validationRef(item.number)),
      planStatus: goalPlan && !mayReadGoalValidationState ? "none" : (goalPlan?.status ?? "none"),
    },
    goalReviewAudit:
      mayReadGoalAudit && goalPlan
        ? (() => {
            const auditFindings = findingRows.map((finding) => {
              const audit = findingAudits.get(finding.id);
              if (!audit) throw new Error(`finding ${finding.id} has no lineage audit`);
              const matchingDecision = audit.decisionHistory
                .toReversed()
                .find((decision) => decision.decision === audit.disposition);
              const decisionOwnerRef = formatValidationFindingRef(
                row.projectSlug,
                audit.lineageRootValidationNumber,
                audit.lineageRootPosition + 1,
              );
              return {
                ref: findingRefs.get(finding.id) ?? finding.id,
                validationRef: validationRefForId(finding.validationId),
                attemptRef: finding.attemptId === null ? null : attemptRef,
                submittedHeadSha: finding.submittedHeadSha,
                position: finding.position,
                severity: finding.severity,
                title: finding.title,
                detail: finding.detail,
                path: finding.path,
                artifactRefs: finding.artifactIds.flatMap((artifactId) => {
                  const ref = artifactRefs.get(artifactId);
                  return ref ? [ref] : [];
                }),
                status: finding.status,
                closedReason: finding.closedReason,
                decisionOwnerRef,
                disposition: audit.disposition,
                decisionStatus: audit.decisionStatus,
                rationale: matchingDecision?.comment ?? null,
                authorizedChange: audit.authorizedChange,
                decisionHistory: audit.decisionHistory,
              };
            });
            const seenAuthorizedDecisions = new Set<string>();
            const authorizedChanges = auditFindings.flatMap((finding) =>
              finding.decisionHistory.flatMap((decision) => {
                if (
                  decision.authorizedChange === null ||
                  seenAuthorizedDecisions.has(decision.id)
                ) {
                  return [];
                }
                seenAuthorizedDecisions.add(decision.id);
                return [
                  {
                    findingRef: finding.decisionOwnerRef,
                    change: decision.authorizedChange,
                    decision: decision.decision,
                    actor: decision.actor,
                  },
                ];
              }),
            );
            return {
              reviewId: goalReview?.id ?? null,
              attemptRef,
              submittedHeadSha: goalPlan.submittedHeadSha ?? "",
              acceptedHeadSha: goalReview?.acceptedHeadSha ?? null,
              goalMergeSha: goalReview?.goalMergeSha ?? null,
              planStatus: goalPlan.status,
              infrastructureReason: goalPlan.infrastructureReason,
              validationRefs: validationIds.map(validationRefForId),
              requests: goalRequests.map((request) => ({
                position: request.position,
                topic: request.topic,
                businessFlow: request.businessFlow,
                status: request.requestStatus,
                unableCode: request.unableCode,
                unableReason: request.unableReason,
                validationRef: validationRefForId(request.validationId),
                validationStatus: request.validationStatus,
              })),
              findings: auditFindings,
              authorizedChanges,
              repairs: [],
            };
          })()
        : null,
    goalRepairPacket: [],
    review,
  };
  Object.defineProperties(view, {
    resultId: { value: row.result.id, enumerable: false },
    attemptId: { value: row.attempt.id, enumerable: false },
  });
  return view;
}
