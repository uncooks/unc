import { projectLinkedChildResultItems } from "./linked-child-projection";
import type { Tx } from "@/server/task-state/tx";
import { loadTaskLifecycleReplay } from "@/server/lifecycle/projector";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { taskLifecycleEventPayloadSchema, type ClosingResult } from "@/lib/lifecycle-events";
import type { AppDb } from "@/server/db/client";
import {
  events,
  projects,
  resultAttempts,
  resultItems,
  resultReviews,
  taskResults,
  taskStates,
  tasks,
} from "@/server/db/schema";
import { loadResultPublicationView, loadResultPublicationViews } from "./publication";
import { resultPublicationViewSchema, type ResultPublicationView } from "./types";
import { formatResultAttemptRef, formatResultItemRef, formatResultRef } from "@/lib/unc-ref";
import {
  hasUnavailableDocumentResultSource,
  RESULT_SOURCE_UNAVAILABLE,
} from "./source-availability";

export const externalResultItemSchema = z
  .object({
    id: z.string().min(1),
    position: z.number().int().nonnegative(),
    type: z.enum([
      "repository_snapshot",
      "goal_child_snapshot",
      "document_revision",
      "document_proposal",
      "provider_observation",
      "artifact",
      "task",
      "related_result",
      "action_receipt",
    ]),
    role: z.enum(["primary", "supporting", "context", "receipt"]),
    title: z.string(),
    source: z.literal(RESULT_SOURCE_UNAVAILABLE).optional(),
  })
  .strict();

export const externalResultSchema = z
  .object({
    resultId: z.string().min(1),
    attemptId: z.string().min(1),
    attemptNumber: z.number().int().positive(),
    summary: z.string(),
    items: z.array(externalResultItemSchema),
    publication: resultPublicationViewSchema,
  })
  .strict();

export type ExternalResult = z.infer<typeof externalResultSchema>;

type ExternalAttemptRow = Pick<
  typeof resultAttempts.$inferSelect,
  "id" | "resultId" | "attemptNumber" | "summary"
> & { resultNumber: number; projectSlug: string };
type ExternalItemRow = Pick<
  typeof resultItems.$inferSelect,
  "id" | "attemptId" | "position" | "registeredType" | "role" | "title"
> & { displayMetadata?: typeof resultItems.$inferSelect.displayMetadata } & Partial<
    Pick<
      typeof resultItems.$inferSelect,
      "documentId" | "documentRevisionId" | "documentProposalId" | "providerObservationId"
    >
  >;

export interface WinningAcceptedResultWitness {
  taskId: string;
  resultId: string;
  attemptId: string;
  reviewId: string;
}

type WinningAttemptRow = ExternalAttemptRow &
  WinningAcceptedResultWitness & {
    attemptNumber: number;
    summary: string;
  };

export const ACCEPTING_REVIEW_DECISIONS = [
  "accept",
  "member_completion",
  "member_override",
  "provider_merge",
] as const;

const ambiguousWinner = (taskId: string) =>
  new Error(`task ${taskId} has ambiguous winning Result authority`);

/**
 * Winners named by the closing `TaskCompleted` itself (`closingResult`). The
 * closing fact is the close owner: cycle, cause and millisecond `created_at`
 * match the projected cycle, closure cause and `finished_at`. The named Result
 * may belong to an earlier cycle, so it is validated in full: accepted, its
 * current attempt accepted, and a committed accepting review whose action event
 * is the exact `ResultAccepted` or the applied close of that Result's cycle.
 * Anything else throws rather than falling back to another Result.
 *
 * Also returns the closed-success tasks this statement saw: no other task can
 * have a winner. `OFFSET 0` keeps the event lookup per eligible task. Without
 * it the planner may read every task's closing facts and join afterwards. The
 * lookup returns all matching facts so that two of them stay ambiguous.
 */
