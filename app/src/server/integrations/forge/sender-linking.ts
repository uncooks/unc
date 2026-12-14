import { forgeIdentityProviderId } from "@/server/git/forge-identity";
import { loadGithubAppCredentials } from "@/server/git/github-app/config";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { readGitlabComOAuthCredentials } from "../gitlab-instance/config";
import { loadGitlabInstance } from "../gitlab-instance/storage";
import { getIntegrationProvider } from "../routing/registry";
import type { ForgeProvider } from "./contracts";

/** Whether this instance has OAuth configured for the repository's sender namespace. */
export async function forgeSenderLinkingAvailable(
  db: AppDbOrTx,
  input: { accountId: string; provider: ForgeProvider; host: string },
): Promise<boolean> {
  const namespace = await forgeIdentityProviderId(db, input);
  if (!namespace) return false;
  if (namespace === "github") return (await loadGithubAppCredentials(db)) !== null;
  if (namespace === "gitlab") return readGitlabComOAuthCredentials() !== null;

  const instance = await loadGitlabInstance(db, namespace.slice("gitlab:".length));
  return instance?.accountId === input.accountId;
}

/** Mixed triggers can still run from machine-authenticated events. */
export function loopNeedsLinkedSender(provider: string, eventTypes: readonly string[]): boolean {
  if ((provider !== "github" && provider !== "gitlab") || !eventTypes.length) return false;
  const specs = getIntegrationProvider(provider).eventTypes;
  return eventTypes.every((eventType) => {
    if (!Object.hasOwn(specs, eventType)) return false;
    const spec = specs[eventType];
    return spec !== undefined && spec.loopTrigger !== false && !spec.machineAuthenticated;
  });
}
