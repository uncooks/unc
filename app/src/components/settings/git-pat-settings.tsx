"use client";

import { getQueryKey } from "@trpc/react-query";
import type { inferRouterOutputs } from "@trpc/server";
import { Plus, RefreshCw, ShieldCheck, Trash2, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import superjson from "superjson";
import { trpc } from "@/components/providers";
import {
  KbsKeyPendingNotice,
  useKbsKeyPending,
} from "@/components/settings/kbs-key-pending-notice";
import { useSettingsSubview } from "@/components/settings/settings-modal-shell";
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
import { InlineEdit } from "@/components/ui/inline-edit";
import { PendingIcon } from "@/components/ui/pending-icon";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  SettingsAttentionCallout,
  SettingsFormActions,
  SettingsLoading,
  SettingsRow,
  SettingsSection,
} from "@/components/ui/settings";
import { Spinner } from "@/components/ui/spinner";
import { useEditorSubmission } from "@/hooks/use-editor-submission";
import { useNow } from "@/hooks/use-now";
import { useRequestErrorMessage } from "@/hooks/use-request-error-message";
import { useSealGitToken } from "@/hooks/use-seal-git-token";
import { useSettingSource } from "@/hooks/use-setting-source";
import { errorText } from "@/lib/error-text";
import { formatRelativeAgo } from "@/lib/relative-time";
import type { SealedSecretInput } from "@/lib/sealed-secret";
import { inputErrors } from "@/lib/trpc-input-errors";
import { repositoryCoordinates } from "@/server/git/repo-url";
import type { AppRouter } from "@/server/trpc/router";
import {
  formatIntegrationDateTime,
  GitPatIcon,
  gitPatName,
  GitPatRemovalEffects,
  ImpactList,
  GitPatStatusChip,
  IntegrationProjectAccessSection,
  ProjectAccessControls,
  StaleIntegrationAccessError,
  type GitPatAccessImpact,
  type IntegrationAccessActions,
  type IntegrationAccessMode,
  type IntegrationProjectOption,
} from "./integration-settings-views";

type GitPatOutputs = inferRouterOutputs<AppRouter>["accountGitPat"];
export type GitPatDetail = GitPatOutputs["get"];
type GitPatProof = GitPatOutputs["probe"];
type GitPatImpactRow = GitPatDetail["impact"][number];
export type GitPatProvider = "github" | "gitlab";

interface RevisionPair {
  lifecycleRevision: number;
  accessRevision: number;
}

export const GIT_PAT_MAX_REPOSITORIES = 50;
/**
 * Encoded input per preview request. Batched GETs share one URL, so each
 * request stays far below the batch URL cap; an oversize single URL still goes
 * alone and the transport sends it unbatched.
 */
export const GIT_PAT_PREVIEW_INPUT_BUDGET = 4000;

function revisionPair(detail: RevisionPair): RevisionPair {
  return { lifecycleRevision: detail.lifecycleRevision, accessRevision: detail.accessRevision };
}

function samePair(left: RevisionPair, right: RevisionPair): boolean {
  return (
    left.lifecycleRevision === right.lifecycleRevision &&
    left.accessRevision === right.accessRevision
  );
}

function providerLabel(provider: GitPatProvider | null): string {
  return provider === "github" ? "GitHub" : provider === "gitlab" ? "GitLab" : "the forge";
}

/** The query-string size of a GET input, as the tRPC transport encodes it. */
export function encodedQueryInputLength(input: object): number {
  return encodeURIComponent(JSON.stringify(superjson.serialize(input))).length;
}

