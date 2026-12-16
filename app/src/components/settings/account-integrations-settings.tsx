"use client";

import { useQueryClient } from "@tanstack/react-query";
import { readWorkflowList } from "@/lib/project-remote-writes";
import { getQueryKey } from "@trpc/react-query";
import { useAsyncControl } from "@/hooks/use-async-control";
import { useSettingSource } from "@/hooks/use-setting-source";
import { ExternalFailureStatus } from "./external-failure-status";

import { errorDetail } from "@/lib/error-text";
import {
  GitlabInstanceDetailView,
  GitlabInstanceSubview,
} from "@/components/settings/gitlab-instance-settings";
import {
  GitlabBotAddSubview,
  GitlabBotDetailView,
  type GitlabBotDetailActions,
} from "@/components/settings/gitlab-bot-settings";
import {
  GitPatAddSubview,
  GitPatCreateFenceNotice,
  GitPatDetailSubview,
} from "@/components/settings/git-pat-settings";
import {
  GithubAppDetailView,
  GithubAppInstallSubview,
  GithubAppConnectSubview,
  type GithubAppDetailActions,
} from "@/components/settings/github-app-settings";
import { useEffect, useMemo, useRef, useState } from "react";
import type { inferRouterOutputs } from "@trpc/server";
import { toast } from "sonner";

import { SlackSetupWizard, type SlackWizardStart } from "@/components/settings/slack-setup-wizard";
import { useServerHealth } from "@/components/settings/use-server-health";
import { AccountMcpServerForm, type McpServerFormInput } from "@/components/project-settings-mcps";
import { SlackIdentityManager } from "@/components/settings/slack-identities";
import { githubAppPermissionsUrl } from "@/lib/github-app-urls";
import { isSlackRateLimitRecent } from "@/lib/slack-rate-limit";
import { trpc } from "@/components/providers";
import {
  AccountIntegrationListView,
  gitPatName,
  gitPatShortId,
  McpConnectionDetailView,
  SlackBindingConfigurationError,
  SlackConnectionDetailView,
  slackRateLimitDisplay,
  StaleIntegrationAccessError,
  type AccessRemovalPreview,
  type AccountIntegrationView,
  type FailureStatusSlot,
  type GitPatIntegrationView,
  type GithubAppIntegrationView,
  type GitlabBotIntegrationView,
  type GitlabInstanceIntegrationView,
  type IntegrationAccessActions,
  type IntegrationProjectOption,
  type McpDetailActions,
  type SlackBindingInput,
  type SlackDetailActions,
} from "@/components/settings/integration-settings-views";
import { useSettingsSubview } from "@/components/settings/settings-modal-shell";
import { useSettingsModalOptional } from "@/contexts/settings-modal";
import { SettingsAttentionCallout, SettingsEmpty, SettingsLoading } from "@/components/ui/settings";
import { Spinner } from "@/components/ui/spinner";
import type { AppRouter } from "@/server/trpc/router";

type DirectoryOutputs = inferRouterOutputs<AppRouter>["directory"];
/** Rows of the `directory` reads; Git PATs come from their own member-safe list. */
type DirectoryIntegrationView = Exclude<AccountIntegrationView, GitPatIntegrationView>;
type AccountIntegrationSummary = DirectoryOutputs["listAccountIntegrations"][number];
type AccountIntegrationDetail = DirectoryOutputs["getAccountIntegration"];

function gitlabView(
  row: AccountIntegrationSummary | AccountIntegrationDetail,
  totalProjectCount: number,
): GitlabInstanceIntegrationView | null {
  if (row.provider !== "gitlab_instance" || !row.host || !row.applicationId) return null;
  return {
    id: row.id,
    provider: "gitlab_instance",
    host: row.host,
    applicationId: row.applicationId,
    secretLast4: row.secretLast4,
    readOnly: row.readOnly,
    status: row.status,
    selectedProjectCount: 0,
    totalProjectCount,
    accessRevision: row.accessRevision,
  };
}

function githubAppView(
  row: AccountIntegrationSummary | AccountIntegrationDetail,
  totalProjectCount: number,
  detail: { selectedProjectIds: readonly string[]; repositories: readonly string[] } | null,
): GithubAppIntegrationView | null {
  if (row.provider !== "github_app" || !row.githubApp) return null;
  const app = row.githubApp;
  return {
    id: row.id,
    provider: "github_app",
    status: row.status,
    installationId: app.installationId,
    missingCapabilities: app.missingCapabilities,
    appPermissionsUrl: githubAppPermissionsUrl({
      slug: app.appSlug,
      ownerLogin: app.appOwnerLogin,
      ownerType: app.appOwnerType,
    }),
    targetLogin: app.targetLogin,
    targetType: app.targetType,
    repositorySelection: app.repositorySelection,
    repoCount: app.repoCount,
    suspendedAt: app.suspendedAt,
    coverageSyncedAt: app.coverageSyncedAt,
    boundBy: app.boundBy,
    settingsUrl: app.settingsUrl,
    accessMode: row.accessMode,
    selectedProjectIds: detail?.selectedProjectIds ?? [],
    repositories: detail?.repositories ?? [],
    selectedProjectCount: detail
      ? detail.selectedProjectIds.length
      : "selectedProjectCount" in row
        ? row.selectedProjectCount
        : 0,
    totalProjectCount,
    accessRevision: row.accessRevision,
  };
}

