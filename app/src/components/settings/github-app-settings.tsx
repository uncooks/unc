"use client";
import { useRequestErrorMessage } from "@/hooks/use-request-error-message";
import { TransportError } from "@/lib/server-reachability";
import { errorText } from "@/lib/error-text";
import { useEditorSubmission } from "@/hooks/use-editor-submission";
import { PendingIcon } from "@/components/ui/pending-icon";
import { RefreshCw, Link2 } from "lucide-react";

import { GithubAppPrivateInstallHint } from "@/components/github-app-visibility";
import { useSearchParams } from "next/navigation";
import { ControlHint } from "@/components/ui/control-hint";
import { Radio } from "@/components/ui/radio";
import { cn } from "@/lib/utils";
import { reconnectForgeLink } from "./linked-accounts-settings";
import { useState } from "react";
import { toast } from "sonner";
import { trpc } from "@/components/providers";
import {
  SettingsFormActions,
  SettingsLoading,
  SettingsRow,
  SettingsSection,
} from "@/components/ui/settings";
import { useNow } from "@/hooks/use-now";
import { formatRelativeAgo } from "@/lib/relative-time";
import {
  DisconnectControl,
  GithubAppCapabilityWarning,
  githubAppCapabilityGap,
  IntegrationProjectAccessSection,
  integrationStatusPresentation,
  IntegrationStatus,
  type FailureStatusSlot,
  type GithubAppIntegrationView,
  type IntegrationAccessActions,
  type IntegrationProjectOption,
} from "./integration-settings-views";

/** Org Integrations with a `githubApp` return code; without a slug it lands on `/home`. */
export function githubAppReturnUrl(accountSlug: string | null, code: string): string {
  const query = new URLSearchParams();
  if (accountSlug) {
    query.set("accountSlug", accountSlug);
    query.set("settings", "org-integrations");
  }
  query.set("githubApp", code);
  return `/home?${query.toString()}`;
}

/** Re-links GitHub and returns to org Integrations with `linked` or `link_failed`. */
export function reconnectGithubForInstall(accountSlug: string | null): Promise<string | null> {
  return reconnectForgeLink("github", {
    callbackURL: githubAppReturnUrl(accountSlug, "linked"),
    errorCallbackURL: githubAppReturnUrl(accountSlug, "link_failed"),
  }).then((failure) => failure?.message ?? null);
}

/** Return codes cross a URL, so the copy is keyed by code and never echoes a payload. */
export function githubAppReturnMessage(
  code: string,
  login: string | null,
): { tone: "success" | "info" | "error"; message: string } {
  switch (code) {
    case "connect":
      return {
        tone: "info",
        message: "Installed on GitHub. Choose the unc organization to connect it to.",
      };
    case "installed":
      return {
        tone: "success",
        message: login ? `GitHub App installed on ${login}.` : "GitHub App installed.",
      };
    case "install_requested":
      return {
        tone: "info",
        message:
          "Sent to the GitHub owners for approval. After they approve, use Connect existing installation in Org settings > Integrations.",
      };
    case "linked":
      return {
        tone: "info",
        message: "GitHub linked. Open Add integration > GitHub App to install.",
      };
    case "invalid_state":
      return {
        tone: "error",
        message:
          "The install link expired or was already used. Start again from Add integration > GitHub App.",
      };
    case "forbidden":
      return {
        tone: "error",
        message: "Only organization owners and admins can install the GitHub App.",
      };
    case "not_configured":
      return {
        tone: "error",
        message: "The GitHub App is not set up on this instance. Ask an instance admin.",
      };
    case "invalid_installation":
      return {
        tone: "error",
        message:
          "GitHub did not return an installation. Start again from Add integration > GitHub App.",
      };
    case "link_required":
      return { tone: "error", message: "Link your GitHub account, then retry." };
    case "link_reauth":
      return {
        tone: "error",
        message: "GitHub rejected your linked account's token. Reconnect GitHub, then retry.",
      };
    case "link_failed":
      return {
        tone: "error",
        message:
          "GitHub could not be reconnected. Reconnect with the GitHub account that is already linked.",
      };
    case "installation_not_accessible":
      return {
        tone: "error",
        message:
          "Your GitHub account can't access that installation. Ask an owner of that GitHub account to install it.",
      };
    case "verification_failed":
      return {
        tone: "error",
        message: "GitHub could not be reached to verify the installation. Try again.",
      };
    case "bound_elsewhere":
      return {
        tone: "error",
        message: "This installation is bound to another unc organization. Remove it there first.",
      };
    case "sync_conflict":
      return {
        tone: "error",
        message: "The installation changed on GitHub during setup. Start the install again.",
      };
    default:
      return {
        tone: "error",
        message:
          "The GitHub App could not be installed. Start again from Add integration > GitHub App.",
      };
  }
}

