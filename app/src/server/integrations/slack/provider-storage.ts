import { visibleIntegrationProvider } from "@/server/integrations/visible-provider";
import { wakeDueWorkJobs } from "@/server/scheduler/due-work-poke";
import { e2eFixturesEnabled } from "@/lib/e2e-mode";
import "../outbound/external-failure";
import { bumpCredentialEpoch, clearExternalFailureCauses } from "@/server/external-failure";
import { verifiedProviderHealthPredicate } from "./storage-projection";
import {
  AccountDeletionStartedError,
  assertAccountNotDeletingAuthorityHeld,
  lockAccountNotDeleting,
} from "@/server/db/account-deletion-authority";
import { requestInstallationChannelRebind } from "../outbound/channel-rebind-demand";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { markOutboxBearingTx } from "../outbound/errors";
import type { OutboxDestinationSnapshot } from "@/server/db/json-types";
import { gitlabInstancePublicFields } from "@/server/integrations/gitlab-instance/storage";
import { GITHUB_APP_SYNC_FAILED } from "@/server/git/github-app/coverage";
import { GITLAB_BOT_TOKEN_INVALID } from "@/server/git/gitlab-bot/coverage";
import { gitlabBotPublicFields } from "@/server/git/gitlab-bot/projection";
import {
  githubAppPublicFields,
  loadBoundByNames,
  type GithubAppPublicFields,
} from "@/server/git/github-app/projection";
import { readGitlabComOAuthCredentials } from "@/server/integrations/gitlab-instance/config";
import {
  decryptSlackBotToken,
  decryptSlackSigningSecret,
  encryptSlackInstallationSecrets,
} from "@/server/app-secrets";
import {
  listProjection,
  listProjectionsByScopeIds,
  mcpSecretProjection,
  secretExistsSql,
  SECRET_NAMES,
} from "@/server/kbs/secrets-store";
import { requestBindingChannelStatusRefresh } from "../outbound/status-refresh";
import { mergeDueDemandForColumn } from "@/server/scheduler/retry-demand";
import { armRosterScan } from "./due-work/arm";
import type { SlackHousekeepingLease } from "./due-work/housekeeping-lease";
import {
  and,
  asc,
  desc,
  gte,
  isNotNull,
  count,
  eq,
  inArray,
  isNull,
  lt,
  lte,
  ne,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import { ulid } from "ulid";
import { dbNow } from "@/server/db/sql-clock";
import { githubAppCoverageEntries, type SlackRosterWarning } from "@/server/db/json-types";
import type { AppDb } from "@/server/db/client";
import {
  slackUnfurlProjections,
  slackResultCardProjections,
  slackResultCardRenders,
  integrationDisclosureGrants,
  taskChannels,
  taskStates,
  tasks,
  accounts,
  events,
  integrationOutbox,
  accountIntegrations,
  accountIntegrationProjects,
  integrationOauthTokens,
  projectIntegrations,
  projects,
  runtimes,
  secrets,
  slackInstallationSecrets,
  slackProjectBindingSettings,
  workflows,
} from "@/server/db/schema";
import {
  lockProviderSystemBindingContext,
  type IntegrationTx,
  type ProviderBindingContext,
} from "@/server/integrations/access";
import {
  ProviderStorageError,
  type ProviderStorageTimestamps,
} from "@/server/integrations/provider-storage";
import { requestCanvasSyncForAccountIntegration } from "./canvas-sync-requests";

type SlackSecretRow = typeof slackInstallationSecrets.$inferSelect;
type AccountIntegrationRow = typeof accountIntegrations.$inferSelect;
type SlackSettingsInsert = typeof slackProjectBindingSettings.$inferInsert;
type SlackSettingsRow = typeof slackProjectBindingSettings.$inferSelect;
type ProjectIntegrationRow = typeof projectIntegrations.$inferSelect;
type DbReader = AppDb | IntegrationTx;

/** Frozen origin identity survives channel closure and provider access changes. */
export async function hasSlackOriginTaskChannel(db: DbReader, taskId: string): Promise<boolean> {
  const [origin] = await db
    .select({ id: taskChannels.id })
    .from(taskChannels)
    .innerJoin(tasks, eq(tasks.id, taskChannels.taskId))
    .where(
      and(
        eq(tasks.id, taskId),
        eq(taskChannels.provider, "slack"),
        inArray(taskChannels.kind, ["channel", "thread", "dm"]),
        eq(taskChannels.side, false),
        eq(tasks.integrationOriginChannelKey, taskChannels.logicalKey),
      ),
    )
    .limit(1);
  return origin !== undefined;
}

/** Local provider storage eligibility; account and binding access stay with the caller. */
export async function hasSlackBindingSettings(
  tx: IntegrationTx,
  bindingId: string,
  projectId: string,
): Promise<boolean> {
  const [settings] = await tx
    .select({ id: slackProjectBindingSettings.projectIntegrationId })
    .from(slackProjectBindingSettings)
    .where(
      and(
        eq(slackProjectBindingSettings.projectIntegrationId, bindingId),
        eq(slackProjectBindingSettings.projectId, projectId),
      ),
    )
    .limit(1);
  return Boolean(settings);
}

/** Caller holds the installation revision fence and sorted binding locks. */
export async function resetSlackBindingRosterForStateFact(
  tx: IntegrationTx,
  bindingIds: string[],
): Promise<void> {
  if (bindingIds.length === 0) return;
  await tx
    .update(slackProjectBindingSettings)
    .set({
      rosterScanState: "pending",
      rosterScanStartedAt: null,
      rosterScanCompletedAt: null,
      rosterScanError: null,
      rosterScanTruncated: false,
      rosterWarnings: [],
      rosterWarningsOverflow: 0,
      updatedAt: dbNow(),
    })
    .where(inArray(slackProjectBindingSettings.projectIntegrationId, bindingIds));
}

/** Caller holds the installation lock and has checked lifecycle/access revisions. */
export async function recordSlackRateLimitForStateFact(
  tx: IntegrationTx,
  installationId: string,
  minute: number | null,
): Promise<void> {
  await tx
    .update(slackInstallationSecrets)
    .set({ rateLimitedAt: dbNow(), rateLimitedMinute: minute, updatedAt: dbNow() })
    .where(eq(slackInstallationSecrets.accountIntegrationId, installationId));
}

export class SlackFixtureStorageError extends Error {
  constructor(readonly code: "provider_fixture_forbidden" | "provider_fixture_write_failed") {
    super(code);
    this.name = "SlackFixtureStorageError";
  }
}

export interface SlackInstallationFence {
  accountIntegrationId: string;
  accountId: string;
  lifecycleRevision: number;
  accessRevision: number;
}

export interface SlackBindingFence extends SlackInstallationFence {
  bindingId: string;
  bindingRevision: number;
  projectId: string;
}

export type SlackAccountIntegrationRuntime = Omit<
  AccountIntegrationRow,
  "healthCheckedAt" | "healthError" | "createdAt" | "updatedAt"
> & {
  provider: "slack";
  externalWorkspaceId: string;
  externalWorkspaceName: string | null;
  botToken: string;
  signingSecret: string;
  botUserId: string;
  botId: string | null;
  appId: string | null;
  selfServeClaimEnabled: boolean;
  defaultProjectId: string | null;
  rateLimitedAt: Date | null;
  rateLimitedMinute: number | null;
  lastInboundEventAt: Date | null;
  lastInboundEventType: string | null;
  lastInboundEventChannelId: string | null;
  healthCheckedAt: Date | null;
  healthError: string | null;
  createdAt: Date;
  updatedAt: Date;
};

export type SlackProjectBindingRuntime = Omit<ProjectIntegrationRow, "createdAt" | "updatedAt"> & {
  taskNotificationsEnabled: boolean;
  rosterScanState: SlackSettingsRow["rosterScanState"];
  rosterScanStartedAt: Date | null;
  rosterScanCompletedAt: Date | null;
  rosterScanError: string | null;
  rosterScanTruncated: boolean;
  rosterWarningsOverflow: number;
  rosterWarnings: SlackSettingsRow["rosterWarnings"];
  createdAt: Date;
  updatedAt: Date;
};

export function mergeSlackInstallation(
  integration: AccountIntegrationRow,
  secrets: SlackSecretRow,
): SlackAccountIntegrationRuntime {
  if (
    integration.provider !== "slack" ||
    secrets.provider !== "slack" ||
    secrets.accountIntegrationId !== integration.id ||
    secrets.accountId !== integration.accountId
  ) {
    throw new ProviderStorageError("provider_context_stale");
  }
  return {
    ...integration,
    provider: "slack",
    externalWorkspaceId: secrets.externalWorkspaceId,
    externalWorkspaceName: secrets.externalWorkspaceName,
    botToken: decryptSlackBotToken(integration.id, secrets.botToken),
    signingSecret: decryptSlackSigningSecret(integration.id, secrets.signingSecret),
    botUserId: secrets.botUserId,
    botId: secrets.botId,
    appId: secrets.appId,
    selfServeClaimEnabled: secrets.selfServeClaimEnabled,
    defaultProjectId: secrets.defaultProjectId,
    rateLimitedAt: secrets.rateLimitedAt,
    rateLimitedMinute: secrets.rateLimitedMinute,
    lastInboundEventAt: secrets.lastInboundEventAt,
    lastInboundEventType: secrets.lastInboundEventType,
    lastInboundEventChannelId: secrets.lastInboundEventChannelId,
    healthCheckedAt: secrets.healthCheckedAt,
    healthError: secrets.healthError,
    createdAt: secrets.createdAt,
    updatedAt: secrets.updatedAt,
  };
}

export function mergeSlackBinding(
  binding: ProjectIntegrationRow,
  settings: SlackSettingsRow,
): SlackProjectBindingRuntime {
  if (settings.projectIntegrationId !== binding.id || settings.projectId !== binding.projectId) {
    throw new ProviderStorageError("provider_context_stale");
  }
  return {
    ...binding,
    taskNotificationsEnabled: settings.taskNotificationsEnabled,
    rosterScanState: settings.rosterScanState,
    rosterScanStartedAt: settings.rosterScanStartedAt,
    rosterScanCompletedAt: settings.rosterScanCompletedAt,
    rosterScanError: settings.rosterScanError,
    rosterScanTruncated: settings.rosterScanTruncated,
    rosterWarningsOverflow: settings.rosterWarningsOverflow,
    rosterWarnings: settings.rosterWarnings,
    createdAt: settings.createdAt,
    updatedAt: settings.updatedAt,
  };
}

export async function loadSlackAccountIntegration(
  db: DbReader,
  accountIntegrationId: string,
): Promise<SlackAccountIntegrationRuntime | null> {
  const [row] = await db
    .select({ integration: accountIntegrations, secrets: slackInstallationSecrets })
    .from(accountIntegrations)
    .innerJoin(
      slackInstallationSecrets,
      eq(slackInstallationSecrets.accountIntegrationId, accountIntegrations.id),
    )
    .where(
      and(
        eq(accountIntegrations.id, accountIntegrationId),
        eq(accountIntegrations.provider, "slack"),
      ),
    )
    .limit(1);
  return row ? mergeSlackInstallation(row.integration, row.secrets) : null;
}

export async function lockSlackAccountIntegration(
  tx: IntegrationTx,
  accountIntegrationId: string,
): Promise<SlackAccountIntegrationRuntime | null> {
  const [integration] = await tx
    .select()
    .from(accountIntegrations)
    .where(
      and(
        eq(accountIntegrations.id, accountIntegrationId),
        eq(accountIntegrations.provider, "slack"),
      ),
    )
    .limit(1)
    .for("no key update");
  if (!integration) return null;
  const [secrets] = await tx
    .select()
    .from(slackInstallationSecrets)
    .where(eq(slackInstallationSecrets.accountIntegrationId, integration.id))
    .limit(1)
    .for("update");
  return secrets ? mergeSlackInstallation(integration, secrets) : null;
}

/** Locks even disabled parents so repair can close routes without racing a re-enable. */
export async function lockSlackChannelRebindAuthority(
  tx: IntegrationTx,
  input: { accountId: string; projectId: string; bindingId: string; connectionKey: string },
): Promise<ProviderBindingContext | null> {
  const installation = await lockSlackAccountIntegration(tx, input.connectionKey);
  if (!installation || installation.accountId !== input.accountId) return null;
  const [binding] = await tx
    .select()
    .from(projectIntegrations)
    .where(
      and(
        eq(projectIntegrations.id, input.bindingId),
        eq(projectIntegrations.accountId, input.accountId),
        eq(projectIntegrations.accountIntegrationId, input.connectionKey),
        eq(projectIntegrations.projectId, input.projectId),
      ),
    )
    .for("no key update");
  if (!binding) return null;
  return lockProviderSystemBindingContext(
    tx,
    {
      accountIntegrationId: installation.id,
      bindingId: binding.id,
      projectId: input.projectId,
      provider: "slack",
      lifecycleRevision: installation.lifecycleRevision,
      accessRevision: installation.accessRevision,
      bindingRevision: binding.bindingRevision,
    },
    { aggregateLock: "no key update" },
  );
}

export interface SlackInstallationAdminProjection {
  id: string;
  accountId: string;
  externalWorkspaceId: string;
  externalWorkspaceName: string | null;
  botUserId: string;
  lifecycleRevision: number;
  accessRevision: number;
  disabledAt: Date | null;
  disabledReason: AccountIntegrationRow["disabledReason"];
  healthCheckedAt: Date | null;
  healthError: string | null;
  selfServeClaimEnabled: boolean;
  defaultProjectId: string | null;
}

export interface SlackFixtureBindingProjection {
  accountIntegrationId: string;
  bindingId: string;
  externalWorkspaceId: string;
}

export async function loadSlackBindingWorkspaceProjection(
  db: DbReader,
  args: Readonly<{ accountId: string; projectId: string; bindingId: string }>,
): Promise<SlackFixtureBindingProjection | null> {
  const [row] = await db
    .select({
      accountIntegrationId: accountIntegrations.id,
      bindingId: projectIntegrations.id,
      externalWorkspaceId: slackInstallationSecrets.externalWorkspaceId,
    })
    .from(projectIntegrations)
    .innerJoin(
      accountIntegrations,
      eq(accountIntegrations.id, projectIntegrations.accountIntegrationId),
    )
    .innerJoin(
      slackInstallationSecrets,
      eq(slackInstallationSecrets.accountIntegrationId, accountIntegrations.id),
    )
    .where(
      and(
        eq(projectIntegrations.id, args.bindingId),
        eq(projectIntegrations.accountId, args.accountId),
        eq(projectIntegrations.projectId, args.projectId),
        eq(accountIntegrations.provider, "slack"),
      ),
    )
    .limit(1);
  return row ?? null;
}

export async function ensureSlackClaimFixtureBinding(
  db: AppDb,
  args: Readonly<{
    accountId: string;
    projectId: string;
    runtimeId: string | null;
    workflowId: string;
    createdBy: string;
    namespace: string;
    mode: "healthy" | "self-serve-disabled" | "integration-disabled";
  }>,
): Promise<SlackFixtureBindingProjection> {
  if (!e2eFixturesEnabled() || process.env.UNC_SLACK_FAKE !== "1") {
    throw new SlackFixtureStorageError("provider_fixture_forbidden");
  }
  const externalWorkspaceId = `T_E2E_${args.namespace}_${args.mode}`;
  return db.transaction(async (tx) => {
    await lockAccountNotDeleting(tx, args.accountId);
    let [installation] = await tx
      .select({ integration: accountIntegrations, secrets: slackInstallationSecrets })
      .from(slackInstallationSecrets)
      .innerJoin(
        accountIntegrations,
        eq(accountIntegrations.id, slackInstallationSecrets.accountIntegrationId),
      )
      .where(
        and(
          eq(accountIntegrations.accountId, args.accountId),
          eq(slackInstallationSecrets.externalWorkspaceId, externalWorkspaceId),
        ),
      )
      .limit(1);
    if (!installation) {
      const now = new Date();
      const [integration] = await tx
        .insert(accountIntegrations)
        .values({
          id: ulid(),
          accountId: args.accountId,
          provider: "slack",
          accessMode: "selected_projects",
          displayName: externalWorkspaceId,
          disabledAt: args.mode === "integration-disabled" ? now : null,
          disabledReason: args.mode === "integration-disabled" ? "disconnected" : null,
          createdBy: args.createdBy,
        })
        .returning();
      if (!integration) throw new ProviderStorageError("provider_context_stale");
      const [secrets] = await tx
        .insert(slackInstallationSecrets)
        .values({
          accountIntegrationId: integration.id,
          accountId: args.accountId,
          provider: "slack",
          externalWorkspaceId,
          ...encryptSlackInstallationSecrets(
            integration.id,
            `xoxb-e2e-${args.namespace}-${args.mode}`,
            `e2e-${args.namespace}-${args.mode}`,
          ),
          botUserId: `U_BOT_${args.namespace}_${args.mode}`,
          selfServeClaimEnabled: args.mode !== "self-serve-disabled",
          defaultProjectId: args.projectId,
          healthCheckedAt: now,
          healthError: args.mode === "integration-disabled" ? "integration_disabled" : null,
        })
        .returning();
      if (!secrets) throw new ProviderStorageError("provider_context_stale");
      installation = { integration, secrets };
    }
    await tx
      .insert(accountIntegrationProjects)
      .values({
        accountId: args.accountId,
        accountIntegrationId: installation.integration.id,
        projectId: args.projectId,
      })
      .onConflictDoNothing();
    const [existing] = await tx
      .select({ id: projectIntegrations.id })
      .from(projectIntegrations)
      .innerJoin(
        slackProjectBindingSettings,
        eq(slackProjectBindingSettings.projectIntegrationId, projectIntegrations.id),
      )
      .where(
        and(
          eq(projectIntegrations.accountId, args.accountId),
          eq(projectIntegrations.projectId, args.projectId),
          eq(projectIntegrations.accountIntegrationId, installation.integration.id),
        ),
      )
      .limit(1);
    if (existing) {
      return {
        accountIntegrationId: installation.integration.id,
        bindingId: existing.id,
        externalWorkspaceId,
      };
    }
    const [binding] = await tx
      .insert(projectIntegrations)
      .values({
        id: ulid(),
        accountId: args.accountId,
        accountIntegrationId: installation.integration.id,
        projectId: args.projectId,
        runtimeId: args.runtimeId,
        workflowId: args.workflowId,
        disabledAt: args.mode === "integration-disabled" ? new Date() : null,
        disabledReason: args.mode === "integration-disabled" ? "revoked" : null,
        createdBy: args.createdBy,
      })
      .returning();
    if (!binding) throw new ProviderStorageError("provider_context_stale");
    await tx.insert(slackProjectBindingSettings).values({
      projectIntegrationId: binding.id,
      projectId: binding.projectId,
      taskNotificationsEnabled: true,
      rosterScanState: "pending",
      rosterScanTruncated: false,
      rosterWarningsOverflow: 0,
      rosterWarnings: [],
    });
    await armRosterScan(tx, [installation.integration.id]);
    return {
      accountIntegrationId: installation.integration.id,
      bindingId: binding.id,
      externalWorkspaceId,
    };
  });
}

export interface SlackE2eVisualFixture {
  healthStatus?: "healthy" | "unhealthy";
  healthCheckedMinutesAgo?: number;
  healthCheckedAt?: Date;
  lastInboundEvent?: { minutesAgo?: number; at?: Date; type: string; channelId: string | null };
  rateLimitedMinutesAgo?: number;
  rateLimitedAt?: Date;
  rateLimitedMinute?: number;
  collisionScan?: {
    completedMinutesAgo?: number;
    truncated: boolean;
    warningsOverflow: number;
    warnings: SlackRosterWarning[];
  };
}

export async function createSlackE2eFixtureStorage(
  db: AppDb,
  args: Readonly<{
    accountId: string;
    projectId: string;
    runtimeId: string | null;
    workflowId: string;
    createdBy: string;
    externalWorkspaceId: string;
    externalWorkspaceName?: string;
    botToken: string;
    signingSecret: string;
    botUserId: string;
    disabledReason?: "uninstalled" | "revoked";
    visualFixture?: SlackE2eVisualFixture;
  }>,
): Promise<{ id: string; accountIntegrationId: string }> {
  if (!e2eFixturesEnabled() || process.env.UNC_SLACK_FAKE !== "1") {
    throw new SlackFixtureStorageError("provider_fixture_forbidden");
  }
  const accountIntegrationId = ulid();
  const id = ulid();
  const now = new Date();
  const fixture = args.visualFixture;
  const minutesBefore = (minutes: number): Date => new Date(now.getTime() - minutes * 60_000);
  const collision = fixture?.collisionScan;
  try {
    await db.transaction(async (tx) => {
      await lockAccountNotDeleting(tx, args.accountId);
      await tx.insert(accountIntegrations).values({
        id: accountIntegrationId,
        accountId: args.accountId,
        provider: "slack",
        accessMode: "selected_projects",
        displayName: args.externalWorkspaceName ?? args.externalWorkspaceId,
        disabledAt: args.disabledReason ? now : null,
        disabledReason: args.disabledReason ?? null,
        createdBy: args.createdBy,
      });
      await tx.insert(slackInstallationSecrets).values({
        accountIntegrationId,
        accountId: args.accountId,
        provider: "slack",
        externalWorkspaceId: args.externalWorkspaceId,
        externalWorkspaceName: args.externalWorkspaceName ?? null,
        ...encryptSlackInstallationSecrets(accountIntegrationId, args.botToken, args.signingSecret),
        botUserId: args.botUserId,
        selfServeClaimEnabled: true,
        defaultProjectId: args.disabledReason ? null : args.projectId,
        healthCheckedAt:
          fixture === undefined
            ? now
            : fixture.healthStatus === undefined
              ? null
              : (fixture.healthCheckedAt ?? minutesBefore(fixture.healthCheckedMinutesAgo ?? 0)),
        healthError: fixture?.healthStatus === "unhealthy" ? "e2e_health_check_failed" : null,
        lastInboundEventAt: fixture?.lastInboundEvent
          ? (fixture.lastInboundEvent.at ?? minutesBefore(fixture.lastInboundEvent.minutesAgo ?? 0))
          : null,
        lastInboundEventType: fixture?.lastInboundEvent?.type ?? null,
        lastInboundEventChannelId: fixture?.lastInboundEvent?.channelId ?? null,
        rateLimitedAt:
          fixture?.rateLimitedAt === undefined && fixture?.rateLimitedMinutesAgo === undefined
            ? null
            : (fixture.rateLimitedAt ?? minutesBefore(fixture.rateLimitedMinutesAgo ?? 0)),
        rateLimitedMinute:
          fixture?.rateLimitedAt === undefined && fixture?.rateLimitedMinutesAgo === undefined
            ? null
            : (fixture.rateLimitedMinute ?? now.getUTCMinutes()),
      });
      await tx.insert(accountIntegrationProjects).values({
        accountId: args.accountId,
        accountIntegrationId,
        projectId: args.projectId,
      });
      await tx.insert(projectIntegrations).values({
        id,
        accountId: args.accountId,
        accountIntegrationId,
        projectId: args.projectId,
        runtimeId: args.runtimeId,
        workflowId: args.workflowId,
        disabledAt: args.disabledReason ? now : null,
        disabledReason: args.disabledReason ?? null,
        createdBy: args.createdBy,
      });
      await tx.insert(slackProjectBindingSettings).values({
        projectIntegrationId: id,
        projectId: args.projectId,
        taskNotificationsEnabled: true,
        rosterScanState: collision ? "done" : "pending",
        rosterScanStartedAt: collision
          ? minutesBefore((collision.completedMinutesAgo ?? 0) + 1)
          : null,
        rosterScanCompletedAt: collision ? minutesBefore(collision.completedMinutesAgo ?? 0) : null,
        rosterScanError: null,
        rosterScanTruncated: collision?.truncated ?? false,
        rosterWarningsOverflow: collision?.warningsOverflow ?? 0,
        rosterWarnings: collision?.warnings ?? [],
      });
      if (!collision) await armRosterScan(tx, [accountIntegrationId]);
    });
  } catch (error) {
    if (error instanceof ProviderStorageError || error instanceof AccountDeletionStartedError)
      throw error;
    throw new SlackFixtureStorageError("provider_fixture_write_failed");
  }
  return { id, accountIntegrationId };
}

/** Redacted management read. Credentials never leave the Slack adapter. */
export async function loadSlackInstallationAdminProjection(
  db: DbReader,
  accountIntegrationId: string,
): Promise<SlackInstallationAdminProjection | null> {
  const [row] = await db
    .select({
      id: accountIntegrations.id,
      accountId: accountIntegrations.accountId,
      externalWorkspaceId: slackInstallationSecrets.externalWorkspaceId,
      externalWorkspaceName: slackInstallationSecrets.externalWorkspaceName,
      botUserId: slackInstallationSecrets.botUserId,
      lifecycleRevision: accountIntegrations.lifecycleRevision,
      accessRevision: accountIntegrations.accessRevision,
      disabledAt: accountIntegrations.disabledAt,
      disabledReason: accountIntegrations.disabledReason,
      healthCheckedAt: slackInstallationSecrets.healthCheckedAt,
      healthError: slackInstallationSecrets.healthError,
      selfServeClaimEnabled: slackInstallationSecrets.selfServeClaimEnabled,
      defaultProjectId: slackInstallationSecrets.defaultProjectId,
    })
    .from(accountIntegrations)
    .innerJoin(
      slackInstallationSecrets,
      eq(slackInstallationSecrets.accountIntegrationId, accountIntegrations.id),
    )
    .where(
      and(
        eq(accountIntegrations.id, accountIntegrationId),
        eq(accountIntegrations.provider, "slack"),
      ),
    )
    .limit(1);
  return row ?? null;
}

export async function createSlackInstallationStorage(
  tx: IntegrationTx,
  args: Readonly<{
    accountIntegrationId: string;
    accountId: string;
    externalWorkspaceId: string;
    externalWorkspaceName: string | null;
    botToken: string;
    signingSecret: string;
    botUserId: string;
    botId?: string | null;
    healthCheckedAt: Date;
    selfServeClaimEnabled: boolean;
    createdAt: Date;
  }>,
): Promise<void> {
  await assertAccountNotDeletingAuthorityHeld(tx, args.accountId);
  const [parent] = await tx
    .select({ id: accountIntegrations.id })
    .from(accountIntegrations)
    .where(
      and(
        eq(accountIntegrations.id, args.accountIntegrationId),
        eq(accountIntegrations.accountId, args.accountId),
        eq(accountIntegrations.provider, "slack"),
      ),
    )
    .limit(1)
    .for("no key update");
  if (!parent) throw new ProviderStorageError("provider_context_stale");
  await tx.insert(slackInstallationSecrets).values({
    accountIntegrationId: args.accountIntegrationId,
    accountId: args.accountId,
    provider: "slack",
    externalWorkspaceId: args.externalWorkspaceId,
    externalWorkspaceName: args.externalWorkspaceName,
    ...encryptSlackInstallationSecrets(
      args.accountIntegrationId,
      args.botToken,
      args.signingSecret,
    ),
    botUserId: args.botUserId,
    botId: args.botId ?? null,
    selfServeClaimEnabled: args.selfServeClaimEnabled,
    healthCheckedAt: args.healthCheckedAt,
    createdAt: args.createdAt,
    updatedAt: args.createdAt,
  });
}

export async function persistSlackInstallationHealth(
  db: AppDb,
  fence: SlackInstallationFence,
  value: Readonly<{
    checkedAt: Date;
    error: string | null;
    workspaceName?: string | null;
  }>,
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const current = await lockSlackAccountIntegration(tx, fence.accountIntegrationId);
    if (
      !current ||
      current.accountId !== fence.accountId ||
      current.lifecycleRevision !== fence.lifecycleRevision ||
      current.accessRevision !== fence.accessRevision ||
      current.disabledAt !== null
    )
      return false;
    const rows = await tx
      .update(slackInstallationSecrets)
      .set({
        healthCheckedAt: value.checkedAt,
        healthError: value.error,
        updatedAt: value.checkedAt,
        ...(value.workspaceName ? { externalWorkspaceName: value.workspaceName } : {}),
      })
      .where(eq(slackInstallationSecrets.accountIntegrationId, current.id))
      .returning({ id: slackInstallationSecrets.accountIntegrationId });
    if (rows.length === 1 && value.error === null) await armRosterScan(tx, [current.id]);
    return rows.length === 1;
  });
}

