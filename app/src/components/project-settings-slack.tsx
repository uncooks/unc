"use client";

import { trpc } from "@/components/providers";
import {
  ProjectIntegrationListView,
  type IntegrationStatusCode,
  type ProjectIntegrationView,
} from "@/components/settings/integration-settings-views";
import { useSettingsModal } from "@/contexts/settings-modal";

/**
 * The project's Integrations panel: a member-safe inventory of the connections
 * this project may use, including project-specific wake-bot settings.
 *
 * Every connection is owned by the ORGANIZATION — credentials, the install
 * sequence, project access, user connections and disconnect all live in
 * organization settings, because each is a fact about the workspace rather
 * than about any one project. Wake-bot permissions are project-specific.
 */
export function ProjectSettingsSlack({ projectId }: { projectId: string }) {
  const { openOrgSettings } = useSettingsModal();
  const projectQuery = trpc.project.get.useQuery({ id: projectId });
  const integrationsQuery = trpc.directory.listProjectIntegrations.useQuery({ projectId });

  const accountQuery = trpc.account.getBySlug.useQuery(
    { slug: integrationsQuery.data?.accountSlug ?? "" },
    { enabled: !!integrationsQuery.data?.accountSlug },
  );
  const utils = trpc.useUtils();
  const saveWakeBots = trpc.project.setWakeBots.useMutation();
  const canManage = accountQuery.data?.myRole === "admin" || accountQuery.data?.myRole === "owner";

  const integrations = (integrationsQuery.data?.integrations ?? []).map<ProjectIntegrationView>(
    (row) => {
      let status: IntegrationStatusCode = row.status;
      if (status === "connected" && row.provider === "slack") {
        if (row.bindingStatus == null || !row.runtimeName || !row.workflowName) {
          status = "binding_unconfigured";
        } else if (row.bindingStatus !== "enabled") {
          status = "binding_disabled";
        }
      }
      return {
        id: row.id,
        wakeBots: row.wakeBots,
        provider: row.provider,
        displayName: row.displayName,
        status,
        workspaceId: row.externalWorkspaceId ?? undefined,
        workspaceName: row.externalWorkspaceName,
        alias: row.alias ?? undefined,
        url: row.url ?? undefined,
        runtimeName: row.runtimeName ?? undefined,
        workflowName: row.workflowName ?? undefined,
        isDefaultProject: row.isDefaultProject,
      };
    },
  );

  return (
    <ProjectIntegrationListView
      canManage={canManage}
      onSaveWakeBots={async (accountIntegrationId, keep, add) => {
        const bots = await saveWakeBots.mutateAsync({ projectId, accountIntegrationId, keep, add });
        await utils.directory.listProjectIntegrations.invalidate({ projectId });
        return bots.filter((bot) => bot.accountIntegrationId === accountIntegrationId);
      }}
      projectSlug={projectQuery.data?.slug ?? "this project"}
      accountSlug={integrationsQuery.data?.accountSlug ?? "this organization"}
      integrations={integrations}
      totalAccountIntegrations={integrationsQuery.data?.totalAccountIntegrations ?? 0}
      isLoading={integrationsQuery.isLoading || projectQuery.isLoading}
      onOpenOrganizationSettings={() => {
        const accountSlug = integrationsQuery.data?.accountSlug;
        if (accountSlug) openOrgSettings(accountSlug, "integrations");
      }}
    />
  );
}