/** The link_reauth toast with the Reconnect GitHub action expires after 20 seconds. */
export const GITHUB_APP_REAUTH_TOAST_MS = 20_000;

/** Shows the return toast; `link_reauth` carries the Reconnect GitHub action. */
export function showGithubAppReturnToast(
  code: string,
  login: string | null,
  accountSlug: string | null,
): void {
  const { tone, message } = githubAppReturnMessage(code, login);
  if (code === "link_reauth") {
    toast.error(message, {
      duration: GITHUB_APP_REAUTH_TOAST_MS,
      action: {
        label: "Reconnect GitHub",
        onClick: () => {
          void reconnectGithubForInstall(accountSlug).then((failure) => {
            if (failure !== null)
              toast.error(`${githubAppReturnMessage("link_failed", null).message} (${failure})`);
          });
        },
      },
    });
    return;
  }
  if (tone === "success") toast.success(message);
  else if (tone === "info") toast.info(message);
  else toast.error(message);
}

export function GithubAppInstallSubview({
  accountId,
  accountSlug,
  onDone,
}: {
  accountId: string;
  accountSlug: string;
  onDone: () => void;
}) {
  const [connecting, setConnecting] = useState(false);
  const status = trpc.accountGithubApp.installStatus.useQuery({ accountId });
  const start = trpc.accountGithubApp.startInstall.useMutation();
  const [linking, setLinking] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (connecting)
    return (
      <GithubAppConnectSubview accountId={accountId} accountSlug={accountSlug} onDone={onDone} />
    );
  if (status.isLoading) return <SettingsLoading />;
  const appConfigured = status.data?.appConfigured ?? false;
  const githubLinked = status.data?.githubLinked ?? false;
  const description = !appConfigured
    ? "An instance admin must create the GitHub App first."
    : !githubLinked
      ? "Link your GitHub account first. unc uses it to check that you can access the installation."
      : "GitHub opens. Pick the account and repositories, then you return here.";

  return (
    <form
      className="settings-col flex flex-col"
      data-testid="settings-github-app-install"
      onSubmit={(event) => {
        event.preventDefault();
        setError(null);
        if (!githubLinked) {
          setLinking(true);
          void reconnectGithubForInstall(accountSlug).then((failure) => {
            if (failure === null) return;
            setLinking(false);
            setError(`GitHub linking could not be started: ${failure}`);
          });
          return;
        }
        void start.mutateAsync({ accountId }).then(
          (result) => {
            window.location.assign(result.url);
          },
          (failure: Error) => {
            setError(
              failure.message === "github_app_not_configured"
                ? githubAppReturnMessage("not_configured", null).message
                : `The GitHub App install could not start: ${failure.message}`,
            );
          },
        );
      }}
    >
      <SettingsSection title="GitHub App" description={description} />
      <GithubAppPrivateInstallHint creation={status.data?.appCreation} />
      {error ? (
        <p role="alert" className="mt-3 text-12 text-destructive">
          {error}
        </p>
      ) : null}
      {appConfigured ? (
        <SettingsFormActions
          submitLabel={githubLinked ? "Install on GitHub" : "Link GitHub"}
          submitTestId="settings-github-app-install-submit"
          pending={start.isPending || start.isSuccess || linking}
          onCancel={onDone}
        >
          <button
            type="button"
            className="btn btn-ghost"
            onClick={() => {
              setConnecting(true);
            }}
            data-testid="settings-github-app-connect-existing"
          >
            Connect existing installation
          </button>
        </SettingsFormActions>
      ) : (
        <div className="mt-4 flex justify-end">
          <button type="button" className="btn btn-ghost" onClick={onDone}>
            Cancel
          </button>
        </div>
      )}
    </form>
  );
}