export async function setSlackInstallationPolicy(
  db: AppDb,
  fence: SlackInstallationFence,
  values: Readonly<{ selfServeClaimEnabled?: boolean; defaultProjectId?: string | null }>,
): Promise<SlackInstallationAdminProjection | null> {
  return db.transaction(async (tx) => {
    const current = await lockSlackAccountIntegration(tx, fence.accountIntegrationId);
    if (
      !current ||
      current.accountId !== fence.accountId ||
      current.lifecycleRevision !== fence.lifecycleRevision ||
      current.accessRevision !== fence.accessRevision ||
      current.disabledAt !== null ||
      current.healthCheckedAt === null ||
      current.healthError !== null
    )
      return null;
    await tx
      .update(slackInstallationSecrets)
      .set({ ...values, updatedAt: new Date() })
      .where(eq(slackInstallationSecrets.accountIntegrationId, current.id));
    return loadSlackInstallationAdminProjection(tx, current.id);
  });
}

export async function updateSlackBindingPolicy(
  db: AppDb | IntegrationTx,
  fence: SlackBindingFence,
  values: Readonly<{
    taskNotificationsEnabled?: boolean;
  }>,
  now = new Date(),
): Promise<{ changed: boolean; bindingRevision: number; settingsRevision: number } | null> {
  return db.transaction(async (tx) => {
    const context = await lockProviderSystemBindingContext(
      tx,
      {
        accountIntegrationId: fence.accountIntegrationId,
        bindingId: fence.bindingId,
        projectId: fence.projectId,
        provider: "slack",
        lifecycleRevision: fence.lifecycleRevision,
        accessRevision: fence.accessRevision,
        bindingRevision: fence.bindingRevision,
      },
      { aggregateLock: "no key update" },
    );
    if (!context || context.integration.accountId !== fence.accountId) return null;
    const rows = await tx
      .update(slackProjectBindingSettings)
      .set({ ...values, rosterScanState: "pending", rosterScanStartedAt: null, updatedAt: now })
      .where(eq(slackProjectBindingSettings.projectIntegrationId, fence.bindingId))
      .returning({ id: slackProjectBindingSettings.projectIntegrationId });
    if (rows.length === 0) return null;
    const [updated] = await tx
      .update(projectIntegrations)
      .set({
        settingsRevision: sql`${projectIntegrations.settingsRevision} + 1`,
        updatedAt: now,
      })
      .where(
        and(
          eq(projectIntegrations.id, fence.bindingId),
          eq(projectIntegrations.bindingRevision, fence.bindingRevision),
        ),
      )
      .returning({
        bindingRevision: projectIntegrations.bindingRevision,
        settingsRevision: projectIntegrations.settingsRevision,
      });
    if (updated) {
      await armRosterScan(tx, [fence.accountIntegrationId]);
      await requestBindingChannelStatusRefresh(tx, {
        projectId: fence.projectId,
        provider: "slack",
        connectionKey: fence.accountIntegrationId,
      });
    }
    return updated
      ? {
          changed: true,
          bindingRevision: updated.bindingRevision,
          settingsRevision: updated.settingsRevision,
        }
      : null;
  });
}

