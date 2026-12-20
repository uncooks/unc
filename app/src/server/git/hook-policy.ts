import { NO_CREDENTIAL_PROBLEM, type ConnectionProblem } from "@/lib/connection-label";
import type { WebhookSetupFailureCode } from "@/server/db/json-types";
import { UnsentDispatchContentionError } from "@/server/db/unsent-dispatch-contention";
import { ExternalAdmissionSupersededError } from "@/server/external-failure/types";
import {
  GitProviderError,
  ProjectRepositoryMismatchError,
  RepositoryIdentityPreparationError,
  WebhookAdminUnavailableError,
  WebhookRegistrationChangedError,
  WebhookTargetChangedError,
} from "./errors";
import { RepoNotReadyError } from "./repo-not-ready";
import { isRuntimeAbsentError } from "./runtime-required";

/** Runtime subscription set. A lower installed version is upgraded after a verified delivery. */
export const WEBHOOK_EVENTS_VERSION = 4;
export const UPGRADE_RETRY_MS = 60 * 60 * 1000;

export function classifyWebhookConnectionProblem(
  problems: readonly ConnectionProblem[],
): WebhookSetupFailureCode {
  return problems.length && problems.every(({ code }) => code === NO_CREDENTIAL_PROBLEM)
    ? "token_missing"
    : "connection_problem";
}

export function classifyWebhookSetupFailure(
  error: Error | "registered" | "no_public_origin" | "bot_denied",
): WebhookSetupFailureCode | null {
  if (
    error === "registered" ||
    error instanceof WebhookTargetChangedError ||
    error instanceof WebhookRegistrationChangedError ||
    error instanceof ProjectRepositoryMismatchError ||
    error instanceof UnsentDispatchContentionError ||
    error instanceof ExternalAdmissionSupersededError
  )
    return null;
  if (error instanceof RepositoryIdentityPreparationError) {
    if (error.preparationDisposition === "wait" && !isRuntimeAbsentError(error)) return null;
    if (error.cause instanceof Error) return classifyWebhookSetupFailure(error.cause);
  }
  if (error === "no_public_origin") return "public_origin";
  if (error === "bot_denied") return "bot_denied";
  if (error instanceof WebhookAdminUnavailableError) return "token_missing";
  if (error instanceof RepoNotReadyError) return classifyWebhookConnectionProblem(error.problems);
  if (error instanceof Error && isRuntimeAbsentError(error)) return "runtime_unavailable";
  if (error instanceof GitProviderError) {
    const status = error.wireDetail?.httpStatus ?? error.statusCode;
    if (
      status === 429 ||
      error.errorClass === "rate_limited" ||
      error.wireDetail?.providerClass === "rate_limited"
    )
      return "rate_limited";
    switch (status) {
      case 401:
        return "token_invalid";
      case 403:
        return "token_permission";
      case 404:
        return "repo_not_found";
      case 422:
        return "provider_rejected";
    }
  }
  return "unknown";
}