async function loadClosingResultWinners(
  db: AppDb | Tx,
  taskIds: readonly string[],
): Promise<{ closedSuccessTaskIds: Set<string>; winners: Map<string, WinningAttemptRow> }> {
  const closes = await db
    .select({
      taskId: taskStates.taskId,
      payload: sql<typeof events.$inferSelect.payload | null>`closing.payload`,
      createdAt: sql<Date | null>`closing.created_at`.mapWith(events.createdAt),
      stateCycle: taskStates.cycle,
      closureCause: taskStates.closureCause,
      finishedAt: taskStates.finishedAt,
    })
    .from(taskStates)
    .leftJoin(
      sql`LATERAL (SELECT ev.payload, ev.created_at FROM events ev
        WHERE ev.lifecycle_subject_kind = 'task' AND ev.lifecycle_task_id = ${taskStates.taskId}
          AND ev.event_type = 'TaskCompleted' AND (ev.payload -> 'closingResult') IS NOT NULL
        OFFSET 0) closing`,
      sql`true`,
    )
    .where(
      and(
        inArray(taskStates.taskId, [...taskIds]),
        eq(taskStates.phase, "closed"),
        eq(taskStates.outcome, "success"),
      ),
    );
  const closedSuccessTaskIds = new Set(closes.map((close) => close.taskId));
  const pointers = new Map<string, ClosingResult>();
  for (const close of closes) {
    if (close.createdAt === null) continue;
    const payload = taskLifecycleEventPayloadSchema.safeParse(close.payload);
    if (
      !payload.success ||
      payload.data.type !== "TaskCompleted" ||
      payload.data.closingResult === undefined ||
      payload.data.cycle !== close.stateCycle ||
      payload.data.cause !== close.closureCause ||
      close.finishedAt === null ||
      close.createdAt.getTime() !== close.finishedAt.getTime()
    )
      continue;
    if (pointers.has(close.taskId)) throw ambiguousWinner(close.taskId);
    pointers.set(close.taskId, payload.data.closingResult);
  }
  const winners = new Map<string, WinningAttemptRow>();
  for (const [taskId, pointer] of pointers) {
    const [row] = await db
      .select({
        resultState: taskResults.state,
        resultCycle: taskResults.cycle,
        currentAttemptId: taskResults.currentAttemptId,
        resultNumber: taskResults.number,
        attemptState: resultAttempts.state,
        attemptCycle: resultAttempts.cycle,
        attemptNumber: resultAttempts.attemptNumber,
        summary: resultAttempts.summary,
        reviewState: resultReviews.state,
        reviewDecision: resultReviews.decision,
        actionEventId: resultReviews.actionEventId,
        actionEventType: events.eventType,
        actionEventPayload: events.payload,
        projectSlug: projects.slug,
      })
      .from(taskResults)
      .innerJoin(projects, eq(projects.id, taskResults.projectId))
      .innerJoin(
        resultAttempts,
        and(
          eq(resultAttempts.projectId, taskResults.projectId),
          eq(resultAttempts.taskId, taskResults.taskId),
          eq(resultAttempts.resultId, taskResults.id),
          eq(resultAttempts.id, pointer.attemptId),
        ),
      )
      .innerJoin(
        resultReviews,
        and(
          eq(resultReviews.projectId, resultAttempts.projectId),
          eq(resultReviews.taskId, resultAttempts.taskId),
          eq(resultReviews.resultId, resultAttempts.resultId),
          eq(resultReviews.attemptId, resultAttempts.id),
          eq(resultReviews.id, pointer.reviewId),
        ),
      )
      .leftJoin(events, and(eq(events.id, resultReviews.actionEventId), eq(events.taskId, taskId)))
      .where(and(eq(taskResults.taskId, taskId), eq(taskResults.id, pointer.resultId)))
      .limit(1);
    if (
      row?.resultState !== "accepted" ||
      row.resultCycle !== pointer.cycle ||
      row.currentAttemptId !== pointer.attemptId ||
      row.attemptState !== "accepted" ||
      row.attemptCycle !== pointer.cycle ||
      row.reviewState !== "committed" ||
      !(ACCEPTING_REVIEW_DECISIONS as readonly string[]).includes(row.reviewDecision) ||
      row.actionEventId === null
    )
      throw ambiguousWinner(taskId);
    const action = taskLifecycleEventPayloadSchema.safeParse(row.actionEventPayload);
    const exactAcceptance =
      row.actionEventType === "ResultAccepted" &&
      action.success &&
      action.data.type === "ResultAccepted" &&
      action.data.resultId === pointer.resultId &&
      action.data.attemptId === pointer.attemptId &&
      action.data.reviewId === pointer.reviewId;
    const cycleCloseAcceptance =
      row.actionEventType === "TaskCompleted" &&
      action.success &&
      action.data.type === "TaskCompleted" &&
      action.data.cycle === pointer.cycle &&
      (await loadTaskLifecycleReplay(db, taskId)).appliedEventIds.has(row.actionEventId);
    if (!exactAcceptance && !cycleCloseAcceptance) throw ambiguousWinner(taskId);
    winners.set(taskId, {
      taskId,
      resultId: pointer.resultId,
      attemptId: pointer.attemptId,
      reviewId: pointer.reviewId,
      id: pointer.attemptId,
      attemptNumber: row.attemptNumber,
      summary: row.summary,
      resultNumber: row.resultNumber,
      projectSlug: row.projectSlug,
    });
  }
  return { closedSuccessTaskIds, winners };
}

