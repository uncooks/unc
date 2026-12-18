"use client";

import { Fragment } from "react";
import { keepPreviousData } from "@tanstack/react-query";

import { trpc } from "@/components/providers";
import { useDebouncedValue } from "@/hooks/use-debounced-value";
import { UNCOVERED_REPOSITORY_MESSAGE } from "@/lib/connection-label";
import { errorText } from "@/lib/error-text";
import { inferGitProvider } from "@/server/git/repo-url";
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

export interface RepositoryCoverageState {
  /** Label of the App or bot covering the typed URL, or null. */
  coveredBy: string | null;
  kind: "github_app" | "gitlab_bot" | null;
  integrationId: string | null;
  error: { message: string } | null;
  /** True while the lookup has not answered for the current URL. */
  pending: boolean;
  /** The lookup answered for the current URL: nothing covers it. */
  uncovered: boolean;
}

/**
 * Whether an App or bot covers the repository URL being typed, looked up 400ms
 * after the last keystroke. `projectId` counts that project's grants.
 */
export function useRepositoryCoverage(input: {
  accountId: string;
  repoUrl: string;
  projectId?: string;
  enabled?: boolean;
  refetchOnMount?: "always";
}): RepositoryCoverageState {
  const trimmed = input.repoUrl.trim();
  const debounced = useDebouncedValue(trimmed, 400);
  const parseable = (input.enabled ?? true) && isHttpRepositoryUrl(debounced);
  const query = trpc.project.repositoryCoverage.useQuery(
    { accountId: input.accountId, repoUrl: debounced, projectId: input.projectId },
    {
      enabled: parseable,
      placeholderData: keepPreviousData,
      retry: false,
      refetchOnMount: input.refetchOnMount,
    },
  );
  if (!parseable)
    return {
      coveredBy: null,
      kind: null,
      integrationId: null,
      error: null,
      pending: debounced !== trimmed,
      uncovered: false,
    };
  const pending = debounced !== trimmed || query.isFetching || query.isPlaceholderData;
  return {
    coveredBy: query.data?.label ?? null,
    kind: pending || query.isError ? null : (query.data?.kind ?? null),
    integrationId: pending || query.isError ? null : (query.data?.integrationId ?? null),
    error: debounced === trimmed ? (query.error ?? null) : null,
    pending: pending || (query.data === undefined && !query.isError),
    uncovered: !pending && query.isSuccess && query.data === null,
  };
}

/**
 * The token check every repository form shares: the server decides while the
 * lookup is pending, a covered repository needs no token, and an uncovered one
 * without a token gets the copy that names both ways out.
 */
export function gitTokenRequiredError(token: string, coverage: RepositoryCoverageState) {
  if (token || coverage.pending || coverage.coveredBy) return null;
  return coverage.uncovered ? UNCOVERED_REPOSITORY_MESSAGE : null;
}
