"use client";
import { useEditorSubmission } from "@/hooks/use-editor-submission";
import { PendingIcon } from "@/components/ui/pending-icon";
import { Plus, RefreshCw } from "lucide-react";

import {
  useKbsKeyPending,
  KbsKeyPendingNotice,
} from "@/components/settings/kbs-key-pending-notice";
import { getVerifiedSealingKey } from "@/lib/kbs-account-key";
import { useRequestErrorMessage } from "@/hooks/use-request-error-message";
import { errorText } from "@/lib/error-text";
import { TRPCClientError } from "@trpc/client";
import type { AppRouter } from "@/server/trpc/router";
import { useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { trpc } from "@/components/providers";
import {
  SettingsAttentionCallout,
  SettingsFormActions,
  SettingsRow,
  SettingsSection,
} from "@/components/ui/settings";
import { InlineEdit } from "@/components/ui/inline-edit";
import { Spinner } from "@/components/ui/spinner";
import { useNow } from "@/hooks/use-now";
import {
  GITLAB_BOT_NOT_A_BOT_MESSAGE,
  gitlabAccessCanPush,
  gitlabAccessLevelName,
} from "@/lib/gitlab-bot";
import { inputErrors } from "@/lib/trpc-input-errors";
import { formatRelativeAgo } from "@/lib/relative-time";
import {
  computeLast4,
  gitTokenBinding,
  sealSecret,
  type SealedSecretInput,
} from "@/lib/sealed-secret";
import type { GitlabBotMembership, GitlabBotTokenKind } from "@/server/db/json-types";
import {
  DisconnectControl,
  IntegrationProjectAccessSection,
  ProjectAccessControls,
  IntegrationStatus,
  type FailureStatusSlot,
  type GitlabBotIntegrationView,
  type IntegrationAccessActions,
  type IntegrationAccessMode,
  type IntegrationProjectOption,
} from "./integration-settings-views";

const INVALID_HOST_MESSAGE = "Enter an HTTPS GitLab URL without a path, query or username.";
const NO_PUSH_ACCESS_MESSAGE =
  "This bot cannot push anywhere. Create a token with the Developer role or higher.";

/** Server error codes of `accountGitlabBot`; any other message is already readable. */
export function gitlabBotErrorMessage(code: string): string {
  switch (code) {
    case "invalid_gitlab_host":
      return INVALID_HOST_MESSAGE;
    case "token_invalid":
      return "GitLab rejected this token. Check that it is active and has the api scope.";
    case "gitlab_unreachable":
      return "GitLab could not be reached. Check the URL and try again.";
    case "gitlab_bot_exists":
      return "This bot is already added to this organization.";
    case "bot_identity_changed":
      return "The token now belongs to another GitLab user. Remove this bot and add the new one.";
    case "coverage_changed":
      return "The bot changed while refreshing. Try again.";
    case "gitlab_bot_no_push_access":
      return NO_PUSH_ACCESS_MESSAGE;
    case "project_not_in_account":
      return "A selected project is not in this organization. Reload and try again.";
    case "integration_not_found":
      return "This bot is gone. Return to the list.";
    default:
      return code;
  }
}

function gitlabBotDiagnostic(error: Error): string | undefined {
  if (!(error instanceof TRPCClientError)) return undefined;
  const { data } = error as TRPCClientError<AppRouter>;
  return data?.gitlabBotDiagnostic;
}

function gitlabBotFormError(error: Error): string {
  const refused = inputErrors(error);
  const input = refused.hostUrl ?? refused.token;
  if (input) return input;
  const message = gitlabBotErrorMessage(error.message);
  const diagnostic = gitlabBotDiagnostic(error);
  return diagnostic ? `${message} ${diagnostic}` : message;
}

/** Refusals that are about the bot token itself, not the host or the server. */
const TOKEN_REFUSALS: ReadonlySet<string> = new Set([
  "token_invalid",
  "gitlab_bot_no_push_access",
  GITLAB_BOT_NOT_A_BOT_MESSAGE,
]);

/** The add-form input a refusal names, or null for one that belongs below the form. */
function gitlabBotErrorField(error: Error): "host" | "token" | null {
  const refused = inputErrors(error);
  if (error.message === "invalid_gitlab_host" || refused.hostUrl) return "host";
  if (TOKEN_REFUSALS.has(error.message) || refused.token) return "token";
  return null;
}

/** An add-form error: under GitLab URL, under Bot token, or below the form (null). */
interface BotFormError {
  field: "host" | "token" | null;
  message: string;
}

/** The detail's Refresh copy: the host is read-only there, so nothing asks to fix the URL. */
function gitlabBotRefreshErrorMessage(code: string): string {
  return code === "gitlab_unreachable"
    ? "GitLab could not be reached. Try again later."
    : gitlabBotErrorMessage(code);
}

export function gitlabBotTokenKindLabel(kind: GitlabBotTokenKind): string {
  if (kind === "project_access_token") return "Project access token";
  if (kind === "group_access_token") return "Group access token";
  return "Service account";
}

/** The `https://host` origin a bot token is sealed to; throws on anything else. */
function botTokenOrigin(hostUrl: string): string {
  const raw = hostUrl.trim();
  if (!raw || /[?#\\\s]/.test(raw)) throw new Error("invalid_gitlab_host");
  const url = new URL(raw.includes("://") ? raw : `https://${raw}`);
  if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/")
    throw new Error("invalid_gitlab_host");
  return url.origin;
}

/** Whether a Developer+ direct membership on `host` covers the repository. */
export function gitlabBotCovers(
  host: string,
  namespaces: readonly GitlabBotMembership[],
  repoUrl: string | null | undefined,
): boolean {
  const match = repoUrl ? /^https:\/\/([^/]+)\/+(.+?)(?:\.git)?\/*$/i.exec(repoUrl) : null;
  if (!match?.[1] || !match[2] || match[1].toLowerCase().replace(/:443$/, "") !== host)
    return false;
  const path = match[2].toLowerCase();
  return namespaces.some(
    (entry) =>
      gitlabAccessCanPush(entry.accessLevel) &&
      (entry.kind === "project" ? entry.path === path : path.startsWith(`${entry.path}/`)),
  );
}

/** Every direct membership: kind badge, path, level, and "Cannot push" below Developer. */
function MembershipList({
  namespaces,
  checked,
}: {
  namespaces: readonly GitlabBotMembership[];
  checked: string;
}) {
  return (
    <div className="flex flex-col gap-2" data-testid="settings-gitlab-bot-memberships">
      {namespaces.length === 0 ? (
        <p className="text-13 text-[var(--t3)]">
          The bot is not a direct member of any group or project.
        </p>
      ) : (
        <div className="settings-col flex max-h-72 flex-col overflow-y-auto py-1">
          {namespaces.map((entry) => (
            <div
              key={`${entry.kind}:${entry.path}`}
              className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 px-2 py-1 text-13"
              data-testid="settings-gitlab-bot-membership"
            >
              <span className="chip inactive shrink-0">
                {entry.kind === "group" ? "Group" : "Project"}
              </span>
              <span className="min-w-0 break-words font-mono">{entry.path}</span>
              <span className="text-12 text-[var(--t3)]">
                {gitlabAccessLevelName(entry.accessLevel)}
              </span>
              {gitlabAccessCanPush(entry.accessLevel) ? null : (
                <span className="chip attention">Cannot push</span>
              )}
            </div>
          ))}
        </div>
      )}
      <span className="text-12 text-[var(--t3)]">{checked}</span>
    </div>
  );
}

interface ProbeView {
  host: string;
  botLogin: string;
  tokenKind: GitlabBotTokenKind;
  tokenExpiresAt: string | null;
  namespaces: GitlabBotMembership[];
}

export function GitlabBotAddSubview({
  embedded = false,
  requirePush = false,
  initialHostUrl = "https://gitlab.com",
  accountId,
  projects,
  onDone,
}: {
  embedded?: boolean;
  /** Refuse a bot with no Developer+ membership instead of saving it. */
  requirePush?: boolean;
  initialHostUrl?: string;
  accountId: string;
  projects: readonly IntegrationProjectOption[];
  onDone: () => void;
}) {
  const requestErrorMessage = useRequestErrorMessage();
  const kbsKeyPending = useKbsKeyPending(accountId);
  const utils = trpc.useUtils();
  const probe = trpc.accountGitlabBot.probe.useMutation();
  const create = trpc.accountGitlabBot.create.useMutation();
  const submission = useEditorSubmission(`gitlab-bot:${accountId}`);
  const pending = submission.asyncProps["data-async"] === "saving";
  const [hostUrl, setHostUrl] = useState(initialHostUrl);
  const [token, setToken] = useState("");
  const [sealed, setSealed] = useState<SealedSecretInput | null>(null);
  const [result, setResult] = useState<ProbeView | null>(null);
  const [probing, setProbing] = useState(false);
  const [error, setError] = useState<BotFormError | null>(null);
  const [mode, setMode] = useState<IntegrationAccessMode>("all_projects");
  const [selected, setSelected] = useState<Set<string>>(() => new Set());

  // Bumped on every token or host edit. A probe applies its outcome only
  // while the generation it started under is current.
  const generation = useRef(0);

  const forget = (): void => {
    generation.current += 1;
    setSealed(null);
    setResult(null);
    setProbing(false);
  };

  // eslint-disable-next-line @typescript-eslint/no-restricted-types -- reads caught values.
  const failed = (failure: unknown, fallback: string): BotFormError | null => {
    const message = requestErrorMessage(failure, (error) =>
      error instanceof Error ? gitlabBotFormError(error) : errorText(error, fallback),
    );
    if (!message) return null;
    return { field: failure instanceof Error ? gitlabBotErrorField(failure) : null, message };
  };

  // An edit retires the refusal of that field; form-level errors stay until the next attempt.
  const clearFieldError = (): void => {
    setError((current) => (current?.field ? null : current));
  };

  const runProbe = async (): Promise<void> => {
    const plaintext = token.trim();
    if (!plaintext || !hostUrl.trim() || probing) return;
    const started = generation.current;
    setError(null);
    setProbing(true);
    try {
      let origin: string;
      try {
        origin = botTokenOrigin(hostUrl);
      } catch {
        throw new Error("invalid_gitlab_host");
      }
      const key = await getVerifiedSealingKey(await utils.account.publicKey.fetch({ accountId }), {
        accountId: accountId,
      });
      const input = {
        envelope: await sealSecret(key.publicKey, key.kid, plaintext, gitTokenBinding(origin)),
        last4: computeLast4(plaintext),
      };
      const probed = await probe.mutateAsync({ accountId, hostUrl, token: input });
      if (generation.current !== started) return;
      setSealed(input);
      setResult(probed);
    } catch (failure) {
      if (generation.current !== started) return;
      setSealed(null);
      setResult(null);
      setError(failed(failure, "GitLab bot probe failed"));
    } finally {
      if (generation.current === started) setProbing(false);
    }
  };

  const pushRefused =
    requirePush &&
    !!result &&
    !result.namespaces.some((entry) => gitlabAccessCanPush(entry.accessLevel));

  const projectOptions = useMemo(
    () =>
      projects.map((project) => ({
        ...project,
        description: project.repoUrl
          ? result && !gitlabBotCovers(result.host, result.namespaces, project.repoUrl)
            ? `${project.repoUrl}, not covered`
            : project.repoUrl
          : null,
      })),
    [projects, result],
  );

  if (kbsKeyPending) return <KbsKeyPendingNotice />;
  return (
    <form
      className="settings-col flex flex-col gap-8"
      data-testid="settings-gitlab-bot-form"
      onSubmit={(event) => {
        event.preventDefault();
        if (!sealed || !result || pushRefused || pending) return;
        setError(null);
        submission.submit(async () => {
          try {
            await create.mutateAsync({
              accountId,
              hostUrl,
              token: sealed,
              access: {
                mode: embedded ? "all_projects" : mode,
                projectIds: embedded || mode === "all_projects" ? [] : [...selected],
              },
              requirePush,
            });
            await Promise.all([
              utils.directory.listAccountIntegrations.invalidate({ accountId }),
              utils.directory.listProjectIntegrations.invalidate(),
            ]);
            if (!embedded) toast.success("GitLab bot added");
            if (submission.matches()) {
              setToken("");
              forget();
              onDone();
            }
          } catch (failure) {
            const next = failed(failure, "Could not add the GitLab bot");
            // A field refusal lands on its field only while the form still holds the
            // values it refused; after an edit it moves below the form.
            setError(next && !submission.matches() ? { ...next, field: null } : next);
            throw failure;
          }
        });
      }}
    >
      <SettingsSection
        title={embedded ? undefined : "Bot"}
        description={
          <span className="flex flex-col gap-0.5" data-testid="settings-gitlab-bot-requirements">
            <span>
              <strong>Token:</strong> a project access token, group access token or service account
              token.
            </span>
            <span>
              <strong>Scopes:</strong> <code>api</code>, <code>write_repository</code>.
            </span>
            <span>
              <strong>Role:</strong> direct member with Developer or higher to push, open merge
              requests and comment. Maintainer to register project webhooks; without it, webhooks
              work only if the project has its own token with webhook permissions.
            </span>
          </span>
        }
      >
        <SettingsRow
          label="GitLab URL"
          htmlFor="gitlab-bot-url"
          description="Any GitLab host. gitlab.com or your self-hosted instance."
        >
          <InlineEdit
            id="gitlab-bot-url"
            value={hostUrl}
            placeholder="https://gitlab.com"
            ariaLabel="GitLab URL"
            {...submission.asyncProps}
            data-testid="settings-gitlab-bot-url"
            error={error?.field === "host" ? error.message : null}
            onChange={(value) => {
              submission.changed();
              setHostUrl(value);
              forget();
              clearFieldError();
            }}
            onBlur={() => {
              void runProbe();
            }}
          />
        </SettingsRow>
        <SettingsRow
          label="Bot token"
          htmlFor="gitlab-bot-token"
          description="Write-only. It is sealed in this browser; unc never shows it again."
        >
          <InlineEdit
            id="gitlab-bot-token"
            type="password"
            value={token}
            placeholder="Project, group or service account token"
            ariaLabel="Bot token"
            {...submission.asyncProps}
            data-testid="settings-gitlab-bot-token"
            error={
              error?.field === "token" ? error.message : pushRefused ? NO_PUSH_ACCESS_MESSAGE : null
            }
            onChange={(value) => {
              submission.changed();
              setToken(value);
              forget();
              clearFieldError();
            }}
            onBlur={() => {
              void runProbe();
            }}
          />
        </SettingsRow>
        {probing ? (
          <p className="flex items-center gap-2 py-2 text-12 text-[var(--t3)]">
            <Spinner className="size-3" />
            Checking the token with GitLab…
          </p>
        ) : null}
        {result ? (
          <>
            <SettingsRow
              label="Bot login"
              className="max-sm:flex-col max-sm:items-stretch max-sm:gap-1.5"
            >
              <span className="flex min-w-0 flex-wrap items-center gap-2">
                <span
                  className="min-w-0 break-words text-13 text-t3"
                  data-testid="settings-gitlab-bot-login"
                >
                  @{result.botLogin}
                </span>
                <span className="chip active">Verified</span>
                <span className="text-12 text-[var(--t3)]">
                  {gitlabBotTokenKindLabel(result.tokenKind)}
                </span>
              </span>
            </SettingsRow>
            <SettingsRow
              label="Coverage"
              description="Direct memberships. Developer or higher can push."
            >
              <button
                type="button"
                className="btn btn-ghost"
                disabled={probing || pending}
                data-testid="settings-gitlab-bot-probe-refresh"
                onClick={() => {
                  void runProbe();
                }}
              >
                Refresh
              </button>
            </SettingsRow>
            <MembershipList namespaces={result.namespaces} checked="Checked just now" />
          </>
        ) : null}
      </SettingsSection>
      {result && !embedded ? (
        <SettingsSection
          title="Project access"
          description="Projects whose repositories live under a covered namespace can use this bot."
          data-testid="settings-gitlab-bot-add-access"
        >
          <ProjectAccessControls
            mode={mode}
            onModeChange={(value) => {
              submission.changed();
              setMode(value);
            }}
            selected={selected}
            onSelectedChange={(value) => {
              submission.changed();
              setSelected(value);
            }}
            projects={projectOptions}
            asyncState={submission.asyncProps["data-async"]}
          />
          <span
            className="mt-3 text-12 text-[var(--t3)]"
            data-testid="settings-gitlab-bot-add-count"
          >
            {mode === "all_projects"
              ? "Current and future projects"
              : `${String(selected.size)} of ${String(projects.length)} selected`}
          </span>
        </SettingsSection>
      ) : null}
      {error && !error.field ? (
        <p
          role="alert"
          className="text-12 text-destructive wrap-anywhere"
          data-testid="settings-gitlab-bot-error"
        >
          {error.message}
        </p>
      ) : null}
      {embedded ? (
        <div className="flex justify-end">
          <button
            type="submit"
            className="btn btn-primary"
            disabled={!result || pushRefused || pending || probing}
            data-testid="settings-gitlab-bot-submit"
          >
            <PendingIcon pending={pending} icon={Plus} />
            Add GitLab bot
          </button>
        </div>
      ) : (
        <SettingsFormActions
          submitLabel="Add GitLab bot"
          submitTestId="settings-gitlab-bot-submit"
          pending={pending || probing}
          disabled={!result}
          onCancel={onDone}
        />
      )}
    </form>
  );
}

export interface GitlabBotDetailActions extends IntegrationAccessActions {
  /** Rejects with the server's code as the message. */
  refresh: () => Promise<{ changed: boolean }>;
  remove: () => Promise<void>;
}

export function GitlabBotDetailView({
  integration,
  projects,
  actions,
  failureStatus,
  now: fixedNow,
}: {
  integration: GitlabBotIntegrationView;
  projects: readonly IntegrationProjectOption[];
  actions: GitlabBotDetailActions;
  /** Degraded in place of the healthy Health chip, with Retry. */
  failureStatus?: FailureStatusSlot;
  /** Pins the clock for "Checked"; the live view ticks every minute. */
  now?: Date;
}) {
  const liveNow = useNow(60_000);
  const now = fixedNow ?? liveNow;
  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState<{ code: string; diagnostic?: string } | null>(
    null,
  );
  const [removing, setRemoving] = useState(false);
  const name = `@${integration.botLogin}`;
  // The token-expired banner already says GitLab rejected the token.
  const shownRefreshError =
    refreshError?.code === "token_invalid" && integration.status === "token_expired"
      ? null
      : refreshError;

  const refresh = (): void => {
    setRefreshing(true);
    setRefreshError(null);
    void actions
      .refresh()
      .then(
        (outcome) => {
          toast.success(outcome.changed ? "Memberships updated" : "Memberships unchanged");
        },
        (failure: Error) => {
          setRefreshError({ code: failure.message, diagnostic: gitlabBotDiagnostic(failure) });
        },
      )
      .finally(() => {
        setRefreshing(false);
      });
  };

  return (
    <div className="flex flex-col gap-8" data-testid="settings-gitlab-bot-detail">
      {integration.status === "token_expired" ? (
        <div
          role="alert"
          className="rounded-8 bg-[var(--tone-error-soft)] p-3 text-13 text-[var(--tone-error-text)]"
          data-testid="settings-gitlab-bot-expired"
        >
          GitLab rejected the bot token or it passed its expiry date. The bot covers no
          repositories. Remove it and add it again with a new token.
        </div>
      ) : null}
      <SettingsSection title="Bot">
        <div className="settings-col">
          <SettingsRow label="Login" className="max-sm:flex-col max-sm:items-stretch max-sm:gap-1">
            <span className="min-w-0 break-words">{name}</span>
          </SettingsRow>
          <SettingsRow label="Host" className="max-sm:flex-col max-sm:items-stretch max-sm:gap-1">
            <span className="min-w-0 break-words">{integration.host}</span>
          </SettingsRow>
          <SettingsRow label="Token">
            <span className="flex flex-wrap items-center gap-x-2">
              <span>{gitlabBotTokenKindLabel(integration.tokenKind)}</span>
              <span className="whitespace-nowrap font-mono text-12 text-[var(--t3)]">
                ••••{integration.tokenLast4 ?? ""}
              </span>
            </span>
          </SettingsRow>
          <SettingsRow label="Expires">{integration.tokenExpiresAt ?? "Never"}</SettingsRow>
          <SettingsRow label="Health">
            <IntegrationStatus
              status={integration.status}
              provider="gitlab_bot"
              failureStatus={failureStatus}
            />
          </SettingsRow>
        </div>
      </SettingsSection>
      <SettingsSection
        title="Memberships"
        description="Direct memberships only. Access through a shared group is not used."
        action={
          <button
            type="button"
            className="btn btn-ghost"
            disabled={refreshing}
            onClick={refresh}
            data-testid="settings-gitlab-bot-refresh"
          >
            <PendingIcon pending={refreshing} icon={RefreshCw} className="size-4" />
            Refresh
          </button>
        }
      >
        {shownRefreshError ? (
          <div className="mb-3" role="alert" data-testid="settings-gitlab-bot-refresh-error">
            <SettingsAttentionCallout>
              Refresh failed. {gitlabBotRefreshErrorMessage(shownRefreshError.code)}{" "}
              {shownRefreshError.diagnostic}
            </SettingsAttentionCallout>
          </div>
        ) : null}
        <MembershipList
          namespaces={integration.namespaces}
          checked={`Checked ${formatRelativeAgo(new Date(integration.coverageRefreshedAt), now)}`}
        />
      </SettingsSection>
      <IntegrationProjectAccessSection
        integrationName={`GitLab bot · ${name}`}
        provider="gitlab_bot"
        accessMode={integration.accessMode}
        selectedProjectIds={integration.selectedProjectIds}
        accessRevision={integration.accessRevision}
        projects={projects}
        actions={actions}
      />
      <SettingsSection
        title="Remove bot"
        description={`Unbinds ${name} from unc and deletes its project access and stored token. Nothing changes on GitLab.`}
        action={
          <DisconnectControl
            title={`Remove ${name}?`}
            description="Projects lose this bot's token. Existing tasks and history stay."
            confirmLabel="Remove bot"
            pending={removing}
            testId="settings-gitlab-bot-remove"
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
