import type { GitCredentialOperation } from "@/server/git/credentials";
import type { InstallationTokenOptions } from "./client";

export type GithubAppPermissions = NonNullable<InstallationTokenOptions["permissions"]>;
export function hasPushPermissions(
  permissions: Record<string, string> | null | undefined,
): boolean {
  return missingPushPermissions(permissions).length === 0;
}

export function missingPushPermissions(permissions: Record<string, string> | null | undefined) {
  return Object.entries(GITHUB_APP_OPERATION_PERMISSIONS.push).flatMap(([name, level]) => {
    const actual = permissions?.[name];
    return actual === level || actual === "write" || actual === "admin"
      ? []
      : [`${name.charAt(0).toUpperCase()}${name.slice(1)} ${level}`];
  });
}

const repoRead = { contents: "read", metadata: "read" } as const;
const prRead = { pull_requests: "read", metadata: "read" } as const;
const commentRead = { issues: "read", metadata: "read" } as const;
const commentWrite = { issues: "write", metadata: "read" } as const;
const prWrite = { pull_requests: "write", metadata: "read" } as const;
// GitHub rejects PR creation with "not all refs are readable" unless the token can read contents.
const prCreate = { pull_requests: "write", contents: "read", metadata: "read" } as const;

/** Exact REST or git operation determines the installation token's permissions. */
export const GITHUB_APP_OPERATION_PERMISSIONS = {
  readConversation: { issue: commentRead, pr: prRead },
  listForgeItems: { issue: commentRead, pr: prRead },
  readForgeItem: { issue: commentRead, pr: prRead },
  getPostingIdentity: { metadata: "read" },
  resolveUser: { metadata: "read" },
  getCommentTarget: { issue: commentRead, pr: prRead },
  postComment: { issue: commentWrite, pr: prWrite },
  updateComment: { issue: commentWrite, pr: prWrite },
  deleteComment: { issue: commentWrite, pr: prWrite },
  addReaction: { issue: commentWrite, pr: prWrite },
  removeReaction: { issue: commentWrite, pr: prWrite },
  findCommentByMarker: { issue: commentRead, pr: prRead },
  getPullRequestTarget: prRead,
  listOpenPullRequestsByHead: prRead,
  resolveTagCommit: repoRead,
  request_reviewers: prWrite,
  checkUserPushAccess: { metadata: "read" },
  fetch: repoRead,
  push: { contents: "write", workflows: "write", metadata: "read" },
  probe: repoRead,
  validateCredentials: repoRead,
  verifyGitPatRepository: null,
  checkBranch: repoRead,
  // Start uses the existing per-component operation grants, never a union.
  checkStartBranch: null,
  branch_rules: { metadata: "read", administration: "read" },
  listRepoFiles: repoRead,
  pushBranch: { contents: "write", metadata: "read" },
  findPullRequests: prRead,
  getPullRequest: prRead,
  listOpenMergeRequests: prRead,
  createPullRequest: prCreate,
  updatePullRequest: prWrite,
  getCollaboratorPermission: { metadata: "read" },
  getMemberAccessLevel: null,
  mergePullRequest: { contents: "write", pull_requests: "read", metadata: "read" },
  readCommitChecks: {
    pull_requests: "read",
    checks: "read",
    actions: "read",
    statuses: "read",
    metadata: "read",
  },
  readFailedJobDetails: { checks: "read", actions: "read", metadata: "read" },
  // The run id comes from the check run, which private repositories gate on `checks`.
  listCiJobArtifacts: { checks: "read", actions: "read", metadata: "read" },
  uploadCiArtifacts: { actions: "read", metadata: "read" },
  registerWebhook: null,
  findWebhookRegistration: null,
  updateWebhookEvents: null,
  deleteWebhook: null,
  gitlabBotIdentity: null,
  gitlabBotCoverage: null,
  gitlabBotProjects: null,
  gitlabProjectLookup: null,
} as const satisfies Record<
  GitCredentialOperation,
  GithubAppPermissions | { issue: GithubAppPermissions; pr: GithubAppPermissions } | null
>;