export async function readSlackBindingTaskNotifications(
  db: DbReader,
  bindingId: string,
): Promise<boolean | undefined> {
  const [settings] = await db
    .select({ enabled: slackProjectBindingSettings.taskNotificationsEnabled })
    .from(slackProjectBindingSettings)
    .where(eq(slackProjectBindingSettings.projectIntegrationId, bindingId))
    .limit(1);
  return settings?.enabled;
}

export async function writeSlackBindingSettingsRow(
  tx: IntegrationTx,
  args: Readonly<{
    accountIntegrationId: string;
    accountId: string;
    lifecycleRevision: number;
    accessRevision: number;
    bindingId: string;
    bindingRevision: number;
    projectId: string;
    values: Partial<SlackProjectSettingsWrite>;
    createdAt?: Date;
  }>,
): Promise<boolean> {
  await assertAccountNotDeletingAuthorityHeld(tx, args.accountId);
  const current = await lockSlackAccountIntegration(tx, args.accountIntegrationId);
  if (
    !current ||
    current.accountId !== args.accountId ||
    current.lifecycleRevision !== args.lifecycleRevision ||
    current.accessRevision !== args.accessRevision ||
    current.disabledAt !== null ||
    current.healthCheckedAt === null ||
    current.healthError !== null
  )
    return false;
  const [binding] = await tx
    .select({ id: projectIntegrations.id })
    .from(projectIntegrations)
    .where(
      and(
        eq(projectIntegrations.id, args.bindingId),
        eq(projectIntegrations.accountIntegrationId, current.id),
        eq(projectIntegrations.projectId, args.projectId),
        eq(projectIntegrations.bindingRevision, args.bindingRevision),
      ),
    )
    .limit(1)
    .for("no key update");
  if (!binding) return false;
  const [project] = await tx
    .select({ id: projects.id })
    .from(projects)
    .where(and(eq(projects.id, args.projectId), eq(projects.accountId, current.accountId)))
    .limit(1)
    .for("share");
  if (!project) return false;
  const updatedAt = new Date();
  await tx
    .insert(slackProjectBindingSettings)
    .values({
      projectIntegrationId: args.bindingId,
      projectId: args.projectId,
      taskNotificationsEnabled: args.values.taskNotificationsEnabled ?? true,
      rosterScanState: args.values.rosterScanState ?? "pending",
      rosterScanStartedAt: args.values.rosterScanStartedAt ?? null,
      rosterScanCompletedAt: args.values.rosterScanCompletedAt ?? null,
      rosterScanError: args.values.rosterScanError ?? null,
      rosterScanTruncated: args.values.rosterScanTruncated ?? false,
      rosterWarningsOverflow: args.values.rosterWarningsOverflow ?? 0,
      rosterWarnings: args.values.rosterWarnings ?? [],
      createdAt: args.createdAt ?? updatedAt,
      updatedAt,
    })
    .onConflictDoUpdate({
      target: slackProjectBindingSettings.projectIntegrationId,
      set: { ...args.values, projectId: args.projectId, updatedAt },
    });
  if (args.values.rosterScanState === undefined || args.values.rosterScanState === "pending")
    await armRosterScan(tx, [current.id]);
  return true;
}

export async function writeSlackInstallationPolicyInTransaction(
  tx: IntegrationTx,
  fence: SlackInstallationFence,
  values: Readonly<{ defaultProjectId?: string | null; selfServeClaimEnabled?: boolean }>,
  now = new Date(),
): Promise<boolean> {
  const current = await lockSlackAccountIntegration(tx, fence.accountIntegrationId);
  if (
    !current ||
    current.accountId !== fence.accountId ||
    current.lifecycleRevision !== fence.lifecycleRevision ||
    current.accessRevision !== fence.accessRevision ||
    current.disabledAt !== null ||
    current.healthCheckedAt === null ||
    current.healthError !== null
  )
    return false;
  await tx
    .update(slackInstallationSecrets)
    .set({ ...values, updatedAt: now })
    .where(eq(slackInstallationSecrets.accountIntegrationId, current.id));
  return true;
}

/**
 * Lock an installation's bindings, then their projects. The projects take
 * NO KEY UPDATE in a separate statement. It conflicts with deletion's project
 * FOR UPDATE and admits the FK KEY SHARE checks of counter and serial writers.
 */
async function lockInstallationBindings(
  tx: IntegrationTx,
  accountIntegrationId: string,
): Promise<{ id: string; projectId: string }[]> {
  const rows = await tx
    .select({ id: projectIntegrations.id, projectId: projectIntegrations.projectId })
    .from(projectIntegrations)
    .innerJoin(
      slackProjectBindingSettings,
      eq(slackProjectBindingSettings.projectIntegrationId, projectIntegrations.id),
    )
    .innerJoin(projects, eq(projects.id, projectIntegrations.projectId))
    .where(eq(projectIntegrations.accountIntegrationId, accountIntegrationId))
    .orderBy(asc(projectIntegrations.id))
    .for("no key update", { of: projectIntegrations });
  if (rows.length > 0)
    await tx
      .select({ id: slackProjectBindingSettings.projectIntegrationId })
      .from(slackProjectBindingSettings)
      .where(
        inArray(
          slackProjectBindingSettings.projectIntegrationId,
          rows.map((row) => row.id),
        ),
      )
      .orderBy(slackProjectBindingSettings.projectIntegrationId)
      .for("update");
  const projectIds = [...new Set(rows.map((row) => row.projectId))].sort();
  if (projectIds.length > 0) {
    await tx
      .select({ id: projects.id })
      .from(projects)
      .where(inArray(projects.id, projectIds))
      .orderBy(asc(projects.id))
      .for("no key update");
  }
  return rows;
}

export async function rotateSlackInstallationStorage(
  tx: IntegrationTx,
  fence: SlackInstallationFence,
  values: Readonly<{
    botToken: string;
    signingSecret: string;
    botUserId: string;
    botId?: string | null;
    externalWorkspaceName: string | null;
    checkedAt: Date;
  }>,
): Promise<SlackAccountIntegrationRuntime | null> {
  await assertAccountNotDeletingAuthorityHeld(tx, fence.accountId);
  const current = await lockSlackAccountIntegration(tx, fence.accountIntegrationId);
  if (
    !current ||
    current.accountId !== fence.accountId ||
    current.lifecycleRevision !== fence.lifecycleRevision ||
    current.accessRevision !== fence.accessRevision ||
    (current.teardownPendingAt !== null && current.disabledReason !== "disconnected")
  )
    return null;
  const bindingRows = await lockInstallationBindings(tx, current.id);
  const [updatedParent] = await tx
    .update(accountIntegrations)
    .set({
      disabledAt: null,
      disabledReason: null,
      lifecycleRevision: sql`${accountIntegrations.lifecycleRevision} + 1`,
      ...(current.disabledAt !== null
        ? { accessRevision: sql`${accountIntegrations.accessRevision} + 1` }
        : {}),
      teardownPendingAt: null,
      teardownNextAttemptAt: null,
      teardownLastAttemptAt: null,
      updatedAt: values.checkedAt,
      rosterScanDueAt: mergeDueDemandForColumn(
        accountIntegrations.rosterScanDueAt,
        sql`${values.checkedAt}::timestamptz`,
      ),
    })
    .where(
      and(
        eq(accountIntegrations.id, current.id),
        eq(accountIntegrations.lifecycleRevision, fence.lifecycleRevision),
      ),
    )
    .returning();
  if (!updatedParent) return null;
  const [updatedSecrets] = await tx
    .update(slackInstallationSecrets)
    .set({
      ...encryptSlackInstallationSecrets(current.id, values.botToken, values.signingSecret),
      botUserId: values.botUserId,
      ...(values.externalWorkspaceName
        ? { externalWorkspaceName: values.externalWorkspaceName }
        : {}),
      appId: null,
      botId: values.botId ?? null,
      healthCheckedAt: values.checkedAt,
      healthError: null,
      lastInboundEventAt: null,
      lastInboundEventType: null,
      lastInboundEventChannelId: null,
      updatedAt: values.checkedAt,
    })
    .where(eq(slackInstallationSecrets.accountIntegrationId, current.id))
    .returning();
  if (!updatedSecrets) return null;
  const credentialKey = `slack:${current.id}`;
  await bumpCredentialEpoch(tx, current.accountId, credentialKey);
  await clearExternalFailureCauses(
    tx,
    { accountId: current.accountId, credentialKey },
    "credential_rotation",
  );
  // A re-enabled installation makes its projects' Canvases eligible again.
  await requestCanvasSyncForAccountIntegration(tx, current.id);
  if (bindingRows.length > 0) {
    await tx
      .update(slackProjectBindingSettings)
      .set({
        rosterScanState: "pending",
        rosterScanStartedAt: null,
        rosterScanCompletedAt: null,
        rosterScanError: null,
        rosterScanTruncated: false,
        rosterWarnings: [],
        rosterWarningsOverflow: 0,
        updatedAt: values.checkedAt,
      })
      .where(
        inArray(
          slackProjectBindingSettings.projectIntegrationId,
          bindingRows.map((row) => row.id),
        ),
      );
  }
  await requestInstallationChannelRebind(tx, current.id);
  return mergeSlackInstallation(updatedParent, updatedSecrets);
}

