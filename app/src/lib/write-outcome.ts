/**
 * How a failed repository setup request ended, from the client's side. Only an
 * explicit refusal proves nothing was written: every other failure (a coded
 * internal error, a timeout, an abort, a lost or unparseable response) may sit
 * on a committed write whose acknowledgement never arrived, so the caller
 * reconciles by reading current state and never replays.
 */

/** tRPC codes a procedure throws before it commits. */
const EXPLICIT_REFUSALS = new Set([
  "BAD_REQUEST",
  "CONFLICT",
  "PRECONDITION_FAILED",
  "FORBIDDEN",
  "UNAUTHORIZED",
  "NOT_FOUND",
  "PARSE_ERROR",
  "TOO_MANY_REQUESTS",
]);

/** Message the server sends when no runtime can reach the repository. */
export const REPOSITORY_RUNTIME_REQUIRED_CODE = "repository_runtime_required";

export type WriteOutcome =
  | { kind: "refused"; code: string; message: string }
  | { kind: "uncertain" };

/** The tRPC error code a caught value carries, or null when it has none. */
// eslint-disable-next-line @typescript-eslint/no-restricted-types -- inspects caught values.
export function trpcErrorCode(error: unknown): string | null {
  if (typeof error !== "object" || error === null || !("data" in error)) return null;
  const data = error.data;
  if (typeof data !== "object" || data === null || !("code" in data)) return null;
  return typeof data.code === "string" ? data.code : null;
}

// eslint-disable-next-line @typescript-eslint/no-restricted-types -- inspects caught values.
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : "";
}

// eslint-disable-next-line @typescript-eslint/no-restricted-types -- inspects caught values.
export function writeOutcome(error: unknown): WriteOutcome {
  const code = trpcErrorCode(error);
  return code !== null && EXPLICIT_REFUSALS.has(code)
    ? { kind: "refused", code, message: messageOf(error) }
    : { kind: "uncertain" };
}

/** True only for the coded runtime refusal, never for other precondition failures. */
// eslint-disable-next-line @typescript-eslint/no-restricted-types -- inspects caught values.
export function isRepositoryRuntimeRequired(error: unknown): boolean {
  return (
    trpcErrorCode(error) === "PRECONDITION_FAILED" &&
    messageOf(error) === REPOSITORY_RUNTIME_REQUIRED_CODE
  );
}

export type VerificationFailure =
  /** No runtime can reach the repository. */
  | { kind: "runtime" }
  /** The forge or the integration refused access. */
  | { kind: "access"; message: string }
  /** Repository setup changed under the request. */
  | { kind: "conflict"; message: string }
  /** Any other explicit refusal, shown as the server worded it. */
  | { kind: "refused"; message: string }
  | { kind: "uncertain" };

/** Classifies a failed probe, create or add for the form that sent it. */
// eslint-disable-next-line @typescript-eslint/no-restricted-types -- inspects caught values.
export function verificationFailure(error: unknown): VerificationFailure {
  if (isRepositoryRuntimeRequired(error)) return { kind: "runtime" };
  const outcome = writeOutcome(error);
  if (outcome.kind === "uncertain") return outcome;
  if (outcome.code === "BAD_REQUEST") return { kind: "access", message: outcome.message };
  if (outcome.code === "CONFLICT") return { kind: "conflict", message: outcome.message };
  return { kind: "refused", message: outcome.message };
}
