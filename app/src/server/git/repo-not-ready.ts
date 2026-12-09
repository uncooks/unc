import { connectionProblemText, type ConnectionProblem } from "@/lib/connection-label";

/**
 * Thrown when a repository project has no usable connection: no credential
 * covers it, coverage is ambiguous, or a project problem blocks it. Carries the
 * blocking problems so every surface shows the same copy.
 */
export class RepoNotReadyError extends Error {
  constructor(
    readonly projectRef: string,
    readonly problems: readonly ConnectionProblem[],
  ) {
    super(connectionProblemText(problems));
    this.name = "RepoNotReadyError";
  }
}

export function isRepoNotReadyError(error: object): error is RepoNotReadyError {
  return (
    error instanceof RepoNotReadyError ||
    ("name" in error && error.name === "RepoNotReadyError" && "problems" in error)
  );
}