function gitlabBotView(
  row: AccountIntegrationSummary | AccountIntegrationDetail,
  totalProjectCount: number,
  selectedProjectIds: readonly string[] | null,
): GitlabBotIntegrationView | null {
  const bot = "gitlabBot" in row ? row.gitlabBot : null;
  if (row.provider !== "gitlab_bot" || !bot) return null;
  return {
    id: row.id,
    provider: "gitlab_bot",
    status: row.status,
    host: bot.host,
    botUserId: bot.botUserId,
    botLogin: bot.botLogin,
    tokenKind: bot.tokenKind,
    tokenExpiresAt: bot.tokenExpiresAt,
    tokenLast4: bot.tokenLast4,
    coverageRefreshedAt: bot.coverageRefreshedAt,
    namespaces: bot.namespaces,
    accessMode: row.accessMode,
    selectedProjectIds: selectedProjectIds ?? [],
    selectedProjectCount: selectedProjectIds
      ? selectedProjectIds.length
      : "selectedProjectCount" in row
        ? row.selectedProjectCount
        : 0,
    totalProjectCount,
    accessRevision: row.accessRevision,
  };
}

function summaryView(
  row: AccountIntegrationSummary,
  totalProjectCount: number,
  projectSlugs: ReadonlyMap<string, string>,
): DirectoryIntegrationView | null {
  if (row.provider === "gitlab_instance") return gitlabView(row, totalProjectCount);
  if (row.provider === "github_app") return githubAppView(row, totalProjectCount, null);
  if (row.provider === "gitlab_bot") return gitlabBotView(row, totalProjectCount, null);
  if (row.provider === "slack") {
    if (!row.externalWorkspaceId) return null;
    return {
      id: row.id,
      provider: "slack",
      // Credential health and inbound reachability are different axes, and the
      // row has one chip. A workspace Slack has never reached is not "Connected"
      // in any sense the admin cares about, however good its token is — and
      // Manage opens the wizard on exactly this condition, so the chip says so
      // rather than contradicting the button beside it.
      status:
        row.status === "connected" && row.events.status === "never_received"
          ? "setup_incomplete"
          : row.status,
      workspaceId: row.externalWorkspaceId,
      workspaceName: row.externalWorkspaceName,
      externalPublicOrigin: null,
      events: row.events,
      resultCards: null,
      healthCheckedAt: row.healthCheckedAt,
      healthError: row.healthError,
      rateLimit: slackRateLimitDisplay({
        rateLimitedAt: row.rateLimitedAt,
        rateLimitedMinute: row.rateLimitedMinute,
        recentlyRateLimited: isSlackRateLimitRecent(row.rateLimitedAt, new Date()),
      }),
      selfServeClaimEnabled: row.selfServeClaimEnabled ?? false,
      defaultProjectId: row.defaultProjectId,
      defaultProjectSlug: row.defaultProjectId
        ? (projectSlugs.get(row.defaultProjectId) ?? null)
        : null,
      bindings: [],
      selectedProjectCount: row.selectedProjectCount,
      totalProjectCount,
      accessRevision: row.accessRevision,
    };
  }
  if (!row.alias || (row.transport !== "stdio" && !row.url) || !row.authType) return null;
  return {
    id: row.id,
    provider: "mcp",
    accountId: row.accountId,
    bearerToken: row.bearerToken,
    staticHeaders: row.staticHeaders,
    status: row.status,
    alias: row.alias,
    url: row.url ?? "",
    transport: row.transport ?? "http",
    command: row.command,
    package: row.package,
    args: row.args,
    env: row.env,
    authType: row.authType,
    oauthClientId: row.oauthClientId,
    oauthScopes: row.oauthScopes,
    accessMode: row.accessMode,
    selectedProjectIds: [],
    selectedProjectCount: row.selectedProjectCount,
    totalProjectCount,
    accessRevision: row.accessRevision,
    lifecycleRevision: row.lifecycleRevision,
  };
}

