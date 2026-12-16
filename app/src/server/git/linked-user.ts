import type { UserCredentialFence } from "@/lib/connection-label";
import { and, eq } from "drizzle-orm";
import { gitTokenBinding, sealSecret, normalizeGitHubRepoUrl } from "@/lib/sealed-secret";
import { getForgeUserToken } from "@/server/auth/forge-user-token";
import { credentialAccounts } from "@/server/db/schema";
import type { AppDb } from "@/server/db/client";
import { RuntimeIoInTransactionError } from "@/server/db/transaction-scope";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { forgeIdentityProviderId } from "./forge-identity";
import type { GitActor, ResolvedGitCredential } from "./credentials";
import { CoverageChangedError } from "./coverage-changed-error";
import { createGitProviderForProject, type RuntimeGitProvider } from "./provider";
import { brokerFor } from "@/server/kbs/key-broker";

interface Repository {
  id: string;
  accountId: string;
  repoUrl: string;
  gitProvider: "github" | "gitlab";
}

/** A link's provider registration binds its identity and token to one HTTPS origin. */
export async function findLinkedForgeActor(db: AppDbOrTx, project: Repository, actor: GitActor) {
  if (!actor) return null;
  const url = new URL(normalizeGitHubRepoUrl(project.repoUrl));
  if (url.protocol !== "https:" || url.username || url.password) return null;
  const providerId = await forgeIdentityProviderId(db, {
    accountId: project.accountId,
    provider: project.gitProvider,
    host: url.host,
  });
  if (!providerId) return null;
  const [link] = await db
    .select({
      id: credentialAccounts.id,
      userId: credentialAccounts.userId,
      accountId: credentialAccounts.accountId,
      login: credentialAccounts.forgeLogin,
    })
    .from(credentialAccounts)
    .where(
      and(
        eq(credentialAccounts.userId, actor.userId),
        eq(credentialAccounts.providerId, providerId),
      ),
    )
    .limit(1);
  return link?.login && /^[1-9]\d*$/.test(link.accountId)
    ? { ...link, login: link.login, providerId }
    : null;
}

export async function resolveLinkedUserPushCredential(
  db: AppDbOrTx,
  project: Repository,
  actor: GitActor,
  fresh?: boolean,
  replaces?: UserCredentialFence,
  remote?: Pick<RuntimeGitProvider, "checkUserPushAccess">,
): Promise<ResolvedGitCredential | null> {
  const link = await findLinkedForgeActor(db, project, actor);
  if (!link) return null;
  // The provider permission check and OAuth refresh require a root writer.
  if (!("$client" in db)) throw new RuntimeIoInTransactionError("linked user push credential");
  return resolveLinkedUserPushFromRoot(db, project, link, fresh, replaces, remote);
}

async function resolveLinkedUserPushFromRoot(
  db: AppDb,
  project: Repository,
  link: NonNullable<Awaited<ReturnType<typeof findLinkedForgeActor>>>,
  fresh?: boolean,
  replaces?: UserCredentialFence,
  remote?: Pick<RuntimeGitProvider, "checkUserPushAccess">,
): Promise<ResolvedGitCredential | null> {
  try {
    // Repository REST uses automation permissions. GitLab's user grant permits Git-over-HTTPS.
    const provider =
      remote ?? (await createGitProviderForProject(db, { projectId: project.id, actor: null }));
    if (
      !(await provider.checkUserPushAccess({ userId: link.accountId, login: link.login })).allowed
    ) {
      if (remote) throw new CoverageChangedError();
      return null;
    }
    const token = await getForgeUserToken(db, link.userId, link.providerId, {
      minRemaining: 15 * 60_000,
      fresh,
      replaces: fresh ? replaces : undefined,
    });
    // Relinking between the permission check and locked token read changes identity.
    if (token.linkId !== link.id || token.forgeUserId !== link.accountId) {
      if (remote) throw new CoverageChangedError();
      return null;
    }
    const key = await (await brokerFor(db, project.accountId)).publicKey(project.accountId);
    return {
      envelope: await sealSecret(
        key.publicKey,
        key.kid,
        token.accessToken,
        gitTokenBinding(project.repoUrl),
      ),
      authScheme: project.gitProvider === "github" ? "github_token" : "gitlab_oauth",
      principal: `user:${link.id}`,
      expiresAt: token.expiresAt,
      coverageFence: null,
      authority: null,
      userFence: token.userFence,
    };
  } catch (error) {
    if (error instanceof RuntimeIoInTransactionError) throw error;
    if (remote) throw new CoverageChangedError();
    // Provider and OAuth errors can contain credential material. No error object escapes fallback.
    return null;
  }
}
