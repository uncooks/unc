"use client";
import { PendingIcon } from "@/components/ui/pending-icon";
import { Plus, RefreshCw } from "lucide-react";
import { useRequestErrorMessage } from "@/hooks/use-request-error-message";
import { TransportError } from "@/lib/server-reachability";
import { errorDetail } from "@/lib/error-text";
import { providerLabel } from "@/lib/sender-linking";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { Check, KeyRound } from "lucide-react";
import { GithubIcon, GitlabIcon } from "@/components/icons/forge";
import {
  githubAppRepositorySummary,
  gitlabBotSubtitle,
  gitlabBotPushablePaths,
} from "@/components/settings/integration-settings-views";
import { trpc } from "@/components/providers";
import { useStartGithubAppManifest } from "@/components/github-app-manifest";
import {
  GithubAppVisibility,
  GithubAppPrivateInstallHint,
  useGithubAppVisibility,
} from "@/components/github-app-visibility";
import { GitlabBotAddSubview } from "@/components/settings/gitlab-bot-settings";
import { GithubAppConnectSubview } from "@/components/settings/github-app-settings";
import { reconnectForgeLink } from "@/components/settings/linked-accounts-settings";
import { SettingsLoading, SettingsRow } from "@/components/ui/settings";
import { useServerHealth } from "@/components/settings/use-server-health";
import { Switch } from "@/components/ui/switch";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { TRPCClientError } from "@trpc/client";
import type { AppRouter } from "@/server/trpc/router";
import type { ConnectionInput } from "@/server/git/select-validation-credential";
import { useSealGitToken } from "@/hooks/use-seal-git-token";
import { useDebouncedValue } from "@/hooks/use-debounced-value";
import { inputErrors } from "@/lib/trpc-input-errors";
import { FieldError } from "@/components/ui/field-error";
import { slugFromRepositoryUrl } from "@/lib/slugify-handle";
import {
  GitTokenRow,
  RepoUrlRow,
  gitProviderFromUrl,
  repositoryUrlError,
  strictRepositoryUrl,
  useRepositoryCoverage,
} from "@/components/repository-fields";
import { RemoteSurfacesRetry } from "@/components/repository-cutover";
import {
  type ActionGuard,
  StaleRepositoryFormError,
  isMissingProcedure,
  useCutoverFence,
  useRemoteSurfaces,
} from "@/hooks/use-remote-surfaces";
import { isRepositoryRuntimeRequired, trpcErrorCode } from "@/lib/write-outcome";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Input } from "@/components/ui/input";
import {
  onboardingGithubExpiryStep,
  safeOnboardingRepositoryUrl,
  type OnboardingDraft,
  type OnboardingDraftPatch,
  type OnboardingStagedToken,
  type GithubOutcome,
  type OnboardingSources,
} from "@/lib/onboarding";

