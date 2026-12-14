export const RESULT_ACCEPT_OUTCOME_ORIGIN_NAMESPACE = "result_accept_outcome";
export const RESULT_ACCEPT_OUTCOME_ORIGIN_PREFIX = `${RESULT_ACCEPT_OUTCOME_ORIGIN_NAMESPACE}:`;

export const resultAcceptOutcomeStatuses = [
  "acceptance_confirmed",
  "acceptance_returned",
  "acceptance_not_applied",
  "acceptance_ended",
] as const;
export type ResultAcceptOutcomeStatus = (typeof resultAcceptOutcomeStatuses)[number];

export function isResultAcceptOutcomeStatus(status: string): status is ResultAcceptOutcomeStatus {
  return resultAcceptOutcomeStatuses.some((outcome) => outcome === status);
}

export const resultAcceptConversionReasons = [
  "memory_conflict",
  "document_conflict",
  "document_repair",
] as const;
export const resultAcceptOutcomeReasons = [
  ...resultAcceptConversionReasons,
  "cancelled",
  "invalidated",
] as const;
export type ResultAcceptOutcomeReason = (typeof resultAcceptOutcomeReasons)[number];