export async function disconnectSlackInstallationStorage(
  db: AppDb,
  fence: SlackInstallationFence,
  now = new Date(),
): Promise<{ accountIntegrationId: string; retryRequired: true } | null> {
  return db.transaction(async (tx) => {
    const current = await lockSlackAccountIntegration(tx, fence.accountIntegrationId);
    if (
      !current ||
      current.accountId !== fence.accountId ||
      current.lifecycleRevision !== fence.lifecycleRevision ||
      current.accessRevision !== fence.accessRevision ||
      current.teardownPendingAt !== null
    ) {
      return null;
    }
    const bindings = await lockInstallationBindings(tx, current.id);
    if (current.disabledAt === null) {
      const [disabled] = await tx
        .update(accountIntegrations)
        .set({
          disabledAt: now,
          disabledReason: "disconnected",
          lifecycleRevision: sql`${accountIntegrations.lifecycleRevision} + 1`,
          accessRevision: sql`${accountIntegrations.accessRevision} + 1`,
          teardownPendingAt: now,
          teardownNextAttemptAt: mergeDueDemandForColumn(
            accountIntegrations.teardownNextAttemptAt,
            sql`${now}::timestamptz`,
          ),
          updatedAt: now,
        })
        .where(
          and(
            eq(accountIntegrations.id, current.id),
            eq(accountIntegrations.lifecycleRevision, fence.lifecycleRevision),
            eq(accountIntegrations.accessRevision, fence.accessRevision),
          ),
        )
        .returning({ id: accountIntegrations.id });
      if (!disabled) return null;
      await tx
        .update(slackInstallationSecrets)
        .set({ healthCheckedAt: now, healthError: "integration_disabled", updatedAt: now })
        .where(eq(slackInstallationSecrets.accountIntegrationId, current.id));
      await requestCanvasSyncForAccountIntegration(tx, current.id);
      if (bindings.length > 0) {
        await tx
          .update(projectIntegrations)
          .set({
            disabledAt: sql`coalesce(${projectIntegrations.disabledAt}, ${now})`,
            disabledReason: sql`coalesce(${projectIntegrations.disabledReason}, 'disconnected')`,
            bindingRevision: sql`${projectIntegrations.bindingRevision} + 1`,
            teardownPendingAt: sql`coalesce(${projectIntegrations.teardownPendingAt}, ${now})`,
            teardownNextAttemptAt: mergeDueDemandForColumn(
              projectIntegrations.teardownNextAttemptAt,
              sql`${now}::timestamptz`,
            ),
            updatedAt: now,
          })
          .where(
            inArray(
              projectIntegrations.id,
              bindings.map((binding) => binding.id),
            ),
          );
      }
    }
    await requestInstallationChannelRebind(tx, current.id, { disableAccess: true });
    return { accountIntegrationId: current.id, retryRequired: true };
  });
}

export interface SlackRosterBindingAuthority {
  bindingId: string;
  bindingRevision: number;
  projectId: string;
}

async function lockSlackRosterAuthorities(
  tx: IntegrationTx,
  fence: SlackInstallationFence,
  bindings: readonly SlackRosterBindingAuthority[],
  lease?: SlackHousekeepingLease,
): Promise<Set<string> | null> {
  const current = await lockSlackAccountIntegration(tx, fence.accountIntegrationId);
  await lease?.assert(tx);
  if (
    !current ||
    current.accountId !== fence.accountId ||
    current.lifecycleRevision !== fence.lifecycleRevision ||
    current.accessRevision !== fence.accessRevision ||
    current.disabledAt !== null ||
    current.healthCheckedAt === null ||
    current.healthError !== null
  )
    return null;
  const ids = bindings.map((binding) => binding.bindingId).sort();
  if (ids.length === 0) return new Set();
  const bindingRows = await tx
    .select({ id: projectIntegrations.id, revision: projectIntegrations.bindingRevision })
    .from(projectIntegrations)
    .where(
      and(
        eq(projectIntegrations.accountIntegrationId, current.id),
        inArray(projectIntegrations.id, ids),
        isNull(projectIntegrations.disabledAt),
      ),
    )
    .orderBy(asc(projectIntegrations.id))
    .for("no key update");
  const expected = new Map(bindings.map((binding) => [binding.bindingId, binding]));
  if (
    bindingRows.length !== bindings.length ||
    bindingRows.some((row) => row.revision !== expected.get(row.id)?.bindingRevision)
  )
    return null;
  const settingRows = await tx
    .select({ id: slackProjectBindingSettings.projectIntegrationId })
    .from(slackProjectBindingSettings)
    .where(inArray(slackProjectBindingSettings.projectIntegrationId, ids))
    .orderBy(asc(slackProjectBindingSettings.projectIntegrationId))
    .for("update");
  if (settingRows.length !== bindings.length) return null;
  const projectIds = [...new Set(bindings.map((binding) => binding.projectId))].sort();
  const projectRows = await tx
    .select({ id: projects.id })
    .from(projects)
    .where(and(eq(projects.accountId, current.accountId), inArray(projects.id, projectIds)))
    .orderBy(asc(projects.id))
    .for("share");
  if (projectRows.length !== projectIds.length) return null;
  if (current.accessMode === "selected_projects") {
    const grants = await tx
      .select({ projectId: accountIntegrationProjects.projectId })
      .from(accountIntegrationProjects)
      .where(
        and(
          eq(accountIntegrationProjects.accountIntegrationId, current.id),
          inArray(accountIntegrationProjects.projectId, projectIds),
        ),
      );
    if (new Set(grants.map((grant) => grant.projectId)).size !== projectIds.length) return null;
  }
  return new Set(ids);
}

export async function claimSlackRosterBindings(
  db: AppDb,
  fence: SlackInstallationFence,
  bindings: readonly SlackRosterBindingAuthority[],
  claimedAt: Date,
  staleBefore: Date,
  lease?: SlackHousekeepingLease,
): Promise<Set<string>> {
  return db.transaction(async (tx) => {
    const locked = await lockSlackRosterAuthorities(tx, fence, bindings, lease);
    if (!locked || locked.size === 0) return new Set();
    const rows = await tx
      .update(slackProjectBindingSettings)
      .set({ rosterScanState: "running", rosterScanStartedAt: claimedAt, updatedAt: claimedAt })
      .where(
        and(
          inArray(slackProjectBindingSettings.projectIntegrationId, [...locked]),
          or(
            inArray(slackProjectBindingSettings.rosterScanState, ["pending", "error"]),
            and(
              eq(slackProjectBindingSettings.rosterScanState, "running"),
              or(
                isNull(slackProjectBindingSettings.rosterScanStartedAt),
                lte(slackProjectBindingSettings.rosterScanStartedAt, staleBefore),
              ),
            ),
          ),
        ),
      )
      .returning({ id: slackProjectBindingSettings.projectIntegrationId });
    return new Set(rows.map((row) => row.id));
  });
}

export async function heartbeatSlackRosterBindings(
  db: AppDb,
  fence: SlackInstallationFence,
  bindings: readonly SlackRosterBindingAuthority[],
  heldSince: Date,
  beatAt: Date,
  lease?: SlackHousekeepingLease,
): Promise<Set<string>> {
  return db.transaction(async (tx) => {
    const locked = await lockSlackRosterAuthorities(tx, fence, bindings, lease);
    if (!locked || locked.size === 0) return new Set();
    const rows = await tx
      .update(slackProjectBindingSettings)
      .set({ rosterScanStartedAt: beatAt, updatedAt: beatAt })
      .where(
        and(
          inArray(slackProjectBindingSettings.projectIntegrationId, [...locked]),
          eq(slackProjectBindingSettings.rosterScanState, "running"),
          eq(slackProjectBindingSettings.rosterScanStartedAt, heldSince),
        ),
      )
      .returning({ id: slackProjectBindingSettings.projectIntegrationId });
    return new Set(rows.map((row) => row.id));
  });
}

export async function completeSlackRosterBindings(
  db: AppDb,
  fence: SlackInstallationFence,
  bindings: readonly SlackRosterBindingAuthority[],
  heldSince: Date,
  value: Readonly<{
    completedAt: Date;
    truncated: boolean;
    results: readonly {
      bindingId: string;
      warnings: readonly SlackRosterWarning[];
      overflow: number;
    }[];
  }>,
  lease?: SlackHousekeepingLease,
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const locked = await lockSlackRosterAuthorities(tx, fence, bindings, lease);
    if (!locked || locked.size !== bindings.length) return false;
    const rows = await tx
      .update(slackProjectBindingSettings)
      .set({
        rosterScanState: "done",
        rosterScanCompletedAt: value.completedAt,
        rosterScanError: null,
        rosterScanTruncated: value.truncated,
        rosterWarnings: sql`CASE ${slackProjectBindingSettings.projectIntegrationId} ${sql.join(
          value.results.map(
            (row) => sql`WHEN ${row.bindingId} THEN ${JSON.stringify(row.warnings)}::jsonb`,
          ),
          sql` `,
        )} END`,
        rosterWarningsOverflow: sql`CASE ${slackProjectBindingSettings.projectIntegrationId} ${sql.join(
          value.results.map((row) => sql`WHEN ${row.bindingId} THEN ${row.overflow}::integer`),
          sql` `,
        )} END`,
        updatedAt: value.completedAt,
      })
      .where(
        and(
          inArray(slackProjectBindingSettings.projectIntegrationId, [...locked]),
          eq(slackProjectBindingSettings.rosterScanState, "running"),
          eq(slackProjectBindingSettings.rosterScanStartedAt, heldSince),
        ),
      )
      .returning({ id: slackProjectBindingSettings.projectIntegrationId });
    return rows.length === bindings.length;
  });
}

export async function failSlackRosterBindings(
  db: AppDb,
  fence: SlackInstallationFence,
  bindings: readonly SlackRosterBindingAuthority[],
  heldSince: Date,
  failedAt: Date,
  code: string,
  lease?: SlackHousekeepingLease,
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const locked = await lockSlackRosterAuthorities(tx, fence, bindings, lease);
    if (!locked || locked.size === 0) return false;
    const rows = await tx
      .update(slackProjectBindingSettings)
      .set({
        rosterScanState: "error",
        rosterScanCompletedAt: failedAt,
        rosterScanError: code,
        updatedAt: failedAt,
      })
      .where(
        and(
          inArray(slackProjectBindingSettings.projectIntegrationId, [...locked]),
          eq(slackProjectBindingSettings.rosterScanState, "running"),
          eq(slackProjectBindingSettings.rosterScanStartedAt, heldSince),
        ),
      )
      .returning({ id: slackProjectBindingSettings.projectIntegrationId });
    return rows.length > 0;
  });
}

export async function rearmSlackRosterBindings(
  db: DbReader,
  fence: SlackInstallationFence,
  bindings: readonly SlackRosterBindingAuthority[],
  force = false,
): Promise<boolean> {
  const rearm = async (tx: IntegrationTx): Promise<boolean> => {
    const locked = await lockSlackRosterAuthorities(tx, fence, bindings);
    if (!locked || locked.size === 0) return false;
    const rows = await tx
      .update(slackProjectBindingSettings)
      .set({
        rosterScanState: "pending",
        rosterScanStartedAt: null,
        rosterScanCompletedAt: null,
        rosterScanError: null,
        rosterScanTruncated: false,
        rosterWarnings: [],
        rosterWarningsOverflow: 0,
        updatedAt: new Date(),
      })
      .where(
        and(
          inArray(slackProjectBindingSettings.projectIntegrationId, [...locked]),
          force ? undefined : ne(slackProjectBindingSettings.rosterScanState, "pending"),
        ),
      )
      .returning({ id: slackProjectBindingSettings.projectIntegrationId });
    if (rows.length > 0) await armRosterScan(tx, [fence.accountIntegrationId]);
    return rows.length > 0;
  };
  return "$client" in db ? db.transaction(rearm) : rearm(db);
}

/**
 * Run a small provider-owned installation mutation under the installation lock.
 * Callers receive no secret row and can only change the columns named here.
 */