export function onboardingGithubMessage(outcome: GithubOutcome | null): string | null {
  if (!outcome) return null;
  const messages: Record<string, string> = {
    created: "GitHub App created.",
    invalid_state:
      outcome.step === "create"
        ? "This GitHub request expired. Create the App again."
        : "This install request expired or was already used. Install on GitHub again.",
    forbidden:
      outcome.step === "create"
        ? "Only an instance admin can create the GitHub App."
        : "Only organization owners and admins can install the GitHub App.",
    env_override: "This server has a GitHub App configured through environment variables.",
    already_configured: "A GitHub App is already configured.",
    github_exchange_failed:
      "GitHub could not return the App credentials. Check whether the App exists on GitHub before trying again.",
    link_required: "Link your GitHub account to check the installation.",
    link_reauth:
      "GitHub rejected your linked account's token. Reconnect GitHub, then install again.",
    link_failed:
      "GitHub could not be connected. Reconnect with the GitHub account already linked, or try linking again.",
    install_requested: "Waiting for the organization owners to approve the installation.",
    not_configured: "Create the GitHub App before installing it.",
    invalid_installation: "GitHub did not return an installation. Install on GitHub again.",
    installation_not_accessible:
      "Your GitHub account cannot access that installation. Ask an owner to approve it.",
    verification_failed: "GitHub could not verify the installation. Try again.",
    bound_elsewhere:
      "This installation belongs to another unc organization. Remove it there before trying again.",
    sync_conflict: "The installation changed during setup. Install on GitHub again.",
  };
  return messages[outcome.linkFailed ? "link_failed" : outcome.code] ?? null;
}
function ActionStep({
  n,
  title,
  description,
  disabled,
  done,
  children,
}: {
  n: number;
  title: string;
  description: string;
  disabled: boolean;
  done: boolean;
  children?: ReactNode;
}) {
  return (
    <div className={`flex items-start gap-3 py-3 ${disabled ? "text-t3" : "text-t1"}`}>
      <span className="flex size-7 shrink-0 items-center justify-center rounded-8 bg-bubble text-13">
        {done ? <Check className="size-4 text-[var(--tone-active)]" /> : n}
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex items-center justify-between gap-3 max-sm:flex-col max-sm:items-start">
          <div className="min-w-0">
            <p className="text-14 font-medium">{title}</p>
            <p className="text-13 text-t3">{description}</p>
          </div>
        </div>
        {children}
      </div>
    </div>
  );
}
function clearGithubConnectParams(params: URLSearchParams) {
  const nextParams = new URLSearchParams(params);
  nextParams.delete("githubApp");
  nextParams.delete("installationId");
  nextParams.delete("linkError");
  return nextParams.size ? `/onboarding?${nextParams.toString()}` : "/onboarding";
}
function GithubPanel({
  accountId,
  outcome,
  expiryStep,
  refresh,
  coveredIntegrationId,
  beforeRedirect,
}: {
  accountId: string;
  outcome: GithubOutcome | null;
  expiryStep: "create" | "install" | null;
  refresh: () => Promise<void>;
  coveredIntegrationId: string | null;
  beforeRedirect: () => Promise<boolean>;
}) {
  const requestErrorMessage = useRequestErrorMessage();
  const params = useSearchParams();
  const router = useRouter();
  const [connecting, setConnecting] = useState(params.get("githubApp") === "connect");
  const config = trpc.instanceAdmin.githubApp.get.useQuery();
  const status = trpc.accountGithubApp.installStatus.useQuery({ accountId });
  const integrations = trpc.directory.listAccountIntegrations.useQuery({ accountId });
  const start = useStartGithubAppManifest();
  const [isPublic, setPublic] = useGithubAppVisibility();
  const install = trpc.accountGithubApp.startInstall.useMutation();
  const [owner, setOwner] = useState<"user" | "organization">("user");
  const [login, setLogin] = useState("");
  const [linking, setLinking] = useState(false);
  const [error, setError] = useState<{ step: string; message: string } | null>(null);
  // A refusal of the organization login, shown under its input until it changes.
  const [loginError, setLoginError] = useState<string | null>(null);
  // From the Create click until the manifest request settles: the login it sends stays put.
  const [creating, setCreating] = useState(false);
  const configured = status.data?.appConfigured === true;
  const reauth =
    outcome?.step === "link" &&
    ["link_required", "link_reauth", "link_failed"].includes(outcome.code);
  const linked = status.data?.githubLinked === true && !reauth;
  const installation = integrations.data?.find(
    (i) => i.provider === "github_app" && i.status === "connected" && i.id === coveredIntegrationId,
  )?.githubApp;
  const hasApp = integrations.data?.some((i) => i.provider === "github_app");
  const message = onboardingGithubMessage(outcome);
  const outcomeError =
    !!outcome && !["created", "install_requested", "installed", "linked"].includes(outcome.code);
  const expiryNotice =
    expiryStep && (expiryStep !== "create" || !configured) ? (
      <p role="alert" className="mt-2 text-13 text-destructive">
        {onboardingGithubMessage({ step: expiryStep, code: "invalid_state" })}
      </p>
    ) : null;
  const inline = (step: string) => (
    <>
      {expiryStep === step ? (
        expiryNotice
      ) : outcome?.step === step && message ? (
        <p
          role={outcomeError ? "alert" : "status"}
          className={`mt-2 text-13 ${outcomeError ? "text-destructive" : "text-t2"}`}
        >
          {message}
        </p>
      ) : null}
      {error?.step === step ? (
        <p role="alert" className="mt-2 text-13 text-destructive wrap-anywhere">
          {error.message}
        </p>
      ) : null}
    </>
  );
  if (config.isLoading || status.isLoading || integrations.isLoading) return <SettingsLoading />;
  if (config.error || status.error || integrations.error) {
    const message =
      requestErrorMessage(config.error) ??
      requestErrorMessage(status.error) ??
      requestErrorMessage(integrations.error);
    return message ? (
      <p role="alert" className="text-destructive wrap-anywhere">
        {message}
      </p>
    ) : null;
  }
  if (connecting)
    return (
      <GithubAppConnectSubview
        onboarding
        hideCancel
        beforeRedirect={beforeRedirect}
        accountId={accountId}
        installationHint={params.get("installationId") ?? undefined}
        onDone={() => {
          setConnecting(false);
          router.replace(clearGithubConnectParams(params));
          void refresh();
        }}
      />
    );
  if (installation)
    return (
      <div
        className="flex min-w-0 items-center gap-3 py-3"
        data-testid="onboarding-github-installed"
      >
        <span className="flex size-7 shrink-0 items-center justify-center rounded-8 bg-bubble">
          <Check className="size-4 text-[var(--tone-active)]" />
        </span>
        <div className="min-w-0">
          <p className="text-13 text-t2">
            Installed on {installation.targetLogin}
            {installation.repositorySelection === "all" ? " · All repositories" : ""}
          </p>
          {installation.repositorySelection !== "all" ? (
            <p className="text-13 text-t3">
              {config.data?.configured ? config.data.name : "GitHub App"} ·{" "}
              {githubAppRepositorySummary(installation)}
            </p>
          ) : null}
        </div>
      </div>
    );
  const beginInstall = async () => {
    setError(null);
    try {
      if (!(await beforeRedirect())) return;
      const result = await install.mutateAsync({ accountId });
      window.location.assign(result.url);
    } catch (failure) {
      const message = requestErrorMessage(
        failure,
        (error) => `The installation could not be started: ${errorDetail(error)}`,
      );
      if (message) setError({ step: "install", message });
    }
  };
  return (
    <div>
      {hasApp ? (
        <p className="text-13 text-t3">Your App doesn&apos;t cover this repository yet.</p>
      ) : null}
      {!configured ? (
        <>
          <div className="flex min-w-0 flex-col gap-2 py-2">
            <span className="text-14">Create the App under</span>
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <ToggleGroup
                aria-label="Create the App under"
                className="max-w-full flex-wrap"
                value={[owner]}
                onValueChange={(values) => {
                  const value = values.at(-1);
                  if (value === "user" || value === "organization") setOwner(value);
                }}
                data-testid="github-app-owner"
              >
                <ToggleGroupItem value="user">My GitHub account</ToggleGroupItem>
                <ToggleGroupItem value="organization">Organization</ToggleGroupItem>
              </ToggleGroup>
              {owner === "organization" ? (
                <div className="min-w-0 flex-1 sm:max-w-56">
                  <Input
                    aria-label="GitHub organization"
                    placeholder="acme-inc"
                    value={login}
                    disabled={creating}
                    aria-invalid={loginError ? true : undefined}
                    aria-describedby={loginError ? "onboarding-github-login-error" : undefined}
                    data-testid="onboarding-github-login"
                    onChange={(e) => {
                      setLogin(e.target.value);
                      setLoginError(null);
                    }}
                  />
                  <FieldError id="onboarding-github-login-error" message={loginError} />
                </div>
              ) : null}
            </div>
            <p className="text-12 text-t3">
              GitHub creates the App in that account&apos;s or organization&apos;s settings. Org
              owners only.
            </p>
          </div>
          <GithubAppVisibility
            owner={
              owner === "organization" ? login.trim() || "this organization" : "my GitHub account"
            }
            isPublic={isPublic}
            onChange={setPublic}
          />
        </>
      ) : null}
      <ActionStep
        n={1}
        title="Create App"
        description={
          configured
            ? "GitHub App configured."
            : "GitHub opens with the settings filled in, then returns here."
        }
        disabled={false}
        done={configured}
      >
        {config.data?.configured && config.data.source === "db" ? (
          <div className="mt-2 text-13">
            <p className="text-t2" data-testid="onboarding-github-created-visibility">
              {config.data.createdPublic === true
                ? "Created as public"
                : "Created as private (owner only)"}
            </p>
            <p className="mt-1 text-t3">
              Visibility can be changed in the App&apos;s settings on GitHub.
            </p>
          </div>
        ) : null}
        {inline("create")}
      </ActionStep>
      <ActionStep
        n={2}
        title="Link your GitHub account"
        description="unc checks the installation as you, so it needs your GitHub login."
        disabled={!configured}
        done={linked}
      >
        {inline("link")}
      </ActionStep>
      <ActionStep
        n={3}
        title="Install on GitHub"
        description="Pick the account and the repositories agents may use."
        disabled={!configured || !linked}
        done={false}
      >
        <GithubAppPrivateInstallHint creation={status.data?.appCreation} />
        {inline("install")}
        {outcome?.code === "install_requested" ? (
          <p className="mt-1 text-12 text-t3">
            After the owners approve, open GitHub again to finish the install.
          </p>
        ) : null}
      </ActionStep>
      <div className="mt-4 flex flex-wrap justify-end gap-2">
        {configured ? (
          <button
            type="button"
            className="btn btn-ghost"
            onClick={() => {
              setConnecting(true);
            }}
          >
            Connect existing installation
          </button>
        ) : null}

        {!configured ? (
          <button
            className="btn btn-primary"
            disabled={creating || (owner === "organization" && !login.trim())}
            onClick={() => {
              setError(null);
              setLoginError(null);
              setCreating(true);
              void beforeRedirect()
                .then((saved) => {
                  if (!saved) {
                    setCreating(false);
                    return;
                  }
                  start.mutate(
                    owner === "organization"
                      ? { type: owner, login: login.trim(), public: isPublic }
                      : { type: "user", public: isPublic },
                    {
                      onError: (e) => {
                        const refused = owner === "organization" ? inputErrors(e).login : undefined;
                        if (refused) {
                          setLoginError(refused);
                          return;
                        }
                        const message = requestErrorMessage(e);
                        if (message) setError({ step: "create", message });
                      },
                      onSettled: () => {
                        setCreating(false);
                      },
                    },
                  );
                })
                .catch((failure: Error) => {
                  setCreating(false);
                  const message = requestErrorMessage(failure);
                  if (message) setError({ step: "create", message });
                });
            }}
          >
            <PendingIcon pending={creating} icon={Plus} />
            Create GitHub App
          </button>
        ) : !linked ? (
          <button
            className="btn btn-primary"
            disabled={linking}
            onClick={() => {
              setError(null);
              setLinking(true);
              void beforeRedirect()
                .then(async (saved) => {
                  if (!saved) {
                    setLinking(false);
                    return;
                  }
                  const failure = await reconnectForgeLink("github", {
                    callbackURL: "/onboarding",
                    errorCallbackURL: "/api/onboarding/github/link-error",
                  });
                  if (failure === null) return;
                  const message = requestErrorMessage(
                    failure.transport ? new TransportError(failure.message) : failure.message,
                  );
                  if (message)
                    setError({
                      step: "link",
                      message: `GitHub could not be connected: ${message}`,
                    });
                  setLinking(false);
                  void refresh();
                })
                .catch((failure: Error) => {
                  setLinking(false);
                  const message = requestErrorMessage(failure);
                  if (message) setError({ step: "link", message });
                });
            }}
          >
            {reauth ? "Reconnect GitHub" : "Link GitHub account"}
          </button>
        ) : (
          <button
            className="btn btn-primary"
            disabled={install.isPending}
            onClick={() => void beginInstall()}
          >
            <PendingIcon pending={install.isPending} icon={Plus} />

            {outcome?.code === "install_requested" ? "Continue on GitHub" : "Install on GitHub"}
          </button>
        )}
      </div>
    </div>
  );
}
/** How to make the token the bot form asks for. */
function GitlabTokenSteps() {
  return (
    <div className="mb-4 flex flex-col gap-2" data-testid="onboarding-gitlab-token-steps">
      <ol className="list-decimal space-y-1 pl-5 text-13 text-t2">
        <li>
          In GitLab, open the group (or a single project) the agents should work in, then{" "}
          <span className="font-medium">Settings → Access tokens → Add new token</span>.
        </li>
        <li>
          Name it, for example <code>unc</code>, and set an expiry date.
        </li>
        <li>
          Pick the <span className="font-medium">Maintainer</span> role. Developer can push, but
          Maintainer also lets unc manage webhooks.
        </li>
        <li>
          Select the <code>api</code> and <code>write_repository</code> scopes, create the token,
          then copy it and paste it below.
        </li>
      </ol>
      <p className="text-13 text-t3">
        On gitlab.com, group and project access tokens need Premium. On the Free tier, use a
        personal access token instead.
      </p>
    </div>
  );
}