/**
 * Resolve the Result attempt whose accepting review owns the task's exact
 * closed-success lifecycle event. A close that names its Result
 * (`closingResult`) wins through `loadClosingResultWinners`, whatever cycle
 * that Result belongs to; otherwise only the current cycle's Results compete. Accepted history outside that event stays
 * queryable as history but cannot become the live winner.
 *
 * A review proves acceptance through its action event: either the exact
 * `ResultAccepted` fact, or the applied close owner. The close owner is the
 * `TaskCompleted` whose cycle, cause, and millisecond `created_at` match the
 * projected cycle, closure cause, and `finished_at`. The lifecycle cursor is
 * no witness: obsolete facts after the close still advance it.
 */
export async function loadWinningAcceptedResultWitnesses(
  db: AppDb | Tx,
  taskIds: readonly string[],
): Promise<Map<string, WinningAttemptRow>> {
  if (taskIds.length === 0) return new Map();
  const { closedSuccessTaskIds: eligible, winners: named } = await loadClosingResultWinners(
    db,
    taskIds,
  );
  const remaining = [...eligible].filter((taskId) => !named.has(taskId));
  if (remaining.length === 0) return named;
  const rows = await db
    .select({
      taskId: tasks.id,
      executionPolicy: tasks.executionPolicy,
      resultId: taskResults.id,
      attemptId: resultAttempts.id,
      reviewId: resultReviews.id,
      attemptNumber: resultAttempts.attemptNumber,
      summary: resultAttempts.summary,
      resultNumber: taskResults.number,
      projectSlug: projects.slug,
      actionEventId: resultReviews.actionEventId,
      actionEventType: events.eventType,
      actionEventPayload: events.payload,
      actionEventCreatedAt: events.createdAt,
      stateCycle: taskStates.cycle,
      closureCause: taskStates.closureCause,
      finishedAt: taskStates.finishedAt,
    })
    .from(tasks)
    .innerJoin(taskStates, eq(taskStates.taskId, tasks.id))
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .leftJoin(
      taskResults,
      and(
        eq(taskResults.taskId, tasks.id),
        eq(taskResults.cycle, taskStates.cycle),
        eq(taskResults.state, "accepted"),
      ),
    )
    .leftJoin(
      resultAttempts,
      and(
        eq(resultAttempts.projectId, taskResults.projectId),
        eq(resultAttempts.taskId, taskResults.taskId),
        eq(resultAttempts.resultId, taskResults.id),
        eq(resultAttempts.cycle, taskResults.cycle),
        eq(resultAttempts.id, taskResults.currentAttemptId),
        eq(resultAttempts.state, "accepted"),
      ),
    )
    .leftJoin(
      resultReviews,
      and(
        eq(resultReviews.projectId, resultAttempts.projectId),
        eq(resultReviews.taskId, resultAttempts.taskId),
        eq(resultReviews.resultId, resultAttempts.resultId),
        eq(resultReviews.attemptId, resultAttempts.id),
        inArray(resultReviews.decision, [...ACCEPTING_REVIEW_DECISIONS]),
        eq(resultReviews.state, "committed"),
      ),
    )
    .leftJoin(events, and(eq(events.id, resultReviews.actionEventId), eq(events.taskId, tasks.id)))
    .where(
      and(
        inArray(tasks.id, remaining),
        eq(taskStates.phase, "closed"),
        eq(taskStates.outcome, "success"),
      ),
    );
  const closedSuccessTaskIds = new Set<string>();
  const checkpointTasks = new Set<string>();
  const acceptanceEvents = new Map<string, string>();
  const rowsByTask = new Map<string, WinningAttemptRow[]>();
  for (const row of rows) {
    closedSuccessTaskIds.add(row.taskId);
    if (
      row.executionPolicy.retention === "conversation" &&
      row.executionPolicy.resultRequirement === "optional"
    )
      checkpointTasks.add(row.taskId);
    if (
      row.resultId === null ||
      row.attemptId === null ||
      row.reviewId === null ||
      row.attemptNumber === null ||
      row.summary === null ||
      row.resultNumber === null
    ) {
      continue;
    }
    const actionPayload = taskLifecycleEventPayloadSchema.safeParse(row.actionEventPayload);
    const exactAcceptance =
      row.actionEventType === "ResultAccepted" &&
      actionPayload.success &&
      actionPayload.data.type === "ResultAccepted" &&
      actionPayload.data.resultId === row.resultId &&
      actionPayload.data.attemptId === row.attemptId &&
      actionPayload.data.reviewId === row.reviewId;
    const closeOwnerAcceptance =
      row.actionEventType === "TaskCompleted" &&
      actionPayload.success &&
      actionPayload.data.type === "TaskCompleted" &&
      actionPayload.data.cycle === row.stateCycle &&
      actionPayload.data.cause === row.closureCause &&
      row.actionEventCreatedAt !== null &&
      row.finishedAt !== null &&
      row.actionEventCreatedAt.getTime() === row.finishedAt.getTime();
    if (!exactAcceptance && !closeOwnerAcceptance) continue;
    if (row.actionEventId) acceptanceEvents.set(row.attemptId, row.actionEventId);
    const group = rowsByTask.get(row.taskId) ?? [];
    group.push({
      taskId: row.taskId,
      resultId: row.resultId,
      attemptId: row.attemptId,
      reviewId: row.reviewId,
      id: row.attemptId,
      attemptNumber: row.attemptNumber,
      summary: row.summary,
      resultNumber: row.resultNumber,
      projectSlug: row.projectSlug,
    });
    rowsByTask.set(row.taskId, group);
  }
  const winners = new Map<string, WinningAttemptRow>(named);
  for (const taskId of closedSuccessTaskIds) {
    const taskRows = rowsByTask.get(taskId) ?? [];
    const candidates = new Map<string, WinningAttemptRow[]>();
    for (const row of taskRows) {
      const key = `${row.resultId}:${row.attemptId}`;
      const group = candidates.get(key) ?? [];
      group.push(row);
      candidates.set(key, group);
    }
    const validCandidates = [...candidates.values()].filter((candidate) => candidate.length === 1);
    const hasInvalidCandidate = [...candidates.values()].some(
      (candidate) => candidate.length !== 1,
    );
    if (hasInvalidCandidate || (validCandidates.length > 1 && !checkpointTasks.has(taskId))) {
      throw new Error(`task ${taskId} has ambiguous winning Result authority`);
    }
    let winner = validCandidates[0]?.[0];
    if (validCandidates.length > 1) {
      const replay = await loadTaskLifecycleReplay(db, taskId);
      const sequence = new Map(replay.orderedEvents.map((event, index) => [event.id, index]));
      let latest = -1;
      for (const candidate of validCandidates) {
        const row = candidate[0];
        const eventId = row && acceptanceEvents.get(row.attemptId);
        const rank = eventId ? sequence.get(eventId) : undefined;
        if (!eventId || rank === undefined || !replay.appliedEventIds.has(eventId))
          throw new Error(`task ${taskId} has ambiguous winning Result authority`);
        if (rank > latest) {
          latest = rank;
          winner = row;
        }
      }
    }
    if (!winner) continue;
    winners.set(taskId, winner);
  }
  return winners;
}

