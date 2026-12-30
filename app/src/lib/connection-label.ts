/**
 * Shared shapes and copy for a project's repository connection: which
 * credential agents clone and push with, and what blocks it. The server
 * decides the connection (`server/git/connection.ts`); this module only names
 * it, so browser and server render the same strings.
 */

/** Automation credential kinds. `pat` is the per-project fallback token. */
export type ConnectionKind = "github_app" | "gitlab_bot" | "pat";
export type GitCredentialPrincipal = ConnectionKind | `user:${string}`;
export type CoverageSourceKind = Exclude<ConnectionKind, "pat">;

/** Structured label input. Sources return parts; only this module formats them. */
export type ConnectionLabelParts =
  | { kind: "github_app"; account: string }
  | { kind: "gitlab_bot"; login: string; namespaceKind: "group" | "project"; path: string }
  | { kind: "pat" };

/** Identity and opaque encrypted-token version of a linked user's credential. */
export interface UserCredentialFence {
  linkId: string;
  version: string;
  tokenVersion: string;
}

/** Exact cause credential key and stored-authority generation a push command was sealed for. */
export interface CredentialIdentity {
  key: string;
  fingerprint: string;
}

/** Integration revisions a coverage-based credential was resolved under. */
export interface CoverageFence {
  integrationId: string;
  lifecycleRevision: number;
  accessRevision: number;
}

export interface ConnectionProblem {
  code: string;
  message: string;
}

/** Browser-safe connection outcome. Repo-less projects carry `null` instead. */
export interface ProjectConnectionView {
  kind: ConnectionKind | null;
  integrationId: string | null;
  label: string;
  ready: boolean;
  problems: ConnectionProblem[];
  /** Non-blocking: the project works, but something it relies on is missing. */
  warnings: ConnectionProblem[];
}

export const SIGNED_COMMITS_REQUIRED = "signed_commits_required";
export const SIGNED_COMMITS_SETTINGS_SUFFIX =
  " requires signed commits; unc cannot push to it. Remove the rule or change the default branch, then Refresh.";
export const GITHUB_APP_ADMINISTRATION_READ_REQUIRED = "github_app_administration_read_required";
export const GITHUB_APP_ADMINISTRATION_READ_MESSAGE =
  "The GitHub App can't read branch protection. Grant Administration (read) in the App's permissions on GitHub.";
export const BRANCH_RULES_UNCHECKED = "branch_rules_unchecked";
export const BRANCH_RULES_UNCHECKED_SUFFIX =
  " with this credential. Signed-commit requirements are unchecked.";

export function signedCommitsBaseMessage(branch: string): string {
  return `Branch "${branch}" requires signed commits. unc cannot push to it.`;
}

export const NO_CREDENTIAL_PROBLEM = "no_credential";
export const AMBIGUOUS_COVERAGE_PROBLEM = "ambiguous_coverage";

export const NO_CREDENTIAL_MESSAGE =
  "Nothing can clone or push to this repository. Set a Git token in Project settings › Repository & Git, or install the App or add the bot in org integrations.";
/** Settings-page variant: the Git token row sits right below the callout. */
export const NO_CREDENTIAL_SETTINGS_MESSAGE =
  "Nothing can clone or push to this repository. Set a Git token below, or install the App or add the bot in org integrations.";
export const AMBIGUOUS_COVERAGE_MESSAGE =
  "More than one integration covers this repository at the same level. Remove one integration's access to this project in org integrations.";
/** Coverage line of a project remotes form when no integration covers the URL. */
export const NO_INTEGRATION_COVERS_MESSAGE = "No integration covers this repository.";
/** Settings callout of a project remote nothing can reach. Remotes carry no token. */
export const REMOTE_NO_CREDENTIAL_MESSAGE =
  "Nothing can clone or push to this repository. Give an integration access to it in org integrations.";

/** The copy a project remote's settings callout shows for one problem. */
export function remoteProblemMessage(problem: ConnectionProblem): string {
  return problem.code === NO_CREDENTIAL_PROBLEM ? REMOTE_NO_CREDENTIAL_MESSAGE : problem.message;
}

/** The same callout while the remote's Refresh is hidden: what blocks every other step comes first. */
export function unrefreshableProblemMessage(
  problem: ConnectionProblem,
  conflicted: boolean,
): string {
  const message = remoteProblemMessage(problem);
  if (problem.code !== SIGNED_COMMITS_REQUIRED) return message;
  const first = conflicted ? "Resolve the identity conflict" : "Restore repository access";
  return message.replace(
    SIGNED_COMMITS_SETTINGS_SUFFIX,
    ` requires signed commits; unc cannot push to it. ${first} first. Then remove the rule or change the default branch, and Refresh.`,
  );
}

/** Form-level error when nothing covers a repository and no token was given. */
export const UNCOVERED_REPOSITORY_MESSAGE =
  "No GitHub App or GitLab bot covers this repository. Install the App or add the bot for it, or enter a personal access token.";

export const NOT_CONNECTED_LABEL = "Not connected";
export const REPOSITORY_IDENTITY_CONFLICT_PROBLEM = "repository_identity_conflict";
export const REPOSITORY_IDENTITY_CONFLICT_MESSAGE =
  "Repository identity conflict. Ask an admin to restore the original repository at this URL and reverify it in Repository & Git.";

export function formatConnectionLabel(parts: ConnectionLabelParts | null): string {
  if (parts === null) return NOT_CONNECTED_LABEL;
  switch (parts.kind) {
    case "github_app":
      return `GitHub App · installation ${parts.account}`;
    case "gitlab_bot":
      return `GitLab bot · @${parts.login} (${parts.namespaceKind} ${parts.path})`;
    case "pat":
      return "Personal access token (fallback)";
  }
}

/** The copy a settings callout shows for one problem. */
export function settingsProblemMessage(problem: ConnectionProblem): string {
  return problem.code === NO_CREDENTIAL_PROBLEM ? NO_CREDENTIAL_SETTINGS_MESSAGE : problem.message;
}

/** One readable sentence for errors outside settings (task forms, spawn errors). */
export function connectionProblemText(problems: readonly ConnectionProblem[]): string {
  return problems.length === 0
    ? NO_CREDENTIAL_MESSAGE
    : problems.map((problem) => problem.message).join(" ");
}