type Source = keyof OnboardingSources;
/** A Git step error: under the repository URL field, in a source section, or below the form (null). */
interface GitError {
  source: Source | "repoUrl" | null;
  message: string;
}

/** Where a Git step failure shows: a refusal of the repository URL under its field, anything else at `source`. */
function gitFailure(
  // eslint-disable-next-line @typescript-eslint/no-restricted-types -- reads caught values.
  failure: unknown,
  source: Source | null,
  // eslint-disable-next-line @typescript-eslint/no-restricted-types -- formatter accepts caught values.
  describe: (failure: unknown) => string | null,
): GitError | null {
  const refused = inputErrors(failure);
  const url = refused.repoUrl ?? refused["draft.repoUrl"];
  if (url) return { source: "repoUrl", message: url };
  const message = describe(failure);
  return message ? { source, message } : null;
}

const REPOSITORY_URL_SHAPE_MESSAGE = "Paste a full https:// link to the repository.";
interface GitSave {
  sources?: OnboardingSources;
  draft?: OnboardingDraftPatch;
  step?: "project" | "runtime" | "connect";
}

function oneSource(source: Source | null): OnboardingSources {
  return { github: source === "github", gitlab: source === "gitlab", pat: source === "pat" };
}

function firstSource(sources: OnboardingSources): Source | null {
  return sources.github ? "github" : sources.gitlab ? "gitlab" : sources.pat ? "pat" : null;
}