function detailView(
  row: AccountIntegrationDetail,
  totalProjectCount: number,
  projectSlugs: ReadonlyMap<string, string>,
  externalPublicOrigin: string | null,
): DirectoryIntegrationView | null {
  if (row.provider === "gitlab_instance") return gitlabView(row, totalProjectCount);
  if (row.provider === "github_app")
    return githubAppView(row, totalProjectCount, {
      selectedProjectIds: row.grantedProjectIds,
      repositories: (row.githubAppCoverage ?? []).map((entry) => entry.fullName),
    });
  if (row.provider === "gitlab_bot")
    return gitlabBotView(row, totalProjectCount, row.grantedProjectIds);
  if (row.provider === "slack") {
    if (!row.externalWorkspaceId) return null;
    const grantedProjectIds = new Set(row.grantedProjectIds);
    return {
      id: row.id,
      provider: "slack",
      status: row.status,
      workspaceId: row.externalWorkspaceId,
      workspaceName: row.externalWorkspaceName,
      // The origin goes through whole rather than one URL built from it: the
      // detail renders the full step-4 artifact set, and `slack-manifest` owns
      // how every one of those is spelled.
      externalPublicOrigin,
      events: row.events,
      resultCards: row.resultCards,
      healthCheckedAt: row.healthCheckedAt,
      healthError: row.healthError,
      rateLimit: slackRateLimitDisplay({
        rateLimitedAt: row.rateLimitedAt,
        rateLimitedMinute: row.rateLimitedMinute,
        recentlyRateLimited: row.recentlyRateLimited,
      }),
      selfServeClaimEnabled: row.selfServeClaimEnabled ?? false,
      defaultProjectId: row.defaultProjectId,
      defaultProjectSlug: row.defaultProjectId
        ? (projectSlugs.get(row.defaultProjectId) ?? null)
        : null,
      bindings: row.bindings
        .filter(
          (binding) =>
            row.accessMode === "all_projects" || grantedProjectIds.has(binding.projectId),
        )
        .map((binding) => ({
          projectId: binding.projectId,
          projectSlug: binding.projectSlug,
          runtimeId: binding.runtimeId,
          runtimeName: binding.runtimeName,
          workflowId: binding.workflowId,
          workflowName: binding.workflowName,
          taskNotificationsEnabled: binding.taskNotificationsEnabled,
          bindingRevision: binding.bindingRevision,
          status: binding.status,
          disabled: binding.status !== "enabled",
          // The roster scan is per binding by schema, so its verdict rides the
          // binding row rather than the connection header.
          rosterScanState: binding.rosterScanState,
          rosterScanCompletedAt: binding.rosterScanCompletedAt,
          rosterScanError: binding.rosterScanError,
          rosterScanTruncated: binding.rosterScanTruncated,
          rosterWarnings: binding.rosterWarnings,
          rosterWarningsOverflow: binding.rosterWarningsOverflow,
        })),
      selectedProjectCount: row.grantedProjectIds.length,
      totalProjectCount,
      accessRevision: row.accessRevision,
    };
  }
  if (!row.alias || (row.transport !== "stdio" && !row.url) || !row.authType) return null;
  return {
    id: row.id,
    provider: "mcp",
    accountId: row.accountId,
    bearerToken: row.bearerToken,
    staticHeaders: row.staticHeaders,
    status: row.status,
    alias: row.alias,
    url: row.url ?? "",
    transport: row.transport ?? "http",
    command: row.command,
    package: row.package,
    args: row.args,
    env: row.env,
    authType: row.authType,
    oauthClientId: row.oauthClientId,
    oauthScopes: row.oauthScopes,
    accessMode: row.accessMode,
    selectedProjectIds: row.grantedProjectIds,
    selectedProjectCount: row.grantedProjectIds.length,
    totalProjectCount,
    accessRevision: row.accessRevision,
    lifecycleRevision: row.lifecycleRevision,
  };
}

function affectedPreview(
  accountIntegrationId: string,
  provider: "slack" | "mcp" | "github_app" | "gitlab_bot",
  accessRevision: number,
  affected: DirectoryOutputs["previewIntegrationAccess"]["affected"][number],
): AccessRemovalPreview {
  return {
    accountIntegrationId,
    projectId: affected.projectId,
    projectSlug: affected.projectSlug,
    provider,
    accessRevision,
    openSlackConversationCount: affected.openSlackConversationCount,
    willDisableBinding: affected.willDisableBinding,
    losesSlackTools: provider === "slack",
    losesMcpTools: provider === "mcp",
    losesGithubAppTokens: provider === "github_app" || provider === "gitlab_bot",
    stopsNewSlackConversations: affected.stopsNewSlackConversations,
  };
}

function McpConnectionSubview({ accountId, onDone }: { accountId: string; onDone: () => void }) {
  const utils = trpc.useUtils();
  const create = trpc.accountMcp.create.useMutation();
  const oauth = trpc.accountMcp.initiateOAuth.useMutation();

  return (
    <AccountMcpServerForm
      accountId={accountId}
      pending={create.isPending || oauth.isPending}
      onCancel={onDone}
      onSubmit={async (input) => {
        let server: Awaited<ReturnType<typeof create.mutateAsync>>;
        try {
          server = await create.mutateAsync({
            accountId,
            ...input,
            bearerToken: input.bearerToken ?? undefined,
            oauthClientId: input.oauthClientId ?? undefined,
            oauthScopes: input.oauthScopes ?? undefined,
          });
        } catch (error) {
          toast.error(`The MCP server could not be added: ${errorDetail(error)}`);
          return;
        }
        await utils.directory.listAccountIntegrations.invalidate({ accountId });
        if (input.authType === "oauth") {
          try {
            const result = await oauth.mutateAsync({ id: server.id, accountId });
            window.location.assign(result.authorizationUrl);
            return;
          } catch (error) {
            toast.error(
              `The server was saved, but OAuth could not start (${errorDetail(error)}). Reconnect it from the saved connection.`,
            );
            onDone();
            return;
          }
        }
        toast.success("MCP server added");
        onDone();
      }}
    />
  );
}