export async function recordSlackInboundTelemetry(
  db: AppDb,
  fence: SlackInstallationFence,
  observation: Readonly<{
    at: Date;
    eventType: string;
    channelId: string | null;
  }>,
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const current = await lockSlackAccountIntegration(tx, fence.accountIntegrationId);
    if (
      !current ||
      current.accountId !== fence.accountId ||
      current.lifecycleRevision !== fence.lifecycleRevision ||
      current.accessRevision !== fence.accessRevision ||
      current.disabledAt !== null ||
      current.healthCheckedAt === null ||
      current.healthError !== null
    ) {
      return false;
    }
    const rows = await tx
      .update(slackInstallationSecrets)
      .set({
        lastInboundEventAt: observation.at,
        lastInboundEventType: observation.eventType,
        lastInboundEventChannelId: observation.channelId,
      })
      .where(
        and(
          eq(slackInstallationSecrets.accountIntegrationId, current.id),
          or(
            isNull(slackInstallationSecrets.lastInboundEventAt),
            lt(slackInstallationSecrets.lastInboundEventAt, observation.at),
          ),
        ),
      )
      .returning({ id: slackInstallationSecrets.accountIntegrationId });
    return rows.length > 0;
  });
}

export async function recordSlackRateLimit(
  db: AppDb,
  fence: SlackInstallationFence,
  value: Readonly<{ at: Date; minute: number | null }>,
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const current = await lockSlackAccountIntegration(tx, fence.accountIntegrationId);
    if (
      !current ||
      current.accountId !== fence.accountId ||
      current.lifecycleRevision !== fence.lifecycleRevision ||
      current.accessRevision !== fence.accessRevision ||
      current.disabledAt !== null ||
      current.healthCheckedAt === null ||
      current.healthError !== null
    )
      return false;
    const rows = await tx
      .update(slackInstallationSecrets)
      .set({ rateLimitedAt: value.at, rateLimitedMinute: value.minute, updatedAt: value.at })
      .where(eq(slackInstallationSecrets.accountIntegrationId, current.id))
      .returning({ id: slackInstallationSecrets.accountIntegrationId });
    return rows.length > 0;
  });
}

export async function recordSlackAppId(
  db: AppDb,
  fence: SlackInstallationFence,
  appId: string,
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const current = await lockSlackAccountIntegration(tx, fence.accountIntegrationId);
    if (
      !current ||
      current.accountId !== fence.accountId ||
      current.lifecycleRevision !== fence.lifecycleRevision ||
      current.disabledAt !== null ||
      current.accessRevision !== fence.accessRevision ||
      current.healthCheckedAt === null ||
      current.healthError !== null
    )
      return false;
    if (current.appId !== null) return current.appId === appId;
    const rows = await tx
      .update(slackInstallationSecrets)
      .set({ appId, updatedAt: new Date() })
      .where(
        and(
          eq(slackInstallationSecrets.accountIntegrationId, current.id),
          isNull(slackInstallationSecrets.appId),
        ),
      )
      .returning({ id: slackInstallationSecrets.accountIntegrationId });
    return rows.length > 0;
  });
}

/** @public Persist authenticated bot identity only while its installation fence is current. */
export async function recordSlackBotId(
  db: AppDb,
  fence: SlackInstallationFence,
  botId: string,
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const current = await lockSlackAccountIntegration(tx, fence.accountIntegrationId);
    if (
      !current ||
      current.accountId !== fence.accountId ||
      current.lifecycleRevision !== fence.lifecycleRevision ||
      current.disabledAt !== null ||
      current.accessRevision !== fence.accessRevision ||
      current.healthCheckedAt === null ||
      current.healthError !== null
    )
      return false;
    if (current.botId !== null) return current.botId === botId;
    const rows = await tx
      .update(slackInstallationSecrets)
      .set({ botId, updatedAt: new Date() })
      .where(
        and(
          eq(slackInstallationSecrets.accountIntegrationId, current.id),
          isNull(slackInstallationSecrets.botId),
        ),
      )
      .returning({ id: slackInstallationSecrets.accountIntegrationId });
    return rows.length > 0;
  });
}

export interface SlackAdapterInstallationWrite {
  externalWorkspaceId: string;
  externalWorkspaceName?: string | null;
  botToken: string;
  signingSecret: string;
  botUserId: string;
  appId?: string | null;
  selfServeClaimEnabled: boolean;
  defaultProjectId?: string | null;
  rateLimitedAt?: Date | null;
  rateLimitedMinute?: number | null;
  lastInboundEventAt?: Date | null;
  lastInboundEventType?: string | null;
  lastInboundEventChannelId?: string | null;
  healthCheckedAt?: Date | null;
  healthError?: string | null;
}

export type SlackProjectSettingsWrite = Omit<
  SlackSettingsInsert,
  "projectIntegrationId" | "projectId" | "createdAt" | "updatedAt"
>;

/** Slack-adapter-only write. Raw bot and signing secrets never cross the shared service. */
export async function writeSlackAdapterInstallationSecrets(
  tx: IntegrationTx,
  context: ProviderBindingContext,
  values: SlackAdapterInstallationWrite,
  timestamps: ProviderStorageTimestamps = context.integration,
): Promise<void> {
  await assertAccountNotDeletingAuthorityHeld(tx, context.integration.accountId);
  try {
    const locked = await lockProviderSystemBindingContext(
      tx,
      {
        accountIntegrationId: context.integration.id,
        bindingId: context.binding.id,
        projectId: context.project.id,
        provider: "slack",
        lifecycleRevision: context.integration.lifecycleRevision,
        accessRevision: context.integration.accessRevision,
        bindingRevision: context.binding.bindingRevision,
      },
      { aggregateLock: "no key update" },
    );
    if (
      !locked?.integration.externalWorkspaceId ||
      locked.integration.externalWorkspaceId !== context.integration.externalWorkspaceId ||
      values.externalWorkspaceId !== locked.integration.externalWorkspaceId
    ) {
      throw new ProviderStorageError("provider_context_stale");
    }
    if (values.defaultProjectId) {
      const [defaultProject] = await tx
        .select({ id: projects.id })
        .from(projects)
        .where(
          and(
            eq(projects.id, values.defaultProjectId),
            eq(projects.accountId, locked.integration.accountId),
          ),
        )
        .limit(1)
        .for("share");
      if (!defaultProject) throw new ProviderStorageError("provider_context_stale");
    }
    const encryptedValues = {
      ...values,
      ...encryptSlackInstallationSecrets(
        locked.integration.id,
        values.botToken,
        values.signingSecret,
      ),
    };
    await tx
      .insert(slackInstallationSecrets)
      .values({
        ...encryptedValues,
        accountIntegrationId: locked.integration.id,
        accountId: locked.integration.accountId,
        provider: "slack",
        createdAt: timestamps.createdAt,
        updatedAt: timestamps.updatedAt,
      })
      .onConflictDoUpdate({
        target: slackInstallationSecrets.accountIntegrationId,
        set: {
          ...encryptedValues,
          accountId: locked.integration.accountId,
          provider: "slack",
          createdAt: timestamps.createdAt,
          updatedAt: timestamps.updatedAt,
        },
      });
  } catch (error) {
    if (error instanceof ProviderStorageError) throw error;
    throw new ProviderStorageError("provider_storage_write_failed");
  }
}

export async function writeSlackProjectBindingSettings(
  tx: IntegrationTx,
  context: ProviderBindingContext,
  values: SlackProjectSettingsWrite,
  timestamps: ProviderStorageTimestamps = context.binding,
): Promise<void> {
  await assertAccountNotDeletingAuthorityHeld(tx, context.integration.accountId);
  requireSlackContext(context);
  try {
    const locked = await lockProviderSystemBindingContext(
      tx,
      {
        accountIntegrationId: context.integration.id,
        bindingId: context.binding.id,
        projectId: context.project.id,
        provider: "slack",
        lifecycleRevision: context.integration.lifecycleRevision,
        accessRevision: context.integration.accessRevision,
        bindingRevision: context.binding.bindingRevision,
      },
      { aggregateLock: "no key update" },
    );
    if (
      !locked ||
      locked.integration.externalWorkspaceId !== context.integration.externalWorkspaceId
    ) {
      throw new ProviderStorageError("provider_context_stale");
    }
    await tx
      .insert(slackProjectBindingSettings)
      .values({
        ...values,
        projectIntegrationId: locked.binding.id,
        projectId: locked.project.id,
        createdAt: timestamps.createdAt,
        updatedAt: timestamps.updatedAt,
      })
      .onConflictDoUpdate({
        target: slackProjectBindingSettings.projectIntegrationId,
        set: {
          ...values,
          projectId: locked.project.id,
          createdAt: timestamps.createdAt,
          updatedAt: timestamps.updatedAt,
        },
      });
    if (values.rosterScanState === "pending") await armRosterScan(tx, [locked.integration.id]);
  } catch (error) {
    if (error instanceof ProviderStorageError) throw error;
    throw new ProviderStorageError("provider_storage_write_failed");
  }
}

function requireSlackContext(context: ProviderBindingContext): void {
  if (context.integration.provider !== "slack") {
    throw new ProviderStorageError("provider_context_stale");
  }
}

export interface SlackInstallationSummary {
  accountIntegrationId: string;
  externalWorkspaceId: string;
  externalWorkspaceName: string | null;
  botUserId: string;
  appId: string | null;
  selfServeClaimEnabled: boolean;
  defaultProjectId: string | null;
  rateLimitedAt: Date | null;
  rateLimitedMinute: number | null;
  lastInboundEventAt: Date | null;
  lastInboundEventType: string | null;
  lastInboundEventChannelId: string | null;
}

/** Redacted public-settings projection. Secret columns never enter the router. */
export async function listSlackProjectBindingProjections(db: DbReader, projectId: string) {
  return db
    .select({
      integrationId: projectIntegrations.id,
      accountIntegrationId: accountIntegrations.id,
      externalWorkspaceId: slackInstallationSecrets.externalWorkspaceId,
      externalWorkspaceName: slackInstallationSecrets.externalWorkspaceName,
      runtimeId: projectIntegrations.runtimeId,
      runtimeName: runtimes.name,
      workflowId: projectIntegrations.workflowId,
      workflowName: workflows.name,
      disabledAt:
        sql<Date | null>`coalesce(${accountIntegrations.disabledAt}, ${projectIntegrations.disabledAt})`.mapWith(
          projectIntegrations.disabledAt,
        ),
      disabledReason: sql<
        string | null
      >`coalesce(${accountIntegrations.disabledReason}::text, ${projectIntegrations.disabledReason}::text)`,
      lifecycleRevision: accountIntegrations.lifecycleRevision,
      teardownPendingAt: projectIntegrations.teardownPendingAt,
      teardownLastAttemptAt: projectIntegrations.teardownLastAttemptAt,
      healthCheckedAt: slackInstallationSecrets.healthCheckedAt,
      healthError: slackInstallationSecrets.healthError,
      lastInboundEventAt: slackInstallationSecrets.lastInboundEventAt,
      lastInboundEventType: slackInstallationSecrets.lastInboundEventType,
      lastInboundEventChannelId: slackInstallationSecrets.lastInboundEventChannelId,
      rateLimitedAt: slackInstallationSecrets.rateLimitedAt,
      rateLimitedMinute: slackInstallationSecrets.rateLimitedMinute,
      taskNotificationsEnabled: slackProjectBindingSettings.taskNotificationsEnabled,
      rosterScanState: slackProjectBindingSettings.rosterScanState,
      rosterScanStartedAt: slackProjectBindingSettings.rosterScanStartedAt,
      rosterScanCompletedAt: slackProjectBindingSettings.rosterScanCompletedAt,
      rosterScanError: slackProjectBindingSettings.rosterScanError,
      rosterScanTruncated: slackProjectBindingSettings.rosterScanTruncated,
      rosterWarnings: slackProjectBindingSettings.rosterWarnings,
      rosterWarningsOverflow: slackProjectBindingSettings.rosterWarningsOverflow,
      selfServeClaimEnabled: slackInstallationSecrets.selfServeClaimEnabled,
      createdAt: slackProjectBindingSettings.createdAt,
      updatedAt: slackProjectBindingSettings.updatedAt,
    })
    .from(projectIntegrations)
    .innerJoin(
      accountIntegrations,
      eq(accountIntegrations.id, projectIntegrations.accountIntegrationId),
    )
    .innerJoin(
      slackInstallationSecrets,
      eq(slackInstallationSecrets.accountIntegrationId, accountIntegrations.id),
    )
    .innerJoin(
      slackProjectBindingSettings,
      eq(slackProjectBindingSettings.projectIntegrationId, projectIntegrations.id),
    )
    .leftJoin(runtimes, eq(runtimes.id, projectIntegrations.runtimeId))
    .innerJoin(workflows, eq(workflows.id, projectIntegrations.workflowId))
    .where(eq(projectIntegrations.projectId, projectId))
    .orderBy(asc(projectIntegrations.createdAt), asc(projectIntegrations.id));
}

type RedactedIntegrationStatus =
  | "connected"
  | "suspended"
  | "sync_failed"
  | "unchecked"
  | "credentials_invalid"
  | "oauth_disconnected"
  | "uninstalled"
  | "tokens_revoked"
  | "disconnected"
  | "token_expired";

