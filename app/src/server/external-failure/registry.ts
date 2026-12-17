import type { AppDbOrTx } from "@/server/runtime/session-authority";
import type { externalFailureCauses, externalFailureBlockedWork } from "@/server/db/schema";
import type { ExternalSystem } from "./types";
export type ExternalCause = typeof externalFailureCauses.$inferSelect;
export type BlockedExternalWork = typeof externalFailureBlockedWork.$inferSelect;
export interface ExternalWorkRegistration {
  system: ExternalSystem;
  label: string;
  operations: readonly string[];
  /** Cause-first: full owner prefixes must use SKIP LOCKED. Link every skipped/live-claimed owner. */
  settleOutstanding(tx: AppDbOrTx, cause: ExternalCause): Promise<void>;
  /** Cause-first: SKIP LOCKED owners only; call markUnblockPending for skipped links. */
  unblock(tx: AppDbOrTx, links: readonly BlockedExternalWork[]): Promise<void>;
  /** Sweep only: lock the full logical owner prefix, in canonical order, using SKIP LOCKED. */
  lockUnblockOwners(
    tx: AppDbOrTx,
    links: readonly BlockedExternalWork[],
  ): Promise<{ locked: readonly BlockedExternalWork[]; skipped: readonly BlockedExternalWork[] }>;
}
const REGISTRY_KEY = Symbol.for("unc.external-failure.registry");
const STUB_KEY = Symbol.for("unc.external-failure.unimplemented");
const holder = globalThis as {
  [REGISTRY_KEY]?: Record<string, ExternalWorkRegistration>;
  [STUB_KEY]?: () => Promise<never>;
};
const unimplemented = (holder[STUB_KEY] ??= () => {
  throw new Error("External work registration not implemented");
});
const entry = (
  system: ExternalSystem,
  label: string,
  operations: readonly string[],
): ExternalWorkRegistration => ({
  system,
  label,
  operations,
  settleOutstanding: unimplemented,
  unblock: unimplemented,
  lockUnblockOwners: unimplemented,
});
/** Owners replace the settlement hooks; operation declarations are used by producer gates. */
const declarations: Record<string, ExternalWorkRegistration> = {
  forge_ci_read: entry("github", "Commit checks", [
    "readCommitChecks",
    "readFailedJobDetails",
    "listCiJobArtifacts",
    "uploadCiArtifacts",
    "getPullRequestTarget",
  ]),
  forge_pr_read: entry("github", "Pull request", ["getPullRequest"]),
  forge_mergeability_read: entry("github", "Mergeability", ["getPullRequest"]),
  forge_binding_repair: entry("github", "Merge binding", ["getPullRequest"]),
  forge_webhook_admin: entry("github", "Webhook registration", [
    "registerWebhook",
    "findWebhookRegistration",
    "updateWebhookEvents",
  ]),
  forge_hook_cleanup: entry("github", "Webhook cleanup", [
    "deleteWebhook",
    "findWebhookRegistration",
  ]),
  forge_tag_read: entry("github", "Tag confirmation", ["resolveTagCommit"]),
  github_app_installation: entry("github", "Installation coverage", [
    "getInstallation",
    "listRepositories",
    "getApp",
  ]),
  github_app_hook_redelivery: entry("github", "Webhook redelivery", ["getDelivery", "redeliver"]),
  forge_merge: entry("github", "Result merge", ["getPullRequest", "mergePullRequest"]),
  forge_branch_write: entry("github", "Base branch", ["checkBranch", "pushBranch", "branch_rules"]),
  forge_publish: entry("github", "Result publication", [
    "push",
    "findPullRequests",
    "createPullRequest",
    "updatePullRequest",
    "getPullRequest",
  ]),
  repository_mergeability_probe: entry("git", "Mergeability probe", ["VerifyMergeability"]),
  repository_lineage_probe: entry("git", "Lineage probe", ["VerifyRepositoryLineage"]),
  provider_merge_reconcile: entry("github", "Merge reconciliation", ["getPullRequest"]),
  commit_artifact_reconcile: entry("git", "Commit reconciliation", ["ListBranchCommits"]),
  forge_review_request: entry("github", "Review request", ["request_reviewers"]),
  forge_repository_id_repair: entry("github", "Repository identity", [
    "probe",
    "gitlabProjectLookup",
  ]),
  forge_outbox: entry("github", "Forge delivery", [
    "getPostingIdentity",
    "getCommentTarget",
    "postComment",
    "updateComment",
    "deleteComment",
    "addReaction",
    "removeReaction",
    "findCommentByMarker",
    "readConversation",
  ]),
  slack_outbox: entry("slack", "Slack delivery", [
    "chat.postMessage",
    "auth.test",
    "conversations.info",
    "conversations.members",
    "chat.postEphemeral",
    "assistant.threads.setStatus",
    "chat.getPermalink",
    "conversations.history",
    "files.info",
    "files.getUploadURLExternal",
    "files.completeUploadExternal",
    "chat.update",
    "chat.delete",
    "conversations.open",
    "conversations.replies",
    "reactions.add",
    "reactions.remove",
    "files.upload",
    "chat.unfurl",
  ]),
  outgoing_webhook: entry("outgoing_webhook", "Webhook delivery", ["POST"]),
  slack_housekeeping: entry("slack", "Slack maintenance", [
    "users.list",
    "usergroups.list",
    "auth.revoke",
    "auth.test",
  ]),
  slack_canvas_sync: entry("slack", "Canvas sync", [
    "readDocument",
    "canvases.sections.lookup",
    "canvases.create",
    "canvases.edit",
    "canvases.delete",
    "canvases.access.set",
    "canvases.access.delete",
    "files.info",
    "download",
  ]),
  slack_canvas_import: entry("slack", "Canvas import", [
    "files.info",
    "download",
    "canvases.sections.lookup",
  ]),
  email_delivery: entry("email", "Email delivery", ["sendMail"]),
  web_push: entry("web_push", "Push delivery", ["sendNotification"]),
  mcp_oauth_refresh: entry("mcp", "OAuth refresh", ["McpOAuthRefresh"]),
  forge_inbound_pr_read: entry("github", "Inbound pull request", [
    "getCommentTarget",
    "listOpenPullRequestsByHead",
    "getPullRequestTarget",
  ]),
  forge_inbound_tag_read: entry("github", "Inbound tag", ["resolveTagCommit"]),
  forge_inbound_permission: entry("github", "Inbound permission", [
    "getCollaboratorPermission",
    "getMemberAccessLevel",
  ]),
  slack_inbound_enrichment: entry("slack", "Inbound Slack message", [
    "auth.test",
    "conversations.replies",
    "files.info",
  ]),
  slack_inbound_permission: entry("slack", "Inbound Slack permission", [
    "users.info",
    "auth.test",
    "conversations.members",
  ]),
  slack_inbound_file: entry("slack", "Inbound Slack file", ["files.info", "download"]),
  slack_inbound_metadata: entry("slack", "Slack metadata", [
    "users.info",
    "auth.test",
    "conversations.info",
    "conversations.replies",
  ]),
  storage_delete: entry("storage", "Blob deletion", ["DeleteObject"]),
};
/** Persisted refresh causes can be retired, never admitted as active external work. */
export function isRetiredExternalWorkKind(workKind: string): boolean {
  return workKind === "git_fetch:RefreshWorktree";
}
/** Shared by the tsx scheduler and the Next bundle in this process. */
export const EXTERNAL_WORK_KINDS = (holder[REGISTRY_KEY] ??= declarations);
export function hasExternalWorkHook(
  kind: string,
  hook: "settleOutstanding" | "unblock" | "lockUnblockOwners",
): boolean {
  const work = EXTERNAL_WORK_KINDS[kind.split(":")[0] ?? ""];
  return work !== undefined && work[hook] !== unimplemented;
}
export function externalWorkRegistration(workKind: string): ExternalWorkRegistration {
  const base = workKind.split(":")[0] ?? "";
  const registration = EXTERNAL_WORK_KINDS[base];
  if (!registration) throw new Error("Unregistered external work kind");
  return registration;
}
export function registerExternalWorkKind(
  kind: string,
  hooks: Pick<ExternalWorkRegistration, "settleOutstanding" | "unblock"> &
    Partial<Pick<ExternalWorkRegistration, "lockUnblockOwners">>,
): void {
  Object.assign(externalWorkRegistration(kind), hooks);
}
export function externalWorkRegistryComplete(): boolean {
  return Object.values(EXTERNAL_WORK_KINDS).every(
    (work) =>
      work.settleOutstanding !== unimplemented &&
      work.unblock !== unimplemented &&
      work.lockUnblockOwners !== unimplemented,
  );
}
