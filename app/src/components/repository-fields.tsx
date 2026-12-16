"use client";

import { Fragment } from "react";
import { keepPreviousData } from "@tanstack/react-query";

import { trpc } from "@/components/providers";
import { useDebouncedValue } from "@/hooks/use-debounced-value";
import { useMissingProcedureRecheck } from "@/hooks/use-remote-surfaces";
import {
  AMBIGUOUS_COVERAGE_PROBLEM,
  AMBIGUOUS_COVERAGE_MESSAGE,
  NO_CREDENTIAL_PROBLEM,
  NO_INTEGRATION_COVERS_MESSAGE,
  UNCOVERED_REPOSITORY_MESSAGE,
  type ConnectionProblem,
} from "@/lib/connection-label";
import { errorText } from "@/lib/error-text";
import { inferGitProvider, repositoryCoordinates } from "@/server/git/repo-url";
import { InlineEdit } from "@/components/ui/inline-edit";
import { SettingsRow } from "@/components/ui/settings";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

/**
 * The repository connection rows every flow that takes a repository asks for:
 * creating a project (onboarding and org settings), attaching one to a
 * repo-less project, and replacing a project's token. One definition so the
 * token's permission hint stays consistent between them.
 */

export type GitProviderHint = "github" | "gitlab";

/** The provider a URL points at, for the token hint only. The server derives
 *  the stored provider itself; this never leaves the client. */
export function gitProviderFromUrl(url: string): GitProviderHint | null {
  if (url.includes("github.com")) return "github";
  if (url.includes("gitlab")) return "gitlab";
  return null;
}

/** Why `url` names no repository, by the parser the server applies, or null when it names one. */
export function repositoryUrlError(url: string): string | null {
  try {
    inferGitProvider(url);
    return null;
  } catch (error) {
    return errorText(error, "Invalid repository URL");
  }
}

/** The permissions and limitations of each supported token kind. */
const TOKEN_PERMISSIONS: Record<
  GitProviderHint,
  {
    provider: string;
    tokens: { kind: string; rows: { label: string; value: string }[]; note: string }[];
  }
> = {
  github: {
    provider: "GitHub",
    tokens: [
      {
        kind: "fine-grained token",
        rows: [
          {
            label: "Read and write",
            value: "Contents, Pull requests, Issues, Webhooks, Workflows",
          },
          { label: "Read", value: "Actions, Commit statuses" },
          {
            label: "Optional",
            value: "Administration (Read) — shows whether the branch requires signed commits",
          },
        ],
        note: "GitHub hides checks from fine-grained tokens on private repositories, so unc reads CI from Actions jobs and commit statuses. Checks posted by other apps stay invisible.",
      },
      {
        kind: "classic token",
        rows: [{ label: "Scopes", value: "repo, workflow" }],
        note: "Sees every check, including ones posted by other apps.",
      },
    ],
  },
  gitlab: {
    provider: "GitLab",
    // Group and project access tokens need `write_repository` to push over HTTPS.
    tokens: [
      {
        kind: "personal, group or project access token",
        rows: [
          { label: "Scopes", value: "api, write_repository" },
          { label: "Role", value: "Maintainer" },
        ],
        note: "write_repository lets group and project tokens push over HTTPS. Developer can push; Maintainer also registers the webhook.",
      },
    ],
  },
};

function ProviderPermissions({ provider }: { provider: GitProviderHint }) {
  const permissions = TOKEN_PERMISSIONS[provider];
  return (
    <span className="flex flex-col gap-2">
      {permissions.tokens.map((token) => (
        <span key={token.kind} className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5">
          <span className="col-span-2">
            <span className="font-medium">{permissions.provider}</span> — {token.kind}
          </span>
          {token.rows.map((row) => (
            <Fragment key={row.label}>
              <span className="opacity-70">{row.label}</span>
              <span>{row.value}</span>
            </Fragment>
          ))}
          <span className="col-span-2 opacity-70">Note: {token.note}</span>
        </span>
      ))}
    </span>
  );
}

/** What the token is for, with the permissions it needs behind a tooltip: the
 *  URL's provider once it is known, both until then. */
