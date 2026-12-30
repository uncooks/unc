"use client";
import {
  useKbsKeyPending,
  KbsKeyPendingNotice,
} from "@/components/settings/kbs-key-pending-notice";
import { useRequestErrorMessage } from "@/hooks/use-request-error-message";
import type { OnboardingDraft, OnboardingDraftPatch } from "@/lib/onboarding";
import { type SealedSecretInput } from "@/lib/sealed-secret";

import { RepositoryRuntimeRequired } from "@/components/repository-runtime-required";
import { useEffect, useRef, useState, type Ref } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { getQueryKey } from "@trpc/react-query";
import { toast } from "sonner";
import { trpc } from "@/components/providers";
import { InlineEdit } from "@/components/ui/inline-edit";
import {
  SettingsAttentionCallout,
  SettingsField,
  SettingsFormActions,
  SettingsRow,
} from "@/components/ui/settings";
import { Textarea } from "@/components/ui/textarea";
import { PlaybookPicker } from "@/components/playbook-picker";
import { Checkbox } from "@/components/ui/checkbox";
import { Switch } from "@/components/ui/switch";
import { projectDefaultKinds } from "@/lib/project-default-kinds";
import { PROJECT_DESCRIPTION_MAX } from "@/lib/project-description";
import { slugFromRepositoryUrl } from "@/lib/slugify-handle";
import { PROJECT_SLUG_MAX } from "@/lib/slug-regex";
import { UNCOVERED_REPOSITORY_MESSAGE } from "@/lib/connection-label";
import { inputErrors } from "@/lib/trpc-input-errors";
import {
  CREDENTIAL_URL_MESSAGE,
  HTTPS_REPOSITORY_URL_MESSAGE,
  RepoUrlRow,
  RepositoryCoverageStatus,
  coverageProblemText,
  strictRepositoryUrl,
  useRepositoryCoverage,
} from "@/components/repository-fields";
import { ReconcileRetry, RemoteFormFailureNotice } from "@/components/repository-form-feedback";
import { useDebouncedValue } from "@/hooks/use-debounced-value";
import {
  type ActionGuard,
  SupersededActionError,
  useFormActions,
  requireCurrentAction,
} from "@/hooks/use-form-actions";
import {
  UNVERIFIED_REPOSITORY_MESSAGE,
  useRemoteVerification,
} from "@/hooks/use-remote-verification";
import { verificationFailure } from "@/lib/write-outcome";
import { readAuthoritative } from "@/lib/authoritative-read";

export interface OnboardingProjectRepository {
  repoUrl: string;
  // A selected repository can have an incomplete connection after a reload.
  connection: { kind: "pat" } | { kind: "github_app" | "gitlab_bot"; integrationId: string } | null;
  gitToken?: SealedSecretInput;
}

/**
 * One field, in the settings shape — label left, control right.
 * Both hosts (the org-settings subview and the onboarding page) render this
 * form on a settings surface, so there is one shape and no mode to pick.
 */
function CreateField({
  label,
  htmlFor,
  description,
  children,
}: {
  label: string;
  htmlFor: string;
  description?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <SettingsRow label={label} htmlFor={htmlFor} description={description}>
      {children}
    </SettingsRow>
  );
}

/** The control for a `CreateField`: a settings value that is simply a field. */
function CreateInput({
  id,
  value,
  onChange,
  disabled,
  placeholder,
  ariaLabel,
  testId,
  error,
}: {
  id: string;
  value: string;
  onChange: (next: string) => void;
  disabled: boolean;
  placeholder: string;
  ariaLabel: string;
  testId: string;
  error: string | null;
}) {
  return (
    <InlineEdit
      id={id}
      value={value}
      onChange={onChange}
      disabled={disabled}
      placeholder={placeholder}
      ariaLabel={ariaLabel}
      error={error}
      data-testid={testId}
    />
  );
}

/** Project form inputs that can carry their own error. */
type ProjectField = "slug" | "repoUrl" | "gitToken";

const SLUG_TOO_LONG_MESSAGE = `Slug must be at most ${String(PROJECT_SLUG_MAX)} characters`;

export const UNCONFIRMED_PROJECT_MESSAGE =
  "Couldn't confirm the project was created. Check the project list before trying again.";
