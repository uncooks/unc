import type { GitProvider } from "@/server/db/schema";

/**
 * Human-facing label for a merge/pull request number. GitLab calls them merge
 * requests and numbers them with `!`; everything else follows GitHub's `#`.
 *
 * Client-safe: the import above is type-only, so `schema.ts` never reaches the
 * browser bundle.
 */
export function prRefLabel(gitProvider: GitProvider | null | undefined, prNumber: number): string {
  return gitProvider === "gitlab" ? `MR !${String(prNumber)}` : `PR #${String(prNumber)}`;
}
