import type { GitProvider } from "@/server/db/schema";
import type { VerifiedRepositoryOwner } from "@/server/git/verified-repository-owner";

export { isRepoNotReadyError, RepoNotReadyError } from "@/server/git/repo-not-ready";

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