const UNCONFIRMED_ONBOARDING_PROJECT_MESSAGE = "Couldn't confirm the project was created.";

function normalizeSlug(slug: string): string {
  return slug.trim().toLowerCase().replace(/\s+/g, "-");
}

export function ProjectCreateForm({
  accountId,
  onCancel,
  cancelLabel,
  onCreated,
  onConnectRuntime,
  onCreatingChange,
  onOpenIntegrations,
  onboarding,
  repository = null,
}: {
  onboarding?: {
    initialDraft: OnboardingDraft;
    revision: () => number;
    /**
     * Saves the Project step's draft composed at `composedRevision`; resolves to
     * the saved revision or null. A guard binds a submit's flush to that submit.
     */
    saveDraft: (
      draft: OnboardingDraftPatch,
      composedRevision: number,
      guard?: ActionGuard,
    ) => Promise<number | null>;
    refresh: () => Promise<void>;
    /**
     * Reads setup status from the server after a create whose outcome is
     * unknown. Rejects when the read fails; "superseded" when newer progress
     * already replaced this form's.
     */
    reconcile: () => Promise<"completed" | "unfinished" | "superseded">;
    /** Back to Git from the revision the form's own flush saved. */
    onBack: (revision: number) => void;
    /** Back to the runtime step from the revision the form's own flush saved. */
    onConnectRuntime: (revision: number) => void;
    connectRuntimeButtonRef?: Ref<HTMLButtonElement>;
    connectRuntimeError?: string | null;
    stepError?: string | null;
  };
  repository?: OnboardingProjectRepository | null;
  accountId: string;
  onConnectRuntime?: () => void;
  /** Leaves the form for the organization's integrations. */
  onOpenIntegrations?: () => void;
  onCreatingChange?: (creating: boolean) => void;
  onCancel?: (composedRevision: number) => void;
  cancelLabel?: string;
  onCreated?: (project: { id: string; slug: string }) => void;
}) {
  const requestErrorMessage = useRequestErrorMessage();
  // eslint-disable-next-line @typescript-eslint/no-restricted-types -- caught values are formatted by requestErrorMessage.
  const showError = (error: unknown, format?: (error: unknown) => string) => {
    const message = requestErrorMessage(error, format);
    if (message) toast.error(message);
  };
  const kbsKeyPending = useKbsKeyPending(accountId);
  const utils = trpc.useUtils();
  const queryClient = useQueryClient();
  async function projectCreated(p: { id: string; slug: string } | null | undefined) {
    if (!p) return;
    await Promise.all([
      utils.project.list.invalidate(),
      utils.project.listForAccount.invalidate({ accountId }),
    ]);
    toast.success("Project created");
    if (onboarding) setCreated(true);
    onCreated?.({ id: p.id, slug: p.slug });
  }
  const [connectRepository, setConnectRepository] = useState(true);
  const [playbookIds, setPlaybookIds] = useState<string[]>(
    onboarding?.initialDraft.playbookIds ?? [],
  );
  const [defaultKinds, setDefaultKinds] = useState(onboarding?.initialDraft.defaultKinds ?? true);
  const [memoryEnabled, setMemoryEnabled] = useState(
    onboarding?.initialDraft.memoryEnabled ?? true,
  );
  const [slug, setSlug] = useState(onboarding?.initialDraft.slug ?? "");
  const [slugTouched, setSlugTouched] = useState(false);
  const [description, setDescription] = useState(onboarding?.initialDraft.description ?? "");
  const [repoUrl, setRepoUrl] = useState("");
  const [created, setCreated] = useState(false);
  const hasRepository = onboarding ? repository !== null : connectRepository;
  const safeRepoUrl = onboarding ? (repository?.repoUrl ?? "") : repoUrl.trim();
  const verification = useRemoteVerification(accountId);
  const [unconfirmed, setUnconfirmed] = useState(false);
  const trimmedRepoUrl = repoUrl.trim();
  const strict = !onboarding && trimmedRepoUrl ? strictRepositoryUrl(trimmedRepoUrl) : null;
  const typedRepoUrl = useDebouncedValue(trimmedRepoUrl, 400);
  // A credential is refused at once; any other shape once typing stops.
  const strictError =
    strict?.error && (strict.error === CREDENTIAL_URL_MESSAGE || typedRepoUrl === trimmedRepoUrl)
      ? strict.error
      : null;
  const runtime = trpc.runtime.repositoryStatus.useQuery(
    { accountId },
    {
      enabled: !onboarding && connectRepository,
      refetchInterval: (query) =>
        !onboarding && connectRepository && !query.state.data?.connected ? 5_000 : false,
    },
  );
  // Only a resolved disconnected status blocks the normal form.
  const runtimeRequired = !onboarding && connectRepository && runtime.data?.connected === false;
  const coverage = useRepositoryCoverage({
    accountId,
    repoUrl: strict?.url ?? "",
    enabled: !onboarding && connectRepository,
    deniedAt: verification.deniedAt,
  });
  const coverageReady = !!strict?.url && coverage.ready && coverage.settledFor === strict.url;
  const connection = repository?.connection;
  const savedUrlError =
    onboarding && safeRepoUrl ? strictRepositoryUrl(safeRepoUrl).error : undefined;
  const repositoryAttention =
    onboarding && repository && !created
      ? !safeRepoUrl ||
        !connection ||
        (connection.kind !== "pat" && !connection.integrationId.trim())
        ? "Check the repository again on the Git step."
        : savedUrlError === HTTPS_REPOSITORY_URL_MESSAGE
          ? "Go back to the Git step and enter an HTTPS repository URL."
          : savedUrlError
            ? "Check the repository again on the Git step."
            : connection.kind === "pat" && !repository.gitToken
              ? "Enter the token again on the Git step. It isn't kept after a reload."
              : null
      : null;

  // The page remounts this form on any external progress change, so the
  // revision at mount is the one every draft write of this form composes on.
  const [composedRevision] = useState(onboarding ? onboarding.revision() : 0);
  const draft = { slug, description, memoryEnabled, defaultKinds, playbookIds };
  const draftKey = JSON.stringify(draft);
  const queuedDraft = useRef(draftKey);
  const draftSave = useRef(onboarding?.saveDraft);
  const draftTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    draftSave.current = onboarding?.saveDraft;
  }, [onboarding?.saveDraft]);
  // The draft refuses an over-long slug, so no save is sent until it fits;
  // the Slug field shows why.
  const slugTooLong = slug.length > PROJECT_SLUG_MAX;
  useEffect(() => {
    if (!draftSave.current || slugTooLong) return;
    const t = setTimeout(() => {
      draftTimer.current = null;
      if (queuedDraft.current === draftKey) return;
      // Record the scheduled patch before awaiting it so reverting an edit
      // still queues the newer value while an older save is in flight.
      queuedDraft.current = draftKey;
      void draftSave
        .current?.(JSON.parse(draftKey) as OnboardingDraftPatch, composedRevision)
        .catch(() => undefined);
    }, 400);
    draftTimer.current = t;
    return () => {
      clearTimeout(t);
    };
  }, [draftKey, slugTooLong, composedRevision]);
  /**
   * Onboarding: resolves to the revision the flush saved, or null when it was
   * refused. A submit's flush carries the submit's `current`, so a Skip or an
   * unmount while it waits in the queue keeps it from being sent.
   */
  async function persistDraft(current?: () => boolean): Promise<number | null | undefined> {
    if (draftTimer.current) {
      clearTimeout(draftTimer.current);
      draftTimer.current = null;
    }
    if (!onboarding) return undefined;
    const saved = await onboarding.saveDraft(
      draft,
      composedRevision,
      current ? { current } : undefined,
    );
    if (saved != null) queuedDraft.current = draftKey;
    return saved;
  }
  function changeRepository(url: string) {
    setRepoUrl(url);
    verification.clear();
    setUnconfirmed(false);
    // The token refusal judged the previous repository's coverage.
    clearFieldErrors("repoUrl", "gitToken", ...(slugTouched ? [] : (["slug"] as const)));
    if (!slugTouched) setSlug(slugFromRepositoryUrl(url));
  }
  const submitting = useRef(false);
  const [pending, setPending] = useState(false);
  const actions = useFormActions();
  /**
   * A create whose outcome is unknown is settled by a read before Create is
   * offered again: pending while it runs, failed until a Retry of the read succeeds.
   */
  const [reconciling, setReconciling] = useState<"pending" | "failed" | null>(null);
  // Refusals of one input, shown under it and cleared when it changes. Inputs
  // are disabled while a request is pending, so a refusal always names the
  // value still in the field.
  const [fieldErrors, setFieldErrors] = useState<Partial<Record<ProjectField, string>>>({});
  const clearFieldErrors = (...fields: ProjectField[]) => {
    setFieldErrors((current) =>
      fields.some((field) => current[field])
        ? Object.fromEntries(
            Object.entries(current).filter(([field]) => !fields.includes(field as ProjectField)),
          )
        : current,
    );
  };
  const slugError = slugTooLong ? SLUG_TOO_LONG_MESSAGE : (fieldErrors.slug ?? null);
  /** Show a failure under the input it refuses, or as a toast. */
  // eslint-disable-next-line @typescript-eslint/no-restricted-types -- caught values are formatted by requestErrorMessage.
  const fail = (error: unknown, format?: (error: unknown) => string) => {
    // The form already shows the switch: it follows the new contract or remounts.
    // The user left or replaced the action before anything was sent.
    if (error instanceof SupersededActionError) return;
    const refused = inputErrors(error);
    const next: Partial<Record<ProjectField, string>> = {};
    const slugRefusal = refused.slug ?? refused["draft.slug"];
    if (slugRefusal) next.slug = slugRefusal;
    // The repository fields exist only in the settings host.
    if (!onboarding && refused.repoUrl) next.repoUrl = refused.repoUrl;
    if (!onboarding && error instanceof Error && error.message === UNCOVERED_REPOSITORY_MESSAGE)
      next.gitToken = UNCOVERED_REPOSITORY_MESSAGE;
    if (Object.keys(next).length) setFieldErrors(next);
    else showError(error, format);
  };

  async function remotesCreated(p: { id: string; slug: string }) {
    await Promise.all([
      utils.project.list.invalidate(),
      utils.project.listForAccount.invalidate({ accountId }),
      utils.projectRemotes.list.invalidate({ accountId }),
    ]);
    toast.success("Project created");
    onCreated?.({ id: p.id, slug: p.slug });
  }

  /**
   * Reads what an unconfirmed create left behind. Nothing is sent again: the
   * form keeps its draft and offers Create only once the read has answered.
   */
  async function reconcileCreate(): Promise<void> {
    setReconciling("pending");
    try {
      if (onboarding) {
        // A completed status leaves onboarding and newer progress remounts this
        // form; an unfinished one keeps the draft with the notice.
        if ((await onboarding.reconcile()) === "unfinished") setUnconfirmed(true);
      } else {
        // The create may have committed: show what the list says, never resend.
        setUnconfirmed(true);
        const input = { accountId };
        await readAuthoritative({
          queryClient,
          queryKey: getQueryKey(trpc.project.listForAccount, input, "query"),
          read: () => utils.client.project.listForAccount.query(input),
          join: () => utils.project.listForAccount.fetch(input, { staleTime: 0 }),
          publish: (projects) => {
            utils.project.listForAccount.setData(input, projects);
          },
          // Rows carry dates, which only their serialized form compares.
          same: (a, b) => JSON.stringify(a) === JSON.stringify(b),
        });
        void utils.project.list.invalidate();
        void utils.projectRemotes.list.invalidate({ accountId });
      }
      setReconciling(null);
    } catch {
      setReconciling("failed");
    }
  }

  /** New project on the project remotes contract: probe, then create with its preview. */
  async function createOnRemotes(current: () => boolean): Promise<void> {
    const slugValue = normalizeSlug(slug);
    if (!slugValue) {
      setFieldErrors({ slug: "Slug is required" });
      return;
    }
    const url = connectRepository ? (strict?.url ?? null) : null;
    let preview;
    if (connectRepository) {
      if (!url || !coverageReady) {
        setFieldErrors({
          repoUrl:
            strict?.error ??
            (url ? coverageProblemText(coverage.problems) : "Repository URL is required"),
        });
        return;
      }
      if (runtimeRequired) {
        verification.setFailure({ kind: "runtime" });
        return;
      }
      requireCurrentAction(current);
      try {
        preview = await utils.client.projectRemotes.probe.mutate({ accountId, repoUrl: url });
      } catch (error) {
        if (!verification.refuse(error, { repoUrl: url }))
          verification.setFailure({ kind: "message", message: UNVERIFIED_REPOSITORY_MESSAGE });
        return;
      }
    }
    requireCurrentAction(current);
    onCreatingChange?.(true);
    try {
      const created = await utils.client.projectRemotes.createForAccount.mutate({
        accountId,
        slug: slugValue,
        description,
        memoryEnabled,
        playbookIds,
        defaultKinds,
        ...(preview ? { preview } : {}),
      });
      await remotesCreated(created);
    } catch (error) {
      const slugRefusal = inputErrors(error).slug;
      if (slugRefusal) setFieldErrors({ slug: slugRefusal });
      else if (!verification.refuse(error, { repoUrl: url })) await reconcileCreate();
    } finally {
      onCreatingChange?.(false);
    }
  }

  /**
   * First-run Create on the project remotes contract, from the revision the
   * flush saved: verify the saved repository, then create with that preview.
   * A PAT travels only through the direct client, never a mutation cache.
   */
  async function createOnboardingOnRemotes(
    setup: NonNullable<typeof onboarding>,
    revision: number,
    current: () => boolean,
  ): Promise<void> {
    const slugValue = normalizeSlug(slug);
    if (!slugValue) {
      setFieldErrors({ slug: "Slug is required" });
      return;
    }
    const url = repository ? (strictRepositoryUrl(repository.repoUrl).url ?? null) : null;
    // The Project step's attention callout already sends this repository back to Git.
    if (repository && !url) return;
    const gitToken = repository?.connection?.kind === "pat" ? repository.gitToken : undefined;
    onCreatingChange?.(true);
    // Only a create that was sent can be unconfirmed; before it, the repository was not verified.
    let createSent = false;
    try {
      let preview;
      if (url) {
        requireCurrentAction(current);
        preview = await utils.client.projectRemotes.probeOnboarding.mutate({
          accountId,
          repoUrl: url,
          step: "project",
          revision,
          ...(gitToken ? { gitToken } : {}),
        });
      }
      requireCurrentAction(current);
      createSent = true;
      const p = await utils.client.projectRemotes.createOnboarding.mutate({
        accountId,
        slug: slugValue,
        description,
        memoryEnabled,
        playbookIds,
        defaultKinds,
        revision,
        ...(preview ? { preview } : {}),
        ...(preview && gitToken ? { gitToken } : {}),
      });
      await projectCreated(p);
      void utils.projectRemotes.list.invalidate({ accountId });
    } catch (error) {
      // The user left before anything was sent.
      if (error instanceof SupersededActionError) return;
      const verdict = verificationFailure(error);
      if (createSent && verdict.kind === "uncertain") {
        // Setup may have completed: the create stays pending until a status
        // read answers, and is never sent again from here.
        await reconcileCreate();
        return;
      }
      // Only a failed create refreshes progress. After a success the page
      // navigates to the project, and a status read that already shows setup
      // complete would send it home first.
      void setup.refresh();
      if (verdict.kind === "runtime") verification.setFailure({ kind: "runtime" });
      else if (verdict.kind === "uncertain")
        verification.setFailure({ kind: "message", message: UNVERIFIED_REPOSITORY_MESSAGE });
      else fail(error);
    } finally {
      onCreatingChange?.(false);
    }
  }

  async function handleCreate(current: () => boolean): Promise<void> {
    verification.clear();
    setUnconfirmed(false);
    if (
      created ||
      repositoryAttention ||
      description.length > PROJECT_DESCRIPTION_MAX ||
      slugTooLong
    )
      return;
    if (!onboarding) {
      await createOnRemotes(current);
      return;
    }
    const flushed = await persistDraft(current);
    if (flushed == null) {
      void onboarding.refresh();
      return;
    }
    await createOnboardingOnRemotes(onboarding, flushed, current);
  }

  function submit(e: React.SyntheticEvent<HTMLFormElement>): void {
    e.preventDefault();
    startCreate();
  }

  function startCreate(): void {
    if (submitting.current || reconciling) return;
    submitting.current = true;
    setPending(true);
    void handleCreate(actions.begin())
      .catch((error: Error) => {
        fail(error);
      })
      .finally(() => {
        submitting.current = false;
        setPending(false);
      });
  }

  /** Repeats only the read that settles an unconfirmed create. */
  function retryReconcile(): void {
    if (submitting.current) return;
    submitting.current = true;
    setPending(true);
    void reconcileCreate().finally(() => {
      submitting.current = false;
      setPending(false);
    });
  }

  /** Cancel and Skip end the pending submit only: an unsent request stays unsent. */
  function cancel(): void {
    actions.abandon();
    onCancel?.(composedRevision);
  }

  /** Leaves the Project step from the revision its own flush saves. */
  function leaveStep(move: (revision: number) => void): void {
    if (!onboarding || submitting.current || slugTooLong) return;
    // The flush holds the form like Create does, so a refusal names the
    // slug still in the field.
    submitting.current = true;
    setPending(true);
    void persistDraft()
      .then((flushed) => {
        // A refused flush moves nothing; the refreshed progress shows why.
        if (flushed === null || flushed === undefined) void onboarding.refresh();
        else move(flushed);
      })
      .catch((error: Error) => {
        fail(error);
      })
      .finally(() => {
        submitting.current = false;
        setPending(false);
      });
  }
  const connectRuntime = onboarding
    ? () => {
        leaveStep(onboarding.onConnectRuntime);
      }
    : onConnectRuntime;

  const repositoryChoice = (
    <CreateField
      label="Connect a repository"
      htmlFor="proj-connect-repository"
      description="Agents work in its code. You can connect one later in settings."
    >
      <Switch
        id="proj-connect-repository"
        data-testid="new-project-connect-repository"
        aria-label="Connect a repository"
        checked={connectRepository}
        disabled={pending}
        onCheckedChange={(checked) => {
          setConnectRepository(checked);
          setPlaybookIds([]);
          // A repository's refusal says nothing about a project without one.
          if (!checked) {
            verification.clear();
            clearFieldErrors("repoUrl", "gitToken");
          }
        }}
      />
    </CreateField>
  );

  const kinds = projectDefaultKinds(hasRepository);
  const playbookChoice = (
    <div>
      <label className="mt-3 flex min-w-0 cursor-pointer items-start gap-2 text-13">
        <Checkbox
          className="mt-0.5"
          checked={defaultKinds}
          disabled={pending}
          data-testid="new-project-default-kinds"
          onCheckedChange={setDefaultKinds}
        />
        <span className="min-w-0 flex-1">
          <span className="block text-t1">Start with default kinds</span>
          {(
            [
              ["Memory kinds", kinds.memoryKinds],
              ["Document kinds", kinds.documentKinds],
              ["Task labels", kinds.taskLabels],
            ] as const
          ).map(([label, entries]) =>
            entries.length > 0 ? (
              <span key={label} className="block text-t3">
                {label}: {entries.map((entry) => entry.name).join(", ")}
              </span>
            ) : null,
          )}
        </span>
      </label>
      <PlaybookPicker
        hasRepository={hasRepository}
        value={playbookIds}
        onChange={setPlaybookIds}
        disabled={pending}
      />
    </div>
  );

  const memoryChoice = (
    <CreateField
      label="Memory"
      htmlFor="proj-memory"
      description="Agents save and look up what they learn about this project. You can change this later in settings."
    >
      <Switch
        id="proj-memory"
        data-testid="new-project-memory"
        aria-label="Memory"
        checked={memoryEnabled}
        disabled={pending}
        onCheckedChange={setMemoryEnabled}
      />
    </CreateField>
  );

  const descriptionControl = (
    <Textarea
      id="proj-description"
      data-testid="new-project-description"
      value={description}
      onChange={(e) => {
        setDescription(e.target.value);
      }}
      maxLength={PROJECT_DESCRIPTION_MAX}
      rows={3}
      placeholder="Agents read this to understand the project: what it is and what they will work on"
      disabled={pending}
    />
  );

  const descriptionField = (
    <SettingsField
      label="Description"
      htmlFor="proj-description"
      trailing={
        <span className="text-12 text-t3">
          {description.length}/{String(PROJECT_DESCRIPTION_MAX)}
        </span>
      }
    >
      {descriptionControl}
    </SettingsField>
  );

  if (kbsKeyPending) return <KbsKeyPendingNotice />;
  return (
    <form onSubmit={submit} className="settings-col flex flex-col">
      <CreateField label="Slug" htmlFor="proj-slug" description="Lowercase, [a-z0-9-]">
        <CreateInput
          id="proj-slug"
          testId="new-project-slug"
          value={slug}
          onChange={(next) => {
            setSlugTouched(true);
            setSlug(next);
            clearFieldErrors("slug");
          }}
          placeholder="my-application"
          ariaLabel="Slug"
          disabled={pending}
          error={slugError}
        />
      </CreateField>
      {descriptionField}
      {!onboarding ? (
        <>
          {repositoryChoice}
          {connectRepository ? (
            <>
              <RepoUrlRow
                id="proj-repo"
                testId="new-project-repo"
                value={repoUrl}
                onChange={changeRepository}
                disabled={pending}
                error={fieldErrors.repoUrl ?? strictError}
                status={
                  !strictError ? (
                    <RepositoryCoverageStatus
                      coverage={coverage}
                      onOpenIntegrations={onOpenIntegrations}
                      testId="new-project-coverage"
                    />
                  ) : undefined
                }
              />
            </>
          ) : null}
        </>
      ) : null}
      {memoryChoice}
      {playbookChoice}
      {runtimeRequired && verification.failure?.kind !== "runtime" ? (
        <RepositoryRuntimeRequired onConnect={connectRuntime} />
      ) : null}
      {verification.failure && (onboarding || connectRepository) ? (
        <RemoteFormFailureNotice
          failure={verification.failure}
          onOpenIntegrations={onOpenIntegrations}
          onConnectRuntime={connectRuntime}
          connectRuntimeButtonRef={onboarding?.connectRuntimeButtonRef}
          connectRuntimeError={onboarding?.connectRuntimeError}
          testId="new-project-verification-error"
        />
      ) : null}
      {repositoryAttention ? (
        <SettingsAttentionCallout>{repositoryAttention}</SettingsAttentionCallout>
      ) : null}
      {unconfirmed ? (
        <SettingsAttentionCallout className="mt-4" data-testid="new-project-unconfirmed">
          {onboarding ? UNCONFIRMED_ONBOARDING_PROJECT_MESSAGE : UNCONFIRMED_PROJECT_MESSAGE}
        </SettingsAttentionCallout>
      ) : null}
      {reconciling === "failed" ? (
        <div className="mt-4">
          <ReconcileRetry
            onRetry={retryReconcile}
            pending={pending}
            testId="new-project-reconcile-failed"
          />
        </div>
      ) : null}
      {onboarding?.stepError ? (
        <p
          role="alert"
          className="mt-4 text-13 text-destructive wrap-anywhere"
          data-testid="onboarding-project-step-error"
        >
          {onboarding.stepError}
        </p>
      ) : null}
      {/* Back rides the left slot — the same slot the workflow and role forms
          give to Archive: an action on the thing being edited, not on the
          form. In onboarding it goes back to the Git step. */}
      <SettingsFormActions
        submitLabel="Create"
        onCancel={cancel}
        cancelLabel={cancelLabel}
        pending={pending}
        disabled={
          created ||
          reconciling !== null ||
          runtimeRequired ||
          !!repositoryAttention ||
          description.length > PROJECT_DESCRIPTION_MAX ||
          (!onboarding && connectRepository && !coverageReady)
        }
        submitTestId="new-project-save"
      >
        {onboarding ? (
          <button
            type="button"
            className="btn btn-ghost"
            onClick={() => {
              leaveStep(onboarding.onBack);
            }}
            disabled={pending}
            data-testid="new-project-back-git"
          >
            Back
          </button>
        ) : null}
      </SettingsFormActions>
    </form>
  );
}
