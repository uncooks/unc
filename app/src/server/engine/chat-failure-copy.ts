import type { GitProvider } from "@/server/db/schema";
import { GitProviderError } from "@/server/git/errors";
import { redactProviderTokens } from "@/server/git/log-sanitize";
import { PROVIDER_LABEL } from "@/server/git/merge-rejection";
import { sanitizeEffectDiagnostic } from "@/server/task-state/effects/sanitize";

import {
  publicFailureCopy,
  publicFailureReason,
  type PublicFailureCause,
} from "@/lib/public-failure-copy";
export { publicFailureReason, type PublicFailureCause };

export const providerPublicFailureCodes = [
  "access_missing",
  "permission_denied",
  "provider_not_found",
  "provider_validation",
  "pr_no_commits",
  "pr_base_missing",
  "protected_branch",
  "merge_conflict",
  "provider_rate_limited",
  "provider_unavailable",
  "unknown",
] as const satisfies readonly PublicFailureCause[];

export function providerErrorCause(
  error: Error | { publicCode?: string | null } | null | undefined,
): PublicFailureCause {
  const code =
    error !== null && typeof error === "object" && "publicCode" in error ? error.publicCode : null;
  return providerPublicFailureCodes.find((known) => known === code) ?? "unknown";
}

function sanitizeFailureDetail(text: string | null | undefined): string {
  const stripped = text?.replace(/\b(?:[a-z][a-z0-9+.-]*:\/\/|www\.)[^\s<>"']+/gi, "").trim();
  if (!stripped) return "";
  return Array.from(
    sanitizeEffectDiagnostic(redactProviderTokens(stripped))
      // eslint-disable-next-line no-control-regex -- Provider error copy must be a single plain-text line.
      .replace(/[\s\x00-\x1f\x7f-\x9f]+/g, " ")
      .trim(),
  )
    .slice(0, 300)
    .join("");
}

interface ForgeFailureDetail {
  provider?: GitProvider;
  errorClass?: string;
  httpStatus?: number;
  providerMessage?: string;
}

export function forgeFailureDetail(
  error: Error | null | undefined,
): ForgeFailureDetail | undefined {
  if (!(error instanceof GitProviderError) || !error.wireDetail) return undefined;
  const { providerClass, httpStatus, message } = error.wireDetail;
  const providerMessage = sanitizeFailureDetail(message);
  return {
    ...(error.wireProvider ? { provider: error.wireProvider } : {}),
    ...(providerClass ? { errorClass: providerClass } : {}),
    ...(httpStatus !== undefined ? { httpStatus } : {}),
    ...(providerMessage ? { providerMessage } : {}),
  };
}

export function forgeFailureReason({
  provider,
  cause,
  errorClass,
  httpStatus,
  providerMessage,
  operation,
}: ForgeFailureDetail & { cause: PublicFailureCause; operation: string }): string {
  const label = provider ? PROVIDER_LABEL[provider] : "The forge";
  const message = sanitizeFailureDetail(providerMessage);
  const status = httpStatus === undefined ? "" : `HTTP ${httpStatus}`;

  if (cause === "unknown" && errorClass === "merge_refused") cause = "merge_refused";
  if (cause !== "unknown") {
    const copy = publicFailureReason(cause);
    if (message) return `${copy}. ${label} said${status ? ` (${status})` : ""}: ${message}`;
    return status ? `${copy}. ${label} returned ${status}` : copy;
  }
  if (message)
    return `${label} ${status ? `returned ${status}` : `rejected ${operation}`}: ${message}`;
  const classification = errorClass ? ` (${errorClass})` : "";
  if (status) return `${label} returned ${status} for ${operation}${classification}`;
  if (errorClass) return `${label} ${operation} failed${classification}`;
  return `Could not ${operation} from ${provider ? label : "the forge"}`;
}

const catalogSentences = new Set<string>(Object.values(publicFailureCopy));

export function pushFailureReason(catalogCopy: string, error: string | null | undefined): string {
  const detail = sanitizeFailureDetail(error);
  return !detail || detail === catalogCopy || catalogSentences.has(detail)
    ? catalogCopy
    : `${catalogCopy}. Details: ${detail}`;
}
