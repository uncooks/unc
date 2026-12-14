import { z } from "zod";
import { GitProviderError, isTransientNetworkError } from "@/server/git/errors";
import { isRuntimeAbsentError } from "@/server/git/runtime-required";
import { GITHUB_APP_OPERATION_PERMISSIONS } from "@/server/git/github-app/operation-permissions";
import type { ClassifiedExternalFailure } from "./types";

const errorFields = z.object({
  name: z.string().optional(),
  reason: z.string().optional(),
  repositoryPreparationFailure: z.boolean().optional(),
  preparationReason: z.string().optional(),
  preparationDisposition: z
    .enum(["access", "transient", "wait", "unit", "unknown", "ambiguous"])
    .optional(),
  errorClass: z.string().nullable().optional(),
  class: z.string().optional(),
  code: z.string().optional(),
  statusCode: z.number().nullable().optional(),
  status: z.number().nullable().optional(),
  httpStatus: z.number().nullable().optional(),
  permanent: z.boolean().optional(),
  reauthRequired: z.boolean().optional(),
  missingCapabilities: z.array(z.string()).optional(),
  responseCode: z.number().optional(),
  $metadata: z.object({ httpStatusCode: z.number().optional() }).optional(),
});
const accessClasses = new Set([
  "unauthorized",
  "forbidden",
  "repository_identity_mismatch",
  "auth_rejected",
  "invalid_grant",
  "invalid_auth",
  "token_revoked",
  "tokens_revoked",
  "account_inactive",
  "app_uninstalled",
  "missing_scope",
  "not_authed",
  "AccessDenied",
]);
const accessNames = new Set([
  "ProjectRepositoryMismatchError",
  "ProviderCredentialBindingError",
  "RepositoryIdLookupUnavailableError",
  "NoHookCredentialError",
  "RepoNotReadyError",
  "WebhookAdminUnavailableError",
  "GithubAppTokenRefusedError",
  "GithubAppNotConfiguredError",
  "GithubAppEnvConfigError",
  "ForgeLinkNeedsReauthError",
  "ForgeLinkMissingError",
]);
const slackUnitClasses = new Set([
  "file_not_found",
  "file_deleted",
  "access_denied",
  "file_access_denied",
  "file_not_visible",
  "not_visible",
  "user_not_found",
  "channel_not_found",
  "message_not_found",
  "invalid_arguments",
]);
const transientClasses = new Set([
  "transient",
  "deadline",
  "rate_limited",
  "ratelimited",
  "timeout",
  "network_error",
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
]);
const permissions = z.record(z.string(), z.enum(["read", "write"]));
export function externalPermissionHint(operation?: string): string | null {
  if (!operation) return null;
  const entries = Object.entries(GITHUB_APP_OPERATION_PERMISSIONS).find(
    ([name]) => name === operation,
  );
  const parsed = permissions.safeParse(entries?.[1]);
  return parsed.success
    ? `Token lacks permission: ${Object.entries(parsed.data)
        .map(([key, value]) => `${key}:${value}`)
        .join(", ")}`
    : null;
}

