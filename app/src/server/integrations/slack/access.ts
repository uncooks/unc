import {
  readNormalWorkProjectOwner,
  recordNormalWorkProviderParticipant,
} from "@/server/db/normal-work-authority";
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

interface LockedSlackBindingTarget extends SlackBindingTarget {
  accountIntegrationId: string;
  integrationRevision: number;
  accessRevision: number;
  bindingRevision: number;
}

/**
 * Lock and revalidate a captured Slack context.
 *
 * The order is integration, binding, project. Access writers take the same
 * integration lock, so the grant check cannot change between validation and
 * the caller's writes in this transaction.
 */
export async function lockSlackBindingContext(
  tx: Tx,
  args: LockedSlackBindingTarget,
): Promise<SlackBindingContext | null> {
  recordNormalWorkProviderParticipant(
    tx,
    JSON.stringify(["slack_binding", args.accountIntegrationId, args.bindingId]),
  );
  const [installation] = await tx
    .select({ integration: accountIntegrations, secrets: slackInstallationSecrets })
    .from(accountIntegrations)
    .innerJoin(
      slackInstallationSecrets,
      and(
        eq(slackInstallationSecrets.accountIntegrationId, accountIntegrations.id),
        eq(slackInstallationSecrets.accountId, accountIntegrations.accountId),
        eq(slackInstallationSecrets.provider, slackIntegrationProvider),
      ),
    )
    .where(
      and(
        eq(accountIntegrations.id, args.accountIntegrationId),
        eq(accountIntegrations.provider, slackIntegrationProvider),
        eq(accountIntegrations.lifecycleRevision, args.integrationRevision),
        eq(accountIntegrations.accessRevision, args.accessRevision),
        isNull(accountIntegrations.disabledAt),
      ),
    )
    .limit(1)
    .for("update");
  if (installation?.secrets.healthCheckedAt === null || installation?.secrets.healthError !== null)
    return null;
  const integration = mergeSlackInstallation(installation.integration, installation.secrets);

  const [bindingStorage] = await tx
    .select({ binding: projectIntegrations, settings: slackProjectBindingSettings })
    .from(projectIntegrations)
    .innerJoin(
      slackProjectBindingSettings,
      and(
        eq(slackProjectBindingSettings.projectIntegrationId, projectIntegrations.id),
        eq(slackProjectBindingSettings.projectId, projectIntegrations.projectId),
      ),
    )
    .where(
      and(
        eq(projectIntegrations.id, args.bindingId),
        eq(projectIntegrations.accountId, integration.accountId),
        eq(projectIntegrations.accountIntegrationId, integration.id),
        eq(projectIntegrations.projectId, args.projectId),
        eq(projectIntegrations.bindingRevision, args.bindingRevision),
        isNull(projectIntegrations.disabledAt),
      ),
    )
    .limit(1)
    .for("update");
  if (!bindingStorage) return null;
  const binding = mergeSlackBinding(bindingStorage.binding, bindingStorage.settings);

  const [project] = await readNormalWorkProjectOwner(tx, binding.projectId, async (takeLock) => {
    const query = tx
      .select()
      .from(projects)
      .where(and(eq(projects.id, binding.projectId), eq(projects.accountId, integration.accountId)))
      .limit(1);
    return takeLock ? query.for("share") : query;
  });
  if (!project) return null;

  if (integration.accessMode === "selected_projects") {
    const [grant] = await tx
      .select({ projectId: accountIntegrationProjects.projectId })
      .from(accountIntegrationProjects)
      .where(
        and(
          eq(accountIntegrationProjects.accountId, integration.accountId),
          eq(accountIntegrationProjects.accountIntegrationId, integration.id),
          eq(accountIntegrationProjects.projectId, project.id),
        ),
      )
      .limit(1);
    if (!grant) return null;
  }

  return { integration, binding, project };
}
