import { gitlabBotCoverageEligibleSql } from "@/server/git/gitlab-bot/coverage";
import { and, eq, isNotNull, isNull, or, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { githubAppCoverageEligibleSql } from "@/server/git/github-app/coverage";
import {
  accountIntegrations,
  slackInstallationSecrets,
  slackProjectBindingSettings,
} from "@/server/db/schema";

type Tx = Parameters<Parameters<AppDb["transaction"]>[0]>[0];
type DbReader = AppDb | Tx;

/** Redacted provider context. Tokens and signing secrets never leave this module. */
export const providerIntegrationSelection = {
  id: accountIntegrations.id,
  accountId: accountIntegrations.accountId,
  provider: accountIntegrations.provider,
  accessMode: accountIntegrations.accessMode,
  displayName: accountIntegrations.displayName,
  disabledAt: accountIntegrations.disabledAt,
  disabledReason: accountIntegrations.disabledReason,
  lifecycleRevision: accountIntegrations.lifecycleRevision,
  accessRevision: accountIntegrations.accessRevision,
  teardownPendingAt: accountIntegrations.teardownPendingAt,
  teardownNextAttemptAt: accountIntegrations.teardownNextAttemptAt,
  teardownLastAttemptAt: accountIntegrations.teardownLastAttemptAt,
  healthCheckedAt: sql<Date | null>`CASE WHEN ${accountIntegrations.provider} = 'slack' THEN ${slackInstallationSecrets.healthCheckedAt} ELSE ${accountIntegrations.healthCheckedAt} END`,
  healthError: sql<
    string | null
  >`CASE WHEN ${accountIntegrations.provider} = 'slack' THEN ${slackInstallationSecrets.healthError} ELSE ${accountIntegrations.healthError} END`,
  createdBy: accountIntegrations.createdBy,
  externalWorkspaceId: slackInstallationSecrets.externalWorkspaceId,
  externalWorkspaceName: slackInstallationSecrets.externalWorkspaceName,
  botUserId: slackInstallationSecrets.botUserId,
  appId: slackInstallationSecrets.appId,
  selfServeClaimEnabled: slackInstallationSecrets.selfServeClaimEnabled,
  defaultProjectId: slackInstallationSecrets.defaultProjectId,
  rateLimitedAt: slackInstallationSecrets.rateLimitedAt,
  rateLimitedMinute: slackInstallationSecrets.rateLimitedMinute,
  lastInboundEventAt: slackInstallationSecrets.lastInboundEventAt,
  lastInboundEventType: slackInstallationSecrets.lastInboundEventType,
  lastInboundEventChannelId: slackInstallationSecrets.lastInboundEventChannelId,
  alias: accountIntegrations.alias,
  url: accountIntegrations.url,
  mcpTransport: accountIntegrations.mcpTransport,
  mcpStdioCommand: accountIntegrations.mcpStdioCommand,
  mcpStdioPackage: accountIntegrations.mcpStdioPackage,
  mcpStdioArgs: accountIntegrations.mcpStdioArgs,
  authType: accountIntegrations.authType,
  createdAt: sql<Date>`CASE WHEN ${accountIntegrations.provider} = 'slack' THEN ${slackInstallationSecrets.createdAt} ELSE ${accountIntegrations.createdAt} END`,
  updatedAt: sql<Date>`CASE WHEN ${accountIntegrations.provider} = 'slack' THEN ${slackInstallationSecrets.updatedAt} ELSE ${accountIntegrations.updatedAt} END`,
};

export function verifiedProviderHealthPredicate() {
  return or(
    and(
      eq(accountIntegrations.provider, "slack"),
      isNotNull(slackInstallationSecrets.healthCheckedAt),
      isNull(slackInstallationSecrets.healthError),
    ),
    and(eq(accountIntegrations.provider, "mcp"), isNull(accountIntegrations.healthError)),
    eq(accountIntegrations.provider, "gitlab_instance"),
    githubAppCoverageEligibleSql(),
    gitlabBotCoverageEligibleSql(sql`${accountIntegrations}`),
  );
}

export function selectProviderIntegrationStorage(db: DbReader) {
  return db
    .select(providerIntegrationSelection)
    .from(accountIntegrations)
    .leftJoin(
      slackInstallationSecrets,
      eq(slackInstallationSecrets.accountIntegrationId, accountIntegrations.id),
    );
}

/** Discovery only; retain the distinction between missing policy and a null stored default. */
export async function readSlackRoutingMetadataPolicy(
  db: DbReader,
  installationId: string,
): Promise<{ defaultProjectId: string | null } | undefined> {
  const [policy] = await db
    .select({ defaultProjectId: slackInstallationSecrets.defaultProjectId })
    .from(slackInstallationSecrets)
    .where(eq(slackInstallationSecrets.accountIntegrationId, installationId))
    .limit(1);
  return policy;
}

/** Caller retains the installation owner in its prepared provider prefix, before projects. */
export async function lockSlackRoutingMetadataInstallationStorage(
  tx: Tx,
  installationId: string,
): Promise<void> {
  await tx
    .select({ id: slackInstallationSecrets.accountIntegrationId })
    .from(slackInstallationSecrets)
    .where(eq(slackInstallationSecrets.accountIntegrationId, installationId))
    .for("update");
}

export async function lockVerifiedSlackStorageProjection(
  tx: Tx,
  accountIntegrationId: string,
  skipLocked: boolean,
) {
  const [storage] = await tx
    .select({
      externalWorkspaceId: slackInstallationSecrets.externalWorkspaceId,
      externalWorkspaceName: slackInstallationSecrets.externalWorkspaceName,
      botUserId: slackInstallationSecrets.botUserId,
      appId: slackInstallationSecrets.appId,
      selfServeClaimEnabled: slackInstallationSecrets.selfServeClaimEnabled,
      defaultProjectId: slackInstallationSecrets.defaultProjectId,
      rateLimitedAt: slackInstallationSecrets.rateLimitedAt,
      rateLimitedMinute: slackInstallationSecrets.rateLimitedMinute,
      lastInboundEventAt: slackInstallationSecrets.lastInboundEventAt,
      lastInboundEventType: slackInstallationSecrets.lastInboundEventType,
      lastInboundEventChannelId: slackInstallationSecrets.lastInboundEventChannelId,
      healthCheckedAt: slackInstallationSecrets.healthCheckedAt,
      healthError: slackInstallationSecrets.healthError,
      createdAt: slackInstallationSecrets.createdAt,
      updatedAt: slackInstallationSecrets.updatedAt,
    })
    .from(slackInstallationSecrets)
    .where(
      and(
        eq(slackInstallationSecrets.accountIntegrationId, accountIntegrationId),
        isNotNull(slackInstallationSecrets.healthCheckedAt),
        isNull(slackInstallationSecrets.healthError),
      ),
    )
    .limit(1)
    .for("update", skipLocked ? { skipLocked: true } : undefined);
  return storage ?? null;
}

/** Lock the Slack-owned binding row and return only its redacted settings projection. */
export async function lockCheckedSlackBindingSettingsProjection(
  tx: Tx,
  target: Readonly<{ bindingId: string; projectId: string; skipLocked: boolean }>,
) {
  const [settings] = await tx
    .select({
      taskNotificationsEnabled: slackProjectBindingSettings.taskNotificationsEnabled,
      rosterScanState: slackProjectBindingSettings.rosterScanState,
      rosterScanStartedAt: slackProjectBindingSettings.rosterScanStartedAt,
      rosterScanCompletedAt: slackProjectBindingSettings.rosterScanCompletedAt,
      rosterScanError: slackProjectBindingSettings.rosterScanError,
      rosterScanTruncated: slackProjectBindingSettings.rosterScanTruncated,
      rosterWarningsOverflow: slackProjectBindingSettings.rosterWarningsOverflow,
      rosterWarnings: slackProjectBindingSettings.rosterWarnings,
      projectId: slackProjectBindingSettings.projectId,
    })
    .from(slackProjectBindingSettings)
    .where(eq(slackProjectBindingSettings.projectIntegrationId, target.bindingId))
    .limit(1)
    .for("update", target.skipLocked ? { skipLocked: true } : undefined);
  if (!settings || settings.projectId !== target.projectId) return null;
  return {
    taskNotificationsEnabled: settings.taskNotificationsEnabled,
    rosterScanState: settings.rosterScanState,
    rosterScanStartedAt: settings.rosterScanStartedAt,
    rosterScanCompletedAt: settings.rosterScanCompletedAt,
    rosterScanError: settings.rosterScanError,
    rosterScanTruncated: settings.rosterScanTruncated,
    rosterWarningsOverflow: settings.rosterWarningsOverflow,
    rosterWarnings: settings.rosterWarnings,
  };
}