function IntegrationDetailSubview({
  accountId,
  integrationId,
  projects,
}: {
  accountId: string;
  integrationId: string;
  projects: readonly IntegrationProjectOption[];
}) {
  const client = useQueryClient();
  const utils = trpc.useUtils();
  const subview = useSettingsSubview();
  const health = useServerHealth();
  const detailQuery = trpc.directory.getAccountIntegration.useQuery({ id: integrationId });
  const rotate = trpc.directory.rotateIntegrationCredentials.useMutation();
  const checkHealth = trpc.directory.checkIntegrationHealth.useMutation();
  const setSelfServe = trpc.directory.setSelfServeClaimEnabled.useMutation();
  const detailInput = { id: integrationId };
  const accessConfirmation = useSettingSource(
    getQueryKey(trpc.directory.getAccountIntegration, detailInput, "query"),
    () => {
      const current = utils.directory.getAccountIntegration.getData(detailInput);
      return current
        ? {
            accessMode: current.accessMode,
            grantedProjectIds: current.grantedProjectIds,
            accessRevision: current.accessRevision,
          }
        : undefined;
    },
  );
  const selfServeClaim = useAsyncControl({
    key: `${integrationId}:self-serve-claim`,
    value: detailQuery.data?.selfServeClaimEnabled ?? false,
    commit: async (enabled) => {
      await setSelfServe.mutateAsync({ accountIntegrationId: integrationId, enabled });
      void utils.directory.listAccountIntegrations.invalidate({ accountId });
      void utils.directory.listProjectIntegrations.invalidate();
    },
    ...useSettingSource(
      getQueryKey(trpc.directory.getAccountIntegration, detailInput, "query"),
      () =>
        utils.directory.getAccountIntegration.getData(detailInput)?.selfServeClaimEnabled ?? false,
    ),
  });
  const editBinding = trpc.directory.editProjectBinding.useMutation();
  const bindingConfirmation = useSettingSource(
    getQueryKey(trpc.directory.getAccountIntegration, detailInput, "query"),
    () => {
      const detail = utils.directory.getAccountIntegration.getData(detailInput);
      return detail?.bindings.filter(
        (binding) =>
          detail.accessMode === "all_projects" ||
          detail.grantedProjectIds.includes(binding.projectId),
      );
    },
  );
  const setDefaultProject = trpc.directory.setDefaultProject.useMutation();
  const defaultProjectAck = useRef<{ integrationId: string; revision: number } | null>(null);
  const defaultProject = useAsyncControl({
    key: `${integrationId}:slack-default-project`,
    value: detailQuery.data?.defaultProjectId ?? "none",
    commit: async (value) => {
      const confirmed = utils.directory.getAccountIntegration.getData(detailInput)?.accessRevision;
      const ack = defaultProjectAck.current;
      const revision = Math.max(
        confirmed ?? 0,
        ack?.integrationId === integrationId ? ack.revision : 0,
      );
      try {
        const saved = await setDefaultProject.mutateAsync({
          accountIntegrationId: integrationId,
          projectId: value === "none" ? null : value,
          accessRevision: revision,
        });
        defaultProjectAck.current = { integrationId, revision: saved.accessRevision };
      } catch (error) {
        void utils.directory.getAccountIntegration.invalidate(detailInput);
        throw error;
      }
      void utils.directory.listAccountIntegrations.invalidate({ accountId });
      void utils.directory.listProjectIntegrations.invalidate();
    },
    ...useSettingSource(
      getQueryKey(trpc.directory.getAccountIntegration, detailInput, "query"),
      () => utils.directory.getAccountIntegration.getData(detailInput)?.defaultProjectId ?? "none",
    ),
  });
  const grantProject = trpc.directory.grantProjectAccess.useMutation();
  const setAccess = trpc.directory.setIntegrationAccess.useMutation();
  const revokeProject = trpc.directory.revokeProjectAccess.useMutation();
  const disconnect = trpc.directory.disconnectIntegration.useMutation();
  const reconnect = trpc.directory.reconnectIntegration.useMutation();
  const updateMcp = trpc.accountMcp.update.useMutation();
  const deleteMcp = trpc.accountMcp.delete.useMutation();
  const removeGitlab = trpc.accountGitlabInstance.remove.useMutation();
  const refreshGithubApp = trpc.accountGithubApp.refreshCoverage.useMutation();
  const removeGithubApp = trpc.accountGithubApp.remove.useMutation();
  const refreshGitlabBot = trpc.accountGitlabBot.refresh.useMutation();
  const removeGitlabBot = trpc.accountGitlabBot.remove.useMutation();
  const initiateOAuth = trpc.accountMcp.initiateOAuth.useMutation();
  const revokeOAuth = trpc.accountMcp.revokeOAuth.useMutation();

  const refresh = async (): Promise<void> => {
    await Promise.all([
      utils.directory.getAccountIntegration.invalidate({ id: integrationId }),
      utils.directory.listAccountIntegrations.invalidate({ accountId }),
      utils.directory.listProjectIntegrations.invalidate(),
    ]);
  };

  const projectSlugs = useMemo(
    () => new Map(projects.map((project) => [project.id, project.slug])),
    [projects],
  );
  const integration = detailQuery.data
    ? detailView(
        detailQuery.data,
        projects.length,
        projectSlugs,
        health?.externalPublicOrigin ?? null,
      )
    : null;

  const loadProjectOptions = async (projectId: string) => {
    const [runtimes, workflows] = await Promise.all([
      utils.runtime.listForProject.fetch({ projectId }),
      readWorkflowList(utils, client, projectId),
    ]);
    return {
      runtimes: runtimes.map(({ id, name, kind, assignee }) => ({
        id,
        name,
        kind,
        assignee,
      })),
      workflows: workflows
        .filter((workflow) => !workflow.isGoalWorkflow)
        .map((workflow) => ({ id: workflow.id, name: workflow.name })),
    };
  };

  // Degraded with Retry in place of the Health chip, for every provider's detail.
  const failureStatus: FailureStatusSlot = (healthyChip) => (
    <ExternalFailureStatus integrationId={integrationId} healthy={healthyChip} retry />
  );

  if (detailQuery.isLoading) return <SettingsLoading />;
  if (detailQuery.error || !integration) {
    return (
      <SettingsEmpty
        title="Integration unavailable"
        description="This connection could not be loaded. Return to the list and try again."
      />
    );
  }

  if (integration.provider === "gitlab_instance")
    return (
      <GitlabInstanceDetailView
        integration={integration}
        pending={removeGitlab.isPending}
        onRemove={async () => {
          await removeGitlab.mutateAsync({ integrationId: integration.id });
          await utils.directory.listAccountIntegrations.invalidate({ accountId });
          toast.success("GitLab instance removed");
          subview?.close();
        }}
      />
    );

  if (integration.provider === "slack") {
    // A connection Slack has never reached is not something to manage — every
    // panel below it (project routing, user connections, the default project)
    // configures a path no message can travel yet. `never_received` is the one
    // durable signal for that, so Manage IS the wizard until it clears, rather
    // than a screen carrying a notice about the wizard.
    //
    // Only for a connection that is otherwise healthy, and this condition must
    // stay identical to the one deriving `setup_incomplete` for the list chip.
    // A revoked or disconnected workspace has also never received an event, and
    // sending it here would put Reconnect and Disconnect out of reach — the two
    // things its admin actually needs.
    if (integration.status === "connected" && integration.events.status === "never_received") {
      return (
        <SlackSetupWizard
          accountId={accountId}
          projects={projects}
          start={{ kind: "resume", accountIntegrationId: integration.id }}
          onExit={() => {
            subview?.close();
          }}
        />
      );
    }
    const accessProjects = (excludedProjectId?: string) =>
      integration.bindings
        .filter((binding) => binding.projectId !== excludedProjectId)
        .map((binding) => ({
          projectId: binding.projectId,
          runtimeId: binding.runtimeId,
          workflowId: binding.workflowId,
        }));
    const actions: SlackDetailActions = {
      checkHealth: async () => {
        await checkHealth.mutateAsync({ accountIntegrationId: integration.id });
        await refresh();
      },
      rotateCredentials: async (input) => {
        await rotate.mutateAsync({ accountIntegrationId: integration.id, ...input });
        await refresh();
      },
      updateBinding: async (projectId, bindingRevision, input, reenable) => {
        const saved = await editBinding.mutateAsync({
          accountIntegrationId: integration.id,
          projectId,
          bindingRevision,
          reenable: reenable !== false,
          ...(reenable || {}),
          ...input,
        });
        // Acknowledge the sparse write in the exact read source before the next
        // row operation dispatches, even if the confirmation read is unavailable.
        await utils.directory.getAccountIntegration.cancel(detailInput);
        utils.directory.getAccountIntegration.setData(detailInput, (current) => {
          if (!current) return current;
          return {
            ...current,
            accessRevision: Math.max(current.accessRevision, saved.accessRevision),
            bindings: current.bindings.map((row) => {
              if (
                row.projectId !== projectId ||
                row.id !== saved.bindingId ||
                row.bindingRevision > saved.bindingRevision
              )
                return row;
              const runtimeName =
                input.runtimeId === undefined || input.runtimeId === row.runtimeId
                  ? row.runtimeName
                  : (utils.runtime.listForProject
                      .getData({ projectId })
                      ?.find((option) => option.id === input.runtimeId)?.name ?? null);
              const workflowName =
                input.workflowId === undefined || input.workflowId === row.workflowId
                  ? row.workflowName
                  : (utils.workflow.list
                      .getData({ projectId })
                      ?.find((option) => option.id === input.workflowId)?.name ?? input.workflowId);
              return {
                ...row,
                ...input,
                runtimeName,
                workflowName,
                bindingRevision: saved.bindingRevision,
                ...(reenable
                  ? { disabledAt: null, disabledReason: null, status: "enabled" as const }
                  : {}),
              };
            }),
          };
        });
        await refresh();
      },
      checkPair: (projectId, runtimeId, workflowId) =>
        utils.directory.checkBindingPair.fetch(
          {
            accountIntegrationId: integration.id,
            projectId,
            runtimeId,
            workflowId,
          },
          { staleTime: 0 },
        ),
      bindingSource: (projectId) => ({
        confirm: bindingConfirmation.confirm,
        source: {
          ...bindingConfirmation.source,
          read: () => bindingConfirmation.source.read()?.find((row) => row.projectId === projectId),
        },
      }),
      loadProjectOptions,
      addProject: async (input: SlackBindingInput) => {
        try {
          await grantProject.mutateAsync({
            accountIntegrationId: integration.id,
            projectId: input.projectId,
            accessRevision: integration.accessRevision,
            binding: {
              runtimeId: input.runtimeId,
              workflowId: input.workflowId,
              taskNotificationsEnabled: input.taskNotificationsEnabled,
            },
          });
          await refresh();
        } catch (error) {
          if (
            error instanceof Error &&
            error.message.includes("slack_binding_configuration_required")
          ) {
            throw new SlackBindingConfigurationError();
          }
          throw error;
        }
      },
      previewRemoval: async (projectId) => {
        const preview = await utils.directory.previewIntegrationAccess.fetch({
          accountIntegrationId: integration.id,
          mode: "selected_projects",
          projects: accessProjects(projectId),
        });
        const affected = preview.affected.find((row) => row.projectId === projectId);
        if (!affected) throw new Error(`The access preview does not include project ${projectId}`);
        return affectedPreview(integration.id, "slack", preview.accessRevision, affected);
      },
      confirmRemoval: async (preview) => {
        try {
          await revokeProject.mutateAsync({
            accountIntegrationId: integration.id,
            projectId: preview.projectId,
            accessRevision: preview.accessRevision,
          });
          await refresh();
        } catch (error) {
          if (error instanceof Error && error.message.includes("integration_access_changed")) {
            throw new StaleIntegrationAccessError();
          }
          throw error;
        }
      },
      disconnect: async () => {
        await disconnect.mutateAsync({ accountIntegrationId: integration.id });
        await refresh();
      },
    };
    return (
      <SlackConnectionDetailView
        selfServeClaim={selfServeClaim}
        defaultProject={defaultProject}
        failureStatus={failureStatus}
        integration={integration}
        projects={projects}
        actions={actions}
        identities={
          <SlackIdentityManager
            accountId={accountId}
            accountIntegrationId={integration.id}
            workspaceLabel={integration.workspaceName ?? integration.workspaceId}
          />
        }
      />
    );
  }

  const accessActions = (
    provider: "mcp" | "github_app" | "gitlab_bot",
  ): IntegrationAccessActions => ({
    accessSource: {
      read: accessConfirmation.source.read,
      refresh: accessConfirmation.confirm,
    },
    previewAccess: async ({ mode, projectIds }) => {
      const selectedProjectIds = mode === "all_projects" ? [] : projectIds;
      const preview = await utils.directory.previewIntegrationAccess.fetch(
        {
          accountIntegrationId: integration.id,
          mode,
          projects: selectedProjectIds.map((projectId) => ({
            projectId,
            runtimeId: null,
            workflowId: null,
          })),
        },
        { staleTime: 0 },
      );
      return {
        accessRevision: preview.accessRevision,
        affected: preview.affected.map((affected) =>
          affectedPreview(integration.id, provider, preview.accessRevision, affected),
        ),
      };
    },
    saveAccess: async ({ mode, projectIds, accessRevision }) => {
      try {
        const selectedProjectIds = mode === "all_projects" ? [] : projectIds;
        const saved = await setAccess.mutateAsync({
          accountIntegrationId: integration.id,
          mode,
          projects: selectedProjectIds.map((projectId) => ({
            projectId,
            runtimeId: null,
            workflowId: null,
          })),
          accessRevision,
        });
        // A queued edit must see the acknowledged policy even if React's
        // observer or the confirmation read has not delivered it yet.
        await utils.directory.getAccountIntegration.cancel(detailInput);
        utils.directory.getAccountIntegration.setData(detailInput, (current) =>
          current && current.accessRevision <= saved.accessRevision
            ? {
                ...current,
                accessMode: mode,
                grantedProjectIds: [...selectedProjectIds],
                accessRevision: saved.accessRevision,
              }
            : current,
        );
        await refresh();
      } catch (error) {
        if (error instanceof Error && error.message.includes("integration_access_changed")) {
          throw new StaleIntegrationAccessError();
        }
        throw error;
      }
    },
  });

  if (integration.provider === "github_app") {
    const githubActions: GithubAppDetailActions = {
      ...accessActions("github_app"),
      refreshCoverage: async () => {
        try {
          return await refreshGithubApp.mutateAsync({ integrationId: integration.id });
        } finally {
          await refresh();
        }
      },
      remove: async () => {
        await removeGithubApp.mutateAsync({ integrationId: integration.id });
        await Promise.all([
          utils.directory.listAccountIntegrations.invalidate({ accountId }),
          utils.directory.listProjectIntegrations.invalidate(),
        ]);
        toast.success("Installation removed");
        subview?.close();
      },
    };
    return (
      <GithubAppDetailView
        integration={integration}
        projects={projects}
        actions={githubActions}
        failureStatus={failureStatus}
      />
    );
  }

  if (integration.provider === "gitlab_bot") {
    const botActions: GitlabBotDetailActions = {
      ...accessActions("gitlab_bot"),
      refresh: async () => {
        try {
          return await refreshGitlabBot.mutateAsync({ integrationId: integration.id });
        } finally {
          await refresh();
        }
      },
      remove: async () => {
        await removeGitlabBot.mutateAsync({ integrationId: integration.id });
        await Promise.all([
          utils.directory.listAccountIntegrations.invalidate({ accountId }),
          utils.directory.listProjectIntegrations.invalidate(),
        ]);
        toast.success("GitLab bot removed");
        subview?.close();
      },
    };
    return (
      <GitlabBotDetailView
        integration={integration}
        projects={projects}
        actions={botActions}
        failureStatus={failureStatus}
      />
    );
  }

  const actions: McpDetailActions = {
    ...accessActions("mcp"),
    connectOAuth: async () => {
      const result = await initiateOAuth.mutateAsync({ id: integration.id, accountId });
      window.location.assign(result.authorizationUrl);
    },
    revokeOAuth: async () => {
      await revokeOAuth.mutateAsync({ id: integration.id, accountId });
      await refresh();
    },
    reconnectIntegration: async () => {
      if (integration.lifecycleRevision == null)
        throw new Error(`Connection ${integration.id} has no lifecycle revision to reconnect from`);
      try {
        await reconnect.mutateAsync({
          accountIntegrationId: integration.id,
          lifecycleRevision: integration.lifecycleRevision,
        });
        await refresh();
      } catch (error) {
        if (error instanceof Error && error.message.includes("integration_lifecycle_changed")) {
          await refresh();
        }
        throw error;
      }
    },
    editServer: async (input: McpServerFormInput) => {
      await updateMcp.mutateAsync({ id: integration.id, accountId, ...input });
      await refresh();
    },
    disconnect: async () => {
      await disconnect.mutateAsync({ accountIntegrationId: integration.id });
      await refresh();
    },
    removeServer: async () => {
      await deleteMcp.mutateAsync({ id: integration.id, accountId });
      await utils.directory.listAccountIntegrations.invalidate({ accountId });
      await utils.directory.listProjectIntegrations.invalidate();
      subview?.close();
    },
  };
  return (
    <McpConnectionDetailView
      integration={integration}
      projects={projects}
      actions={actions}
      failureStatus={failureStatus}
    />
  );
}

