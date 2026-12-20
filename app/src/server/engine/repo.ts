import type { projects, GitProvider } from "@/server/db/schema";
import type { VerifiedRepositoryOwner } from "@/server/git/verified-repository-owner";

export { isRepoNotReadyError, RepoNotReadyError } from "@/server/git/repo-not-ready";

export type RepoProject = typeof projects.$inferSelect;

export function gitOwnersMatch(
  left: VerifiedRepositoryOwner | undefined,
  right: VerifiedRepositoryOwner | undefined,
): boolean {
  return (
    left !== undefined &&
    right !== undefined &&
    left.provider === right.provider &&
    left.forgeOrigin === right.forgeOrigin &&
    left.repositoryId === right.repositoryId
  );
}

export const taskDeliverableEnum = ["code", "answer"] as const;

/** A project that is known to have a repository. */
export interface RepoConfig {
  repoUrl: string;
  defaultBranch: string;
  gitProvider: GitProvider;
}

/**
 * Thrown when a repo-requiring operation is attempted on a repo-less project.
 * A distinct class so callers can translate it (tRPC `PRECONDITION_FAILED`,
 * `McpToolError`, …) without string-matching the message.
 */
export class RepoRequiredError extends Error {
  constructor(readonly projectRef: string) {
    super(
      `Project ${projectRef} has no repository configured — this operation needs one ` +
        `(repo-less projects host conversational tasks only).`,
    );
    this.name = "RepoRequiredError";
  }
}