export function projectExternalResult(
  attempt: ExternalAttemptRow,
  items: readonly ExternalItemRow[],
  publication: ResultPublicationView,
): ExternalResult {
  const resultRef = formatResultRef(attempt.projectSlug, attempt.resultNumber);
  const attemptRef = formatResultAttemptRef(
    attempt.projectSlug,
    attempt.resultNumber,
    attempt.attemptNumber,
  );
  return externalResultSchema.parse({
    resultId: resultRef,
    attemptId: attemptRef,
    attemptNumber: attempt.attemptNumber,
    summary: attempt.summary,
    items: items.map((item) => ({
      id: formatResultItemRef(
        attempt.projectSlug,
        attempt.resultNumber,
        attempt.attemptNumber,
        item.position + 1,
      ),
      position: item.position,
      type: item.registeredType,
      role: item.role,
      title: item.title,
      ...(hasUnavailableDocumentResultSource({
        ...item,
        documentId: item.documentId ?? null,
        documentRevisionId: item.documentRevisionId ?? null,
        documentProposalId: item.documentProposalId ?? null,
        providerObservationId: item.providerObservationId ?? null,
      })
        ? { source: RESULT_SOURCE_UNAVAILABLE }
        : {}),
    })),
    publication: { ...publication, attemptId: attemptRef },
  });
}

