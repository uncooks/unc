import { and, eq, isNotNull, isNull, or, sql } from "drizzle-orm";
import type { PgSelect } from "drizzle-orm/pg-core";
import type { AppDb } from "@/server/db/client";
import {
  accountIntegrationProjects,
  accountIntegrations,
  projectIntegrations,
  projects,
  slackInstallationSecrets,
  slackProjectBindingSettings,
  type IntegrationProvider,
} from "@/server/db/schema";
import {
  mergeSlackBinding,
  mergeSlackInstallation,
  type SlackAccountIntegrationRuntime,
  type SlackProjectBindingRuntime,
} from "./provider-storage";

type IntegrationRow = SlackAccountIntegrationRuntime;
type BindingRow = SlackProjectBindingRuntime;
type ProjectRow = typeof projects.$inferSelect;
type Tx = Parameters<Parameters<AppDb["transaction"]>[0]>[0];
const slackIntegrationProvider = sql<IntegrationProvider>`'slack'::integration_provider`;

export interface SlackBindingContext {
  integration: IntegrationRow;
  binding: BindingRow;
  project: ProjectRow;
}

/** Authority facts only: never credentials, retry payloads or roster inventories. */
const installationAuthorityFields = {
  id: accountIntegrations.id,
  accountId: accountIntegrations.accountId,
  provider: accountIntegrations.provider,
  accessMode: accountIntegrations.accessMode,
  disabledAt: accountIntegrations.disabledAt,
  lifecycleRevision: accountIntegrations.lifecycleRevision,
  accessRevision: accountIntegrations.accessRevision,
  externalWorkspaceId: slackInstallationSecrets.externalWorkspaceId,
  botUserId: slackInstallationSecrets.botUserId,
  healthCheckedAt: slackInstallationSecrets.healthCheckedAt,
  healthError: slackInstallationSecrets.healthError,
};
const bindingAuthorityFields = {
  id: projectIntegrations.id,
  accountId: projectIntegrations.accountId,
  accountIntegrationId: projectIntegrations.accountIntegrationId,
  projectId: projectIntegrations.projectId,
  runtimeId: projectIntegrations.runtimeId,
  workflowId: projectIntegrations.workflowId,
  disabledAt: projectIntegrations.disabledAt,
  disabledReason: projectIntegrations.disabledReason,
  bindingRevision: projectIntegrations.bindingRevision,
  taskNotificationsEnabled: slackProjectBindingSettings.taskNotificationsEnabled,
};
const projectAuthorityFields = {
  id: projects.id,
  accountId: projects.accountId,
  canvasDeletionStartedAt: projects.canvasDeletionStartedAt,
};
const bindingAuthorityProjection = {
  integration: installationAuthorityFields,
  binding: bindingAuthorityFields,
  project: projectAuthorityFields,
};
export type SlackBindingAuthorityContext = NonNullable<
  Awaited<ReturnType<typeof loadSlackBindingAuthorityContext>>
>;

export interface SlackInstallationBindingTarget {
  accountId: string;
  accountIntegrationId: string;
  projectId: string;
}

function accessPredicate() {
  return or(
    eq(accountIntegrations.accessMode, "all_projects"),
    and(
      eq(accountIntegrations.accessMode, "selected_projects"),
      isNotNull(accountIntegrationProjects.projectId),
    ),
  );
}

interface SlackBindingTarget {
  bindingId: string;
  projectId: string;
}

function loadSlackBinding<T extends PgSelect>(
  query: T,
  args: SlackBindingTarget | SlackInstallationBindingTarget,
) {
  const bindingPredicate =
    "bindingId" in args
      ? eq(projectIntegrations.id, args.bindingId)
      : eq(projectIntegrations.accountIntegrationId, args.accountIntegrationId);
  return query
    .innerJoin(
      accountIntegrations,
      and(
        eq(accountIntegrations.accountId, projectIntegrations.accountId),
        eq(accountIntegrations.id, projectIntegrations.accountIntegrationId),
      ),
    )
    .innerJoin(
      slackInstallationSecrets,
      and(
        eq(slackInstallationSecrets.accountIntegrationId, accountIntegrations.id),
        eq(slackInstallationSecrets.accountId, accountIntegrations.accountId),
        eq(slackInstallationSecrets.provider, slackIntegrationProvider),
      ),
    )
    .innerJoin(
      slackProjectBindingSettings,
      and(
        eq(slackProjectBindingSettings.projectIntegrationId, projectIntegrations.id),
        eq(slackProjectBindingSettings.projectId, projectIntegrations.projectId),
      ),
    )
    .innerJoin(
      projects,
      and(
        eq(projects.accountId, projectIntegrations.accountId),
        eq(projects.id, projectIntegrations.projectId),
      ),
    )
    .leftJoin(
      accountIntegrationProjects,
      and(
        eq(accountIntegrationProjects.accountId, accountIntegrations.accountId),
        eq(accountIntegrationProjects.accountIntegrationId, accountIntegrations.id),
        eq(accountIntegrationProjects.projectId, projects.id),
      ),
    )
    .where(
      and(
        bindingPredicate,
        "accountId" in args ? eq(projectIntegrations.accountId, args.accountId) : undefined,
        eq(projectIntegrations.projectId, args.projectId),
        eq(accountIntegrations.provider, slackIntegrationProvider),
        isNull(projectIntegrations.disabledAt),
        isNull(accountIntegrations.disabledAt),
        isNotNull(slackInstallationSecrets.healthCheckedAt),
        isNull(slackInstallationSecrets.healthError),
        accessPredicate(),
      ),
    )
    .limit(1);
}

/** Load enabled, healthy, accessible authority without selecting installation secrets. */
export async function loadSlackBindingAuthorityContext(
  db: AppDb | Tx,
  args: SlackBindingTarget | SlackInstallationBindingTarget,
) {
  const [row] = await loadSlackBinding(
    db.select(bindingAuthorityProjection).from(projectIntegrations).$dynamic(),
    args,
  );
  return row ?? null;
}

/** Credential-bearing context for actual Slack client operations. */
export async function loadSlackBindingContext(
  db: AppDb | Tx,
  args: SlackBindingTarget | SlackInstallationBindingTarget,
): Promise<SlackBindingContext | null> {
  const [row] = await loadSlackBinding(
    db
      .select({
        integration: accountIntegrations,
        secrets: slackInstallationSecrets,
        binding: projectIntegrations,
        settings: slackProjectBindingSettings,
        project: projects,
      })
      .from(projectIntegrations)
      .$dynamic(),
    args,
  );
  return row
    ? {
        integration: mergeSlackInstallation(row.integration, row.secrets),
        binding: mergeSlackBinding(row.binding, row.settings),
        project: row.project,
      }
    : null;
}