/** When a verification was refused, compared with coverage answers' fetch times. */
function denialTime(): number {
  return Date.now();
}

function isGithubOrigin(origin: string): boolean {
  return origin === "https://github.com" || origin === "https://www.github.com";
}

export function OnboardingGit({
  accountId,
  sources,
  initialDraft,
  revision,
  runtimeId,
  stagedToken,
  onStageToken,
  outcome,
  save,
  refresh,
  remotes,
  saved,
}: {
  accountId: string;
  sources: OnboardingSources;
  initialDraft: OnboardingDraft;
  revision: number;
  runtimeId: string | null;
  stagedToken: OnboardingStagedToken | null;
  onStageToken: (token: OnboardingStagedToken | null) => void;
  outcome: GithubOutcome | null;
  /**
   * Resolves to the saved revision, or null when the write was refused. A
   * guard binds a Continue's writes to that Continue while they wait in the queue.
   */
  save: (
    values: GitSave,
    composedRevision: number,
    exactRevision?: number,
    guard?: ActionGuard,
  ) => Promise<number | null>;
  refresh: () => Promise<void>;
  /** The contract the page keyed this form on; undefined until it resolves. */
  remotes: boolean | undefined;
  /** The progress the server last saved. */
  saved: { draft: OnboardingDraft; sources: OnboardingSources };
}) {
  const params = useSearchParams();
  const router = useRouter();
  const requestErrorMessage = useRequestErrorMessage();
  const utils = trpc.useUtils();
  const sealGitToken = useSealGitToken(accountId);
  const expiryStep = onboardingGithubExpiryStep(params.get("githubNotice"));
  const integrations = trpc.directory.listAccountIntegrations.useQuery({ accountId });
  const runtime = trpc.runtime.repositoryStatus.useQuery(
    { accountId },
    { refetchOnMount: "always" },
  );
  const [repoUrl, setRepoUrl] = useState(initialDraft.repoUrl);
  const [selection, setSelection] = useState<Source | null>(() =>
    params.get("githubApp") === "connect" &&
    safeOnboardingRepositoryUrl(initialDraft.repoUrl) &&
    isGithubOrigin(new URL(initialDraft.repoUrl).origin)
      ? "github"
      : firstSource(sources),
  );
  const [originalDraft] = useState(initialDraft);
  const [token, setToken] = useState("");
  const [saving, setSaving] = useState(false);
  const [probing, setProbing] = useState(false);
  const [error, setError] = useState<GitError | null>(null);
  const [runtimeDialog, setRuntimeDialog] = useState(false);
  const remoteSurfaces = useRemoteSurfaces();
  const fence = useCutoverFence("remotes", remotes);
  // When the last verification on the project remotes contract was refused, and
  // for which source: native coverage must be fetched again after it, a PAT
  // needs a corrected token.
  const [denial, setDenial] = useState<{ at: number; source: Source } | null>(null);
  // Browser sanitization first; the project remotes contract also needs the
  // sanitized value credential-free and HTTPS before anything uses it.
  const sanitizedUrl = safeOnboardingRepositoryUrl(repoUrl);
  const strict = remotes && sanitizedUrl ? strictRepositoryUrl(sanitizedUrl) : null;
  const safeUrl = strict?.error ? "" : sanitizedUrl;
  // Text that is no http(s) URL is refused once typing pauses, not on every keystroke.
  const settledUrl = useDebouncedValue(repoUrl.trim(), 400);
  const origin = safeUrl ? new URL(safeUrl).origin : "";
  const githubHost = isGithubOrigin(origin);
  const health = useServerHealth();
  const githubConfig = trpc.instanceAdmin.githubApp.get.useQuery();
  const githubNeedsOrigin = githubConfig.data?.configured !== true && !health?.externalPublicOrigin;
  /** Why a source's switch is off-limits for the typed URL, or null when it can be turned on. */
  const blockedReason = (source: Source): string | null =>
    source === "github"
      ? !githubHost
        ? "Works with github.com repositories only."
        : githubNeedsOrigin
          ? "Needs UNC_PUBLIC_URL set to an address GitHub can reach. Localhost does not work."
          : null
      : source === "gitlab" && githubHost
        ? "Works with GitLab repositories only."
        : null;
  const blocked = (source: Source) => blockedReason(source) !== null;
  const activeSource = selection && safeUrl && !blocked(selection) ? selection : null;
  const forgeLink = trpc.linkedAccounts.forgeLinkAvailability.useQuery(
    { accountId, repoUrl: safeUrl },
    { enabled: activeSource === "pat" },
  );
  const forgeLinkLabel = forgeLink.data ? providerLabel(forgeLink.data.provider) : null;
  const coverage = useRepositoryCoverage({
    accountId,
    repoUrl: remotes ? (strict?.url ?? "") : safeUrl,
    refetchOnMount: "always",
    enabled: remotes !== undefined,
    path: remotes ? "remotes" : "legacy",
    deniedAt: denial?.at,
  });
  const coveredKind = !coverage.pending && coverage.integrationId ? coverage.kind : null;
  const coveredIntegrationId = coveredKind ? coverage.integrationId : null;
  const coveredBot = coveredKind === "gitlab_bot" ? coveredIntegrationId : null;
  const bots = integrations.data?.filter(
    (i) => i.provider === "gitlab_bot" && i.status === "connected",
  );
  const bot = bots?.find((i) => i.id === coveredBot)?.gitlabBot;
  const hintBot =
    bot ??
    bots?.find((i) => i.gitlabBot?.host === new URL(safeUrl || "https://gitlab.com").host)
      ?.gitlabBot ??
    bots?.[0]?.gitlabBot;
  const botPaths = hintBot ? gitlabBotPushablePaths(hintBot.namespaces) : [];
  const botCoverage =
    botPaths.length > 1 ? `${botPaths.slice(0, -1).join(", ")} or ${botPaths.at(-1)}` : botPaths[0];
  const botHint =
    botPaths.length === 0
      ? "This bot has no namespaces it can push to."
      : `Must be under ${botCoverage}.`;
  const hasBot = integrations.data?.some((i) => i.provider === "gitlab_bot");
  const usableToken = activeSource === "pat" && stagedToken?.origin === origin ? stagedToken : null;
  // After a PAT denial only a corrected token retries, and only while the saved
  // Git intent is still this PAT and this URL. Coverage is advisory for a PAT.
  const patIntentSaved =
    saved.sources.pat &&
    saved.draft.source === "pat" &&
    safeOnboardingRepositoryUrl(saved.draft.repoUrl) === safeUrl;
  const ready =
    activeSource === "pat"
      ? !!(token.trim() || usableToken) && (denial?.source !== "pat" || patIntentSaved)
      : activeSource === "github"
        ? coveredKind === "github_app"
        : activeSource === "gitlab" && coveredKind === "gitlab_bot";
  const generation = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const attempted = useRef("");
  // Completed probes and queued flushes belong to the form that composed them.
  useEffect(
    () => () => {
      generation.current += 1;
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );

  useEffect(() => {
    if (stagedToken && (stagedToken.origin !== origin || activeSource !== "pat"))
      onStageToken(null);
  }, [stagedToken, origin, activeSource, onStageToken]);

  const coverageRefresh = async () => {
    await Promise.all([
      integrations.refetch(),
      utils.project.repositoryCoverage.invalidate({ accountId }),
      utils.projectRemotes.coverage.invalidate({ accountId }),
      refresh(),
    ]);
  };
  const githubReturn = outcome?.code ?? params.get("githubApp");
  useEffect(() => {
    if (githubReturn) {
      void utils.project.repositoryCoverage.invalidate({ accountId }, undefined, {
        cancelRefetch: false,
      });
      void utils.projectRemotes.coverage.invalidate({ accountId }, undefined, {
        cancelRefetch: false,
      });
    }
  }, [githubReturn, accountId, utils]);

  function draftFor(source: Source | null): OnboardingDraftPatch {
    const effective = source ?? "pat";
    const expectedKind =
      effective === "github" ? "github_app" : effective === "gitlab" ? "gitlab_bot" : null;
    return {
      repoUrl: safeUrl,
      slug:
        !originalDraft.slug || originalDraft.slug === slugFromRepositoryUrl(originalDraft.repoUrl)
          ? slugFromRepositoryUrl(safeUrl)
          : originalDraft.slug,
      source: effective,
      integrationId:
        expectedKind && coveredKind === expectedKind
          ? (coveredIntegrationId ?? "")
          : expectedKind &&
              coverage.pending &&
              initialDraft.repoUrl === safeUrl &&
              initialDraft.source === effective
            ? initialDraft.integrationId
            : "",
    };
  }

  const snapshot = JSON.stringify({
    sources: oneSource(activeSource),
    draft: draftFor(activeSource),
  });
  useEffect(() => {
    if (
      snapshot === attempted.current ||
      saving ||
      probing ||
      (selection === "github" &&
        githubHost &&
        githubNeedsOrigin &&
        (githubConfig.isLoading || !health))
    )
      return;
    const started = generation.current;
    const t = setTimeout(() => {
      timer.current = null;
      // A failed draft write must not be replayed by a rerender. A new edit
      // or an explicit flush is allowed to submit again.
      attempted.current = snapshot;
      void save(JSON.parse(snapshot) as GitSave, revision).catch((failure: Error) => {
        if (generation.current === started) {
          const next = gitFailure(failure, activeSource, requestErrorMessage);
          if (next) setError(next);
        }
      });
    }, 400);
    timer.current = t;
    return () => {
      clearTimeout(t);
      if (timer.current === t) timer.current = null;
    };
  }, [
    snapshot,
    revision,
    save,
    activeSource,
    requestErrorMessage,
    saving,
    probing,
    selection,
    githubHost,
    githubNeedsOrigin,
    githubConfig.isLoading,
    health,
  ]);

  function cancelTimer() {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  }

  /**
   * Flushes the draft; resolves to the revision it saved, or null when refused
   * or superseded. Continue's flush carries its guard, so an edit made while it
   * waits behind an earlier save keeps the abandoned draft from being written.
   */
  async function persist(source = activeSource, guard?: ActionGuard): Promise<number | null> {
    cancelTimer();
    const started = generation.current;
    const values = { sources: oneSource(source), draft: draftFor(source) };
    attempted.current = JSON.stringify(values);
    const savedRevision = await (guard
      ? save(values, revision, undefined, guard)
      : save(values, revision));
    return savedRevision !== null && generation.current === started ? savedRevision : null;
  }

  /** One Continue: current while the draft it read is unedited and the form is mounted. */
  function continueGuard(started: number): ActionGuard {
    const current = () => generation.current === started;
    return { current, check: () => fence.ensure(current) };
  }

  async function flushForRedirect(): Promise<boolean> {
    setSaving(true);
    try {
      return (await persist()) !== null;
    } catch (failure) {
      report(failure, "github");
      return false;
    } finally {
      setSaving(false);
    }
  }

  // eslint-disable-next-line @typescript-eslint/no-restricted-types -- reads caught values.
  function report(failure: unknown, source: Source | null) {
    const next = gitFailure(failure, source, requestErrorMessage);
    if (next) setError(next);
  }

  function edited(cancelDraft = true) {
    generation.current += 1;
    if (cancelDraft) {
      cancelTimer();
      attempted.current = "";
    }
    setError(null);
    setProbing(false);
  }

  function clearGithubReturn() {
    if (
      params.get("githubApp") === "connect" ||
      params.has("installationId") ||
      params.has("linkError")
    )
      router.replace(clearGithubConnectParams(params));
  }

  function chooseUrl(value: string) {
    edited();
    const next = safeOnboardingRepositoryUrl(value);
    const nextOrigin = next ? new URL(next).origin : "";
    if (nextOrigin !== origin) {
      setToken("");
      onStageToken(null);
    }
    if (
      !next ||
      (selection === "github" && !isGithubOrigin(nextOrigin)) ||
      (selection === "gitlab" && isGithubOrigin(nextOrigin))
    ) {
      setSelection(null);
      if (selection === "github") clearGithubReturn();
    } else if (isGithubOrigin(nextOrigin) && params.get("githubApp") === "connect") {
      setSelection("github");
    }
    setRepoUrl(value);
  }

  async function toggle(source: Source, enabled: boolean) {
    edited();
    const started = generation.current;
    setSaving(true);
    try {
      let connected = runtime.data?.connected;
      if (enabled && (runtime.isFetching || runtime.isError || connected === undefined)) {
        const fresh = await runtime.refetch();
        if (fresh.error)
          throw fresh.error instanceof Error ? fresh.error : new Error(fresh.error.message);
        connected = fresh.data?.connected;
      }
      if (generation.current !== started) return;
      const next = enabled && connected ? source : null;
      if (next !== "pat") {
        setToken("");
        onStageToken(null);
      }
      if (next !== "github") clearGithubReturn();
      setSelection(next);
      if ((await persist(next)) === null) return;
      if (enabled && !connected) setRuntimeDialog(true);
    } catch (failure) {
      if (generation.current === started) report(failure, source);
    } finally {
      setSaving(false);
    }
  }

  async function leaveWithoutRepository() {
    edited();
    onStageToken(null);
    setToken("");
    setSaving(true);
    try {
      if ((await persist()) === null) return;
      await save(
        {
          step: "project",
          draft: {
            connectRepository: false,
            ...(initialDraft.connectRepository ? { playbookIds: [] } : {}),
          },
        },
        revision,
      );
    } catch (failure) {
      report(failure, activeSource);
    } finally {
      setSaving(false);
    }
  }

  async function goBack() {
    edited();
    setSaving(true);
    try {
      if ((await persist()) === null) return;
      await save({ step: runtimeId ? "connect" : "runtime" }, revision);
    } catch (failure) {
      report(failure, activeSource);
    } finally {
      setSaving(false);
    }
  }

  async function continueWithRepository() {
    if (!activeSource || !ready || !safeUrl || probing || remotes === undefined) return;
    if (remotes) {
      await continueOnRemotes(activeSource);
      return;
    }
    const started = generation.current;
    const guard = continueGuard(started);
    setError(null);
    setProbing(true);
    let probeInFlight = false;
    try {
      const flushed = await persist(activeSource, guard);
      if (flushed === null || generation.current !== started) return;
      const connection: ConnectionInput =
        activeSource === "pat"
          ? { kind: "pat" }
          : {
              kind: activeSource === "github" ? "github_app" : "gitlab_bot",
              integrationId: coveredIntegrationId ?? "",
            };
      const sealed =
        activeSource === "pat"
          ? usableToken
            ? { envelope: usableToken.envelope, last4: usableToken.last4 }
            : await sealGitToken(token, safeUrl)
          : undefined;
      if (generation.current !== started) return;
      await fence.ensure(guard.current);
      probeInFlight = true;
      await utils.client.project.probeRepository.mutate({
        accountId,
        repoUrl: safeUrl,
        gitToken: sealed,
        connection,
      });
      probeInFlight = false;
      if (generation.current !== started) return;
      if (sealed) {
        onStageToken({ ...sealed, origin });
        setToken("");
      }
      setSaving(true);
      // The transition moves only the progress its own flush saved.
      const savedRevision = await save(
        {
          step: "project",
          sources: oneSource(activeSource),
          draft: {
            ...draftFor(activeSource),
            connectRepository: true,
            ...(!initialDraft.connectRepository ? { playbookIds: [] } : {}),
          },
        },
        revision,
        flushed,
        guard,
      );
      if (savedRevision === null && sealed) onStageToken(null);
    } catch (failure) {
      if (isMissingProcedure(failure)) void utils.remoteCutover.surfaces.invalidate();
      if (generation.current !== started) return;
      void refresh();
      // The page remounts this form on the contract it switched to.
      if (failure instanceof StaleRepositoryFormError) return;
      if (
        probeInFlight &&
        failure instanceof TRPCClientError &&
        (failure as TRPCClientError<AppRouter>).data?.code === "PRECONDITION_FAILED"
      ) {
        setSelection(null);
        setToken("");
        onStageToken(null);
        try {
          if (await persist(null)) setRuntimeDialog(true);
        } catch (saveFailure) {
          report(saveFailure, activeSource);
        }
        return;
      }
      report(failure, activeSource);
    } finally {
      if (generation.current === started) {
        setProbing(false);
        setSaving(false);
      }
    }
  }

  /**
   * Git Continue on the project remotes contract: flush the draft to R, verify
   * the saved repository against R, then move to Project only from exactly R.
   */
  async function continueOnRemotes(source: Source) {
    const canonical = strict?.url;
    if (!canonical) return;
    const started = generation.current;
    const guard = continueGuard(started);
    setError(null);
    setProbing(true);
    let sealed: Awaited<ReturnType<typeof sealGitToken>> | undefined;
    let flushed: number | null = null;
    try {
      flushed = await persist(source, guard);
      if (flushed === null || generation.current !== started) return;
      sealed =
        source === "pat"
          ? usableToken
            ? { envelope: usableToken.envelope, last4: usableToken.last4 }
            : await sealGitToken(token, safeUrl)
          : undefined;
      if (generation.current !== started) return;
      await fence.ensure(guard.current);
      await utils.client.projectRemotes.probeOnboarding.mutate({
        accountId,
        repoUrl: canonical,
        step: "git",
        revision: flushed,
        ...(sealed ? { gitToken: sealed } : {}),
      });
      if (generation.current !== started) return;
      if (sealed) {
        onStageToken({ ...sealed, origin });
        setToken("");
      }
      setSaving(true);
      const moved = await save(
        {
          step: "project",
          sources: oneSource(source),
          draft: {
            ...draftFor(source),
            connectRepository: true,
            ...(!initialDraft.connectRepository ? { playbookIds: [] } : {}),
          },
        },
        revision,
        flushed,
        guard,
      );
      if (moved === null) {
        if (sealed) onStageToken(null);
        void refresh();
      }
    } catch (failure) {
      // A procedure the server no longer serves means the contract changed.
      if (isMissingProcedure(failure)) void utils.remoteCutover.surfaces.invalidate();
      if (generation.current !== started) return;
      await refresh();
      if (generation.current !== started || failure instanceof StaleRepositoryFormError) return;
      if (isRepositoryRuntimeRequired(failure)) {
        setSelection(null);
        setToken("");
        onStageToken(null);
        try {
          if ((await persist(null)) !== null) setRuntimeDialog(true);
        } catch (saveFailure) {
          report(saveFailure, source);
        }
        return;
      }
      const code = trpcErrorCode(failure);
      const latest = utils.bootstrap.status.getData()?.progress?.revision;
      // A conflict after newer progress remounts this form on it; one at the
      // same revision is the server refusing the saved connection.
      if (code === "CONFLICT" && flushed !== null && latest !== undefined && latest > flushed)
        return;
      if (code === "BAD_REQUEST" || code === "CONFLICT") {
        setDenial({ at: denialTime(), source });
        if (source === "pat") {
          // The refused token is never offered again; a corrected one retries.
          setToken("");
          onStageToken(null);
        }
        void utils.projectRemotes.coverage.invalidate({ accountId, repoUrl: canonical });
        void utils.directory.listAccountIntegrations.invalidate({ accountId });
      }
      report(failure, source);
    } finally {
      if (generation.current === started) {
        setProbing(false);
        setSaving(false);
      }
    }
  }

  const rows = [
    {
      key: "github" as const,
      title: "GitHub App",
      description: "Agents push as an App installed on your GitHub account or organization.",
    },
    {
      key: "gitlab" as const,
      title: "GitLab bot",
      description: "Agents push as a bot user on gitlab.com or a self-hosted host.",
    },
    {
      key: "pat" as const,
      title: "Personal access token",
      description:
        "Fallback if the GitHub App or GitLab bot isn't an option. Agents push with a token you paste here.",
    },
  ];
  // A coverage refusal of the URL itself belongs under the field, not in a source section.
  const coverageUrlError = inputErrors(coverage.error).repoUrl ?? null;
  const coverageError = coverageUrlError ? null : requestErrorMessage(coverage.error);
  const integrationsError = requestErrorMessage(integrations.error);
  const urlError =
    (error?.source === "repoUrl" ? error.message : null) ??
    coverageUrlError ??
    (strict?.error && settledUrl === repoUrl.trim() ? strict.error : null) ??
    (settledUrl && settledUrl === repoUrl.trim()
      ? safeUrl
        ? repositoryUrlError(safeUrl)
        : REPOSITORY_URL_SHAPE_MESSAGE
      : null);
  return (
    <div className="flex flex-col gap-3">
      <RepoUrlRow
        id="onboarding-repo-url"
        testId="onboarding-repo-url"
        value={repoUrl}
        onChange={chooseUrl}
        disabled={saving}
        error={urlError}
        hint={
          activeSource === "gitlab" && hintBot ? (
            <>
              Skip to create the project without one. <br />
              {botHint}
            </>
          ) : (
            "Skip to create the project without one."
          )
        }
        status={
          activeSource === "gitlab" && hintBot && !coverage.pending ? (
            <p
              role="status"
              className={bot ? "text-13 text-[var(--tone-active)]" : "text-13 text-destructive"}
            >
              {bot
                ? `Covered by @${bot.botLogin}`
                : "This URL is outside the selected bot's coverage."}
            </p>
          ) : undefined
        }
      />
      {safeUrl
        ? rows.map((row) => {
            const reason = blockedReason(row.key);
            const active = activeSource === row.key;
            return (
              <section key={row.key} className="min-w-0 rounded-8 border border-line px-4 py-3">
                <div className="flex items-center gap-3">
                  {row.key === "github" ? (
                    <GithubIcon className="size-6 shrink-0" />
                  ) : row.key === "gitlab" ? (
                    <GitlabIcon className="size-6 shrink-0" />
                  ) : (
                    <KeyRound className="size-6 shrink-0 text-t3" aria-hidden="true" />
                  )}
                  <div className="min-w-0 flex-1">
                    <label htmlFor={`git-${row.key}`} className="text-14 font-medium">
                      {row.title}
                    </label>
                    <p className="text-13 text-t3">{row.description}</p>
                  </div>
                  {/* A disabled switch takes no pointer events, so the wrapper carries the tooltip. */}
                  <Tooltip disabled={!reason}>
                    <TooltipTrigger
                      render={<span className="inline-flex shrink-0" />}
                      data-testid={
                        row.key === "github" && githubHost && githubNeedsOrigin
                          ? "onboarding-github-needs-origin"
                          : undefined
                      }
                    >
                      <Switch
                        id={`git-${row.key}`}
                        aria-label={row.title}
                        checked={active}
                        disabled={saving || !!reason}
                        onCheckedChange={(value) => void toggle(row.key, value)}
                      />
                    </TooltipTrigger>
                    <TooltipContent side="top" className="max-w-64">
                      {reason}
                    </TooltipContent>
                  </Tooltip>
                </div>
                {active ? (
                  <div className="mt-3 min-w-0">
                    {row.key === "pat" && forgeLink.data && forgeLinkLabel ? (
                      <p
                        className="mb-3 text-13 text-t3"
                        data-testid="onboarding-forge-linking-note"
                      >
                        {forgeLink.data.available
                          ? `Teammates must link their ${forgeLinkLabel} account in Profile → Linked accounts for their activity to start work in unc.`
                          : `The token gives unc repository and webhook access if it has the right permissions. Loops triggered by ${forgeLinkLabel} issues, ${forgeLink.data.provider === "github" ? "pull requests" : "merge requests"}, comments, reviews, or labels will be disabled because unc can't identify who triggered them. CI, deployment, release, and tag follow-ups don't need linked accounts. Set up ${forgeLink.data.provider === "github" ? "the GitHub App" : "GitLab sign-in"} to enable loops started by people.`}
                      </p>
                    ) : null}
                    {row.key === "pat" ? (
                      usableToken ? (
                        <SettingsRow
                          label="Token"
                          description="Sealed in this browser and checked against the repository when you continue."
                        >
                          <button
                            type="button"
                            className="btn btn-attention"
                            data-testid="onboarding-token-replace"
                            disabled={saving}
                            onClick={() => {
                              edited(false);
                              onStageToken(null);
                              setToken("");
                            }}
                          >
                            <RefreshCw width={14} height={14} />
                            {`••••${usableToken.last4 ?? ""} · Replace`}
                          </button>
                        </SettingsRow>
                      ) : (
                        <GitTokenRow
                          id="onboarding-token"
                          testId="onboarding-token"
                          label="Token"
                          value={token}
                          disabled={saving}
                          provider={gitProviderFromUrl(safeUrl)}
                          onChange={(value) => {
                            edited(false);
                            setToken(value);
                          }}
                        />
                      )
                    ) : row.key === "github" ? (
                      coverage.pending && params.get("githubApp") !== "connect" ? (
                        <SettingsLoading />
                      ) : (
                        <GithubPanel
                          accountId={accountId}
                          outcome={outcome}
                          expiryStep={expiryStep}
                          coveredIntegrationId={
                            coveredKind === "github_app" ? coveredIntegrationId : null
                          }
                          beforeRedirect={flushForRedirect}
                          refresh={coverageRefresh}
                        />
                      )
                    ) : coverage.pending || integrations.isLoading ? (
                      <SettingsLoading />
                    ) : coveredBot && bot ? (
                      <div className="flex min-w-0 items-center gap-3 py-3">
                        <span className="flex size-7 shrink-0 items-center justify-center rounded-8 bg-bubble">
                          <Check className="size-4 text-[var(--tone-active)]" />
                        </span>
                        <span
                          className="min-w-0 truncate text-13 text-t2"
                          title={`@${bot.botLogin} · ${gitlabBotSubtitle(bot)}`}
                        >
                          @{bot.botLogin} · {gitlabBotSubtitle(bot)}
                        </span>
                      </div>
                    ) : (
                      <>
                        {hasBot ? (
                          <p className="text-13 text-t3">
                            Your bot doesn&apos;t cover this repository yet.
                          </p>
                        ) : null}
                        <GitlabTokenSteps />
                        <GitlabBotAddSubview
                          key={origin}
                          embedded
                          requirePush
                          accountId={accountId}
                          projects={[]}
                          initialHostUrl={origin}
                          onDone={() => void coverageRefresh()}
                        />
                      </>
                    )}
                    {row.key === "gitlab" && integrationsError ? (
                      <p role="alert" className="text-13 text-destructive">
                        {integrationsError}
                      </p>
                    ) : null}
                    {row.key !== "pat" && coverageError ? (
                      <div className="flex flex-wrap items-center gap-3">
                        <p role="alert" className="text-13 text-destructive">
                          {coverageError}
                        </p>
                        <button
                          type="button"
                          className="btn btn-ghost"
                          onClick={coverage.retry}
                          data-testid="onboarding-coverage-retry"
                        >
                          Retry
                        </button>
                      </div>
                    ) : null}
                  </div>
                ) : null}
                {error?.source === row.key ? (
                  <p role="alert" className="mt-2 text-13 text-destructive wrap-anywhere">
                    {error.message}
                  </p>
                ) : null}
              </section>
            );
          })
        : null}
      {error && !error.source ? (
        <p role="alert" className="text-destructive wrap-anywhere">
          {error.message}
        </p>
      ) : null}
      {remotes === undefined && remoteSurfaces.error ? (
        <RemoteSurfacesRetry onRetry={remoteSurfaces.retry} />
      ) : null}
      <div className="mt-4 flex justify-end gap-2">
        <button
          type="button"
          className="btn btn-ghost"
          data-testid="onboarding-git-skip"
          disabled={saving}
          onClick={() => void leaveWithoutRepository()}
        >
          Skip
        </button>
        <button
          type="button"
          className="btn btn-primary"
          data-testid="onboarding-git-continue"
          disabled={saving || probing || !safeUrl || !ready || remotes === undefined}
          onClick={() => void continueWithRepository()}
        >
          <PendingIcon pending={probing} icon={Check} />
          Continue
        </button>
      </div>
      <AlertDialog open={runtimeDialog} onOpenChange={setRuntimeDialog}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Connect a runtime first?</AlertDialogTitle>
            <AlertDialogDescription>
              {runtimeId
                ? "Repositories are cloned and checked on a runtime, and yours isn't connected yet. Want to go back and connect it?"
                : "Repositories are cloned and checked on a runtime, and that step was skipped. Want to go back and set one up?"}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Not now</AlertDialogCancel>
            <AlertDialogAction onClick={() => void goBack()}>Go back</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