export function GitTokenHint({
  provider,
  coveredBy = null,
}: {
  provider: GitProviderHint | null;
  /** Label of the App or bot that covers the repository; makes the token optional. */
  coveredBy?: string | null;
}) {
  const providers: GitProviderHint[] = provider ? [provider] : ["github", "gitlab"];
  return (
    <>
      {coveredBy ? (
        <span data-testid="git-token-covered-by">
          Optional. {coveredBy} covers this repository.{" "}
        </span>
      ) : null}
      Stored server-side and checked against the repository before anything is saved.{" "}
      <Tooltip>
        <TooltipTrigger
          render={
            <span
              className="cursor-help underline decoration-dotted underline-offset-4"
              data-testid="git-token-permissions"
            />
          }
        >
          Required permissions
        </TooltipTrigger>
        <TooltipContent side="top" className="max-w-96">
          <span className="flex flex-col gap-2">
            {providers.map((p) => (
              <ProviderPermissions key={p} provider={p} />
            ))}
          </span>
        </TooltipContent>
      </Tooltip>
    </>
  );
}

interface FieldProps {
  id: string;
  value: string;
  onChange: (next: string) => void;
  disabled: boolean;
  testId: string;
  /** A refusal of this field's value, shown under the input. */
  error?: string | null;
}

export function RepoUrlRow(
  props: FieldProps & { hint?: React.ReactNode; status?: React.ReactNode },
) {
  return (
    <SettingsRow
      label="Repository URL"
      htmlFor={props.id}
      description={props.hint}
      className={props.hint ? "sm:items-start sm:[&>div:first-child]:pt-1.5" : undefined}
    >
      {/* The status names a bot login, which has no break points. */}
      <div className="flex min-w-0 flex-col gap-1 wrap-anywhere sm:w-80">
        <InlineEdit
          id={props.id}
          className="w-full"
          type="url"
          value={props.value}
          onChange={props.onChange}
          disabled={props.disabled}
          placeholder="https://github.com/org/repo"
          ariaLabel="Repository URL"
          error={props.error ?? null}
          data-testid={props.testId}
        />
        {props.status}
      </div>
    </SettingsRow>
  );
}

export function GitTokenRow({
  provider,
  coveredBy = null,
  label = "Git token",
  description,
  ...props
}: FieldProps & {
  provider: GitProviderHint | null;
  coveredBy?: string | null;
  label?: string;
  description?: React.ReactNode;
}) {
  return (
    <SettingsRow
      label={label}
      htmlFor={props.id}
      description={description ?? <GitTokenHint provider={provider} coveredBy={coveredBy} />}
    >
      <InlineEdit
        id={props.id}
        type="password"
        value={props.value}
        onChange={props.onChange}
        disabled={props.disabled}
        placeholder="Personal access token"
        // Fixed on desktop: the coverage sentence lengthens the description,
        // and a flex-shrunk input would clip its placeholder.
        className="sm:w-60 sm:shrink-0"
        ariaLabel={label}
        error={props.error ?? null}
        data-testid={props.testId}
      />
    </SettingsRow>
  );
}

export function DefaultBranchRow(props: FieldProps) {
  return (
    <SettingsRow
      label="Default branch"
      htmlFor={props.id}
      description="New tasks use this remote branch as their base by default. You can pick a different base branch when creating or configuring individual tasks."
    >
      <InlineEdit
        id={props.id}
        value={props.value}
        onChange={props.onChange}
        disabled={props.disabled}
        placeholder="main"
        ariaLabel="Default branch"
        data-testid={props.testId}
      />
    </SettingsRow>
  );
}

/** A full http(s) URL, the only shape the coverage lookup and the probe accept. */
export function isHttpRepositoryUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

export const CREDENTIAL_URL_MESSAGE =
  "Remove the username or token from the URL. Access comes from org integrations.";
export const HTTPS_REPOSITORY_URL_MESSAGE = "Enter an HTTPS repository URL.";

/**
 * The repository URL check of the project remotes contract, run before any
 * request: credential-free and HTTPS, canonicalized as the server stores it.
 * Ordinary forms run it on the raw field, onboarding on its sanitized value.
 */
export function strictRepositoryUrl(
  value: string,
): { url: string; key: string; error?: never } | { error: string; url?: never; key?: never } {
  const raw = value.trim();
  if (/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*@/i.test(raw)) return { error: CREDENTIAL_URL_MESSAGE };
  try {
    const repo = repositoryCoordinates(raw);
    if (repo.repoUrl.startsWith("https://")) return { url: repo.repoUrl, key: repo.repoUrlKey };
  } catch {
    /* Never echo the rejected value. */
  }
  return { error: HTTPS_REPOSITORY_URL_MESSAGE };
}

/** The storage identity of a repository URL, or null when it names none. */
export function repositoryKey(url: string): string | null {
  try {
    return repositoryCoordinates(url).repoUrlKey;
  } catch {
    return null;
  }
}

