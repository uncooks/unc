import { ExternalCauseBusyError } from "@/server/external-failure/mutation-busy";
import { ValidationCancellationConflictError } from "@/server/engine/validation-cancellation-errors";
import { BrowserQuestionActionConflictError } from "@/server/engine/browser-question-action-error";
import { LifecycleDuplicateError } from "@/server/lifecycle/duplicate-error";
import { TaskOwnerMutationConflictError } from "@/server/task-state/owner-mutation-conflict-error";
import { LifecyclePolicyBusyError } from "@/server/db/lifecycle-policy-busy";
import { LockContentionBusyError } from "@/server/db/lock-contention-busy";
/* eslint-disable @typescript-eslint/no-restricted-types -- caught values are narrowed at the payload-free error boundary. */
import { AsyncLocalStorage } from "node:async_hooks";
import { TRPCError } from "@trpc/server";
import { isMcpToolError } from "@/server/engine/mcp-tool-error";
import { TaskTerminalLeaseBusyError } from "@/server/task-state/terminal-lease";
import { InvalidJsonbPayload } from "../routing/jsonb-safe";

export type OutboxErrorCode =
  | "invalid_text"
  | "disclosure_revoked"
  | "invalid_payload"
  | "outbox_failed"
  | "lease_lost"
  | "channel_not_found"
  | "channel_closed"
  | "channel_not_postable"
  | "unsupported_op"
  | "destination_unauthorized"
  | "root_dismissed"
  | "root_failed"
  | "stale_resolution"
  | "operation_not_found"
  | "operation_not_retryable";

/** Fixed, payload-free public refusal. Never attach a diagnostic cause. */
export class OutboxError extends Error {
  constructor(readonly code: OutboxErrorCode) {
    super(code);
    this.name = "OutboxError";
  }
}

/** Enclose the caller's entire transaction, including commit. */
export async function outboxCallerBoundary<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (
      error instanceof OutboxError ||
      error instanceof TaskTerminalLeaseBusyError ||
      error instanceof LifecyclePolicyBusyError ||
      error instanceof ExternalCauseBusyError
    )
      throw error;
    // Busy without its driver cause: the failed statement carries SQL parameters.
    if (error instanceof LockContentionBusyError) throw new LockContentionBusyError();
    if (error instanceof ValidationCancellationConflictError) throw error;
    if (error instanceof BrowserQuestionActionConflictError) throw error;

    if (error instanceof LifecycleDuplicateError || error instanceof TaskOwnerMutationConflictError)
      throw error;
    if (error instanceof InvalidJsonbPayload) throw new OutboxError("invalid_text");
    if (error instanceof TRPCError && error.code !== "INTERNAL_SERVER_ERROR" && !error.cause)
      throw error;
    if (error instanceof Error && isMcpToolError(error) && !error.failure && !error.cause)
      throw error;
    if (retryScopes.getStore()?.bearing) throw error;
    throw new OutboxError("outbox_failed");
  }
}

/** Worker failures must not expose SQL parameters, provider reasons, or causes. */
export async function outboxWorkerBoundary<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch {
    throw new Error("integration_outbox_worker_failed");
  }
}

const outboxBearingTransactions = new WeakSet<object>();
/** Mark the root transaction object before any payload-bearing write. */
export function markOutboxBearingTx(tx: object): void {
  outboxBearingTransactions.add(tx);
  const scope = retryScopes.getStore();
  if (scope) scope.bearing = true;
}
export function isOutboxBearingTx(tx: object): boolean {
  return outboxBearingTransactions.has(tx);
}
export function sanitizeOutboxBearingFailure(
  error: unknown,
): OutboxError | LifecyclePolicyBusyError | ExternalCauseBusyError | LockContentionBusyError {
  if (error instanceof LifecyclePolicyBusyError || error instanceof ExternalCauseBusyError)
    return error;
  if (error instanceof LockContentionBusyError) return new LockContentionBusyError();
  return new OutboxError(
    error instanceof OutboxError
      ? error.code
      : error instanceof InvalidJsonbPayload
        ? "invalid_text"
        : "outbox_failed",
  );
}

const retryScopes = new AsyncLocalStorage<{ bearing: boolean }>();
/** Enclose the entire retry loop; intermediate DB failures retain their retry metadata. */
export async function withOutboxRetryBoundary<T>(work: () => Promise<T>): Promise<T> {
  if (retryScopes.getStore()) return work();
  const scope = { bearing: false };
  try {
    return await retryScopes.run(scope, work);
  } catch (error) {
    if (!scope.bearing) throw error;
    return outboxCallerBoundary(() =>
      Promise.reject(error instanceof Error ? error : new OutboxError("outbox_failed")),
    );
  }
}
/** Return the original error only inside the retry scope; callers must throw the result. */
export function sanitizeOrDeferOutboxBearingFailure(tx: object, error: unknown): unknown {
  if (!isOutboxBearingTx(tx)) return error;
  const scope = retryScopes.getStore();
  if (scope) {
    scope.bearing = true;
    return error;
  }
  return sanitizeOutboxBearingFailure(error);
}
