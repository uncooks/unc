import { createHash } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { accountIntegrations, secrets, type GitProvider } from "@/server/db/schema";
import { SECRET_NAMES } from "@/server/kbs/secret-names";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { verifiedPatCoverage } from "./pat-storage";
import { readProjectRemote } from "./project-remotes";
import { repositoryCoordinates, sameRepositoryUrl } from "./repo-url";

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
) {
  const remote = await originalWebhookRemote(db, witness);
  if (
    !remote?.forgeRepoId ||
    remote.forgeRepoId !== witness.forgeRepoId ||
    !matchesClone(remote, witness.repoUrl, witness.provider)
  )
    return null;
  const integrationId = legacyPatId(witness, witness);
  const [slot] = await db
    .select({ updatedAt: secrets.updatedAt })
    .from(secrets)
    .innerJoin(
      accountIntegrations,
      and(
        eq(accountIntegrations.id, secrets.scopeId),
        eq(accountIntegrations.accountId, secrets.accountId),
        eq(accountIntegrations.provider, "git_pat"),
      ),
    )
    .where(
      and(
        eq(secrets.accountId, witness.accountId),
        eq(secrets.scope, "account"),
        eq(secrets.scopeId, integrationId),
        eq(secrets.name, SECRET_NAMES.gitPatToken),
        eq(secrets.id, witness.secretId),
      ),
    );
  if (slot?.updatedAt.toISOString() !== witness.secretUpdatedAt) return null;
  const coverage = await verifiedPatCoverage(db, witness.accountId, integrationId);
  if (
    !coverage.some(
      (entry) =>
        entry.forgeRepoId === witness.forgeRepoId &&
        matchesClone(remote, entry.repoUrl, witness.provider),
    )
  )
    return null;
  return { remoteId: remote.id, integrationId };
}