/** Greedy batches whose encoded input fits `budget`; an item that alone exceeds it goes alone. */
export function batchByEncodedInput<T>(
  items: readonly T[],
  toInput: (batch: readonly T[]) => object,
  budget = GIT_PAT_PREVIEW_INPUT_BUDGET,
): T[][] {
  const batches: T[][] = [];
  let current: T[] = [];
  for (const item of items) {
    const next = [...current, item];
    if (current.length > 0 && encodedQueryInputLength(toInput(next)) > budget) {
      batches.push(current);
      current = [item];
    } else {
      current = next;
    }
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

/**
 * Draft URLs that can keep coverage: only a URL whose repository key is
 * already verified can be proposed by an impact preview.
 */
export function retainedPreviewBatches(
  urls: readonly string[],
  coverage: readonly { repoUrlKey: string }[],
  toInput: (batch: readonly string[]) => object,
  budget = GIT_PAT_PREVIEW_INPUT_BUDGET,
): string[][] {
  const keys = new Set(coverage.map((entry) => entry.repoUrlKey));
  const retained = urls.filter((url) => {
    try {
      return keys.has(repositoryCoordinates(url).repoUrlKey);
    } catch {
      return false;
    }
  });
  return batchByEncodedInput(retained, toInput, budget);
}

/** Server refusals of `accountGitPat`, phrased as what the token or list needs. */
export function gitPatErrorMessage(code: string, provider: GitPatProvider | null): string {
  switch (code) {
    case "git_pat_invalid_token":
      return "The token could not be sealed for this host. Enter it again and verify.";
    case "git_pat_invalid_repositories":
      return "Check the repository URLs: HTTPS clone URLs on one host, for this provider, without duplicates.";
    case "git_pat_invalid_grants":
      return "A selected project is not in this organization. Reload and try again.";
    case "git_pat_changed":
      return "This token changed elsewhere. Review the current state and try again.";
    case "git_pat_admin_required":
      return "Only owners and admins can manage personal access tokens.";
    case "git_pat_member_required":
      return "You are not a member of this organization.";
    case "integration_not_found":
      return "This token is gone. Return to the list.";
    case "transient":
      return `${providerLabel(provider)} could not be checked in time. Try again.`;
    case "git_pat_runtime_required":
      return "Verification needs a connected runtime in this organization. Connect one and try again.";
    case "unverified":
      return provider === "github"
        ? "GitHub could not confirm write access. Check that this is a classic token (ghp_…) with the repo scope; fine-grained tokens cannot be verified yet."
        : provider === "gitlab"
          ? "GitLab could not confirm write access. Check that the token belongs to a regular user, not a service account bot, with a direct Developer or higher membership on each project or its group. Access through a shared group cannot be verified."
          : "The forge could not confirm write access to these repositories.";
    case "git_pat_membership_expired":
      return "The GitLab membership on a listed repository has expired. Renew it on GitLab, then try again.";
    case "public_write_unverified":
      return "Write access to public GitHub repositories cannot be verified yet. Remove public repositories from the list.";
    case "write_denied":
      return provider === "gitlab"
        ? "The token cannot push to a listed repository. Needs a Developer or higher membership."
        : "The token cannot push to a listed repository. Needs push access to every repository.";
    case "repository_identity_mismatch":
      return "A listed repository is not the one verified before: it was renamed, moved or recreated. Edit the repository list.";
    case "credential_rejected":
      return `${providerLabel(provider)} rejected the token. Check that it is active and not revoked.`;
    case "git_pat_expired":
      return "The token has expired. Replace it with a new one.";
    case "git_pat_disabled":
      return "This token is disabled. Remove it and add a new one.";
    default:
      return code;
  }
}

function gitPatFailureText(
  // eslint-disable-next-line @typescript-eslint/no-restricted-types -- reads caught values.
  failure: unknown,
  provider: GitPatProvider | null,
  fallback: string,
): string {
  const refused = Object.values(inputErrors(failure)).find((message) => !!message);
  if (refused) return refused;
  return errorText(failure, fallback, (code) => gitPatErrorMessage(code, provider));
}

// eslint-disable-next-line @typescript-eslint/no-restricted-types -- reads caught values.
function isGitPatChanged(failure: unknown): boolean {
  return failure instanceof Error && failure.message === "git_pat_changed";
}

/** What a token needs before verification can succeed, per provider. */
export function GitPatRequirements({ provider }: { provider: GitPatProvider }) {
  return (
    <span className="flex flex-col gap-0.5" data-testid="settings-git-pat-requirements">
      {provider === "github" ? (
        <>
          <span>
            <strong>Token:</strong> a classic personal access token (<code>ghp_…</code>) with the{" "}
            <code>repo</code> scope. Fine-grained tokens cannot be verified yet.
          </span>
          <span>
            <strong>Repositories:</strong> private github.com repositories the token can push to.
            Write access to public repositories cannot be verified yet.
          </span>
        </>
      ) : (
        <>
          <span>
            <strong>Token:</strong> a regular user&apos;s personal access token with{" "}
            <code>api</code>, or <code>read_api</code> and <code>write_repository</code>. Service
            account bots are not supported.
          </span>
          <span>
            <strong>Role:</strong> direct Developer or higher on each project or its group. Access
            through a shared group cannot be verified.
          </span>
        </>
      )}
    </span>
  );
}

export interface RepoUrlCheck {
  repoUrls: string[];
  origin: string | null;
  errors: (string | null)[];
  formError: string | null;
  ok: boolean;
}

/**
 * Checks a repository list the way the server will: HTTPS clone URLs of the
 * chosen provider, all on one origin (the stored one, when editing), no
 * duplicates, 1–50 entries.
 */
export function validateRepoUrls(
  provider: GitPatProvider,
  urls: readonly string[],
  storedOrigin?: string,
): RepoUrlCheck {
  const repoUrls = urls.map((url) => url.trim());
  const errors: (string | null)[] = repoUrls.map(() => null);
  const formError =
    repoUrls.length === 0
      ? "Add at least one repository."
      : repoUrls.length > GIT_PAT_MAX_REPOSITORIES
        ? `Add at most ${String(GIT_PAT_MAX_REPOSITORIES)} repositories. Add another token for the rest.`
        : null;
  let origin = storedOrigin ?? null;
  const keys = new Set<string>();
  repoUrls.forEach((url, index) => {
    if (!url) {
      errors[index] = "Enter a repository URL.";
      return;
    }
    let repo: ReturnType<typeof repositoryCoordinates>;
    try {
      repo = repositoryCoordinates(url);
    } catch {
      errors[index] = "Enter a repository clone URL, like https://host/owner/repo.";
      return;
    }
    if (!repo.repoUrl.startsWith("https://")) {
      errors[index] = "Use an HTTPS URL.";
      return;
    }
    if (repo.gitProvider !== provider) {
      errors[index] =
        provider === "github"
          ? "Not a github.com repository. Choose GitLab for other hosts."
          : "This is a GitHub repository. Choose GitHub as the provider.";
      return;
    }
    if (storedOrigin && repo.origin !== storedOrigin) {
      errors[index] = `This token is for ${storedOrigin}. Add a separate token for another host.`;
      return;
    }
    origin ??= repo.origin;
    if (repo.origin !== origin) {
      errors[index] =
        `All repositories must be on ${origin}. Add a separate token for another host.`;
      return;
    }
    if (keys.has(repo.repoUrlKey)) {
      errors[index] = "This repository is already listed.";
      return;
    }
    keys.add(repo.repoUrlKey);
  });
  return {
    repoUrls,
    origin,
    errors,
    formError,
    ok: formError === null && errors.every((error) => error === null) && origin !== null,
  };
}

/** One project per entry, with the remotes that stop matching there. */
export function groupGitPatImpact(rows: readonly GitPatImpactRow[]): GitPatAccessImpact[] {
  const byProject = new Map<string, GitPatAccessImpact>();
  for (const row of rows) {
    const entry = byProject.get(row.projectId) ?? {
      kind: "git_pat" as const,
      projectId: row.projectId,
      projectSlug: row.projectSlug,
      remotes: [],
    };
    byProject.set(row.projectId, {
      ...entry,
      remotes: [
        ...entry.remotes,
        { remoteId: row.remoteId, remoteName: row.remoteName, repoUrl: row.repoUrl },
      ],
    });
  }
  return [...byProject.values()];
}

interface ImpactPreview extends RevisionPair {
  current: readonly GitPatImpactRow[];
  proposed: readonly GitPatImpactRow[];
}

/**
 * Remotes the batches together stop matching, or null when the batches do
 * not describe one snapshot.
 */
export function lostAcrossBatches(
  previews: readonly ImpactPreview[],
): { pair: RevisionPair; lost: GitPatImpactRow[] } | null {
  const [first] = previews;
  if (!first || previews.some((preview) => !samePair(preview, first))) return null;
  const proposed = new Set(previews.flatMap((preview) => preview.proposed.map((r) => r.remoteId)));
  return {
    pair: revisionPair(first),
    lost: first.current.filter((remote) => !proposed.has(remote.remoteId)),
  };
}

function accessInput(
  mode: IntegrationAccessMode,
  projectIds: readonly string[],
): { mode: "all_projects" } | { mode: "selected_projects"; projectIds: string[] } {
  return mode === "all_projects"
    ? { mode: "all_projects" }
    : { mode: "selected_projects", projectIds: [...projectIds] };
}

interface RepoRow {
  id: number;
  value: string;
}

function RepositoryUrlsEditor({
  rows,
  errors,
  provider,
  disabled,
  onChange,
  onAdd,
  children,
}: {
  rows: readonly RepoRow[];
  errors: readonly (string | null)[];
  provider: GitPatProvider;
  disabled?: boolean;
  onChange: (rows: RepoRow[]) => void;
  onAdd: () => void;
  /** Trailing actions beside Add repository (Verify). */
  children?: React.ReactNode;
}) {
  const placeholder =
    provider === "github" ? "https://github.com/owner/repo" : "https://gitlab.com/group/project";
  return (
    <SettingsRow
      label="Repository URLs"
      description={`HTTPS clone URLs on one host, up to ${String(GIT_PAT_MAX_REPOSITORIES)}.`}
      className="items-start max-sm:flex-col max-sm:items-stretch max-sm:gap-1.5"
    >
      <div
        className="flex w-full min-w-0 flex-col gap-1 sm:max-w-[26rem]"
        data-testid="settings-git-pat-repositories"
      >
        {rows.map((row, index) => (
          <div key={row.id} className="flex min-w-0 items-start gap-1">
            <div className="min-w-0 flex-1">
              <InlineEdit
                id={`git-pat-repo-${String(index)}`}
                type="url"
                value={row.value}
                placeholder={placeholder}
                ariaLabel={`Repository URL ${String(index + 1)}`}
                disabled={disabled}
                error={errors[index] ?? null}
                data-testid="settings-git-pat-repo-url"
                autoFocus={index > 0 && index === rows.length - 1 && row.value === ""}
                onChange={(value) => {
                  onChange(
                    rows.map((entry) => (entry.id === row.id ? { ...entry, value } : entry)),
                  );
                }}
              />
            </div>
            {rows.length > 1 ? (
              <button
                type="button"
                className="iconbtn mt-1.5"
                aria-label={`Remove repository ${String(index + 1)}`}
                disabled={disabled}
                onClick={() => {
                  onChange(rows.filter((entry) => entry.id !== row.id));
                }}
              >
                <X width={14} height={14} />
              </button>
            ) : null}
          </div>
        ))}
        <div className="mt-1 flex flex-wrap justify-end gap-2">
          <button
            type="button"
            className="btn btn-ghost"
            disabled={disabled === true || rows.length >= GIT_PAT_MAX_REPOSITORIES}
            onClick={onAdd}
            data-testid="settings-git-pat-add-repo"
          >
            <Plus className="size-4" />
            Add repository
          </button>
          {children}
        </div>
      </div>
    </SettingsRow>
  );
}

function VerifiedRepositories({
  coverage,
  now,
}: {
  coverage: readonly {
    repoUrl: string;
    repoUrlKey: string;
    membershipExpiresAt?: string | null;
    membershipExpired?: boolean;
  }[];
  now: Date;
}) {
  if (coverage.length === 0)
    return <p className="text-13 text-[var(--t3)]">No verified repositories.</p>;
  return (
    <div
      className="settings-col flex max-h-72 flex-col overflow-y-auto py-1"
      data-testid="settings-git-pat-coverage"
    >
      {coverage.map((entry) => {
        const expired =
          entry.membershipExpired ??
          (entry.membershipExpiresAt != null && Date.parse(entry.membershipExpiresAt) <= +now);
        return (
          <div
            key={entry.repoUrlKey}
            className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 px-2 py-1 text-13"
            data-testid="settings-git-pat-repo"
          >
            <span className="min-w-0 break-all font-mono">{entry.repoUrl}</span>
            {expired ? (
              <span className="chip error">Membership expired</span>
            ) : entry.membershipExpiresAt ? (
              <span className="text-12 text-[var(--t3)]">
                Membership until {formatIntegrationDateTime(new Date(entry.membershipExpiresAt))}
              </span>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

function ProviderSelect({
  value,
  disabled,
  onChange,
}: {
  value: GitPatProvider;
  disabled?: boolean;
  onChange: (provider: GitPatProvider) => void;
}) {
  return (
    <Select
      value={value}
      disabled={disabled}
      onValueChange={(next) => {
        if (next === "github" || next === "gitlab") onChange(next);
      }}
    >
      <SelectTrigger variant="picker" aria-label="Provider" data-testid="settings-git-pat-provider">
        <SelectValue>{() => providerLabel(value)}</SelectValue>
      </SelectTrigger>
      <SelectContent align="end">
        <SelectItem value="github">GitHub</SelectItem>
        <SelectItem value="gitlab">GitLab</SelectItem>
      </SelectContent>
    </Select>
  );
}

interface VerifiedDraft {
  provider: GitPatProvider;
  repoUrls: string[];
  token: SealedSecretInput;
  proof: GitPatProof;
}

interface ProjectsRetry {
  retrying: boolean;
  onRetry: () => void;
}

/**
 * The account's grantable projects, read live: a subview element is stored
 * when it opens, so a list passed in then would stay whatever had loaded by
 * that time. A project pending or blocked in deletion is listed by the read but
 * cannot be granted, so it never reaches the picker. A read that failed before
 * any data arrived is `failed`, never an empty organization.
 */
function useAccountProjects(accountId: string): {
  projects: readonly IntegrationProjectOption[];
  status: "loading" | "failed" | "ready";
  retry: ProjectsRetry;
} {
  const query = trpc.project.listForAccount.useQuery({ accountId });
  const projects = useMemo(
    () =>
      (query.data ?? [])
        .filter((project) => !project.deletion)
        .map((project) => ({
          id: project.id,
          slug: project.slug,
          repoUrl: project.repoUrl,
        })),
    [query.data],
  );
  const status = query.data ? "ready" : query.isError ? "failed" : "loading";
  return {
    projects,
    status,
    retry: {
      retrying: query.isFetching,
      onRetry: () => {
        void query.refetch();
      },
    },
  };
}

function GitPatProjectsFailed({ retrying, onRetry }: ProjectsRetry) {
  return (
    <SettingsAttentionCallout className="text-13" data-testid="settings-git-pat-projects-error">
      <span className="flex flex-wrap items-center justify-between gap-2">
        Projects could not be loaded.
        <button
          type="button"
          className="btn btn-ghost"
          disabled={retrying}
          onClick={onRetry}
          data-testid="settings-git-pat-projects-retry"
        >
          <PendingIcon pending={retrying} icon={RefreshCw} />
          Retry
        </button>
      </span>
    </SettingsAttentionCallout>
  );
}

export function GitPatAddSubview({ accountId, onDone }: { accountId: string; onDone: () => void }) {
  const subview = useSettingsSubview();
  const entryId = subview?.entryId;
  const requestErrorMessage = useRequestErrorMessage();
  const kbsKeyPending = useKbsKeyPending(accountId);
  const { projects, status: projectsStatus, retry: projectsRetry } = useAccountProjects(accountId);
  const projectsReady = projectsStatus === "ready";
  const utils = trpc.useUtils();
  const seal = useSealGitToken(accountId);
  const probe = trpc.accountGitPat.probe.useMutation();
  const create = trpc.accountGitPat.create.useMutation();
  const submission = useEditorSubmission(`git-pat:${accountId}`);
  const pending = submission.asyncProps["data-async"] === "saving";
  const now = useNow(60_000);
  const [provider, setProvider] = useState<GitPatProvider>("github");
  const [token, setToken] = useState("");
  const [rows, setRows] = useState<RepoRow[]>(() => [{ id: 0, value: "" }]);
  const [urlErrors, setUrlErrors] = useState<(string | null)[]>([]);
  const [tokenError, setTokenError] = useState<string | null>(null);
  const [verified, setVerified] = useState<VerifiedDraft | null>(null);
  const [probing, setProbing] = useState(false);
  // Verification problems show beside Verify; create failures beside Save.
  const [verifyError, setVerifyError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [mode, setMode] = useState<IntegrationAccessMode>("selected_projects");
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const nextRowId = useRef(1);
  // Bumped on every provider, token or repository edit. A verification
  // applies its outcome only while the generation it started under is current.
  const generation = useRef(0);

  const done = (): void => {
    if (subview) subview.close(entryId);
    else onDone();
  };

  const forget = (): void => {
    generation.current += 1;
    submission.changed();
    setVerified(null);
    setProbing(false);
    setVerifyError(null);
    setError(null);
  };

  const verify = async (): Promise<void> => {
    if (probing || pending) return;
    const started = generation.current;
    const plaintext = token.trim();
    const check = validateRepoUrls(
      provider,
      rows.map((row) => row.value),
    );
    setTokenError(plaintext ? null : "Enter the token.");
    setUrlErrors(check.errors);
    setVerifyError(check.formError);
    setError(null);
    if (!plaintext || !check.ok || !check.origin) return;
    setProbing(true);
    try {
      const sealed = await seal(plaintext, check.origin);
      if (!sealed) throw new Error("Enter the token.");
      const proof = await probe.mutateAsync({
        accountId,
        gitProvider: provider,
        repoUrls: check.repoUrls,
        token: sealed,
      });
      if (generation.current !== started) return;
      setVerified({ provider, repoUrls: check.repoUrls, token: sealed, proof });
    } catch (failure) {
      if (generation.current !== started) return;
      setVerified(null);
      setVerifyError(
        requestErrorMessage(failure, (value) =>
          gitPatFailureText(value, provider, "Verification failed"),
        ),
      );
    } finally {
      if (generation.current === started) setProbing(false);
    }
  };

  if (kbsKeyPending) return <KbsKeyPendingNotice />;
  return (
    <form
      className="settings-col flex flex-col gap-8"
      data-testid="settings-git-pat-form"
      onSubmit={(event) => {
        event.preventDefault();
        const draft = verified;
        if (!draft || pending || probing || !projectsReady) return;
        setError(null);
        submission.submit(async () => {
          try {
            await create.mutateAsync({
              accountId,
              gitProvider: draft.provider,
              repoUrls: draft.repoUrls,
              token: draft.token,
              access: accessInput(mode, [...selected]),
            });
          } catch (failure) {
            void utils.accountGitPat.list.invalidate({ accountId });
            setError(
              requestErrorMessage(failure, (value) =>
                gitPatFailureText(value, draft.provider, "Could not add the token"),
              ),
            );
            throw failure;
          }
          setToken("");
          forget();
          toast.success("Personal access token added");
          void utils.accountGitPat.list.invalidate({ accountId });
          void utils.accountGitPat.listForProject.invalidate();
          done();
        });
      }}
    >
      <SettingsSection
        title="Token"
        description={<GitPatRequirements provider={provider} />}
        data-testid="settings-git-pat-token-section"
      >
        <SettingsRow label="Provider">
          <ProviderSelect
            value={provider}
            disabled={pending}
            onChange={(value) => {
              setProvider(value);
              forget();
            }}
          />
        </SettingsRow>
        <SettingsRow
          label="Personal access token"
          htmlFor="git-pat-token"
          description="Write-only. It is sealed in this browser; unc never shows it again."
        >
          <InlineEdit
            id="git-pat-token"
            type="password"
            value={token}
            placeholder={provider === "github" ? "ghp_…" : "glpat-…"}
            ariaLabel="Personal access token"
            {...submission.asyncProps}
            data-testid="settings-git-pat-token"
            error={tokenError}
            onChange={(value) => {
              setToken(value);
              setTokenError(null);
              forget();
            }}
          />
        </SettingsRow>
        <RepositoryUrlsEditor
          rows={rows}
          errors={urlErrors}
          provider={provider}
          disabled={pending}
          onChange={(next) => {
            setRows(next);
            setUrlErrors([]);
            forget();
          }}
          onAdd={() => {
            setRows([...rows, { id: nextRowId.current++, value: "" }]);
            setUrlErrors([]);
            forget();
          }}
        >
          <button
            type="button"
            className="btn btn-ghost"
            disabled={probing || pending}
            onClick={() => {
              void verify();
            }}
            data-testid="settings-git-pat-verify"
          >
            <PendingIcon pending={probing} icon={ShieldCheck} className="size-4" />
            Verify
          </button>
        </RepositoryUrlsEditor>
        {verifyError ? (
          <p
            role="alert"
            className="text-12 text-destructive wrap-anywhere"
            data-testid="settings-git-pat-verify-error"
          >
            {verifyError}
          </p>
        ) : null}
        {probing ? (
          <p className="flex items-center gap-2 py-2 text-12 text-[var(--t3)]" role="status">
            <Spinner className="size-3" />
            Checking the token with {providerLabel(provider)}…
          </p>
        ) : null}
        {verified ? (
          <div className="flex flex-col" data-testid="settings-git-pat-verified">
            <SettingsRow label="Owner">
              <span className="flex min-w-0 flex-wrap items-center gap-2">
                <span className="min-w-0 break-words text-13">@{verified.proof.owner.login}</span>
                <span className="chip active">Verified</span>
              </span>
            </SettingsRow>
            <SettingsRow label="Expires">
              <span className="text-13">
                {verified.proof.expiresAt
                  ? formatIntegrationDateTime(new Date(verified.proof.expiresAt))
                  : "Not reported"}
              </span>
            </SettingsRow>
            <VerifiedRepositories coverage={verified.proof.coverage} now={now} />
          </div>
        ) : null}
      </SettingsSection>
      <SettingsSection
        title="Project access"
        description="Only integrations with All projects access can cover a new project during creation."
        data-testid="settings-git-pat-add-access"
      >
        {projectsStatus === "loading" ? (
          <p
            className="flex items-center gap-2 py-2 text-12 text-[var(--t3)]"
            role="status"
            data-testid="settings-git-pat-projects-loading"
          >
            <Spinner className="size-3" />
            Loading projects…
          </p>
        ) : projectsStatus === "failed" ? (
          <GitPatProjectsFailed {...projectsRetry} />
        ) : (
          <>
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
              projects={projects}
              disabled={pending}
              asyncState={submission.asyncProps["data-async"]}
            />
            <span
              className="mt-3 text-12 text-[var(--t3)]"
              data-testid="settings-git-pat-add-count"
            >
              {mode === "all_projects"
                ? "Current and future projects"
                : `${String(selected.size)} of ${String(projects.length)} selected`}
            </span>
          </>
        )}
      </SettingsSection>
      {error ? (
        <p
          role="alert"
          className="text-12 text-destructive wrap-anywhere"
          data-testid="settings-git-pat-error"
        >
          {error}
        </p>
      ) : null}
      <SettingsFormActions
        submitLabel="Save"
        submitTestId="settings-git-pat-submit"
        pending={pending}
        disabled={!verified || probing || !projectsReady}
        onCancel={done}
      />
    </form>
  );
}

function GitPatStatusCallout({ detail }: { detail: GitPatDetail }) {
  const expiredMemberships = detail.coverage.filter((entry) => entry.membershipExpired).length;
  const tone = (text: React.ReactNode, error: boolean) =>
    error ? (
      <div
        role="alert"
        className="rounded-8 bg-[var(--tone-error-soft)] p-3 text-13 text-[var(--tone-error-text)]"
        data-testid="settings-git-pat-status-callout"
      >
        {text}
      </div>
    ) : (
      <SettingsAttentionCallout className="text-13" data-testid="settings-git-pat-status-callout">
        {text}
      </SettingsAttentionCallout>
    );
  switch (detail.status) {
    case "expired":
      return tone(
        `The token expired${detail.expiresAt ? ` on ${formatIntegrationDateTime(new Date(detail.expiresAt))}` : ""}. Replace it with a new token.`,
        true,
      );
    case "membership_expired":
      return tone(
        "The token is still valid, but its GitLab membership has expired on every listed repository. Renew the memberships on GitLab, then refresh.",
        true,
      );
    case "partially_verified":
      return tone(
        `${String(expiredMemberships)} of ${String(detail.coverage.length)} repositories have an expired GitLab membership. Renew them on GitLab, then refresh.`,
        false,
      );
    case "unhealthy":
      return tone(
        "The last check was refused. Refresh to check again, or replace the token.",
        true,
      );
    case "unverified":
      return tone("This token is not verified. Refresh to verify it.", false);
    case "disabled":
      return tone("This token is disabled. Remove it to clean up.", false);
    case "verified":
      return null;
  }
}

export interface GitPatDetailActions extends IntegrationAccessActions {
  /** Rejects with the server's code as the message. */
  refresh: (pair: RevisionPair) => Promise<void>;
  /** Rejects with StaleIntegrationAccessError when the pair is no longer current. */
  remove: (pair: RevisionPair) => Promise<void>;
  editRepositories: (detail: GitPatDetail) => void;
  replaceToken: (detail: GitPatDetail) => void;
}

/** Remove, bound to the snapshot shown when the confirmation opened. */
function GitPatRemoveControl({
  detail,
  disabled,
  onRemove,
}: {
  detail: GitPatDetail;
  disabled?: boolean;
  onRemove: (pair: RevisionPair) => Promise<void>;
}) {
  const [frozen, setFrozen] = useState<GitPatDetail | null>(null);
  const [stage, setStage] = useState<"ready" | "removing" | "stale">("ready");
  const provider = detail.gitProvider;
  const impact = frozen ? groupGitPatImpact(frozen.impact) : [];
  return (
    <>
      <button
        type="button"
        className="btn btn-danger"
        disabled={disabled}
        onClick={() => {
          setFrozen(detail);
          setStage("ready");
        }}
        data-testid="settings-git-pat-remove"
      >
        Remove token
      </button>
      <AlertDialog
        open={frozen !== null}
        onOpenChange={(open) => {
          if (!open && stage !== "removing") setFrozen(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove {gitPatName(provider)}?</AlertDialogTitle>
            <AlertDialogDescription render={<div />}>
              {stage === "stale" ? (
                <SettingsAttentionCallout data-testid="settings-git-pat-remove-stale">
                  This token changed after you opened this confirmation. Close it, review the
                  current state, and remove it again.
                </SettingsAttentionCallout>
              ) : (
                <span className="flex flex-col gap-4 text-left">
                  <span>
                    Deletes the stored token and its project access from unc. Nothing changes on{" "}
                    {providerLabel(provider)}.
                  </span>
                  {impact.length > 0 ? (
                    <ImpactList label="Affected remotes">
                      {impact.map((entry) => (
                        <GitPatRemovalEffects key={entry.projectId} impact={entry} />
                      ))}
                    </ImpactList>
                  ) : null}
                </span>
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={stage === "removing"}>
              {stage === "stale" ? "Close" : "Cancel"}
            </AlertDialogCancel>
            {stage === "stale" ? null : (
              <AlertDialogAction
                variant="destructive"
                disabled={stage !== "ready"}
                data-testid="settings-git-pat-remove-confirm"
                onClick={(event) => {
                  event.preventDefault();
                  if (!frozen || stage !== "ready") return;
                  setStage("removing");
                  void onRemove(revisionPair(frozen)).then(
                    () => {
                      setFrozen(null);
                    },
                    (failure: Error) => {
                      if (failure instanceof StaleIntegrationAccessError) {
                        setStage("stale");
                        return;
                      }
                      setStage("ready");
                      toast.error(
                        `The token could not be removed: ${gitPatFailureText(failure, provider, "Remove failed")} Nothing has been removed.`,
                      );
                    },
                  );
                }}
              >
                <PendingIcon pending={stage === "removing"} icon={Trash2} />
                Remove token
              </AlertDialogAction>
            )}
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

export function GitPatDetailView({
  detail,
  projects,
  projectsFailed = null,
  actions,
  busy = false,
  now: fixedNow,
}: {
  detail: GitPatDetail;
  projects: readonly IntegrationProjectOption[];
  /** The project read failed: access cannot be shown or changed until a retry lands. */
  projectsFailed?: ProjectsRetry | null;
  actions: GitPatDetailActions;
  /** A committed write is reloading: no further writes until it lands. */
  busy?: boolean;
  /** Pins the clock for "Checked"; the live view ticks every minute. */
  now?: Date;
}) {
  const liveNow = useNow(60_000);
  const now = fixedNow ?? liveNow;
  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  // A later committed write (access, repositories, token) supersedes the
  // outcome of the last refresh; the status callout keeps any lasting problem.
  if (busy && refreshError !== null) setRefreshError(null);
  const provider = detail.gitProvider;
  const manageable = detail.origin !== null && provider !== null && detail.status !== "disabled";
  const locked = busy || refreshing;
  const name = gitPatName(provider);

  const refresh = (): void => {
    setRefreshing(true);
    setRefreshError(null);
    void actions
      .refresh(revisionPair(detail))
      .then(
        () => undefined,
        (failure: Error) => {
          setRefreshError(gitPatFailureText(failure, provider, "Refresh failed"));
        },
      )
      .finally(() => {
        setRefreshing(false);
      });
  };

  return (
    <div className="flex flex-col gap-8" data-testid="settings-git-pat-detail">
      <GitPatStatusCallout detail={detail} />
      <SettingsSection title="Token">
        <div className="settings-col">
          <SettingsRow label="Provider">
            <span className="flex items-center gap-2">
              <GitPatIcon gitProvider={provider} className="size-4" />
              {provider ? providerLabel(provider) : "Unknown"}
            </span>
          </SettingsRow>
          <SettingsRow label="Host" className="max-sm:flex-col max-sm:items-stretch max-sm:gap-1">
            <span className="min-w-0 break-words">{detail.origin ?? "Unknown"}</span>
          </SettingsRow>
          <SettingsRow label="Owner" className="max-sm:flex-col max-sm:items-stretch max-sm:gap-1">
            <span className="min-w-0 break-words" data-testid="settings-git-pat-owner">
              {detail.owner ? `@${detail.owner.login}` : "Unknown"}
            </span>
          </SettingsRow>
          <SettingsRow label="Token">
            <span className="flex flex-wrap items-center justify-end gap-x-3 gap-y-1">
              <span
                className="whitespace-nowrap font-mono text-12 text-[var(--t3)]"
                data-testid="settings-git-pat-suffix"
              >
                ••••{detail.secretLast4 ?? ""}
              </span>
              {manageable ? (
                <button
                  type="button"
                  className="btn btn-ghost"
                  disabled={locked}
                  onClick={() => {
                    actions.replaceToken(detail);
                  }}
                  data-testid="settings-git-pat-replace"
                >
                  Replace
                </button>
              ) : null}
            </span>
          </SettingsRow>
          <SettingsRow label="Expires">
            <span data-testid="settings-git-pat-expires">
              {detail.expiresAt
                ? formatIntegrationDateTime(new Date(detail.expiresAt))
                : "Not reported"}
            </span>
          </SettingsRow>
          <SettingsRow label="Health">
            <GitPatStatusChip status={detail.status} />
          </SettingsRow>
          <SettingsRow label="Checked">
            <span className="text-13 text-[var(--t3)]">
              {detail.healthCheckedAt
                ? formatRelativeAgo(new Date(detail.healthCheckedAt), now)
                : "Never"}
            </span>
          </SettingsRow>
        </div>
      </SettingsSection>
      <SettingsSection
        title="Repositories"
        description="Verified repositories. GitLab memberships expire on their own dates."
        action={
          manageable ? (
            <span className="flex flex-wrap gap-2">
              <button
                type="button"
                className="btn btn-ghost"
                disabled={locked}
                onClick={refresh}
                data-testid="settings-git-pat-refresh"
              >
                <PendingIcon pending={refreshing} icon={RefreshCw} className="size-4" />
                Refresh
              </button>
              <button
                type="button"
                className="btn btn-ghost"
                disabled={locked}
                onClick={() => {
                  actions.editRepositories(detail);
                }}
                data-testid="settings-git-pat-edit"
              >
                Edit
              </button>
            </span>
          ) : null
        }
      >
        {refreshError ? (
          <div className="mb-3" data-testid="settings-git-pat-refresh-error">
            <SettingsAttentionCallout>Refresh failed. {refreshError}</SettingsAttentionCallout>
          </div>
        ) : null}
        <VerifiedRepositories coverage={detail.coverage} now={now} />
      </SettingsSection>
      {projectsFailed ? (
        <SettingsSection title="Project access" data-testid="settings-git_pat-project-access">
          <GitPatProjectsFailed {...projectsFailed} />
        </SettingsSection>
      ) : (
        <IntegrationProjectAccessSection
          integrationName={name}
          provider="git_pat"
          accessMode={detail.accessMode}
          selectedProjectIds={detail.grantedProjectIds}
          accessRevision={detail.accessRevision}
          lifecycleRevision={detail.lifecycleRevision}
          projects={projects}
          actions={actions}
          strictReview
          disabled={busy}
        />
      )}
      <SettingsSection
        title="Matching remotes"
        description="Project remotes on these repositories within this token's project access. Another integration can take precedence."
        data-testid="settings-git-pat-impact"
      >
        {detail.impact.length === 0 ? (
          <p className="text-13 text-[var(--t3)]">No project remote matches these repositories.</p>
        ) : (
          <div className="settings-col flex flex-col py-1">
            {detail.impact.map((remote) => (
              <div
                key={remote.remoteId}
                className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 px-2 py-1 text-13"
              >
                <span className="font-medium">{remote.projectSlug}</span>
                <span className="text-[var(--t3)]">· {remote.remoteName}</span>
                <span className="min-w-0 break-all font-mono text-12 text-[var(--t3)]">
                  {remote.repoUrl}
                </span>
              </div>
            ))}
          </div>
        )}
      </SettingsSection>
      <SettingsSection
        title="Remove token"
        description={`Deletes the stored token and its project access from unc. Nothing changes on ${providerLabel(provider)}.`}
        action={<GitPatRemoveControl detail={detail} disabled={busy} onRemove={actions.remove} />}
      />
    </div>
  );
}

function GitPatUnavailable({ onReturn }: { onReturn: () => void }) {
  return (
    <div className="flex flex-col items-start gap-3" data-testid="settings-git-pat-unavailable">
      <div className="flex flex-col gap-1.5 rounded-8 border border-dashed border-[var(--line)] px-4 py-5 self-stretch">
        <p className="text-13 font-medium text-[var(--t1)]">Token unavailable</p>
        <p className="text-13 text-[var(--t3)]">
          It was removed, or you no longer manage this organization&apos;s integrations.
        </p>
      </div>
      <button type="button" className="btn btn-ghost" onClick={onReturn}>
        Return to the list
      </button>
    </div>
  );
}

/** A write that may have committed, followed by a read that did not complete. */
function GitPatReloadNotice({
  notice,
  retrying,
  onRetry,
  onReturn,
}: {
  notice: string | null;
  retrying: boolean;
  onRetry: () => void;
  onReturn: () => void;
}) {
  return (
    <div className="flex flex-col items-start gap-3" data-testid="settings-git-pat-reload">
      <SettingsAttentionCallout className="self-stretch text-13">
        {notice ? `${notice}. ` : "This token could not be loaded. "}
        The latest state could not be loaded.
      </SettingsAttentionCallout>
      <span className="flex flex-wrap gap-2">
        <button
          type="button"
          className="btn btn-primary"
          disabled={retrying}
          onClick={onRetry}
          data-testid="settings-git-pat-reload-retry"
        >
          <PendingIcon pending={retrying} icon={RefreshCw} />
          Retry
        </button>
        <button type="button" className="btn btn-ghost" onClick={onReturn}>
          Return to the list
        </button>
      </span>
    </div>
  );
}

function isDenied(error: { data?: { code?: string } | null } | null): boolean {
  const code = error?.data?.code;
  return code === "FORBIDDEN" || code === "NOT_FOUND";
}

/** Reads the admin detail and keeps a fresh-read confirmation bound to it. */
function useGitPatDetail(accountId: string, integrationId: string, always: boolean) {
  const utils = trpc.useUtils();
  const input = { accountId, integrationId };
  const query = trpc.accountGitPat.get.useQuery(
    input,
    always ? { refetchOnMount: "always" } : undefined,
  );
  const source = useSettingSource(getQueryKey(trpc.accountGitPat.get, input, "query"), () => {
    const detail = utils.accountGitPat.get.getData(input);
    return detail
      ? {
          accessMode: detail.accessMode,
          grantedProjectIds: detail.grantedProjectIds,
          accessRevision: detail.accessRevision,
          lifecycleRevision: detail.lifecycleRevision,
        }
      : undefined;
  });
  return { utils, input, query, source };
}

export function GitPatDetailSubview({
  accountId,
  integrationId,
}: {
  accountId: string;
  integrationId: string;
}) {
  const subview = useSettingsSubview();
  const entryId = subview?.entryId;
  const { utils, input, query, source } = useGitPatDetail(accountId, integrationId, true);
  const { projects, status: projectsStatus, retry: projectsRetry } = useAccountProjects(accountId);
  const refresh = trpc.accountGitPat.refresh.useMutation();
  const setAccess = trpc.accountGitPat.setAccess.useMutation();
  const remove = trpc.accountGitPat.remove.useMutation();
  // A write that committed; `failed` once its follow-up read did not complete.
  const [committed, setCommitted] = useState<{ notice: string; failed: boolean } | null>(null);
  const [retrying, setRetrying] = useState(false);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);

  const invalidateAll = (): void => {
    void utils.accountGitPat.get.invalidate(input);
    void utils.accountGitPat.list.invalidate({ accountId });
  };

  /** After a committed write: a confirmed fresh read, never the write again. */
  const reconcile = async (notice: string | null): Promise<void> => {
    if (notice) setCommitted({ notice, failed: false });
    void utils.accountGitPat.list.invalidate({ accountId });
    void utils.accountGitPat.listForProject.invalidate();
    try {
      await source.confirm();
      if (live.current) setCommitted(null);
    } catch {
      if (live.current && notice) setCommitted({ notice, failed: true });
    }
  };

  const retry = (): void => {
    setRetrying(true);
    void reconcile(committed?.notice ?? null).finally(() => {
      if (live.current) setRetrying(false);
    });
  };

  const returnToList = (): void => {
    subview?.close(entryId);
  };

  const committedWrite = (notice: string): void => {
    toast.success(notice);
    void reconcile(notice);
  };

  const actions: GitPatDetailActions = {
    accessSource: { read: source.source.read, refresh: source.confirm },
    previewAccess: async ({ mode, projectIds }) => {
      const selection = mode === "all_projects" ? [] : projectIds;
      const batches =
        selection.length === 0
          ? [selection]
          : batchByEncodedInput(selection, (ids) => ({
              ...input,
              access: accessInput("selected_projects", ids),
            }));
      const previews = await Promise.all(
        batches.map((ids) =>
          utils.accountGitPat.previewImpact.fetch(
            { ...input, access: accessInput(mode, ids) },
            { staleTime: 0 },
          ),
        ),
      );
      const outcome = lostAcrossBatches(previews);
      // Batches from different snapshots: a lifecycle no baseline carries,
      // so the section reloads and asks for a new decision.
      if (!outcome) return { accessRevision: -1, lifecycleRevision: -1, affected: [] };
      return { ...outcome.pair, affected: groupGitPatImpact(outcome.lost) };
    },
    saveAccess: async ({ mode, projectIds, accessRevision, lifecycleRevision }) => {
      if (lifecycleRevision === undefined) throw new StaleIntegrationAccessError();
      try {
        await setAccess.mutateAsync({
          ...input,
          lifecycleRevision,
          accessRevision,
          access: accessInput(mode, projectIds),
        });
      } catch (failure) {
        invalidateAll();
        if (isGitPatChanged(failure)) throw new StaleIntegrationAccessError();
        throw failure;
      }
      await reconcile("Access saved");
    },
    refresh: async (pair) => {
      try {
        await refresh.mutateAsync({ ...input, ...pair });
      } catch (failure) {
        // A refused refresh can still record the expiry or narrowed memberships.
        invalidateAll();
        throw failure;
      }
      committedWrite("Repositories verified");
    },
    remove: async (pair) => {
      try {
        await remove.mutateAsync({ ...input, ...pair });
      } catch (failure) {
        invalidateAll();
        if (isGitPatChanged(failure)) throw new StaleIntegrationAccessError();
        throw failure;
      }
      utils.accountGitPat.list.setData({ accountId }, (rows) =>
        rows?.filter((row) => row.id !== integrationId),
      );
      toast.success("Personal access token removed");
      returnToList();
      source.source.queryClient.removeQueries({ queryKey: source.source.queryKey, exact: true });
      void utils.accountGitPat.list.invalidate({ accountId });
      void utils.accountGitPat.listForProject.invalidate();
    },
    editRepositories: (detail) => {
      subview?.push({
        title: "Edit repositories",
        content: (
          <GitPatEditRepositoriesSubview
            accountId={accountId}
            integrationId={integrationId}
            detail={detail}
            onCommitted={committedWrite}
          />
        ),
      });
    },
    replaceToken: (detail) => {
      subview?.push({
        title: "Replace token",
        content: (
          <GitPatReplaceSubview
            accountId={accountId}
            integrationId={integrationId}
            detail={detail}
            onCommitted={committedWrite}
          />
        ),
      });
    },
  };

  const unloaded = committed && (committed.failed || query.isError) ? committed : null;
  if (unloaded)
    return (
      <GitPatReloadNotice
        notice={unloaded.notice}
        retrying={retrying}
        onRetry={retry}
        onReturn={returnToList}
      />
    );
  if (query.isError && isDenied(query.error)) return <GitPatUnavailable onReturn={returnToList} />;
  if (query.isError)
    return (
      <GitPatReloadNotice
        notice={null}
        retrying={retrying}
        onRetry={retry}
        onReturn={returnToList}
      />
    );
  // Only this open's own successful read is shown: never a cached earlier one.
  if (!query.isFetchedAfterMount || !query.data || projectsStatus === "loading")
    return <SettingsLoading />;
  return (
    <GitPatDetailView
      detail={query.data}
      projects={projects}
      projectsFailed={projectsStatus === "failed" ? projectsRetry : null}
      actions={actions}
      busy={committed !== null}
    />
  );
}

/**
 * Edit and Replace drop their draft when the token can no longer be read.
 * `open` turns false on Cancel and on unmount: work started before then
 * (a preview, sealing) must not go on to write.
 */
function usePushedSubview(accountId: string, integrationId: string) {
  const subview = useSettingsSubview();
  const entryId = subview?.entryId;
  const detail = useGitPatDetail(accountId, integrationId, false);
  const open = useRef(true);
  useEffect(() => {
    open.current = true;
    return () => {
      open.current = false;
    };
  }, []);
  return {
    ...detail,
    open,
    cancel: () => {
      open.current = false;
      subview?.pop(entryId);
    },
    pop: () => {
      subview?.pop(entryId);
    },
    close: () => {
      subview?.close(entryId);
    },
  };
}

export function GitPatEditRepositoriesSubview({
  accountId,
  integrationId,
  detail,
  onCommitted,
}: {
  accountId: string;
  integrationId: string;
  /** The snapshot the admin opened this editor from; its pair fences the save. */
  detail: GitPatDetail;
  onCommitted: (notice: string) => void;
}) {
  const { utils, input, query, source, open, cancel, pop, close } = usePushedSubview(
    accountId,
    integrationId,
  );
  const edit = trpc.accountGitPat.editRepositories.useMutation();
  const [base, setBase] = useState(detail);
  const [rows, setRows] = useState<RepoRow[]>(() =>
    detail.coverage.map((entry, index) => ({ id: index, value: entry.repoUrl })),
  );
  const [errors, setErrors] = useState<(string | null)[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [stage, setStage] = useState<"editing" | "previewing" | "saving" | "stale" | "loading">(
    "editing",
  );
  // The previewed list and what it loses, awaiting the admin's decision.
  const [lost, setLost] = useState<{ repoUrls: string[]; impact: GitPatAccessImpact[] } | null>(
    null,
  );
  const nextRowId = useRef(detail.coverage.length);
  const provider = base.gitProvider;
  const origin = base.origin;

  if (query.isError) return <GitPatUnavailable onReturn={close} />;
  if (!provider || !origin) return <GitPatUnavailable onReturn={close} />;

  const commit = async (repoUrls: string[]): Promise<void> => {
    setStage("saving");
    try {
      await edit.mutateAsync({ ...input, ...revisionPair(base), repoUrls });
    } catch (failure) {
      void utils.accountGitPat.get.invalidate(input);
      void utils.accountGitPat.list.invalidate({ accountId });
      setLost(null);
      if (isGitPatChanged(failure)) {
        setStage("stale");
        return;
      }
      setStage("editing");
      setError(gitPatFailureText(failure, provider, "Could not save the repositories"));
      return;
    }
    setLost(null);
    onCommitted("Repositories saved");
    pop();
  };

  const save = async (): Promise<void> => {
    if (stage !== "editing") return;
    const check = validateRepoUrls(
      provider,
      rows.map((row) => row.value),
      origin,
    );
    setErrors(check.errors);
    setError(check.formError);
    if (!check.ok) return;
    setStage("previewing");
    let outcome: ReturnType<typeof lostAcrossBatches>;
    try {
      const batches = retainedPreviewBatches(check.repoUrls, base.coverage, (urls) => ({
        ...input,
        repoUrls: urls,
      }));
      if (batches.length === 0) {
        // Nothing stays verified: every matching remote is lost.
        const preview = await utils.accountGitPat.previewImpact.fetch(input, { staleTime: 0 });
        outcome = { pair: revisionPair(preview), lost: [...preview.current] };
      } else {
        outcome = lostAcrossBatches(
          await Promise.all(
            batches.map((urls) =>
              utils.accountGitPat.previewImpact.fetch(
                { ...input, repoUrls: urls },
                { staleTime: 0 },
              ),
            ),
          ),
        );
      }
    } catch (failure) {
      if (!open.current) return;
      setStage("editing");
      setError(
        `Could not preview the change: ${gitPatFailureText(failure, provider, "Preview failed")} Nothing has changed.`,
      );
      return;
    }
    // Canceled while the preview ran: nothing was decided, nothing is written.
    if (!open.current) return;
    if (!outcome || !samePair(outcome.pair, base)) {
      setStage("stale");
      return;
    }
    if (outcome.lost.length > 0) {
      setLost({ repoUrls: check.repoUrls, impact: groupGitPatImpact(outcome.lost) });
      setStage("editing");
      return;
    }
    await commit(check.repoUrls);
  };

  const loadLatest = async (): Promise<void> => {
    setStage("loading");
    try {
      await source.confirm();
    } catch {
      setStage("stale");
      return;
    }
    const latest = utils.accountGitPat.get.getData(input);
    if (!latest) {
      setStage("stale");
      return;
    }
    setBase(latest);
    setRows(latest.coverage.map((entry) => ({ id: nextRowId.current++, value: entry.repoUrl })));
    setErrors([]);
    setError(null);
    setStage("editing");
  };

  const working = stage === "previewing" || stage === "saving" || stage === "loading";
  return (
    <form
      className="settings-col flex flex-col gap-8"
      data-testid="settings-git-pat-edit-form"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      {stage === "stale" || stage === "loading" ? (
        <SettingsAttentionCallout data-testid="settings-git-pat-stale">
          <span className="flex flex-wrap items-center justify-between gap-2">
            <span>
              This token changed elsewhere. Load the latest list, review it and save again.
            </span>
            <button
              type="button"
              className="btn btn-ghost"
              disabled={stage === "loading"}
              onClick={() => {
                void loadLatest();
              }}
              data-testid="settings-git-pat-load-latest"
            >
              <PendingIcon pending={stage === "loading"} icon={RefreshCw} />
              Load latest
            </button>
          </span>
        </SettingsAttentionCallout>
      ) : null}
      <SettingsSection
        title="Repositories"
        description={`Each repository is verified again with the stored token on ${origin}.`}
      >
        <RepositoryUrlsEditor
          rows={rows}
          errors={errors}
          provider={provider}
          disabled={working || stage === "stale"}
          onChange={(next) => {
            setRows(next);
            setErrors([]);
            setError(null);
          }}
          onAdd={() => {
            setRows([...rows, { id: nextRowId.current++, value: "" }]);
            setErrors([]);
          }}
        />
      </SettingsSection>
      {error ? (
        <p
          role="alert"
          className="text-12 text-destructive wrap-anywhere"
          data-testid="settings-git-pat-edit-error"
        >
          {error}
        </p>
      ) : null}
      <SettingsFormActions
        submitLabel="Verify and save"
        submitTestId="settings-git-pat-edit-submit"
        pending={working}
        disabled={stage === "stale"}
        onCancel={cancel}
      />
      <AlertDialog
        open={lost !== null}
        onOpenChange={(open) => {
          if (!open && stage !== "saving") setLost(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove repositories from {gitPatName(provider)}?</AlertDialogTitle>
            <AlertDialogDescription render={<div />}>
              <ImpactList label="Affected remotes">
                {lost?.impact.map((entry) => (
                  <GitPatRemovalEffects key={entry.projectId} impact={entry} />
                ))}
              </ImpactList>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={stage === "saving"}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={stage === "saving"}
              data-testid="settings-git-pat-edit-confirm"
              onClick={(event) => {
                event.preventDefault();
                if (lost) void commit(lost.repoUrls);
              }}
            >
              <PendingIcon pending={stage === "saving"} icon={Trash2} />
              Save repositories
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </form>
  );
}

export function GitPatReplaceSubview({
  accountId,
  integrationId,
  detail,
  onCommitted,
}: {
  accountId: string;
  integrationId: string;
  /** The snapshot the admin opened Replace from; its pair fences the write. */
  detail: GitPatDetail;
  onCommitted: (notice: string) => void;
}) {
  const { utils, input, query, source, open, cancel, pop, close } = usePushedSubview(
    accountId,
    integrationId,
  );
  const kbsKeyPending = useKbsKeyPending(accountId);
  const seal = useSealGitToken(accountId);
  const replace = trpc.accountGitPat.replace.useMutation();
  const [base, setBase] = useState(detail);
  const [token, setToken] = useState("");
  const [tokenError, setTokenError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [stage, setStage] = useState<"editing" | "saving" | "stale" | "loading">("editing");
  const provider = base.gitProvider;
  const origin = base.origin;

  if (query.isError) {
    if (token) setToken("");
    return <GitPatUnavailable onReturn={close} />;
  }
  if (!provider || !origin) return <GitPatUnavailable onReturn={close} />;
  if (kbsKeyPending) return <KbsKeyPendingNotice />;
  // A newer read than the frozen snapshot: this decision was made against old state.
  const stale =
    stage === "stale" ||
    stage === "loading" ||
    (query.data !== undefined && !samePair(revisionPair(query.data), base));

  const submit = async (): Promise<void> => {
    if (stage !== "editing" || stale) return;
    const plaintext = token.trim();
    setTokenError(plaintext ? null : "Enter the token.");
    setError(null);
    if (!plaintext) return;
    setStage("saving");
    try {
      const sealed = await seal(plaintext, origin);
      if (!sealed) throw new Error("Enter the token.");
      // Canceled while sealing: the replacement was never sent.
      if (!open.current) return;
      await replace.mutateAsync({ ...input, ...revisionPair(base), token: sealed });
    } catch (failure) {
      void utils.accountGitPat.get.invalidate(input);
      void utils.accountGitPat.list.invalidate({ accountId });
      if (isGitPatChanged(failure)) {
        setStage("stale");
        return;
      }
      setStage("editing");
      setError(gitPatFailureText(failure, provider, "Could not replace the token"));
      return;
    }
    setToken("");
    onCommitted("Token replaced");
    pop();
  };

  const loadLatest = async (): Promise<void> => {
    setStage("loading");
    try {
      await source.confirm();
    } catch {
      setStage("stale");
      return;
    }
    const latest = utils.accountGitPat.get.getData(input);
    if (!latest) {
      setStage("stale");
      return;
    }
    setBase(latest);
    setStage("editing");
  };

  return (
    <form
      className="settings-col flex flex-col gap-8"
      data-testid="settings-git-pat-replace-form"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      {stale ? (
        <SettingsAttentionCallout data-testid="settings-git-pat-stale">
          <span className="flex flex-wrap items-center justify-between gap-2">
            <span>This token changed elsewhere. Load the latest state and submit again.</span>
            <button
              type="button"
              className="btn btn-ghost"
              disabled={stage === "loading"}
              onClick={() => {
                void loadLatest();
              }}
              data-testid="settings-git-pat-load-latest"
            >
              <PendingIcon pending={stage === "loading"} icon={RefreshCw} />
              Load latest
            </button>
          </span>
        </SettingsAttentionCallout>
      ) : null}
      <SettingsSection title="New token" description={<GitPatRequirements provider={provider} />}>
        <SettingsRow label="Host">
          <span className="min-w-0 break-words text-13">{origin}</span>
        </SettingsRow>
        <SettingsRow
          label="Personal access token"
          htmlFor="git-pat-replace-token"
          description="Write-only. Every listed repository is verified again before it replaces the stored token."
        >
          <InlineEdit
            id="git-pat-replace-token"
            type="password"
            value={token}
            placeholder={provider === "github" ? "ghp_…" : "glpat-…"}
            ariaLabel="New personal access token"
            disabled={stage === "saving"}
            data-testid="settings-git-pat-replace-token"
            error={tokenError}
            onChange={(value) => {
              setToken(value);
              setTokenError(null);
              setError(null);
            }}
          />
        </SettingsRow>
      </SettingsSection>
      {error ? (
        <p
          role="alert"
          className="text-12 text-destructive wrap-anywhere"
          data-testid="settings-git-pat-replace-error"
        >
          {error}
        </p>
      ) : null}
      <SettingsFormActions
        submitLabel="Verify and replace"
        submitTestId="settings-git-pat-replace-submit"
        pending={stage === "saving"}
        disabled={stale}
        onCancel={cancel}
      />
    </form>
  );
}
