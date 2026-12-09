import { eq } from "drizzle-orm";
import {
  accountIntegrations,
  accountIntegrationProjects,
  slackInstallationSecrets,
} from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";

export const installationAuthorityColumns = {
  id: accountIntegrations.id,
  accountId: accountIntegrations.accountId,
  provider: accountIntegrations.provider,
  externalId: accountIntegrations.externalId,
  lifecycleRevision: accountIntegrations.lifecycleRevision,
  accessRevision: accountIntegrations.accessRevision,
  disabledAt: accountIntegrations.disabledAt,
  accessMode: accountIntegrations.accessMode,
};
export async function readInstallationAuthority(tx: Tx, id: string) {
  const [row] = await tx
    .select(installationAuthorityColumns)
    .from(accountIntegrations)
    .where(eq(accountIntegrations.id, id));
  const [slack] = await tx
    .select({ externalWorkspaceId: slackInstallationSecrets.externalWorkspaceId })
    .from(slackInstallationSecrets)
    .where(eq(slackInstallationSecrets.accountIntegrationId, id));
  const grants = await tx
    .select()
    .from(accountIntegrationProjects)
    .where(eq(accountIntegrationProjects.accountIntegrationId, id))
    .orderBy(accountIntegrationProjects.projectId);
  return row ? { ...row, externalWorkspaceId: slack?.externalWorkspaceId ?? null, grants } : null;
}
