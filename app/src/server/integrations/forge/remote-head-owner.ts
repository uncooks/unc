import type { ForgePayload, ForgeRemoteAuthority } from "./contracts";

/** Staged live head proof always uses the same repository and branch lookup. */
export function forgeHeadOwnerLookup(
  authority: ForgeRemoteAuthority,
  payload: ForgePayload,
  eventType: string,
) {
  const branch =
    payload.kind === "pr" ? payload.headBranch : payload.kind === "push" ? payload.branch : null;
  const headSha = payload.kind === "pr" || payload.kind === "push" ? payload.headSha : null;
  if (!branch || !headSha || eventType === "gitlab.review.submitted") return null;
  const prNumber =
    payload.kind === "pr"
      ? payload.target.number
      : payload.kind === "push"
        ? payload.discoveredPullRequest?.number
        : undefined;
  return {
    ...forgeRemoteOwnerRepository(authority),
    branch,
    headSha,
    ...(prNumber ? { pullRequestNumber: prNumber } : {}),
    requireConfirmedPush: true,
  };
}

export function forgeRemoteOwnerRepository(authority: ForgeRemoteAuthority) {
  return {
    accountId: authority.accountId,
    provider: authority.provider,
    host: authority.repository.host,
    repoId: authority.repository.id,
    repoUrl: authority.repository.url,
    remoteMode: true as const,
  };
}