const REMOTE_NAME = /^[a-z0-9][a-z0-9._-]*$/;

/** The name the server gives a project's first remote, which is sent unnamed. */
export const FIRST_REMOTE_NAME = "origin";

/** A remote name as the server stores it. */
export function normalizeRemoteName(name: string): string {
  return name.trim().toLowerCase();
}

/**
 * Why `name` cannot name a new remote among the project's non-retired `rows`.
 * The first remote may go unnamed: the server names it origin.
 */
export function remoteNameError(name: string, rows: readonly { name: string }[]): string | null {
  const normalized = normalizeRemoteName(name);
  if (!normalized) return rows.length > 0 ? "Name this remote." : null;
  if (!REMOTE_NAME.test(normalized))
    return "Use lowercase letters, digits, dots, dashes or underscores, starting with a letter or digit.";
  if (rows.some((row) => row.name === normalized)) return "Another remote already uses this name.";
  return null;
}

/** Why `repoUrlKey` cannot be added beside the project's non-retired `rows`. */
export function remoteRepositoryError(
  repoUrlKey: string,
  rows: readonly { repoUrl: string }[],
): string | null {
  return rows.some((row) => repositoryKey(row.repoUrl) === repoUrlKey)
    ? "This repository is already a remote of this project."
    : null;
}

export interface RepositoryCoverageState {
  /** Label of the integration covering the typed URL, or null. */
  coveredBy: string | null;
  kind: "github_app" | "gitlab_bot" | "pat" | null;
  integrationId: string | null;
  error: { message: string } | null;
  /** True while the lookup has not answered for the current URL. */
  pending: boolean;
  /** The lookup answered for the current URL: nothing covers it. */
  uncovered: boolean;
  /**
   * Project remotes path: a settled (not placeholder, not errored) answer for
   * the current URL and scope, fetched after `deniedAt`, says one connection
   * is ready. The only thing that enables a submit.
   */
  ready: boolean;
  /** Project remotes path: what blocks the settled answer. */
  problems: readonly ConnectionProblem[];
  /** The URL the settled answer is for, or null while none is. */
  settledFor: string | null;
  retry: () => void;
}

/**
 * Whether an integration covers the repository URL being typed, looked up
 * 400ms after the last keystroke. `projectId` counts that project's grants.
 *
 * `path` is the contract the form was opened under. On `remotes` the caller
 * passes a URL that already passed `strictRepositoryUrl` (or "" while it
 * fails), and `deniedAt` is when the form's last verification was refused:
 * only an answer fetched after it can be ready.
 */
export function useRepositoryCoverage(input: {
  accountId: string;
  repoUrl: string;
  projectId?: string;
  enabled?: boolean;
  refetchOnMount?: "always";
  path?: "legacy" | "remotes";
  deniedAt?: number;
}): RepositoryCoverageState {
  const remotes = input.path === "remotes";
  const trimmed = input.repoUrl.trim();
  // The URL settles together with the path it was typed under, so a value
  // debounced on one contract is never sent to the other after a switch.
  const typed = `${remotes ? "remotes" : "legacy"}\n${trimmed}`;
  const settledTyped = useDebouncedValue(typed, 400);
  const settledRemotes = settledTyped.startsWith("remotes\n");
  const debounced = settledTyped.slice(settledTyped.indexOf("\n") + 1);
  const current = settledTyped === typed;
  const enabled = input.enabled ?? true;
  // The scoped lookup only ever sees the canonical value the strict check returns:
  // a credential URL or any other refused value keys no request.
  const remoteUrl =
    settledRemotes && debounced !== "" && strictRepositoryUrl(debounced).url === debounced
      ? debounced
      : "";
  const legacyUrl = !settledRemotes && isHttpRepositoryUrl(debounced) ? debounced : "";
  const parseable = enabled && current && (remotes ? remoteUrl !== "" : legacyUrl !== "");
  const legacy = trpc.project.repositoryCoverage.useQuery(
    { accountId: input.accountId, repoUrl: legacyUrl, projectId: input.projectId },
    {
      enabled: parseable && !remotes,
      placeholderData: keepPreviousData,
      retry: false,
      refetchOnMount: input.refetchOnMount,
    },
  );
  const scoped = trpc.projectRemotes.coverage.useQuery(
    {
      accountId: input.accountId,
      repoUrl: remoteUrl,
      ...(input.projectId ? { projectId: input.projectId } : {}),
    },
    {
      enabled: parseable && remotes,
      placeholderData: keepPreviousData,
      retry: false,
      staleTime: 0,
      refetchOnMount: true,
      refetchOnWindowFocus: true,
    },
  );
  useMissingProcedureRecheck(scoped.error);
  const query = remotes ? scoped : legacy;
  const { refetch } = query;
  const retry = () => {
    void refetch();
  };
  if (!parseable)
    return {
      coveredBy: null,
      kind: null,
      integrationId: null,
      error: null,
      pending: !current,
      uncovered: false,
      ready: false,
      problems: [],
      settledFor: null,
      retry,
    };
  if (remotes) {
    const settled =
      scoped.isSuccess && !scoped.isPlaceholderData && scoped.dataUpdatedAt > (input.deniedAt ?? 0);
    const data = settled ? scoped.data : undefined;
    return {
      coveredBy: data?.ready ? data.label : null,
      kind: data?.ready ? data.kind : null,
      integrationId: data?.ready ? data.integrationId : null,
      error: scoped.isError ? scoped.error : null,
      pending: !settled && !scoped.isError,
      uncovered: !!data && !data.ready,
      ready: !!data?.ready,
      problems: data?.problems ?? [],
      settledFor: data ? debounced : null,
      retry,
    };
  }
  const pending = legacy.isFetching || legacy.isPlaceholderData;
  return {
    coveredBy: legacy.data?.label ?? null,
    kind: pending || legacy.isError ? null : (legacy.data?.kind ?? null),
    integrationId: pending || legacy.isError ? null : (legacy.data?.integrationId ?? null),
    error: legacy.error ?? null,
    pending: pending || (legacy.data === undefined && !legacy.isError),
    uncovered: !pending && legacy.isSuccess && legacy.data === null,
    ready: false,
    problems: [],
    settledFor: null,
    retry,
  };
}

