/**
 * Attempt validation status shared by the Result attempt view and the Slack
 * Result card. `result_attempts.validation_standing` is NULL both before a
 * round opens and after a round passed, so the status reads the linked
 * validation rows, the attempt's lifecycle validation facts and the goalie
 * round instead of the standing column.
 */
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import {
  isMemberValidationCancellation,
  taskLifecycleEventPayloadSchema,
} from "@/lib/lifecycle-events";
import type { AppDb } from "@/server/db/client";
import {
  events,
  resultValidationLinks,
  validationRounds,
  validations,
  type ResultAttemptState,
} from "@/server/db/schema";
import type { ResultAttemptView } from "./types";

type Tx = Parameters<Parameters<AppDb["transaction"]>[0]>[0];

export type ResultValidationStatus = ResultAttemptView["validation"]["status"];

export interface ResultValidationRecords {
  /** Validations linked to the attempt, newest first. */
  linkedValidations: { id: string; number: number; status: string }[];
  /** The attempt's newest lifecycle validation fact is `ValidationUnavailable`. */
  validationUnavailable: boolean;
  /** ...and records a project member ending the round, not a validator that could not run. */
  validationCancelledByMember: boolean;
  /** The newest goalie round on the attempt. */
  goalRound:
    | {
        id: string;
        status: "running" | "terminal";
        submittedHeadSha: string | null;
        infrastructureReason: string | null;
      }
    | undefined;
}

export interface GoalValidationRequest {
  validationId: string;
  validationNumber: number;
  position: number;
  topic: string;
  businessFlow: string;
  requestStatus: "queued" | "running" | "completed" | "unable";
  unableCode: string | null;
  unableReason: string | null;
  validationStatus: "completed" | "running" | "errored";
}

const RESULT_VALIDATION_FACT_TYPES = [
  "ValidationUnavailable",
  "ResultValidationStarted",
  "ResultValidationCompleted",
  "ResultValidationErrored",
  "ResultValidationCancelled",
] as const;

export async function loadResultValidationRecords(
  db: AppDb | Tx,
  input: { taskId: string; attemptId: string },
): Promise<ResultValidationRecords> {
  const linkedValidations = await db
    .select({
      id: validations.id,
      number: validations.number,
      status: validations.status,
    })
    .from(resultValidationLinks)
    .innerJoin(validations, eq(validations.id, resultValidationLinks.validationId))
    .where(eq(resultValidationLinks.attemptId, input.attemptId))
    .orderBy(desc(validations.createdAt));
  const lifecycleValidationRows = await db
    .select({ id: events.id, payload: events.payload })
    .from(events)
    .where(
      and(
        eq(events.taskId, input.taskId),
        inArray(events.eventType, [...RESULT_VALIDATION_FACT_TYPES]),
      ),
    )
    .orderBy(desc(events.createdAt), desc(events.id));
  const latestValidationFact = lifecycleValidationRows
    .map((event) => taskLifecycleEventPayloadSchema.safeParse(event.payload))
    .find(
      (parsed) =>
        parsed.success &&
        (parsed.data.type === "ValidationUnavailable" ||
          parsed.data.type === "ResultValidationStarted" ||
          parsed.data.type === "ResultValidationCompleted" ||
          parsed.data.type === "ResultValidationErrored" ||
          parsed.data.type === "ResultValidationCancelled") &&
        parsed.data.owner.kind === "result" &&
        parsed.data.owner.attemptId === input.attemptId,
    );
  const unavailableFact =
    latestValidationFact?.success === true &&
    latestValidationFact.data.type === "ValidationUnavailable"
      ? latestValidationFact.data
      : null;
  const [goalRoundRow] = await db
    .select({
      id: validationRounds.id,
      status: validationRounds.status,
      submittedHeadSha: validations.commitSha,
      infrastructureReason: validations.unavailableReason,
    })
    .from(validationRounds)
    .innerJoin(validations, eq(validations.roundId, validationRounds.id))
    .where(
      and(
        eq(validationRounds.taskId, input.taskId),
        eq(validationRounds.attemptId, input.attemptId),
        eq(validations.requesterKind, "goalie"),
      ),
    )
    .orderBy(desc(validationRounds.id))
    .limit(1);
  return {
    linkedValidations,
    validationUnavailable: unavailableFact !== null,
    validationCancelledByMember:
      unavailableFact !== null && isMemberValidationCancellation(unavailableFact),
    goalRound: goalRoundRow
      ? {
          ...goalRoundRow,
          status: goalRoundRow.status === "running" ? "running" : "terminal",
        }
      : undefined,
  };
}

export async function loadGoalValidationRequests(
  db: AppDb | Tx,
  roundId: string,
): Promise<GoalValidationRequest[]> {
  const rows = await db
    .select({
      validationId: validations.id,
      validationNumber: validations.number,
      topic: validations.requestedRoleSlug,
      businessFlow: validations.result,
      requestStatus: validations.status,
      unableCode: validations.unavailableCode,
      unableReason: validations.unavailableReason,
      validationStatus: validations.status,
    })
    .from(validations)
    .where(and(eq(validations.roundId, roundId), eq(validations.requesterKind, "goalie")))
    .orderBy(asc(validations.createdAt), asc(validations.id));
  return rows.map((request, position) => ({
    ...request,
    position,
    topic: request.topic ?? "validation",
    businessFlow: request.businessFlow ?? "",
    requestStatus:
      request.requestStatus === "queued" ||
      request.requestStatus === "running" ||
      request.requestStatus === "completed"
        ? request.requestStatus
        : "unable",
    validationStatus:
      request.validationStatus === "completed"
        ? "completed"
        : request.validationStatus === "queued" || request.validationStatus === "running"
          ? "running"
          : "errored",
  }));
}

/**
 * Status of the attempt's validation. A caller without goalie authority sees
 * a goalie round only through the attempt state. `goalRequests` must hold the
 * goalie round's requests whenever the caller may read them.
 */
export function deriveResultValidationStatus(input: {
  validationRequired: boolean;
  attemptState: ResultAttemptState;
  records: ResultValidationRecords;
  goalRequests: readonly Pick<GoalValidationRequest, "requestStatus" | "validationStatus">[];
  mayReadGoalValidationState: boolean;
}): ResultValidationStatus {
  if (!input.validationRequired) return "not_required";
  const { goalRound, linkedValidations, validationUnavailable } = input.records;
  if (goalRound && !input.mayReadGoalValidationState) {
    return input.attemptState === "accepted"
      ? "passed"
      : input.attemptState === "changes_requested"
        ? "cancelled"
        : "pending";
  }
  if (validationUnavailable) return "unavailable";
  if (goalRound) {
    if (
      goalRound.status === "running" ||
      input.goalRequests.some((request) => request.validationStatus === "running")
    ) {
      return "running";
    }
    return input.goalRequests.some(
      (request) => request.requestStatus === "unable" || request.validationStatus !== "completed",
    )
      ? "failed"
      : "passed";
  }
  const [validation] = linkedValidations;
  if (!validation) return "pending";
  return validation.status === "running"
    ? "running"
    : validation.status === "completed"
      ? "passed"
      : "cancelled";
}
