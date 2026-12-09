import { and, eq } from "drizzle-orm";
import { accountIntegrations } from "@/server/db/schema";
import type { GitProvider } from "@/server/db/schema";
import { canonicalizeGitlabHost } from "@/server/integrations/gitlab-instance/host";
import type { CollaboratorPermission, MemberAccessLevel } from "@/server/git/provider-types";
import type { ForgeOAuthProvider } from "./forge-token-minter";
import type { AppDbOrTx } from "@/server/runtime/session-authority";

/** OAuth links are scoped to the forge host and, for self-hosted GitLab, its account instance. */
export async function forgeIdentityProviderId(
  db: AppDbOrTx,
  input: { accountId: string; provider: GitProvider; host: string },
): Promise<ForgeOAuthProvider | null> {
  let host: string;
  try {
    host = canonicalizeGitlabHost(input.host);
  } catch {
    return null;
  }
  if (input.provider === "github")
    return host === "github.com" || host === "www.github.com" ? "github" : null;
  if (host === "gitlab.com") return "gitlab";
  const [instance] = await db
    .select({ id: accountIntegrations.id })
    .from(accountIntegrations)
    .where(
      and(
        eq(accountIntegrations.accountId, input.accountId),
        eq(accountIntegrations.provider, "gitlab_instance"),
        eq(accountIntegrations.externalId, host),
      ),
    )
    .limit(1);
  return instance ? `gitlab:${instance.id}` : null;
}

/** GitHub's login-based permission response must match the expected numeric user id. */
export function githubUserCanWrite(result: CollaboratorPermission, authorId: string): boolean {
  return (
    result.userId === authorId && (result.permission === "admin" || result.permission === "write")
  );
}

export function gitlabUserCanWrite(result: MemberAccessLevel): boolean {
  return result.accessLevel >= 30;
}
