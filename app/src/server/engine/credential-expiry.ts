import type { SpawnRepoExpiry } from "@/server/db/json-types";

/** Runtime failure attribution removes URL userinfo. Persist the same identity. */
export function credentialRepoIdentity(repoUrl: string): string {
  try {
    const url = new URL(repoUrl);
    url.username = "";
    url.password = "";
    return url.toString();
  } catch {
    return repoUrl;
  }
}

export function attributedCredentialExpired(
  repos: readonly SpawnRepoExpiry[],
  failedRepoUrl: string | undefined,
  now = new Date(),
): boolean {
  if (failedRepoUrl === undefined) return false;
  const identity = credentialRepoIdentity(failedRepoUrl);
  const matches = repos.filter((repo) => credentialRepoIdentity(repo.repoUrl) === identity);
  return (
    matches.length === 1 &&
    matches.every((repo) => {
      if (
        repo.expiresAt === null ||
        (repo.remote && repo.remote.witness.anchor.kind !== "github_app")
      )
        return false;
      const expiry = Date.parse(repo.expiresAt);
      return Number.isFinite(expiry) && expiry <= now.getTime() + 60_000;
    })
  );
}