export interface GithubAppDetailActions extends IntegrationAccessActions {
  /** Rejects with the server's code as the message: `coverage_changed`, `github_unreachable`, `uninstalled`. */
  refreshCoverage: () => Promise<{ repoCount: number; suspended: boolean }>;
  remove: () => Promise<void>;
}

function repositoryCount(count: number): string {
  return count === 1 ? "1 repository" : `${String(count)} repositories`;
}

export function githubAppRefreshErrorMessage(code: string): string {
  switch (code) {
    case "coverage_changed":
      return "Coverage changed on GitHub while refreshing. Try again.";
    case "github_unreachable":
      return "GitHub could not be reached. The installation covers no repositories until a refresh succeeds.";
    case "uninstalled":
      return "Uninstalled on GitHub. Projects can't use it. Remove it, or install the App again from Add integration > GitHub App.";
    default:
      return "Coverage could not be refreshed. Try again.";
  }
}

function Callout({
  tone,
  testId,
  children,
}: {
  tone: "attention" | "error";
  testId?: string;
  children: React.ReactNode;
}) {
  return (
    <div
      data-testid={testId}
      className={
        tone === "attention"
          ? "rounded-8 bg-[var(--tone-attention-soft)] p-3 text-13 text-[var(--tone-attention)]"
          : "rounded-8 bg-[var(--tone-error-soft)] p-3 text-13 text-[var(--tone-error-text)]"
      }
      role="status"
    >
      {children}
    </div>
  );
}

