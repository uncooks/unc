import type { GitProviderMergeRefusedError } from "@/server/git/errors";
import type { GitProvider } from "@/server/db/schema";

export const PROVIDER_LABEL: Record<GitProvider, string> = {
  github: "GitHub",
  gitlab: "GitLab",
};

const NOT_MERGEABLE_STATUSES = new Set([405, 406, 422]);

/** The conflict reason, shared by a refused PUT and the ambiguous-row repair. */
export function mergeConflictMessage(provider: GitProvider, baseBranch: string): string {
  return `${PROVIDER_LABEL[provider]} refused the merge: the pull request has conflicts with \`${baseBranch}\``;
}

/**
 * The Result's explanation of a refused merge. `mergeable` is the status read
 * just before the merge request; `baseBranch` is the exact publication's.
 */
export function describeProviderMergeRefusal(input: {
  provider: GitProvider;
  error: GitProviderMergeRefusedError;
  baseBranch: string;
  mergeable: boolean | null;
}): string {
  const status = input.error.statusCode;
  if (input.mergeable === false && NOT_MERGEABLE_STATUSES.has(status)) {
    return mergeConflictMessage(input.provider, input.baseBranch);
  }
  const reason =
    input.error.providerMessage ??
    (status === 409
      ? "the pull request head changed since this Result was submitted"
      : status === 401 || status === 403
        ? "the access token is not allowed to merge this pull request"
        : status === 404
          ? "the pull request was not found"
          : `HTTP ${String(status)}`);
  return `${PROVIDER_LABEL[input.provider]} refused the merge: ${reason}`;
}