export function AccountIntegrationsSettings({
  accountId,
  accountSlug,
  myRole,
}: {
  accountId: string;
  accountSlug: string;
  myRole: string;
}) {
  const subview = useSettingsSubview();
  const listQuery = trpc.directory.listAccountIntegrations.useQuery({ accountId });
  // Member-safe: provider and health only. Detail is an admin read on open.
  const patQuery = trpc.accountGitPat.list.useQuery({ accountId });
  const projectsQuery = trpc.project.listForAccount.useQuery({ accountId });
  const canManage = myRole === "owner" || myRole === "admin";
  const projects = useMemo<IntegrationProjectOption[]>(
    () =>
      (projectsQuery.data ?? []).map((project) => ({
        id: project.id,
        slug: project.slug,
        repoUrl: project.repoUrl,
      })),
    [projectsQuery.data],
  );
  const projectSlugs = useMemo(
    () => new Map(projects.map((project) => [project.id, project.slug])),
    [projects],
  );
  const integrations = useMemo(
    () => [
      ...(listQuery.data ?? []).flatMap((row) => {
        const integration = summaryView(row, projects.length, projectSlugs);
        return integration ? [integration] : [];
      }),
      ...(patQuery.data ?? []).map((row): GitPatIntegrationView => ({
        id: row.id,
        provider: "git_pat",
        gitProvider: row.gitProvider,
        status: row.status,
      })),
    ],
    [listQuery.data, patQuery.data, projectSlugs, projects.length],
  );

  // A deep link (`openOrgSettings(slug, "integrations", {integrationId})`)
  // scrolls to its row and highlights it once the list has it, then clears the
  // focus so the same link fires again later.
  const modal = useSettingsModalOptional();
  const focusIntegrationId =
    modal?.target?.kind === "org" ? (modal.target.integrationId ?? null) : null;
  const connectFocus = modal?.target?.kind === "org" ? modal.target.githubAppConnect : undefined;
  useEffect(() => {
    if (!connectFocus || !subview || !canManage) return;
    subview.open({
      isolateCovered: true,
      title: "Connect existing installation",
      content: (
        <GithubAppConnectSubview
          accountId={accountId}
          accountSlug={accountSlug}
          installationHint={connectFocus.installationHint}
          onDone={() => {
            subview.close();
          }}
        />
      ),
    });
    modal?.clearOrgFocus();
  }, [connectFocus, subview, canManage, accountId, accountSlug, modal]);
  const [highlightedId, setHighlightedId] = useState<string | null>(null);
  const focusReady =
    focusIntegrationId !== null &&
    integrations.some((integration) => integration.id === focusIntegrationId);
  useEffect(() => {
    if (!focusIntegrationId || !focusReady) return;
    // After paint, so the row exists to scroll to.
    const frame = requestAnimationFrame(() => {
      setHighlightedId(focusIntegrationId);
      document
        .querySelector(`[data-integration-id="${CSS.escape(focusIntegrationId)}"]`)
        ?.scrollIntoView({ block: "center" });
      modal?.clearOrgFocus();
    });
    return () => {
      cancelAnimationFrame(frame);
    };
  }, [focusIntegrationId, focusReady, modal]);
  useEffect(() => {
    if (!highlightedId) return;
    const timer = setTimeout(() => {
      setHighlightedId(null);
    }, 2000);
    return () => {
      clearTimeout(timer);
    };
  }, [highlightedId]);

  const closeSubview = (): void => {
    subview?.close();
  };

  const openDetail = (integrationId: string, title: string): void => {
    subview?.open({
      isolateCovered: true,
      title,
      content: (
        <IntegrationDetailSubview
          accountId={accountId}
          integrationId={integrationId}
          projects={projects}
        />
      ),
    });
  };

  // One title for all six steps: the sequence advances inside the subview, so a
  // per-step title would rename the pane under the admin five times.
  const openWizard = (start: SlackWizardStart): void => {
    subview?.open({
      isolateCovered: true,
      title: "Connect Slack",
      content: (
        <SlackSetupWizard
          accountId={accountId}
          projects={projects}
          start={start}
          onExit={closeSubview}
        />
      ),
    });
  };

  return (
    <AccountIntegrationListView
      renderFailureStatus={(integrationId, healthyChip) => (
        <ExternalFailureStatus integrationId={integrationId} healthy={healthyChip} />
      )}
      integrations={integrations}
      isLoading={listQuery.isLoading || projectsQuery.isLoading}
      suppressEmpty={patQuery.isLoading || patQuery.isError}
      patListStatus={
        <>
          {canManage ? <GitPatCreateFenceNotice accountId={accountId} /> : null}
          {patQuery.isLoading ? (
            <p
              role="status"
              className="mt-3 flex items-center gap-2 text-12 text-[var(--t3)]"
              data-testid="settings-git-pat-list-loading"
            >
              <Spinner className="size-3" />
              Loading personal access tokens…
            </p>
          ) : patQuery.isError ? (
            <SettingsAttentionCallout
              className="mt-3 text-13 text-tone-attention-text"
              data-testid="settings-git-pat-list-error"
            >
              <span className="flex flex-wrap items-center justify-between gap-2">
                Personal access tokens could not be loaded.
                <button
                  type="button"
                  className="btn btn-ghost"
                  disabled={patQuery.isFetching}
                  onClick={() => {
                    void patQuery.refetch();
                  }}
                  data-testid="settings-git-pat-list-retry"
                >
                  Retry
                </button>
              </span>
            </SettingsAttentionCallout>
          ) : null}
        </>
      }
      canManage={canManage}
      highlightedIntegrationId={highlightedId}
      onConnectSlack={() => {
        if (!canManage) return;
        openWizard({ kind: "connect" });
      }}
      onAddMcp={() => {
        if (!canManage) return;
        subview?.open({
          isolateCovered: true,
          title: "Add MCP server",
          content: <McpConnectionSubview accountId={accountId} onDone={closeSubview} />,
        });
      }}
      onAddGithubApp={() => {
        if (!canManage) return;
        subview?.open({
          isolateCovered: true,
          title: "Install GitHub App",
          content: (
            <GithubAppInstallSubview
              accountId={accountId}
              accountSlug={accountSlug}
              onDone={closeSubview}
            />
          ),
        });
      }}
      onAddGitlabInstance={() => {
        if (!canManage) return;
        subview?.open({
          isolateCovered: true,
          title: "Add GitLab instance",
          content: <GitlabInstanceSubview accountId={accountId} onDone={closeSubview} />,
        });
      }}
      onAddGitlabBot={() => {
        if (!canManage) return;
        subview?.open({
          isolateCovered: true,
          title: "Add GitLab bot",
          content: (
            <GitlabBotAddSubview accountId={accountId} projects={projects} onDone={closeSubview} />
          ),
        });
      }}
      onAddGitPat={() => {
        if (!canManage) return;
        subview?.open({
          isolateCovered: true,
          title: "Add Git personal access token",
          content: <GitPatAddSubview accountId={accountId} onDone={closeSubview} />,
        });
      }}
      onManage={(integration) => {
        if (!canManage) return;
        if (integration.provider === "git_pat") {
          subview?.open({
            isolateCovered: true,
            title: `${gitPatName(integration.gitProvider)} · ${gitPatShortId(integration.id)}`,
            content: <GitPatDetailSubview accountId={accountId} integrationId={integration.id} />,
          });
          return;
        }
        openDetail(
          integration.id,
          integration.provider === "slack"
            ? `Slack · ${integration.workspaceName ?? integration.workspaceId}`
            : integration.provider === "gitlab_instance"
              ? `GitLab instance · ${integration.host}`
              : integration.provider === "github_app"
                ? `GitHub App · ${integration.targetLogin}`
                : integration.provider === "gitlab_bot"
                  ? `GitLab bot · @${integration.botLogin}`
                  : integration.alias,
        );
      }}
    />
  );
}
