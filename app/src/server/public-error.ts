import { AccountDeletionStartedError } from "@/server/db/account-deletion-authority";
import { ProjectDeletionStartedError } from "@/server/db/normal-work-authority";
import { LifecyclePolicyBusyError } from "@/server/db/lifecycle-policy-busy";
import { LockContentionBusyError } from "@/server/db/lock-contention-busy";
import { TaskTerminalLeaseBusyError } from "@/server/task-state/terminal-lease";
/* eslint-disable @typescript-eslint/no-restricted-types -- caught values are narrowed at the public error boundary. */
import { isRepoNotReadyError } from "@/server/git/repo-not-ready";
import { isRuntimeRequiredError } from "@/server/git/runtime-required";
import { TRPCError } from "@trpc/server";
import { getHTTPStatusCodeFromError } from "@trpc/server/http";
import { isMcpToolError, mcpFailureMessage } from "@/server/engine/mcp-tool-error";
import { INTERNAL_SERVER_ERROR_MESSAGE } from "@/server/engine/messages/sentinels";
import { CommandNotDispatchedError, isCommandAckLostError } from "@/server/runtime/command-errors";
import { SessionSupersededError } from "@/server/runtime/session-superseded-error";

export { INTERNAL_SERVER_ERROR_MESSAGE };

/** Public refusals and validated recovery fields supply text. Causes stay server-side. */
export function publicErrorMessage(error: unknown): string {
  if (error instanceof AccountDeletionStartedError || error instanceof ProjectDeletionStartedError)
    return error.message;
  if (
    error instanceof TRPCError &&
    (error.cause instanceof AccountDeletionStartedError ||
      error.cause instanceof ProjectDeletionStartedError)
  )
    return error.cause.message;
  if (
    error instanceof TaskTerminalLeaseBusyError ||
    (error instanceof TRPCError && error.cause instanceof TaskTerminalLeaseBusyError)
  )
    return "task is closing, retry";
  if (isBusyError(error) || (error instanceof TRPCError && isBusyError(error.cause)))
    return "busy, try again";
  if (error instanceof Error && isMcpToolError(error)) {
    return error.failure
      ? (error.safePublicMessage ?? mcpFailureMessage(error.recovery))
      : error.message;
  }
  if (error instanceof Error && (isRepoNotReadyError(error) || isRuntimeRequiredError(error)))
    return error.message;
  if (error instanceof TRPCError && getHTTPStatusCodeFromError(error) < 500) {
    return error.message;
  }
  return INTERNAL_SERVER_ERROR_MESSAGE;
}

function isBusyError(error: unknown): boolean {
  return error instanceof LifecyclePolicyBusyError || error instanceof LockContentionBusyError;
}

/** Persist or deliver safe copy while retaining the failure at its handling site. */
export function reportPublicFailure(error: unknown, label: string): string {
  const message = publicErrorMessage(error);
  if (
    message === INTERNAL_SERVER_ERROR_MESSAGE ||
    (error instanceof Error && isMcpToolError(error) && error.failure)
  )
    console.error(`[${label}] failed:`, error);
  return message;
}

/** Operational dispatch diagnostics deliberately omit arbitrary transport error text. */
export function reportRuntimeDispatchFailure(error: unknown, label: string): string {
  const reason =
    error instanceof Error && isCommandAckLostError(error)
      ? "Runtime command acknowledgement was lost; execution is uncertain"
      : error instanceof CommandNotDispatchedError
        ? "Runtime command was not dispatched"
        : error instanceof SessionSupersededError
          ? "Runtime session was superseded"
          : null;
  if (reason === null) return reportPublicFailure(error, label);
  console.warn(`[${label}] runtime dispatch outcome`, { reason });
  return reason;
}

/** Application HTTP handlers keep unexpected exceptions out of framework error pages. */
export async function publicHttpResponse(
  handler: () => Promise<Response>,
  label: string,
): Promise<Response> {
  try {
    return await handler();
  } catch (error) {
    // Lock contention outlasted its retry budget: retryable, and still 5xx so
    // retrying clients (the runtime's snapshot uploader) do not drop the work.
    if (error instanceof LockContentionBusyError) {
      console.warn(`[${label}] request busy: ${error.message}`);
      return Response.json({ error: { code: "busy", message: error.message } }, { status: 503 });
    }
    console.error(`[${label}] request failed:`, error);
    return Response.json(
      { error: { code: "internal_server_error", message: INTERNAL_SERVER_ERROR_MESSAGE } },
      { status: 500 },
    );
  }
}