const redactedIntegrationSelection = {
  id: accountIntegrations.id,
  accountId: accountIntegrations.accountId,
  provider: accountIntegrations.provider,
  displayName: accountIntegrations.displayName,
  config: accountIntegrations.config,
  externalId: accountIntegrations.externalId,
  coverage: accountIntegrations.coverage,
  accessMode: accountIntegrations.accessMode,
  accessRevision: accountIntegrations.accessRevision,
  lifecycleRevision: accountIntegrations.lifecycleRevision,
  externalWorkspaceId: slackInstallationSecrets.externalWorkspaceId,
  externalWorkspaceName: slackInstallationSecrets.externalWorkspaceName,
  botUserId: slackInstallationSecrets.botUserId,
  alias: accountIntegrations.alias,
  url: accountIntegrations.url,
  transport: accountIntegrations.mcpTransport,
  command: accountIntegrations.mcpStdioCommand,
  package: accountIntegrations.mcpStdioPackage,
  args: accountIntegrations.mcpStdioArgs,
  authType: accountIntegrations.authType,
  oauthClientId: accountIntegrations.oauthClientId,
  oauthScopes: accountIntegrations.oauthScopes,
  disabledAt: accountIntegrations.disabledAt,
  disabledReason: accountIntegrations.disabledReason,
  defaultProjectId: slackInstallationSecrets.defaultProjectId,
  selfServeClaimEnabled: slackInstallationSecrets.selfServeClaimEnabled,
  healthCheckedAt:
    sql<Date | null>`CASE WHEN ${accountIntegrations.provider} = 'slack' THEN ${slackInstallationSecrets.healthCheckedAt} ELSE ${accountIntegrations.healthCheckedAt} END`.mapWith(
      accountIntegrations.healthCheckedAt,
    ),
  healthError: sql<
    string | null
  >`CASE WHEN ${accountIntegrations.provider} = 'slack' THEN ${slackInstallationSecrets.healthError} ELSE ${accountIntegrations.healthError} END`,
  status: sql<RedactedIntegrationStatus>`CASE
    WHEN ${accountIntegrations.disabledReason} = 'uninstalled' THEN 'uninstalled'
    WHEN ${accountIntegrations.disabledReason} = 'revoked' THEN 'tokens_revoked'
    WHEN ${accountIntegrations.disabledReason} = 'disconnected' THEN 'disconnected'
    WHEN ${accountIntegrations.provider} = 'github_app' AND ${accountIntegrations.healthError} = ${GITHUB_APP_SYNC_FAILED} THEN 'sync_failed'
    WHEN ${accountIntegrations.provider} = 'github_app' AND ${accountIntegrations.config}->>'suspendedAt' IS NOT NULL THEN 'suspended'
    WHEN ${accountIntegrations.provider} = 'gitlab_bot' AND (${accountIntegrations.healthError} = ${GITLAB_BOT_TOKEN_INVALID}
      OR (${accountIntegrations.config}->>'tokenExpiresAt')::date <= current_date) THEN 'token_expired'
    WHEN ${accountIntegrations.provider} = 'slack' AND ${slackInstallationSecrets.healthError} IS NOT NULL THEN 'credentials_invalid'
    WHEN ${accountIntegrations.provider} = 'mcp' AND ${accountIntegrations.healthError} IS NOT NULL THEN 'credentials_invalid'
    WHEN ${accountIntegrations.provider} = 'mcp' AND ${accountIntegrations.authType} = 'oauth' AND ${integrationOauthTokens.needsReauthAt} IS NOT NULL THEN 'oauth_disconnected'
    WHEN ${accountIntegrations.provider} = 'mcp' AND ${accountIntegrations.authType} = 'oauth' AND NOT ${secretExistsSql("account", sql.raw('"account_integrations"."id"'), SECRET_NAMES.mcpOauthAccessToken)} THEN 'oauth_disconnected'
    WHEN ${accountIntegrations.provider} = 'slack' AND ${slackInstallationSecrets.healthCheckedAt} IS NULL THEN 'unchecked'
    WHEN ${accountIntegrations.provider} = 'mcp' AND ${accountIntegrations.healthCheckedAt} IS NULL THEN 'unchecked'
    ELSE 'connected'
  END`,
  rateLimitedAt: slackInstallationSecrets.rateLimitedAt,
  rateLimitedMinute: slackInstallationSecrets.rateLimitedMinute,
  lastInboundEventAt: slackInstallationSecrets.lastInboundEventAt,
  lastInboundEventType: slackInstallationSecrets.lastInboundEventType,
  lastInboundEventChannelId: slackInstallationSecrets.lastInboundEventChannelId,
  hasBotToken: sql<boolean>`${slackInstallationSecrets.botToken} IS NOT NULL`,
  hasSigningSecret: sql<boolean>`${slackInstallationSecrets.signingSecret} IS NOT NULL`,
  hasBearerToken: secretExistsSql(
    "account",
    sql.raw('"account_integrations"."id"'),
    SECRET_NAMES.mcpBearerToken,
  ),
  hasOauthConnection: secretExistsSql(
    "account",
    sql.raw('"account_integrations"."id"'),
    SECRET_NAMES.mcpOauthAccessToken,
  ),
  hasRefreshToken: secretExistsSql(
    "account",
    sql.raw('"account_integrations"."id"'),
    SECRET_NAMES.mcpOauthRefreshToken,
  ),
  tokenExpiresAt: integrationOauthTokens.expiresAt,
  gitlabBotTokenLast4: sql<
    string | null
  >`CASE WHEN ${accountIntegrations.provider} = 'gitlab_bot' THEN (
    SELECT ${secrets.last4} FROM ${secrets}
    WHERE ${secrets.scope} = 'account' AND ${secrets.scopeId} = ${accountIntegrations.id}
      AND ${secrets.name} = ${SECRET_NAMES.gitlabBotToken}) END`,
  createdAt:
    sql<Date>`CASE WHEN ${accountIntegrations.provider} = 'slack' THEN ${slackInstallationSecrets.createdAt} ELSE ${accountIntegrations.createdAt} END`.mapWith(
      accountIntegrations.createdAt,
    ),
  updatedAt:
    sql<Date>`CASE WHEN ${accountIntegrations.provider} = 'slack' THEN ${slackInstallationSecrets.updatedAt} ELSE ${accountIntegrations.updatedAt} END`.mapWith(
      accountIntegrations.updatedAt,
    ),
};

function joinRedactedIntegrationStorage(db: DbReader) {
  return db
    .select(redactedIntegrationSelection)
    .from(accountIntegrations)
    .leftJoin(
      slackInstallationSecrets,
      eq(slackInstallationSecrets.accountIntegrationId, accountIntegrations.id),
    )
    .leftJoin(
      integrationOauthTokens,
      and(
        eq(integrationOauthTokens.accountId, accountIntegrations.accountId),
        eq(integrationOauthTokens.accountIntegrationId, accountIntegrations.id),
        eq(integrationOauthTokens.provider, "mcp"),
        eq(accountIntegrations.provider, "mcp"),
      ),
    );
}

type RedactedIntegrationRow = Awaited<ReturnType<typeof joinRedactedIntegrationStorage>>[number];

function redactIntegrationRow(row: RedactedIntegrationRow, boundByNames: Map<string, string>) {
  const { config, externalId, coverage, provider, gitlabBotTokenLast4, ...publicRow } = row;
  if (provider === "git_pat") throw new Error("Unsupported integration provider");
  const gitlabBot =
    provider === "gitlab_bot"
      ? gitlabBotPublicFields({ config, tokenLast4: gitlabBotTokenLast4 })
      : null;
  const fields =
    provider === "github_app" ? githubAppPublicFields({ config, externalId, coverage }) : null;
  const githubApp: (GithubAppPublicFields & { boundBy: string | null }) | null = fields
    ? {
        ...fields,
        boundBy: fields.boundByUserId ? (boundByNames.get(fields.boundByUserId) ?? null) : null,
      }
    : null;
  if (provider === "gitlab_instance") {
    return {
      ...publicRow,
      provider,
      ...gitlabInstancePublicFields({ id: row.id, config, externalId }),
      readOnly: false as boolean,
      signInOnly: true as const,
      githubApp: null,
      gitlabBot: null,
    };
  }
  return {
    ...publicRow,
    provider,
    host: null,
    applicationId: null,
    secretLast4: null,
    health: null,
    readOnly: false as boolean,
    signInOnly: false as const,
    githubApp,
    gitlabBot,
  };
}

/** Binder display names for the github_app rows among `rows`. */
async function boundByNamesFor(db: DbReader, rows: readonly RedactedIntegrationRow[]) {
  return loadBoundByNames(
    db,
    rows.map((row) =>
      row.provider === "github_app"
        ? (githubAppPublicFields({ ...row, coverage: null })?.boundByUserId ?? null)
        : null,
    ),
  );
}

export async function listRedactedAccountIntegrationProjections(db: DbReader, accountId: string) {
  const rows = await joinRedactedIntegrationStorage(db)
    .where(and(visibleIntegrationProvider(), eq(accountIntegrations.accountId, accountId)))
    .orderBy(asc(accountIntegrations.createdAt), asc(accountIntegrations.id));
  const counts = await db
    .select({
      accountIntegrationId: accountIntegrationProjects.accountIntegrationId,
      count: count(),
    })
    .from(accountIntegrationProjects)
    .where(eq(accountIntegrationProjects.accountId, accountId))
    .groupBy(accountIntegrationProjects.accountIntegrationId);
  const countById = new Map(counts.map((row) => [row.accountIntegrationId, row.count]));
  const projections = await listProjectionsByScopeIds(
    db,
    "account",
    rows.filter((row) => row.provider === "mcp").map((row) => row.id),
  );
  const boundByNames = await boundByNamesFor(db, rows);
  return rows.map((row) => ({
    ...redactIntegrationRow(row, boundByNames),
    ...mcpSecretProjection(projections.get(row.id) ?? []),
    selectedProjectCount: countById.get(row.id) ?? 0,
  }));
}

export async function getRedactedAccountIntegrationProjection(
  db: DbReader,
  accountIntegrationId: string,
) {
  const [row] = await joinRedactedIntegrationStorage(db)
    .where(and(visibleIntegrationProvider(), eq(accountIntegrations.id, accountIntegrationId)))
    .limit(1);
  if (!row) return null;
  return {
    ...redactIntegrationRow(row, await boundByNamesFor(db, [row])),
    ...mcpSecretProjection(
      row.provider === "mcp" ? await listProjection(db, "account", row.id) : [],
    ),
    githubAppCoverage:
      row.provider === "github_app" ? githubAppCoverageEntries(row.coverage) : null,
  };
}

/** Operator-managed OAuth configuration has no account integration row. */
export function syntheticGitlabComIntegrationProjection(
  accountId: string,
): Extract<
  Awaited<ReturnType<typeof listRedactedAccountIntegrationProjections>>[number],
  { provider: "gitlab_instance" }
> | null {
  const credentials = readGitlabComOAuthCredentials();
  if (!credentials) return null;
  return {
    id: "gitlab.com",
    accountId,
    provider: "gitlab_instance",
    displayName: "gitlab.com",
    host: "gitlab.com",
    applicationId: credentials.clientId,
    secretLast4: null,
    health: "configured",
    readOnly: true,
    signInOnly: true,
    githubApp: null,
    gitlabBot: null,
    accessMode: "all_projects",
    accessRevision: 0,
    lifecycleRevision: 0,
    externalWorkspaceId: null,
    externalWorkspaceName: null,
    botUserId: null,
    alias: null,
    url: null,
    transport: null,
    command: null,
    package: null,
    args: null,
    authType: null,
    oauthClientId: null,
    oauthScopes: null,
    disabledAt: null,
    disabledReason: null,
    defaultProjectId: null,
    selfServeClaimEnabled: null,
    healthCheckedAt: null,
    healthError: null,
    status: "connected",
    rateLimitedAt: null,
    rateLimitedMinute: null,
    lastInboundEventAt: null,
    lastInboundEventType: null,
    lastInboundEventChannelId: null,
    hasBotToken: false,
    hasSigningSecret: false,
    hasBearerToken: false,
    bearerToken: null,
    staticHeaders: [],
    env: [],
    hasOauthConnection: false,
    hasRefreshToken: false,
    tokenExpiresAt: null,
    selectedProjectCount: 0,
    createdAt: new Date(0),
    updatedAt: new Date(0),
  };
}

export async function listAccountIntegrationGrantProjectIds(
  db: DbReader,
  accountIntegrationId: string,
): Promise<string[]> {
  const rows = await db
    .select({ projectId: accountIntegrationProjects.projectId })
    .from(accountIntegrationProjects)
    .where(eq(accountIntegrationProjects.accountIntegrationId, accountIntegrationId))
    .orderBy(asc(accountIntegrationProjects.projectId));
  return rows.map((row) => row.projectId);
}

export type SlackBindingStatusProjection =
  | "enabled"
  | "access_revoked"
  | "project_deleted"
  | "disconnected"
  | "uninstalled"
  | "tokens_revoked";