/** What blocks a settled coverage answer, in the coverage line's words. */
export function coverageProblemText(problems: readonly ConnectionProblem[]): string {
  if (problems.length === 0) return NO_INTEGRATION_COVERS_MESSAGE;
  return problems
    .map((problem) =>
      problem.code === NO_CREDENTIAL_PROBLEM
        ? NO_INTEGRATION_COVERS_MESSAGE
        : problem.code === AMBIGUOUS_COVERAGE_PROBLEM
          ? AMBIGUOUS_COVERAGE_MESSAGE
          : problem.message,
    )
    .join(" ");
}

/**
 * The coverage line under a project remotes URL field: Ready names the
 * integration; a blocked answer says why and offers the way to fix it.
 */
export function RepositoryCoverageStatus({
  coverage,
  onOpenIntegrations,
  testId,
}: {
  coverage: RepositoryCoverageState;
  onOpenIntegrations?: () => void;
  testId: string;
}) {
  const openIntegrations = onOpenIntegrations ? (
    <button
      type="button"
      className="btn btn-ghost self-start"
      data-testid={`${testId}-open-integrations`}
      onClick={onOpenIntegrations}
    >
      Open Integrations
    </button>
  ) : null;
  if (coverage.error)
    return (
      <div role="alert" className="flex flex-col gap-1 text-13" data-testid={`${testId}-error`}>
        <p className="text-destructive">Couldn&apos;t check which integration covers it.</p>
        <button
          type="button"
          className="btn btn-ghost self-start"
          data-testid={`${testId}-retry`}
          onClick={coverage.retry}
        >
          Retry
        </button>
      </div>
    );
  if (coverage.ready)
    return (
      <p role="status" className="text-13 text-[var(--tone-active)]" data-testid={testId}>
        Covered by {coverage.coveredBy}
      </p>
    );
  if (coverage.uncovered)
    return (
      <div role="status" className="flex flex-col gap-1 text-13" data-testid={`${testId}-blocked`}>
        <p className="text-t2">{coverageProblemText(coverage.problems)}</p>
        {openIntegrations}
      </div>
    );
  return null;
}

/**
 * The token check every repository form shares: the server decides while the
 * lookup is pending, a covered repository needs no token, and an uncovered one
 * without a token gets the copy that names both ways out.
 */
export type LegacyCoverage = Pick<
  RepositoryCoverageState,
  "pending" | "coveredBy" | "uncovered" | "kind" | "integrationId" | "error"
>;

export function gitTokenRequiredError(token: string, coverage: LegacyCoverage) {
  if (token || coverage.pending || coverage.coveredBy) return null;
  return coverage.uncovered ? UNCOVERED_REPOSITORY_MESSAGE : null;
}