export async function loadExternalResultForAttempt(
  db: AppDb | Tx,
  taskId: string,
  attemptId: string,
  /** The attempt's items the caller read and holds frozen in this transaction. */
  knownItems?: readonly (typeof resultItems.$inferSelect)[],
): Promise<ExternalResult | null> {
  const [attempt] = await db
    .select({
      id: resultAttempts.id,
      resultId: resultAttempts.resultId,
      attemptNumber: resultAttempts.attemptNumber,
      summary: resultAttempts.summary,
      resultNumber: taskResults.number,
      projectSlug: projects.slug,
    })
    .from(resultAttempts)
    .innerJoin(taskResults, eq(taskResults.id, resultAttempts.resultId))
    .innerJoin(projects, eq(projects.id, resultAttempts.projectId))
    .where(and(eq(resultAttempts.taskId, taskId), eq(resultAttempts.id, attemptId)))
    .limit(1);
  if (!attempt) return null;
  const items = knownItems
    ? knownItems.map((item) => ({
        id: item.id,
        attemptId: item.attemptId,
        position: item.position,
        registeredType: item.registeredType,
        role: item.role,
        title: item.title,
        displayMetadata: item.displayMetadata,
        documentId: item.documentId,
        documentRevisionId: item.documentRevisionId,
        documentProposalId: item.documentProposalId,
        providerObservationId: item.providerObservationId,
      }))
    : await db
        .select({
          id: resultItems.id,
          attemptId: resultItems.attemptId,
          position: resultItems.position,
          registeredType: resultItems.registeredType,
          role: resultItems.role,
          title: resultItems.title,
          displayMetadata: resultItems.displayMetadata,
          documentId: resultItems.documentId,
          documentRevisionId: resultItems.documentRevisionId,
          documentProposalId: resultItems.documentProposalId,
          providerObservationId: resultItems.providerObservationId,
        })
        .from(resultItems)
        .where(eq(resultItems.attemptId, attemptId))
        .orderBy(asc(resultItems.position));
  const publication = await loadResultPublicationView(db, { taskId, attemptId });
  return projectExternalResult(
    attempt,
    await projectLinkedChildResultItems(db, items),
    publication,
  );
}

export async function loadAcceptedExternalResults(
  db: AppDb | Tx,
  taskIds: readonly string[],
): Promise<Map<string, ExternalResult>> {
  if (taskIds.length === 0) return new Map();
  const witnesses = await loadWinningAcceptedResultWitnesses(db, taskIds);
  const attempts = [...witnesses.values()];
  if (attempts.length === 0) return new Map();
  const attemptIds = attempts.map((attempt) => attempt.id);
  const items = await db
    .select({
      id: resultItems.id,
      attemptId: resultItems.attemptId,
      position: resultItems.position,
      registeredType: resultItems.registeredType,
      role: resultItems.role,
      title: resultItems.title,
      displayMetadata: resultItems.displayMetadata,
      documentId: resultItems.documentId,
      documentRevisionId: resultItems.documentRevisionId,
      documentProposalId: resultItems.documentProposalId,
      providerObservationId: resultItems.providerObservationId,
    })
    .from(resultItems)
    .where(inArray(resultItems.attemptId, attemptIds))
    .orderBy(asc(resultItems.attemptId), asc(resultItems.position));
  const byAttempt = new Map<string, ExternalItemRow[]>();
  for (const item of await projectLinkedChildResultItems(db, items)) {
    const group = byAttempt.get(item.attemptId) ?? [];
    group.push(item);
    byAttempt.set(item.attemptId, group);
  }
  const publicationViews = await loadResultPublicationViews(
    db,
    attempts.map((attempt) => ({ taskId: attempt.taskId, attemptId: attempt.id })),
  );
  const results = new Map<string, ExternalResult>();
  for (const attempt of attempts) {
    if (!results.has(attempt.taskId)) {
      const publication = publicationViews.get(`${attempt.taskId}:${attempt.id}`);
      if (!publication) throw new Error(`accepted Result ${attempt.id} has no publication view`);
      results.set(
        attempt.taskId,
        projectExternalResult(attempt, byAttempt.get(attempt.id) ?? [], publication),
      );
    }
  }
  return results;
}