export function GithubAppDetailView({
  integration,
  projects,
  actions,
  failureStatus,
  now: fixedNow,
}: {
  integration: GithubAppIntegrationView;
  projects: readonly IntegrationProjectOption[];
  actions: GithubAppDetailActions;
  /** Degraded in place of the healthy Health chip, with Retry. */
  failureStatus?: FailureStatusSlot;
  /** Pins the clock for "Last synced"; the live view ticks every minute. */
  now?: Date;
}) {
  const liveNow = useNow(60_000);
  const now = fixedNow ?? liveNow;
  const [refreshing, setRefreshing] = useState(false);
  const [removing, setRemoving] = useState(false);
  const uninstalled = integration.status === "uninstalled";
  const suspended = integration.status === "suspended";
  const syncFailed = integration.status === "sync_failed";
  const target = `${integration.targetLogin} (${integration.targetType === "Organization" ? "organization" : "user"})`;

  const refresh = (): void => {
    setRefreshing(true);
    void actions
      .refreshCoverage()
      .then(
        (result) => {
          toast.success(
            result.suspended
              ? "Details refreshed"
              : `Coverage refreshed: ${repositoryCount(result.repoCount)}`,
          );
        },
        (failure: Error) => {
          toast.error(githubAppRefreshErrorMessage(failure.message));
        },
      )
      .finally(() => {
        setRefreshing(false);
      });
  };

  return (
    <div className="flex flex-col gap-8" data-testid="settings-github-app-detail">
      {uninstalled ? (
        <Callout tone="error">
          Uninstalled on GitHub. Projects can&apos;t use it. Remove it, or install the App again
          from Add integration &gt; GitHub App.
        </Callout>
      ) : suspended ? (
        <Callout tone="attention">
          {integrationStatusPresentation("suspended", "github_app").reason}{" "}
          <a
            className="underline underline-offset-2"
            href={integration.settingsUrl}
            target="_blank"
            rel="noreferrer"
          >
            Open on GitHub
          </a>
        </Callout>
      ) : null}
      {!uninstalled && githubAppCapabilityGap(integration) ? (
        <Callout tone="attention" testId="settings-github-app-capability-callout">
          <GithubAppCapabilityWarning integration={integration} />
        </Callout>
      ) : null}
      <SettingsSection
        title="Installation"
        action={
          uninstalled ? undefined : (
            <a
              className="btn btn-ghost"
              href={integration.settingsUrl}
              target="_blank"
              rel="noreferrer"
              data-testid="settings-github-app-open"
            >
              Open on GitHub
            </a>
          )
        }
      >
        <div className="settings-col">
          <SettingsRow label="Account">{target}</SettingsRow>
          <SettingsRow label="Repository access">
            {integration.repositorySelection === "all"
              ? "All repositories"
              : "Selected repositories"}
          </SettingsRow>
          <SettingsRow label="Health">
            <IntegrationStatus
              status={integration.status}
              provider="github_app"
              failureStatus={failureStatus}
            />
          </SettingsRow>
        </div>
      </SettingsSection>
      {uninstalled ? null : (
        <SettingsSection
          title="Repositories"
          data-testid="settings-github-app-repositories"
          action={
            <div className="flex items-center gap-3">
              {integration.coverageSyncedAt ? (
                <span className="text-12 text-[var(--t3)]">
                  Last synced {formatRelativeAgo(new Date(integration.coverageSyncedAt), now)}
                </span>
              ) : null}
              <button
                type="button"
                className="btn btn-ghost"
                disabled={refreshing}
                onClick={refresh}
                data-testid="settings-github-app-refresh"
              >
                <PendingIcon pending={refreshing} icon={RefreshCw} className="size-4" />
                {suspended ? "Refresh details" : "Refresh coverage"}
              </button>
            </div>
          }
        >
          {syncFailed ? (
            <div className="mb-3">
              <Callout tone="error">
                The last sync failed. This installation covers no repositories until Refresh
                coverage succeeds.
              </Callout>
            </div>
          ) : null}
          {integration.repositories.length === 0 ? (
            <p className="text-13 text-[var(--t3)]">No repositories selected on GitHub</p>
          ) : (
            <>
              <p className="mb-2 text-12 text-[var(--t3)]">
                {repositoryCount(integration.repositories.length)}
                {syncFailed ? ", not in use until a refresh succeeds" : null}
              </p>
              <div
                className="settings-col flex max-h-72 flex-col overflow-y-auto py-1"
                data-testid="settings-github-app-repository-list"
              >
                {integration.repositories.map((name) => (
                  <span
                    key={name}
                    className="shrink-0 truncate px-2 py-1 font-mono text-13"
                    title={name}
                  >
                    {name}
                  </span>
                ))}
              </div>
            </>
          )}
        </SettingsSection>
      )}
      {uninstalled ? null : (
        <IntegrationProjectAccessSection
          integrationName={`GitHub App · ${integration.targetLogin}`}
          provider="github_app"
          accessMode={integration.accessMode}
          selectedProjectIds={integration.selectedProjectIds}
          accessRevision={integration.accessRevision}
          projects={projects}
          actions={actions}
        />
      )}
      <SettingsSection
        title="Remove installation"
        description={
          uninstalled
            ? "Deletes this uninstalled installation and its project access from unc."
            : `Unbinds ${integration.targetLogin} from unc and deletes its project access. The App stays installed on GitHub and keeps sending events until you uninstall it there. To bind it again, use Add integration > GitHub App.`
        }
        action={
          <DisconnectControl
            title={`Remove ${integration.targetLogin}?`}
            description="Projects lose this installation's tokens. Existing tasks and history stay."
            confirmLabel="Remove installation"
            pending={removing}
            testId="settings-github-app-remove"
            onConfirm={async () => {
              setRemoving(true);
              try {
                await actions.remove();
              } finally {
                setRemoving(false);
              }
            }}
          />
        }
      />
    </div>
  );
}

