/** Fixed public copy only. Runtime/provider diagnostics never enter this catalog. */
export const publicFailureCopy = {
  access_missing:
    "Repository access is missing or was revoked. Reconnect the credential in Project settings › Repository & Git, then retry",
  credential_mismatch:
    "The repository credential does not match this repository. Reconnect the right account in Project settings › Repository & Git, then retry",
  credential_preparation_failed:
    "Repository credentials could not be prepared, so nothing was sent. Check the connection in Project settings › Repository & Git, then retry",
  permission_denied:
    "The credential lacks permission for this operation. Grant write access (or approve the GitHub App's updated permissions), then retry",
  read_only:
    "This agent is an advisory read-only agent and cannot push code. Ask a project member to create a separate development task for code changes",
  target_mismatch:
    "The task's code target no longer matches the project repository. Update the task's repository target, then retry",
  target_push_blocked:
    "Pushes to this code target are blocked by its policy. Change the target or its push policy, then retry",
  runtime_unavailable:
    "The runtime is offline or unreachable. Start or reconnect the runtime, then retry",
  runtime_auth_rejected:
    "The server rejected this runtime's API key. Verify the runtime's configured key (UNC_RUNTIME_API_KEY), replace it if needed, then restart the runtime to reconnect",
  no_branch: "The coordinator has no branch yet. Wait for the coordinator to start, then retry",
  no_worktree:
    "This task is closed and its coordinator worktree was removed, so the branch can't be pushed from here",
  worktree_pending:
    "The coordinator's worktree is not ready yet. Wait for the coordinator to start, then retry",
  no_git_config:
    "The project has no repository configured. Connect a repository in Project settings, then retry",
  provider_unavailable:
    "The forge did not respond after repeated retries. Check the forge's status, then retry",
  provider_rate_limited:
    "The forge rate limit was exhausted. Wait for the limit to reset, then retry",
  provider_not_found:
    "The forge could not find the repository, branch or pull request. Check that they still exist, then retry",
  provider_validation:
    "The forge rejected the request as invalid. Check the branch and pull request settings on the forge, then retry",
  pr_no_commits:
    "The branch has no commits beyond the base branch. Commit work on the branch, then push again",
  pr_base_missing:
    "The pull request's base branch does not exist on the forge. Create it or change the task's base branch, then retry",
  signed_commits_required: "This branch requires signed commits. unc cannot push to it.",
  protected_branch:
    "The forge's branch protection refused the operation. Adjust the protection rules or use a pull request, then retry",
  merge_conflict: "The branch conflicts with its base. Resolve the conflict, then retry",
  merge_head_changed:
    "The pull request head changed since this Result was submitted; review the new head, then retry",
  merge_refused: "The forge refused the merge. Resolve the reason it gave, then retry",
  uncertain: "The outcome could not be confirmed. Check the forge for the result, then retry",
  push_transient_exhausted:
    "The push kept failing with temporary errors (network, forge or pre-push hook) through every automatic retry. Check the runtime logs, then push again",
  push_refused:
    "The push was refused by the forge or the pre-push hook. Check the runtime logs for the push output, then push again",
  push_runtime_refused:
    "The runtime refused to start the push, so nothing was sent to the forge. Check the runtime logs for the reason, then push again",
  dev_server_boot_failed:
    "The dev server did not start. Check its command and logs on the runtime, then restart it",
  dev_server_crashed:
    "The dev server exited unexpectedly after it was ready. Check its logs on the runtime, then restart it",
  cleanup_command_failed:
    "The project's cleanup command failed. Check the runtime logs for details and the command in Project settings › General › Limits",
  push_not_started:
    "The push did not start before its deadline (the task was paused or the push was never dispatched). Push again once the task is running",
  runtime_no_report:
    "The runtime did not report the push result before the deadline. Check the branch on the forge, then push again",
  git_command_failed:
    "A git command failed on the runtime. Check the runtime logs for the failing command, then retry",
  timeout:
    "The operation timed out on the runtime. Check the runtime's network and disk, then retry",
  disk_io:
    "The runtime could not read or write its workspace. Free disk space or fix permissions on the runtime, then retry",
  connect_failed:
    "The runtime could not open the connection. Check the runtime's network, then retry",
  unknown: "An unexpected error occurred. Retry; if it persists, check the runtime and server logs",
} as const;

export type PublicFailureCause = keyof typeof publicFailureCopy;

export function publicFailureReason(cause: PublicFailureCause): string {
  return publicFailureCopy[cause];
}