/** Classify untrusted errors without retaining their message, payload or cause. */
export function classifyExternalFailure(
  error: object,
  operation?: string,
): ClassifiedExternalFailure {
  const parsed = errorFields.safeParse(error);
  const fields = parsed.success ? parsed.data : {};
  const name = fields.name ?? "";
  const causeFields =
    error instanceof Error && error.cause instanceof Error
      ? errorFields.safeParse(error.cause)
      : null;
  const smtpAuth =
    name === "EmailSendError" &&
    causeFields?.success &&
    (causeFields.data.code === "EAUTH" || causeFields.data.responseCode === 535);
  const code = fields.errorClass ?? fields.class ?? fields.code ?? name;
  const status =
    fields.httpStatus ??
    fields.statusCode ??
    fields.status ??
    fields.$metadata?.httpStatusCode ??
    fields.responseCode ??
    (name === "SlackApiError" && /^http_\d{3}$/.test(code) ? Number(code.slice(5)) : null);
  let disposition: ClassifiedExternalFailure["disposition"] = "unknown";
  if (name === "FrozenForgeAuthorityStaleError") disposition = "unit";
  else if (fields.repositoryPreparationFailure)
    disposition = fields.preparationDisposition ?? "access";
  else if (code === "ambiguous") disposition = "ambiguous";
  else if (
    name === "RuntimeRequiredError" ||
    (error instanceof Error && isRuntimeAbsentError(error))
  )
    disposition = "wait";
  else if (name === "CommandNotDispatchedError")
    disposition = fields.missingCapabilities?.length ? "transient" : "wait";
  else if (name === "RuntimeOfflineError") disposition = "wait";
  else if (
    transientClasses.has(code) ||
    (name === "WebhookTransportError" && code === "not_sent") ||
    (name === "GithubOperationFailedError" &&
      ["deadline", "request_failed", "invalid_response"].includes(fields.reason ?? ""))
  )
    disposition = "transient";
  else if (
    name === "SlackApiError" &&
    slackUnitClasses.has(code) &&
    status !== 401 &&
    status !== 429 &&
    !(status !== null && status >= 500)
  )
    disposition = "unit";
  else if (
    accessClasses.has(code) ||
    accessNames.has(name) ||
    status === 401 ||
    status === 403 ||
    fields.code === "EAUTH" ||
    smtpAuth ||
    fields.reauthRequired === true
  )
    disposition = "access";
  else if (
    transientClasses.has(code) ||
    (name === "EmailSendError" && fields.permanent === false) ||
    [408, 425, 429].includes(status ?? 0) ||
    (status !== null && status >= 500 && name !== "EmailSendError") ||
    (error instanceof Error && isTransientNetworkError(error))
  )
    disposition = "transient";
  else if (name === "SlackApiError" && status === null)
    disposition =
      /(?:_not_found|_deleted)$/.test(code) ||
      [
        "invalid_arguments",
        "invalid_name",
        "is_archived",
        "canvas_too_large",
        "not_in_channel",
        "user_not_in_channel",
      ].includes(code)
        ? "unit"
        : "transient";
  else if (name === "CommandAckRejectedError")
    disposition = code === "permanent" ? "unit" : "transient";
  else if (
    (name === "WebhookTransportError" && code === "ssrf_refused") ||
    (name === "SlackApiError" &&
      !["malformed_response", "network_error", "timeout"].includes(code)) ||
    code === "not_found" ||
    code === "invalid" ||
    code === "NoSuchBucket" ||
    fields.permanent ||
    (status !== null && status >= 400 && status < 500)
  )
    disposition = "unit";
  if (name === "SlackApiError" && disposition === "unknown") disposition = "transient";
  const safeClasses = new Set([
    ...accessClasses,
    ...transientClasses,
    "not_found",
    "invalid",
    "permanent",
    "ambiguous",
    "NoSuchBucket",
  ]);
  const errorClass = fields.repositoryPreparationFailure
    ? disposition === "access"
      ? "repository_id_repair"
      : disposition
    : safeClasses.has(code)
      ? code
      : disposition;
  return {
    disposition,
    errorClass,
    httpStatus: status,
    message:
      disposition === "access"
        ? "External system refused repository, credential or permission access"
        : disposition === "unit"
          ? "External system permanently rejected this work"
          : disposition === "transient"
            ? "External system temporarily unavailable"
            : disposition === "wait"
              ? "Waiting for a serving runtime"
              : disposition === "ambiguous"
                ? "External mutation outcome is unconfirmed"
                : "Work execution failed",
    hint:
      name === "RepositoryIdLookupUnavailableError" ||
      fields.preparationReason === "identity_unverified"
        ? "Repository identity could not be verified. Check repository access, then Retry"
        : name === "ProjectRepositoryMismatchError"
          ? "Re-save the repository in project settings"
          : disposition === "access"
            ? externalPermissionHint(operation)
            : null,
  };
}

export function isTransientProviderError(error: Error): boolean {
  const disposition = classifyExternalFailure(error).disposition;
  return disposition === "transient" || disposition === "wait";
}

/** Distinguish a deleted child resource from a repository inaccessible to this credential. */
export async function classifyRepositoryNotFound(
  error: GitProviderError,
  probe: () => Promise<object>,
  operation?: string,
): Promise<ClassifiedExternalFailure> {
  const original = classifyExternalFailure(error, operation);
  if (error.errorClass !== "not_found" && error.statusCode !== 404) return original;
  try {
    await probe();
    return original;
  } catch (probeError) {
    if (!(probeError instanceof Error)) return classifyExternalFailure(new Error("probe failed"));
    const classified = classifyExternalFailure(probeError, operation);
    return classified.disposition === "access" ||
      classified.errorClass === "not_found" ||
      classified.httpStatus === 404
      ? {
          ...classified,
          disposition: "access",
          message: "External system refused repository, credential or permission access",
          hint: "Repository not found or not accessible with this credential",
        }
      : classified;
  }
}
