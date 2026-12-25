import { and, eq } from "drizzle-orm";
import { normalizeGitHubRepoUrl } from "@/lib/sealed-secret";
import { credentialAccounts } from "@/server/db/schema";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { forgeIdentityProviderId } from "./forge-identity";
import type { GitActor } from "./credentials";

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
