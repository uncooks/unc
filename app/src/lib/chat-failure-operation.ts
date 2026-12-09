export const externalFailurePrefixes = {
  member_merge: "Merge failed",
  base_branch: "Base branch setup failed",
  toolchain_install: "Toolchain installation failed",
  spawn_preparation: "Agent start failed",
  fetch: "Fetch failed",
  git_status: "Git status check failed",
  mergeability_check: "Mergeability check failed",
  lineage_check: "Result lineage check failed",
  merge_reconcile: "Merge reconciliation failed",
  commit_refresh: "Commit refresh failed",
  ci_details: "CI details unavailable",
  clean_worktree: "Worktree cleanup failed",
  linked_repo: "Linked repository setup failed",
  git_setup: "Git setup failed",
  commit_monitor: "Commit tracking stopped",
  snapshot: "Snapshot failed",
  docker_proxy: "Docker proxy failed",
} as const;

export type ExternalFailureOperation = keyof typeof externalFailurePrefixes;
