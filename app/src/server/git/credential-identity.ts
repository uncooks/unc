import type { CredentialIdentity } from "@/lib/connection-label";
import type { ResolvedGitCredential } from "./credentials";

/** Stored authority revisions, never token bytes or an installation-token mint timestamp. */
export function resolvedCredentialIdentity(
  credential?: ResolvedGitCredential | null,
): CredentialIdentity | null {
  if (credential?.userFence) {
    const f = credential.userFence;
    return {
      key: `user:${f.linkId}`,
      fingerprint: JSON.stringify(["user", f.linkId, f.version, f.tokenVersion]),
    };
  }
  const a = credential?.authority;
  if (!a) return null;
  if (a.kind === "pat")
    return {
      key: `pat:${a.secretId}`,
      fingerprint: JSON.stringify(["pat", null, null, null, a.secretId, a.secretUpdatedAt]),
    };
  return {
    key: `${a.kind === "app" ? "app" : "gitlab_bot"}:${a.integrationId}`,
    fingerprint: JSON.stringify([
      a.kind === "app" ? "github_app" : "gitlab_bot",
      a.integrationId,
      a.coverageFence.lifecycleRevision,
      a.coverageFence.accessRevision,
      a.kind === "bot" ? a.secretId : null,
      a.kind === "bot" ? a.secretUpdatedAt : null,
    ]),
  };
}