/** Shared by the organization subview and the onboarding Git step. */
export function GithubAppConnectSubview({
  accountId,
  accountSlug,
  installationHint,
  onDone,
  onboarding = false,
  hideCancel = false,
  beforeRedirect,
}: {
  accountId: string;
  accountSlug?: string;
  installationHint?: string;
  onDone: () => void;
  onboarding?: boolean;
  hideCancel?: boolean;
  beforeRedirect?: () => Promise<boolean>;
}) {
  const requestErrorMessage = useRequestErrorMessage();
  const params = useSearchParams();
  const utils = trpc.useUtils();
  const status = trpc.accountGithubApp.installStatus.useQuery({ accountId });
  const org = trpc.account.listMine.useQuery();
  const installations = trpc.accountGithubApp.listAvailableInstallations.useQuery(
    { accountId },
    {
      enabled: status.data?.appConfigured === true && status.data.githubLinked,
      staleTime: 0,
      retry: false,
    },
  );
  const connect = trpc.accountGithubApp.connectInstallation.useMutation();
  const submission = useEditorSubmission(`github-installation:${accountId}`);
  const pending = submission.asyncProps["data-async"] === "saving";
  const [selected, setSelected] = useState(installationHint ?? "");
  const [error, setError] = useState<string | null>(null);
  const [linking, setLinking] = useState(false);
  const code =
    error ??
    requestErrorMessage(installations.error) ??
    (params.get("linkError") ? "link_failed" : undefined);
  const needsLink =
    status.data?.githubLinked === false || code === "link_required" || code === "link_reauth";
  const selectedRow = installations.data?.find((row) => row.id === selected);
  const slug = accountSlug ?? org.data?.find((row) => row.id === accountId)?.slug;
  const returnQuery = new URLSearchParams({ githubApp: "connect" });
  if (!onboarding) {
    returnQuery.set("settings", "org-integrations");
    if (accountSlug) returnQuery.set("accountSlug", accountSlug);
  }
  if (installationHint) returnQuery.set("installationId", installationHint);
  const callbackURL = `${onboarding ? "/onboarding" : "/home"}?${returnQuery.toString()}`;
  if (status.isLoading) return <SettingsLoading />;
  return (
    <div className="settings-col flex flex-col gap-3" data-testid="settings-github-app-connect">
      <SettingsSection
        title="Connect existing installation"
        description="Installed on GitHub. Choose the unc organization to connect it to."
      />
      <p className="text-13 text-t2">
        Connect to unc organization: <strong>{slug ?? "Loading organization…"}</strong>
      </p>
      {status.error ? (
        requestErrorMessage(status.error) ? (
          <p role="alert" className="text-13 text-destructive">
            Could not load installation setup. Try again.
          </p>
        ) : null
      ) : !status.data?.appConfigured ? (
        <p role="alert" className="text-13 text-destructive">
          An instance admin must create the GitHub App first.
        </p>
      ) : needsLink ? (
        <>
          <p className="text-13 text-t3">
            Link your GitHub account first. unc uses it to check that you can access the
            installation.
          </p>
        </>
      ) : installations.isLoading ? (
        <SettingsLoading />
      ) : installations.error ? null : (
        <fieldset className="flex flex-col gap-2">
          <legend className="mb-2 text-13">GitHub installation</legend>
          {installationHint &&
          installations.data &&
          !installations.data.some((row) => row.id === installationHint) ? (
            <p role="alert" className="text-13 text-destructive">
              Your GitHub account cannot access the returned installation.
              {installations.data.some((row) => !row.boundElsewhere)
                ? " Choose an accessible installation below."
                : null}
            </p>
          ) : null}
          {(installations.data ?? []).map((row) => (
            <ControlHint
              key={row.id}
              hint={row.boundElsewhere ? "Bound to another organization" : null}
              focusLabel={`${row.login} ${row.type}`}
              className="w-full"
            >
              {(describedBy) => (
                <label
                  className={cn(
                    "flex w-full items-center gap-2 rounded-8 border border-line p-3 text-13",
                    row.boundElsewhere && "opacity-50",
                  )}
                >
                  <Radio
                    name="github-installation"
                    value={row.id}
                    checked={selected === row.id}
                    disabled={row.boundElsewhere}
                    aria-describedby={describedBy}
                    {...submission.asyncProps}
                    onChange={() => {
                      submission.changed();
                      setSelected(row.id);
                      setError(null);
                    }}
                  />
                  <span>
                    {row.login} <span className="text-t3">{row.type}</span>
                  </span>
                </label>
              )}
            </ControlHint>
          ))}
          {installations.data?.length === 0 ? (
            <p className="text-13 text-t3">
              No accessible installations. Install the App on GitHub, then retry.
            </p>
          ) : null}
        </fieldset>
      )}
      {code && !(needsLink && ["link_required", "link_reauth"].includes(code)) ? (
        <p role="alert" className="text-13 text-destructive">
          {githubAppReturnMessage(code, null).message}
        </p>
      ) : null}
      <div className="flex flex-wrap justify-end gap-2">
        {!hideCancel ? (
          <button type="button" className="btn btn-ghost" onClick={onDone} disabled={pending}>
            Cancel
          </button>
        ) : null}
        <button
          type="button"
          className="btn btn-ghost"
          disabled={installations.isFetching || pending}
          onClick={() => {
            setError(null);
            void status.refetch();
            if (status.data?.githubLinked) void installations.refetch();
          }}
        >
          Retry
        </button>
        {needsLink ? (
          <button
            type="button"
            className="btn btn-primary"
            disabled={linking}
            onClick={() => {
              setError(null);
              setLinking(true);
              void (async () => {
                if (beforeRedirect && !(await beforeRedirect())) {
                  setLinking(false);
                  return;
                }
                const failure = await reconnectForgeLink("github", {
                  callbackURL,
                  errorCallbackURL: `${callbackURL}&linkError=1`,
                });
                if (failure === null) return;
                setLinking(false);
                const message = requestErrorMessage(
                  failure.transport ? new TransportError(failure.message) : failure.message,
                );
                if (message) {
                  toast.error(`GitHub could not be reconnected: ${message}`);
                  setError("link_failed");
                }
              })().catch((failure: Error) => {
                setLinking(false);
                setError(requestErrorMessage(failure));
              });
            }}
          >
            {code === "link_reauth" ? "Reconnect GitHub" : "Link GitHub"}
          </button>
        ) : (
          <button
            type="button"
            className="btn btn-primary"
            data-testid="settings-github-app-connect-submit"
            disabled={
              !slug ||
              !selectedRow ||
              selectedRow.boundElsewhere ||
              needsLink ||
              !!installations.error ||
              pending ||
              installations.isFetching
            }
            onClick={() => {
              setError(null);
              submission.submit(async () => {
                try {
                  await connect.mutateAsync({ accountId, installationId: selected });
                  await Promise.all([
                    utils.directory.listAccountIntegrations.invalidate({ accountId }),
                    utils.accountGithubApp.listAvailableInstallations.invalidate({ accountId }),
                  ]);
                  if (submission.matches()) onDone();
                } catch (failure) {
                  setError(
                    requestErrorMessage(failure, (error) =>
                      errorText(error, "Could not connect GitHub App"),
                    ),
                  );
                  throw failure;
                }
              });
            }}
          >
            <PendingIcon pending={pending} icon={Link2} className="size-4" />
            Connect
            {slug ? ` to ${slug}` : ""}
          </button>
        )}
      </div>
    </div>
  );
}