export async function listSlackAccountBindingProjections(
  db: DbReader,
  accountIntegrationId: string,
) {
  return db
    .select({
      id: projectIntegrations.id,
      projectId: projectIntegrations.projectId,
      projectSlug: projects.slug,
      projectDisplayName: projects.slug,
      runtimeId: projectIntegrations.runtimeId,
      runtimeName: runtimes.name,
      workflowId: projectIntegrations.workflowId,
      workflowName: workflows.name,
      taskNotificationsEnabled: slackProjectBindingSettings.taskNotificationsEnabled,
      bindingRevision: projectIntegrations.bindingRevision,
      disabledAt: projectIntegrations.disabledAt,
      disabledReason: projectIntegrations.disabledReason,
      status: sql<SlackBindingStatusProjection>`CASE
        WHEN ${projectIntegrations.disabledReason} = 'access_revoked' THEN 'access_revoked'
        WHEN ${projectIntegrations.disabledReason} = 'project_deleted' THEN 'project_deleted'
        WHEN ${projectIntegrations.disabledReason} = 'disconnected' THEN 'disconnected'
        WHEN ${projectIntegrations.disabledReason} = 'uninstalled' THEN 'uninstalled'
        WHEN ${projectIntegrations.disabledReason} = 'revoked' THEN 'tokens_revoked'
        ELSE 'enabled'
      END`,
      rosterScanState: slackProjectBindingSettings.rosterScanState,
      rosterScanCompletedAt: slackProjectBindingSettings.rosterScanCompletedAt,
      rosterScanError: slackProjectBindingSettings.rosterScanError,
      rosterScanTruncated: slackProjectBindingSettings.rosterScanTruncated,
      rosterWarnings: slackProjectBindingSettings.rosterWarnings,
      rosterWarningsOverflow: slackProjectBindingSettings.rosterWarningsOverflow,
      createdAt: slackProjectBindingSettings.createdAt,
      updatedAt: slackProjectBindingSettings.updatedAt,
    })
    .from(projectIntegrations)
    .innerJoin(
      slackProjectBindingSettings,
      eq(slackProjectBindingSettings.projectIntegrationId, projectIntegrations.id),
    )
    .innerJoin(projects, eq(projects.id, projectIntegrations.projectId))
    .leftJoin(runtimes, eq(runtimes.id, projectIntegrations.runtimeId))
    .innerJoin(workflows, eq(workflows.id, projectIntegrations.workflowId))
    .where(eq(projectIntegrations.accountIntegrationId, accountIntegrationId))
    .orderBy(asc(projects.slug), asc(projectIntegrations.id));
}

export async function listRedactedProjectIntegrationProjections(
  db: DbReader,
  args: Readonly<{ accountId: string; projectId: string }>,
) {
  const rows = await db
    .select({
      id: accountIntegrations.id,
      provider: accountIntegrations.provider,
      displayName: accountIntegrations.displayName,
      externalWorkspaceId: slackInstallationSecrets.externalWorkspaceId,
      externalWorkspaceName: slackInstallationSecrets.externalWorkspaceName,
      alias: accountIntegrations.alias,
      url: accountIntegrations.url,
      transport: accountIntegrations.mcpTransport,
      command: accountIntegrations.mcpStdioCommand,
      package: accountIntegrations.mcpStdioPackage,
      args: accountIntegrations.mcpStdioArgs,
      authType: accountIntegrations.authType,
      disabledAt: accountIntegrations.disabledAt,
      disabledReason: accountIntegrations.disabledReason,
      healthCheckedAt: sql<Date | null>`CASE WHEN ${accountIntegrations.provider} = 'slack' THEN ${slackInstallationSecrets.healthCheckedAt} ELSE ${accountIntegrations.healthCheckedAt} END`,
      status: redactedIntegrationSelection.status,
      bindingStatus: sql<string | null>`CASE
        WHEN ${accountIntegrations.provider} <> 'slack' OR ${projectIntegrations.id} IS NULL THEN NULL
        WHEN ${projectIntegrations.disabledReason} = 'access_revoked' THEN 'access_revoked'
        WHEN ${projectIntegrations.disabledReason} = 'project_deleted' THEN 'project_deleted'
        WHEN ${projectIntegrations.disabledReason} = 'disconnected' THEN 'disconnected'
        WHEN ${projectIntegrations.disabledReason} = 'uninstalled' THEN 'uninstalled'
        WHEN ${projectIntegrations.disabledReason} = 'revoked' THEN 'tokens_revoked'
        ELSE 'enabled'
      END`,
      hasBearerToken: secretExistsSql(
        "account",
        sql.raw('"account_integrations"."id"'),
        SECRET_NAMES.mcpBearerToken,
      ),
      hasOauthConnection: secretExistsSql(
        "account",
        sql.raw('"account_integrations"."id"'),
        SECRET_NAMES.mcpOauthAccessToken,
      ),
      bindingId: projectIntegrations.id,
      bindingDisabledAt: projectIntegrations.disabledAt,
      bindingDisabledReason: projectIntegrations.disabledReason,
      runtimeId: projectIntegrations.runtimeId,
      runtimeName: runtimes.name,
      workflowId: projectIntegrations.workflowId,
      workflowName: workflows.name,
      taskNotificationsEnabled: slackProjectBindingSettings.taskNotificationsEnabled,
      isDefaultProject: sql<boolean>`COALESCE(${slackInstallationSecrets.defaultProjectId} = ${args.projectId}, false)`,
      createdAt: redactedIntegrationSelection.createdAt,
      updatedAt: redactedIntegrationSelection.updatedAt,
    })
    .from(accountIntegrations)
    .leftJoin(
      slackInstallationSecrets,
      eq(slackInstallationSecrets.accountIntegrationId, accountIntegrations.id),
    )
    .leftJoin(
      integrationOauthTokens,
      and(
        eq(integrationOauthTokens.accountId, accountIntegrations.accountId),
        eq(integrationOauthTokens.accountIntegrationId, accountIntegrations.id),
        eq(integrationOauthTokens.provider, "mcp"),
        eq(accountIntegrations.provider, "mcp"),
      ),
    )
    .leftJoin(
      accountIntegrationProjects,
      and(
        eq(accountIntegrationProjects.accountId, accountIntegrations.accountId),
        eq(accountIntegrationProjects.accountIntegrationId, accountIntegrations.id),
        eq(accountIntegrationProjects.projectId, args.projectId),
      ),
    )
    .leftJoin(
      projectIntegrations,
      and(
        eq(projectIntegrations.accountIntegrationId, accountIntegrations.id),
        eq(projectIntegrations.projectId, args.projectId),
      ),
    )
    .leftJoin(
      slackProjectBindingSettings,
      eq(slackProjectBindingSettings.projectIntegrationId, projectIntegrations.id),
    )
    .leftJoin(runtimes, eq(runtimes.id, projectIntegrations.runtimeId))
    .leftJoin(workflows, eq(workflows.id, projectIntegrations.workflowId))
    .where(
      and(
        eq(accountIntegrations.accountId, args.accountId),
        visibleIntegrationProvider(),
        notInArray(accountIntegrations.provider, ["gitlab_instance"]),
        or(
          notInArray(accountIntegrations.provider, ["github_app", "gitlab_bot"]),
          and(isNull(accountIntegrations.disabledAt), verifiedProviderHealthPredicate()),
        ),
        or(
          eq(accountIntegrations.accessMode, "all_projects"),
          and(
            eq(accountIntegrations.accessMode, "selected_projects"),
            sql`${accountIntegrationProjects.projectId} IS NOT NULL`,
          ),
        ),
      ),
    )
    .orderBy(asc(accountIntegrations.createdAt), asc(accountIntegrations.id));
  return rows.filter(
    (row): row is typeof row & { provider: "slack" | "mcp" | "github_app" | "gitlab_bot" } =>
      row.provider !== "gitlab_instance" && row.provider !== "git_pat",
  );
}

export async function listSlackBindingAdminContexts(
  db: DbReader,
  args: Readonly<{ projectId: string; bindingId?: string }>,
) {
  const rows = await db
    .select({
      integration: accountIntegrations,
      secrets: slackInstallationSecrets,
      binding: projectIntegrations,
      settings: slackProjectBindingSettings,
      project: projects,
    })
    .from(projectIntegrations)
    .innerJoin(
      accountIntegrations,
      and(
        eq(accountIntegrations.id, projectIntegrations.accountIntegrationId),
        eq(accountIntegrations.accountId, projectIntegrations.accountId),
        eq(accountIntegrations.provider, "slack"),
      ),
    )
    .innerJoin(
      slackInstallationSecrets,
      eq(slackInstallationSecrets.accountIntegrationId, accountIntegrations.id),
    )
    .innerJoin(
      slackProjectBindingSettings,
      eq(slackProjectBindingSettings.projectIntegrationId, projectIntegrations.id),
    )
    .innerJoin(projects, eq(projects.id, projectIntegrations.projectId))
    .where(
      args.bindingId
        ? and(
            eq(projectIntegrations.projectId, args.projectId),
            eq(projectIntegrations.id, args.bindingId),
          )
        : eq(projectIntegrations.projectId, args.projectId),
    )
    .orderBy(asc(projectIntegrations.createdAt), asc(projectIntegrations.id))
    .limit(2);
  return rows.map((row) => ({
    integration: mergeSlackInstallation(row.integration, row.secrets),
    binding: mergeSlackBinding(row.binding, row.settings),
    project: row.project,
  }));
}

export async function readSlackInstallationSummary(
  tx: IntegrationTx,
  context: ProviderBindingContext,
): Promise<SlackInstallationSummary | null> {
  requireSlackContext(context);
  const [row] = await tx
    .select({
      accountIntegrationId: slackInstallationSecrets.accountIntegrationId,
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
    })
    .from(slackInstallationSecrets)
    .where(eq(slackInstallationSecrets.accountIntegrationId, context.integration.id))
    .limit(1);
  return row ?? null;
}

/** App Home index uses only owner-owned logical channels and delivered activity. */
export async function readSlackHomeChannelRows(
  db: AppDb,
  input: {
    accountId: string;
    installationId: string;
    ownerUserId: string;
    scopes: { projectId: string; accessRevision: number; bindingRevision: number }[];
    closed: boolean;
    limit: number;
    since?: Date;
  },
) {
  if (!input.scopes.length) return [];
  const activityAt = sql<Date>`greatest(${taskChannels.createdAt},
    coalesce((select max(${events.createdAt}) from ${events} where ${events.channelId} = ${taskChannels.id}), 'epoch'::timestamptz),
    coalesce((select max(${integrationOutbox.sentAt}) from ${integrationOutbox} where ${integrationOutbox.channelId} = ${taskChannels.id} and ${integrationOutbox.sentAt} is not null), 'epoch'::timestamptz)
  )`.mapWith(taskChannels.createdAt);
  return db
    .select({
      channel: taskChannels,
      taskId: tasks.id,
      title: tasks.title,
      taskNumber: tasks.number,
      phase: taskStates.phase,
      outcome: taskStates.outcome,
      activityAt,
      accountSlug: accounts.slug,
      projectSlug: projects.slug,
    })
    .from(taskChannels)
    .innerJoin(tasks, eq(tasks.id, taskChannels.taskId))
    .innerJoin(taskStates, eq(taskStates.taskId, tasks.id))
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .innerJoin(accounts, eq(accounts.id, projects.accountId))
    .where(
      and(
        eq(projects.accountId, input.accountId),
        eq(taskChannels.provider, "slack"),
        eq(taskChannels.ownerUserId, input.ownerUserId),
        or(eq(taskChannels.kind, "dm"), eq(taskChannels.side, true)),
        sql`${taskChannels.coordinates}->>'installationId' = ${input.installationId}`,
        or(
          ...input.scopes.map((scope) =>
            and(
              eq(tasks.projectId, scope.projectId),
              eq(taskChannels.accessRevision, scope.accessRevision),
              eq(taskChannels.bindingRevision, scope.bindingRevision),
            ),
          ),
        ),
        input.closed
          ? and(
              eq(taskChannels.status, "closed"),
              isNotNull(taskChannels.closedAt),
              input.since ? gte(taskChannels.closedAt, input.since) : undefined,
            )
          : inArray(taskChannels.status, ["active", "pending"]),
      ),
    )
    .orderBy(input.closed ? desc(taskChannels.closedAt) : desc(activityAt), desc(taskChannels.id))
    .limit(input.limit);
}

export type SlackUnfurlProjection = typeof slackUnfurlProjections.$inferSelect;

export async function readSlackUnfurlProjection(db: DbReader, id: string) {
  const [row] = await db
    .select()
    .from(slackUnfurlProjections)
    .where(eq(slackUnfurlProjections.id, id));
  return row ?? null;
}

