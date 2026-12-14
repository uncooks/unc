import { resumeIdentityHolds } from "../routing/identity-holds";
import { and, eq } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { accountIntegrations, slackInstallationSecrets } from "@/server/db/schema";
import { collectPostcommitPublication } from "@/server/scheduler/dispatch-collection";
import type { ExternalIdentityKey } from "./identity";

/** Workspace identities apply across the account's installation, never across workspaces. */
export async function resumeSlackIdentityHolds(db: AppDb, key: ExternalIdentityKey): Promise<void> {
  const resume = async (root: AppDb) => {
    const installations = await root
      .select({ id: accountIntegrations.id })
      .from(accountIntegrations)
      .innerJoin(
        slackInstallationSecrets,
        eq(slackInstallationSecrets.accountIntegrationId, accountIntegrations.id),
      )
      .where(
        and(
          eq(accountIntegrations.accountId, key.accountId),
          eq(accountIntegrations.provider, "slack"),
          eq(slackInstallationSecrets.externalWorkspaceId, key.externalWorkspaceId),
        ),
      )
      .orderBy(accountIntegrations.id);
    for (const installation of installations)
      await resumeIdentityHolds(
        root,
        { accountId: key.accountId, provider: "slack", connectionKey: installation.id },
        key.externalUserId,
      );
  };
  if (
    !collectPostcommitPublication(
      db,
      `slack-identity-resume:${key.accountId}:${key.externalWorkspaceId}:${key.externalUserId}`,
      resume,
    )
  )
    await resume(db);
}
