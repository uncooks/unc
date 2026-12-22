"use client";

import { getQueryKey } from "@trpc/react-query";
import type { inferRouterOutputs } from "@trpc/server";
import { Plus, RefreshCw, ShieldCheck, Trash2, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { toast } from "sonner";
import superjson from "superjson";
import { trpc } from "@/components/providers";
import { useViewer } from "@/contexts/viewer";
import {
  clientCacheGeneration,
  isClientCacheGeneration,
  onClientCacheReset,
} from "@/lib/client-cache/generation";
import { readSessionFlag, writeSessionFlag } from "@/lib/session-flags";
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
import { isTransportError } from "@/lib/server-reachability";
import { inputErrors } from "@/lib/trpc-input-errors";
import { cn } from "@/lib/utils";
import { repositoryCoordinates } from "@/server/git/repo-url";
import type { AppRouter } from "@/server/trpc/router";
import {
  formatIntegrationDateTime,
  GitPatIcon,
  gitPatName,
  gitPatShortId,
  GitPatRemovalEffects,
  ImpactList,
  GitPatStatusChip,
  IntegrationProjectAccessSection,
  ProjectAccessControls,
  StaleIntegrationAccessError,
  UnconfirmedIntegrationAccessError,
  type GitPatAccessImpact,
  type IntegrationAccessActions,
  type IntegrationAccessMode,
  type IntegrationProjectOption,
} from "./integration-settings-views";

type GitPatOutputs = inferRouterOutputs<AppRouter>["accountGitPat"];
type AccountProjectList = inferRouterOutputs<AppRouter>["project"]["listForAccount"];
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

/**
 * Server refusals of `accountGitPat`, phrased as what the token or list needs.
 * `stored` phrases a refusal of a write on an existing token, `draft` one of
 * a token being added.
 */
export function gitPatErrorMessage(
  code: string,
  provider: GitPatProvider | null,
  scope: "draft" | "stored" = "draft",
): string {
  switch (code) {
    case "git_pat_invalid_token":
      return "The token could not be sealed for this host. Enter it again and verify.";
    case "git_pat_invalid_repositories":
      return "Check the repository URLs: HTTPS clone URLs on one host, for this provider, without duplicates.";
    case "git_pat_invalid_grants":
      return scope === "stored"
        ? "A project in this token's access is being deleted. Remove it under Project access, then try again."
        : "A selected project is no longer available. Review the project selection, then save again.";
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
  scope: "draft" | "stored" = "draft",
): string {
  const refused = Object.values(inputErrors(failure)).find((message) => !!message);
  if (refused) return refused;
  return errorText(failure, fallback, (code) => gitPatErrorMessage(code, provider, scope));
}

/** A sentence as a clause of a longer one: "…saved: <clause>. Nothing has changed." */
function asClause(text: string): string {
  return text.replace(/\.$/, "");
}

// eslint-disable-next-line @typescript-eslint/no-restricted-types -- reads caught values.
function failureCode(failure: unknown): string | null {
  return failure instanceof Error ? failure.message : null;
}

// eslint-disable-next-line @typescript-eslint/no-restricted-types -- reads caught values.
function isGitPatChanged(failure: unknown): boolean {
  return failureCode(failure) === "git_pat_changed";
}

// eslint-disable-next-line @typescript-eslint/no-restricted-types -- reads caught values.
function rejectionCode(failure: unknown): string | null {
  if (typeof failure !== "object" || failure === null || !("data" in failure)) return null;
  const { data } = failure as { data?: { code?: string } | null };
  return typeof data?.code === "string" ? data.code : null;
}

function sameIds(left: readonly string[], right: readonly string[]): boolean {
  const set = new Set(left);
  return left.length === right.length && right.every((id) => set.has(id));
}

// ---------------------------------------------------------------------------
// Unconfirmed writes
// ---------------------------------------------------------------------------

/**
 * A create or remove whose outcome this browser has not seen. It outlives the
 * form that sent it: leaving and reopening Add, or Detail, must not offer a
 * second write while the first may still land.
 *
 * - create `pending`: the create is on its way from this page.
 * - create `unknown`: its response was lost; the server may or may not have
 *   it. No read settles that: a listed token with the same owner and
 *   repositories can be another admin's. An Add form lets one more create
 *   replace it only after its own confirmed reload of the token list and an
 *   explicit "Add anyway"; until that create is sent, the warning stays.
 * - remove `unknown`: a confirmed read of the token settles it.
 *
 * Fences belong to the viewer and the client session that wrote them: a
 * session change drops them, and a write that ends after it records nothing.
 * A create fence also survives a reload of its tab as an opaque session flag.
 */
type GitPatFence =
  | { kind: "create"; state: "pending" | "unknown" }
  | { kind: "remove"; state: "unknown" };

interface FenceSlot {
  key: string;
  viewerId: string;
  /** The session flag mirroring this fence across a reload, if it has one. */
  flag: string | null;
  /** The client cache generation the slot was taken in; a later one ignores its writes. */
  generation: number;
}

const createFenceSlot = (viewerId: string, accountId: string): FenceSlot => ({
  key: `create:${viewerId}:${accountId}`,
  viewerId,
  flag: `gitPatCreate:${accountId}`,
  generation: clientCacheGeneration(),
});
const removeFenceSlot = (
  viewerId: string,
  accountId: string,
  integrationId: string,
): FenceSlot => ({
  key: `remove:${viewerId}:${accountId}:${integrationId}`,
  viewerId,
  flag: null,
  generation: clientCacheGeneration(),
});

const fences = new Map<string, GitPatFence>();
const fenceListeners = new Set<() => void>();

function notifyFences(): void {
  for (const listener of fenceListeners) listener();
}

// Sign-in and sign-out purge the client cache: the outgoing viewer's fences go
// with it. The purge clears their session flags before this runs.
onClientCacheReset(() => {
  fences.clear();
  notifyFences();
});

function readFence(slot: FenceSlot): GitPatFence | undefined {
  // A slot from an ended session: a subscriber still holding it during the
  // sign-out reset must neither see nor restore that session's fence.
  if (!isClientCacheGeneration(slot.generation)) return undefined;
  const held = fences.get(slot.key);
  if (held || !slot.flag || !readSessionFlag(slot.viewerId, slot.flag)) return held;
  // Set before a reload: its response never reached this page.
  const restored: GitPatFence = { kind: "create", state: "unknown" };
  fences.set(slot.key, restored);
  return restored;
}

/** Records nothing once the session the slot was taken in has ended. */
function writeFence(slot: FenceSlot, fence: GitPatFence | null): void {
  if (!isClientCacheGeneration(slot.generation)) return;
  if (fence) fences.set(slot.key, fence);
  else fences.delete(slot.key);
  if (slot.flag) writeSessionFlag(slot.viewerId, slot.flag, fence !== null);
  notifyFences();
}

/**
 * Takes the fence when none is held, or when `replaces` names the one held;
 * false means another write is open or the session has ended.
 */
function acquireFence(slot: FenceSlot, fence: GitPatFence, replaces?: GitPatFence): boolean {
  if (!isClientCacheGeneration(slot.generation)) return false;
  const held = readFence(slot);
  if (held && (held.kind !== replaces?.kind || held.state !== replaces.state)) return false;
  writeFence(slot, fence);
  return true;
}

function subscribeFences(listener: () => void): () => void {
  fenceListeners.add(listener);
  return () => {
    fenceListeners.delete(listener);
  };
}

function useFence(slot: FenceSlot): GitPatFence | undefined {
  return useSyncExternalStore(
    subscribeFences,
    () => readFence(slot),
    () => undefined,
  );
}

/** Test seam: forget every fence held in memory, as a page reload does. */
export function resetGitPatFences(): void {
  fences.clear();
  notifyFences();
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
    verifiedAt?: string | null;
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
            {entry.verifiedAt === null ? <span className="chip">Unverified</span> : null}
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
 * cannot be granted, so it never reaches the picker. A read in error is
 * `failed` even with cached data: choices are made against the live list only.
 */
function useAccountProjects(accountId: string): {
  projects: readonly IntegrationProjectOption[];
  status: "loading" | "failed" | "ready";
  retry: ProjectsRetry;
  /** A confirmed fresh read; rejects when it does not complete. */
  confirm: () => Promise<void>;
  /**
   * The grantable project IDs as the cache holds them now, or null unless the
   * latest read succeeded. Read after an await, where the render's list is old.
   */
  current: () => ReadonlySet<string> | null;
} {
  const utils = trpc.useUtils();
  const input = { accountId };
  const query = trpc.project.listForAccount.useQuery(input);
  const { confirm, source } = useSettingSource(
    getQueryKey(trpc.project.listForAccount, input, "query"),
    () => utils.project.listForAccount.getData(input),
  );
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
  const status = query.isError ? "failed" : query.data ? "ready" : "loading";
  return {
    projects,
    status,
    retry: {
      retrying: query.isFetching,
      onRetry: () => {
        void query.refetch();
      },
    },
    confirm,
    current: () => {
      const state = source.queryClient.getQueryState<AccountProjectList>(source.queryKey);
      if (state?.status !== "success" || !state.data) return null;
      return new Set(state.data.filter((project) => !project.deletion).map(({ id }) => id));
    },
  };
}

/** Attention ink on PAT callouts: the raw tone is a fill colour, too light as light-theme text. */
const PAT_CALLOUT = "text-13 text-tone-attention-text";

function GitPatProjectsFailed({
  retrying,
  onRetry,
  message = "Projects could not be loaded.",
  "data-testid": testId = "settings-git-pat-projects-error",
}: ProjectsRetry & { message?: string; "data-testid"?: string }) {
  return (
    <SettingsAttentionCallout className={PAT_CALLOUT} data-testid={testId}>
      <span className="flex flex-wrap items-center justify-between gap-2">
        {message}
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

type GitPatListRow = GitPatOutputs["list"][number];

/**
 * The viewer's open or lost create on this account, and the reload that lets
 * an admin look for it. The reloaded list is shown, never matched: only after
 * a confirmed reload can "Add anyway" allow one more create from this form.
 */
function useCreateFence(accountId: string) {
  const utils = trpc.useUtils();
  const slot = createFenceSlot(useViewer()?.id ?? "", accountId);
  const fence = useFence(slot);
  const input = { accountId };
  const { confirm } = useSettingSource(getQueryKey(trpc.accountGitPat.list, input, "query"), () =>
    utils.accountGitPat.list.getData(input),
  );
  const [checking, setChecking] = useState(false);
  const [checkError, setCheckError] = useState<string | null>(null);
  // The token list as this form's own confirmed reload returned it.
  const [reviewed, setReviewed] = useState<readonly GitPatListRow[] | null>(null);
  const [override, setOverride] = useState(false);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  const lost = fence?.kind === "create" && fence.state === "unknown";

  return {
    slot,
    fence: fence?.kind === "create" ? fence : undefined,
    checking,
    checkError,
    reviewed: lost ? reviewed : null,
    /** The admin chose to add anyway after reviewing; spent by the next send. */
    overriding: lost && reviewed !== null && override,
    reloadList: async (): Promise<void> => {
      if (checking) return;
      setChecking(true);
      setCheckError(null);
      // A failed reload leaves nothing reviewed: Add anyway locks again.
      setReviewed(null);
      setOverride(false);
      try {
        await confirm();
        if (live.current) setReviewed(utils.accountGitPat.list.getData(input) ?? []);
      } catch {
        if (live.current) setCheckError("The token list could not be loaded.");
      } finally {
        if (live.current) setChecking(false);
      }
    },
    addAnyway: () => {
      if (reviewed !== null) setOverride(true);
    },
    spendOverride: () => {
      setOverride(false);
      setReviewed(null);
    },
  };
}

/**
 * A ghost button on the attention callout: the callout's own ink, since the
 * ghost's muted ink falls below 4.5:1 on the composited amber fill in dark.
 * Pressed actions stay enabled (Reload ignores presses while it checks, Add
 * anyway stays pressed): disabling the focused control would drop keyboard
 * focus to the page right before the list or note it reveals.
 */
const CALLOUT_ACTION = "btn btn-ghost text-tone-attention-text";

/**
 * The PAT destructive confirms, readable on their composited wash. The raw
 * destructive tone is a fill colour and fails as label text; in dark even the
 * error ink needs the lighter 10% wash, so hover brightens the label instead
 * of deepening the fill, as ghost buttons do.
 */
const PAT_DESTRUCTIVE_CONFIRM =
  "text-tone-error-text dark:bg-destructive/10 dark:hover:bg-destructive/10 dark:hover:text-[var(--t1)]";

const CREATE_UNKNOWN_TEXT =
  "A token may have been added, but its response was lost. Reload the token list and look for it before adding another: adding again may create a duplicate token that you'd need to remove.";

/**
 * The Add form's view of an open or lost create. A lost one keeps Save locked
 * until this form reloads the token list, shows it, and the admin picks
 * "Add anyway"; the warning stays until that create is sent. The form holds
 * the callout and its Reload so it can bring them into view and focus when its
 * own Save loses the response.
 */
function GitPatCreateFenceCallout({
  fence,
  calloutRef,
  reloadRef,
}: {
  fence: ReturnType<typeof useCreateFence>;
  calloutRef?: React.Ref<HTMLSpanElement>;
  reloadRef?: React.Ref<HTMLButtonElement>;
}) {
  const state = fence.fence?.state;
  if (!state) return null;
  if (state === "pending")
    return (
      <p
        className="flex items-center gap-2 py-2 text-12 text-[var(--t3)]"
        role="status"
        data-testid="settings-git-pat-create-pending"
      >
        <Spinner className="size-3" />A token is still being added. Wait for it to finish before
        adding another.
      </p>
    );
  const { reviewed } = fence;
  return (
    // A note, not an alert: the messages inside announce themselves, and
    // live regions must not nest.
    <SettingsAttentionCallout
      ref={calloutRef}
      // Clears the pane's top padding when revealed.
      className={cn(PAT_CALLOUT, "scroll-mt-3")}
      role="note"
      data-testid="settings-git-pat-create-unconfirmed"
    >
      {/* Forward order is the workflow: reload, review the list, then override. */}
      <span className="flex flex-col items-start gap-2">
        <span role="alert">{CREATE_UNKNOWN_TEXT}</span>
        <button
          ref={reloadRef}
          type="button"
          className={CALLOUT_ACTION}
          aria-disabled={fence.checking || undefined}
          onClick={() => {
            void fence.reloadList();
          }}
          data-testid="settings-git-pat-check-list"
        >
          <PendingIcon pending={fence.checking} icon={RefreshCw} />
          Reload the token list
        </button>
        {fence.checkError ? <span role="alert">{fence.checkError}</span> : null}
        {reviewed ? (
          <span className="self-stretch">
            <ImpactList label="Tokens on this account">
              <span className="flex flex-col gap-1.5" data-testid="settings-git-pat-reviewed-list">
                <span className="font-semibold">
                  {reviewed.length === 1
                    ? "1 token on this account"
                    : `${reviewed.length} tokens on this account`}
                </span>
                {reviewed.length > 0 ? (
                  <ul className="list-disc space-y-1 pl-5">
                    {reviewed.map((row) => (
                      <li key={row.id}>
                        {gitPatName(row.gitProvider)} · {gitPatShortId(row.id)}
                      </li>
                    ))}
                  </ul>
                ) : null}
              </span>
            </ImpactList>
          </span>
        ) : null}
        <button
          type="button"
          className={CALLOUT_ACTION}
          disabled={!reviewed || fence.checking}
          aria-pressed={fence.overriding}
          onClick={fence.addAnyway}
          data-testid="settings-git-pat-add-anyway"
        >
          Add anyway
        </button>
        {fence.overriding ? (
          <span role="status" data-testid="settings-git-pat-override">
            Save adds another token, even if the first one was added.
          </span>
        ) : null}
      </span>
    </SettingsAttentionCallout>
  );
}

/** The Integrations list's view of an open or lost create. */
export function GitPatCreateFenceNotice({ accountId }: { accountId: string }) {
  const fence = useCreateFence(accountId);
  const state = fence.fence?.state;
  if (!state) return null;
  if (state === "pending")
    return (
      <p
        className="flex items-center gap-2 py-2 text-12 text-[var(--t3)]"
        role="status"
        data-testid="settings-git-pat-list-create-pending"
      >
        <Spinner className="size-3" />
        Adding a personal access token…
      </p>
    );
  return (
    // A note, not an alert: the messages inside announce themselves, and
    // live regions must not nest.
    <SettingsAttentionCallout
      className={PAT_CALLOUT}
      role="note"
      data-testid="settings-git-pat-create-unconfirmed"
    >
      <span className="flex flex-col gap-2">
        <span role="alert">{CREATE_UNKNOWN_TEXT}</span>
        {fence.checkError ? <span role="alert">{fence.checkError}</span> : null}
        <span>
          <button
            type="button"
            className={CALLOUT_ACTION}
            aria-disabled={fence.checking || undefined}
            onClick={() => {
              void fence.reloadList();
            }}
            data-testid="settings-git-pat-check-list"
          >
            <PendingIcon pending={fence.checking} icon={RefreshCw} />
            Reload the token list
          </button>
        </span>
      </span>
    </SettingsAttentionCallout>
  );
}

export function GitPatAddSubview({ accountId, onDone }: { accountId: string; onDone: () => void }) {
  const subview = useSettingsSubview();
  const entryId = subview?.entryId;
  const requestErrorMessage = useRequestErrorMessage();
  const kbsKeyPending = useKbsKeyPending(accountId);
  const {
    projects,
    status: projectsStatus,
    retry: projectsRetry,
    confirm: confirmProjects,
  } = useAccountProjects(accountId);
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
  // Selected project → slug, so a project that leaves the live list can be named.
  const [selected, setSelected] = useState<ReadonlyMap<string, string>>(() => new Map());
  const [dropped, setDropped] = useState<readonly string[]>([]);
  // After a refusal for grants: Save waits for a confirmed fresh project read.
  const [recheck, setRecheck] = useState<"idle" | "checking" | "failed">("idle");
  const nextRowId = useRef(1);
  // Bumped on every provider, token or repository edit. A verification
  // applies its outcome only while the generation it started under is current.
  const generation = useRef(0);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);

  const done = (): void => {
    if (subview) subview.close(entryId);
    else onDone();
  };
  const createFence = useCreateFence(accountId);
  const fenceCalloutRef = useRef<HTMLSpanElement>(null);
  const fenceReloadRef = useRef<HTMLButtonElement>(null);
  // Set when this form's own Save loses its response. Save sits at the end of
  // the form and the warning mounts above the fields, so the next render that
  // shows the warning scrolls it into view and hands focus to Reload, its
  // only way forward: the focused Save is disabled by then.
  const revealFence = useRef(false);
  useEffect(() => {
    const callout = fenceCalloutRef.current;
    const reload = fenceReloadRef.current;
    if (!revealFence.current || !callout || !reload) return;
    revealFence.current = false;
    callout.scrollIntoView({ block: "nearest" });
    reload.focus({ preventScroll: true });
  });
  // A lost create locks this form until the admin reviewed the list and chose to add anyway.
  const fenced = createFence.fence !== undefined && !createFence.overriding;
  const frozen = pending || fenced;
  const projectsReady = projectsStatus === "ready" && recheck === "idle";

  // The selection follows the live list: a project that left it is dropped
  // and named, never sent.
  const liveIds = new Set(projects.map((project) => project.id));
  if (projectsStatus === "ready" && [...selected.keys()].some((id) => !liveIds.has(id))) {
    const gone = [...selected].filter(([id]) => !liveIds.has(id)).map(([, slug]) => slug);
    setSelected(new Map([...selected].filter(([id]) => liveIds.has(id))));
    setDropped([...dropped, ...gone]);
  }

  const forget = (): void => {
    generation.current += 1;
    submission.changed();
    setVerified(null);
    setProbing(false);
    setVerifyError(null);
    setError(null);
  };

  const verify = async (): Promise<void> => {
    if (probing || frozen) return;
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

  const recheckProjects = async (): Promise<void> => {
    setRecheck("checking");
    try {
      await confirmProjects();
      if (!live.current) return;
      setRecheck("idle");
      setError("Review the project selection, then save again.");
    } catch {
      if (live.current) setRecheck("failed");
    }
  };

  const save = (): void => {
    const draft = verified;
    if (!draft || pending || probing || fenced || !projectsReady) return;
    const slot = createFence.slot;
    const lost: GitPatFence = { kind: "create", state: "unknown" };
    // Taken before the request leaves: a second Add, even a reopened one,
    // cannot send while this outcome is open. Adding anyway replaces the lost
    // create's fence, and spends the choice on this one send.
    const overriding = createFence.overriding;
    if (!acquireFence(slot, { kind: "create", state: "pending" }, overriding ? lost : undefined))
      return;
    if (overriding) createFence.spendOverride();
    setError(null);
    setDropped([]);
    const projectIds = [...selected.keys()].filter((id) => liveIds.has(id));
    // Settles the fence whether or not this form is still open.
    const outcome = create
      .mutateAsync({
        accountId,
        gitProvider: draft.provider,
        repoUrls: draft.repoUrls,
        token: draft.token,
        access: accessInput(mode, projectIds),
      })
      .then(
        () => {
          // Signed out or in since: that session's create is not this page's to report.
          if (!isClientCacheGeneration(slot.generation)) return;
          writeFence(slot, null);
          toast.success("Personal access token added");
          void utils.accountGitPat.list.invalidate({ accountId });
          void utils.accountGitPat.listForProject.invalidate();
        },
        // eslint-disable-next-line @typescript-eslint/no-restricted-types -- reads caught values.
        (failure: unknown) => {
          if (!isClientCacheGeneration(slot.generation)) throw failure;
          // No structured answer: the server may still add it. A refused
          // add-anyway leaves the earlier lost create as unknown as it was.
          writeFence(slot, isTransportError(failure) || overriding ? lost : null);
          void utils.accountGitPat.list.invalidate({ accountId });
          throw failure;
        },
      );
    submission.submit(async () => {
      try {
        await outcome;
      } catch (failure) {
        if (!live.current) throw failure;
        if (isTransportError(failure)) {
          // The outcome above left its warning unless the session changed since.
          if (isClientCacheGeneration(slot.generation)) revealFence.current = true;
          throw failure;
        }
        if (failureCode(failure) === "git_pat_invalid_grants") {
          void recheckProjects();
          throw failure;
        }
        setError(
          requestErrorMessage(failure, (value) =>
            gitPatFailureText(value, draft.provider, "Could not add the token"),
          ),
        );
        throw failure;
      }
      if (!live.current) return;
      setToken("");
      forget();
      done();
    });
  };

  if (kbsKeyPending) return <KbsKeyPendingNotice />;
  return (
    <form
      className="tone-ink settings-col flex flex-col gap-8"
      data-testid="settings-git-pat-form"
      onSubmit={(event) => {
        event.preventDefault();
        save();
      }}
    >
      {/* Above the fields it locks: why the form is locked comes first, with the way out. */}
      {pending ? null : (
        <GitPatCreateFenceCallout
          fence={createFence}
          calloutRef={fenceCalloutRef}
          reloadRef={fenceReloadRef}
        />
      )}
      <SettingsSection
        title="Token"
        description={<GitPatRequirements provider={provider} />}
        data-testid="settings-git-pat-token-section"
      >
        <SettingsRow label="Provider">
          <ProviderSelect
            value={provider}
            disabled={frozen}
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
            disabled={frozen}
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
          disabled={frozen}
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
            disabled={probing || frozen}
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
        {recheck === "checking" ? (
          <p
            className="flex items-center gap-2 py-2 text-12 text-[var(--t3)]"
            role="status"
            data-testid="settings-git-pat-rechecking"
          >
            <Spinner className="size-3" />
            Checking which projects are still available…
          </p>
        ) : recheck === "failed" ? (
          <GitPatProjectsFailed
            retrying={false}
            onRetry={() => {
              void recheckProjects();
            }}
          />
        ) : projectsStatus === "loading" ? (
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
              selected={new Set(selected.keys())}
              onSelectedChange={(value) => {
                submission.changed();
                setDropped([]);
                setSelected(
                  new Map(
                    projects
                      .filter((project) => value.has(project.id))
                      .map((project) => [project.id, project.slug]),
                  ),
                );
              }}
              projects={projects}
              disabled={frozen}
              asyncState={submission.asyncProps["data-async"]}
            />
            {dropped.length > 0 ? (
              <span
                className="mt-3 text-12 text-[var(--t2)]"
                role="status"
                data-testid="settings-git-pat-dropped"
              >
                Removed {dropped.join(", ")} from the selection:{" "}
                {dropped.length === 1 ? "it is" : "they are"} no longer available.
              </span>
            ) : null}
            <span
              className="mt-3 text-12 text-[var(--t3)]"
              data-testid="settings-git-pat-add-count"
            >
              {mode === "all_projects"
                ? "Current and future projects"
                : `${String(projects.filter((project) => selected.has(project.id)).length)} of ${String(projects.length)} selected`}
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
      {pending ? (
        <p
          className="text-12 text-[var(--t3)]"
          role="status"
          data-testid="settings-git-pat-dispatched"
        >
          Adding the token. Leaving won&apos;t stop it.
        </p>
      ) : null}
      <SettingsFormActions
        submitLabel="Save"
        submitTestId="settings-git-pat-submit"
        pending={pending}
        disabled={!verified || probing || !projectsReady || fenced}
        cancelDisabled={pending}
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
      <SettingsAttentionCallout
        className={PAT_CALLOUT}
        data-testid="settings-git-pat-status-callout"
      >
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
  /** A confirmed fresh read of this token; rejects when it does not complete. */
  confirmLatest: () => Promise<GitPatDetail>;
  /**
   * Keeps exactly `projectIds` (Selected) under `pair`, dropping the grants of
   * projects being deleted. Rejects with StaleIntegrationAccessError on a new
   * pair. A lost response resolves: the Detail container reports its outcome.
   */
  repairAccess: (pair: RevisionPair, projectIds: readonly string[]) => Promise<void>;
}

/** The repair as the admin saw it when the confirmation opened. */
interface RepairSnapshot {
  pair: RevisionPair;
  grantedProjectIds: readonly string[];
  unavailable: GitPatDetail["unavailableGrants"];
}

function listNames(names: readonly string[]): string {
  if (names.length <= 1) return names.join("");
  return `${names.slice(0, -1).join(", ")} and ${names.at(-1) ?? ""}`;
}

/**
 * Grants on projects being deleted: they block every stored-token write, and
 * only an explicit, confirmed removal drops them.
 */
function GitPatUnavailableGrants({
  detail,
  projects,
  disabled,
  actions,
}: {
  detail: GitPatDetail;
  projects: readonly IntegrationProjectOption[];
  disabled: boolean;
  actions: GitPatDetailActions;
}) {
  const [frozen, setFrozen] = useState<RepairSnapshot | null>(null);
  const [stage, setStage] = useState<"confirming" | "checking" | "saving">("confirming");
  const [dialogError, setDialogError] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<string | null>(null);
  // One per opened confirmation; dismissing it before the write ends that attempt.
  const attempt = useRef(0);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
      attempt.current += 1;
    };
  }, []);
  const slugs = new Map(projects.map((project) => [project.id, project.slug]));
  const byName = (left: { name: string }, right: { name: string }): number =>
    left.name.localeCompare(right.name);
  const kept = (frozen?.grantedProjectIds ?? [])
    .map((id) => ({ id, name: slugs.get(id) ?? `project ${gitPatShortId(id)}` }))
    .toSorted(byName);
  const removed = (frozen?.unavailable ?? [])
    .map((grant) => ({ id: grant.projectId, name: grant.projectSlug }))
    .toSorted(byName);

  const dismiss = (): void => {
    attempt.current += 1;
    setFrozen(null);
    setStage("confirming");
    setDialogError(null);
  };

  const confirm = async (): Promise<void> => {
    if (!frozen || stage !== "confirming") return;
    const mine = ++attempt.current;
    const current = (): boolean => live.current && attempt.current === mine;
    setStage("checking");
    setDialogError(null);
    let fresh: GitPatDetail;
    try {
      fresh = await actions.confirmLatest();
    } catch {
      if (!current()) return;
      setStage("confirming");
      setDialogError("Project access could not be checked. Try again.");
      return;
    }
    if (!current()) return;
    if (
      !samePair(revisionPair(fresh), frozen.pair) ||
      !sameIds(fresh.grantedProjectIds, frozen.grantedProjectIds) ||
      !sameIds(
        fresh.unavailableGrants.map((grant) => grant.projectId),
        frozen.unavailable.map((grant) => grant.projectId),
      )
    ) {
      dismiss();
      setOutcome("Project access changed elsewhere. Review the updated access and try again.");
      return;
    }
    setStage("saving");
    try {
      await actions.repairAccess(frozen.pair, frozen.grantedProjectIds);
    } catch (failure) {
      if (!live.current) return;
      setFrozen(null);
      setStage("confirming");
      setOutcome(
        failure instanceof StaleIntegrationAccessError
          ? "Project access changed elsewhere. Review the updated access and try again."
          : `Project access could not be saved: ${asClause(gitPatFailureText(failure, detail.gitProvider, "Save failed", "stored"))}. Nothing has changed.`,
      );
      return;
    }
    if (!live.current) return;
    setFrozen(null);
    setStage("confirming");
    setOutcome(null);
  };

  const report = outcome ? (
    <span data-testid="settings-git-pat-repair-outcome">{outcome}</span>
  ) : null;
  if (detail.unavailableGrants.length === 0 && frozen === null)
    return report ? (
      <SettingsAttentionCallout className={PAT_CALLOUT}>{report}</SettingsAttentionCallout>
    ) : null;
  const names = detail.unavailableGrants.map((grant) => grant.projectSlug);
  return (
    <>
      <SettingsAttentionCallout
        className={PAT_CALLOUT}
        data-testid="settings-git-pat-unavailable-grants"
      >
        <span className="flex flex-col gap-2">
          {report}
          <span>
            This token still has access to {names.length === 1 ? "a project" : "projects"} being
            deleted: {listNames(names)}. Refresh, Edit, Replace and access changes stay blocked
            until you remove {names.length === 1 ? "it" : "them"}.
          </span>
          <span>
            <button
              type="button"
              className="btn btn-ghost"
              disabled={disabled || frozen !== null}
              onClick={() => {
                attempt.current += 1;
                setOutcome(null);
                setDialogError(null);
                setStage("confirming");
                setFrozen({
                  pair: revisionPair(detail),
                  grantedProjectIds: detail.grantedProjectIds,
                  unavailable: detail.unavailableGrants,
                });
              }}
              data-testid="settings-git-pat-remove-unavailable"
            >
              Remove from access
            </button>
          </span>
        </span>
      </SettingsAttentionCallout>
      <AlertDialog
        open={frozen !== null}
        onOpenChange={(open) => {
          // Once the write is sent, leaving would not stop it.
          if (!open && stage !== "saving") dismiss();
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove projects being deleted from this token?</AlertDialogTitle>
            {/* Full width: the mobile header centres and shrinks its items, and a list of short names would narrow to a column. */}
            <AlertDialogDescription render={<div />} className="w-full">
              <span className="flex flex-col gap-3 text-left">
                <ImpactList label="Project access changes">
                  <span
                    className="flex flex-col gap-1.5 text-[var(--t1)]"
                    data-testid="settings-git-pat-repair-removed"
                  >
                    {/* The names decide this removal: body ink, not the description's muted ink. */}
                    <span className="font-semibold">Removed from access</span>
                    <ul className="list-disc space-y-1 pl-5">
                      {removed.map((project) => (
                        <li key={project.id}>{project.name}</li>
                      ))}
                    </ul>
                  </span>
                  <span
                    className="flex flex-col gap-1.5 text-[var(--t1)]"
                    data-testid="settings-git-pat-repair-kept"
                  >
                    <span className="font-semibold">Keeps access</span>
                    {kept.length > 0 ? (
                      <ul className="list-disc space-y-1 pl-5">
                        {kept.map((project) => (
                          <li key={project.id}>{project.name}</li>
                        ))}
                      </ul>
                    ) : (
                      <span>No projects will keep access.</span>
                    )}
                  </span>
                </ImpactList>
                {stage === "saving" ? (
                  <span role="status" className="text-[var(--t3)]">
                    Removing. Leaving won&apos;t stop it.
                  </span>
                ) : null}
                {dialogError ? (
                  <SettingsAttentionCallout className={PAT_CALLOUT}>
                    {dialogError}
                  </SettingsAttentionCallout>
                ) : null}
              </span>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel
              disabled={stage === "saving"}
              data-testid="settings-git-pat-remove-unavailable-cancel"
            >
              Cancel
            </AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              className={PAT_DESTRUCTIVE_CONFIRM}
              disabled={stage !== "confirming"}
              data-testid="settings-git-pat-remove-unavailable-confirm"
              onClick={(event) => {
                event.preventDefault();
                void confirm();
              }}
            >
              <PendingIcon pending={stage !== "confirming"} icon={Trash2} />
              {stage === "checking" ? "Checking…" : "Remove from access"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

/** Project access while the picker cannot show every grant: the scope from the token itself. */
function GitPatScopeSummary({
  detail,
  retry,
  missing,
}: {
  detail: GitPatDetail;
  retry: ProjectsRetry;
  /** Grants the loaded project list does not hold; 0 when the read failed. */
  missing: number;
}) {
  const count = detail.grantedProjectIds.length;
  return (
    <SettingsSection title="Project access" data-testid="settings-git_pat-project-access">
      <p className="mb-3 text-13" data-testid="settings-git-pat-scope-summary">
        {detail.accessMode === "all_projects"
          ? "All projects: current and future."
          : count === 0
            ? "Selected projects: none selected."
            : `${String(count)} selected ${count === 1 ? "project" : "projects"}; their names could not be loaded.`}
      </p>
      {missing > 0 ? (
        <GitPatProjectsFailed
          {...retry}
          message={`${String(missing)} granted ${missing === 1 ? "project isn't" : "projects aren't"} in the loaded project list.`}
          data-testid="settings-git-pat-missing-projects"
        />
      ) : (
        <GitPatProjectsFailed {...retry} />
      )}
    </SettingsSection>
  );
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
                className={PAT_DESTRUCTIVE_CONFIRM}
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
  projectsRetry,
  actions,
  busy = false,
  notice = null,
  repairOutcome = null,
  now: fixedNow,
}: {
  detail: GitPatDetail;
  projects: readonly IntegrationProjectOption[];
  /** The project read failed: access cannot be shown or changed until a retry lands. */
  projectsFailed?: ProjectsRetry | null;
  /** Reloads projects when a grant is missing from the loaded list. */
  projectsRetry?: ProjectsRetry;
  actions: GitPatDetailActions;
  /** A committed write is reloading: no further writes until it lands. */
  busy?: boolean;
  /** Why this detail asks for review, above everything else. */
  notice?: string | null;
  /** What a fresh read showed after a grant repair lost its response. */
  repairOutcome?: string | null;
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
  const projectIds = new Set(projects.map((project) => project.id));
  // Every grant must be on screen before a write can widen or replace it.
  const missing = projectsFailed
    ? 0
    : detail.grantedProjectIds.filter((id) => !projectIds.has(id)).length;
  const scopeRetry = projectsFailed ?? (missing > 0 ? projectsRetry : undefined);
  const accessBlocked = detail.unavailableGrants.length > 0;
  const writesLocked = locked || accessBlocked || scopeRetry !== undefined;

  const refresh = (): void => {
    setRefreshing(true);
    setRefreshError(null);
    void actions
      .refresh(revisionPair(detail))
      .then(
        () => undefined,
        (failure: Error) => {
          setRefreshError(gitPatFailureText(failure, provider, "Refresh failed", "stored"));
        },
      )
      .finally(() => {
        setRefreshing(false);
      });
  };

  return (
    <div className="tone-ink flex flex-col gap-8" data-testid="settings-git-pat-detail">
      {notice ? (
        <SettingsAttentionCallout
          className={PAT_CALLOUT}
          data-testid="settings-git-pat-review-notice"
        >
          {notice}
        </SettingsAttentionCallout>
      ) : null}
      {repairOutcome ? (
        <SettingsAttentionCallout
          className={PAT_CALLOUT}
          data-testid="settings-git-pat-repair-lost"
        >
          {repairOutcome}
        </SettingsAttentionCallout>
      ) : null}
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
                  disabled={writesLocked}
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
        description={
          detail.coverage.some((entry) => entry.verifiedAt === null)
            ? "Unverified repository. Refresh to verify access."
            : provider === "gitlab"
              ? "Verified repositories. GitLab memberships expire on their own dates."
              : "Verified repositories."
        }
        action={
          manageable ? (
            <span className="flex flex-wrap gap-2">
              <button
                type="button"
                className="btn btn-ghost"
                disabled={writesLocked}
                onClick={refresh}
                data-testid="settings-git-pat-refresh"
              >
                <PendingIcon pending={refreshing} icon={RefreshCw} className="size-4" />
                Refresh
              </button>
              <button
                type="button"
                className="btn btn-ghost"
                disabled={writesLocked}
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
            <SettingsAttentionCallout className={PAT_CALLOUT}>
              Refresh failed. {refreshError}
            </SettingsAttentionCallout>
          </div>
        ) : null}
        <VerifiedRepositories coverage={detail.coverage} now={now} />
      </SettingsSection>
      <GitPatUnavailableGrants
        detail={detail}
        projects={projects}
        disabled={busy}
        actions={actions}
      />
      {scopeRetry ? (
        <GitPatScopeSummary detail={detail} retry={scopeRetry} missing={missing} />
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
          disabled={busy || accessBlocked}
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
      <SettingsAttentionCallout className={cn("self-stretch", PAT_CALLOUT)}>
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

/**
 * A grant repair whose response was lost, while no read has shown the current
 * access: it may or may not have been saved, so the token is not shown.
 */
function GitPatRepairUnconfirmed({
  checking,
  onCheck,
  onReturn,
}: {
  checking: boolean;
  onCheck: () => void;
  onReturn: () => void;
}) {
  return (
    <div
      className="flex flex-col items-start gap-3"
      data-testid="settings-git-pat-repair-unconfirmed"
    >
      <SettingsAttentionCallout className={cn("self-stretch", PAT_CALLOUT)} role="note">
        {checking ? (
          <span role="status" className="flex items-center gap-2">
            <Spinner className="size-3" />
            The removal&apos;s response was lost. Checking the current access…
          </span>
        ) : (
          <span role="alert">
            The removal&apos;s response was lost and the current access could not be read, so it may
            or may not have been saved.
          </span>
        )}
      </SettingsAttentionCallout>
      <span className="flex flex-wrap gap-2">
        <button
          type="button"
          className="btn btn-primary"
          disabled={checking}
          onClick={onCheck}
          data-testid="settings-git-pat-repair-check"
        >
          <PendingIcon pending={checking} icon={RefreshCw} />
          Check again
        </button>
        <button type="button" className="btn btn-ghost" onClick={onReturn}>
          Return to the list
        </button>
      </span>
    </div>
  );
}

/** A remove whose response was lost: nothing of the token is shown until a read settles it. */
function GitPatRemoveUnconfirmed({
  checking,
  error,
  onReload,
  onReturn,
}: {
  checking: boolean;
  error: string | null;
  onReload: () => void;
  onReturn: () => void;
}) {
  return (
    <div
      className="flex flex-col items-start gap-3"
      data-testid="settings-git-pat-remove-unconfirmed"
    >
      <SettingsAttentionCallout className={cn("self-stretch", PAT_CALLOUT)} role="note">
        <span className="flex flex-col gap-1">
          <span role="alert">
            Removal could not be confirmed. The token may already be removed.
          </span>
          {error ? <span role="alert">{error}</span> : null}
        </span>
      </SettingsAttentionCallout>
      <span className="flex flex-wrap gap-2">
        <button
          type="button"
          className="btn btn-primary"
          disabled={checking}
          onClick={onReload}
          data-testid="settings-git-pat-remove-reload"
        >
          <PendingIcon pending={checking} icon={RefreshCw} />
          Reload
        </button>
        <button type="button" className="btn btn-ghost" onClick={onReturn}>
          Return to the list
        </button>
      </span>
    </div>
  );
}

/**
 * The access a lost repair's outcome describes. Deletion can start on a kept
 * project without moving either revision, so the grants are part of it.
 */
function repairBasis(detail: GitPatDetail): string {
  return JSON.stringify([
    detail.lifecycleRevision,
    detail.accessRevision,
    [...detail.grantedProjectIds].sort(),
    detail.unavailableGrants.map((grant) => grant.projectId).sort(),
  ]);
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

const REVIEW_NOTICE =
  "This token changed elsewhere. Review its repositories and project access before you try again.";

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
  const {
    projects,
    status: projectsStatus,
    confirm: confirmProjects,
    current: currentProjects,
  } = useAccountProjects(accountId);
  const refresh = trpc.accountGitPat.refresh.useMutation();
  const setAccess = trpc.accountGitPat.setAccess.useMutation();
  const remove = trpc.accountGitPat.remove.useMutation();
  // A write that committed; `failed` once its follow-up read did not complete.
  const [committed, setCommitted] = useState<{ notice: string; failed: boolean } | null>(null);
  const [retrying, setRetrying] = useState(false);
  // Edit or Replace found the token changed: nothing is shown or written until
  // a confirmed read lands, then the fresh state carries a review notice.
  const [review, setReview] = useState<"loading" | "failed" | "notice" | null>(null);
  // A project read that did not confirm: access stays hidden until a retry lands.
  const [projectsUnconfirmed, setProjectsUnconfirmed] = useState(false);
  const [projectsRetrying, setProjectsRetrying] = useState(false);
  const removeKey = removeFenceSlot(useViewer()?.id ?? "", accountId, integrationId);
  const removeFence = useFence(removeKey);
  const [removeCheck, setRemoveCheck] = useState<{ checking: boolean; error: string | null }>({
    checking: false,
    error: null,
  });
  // A grant repair whose response was lost. Held here, not in the repair
  // control: a failed read replaces the token view, and the report must stay.
  const [lostRepair, setLostRepair] = useState<
    | { stage: "checking" }
    | { stage: "failed" }
    // `basis` is the access the outcome was read from: it is shown only while that is current.
    | { stage: "read"; outcome: string; basis: string }
    | null
  >(null);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  const provider = query.data?.gitProvider ?? null;

  const invalidateAll = (): void => {
    void utils.accountGitPat.get.invalidate(input);
    void utils.accountGitPat.list.invalidate({ accountId });
  };

  /** After a committed write: a confirmed fresh read, never the write again. */
  const reconcile = async (notice: string | null): Promise<void> => {
    if (notice) {
      setCommitted({ notice, failed: false });
      setReview(null);
    }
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

  const retryProjects = async (): Promise<void> => {
    setProjectsRetrying(true);
    try {
      await confirmProjects();
      if (live.current) setProjectsUnconfirmed(false);
    } catch {
      if (live.current) setProjectsUnconfirmed(true);
    } finally {
      if (live.current) setProjectsRetrying(false);
    }
  };

  const runReview = async (): Promise<void> => {
    setReview("loading");
    const [detailRead, projectsRead] = await Promise.allSettled([
      source.confirm(),
      confirmProjects(),
    ]);
    if (!live.current) return;
    setProjectsUnconfirmed(projectsRead.status === "rejected");
    setReview(detailRead.status === "fulfilled" ? "notice" : "failed");
  };

  const reloadAfterRemove = async (): Promise<void> => {
    setRemoveCheck({ checking: true, error: null });
    let error: string | null = null;
    try {
      await source.confirm();
      writeFence(removeKey, null);
    } catch (failure) {
      const code = rejectionCode(failure);
      if (code === "NOT_FOUND") {
        // Confirmed missing: the only case that drops the member-safe row.
        writeFence(removeKey, null);
        utils.accountGitPat.list.setData({ accountId }, (rows) =>
          rows?.filter((row) => row.id !== integrationId),
        );
        void utils.accountGitPat.list.invalidate({ accountId });
        void utils.accountGitPat.listForProject.invalidate();
      } else if (code === "FORBIDDEN") {
        // The detail is out of reach; whether the row exists is the list's to say.
        writeFence(removeKey, null);
        void utils.accountGitPat.list.invalidate({ accountId });
      } else {
        error = "The token could not be loaded. Try again.";
      }
    }
    if (live.current) setRemoveCheck({ checking: false, error });
  };

  const returnToList = (): void => {
    subview?.close(entryId);
  };

  const committedWrite = (notice: string): void => {
    toast.success(notice);
    void reconcile(notice);
  };

  const confirmLatest = async (): Promise<GitPatDetail> => {
    await source.confirm();
    const fresh = utils.accountGitPat.get.getData(input);
    if (!fresh) throw new Error("integration_not_found");
    return fresh;
  };

  const startReview = (): void => {
    void runReview();
  };

  /** Reports a lost repair only from a confirmed read of the token. */
  const readAfterLostRepair = async (): Promise<void> => {
    setLostRepair({ stage: "checking" });
    let fresh: GitPatDetail;
    try {
      fresh = await confirmLatest();
    } catch (failure) {
      if (!live.current) return;
      // Gone or no longer managed: the unavailable view says so.
      const code = rejectionCode(failure);
      setLostRepair(code === "NOT_FOUND" || code === "FORBIDDEN" ? null : { stage: "failed" });
      return;
    }
    if (!live.current) return;
    setLostRepair({
      stage: "read",
      basis: repairBasis(fresh),
      outcome:
        fresh.unavailableGrants.length === 0
          ? "The removal's response was lost. The current access no longer includes projects being deleted."
          : "The removal's response was lost. The current access still includes projects being deleted; remove them again.",
    });
  };

  /** A grant write without a response: reported against a current read, never as unchanged. */
  const lostAccessWrite = async (
    // eslint-disable-next-line @typescript-eslint/no-restricted-types -- reads caught values.
    failure: unknown,
  ): Promise<UnconfirmedIntegrationAccessError> => {
    try {
      await confirmLatest();
    } catch {
      return new UnconfirmedIntegrationAccessError(
        "The save's response was lost and the current access could not be read, so it may or may not have been saved. Reload this token to check.",
        { cause: failure },
      );
    }
    return new UnconfirmedIntegrationAccessError(
      "The save's response was lost. The access shown is the current access; check it before changing it again.",
      { cause: failure },
    );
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
      let previews: ImpactPreview[];
      try {
        previews = await Promise.all(
          batches.map((ids) =>
            utils.accountGitPat.previewImpact.fetch(
              { ...input, access: accessInput(mode, ids) },
              { staleTime: 0 },
            ),
          ),
        );
      } catch (failure) {
        throw new Error(
          asClause(gitPatFailureText(failure, provider, "Preview failed", "stored")),
          {
            cause: failure,
          },
        );
      }
      const outcome = lostAcrossBatches(previews);
      // Batches from different snapshots: a lifecycle no baseline carries,
      // so the section reloads and asks for a new decision.
      if (!outcome) return { accessRevision: -1, lifecycleRevision: -1, affected: [] };
      return { ...outcome.pair, affected: groupGitPatImpact(outcome.lost) };
    },
    saveAccess: async ({ mode, projectIds, accessRevision, lifecycleRevision }, stillShown) => {
      if (lifecycleRevision === undefined) throw new StaleIntegrationAccessError();
      // Deletion can start on a granted project without moving either
      // revision: the grants are classified again right before the write.
      const before = utils.accountGitPat.get.getData(input);
      let fresh: GitPatDetail;
      try {
        fresh = await confirmLatest();
      } catch (failure) {
        throw new Error("the current access could not be checked", { cause: failure });
      }
      if (
        !samePair(revisionPair(fresh), { accessRevision, lifecycleRevision }) ||
        (before !== undefined && !sameIds(fresh.grantedProjectIds, before.grantedProjectIds))
      )
        throw new StaleIntegrationAccessError();
      if (fresh.unavailableGrants.length > 0)
        throw new Error(
          "a project in this token's access is being deleted; remove it from access first",
        );
      // The picker this choice came from may have gone or locked while the token was read.
      if (!live.current || (stillShown && !stillShown()))
        throw new Error("the project access view closed before saving");
      const liveProjects = currentProjects();
      if (!liveProjects) throw new Error("the project list could not be confirmed");
      if (mode === "selected_projects" && projectIds.some((id) => !liveProjects.has(id)))
        throw new Error("a selected project is no longer available");
      // All → Selected keeps every project the admin saw. A project that
      // appeared since would lose access without a decision: review again.
      if (
        mode === "selected_projects" &&
        fresh.accessMode === "all_projects" &&
        !sameIds(projectIds, [...liveProjects])
      )
        throw new Error(
          "the project list changed while saving; review the projects and choose Selected again",
        );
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
        if (isTransportError(failure)) throw await lostAccessWrite(failure);
        throw new Error(asClause(gitPatFailureText(failure, provider, "Save failed", "stored")), {
          cause: failure,
        });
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
        if (isTransportError(failure)) {
          // No answer: it may have been removed. Only a read settles it.
          writeFence(removeKey, { kind: "remove", state: "unknown" });
          return;
        }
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
    confirmLatest,
    repairAccess: async (pair, projectIds) => {
      setLostRepair(null);
      try {
        await setAccess.mutateAsync({
          ...input,
          ...pair,
          access: accessInput("selected_projects", projectIds),
        });
      } catch (failure) {
        invalidateAll();
        if (isGitPatChanged(failure)) throw new StaleIntegrationAccessError();
        if (!isTransportError(failure)) throw failure;
        if (live.current) void readAfterLostRepair();
        return;
      }
      await reconcile("Projects being deleted removed from access");
    },
    editRepositories: (detail) => {
      setReview(null);
      subview?.push({
        title: "Edit repositories",
        content: (
          <GitPatEditRepositoriesSubview
            accountId={accountId}
            integrationId={integrationId}
            detail={detail}
            onCommitted={committedWrite}
            onStale={startReview}
          />
        ),
      });
    },
    replaceToken: (detail) => {
      setReview(null);
      subview?.push({
        title: "Replace token",
        content: (
          <GitPatReplaceSubview
            accountId={accountId}
            integrationId={integrationId}
            detail={detail}
            onCommitted={committedWrite}
            onStale={startReview}
          />
        ),
      });
    },
  };

  if (removeFence)
    return (
      <GitPatRemoveUnconfirmed
        checking={removeCheck.checking}
        error={removeCheck.error}
        onReload={() => {
          void reloadAfterRemove();
        }}
        onReturn={returnToList}
      />
    );
  if (lostRepair && lostRepair.stage !== "read")
    return (
      <GitPatRepairUnconfirmed
        checking={lostRepair.stage === "checking"}
        onCheck={() => {
          void readAfterLostRepair();
        }}
        onReturn={returnToList}
      />
    );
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
  if (review === "loading") return <SettingsLoading />;
  if (query.isError && isDenied(query.error)) return <GitPatUnavailable onReturn={returnToList} />;
  if (review === "failed")
    return (
      <GitPatReloadNotice
        notice="This token changed elsewhere"
        retrying={false}
        onRetry={startReview}
        onReturn={returnToList}
      />
    );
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
  const projectsRetry: ProjectsRetry = {
    retrying: projectsRetrying,
    onRetry: () => {
      void retryProjects();
    },
  };
  return (
    <GitPatDetailView
      detail={query.data}
      projects={projects}
      projectsFailed={projectsStatus === "failed" || projectsUnconfirmed ? projectsRetry : null}
      projectsRetry={projectsRetry}
      actions={actions}
      busy={committed !== null}
      notice={review === "notice" ? REVIEW_NOTICE : null}
      repairOutcome={
        lostRepair?.stage === "read" && lostRepair.basis === repairBasis(query.data)
          ? lostRepair.outcome
          : null
      }
    />
  );
}

/** Edit and Replace after the token changed: the only way on is a fresh review in Detail. */
function GitPatStaleCallout({ onReview }: { onReview: () => void }) {
  return (
    <SettingsAttentionCallout className={PAT_CALLOUT} data-testid="settings-git-pat-stale">
      <span className="flex flex-wrap items-center justify-between gap-2">
        <span>This token changed elsewhere.</span>
        <button
          type="button"
          className="btn btn-ghost"
          onClick={onReview}
          data-testid="settings-git-pat-review-changes"
        >
          Review changes
        </button>
      </span>
    </SettingsAttentionCallout>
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
  onStale,
}: {
  accountId: string;
  integrationId: string;
  /** The snapshot the admin opened this editor from; its pair fences the save. */
  detail: GitPatDetail;
  onCommitted: (notice: string) => void;
  /** The token changed elsewhere: Detail reloads it for review. */
  onStale: () => void;
}) {
  const { utils, input, query, open, cancel, pop, close } = usePushedSubview(
    accountId,
    integrationId,
  );
  const edit = trpc.accountGitPat.editRepositories.useMutation();
  const base = detail;
  const [rows, setRows] = useState<RepoRow[]>(() =>
    detail.coverage.map((entry, index) => ({ id: index, value: entry.repoUrl })),
  );
  const [errors, setErrors] = useState<(string | null)[]>([]);
  const [error, setError] = useState<string | null>(null);
  // `saving` is the write on its way: from there, leaving no longer stops it.
  const [stage, setStage] = useState<"editing" | "previewing" | "saving" | "stale">("editing");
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
      setError(gitPatFailureText(failure, provider, "Could not save the repositories", "stored"));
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
        `Could not preview the change: ${gitPatFailureText(failure, provider, "Preview failed", "stored")} Nothing has changed.`,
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

  const working = stage === "previewing" || stage === "saving";
  return (
    <form
      className="tone-ink settings-col flex flex-col gap-8"
      data-testid="settings-git-pat-edit-form"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      {stage === "stale" ? (
        <GitPatStaleCallout
          onReview={() => {
            onStale();
            cancel();
          }}
        />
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
      {stage === "saving" ? (
        <p
          className="text-12 text-[var(--t3)]"
          role="status"
          data-testid="settings-git-pat-dispatched"
        >
          Saving the repositories. Leaving won&apos;t stop it.
        </p>
      ) : null}
      <SettingsFormActions
        submitLabel="Verify and save"
        submitTestId="settings-git-pat-edit-submit"
        pending={working}
        disabled={stage === "stale"}
        cancelDisabled={stage === "saving"}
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
  onStale,
}: {
  accountId: string;
  integrationId: string;
  /** The snapshot the admin opened Replace from; its pair fences the write. */
  detail: GitPatDetail;
  onCommitted: (notice: string) => void;
  /** The token changed elsewhere: Detail reloads it for review. */
  onStale: () => void;
}) {
  const { utils, input, query, open, cancel, pop, close } = usePushedSubview(
    accountId,
    integrationId,
  );
  const kbsKeyPending = useKbsKeyPending(accountId);
  const seal = useSealGitToken(accountId);
  const replace = trpc.accountGitPat.replace.useMutation();
  const base = detail;
  const [token, setToken] = useState("");
  const [tokenError, setTokenError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // `sealing` can still be abandoned; `saving` is the replacement on its way.
  const [stage, setStage] = useState<"editing" | "sealing" | "saving" | "stale">("editing");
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
    stage === "stale" || (query.data !== undefined && !samePair(revisionPair(query.data), base));

  const submit = async (): Promise<void> => {
    if (stage !== "editing" || stale) return;
    const plaintext = token.trim();
    setTokenError(plaintext ? null : "Enter the token.");
    setError(null);
    if (!plaintext) return;
    setStage("sealing");
    try {
      const sealed = await seal(plaintext, origin);
      if (!sealed) throw new Error("Enter the token.");
      // Canceled while sealing: the replacement was never sent.
      if (!open.current) return;
      setStage("saving");
      await replace.mutateAsync({ ...input, ...revisionPair(base), token: sealed });
    } catch (failure) {
      void utils.accountGitPat.get.invalidate(input);
      void utils.accountGitPat.list.invalidate({ accountId });
      if (isGitPatChanged(failure)) {
        setStage("stale");
        return;
      }
      setStage("editing");
      setError(gitPatFailureText(failure, provider, "Could not replace the token", "stored"));
      return;
    }
    setToken("");
    onCommitted("Token replaced");
    pop();
  };

  const working = stage === "sealing" || stage === "saving";
  return (
    <form
      className="tone-ink settings-col flex flex-col gap-8"
      data-testid="settings-git-pat-replace-form"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      {stale ? (
        <GitPatStaleCallout
          onReview={() => {
            setToken("");
            onStale();
            cancel();
          }}
        />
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
            disabled={working || stale}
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
      {stage === "saving" ? (
        <p
          className="text-12 text-[var(--t3)]"
          role="status"
          data-testid="settings-git-pat-dispatched"
        >
          Replacing the token. Leaving won&apos;t stop it.
        </p>
      ) : null}
      <SettingsFormActions
        submitLabel="Verify and replace"
        submitTestId="settings-git-pat-replace-submit"
        pending={working}
        disabled={stale}
        cancelDisabled={stage === "saving"}
        onCancel={cancel}
      />
    </form>
  );
}
