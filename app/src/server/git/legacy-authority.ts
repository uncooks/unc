import { createHash } from "node:crypto";
import type { RemoteAnchor } from "./remote-credential-contract";
import type { GitProvider } from "@/server/db/schema";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { verifiedPatCoverage } from "./pat-storage";
import { readProjectRemote } from "./project-remotes";
import { effectiveGitRepoUrl, repositoryCoordinates, sameRepositoryUrl } from "./repo-url";

export function digest(value: object) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

interface Owner {
  accountId: string;
  projectId: string;
}
interface Generation {
  secretId: string;
  secretUpdatedAt: string;
}

export function legacyOriginId({ accountId, projectId }: Owner) {
  return digest(["legacy-origin-v1", accountId, projectId]);
}

/** Match signed legacy GitLab events against the provider endpoint, not the logical clone. */
export function callbackEndpoint(
  remote: { gitProvider: GitProvider; repoUrl: string; origin: string },
  route: "legacy" | "remote",
) {
  if (
    route === "legacy" &&
    remote.gitProvider === "gitlab" &&
    remote.repoUrl.startsWith("http://")
  ) {
    const repoUrl = effectiveGitRepoUrl(remote.repoUrl);
    return { repoUrl, origin: new URL(repoUrl).origin };
  }
  return { repoUrl: remote.repoUrl, origin: remote.origin };
}

export function legacyHookGeneration(
  owner: Owner,
  forgeRepoId: string,
  hookId: string,
  callbackUrl: string,
) {
  const parts = [
    "legacy-hook-installed-v1",
    legacyOriginId(owner),
    forgeRepoId,
    hookId,
    callbackUrl,
  ];
  // A digest-derived UUID keeps independent checkpoints reproducible without storing another mapping.
  const hash = digest(parts);
  const variant = ((Number.parseInt(hash.slice(16, 17), 16) & 3) | 8).toString(16);
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-8${hash.slice(13, 16)}-${variant}${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

export function legacyPatId(owner: Owner, witness: Generation) {
  return digest([
    "legacy-pat-v1",
    owner.accountId,
    owner.projectId,
    legacyOriginId(owner),
    witness.secretId,
    witness.secretUpdatedAt,
  ]);
}

/** Original route identity only. Callers must still check lifecycle and authenticate delivery. */
export function originalWebhookRemote(db: AppDbOrTx, owner: Owner) {
  return readProjectRemote(db, { ...owner, id: legacyOriginId(owner) });
}

export function matchesClone(
  repo: ReturnType<typeof repositoryCoordinates>,
  url: string,
  provider: GitProvider,
) {
  try {
    const candidate = repositoryCoordinates(url);
    return (
      candidate.origin === repo.origin &&
      provider === repo.gitProvider &&
      candidate.gitProvider === provider &&
      sameRepositoryUrl(repo.repoUrl, url, provider)
    );
  } catch {
    return false;
  }
}

/** Resolve a frozen legacy millisecond witness, not permission to dispatch. */
export async function originalPatAuthority(
  db: AppDbOrTx,
  witness: Owner & Generation & { provider: GitProvider; repoUrl: string; forgeRepoId: string },
  slot?: NonNullable<RemoteAnchor["slot"]>,
) {
  const remote = await originalWebhookRemote(db, witness);
  if (
    !remote?.forgeRepoId ||
    remote.forgeRepoId !== witness.forgeRepoId ||
    !matchesClone(remote, witness.repoUrl, witness.provider)
  )
    return null;
  const integrationId = legacyPatId(witness, witness);
  const coverage = await verifiedPatCoverage(db, witness.accountId, integrationId, witness, slot);
  if (
    !coverage.some(
      (entry) =>
        entry.forgeRepoId === witness.forgeRepoId &&
        matchesClone(
          repositoryCoordinates(effectiveGitRepoUrl(remote.repoUrl)),
          entry.repoUrl,
          witness.provider,
        ),
    )
  )
    return null;
  return { remoteId: remote.id, integrationId };
}