/** Correlated scalar for viewer filtering; malformed or mismatched operation identities yield no source. */
export function slackUnfurlOperationSourceChannelSql() {
  return sql`(select ${slackUnfurlProjections.sourceChannelId} from ${slackUnfurlProjections}
    where ${integrationOutbox.op} = 'unfurl' and ${integrationOutbox.subjectKind} = 'provider_projection'
      and ${integrationOutbox.payload}->>'op' = 'unfurl'
      and ${slackUnfurlProjections.id} = case
        when (${integrationOutbox.payload}->>'projectionId') ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
        then (${integrationOutbox.payload}->>'projectionId')::uuid else null end
      and case when jsonb_typeof(${integrationOutbox.payload}->'generation') = 'number'
        then (${integrationOutbox.payload}->>'generation')::numeric between 1 and ${slackUnfurlProjections.generation}
        else false end
      and ${integrationOutbox.idempotencyKey} in (
        'unfurl:' || ${slackUnfurlProjections.id}::text || ':' || (${integrationOutbox.payload}->>'generation'),
        'unfurl:' || ${slackUnfurlProjections.id}::text || ':' || (${integrationOutbox.payload}->>'generation') || ':converge')
      and ${slackUnfurlProjections.taskId} = ${integrationOutbox.taskId}
      and ${slackUnfurlProjections.accountId} = ${integrationOutbox.accountId}
      and ${slackUnfurlProjections.projectId} = ${integrationOutbox.projectId}
      and ${slackUnfurlProjections.destination} = ${integrationOutbox.destination}
    limit 1)`;
}

/** Stored operation identity is mandatory; payload ids alone never confer projection authority. */
export async function readSlackUnfurlOperation(
  db: DbReader,
  op: typeof integrationOutbox.$inferSelect,
) {
  if (
    op.op !== "unfurl" ||
    op.subjectKind !== "provider_projection" ||
    !("op" in op.payload) ||
    op.payload.op !== "unfurl"
  )
    return null;
  const row = await readSlackUnfurlProjection(db, op.payload.projectionId);
  if (
    !row ||
    op.payload.generation < 1 ||
    op.payload.generation > row.generation ||
    ![
      `unfurl:${row.id}:${String(op.payload.generation)}`,
      `unfurl:${row.id}:${String(op.payload.generation)}:converge`,
    ].includes(op.idempotencyKey) ||
    row.taskId !== op.taskId ||
    row.accountId !== op.accountId ||
    row.projectId !== op.projectId ||
    !isDeepStrictEqual(op.destination, row.destination)
  )
    return null;
  const [stored] = await db.select().from(integrationOutbox).where(eq(integrationOutbox.id, op.id));
  if (
    !stored ||
    ![
      "accountId",
      "projectId",
      "taskId",
      "subjectKind",
      "channelId",
      "op",
      "payload",
      "destination",
      "disclosureGrantId",
      "idempotencyKey",
    ].every((key) =>
      isDeepStrictEqual(stored[key as keyof typeof stored], op[key as keyof typeof op]),
    )
  )
    return null;
  return row;
}

async function queueSlackUnfurlProjection(
  tx: IntegrationTx,
  row: SlackUnfurlProjection,
  notBefore?: Date,
  converge = false,
): Promise<void> {
  markOutboxBearingTx(tx);
  await tx
    .insert(integrationOutbox)
    .values({
      accountId: row.accountId,
      projectId: row.projectId,
      taskId: row.taskId,
      subjectKind: "provider_projection",
      destination: row.destination,
      accessRevision: row.accessRevision,
      bindingRevision: row.bindingRevision,
      op: "unfurl",
      payload: { op: "unfurl", projectionId: row.id, generation: row.generation },
      actor: { kind: "system" },
      idempotencyKey: `unfurl:${row.id}:${String(row.generation)}${converge ? ":converge" : ""}`,
      dueAt: notBefore ?? dbNow(),
    })
    .onConflictDoNothing();
  if (notBefore === undefined) wakeDueWorkJobs(["integration-outbox-dispatch"]);
}

/** Whether a projection already exists for this exact human message and pasted URL. */
export async function slackUnfurlProjectionExists(
  db: DbReader,
  key: { accountIntegrationId: string; channel: string; messageTs: string; urlHash: string },
): Promise<boolean> {
  const [row] = await db
    .select({ id: slackUnfurlProjections.id })
    .from(slackUnfurlProjections)
    .where(
      and(
        eq(slackUnfurlProjections.accountIntegrationId, key.accountIntegrationId),
        eq(slackUnfurlProjections.channel, key.channel),
        eq(slackUnfurlProjections.messageTs, key.messageTs),
        eq(slackUnfurlProjections.urlHash, key.urlHash),
      ),
    )
    .limit(1);
  return row !== undefined;
}

export async function persistSlackUnfurlProjection(
  tx: IntegrationTx,
  input: Omit<
    typeof slackUnfurlProjections.$inferInsert,
    "id" | "createdAt" | "updatedAt" | "generation" | "settledGeneration" | "destination"
  >,
): Promise<SlackUnfurlProjection> {
  markOutboxBearingTx(tx);
  const [task] = await tx.select().from(tasks).where(eq(tasks.id, input.taskId)).for(TASK_ROW_LOCK);
  const [project] = await tx
    .select({ accountId: projects.accountId })
    .from(projects)
    .where(eq(projects.id, input.projectId));
  if (!task || task.projectId !== input.projectId || project?.accountId !== input.accountId)
    throw new Error("unfurl_projection_scope_invalid");
  const [existing] = await tx
    .select()
    .from(slackUnfurlProjections)
    .where(
      and(
        eq(slackUnfurlProjections.accountIntegrationId, input.accountIntegrationId),
        eq(slackUnfurlProjections.channel, input.channel),
        eq(slackUnfurlProjections.messageTs, input.messageTs),
        eq(slackUnfurlProjections.urlHash, input.urlHash),
      ),
    )
    .for("update");
  if (existing && (existing.url !== input.url || existing.taskId !== input.taskId))
    throw new Error("unfurl_projection_conflict");
  const id = existing?.id ?? randomUUID();
  const destination: OutboxDestinationSnapshot = {
    provider: "slack",
    kind: "thread",
    connection: {
      accountId: input.accountId,
      provider: "slack",
      connectionKey: input.accountIntegrationId,
    },
    coordinates: {
      installationId: input.accountIntegrationId,
      channel: input.channel,
      thread_ts: input.messageTs,
    },
    logicalKey: `slack-unfurl:${id}`,
  };
  const content = {
    ...input,
    rich: input.desired === "rich" ? input.rich : null,
    cleanup:
      input.desired === "restricted" &&
      (input.cleanup === true || existing?.cleanup === true || existing?.desired === "rich"),
  };
  const [row] = existing
    ? await tx
        .update(slackUnfurlProjections)
        .set({ ...content, generation: existing.generation + 1, updatedAt: dbNow() })
        .where(eq(slackUnfurlProjections.id, id))
        .returning()
    : await tx
        .insert(slackUnfurlProjections)
        .values({ ...content, id, destination })
        .returning();
  if (!row) throw new Error("unfurl_projection_missing");
  await queueSlackUnfurlProjection(tx, row);
  return row;
}

/** Called with the grant's task lock already held; never touches the human's message identity. */
export async function restrictSlackGrantUnfurls(
  tx: IntegrationTx,
  grant: typeof integrationDisclosureGrants.$inferSelect,
): Promise<void> {
  markOutboxBearingTx(tx);
  const rows = await tx
    .select()
    .from(slackUnfurlProjections)
    .where(
      and(
        eq(slackUnfurlProjections.grantId, grant.id),
        eq(slackUnfurlProjections.grantGeneration, grant.generation),
      ),
    )
    .orderBy(slackUnfurlProjections.id)
    .for("update");
  for (const row of rows) {
    // Repeated revoke is convergent; a late write schedules its own fresh generation below.
    if (row.cleanup && row.desired === "restricted") continue;
    const [updated] = await tx
      .update(slackUnfurlProjections)
      .set({
        desired: "restricted",
        cleanup: true,
        rich: null,
        generation: row.generation + 1,
        updatedAt: dbNow(),
      })
      .where(eq(slackUnfurlProjections.id, row.id))
      .returning();
    if (updated) await queueSlackUnfurlProjection(tx, updated);
  }
}

/** Independent of outbox lease settlement: even an obsolete remote write needs a newest-state overwrite. */
export async function settleSlackUnfurlWrite(
  db: AppDb,
  id: string,
  generation: number,
  confirmed: boolean,
  notBefore?: Date,
): Promise<void> {
  const snapshot = await readSlackUnfurlProjection(db, id);
  if (!snapshot) return;
  await db.transaction(async (tx) => {
    markOutboxBearingTx(tx);
    await tx.select().from(tasks).where(eq(tasks.id, snapshot.taskId)).for(TASK_ROW_LOCK);
    const [row] = await tx
      .select()
      .from(slackUnfurlProjections)
      .where(eq(slackUnfurlProjections.id, id))
      .for("update");
    if (!row) return;
    if (row.generation === generation) {
      if (confirmed)
        await tx
          .update(slackUnfurlProjections)
          .set({ settledGeneration: generation, updatedAt: dbNow() })
          .where(eq(slackUnfurlProjections.id, id));
      return;
    }
    const [updated] = await tx
      .update(slackUnfurlProjections)
      .set({ generation: row.generation + 1, updatedAt: dbNow() })
      .where(eq(slackUnfurlProjections.id, id))
      .returning();
    if (updated) {
      await queueSlackUnfurlProjection(tx, updated);
      // The delayed demand survives another generation changing during the ambiguous I/O window.
      if (notBefore) await queueSlackUnfurlProjection(tx, updated, notBefore, true);
    }
  });
}

export async function pruneSlackUnfurlProjections(
  db: AppDb,
  input: { cutoff: Date; limit: number; signal?: AbortSignal },
): Promise<void> {
  // Keep authority and restricted overwrite coordinates while removing retained rich content.
  const rows = await db
    .select({ id: slackUnfurlProjections.id })
    .from(slackUnfurlProjections)
    .where(
      and(
        lt(slackUnfurlProjections.updatedAt, input.cutoff),
        isNotNull(slackUnfurlProjections.rich),
        sql`NOT EXISTS (select 1 from ${integrationOutbox} where ${integrationOutbox.destination}->>'logicalKey' = ${slackUnfurlProjections.destination}->>'logicalKey' and ${integrationOutbox.status} in ('pending','sending','failed','unconfirmed'))`,
      ),
    )
    .limit(input.limit);
  for (const row of rows) {
    if (input.signal?.aborted) return;
    const snapshot = await readSlackUnfurlProjection(db, row.id);
    if (!snapshot) continue;
    if (input.signal?.aborted) return;
    await db.transaction(async (tx) => {
      markOutboxBearingTx(tx);
      await tx.select().from(tasks).where(eq(tasks.id, snapshot.taskId)).for(TASK_ROW_LOCK);
      const [live] = await tx
        .select()
        .from(slackUnfurlProjections)
        .where(
          and(
            eq(slackUnfurlProjections.id, row.id),
            lt(slackUnfurlProjections.updatedAt, input.cutoff),
          ),
        )
        .for("update");
      if (!live) return;
      const [updated] = await tx
        .update(slackUnfurlProjections)
        .set({
          rich: null,
          desired: "restricted",
          cleanup: true,
          generation: live.generation + 1,
          updatedAt: dbNow(),
        })
        .where(eq(slackUnfurlProjections.id, row.id))
        .returning();
      if (updated) await queueSlackUnfurlProjection(tx, updated);
    });
  }
}

/** Use confirmed immutable transport content, never a freshly recomputed task view. */
export async function readSlackDisclosedResultContent(
  db: DbReader,
  input: { grantId: string; generation: number; channelId: string; attemptId: string },
) {
  const [row] = await db
    .select({ content: slackResultCardRenders.content })
    .from(slackResultCardProjections)
    .innerJoin(
      slackResultCardRenders,
      eq(slackResultCardRenders.projectionId, slackResultCardProjections.id),
    )
    .innerJoin(integrationOutbox, eq(integrationOutbox.id, slackResultCardRenders.opId))
    .where(
      and(
        eq(slackResultCardProjections.disclosureGrantId, input.grantId),
        eq(slackResultCardProjections.disclosureGeneration, input.generation),
        eq(slackResultCardProjections.channelId, input.channelId),
        eq(slackResultCardProjections.attemptId, input.attemptId),
        eq(slackResultCardProjections.purpose, "disclosure"),
        eq(slackResultCardProjections.desiredDeleted, false),
        eq(integrationOutbox.status, "sent"),
        isNotNull(slackResultCardRenders.content),
      ),
    )
    .orderBy(desc(slackResultCardRenders.generation))
    .limit(1);
  return row?.content ?? null;
}

export async function restrictSlackUnfurlProjection(
  db: AppDb,
  id: string,
  generation: number,
): Promise<void> {
  const snapshot = await readSlackUnfurlProjection(db, id);
  if (!snapshot) return;
  await db.transaction(async (tx) => {
    markOutboxBearingTx(tx);
    await tx.select().from(tasks).where(eq(tasks.id, snapshot.taskId)).for(TASK_ROW_LOCK);
    const [row] = await tx
      .select()
      .from(slackUnfurlProjections)
      .where(eq(slackUnfurlProjections.id, id))
      .for("update");
    if (!row || row.generation !== generation || (row.desired === "restricted" && row.cleanup))
      return;
    const [updated] = await tx
      .update(slackUnfurlProjections)
      .set({
        desired: "restricted",
        rich: null,
        cleanup: true,
        generation: row.generation + 1,
        updatedAt: dbNow(),
      })
      .where(eq(slackUnfurlProjections.id, id))
      .returning();
    if (updated) await queueSlackUnfurlProjection(tx, updated);
  });
}

/** Runtime routing fields shared by member-safe and admin binding projections. */
export interface SlackBindingRuntimeProjection {
  runtimeId: string | null;
  runtimeName: string | null;
}
