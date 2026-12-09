import { eq } from "drizzle-orm";
import { accountIntegrations } from "@/server/db/schema";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { loadGithubAppCredentials } from "@/server/git/github-app/config";
import { readGitlabComOAuthCredentials } from "@/server/integrations/gitlab-instance/config";

export interface LoginProviderFlags {
  github: boolean;
  gitlabCom: boolean;
  gitlabSelfHosted: boolean;
}

export async function getLoginProviderFlags(db: AppDbOrTx): Promise<LoginProviderFlags> {
  const github = await loadGithubAppCredentials(db);
  const [instance] = await db
    .select({ id: accountIntegrations.id })
    .from(accountIntegrations)
    .where(eq(accountIntegrations.provider, "gitlab_instance"))
    .limit(1);
  return {
    github: github !== null,
    gitlabCom: readGitlabComOAuthCredentials() !== null,
    gitlabSelfHosted: instance !== undefined,
  };
}
