"use client";
import {
  useKbsKeyPending,
  KbsKeyPendingNotice,
} from "@/components/settings/kbs-key-pending-notice";
import { useSealGitToken } from "@/hooks/use-seal-git-token";
import { useRequestErrorMessage } from "@/hooks/use-request-error-message";
import { errorText } from "@/lib/error-text";
import type { OnboardingDraft, OnboardingDraftPatch } from "@/lib/onboarding";
import { gitTransportTokenBinding, type SealedSecretInput } from "@/lib/sealed-secret";
import type { ConnectionInput } from "@/server/git/select-validation-credential";

import {
  RepositoryRuntimeRequired,
  repositorySetupError,
  REPOSITORY_RUNTIME_REQUIRED,
} from "@/components/repository-runtime-required";
import { useEffect, useRef, useState } from "react";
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
  GitTokenRow,
  RepoUrlRow,
  gitProviderFromUrl,
  repositoryUrlError,
  gitTokenRequiredError,
  useRepositoryCoverage,
} from "@/components/repository-fields";

export interface OnboardingProjectRepository {
  repoUrl: string;
  // A selected repository can have an incomplete connection after a reload.
  connection: ConnectionInput | null;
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

export function ProjectCreateForm({
  accountId,
  onCancel,
  cancelLabel,
  onCreated,
  onConnectRuntime,
  onCreatingChange,
  onboarding,
  repository = null,
}: {
  onboarding?: {
    initialDraft: OnboardingDraft;
    revision: () => number;
    saveDraft: (draft: OnboardingDraftPatch) => Promise<void>;
    refresh: () => Promise<void>;
    onBack: () => void;
  };
  repository?: OnboardingProjectRepository | null;
  accountId: string;
  onConnectRuntime?: () => void;
  onCreatingChange?: (creating: boolean) => void;
  onCancel?: () => void;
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
  const probeRepo = trpc.project.probeRepository.useMutation();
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
  const createProject = trpc.project.createForAccount.useMutation({ onSuccess: projectCreated });

  async function create(input: Parameters<typeof createProject.mutateAsync>[0]) {
    onCreatingChange?.(true);
    try {
      if (onboarding) {
        // The staged token belongs to the page, not the mutation cache.
        await projectCreated(await utils.client.project.createForAccount.mutate(input));
      } else {
        await createProject.mutateAsync(input);
      }
    } finally {
      onCreatingChange?.(false);
    }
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
  const [gitToken, setGitToken] = useState("");
  const [created, setCreated] = useState(false);
  const hasRepository = onboarding ? repository !== null : connectRepository;
  const safeRepoUrl = onboarding ? (repository?.repoUrl ?? "") : repoUrl.trim();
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
    repoUrl: safeRepoUrl,
    enabled: !onboarding && connectRepository,
  });
  const connection = repository?.connection;
  const repositoryAttention =
    onboarding && repository && !created
      ? !safeRepoUrl ||
        !connection ||
        (connection.kind !== "pat" && !connection.integrationId.trim())
        ? "Check the repository again on the Git step."
        : connection.kind === "pat" && !repository.gitToken
          ? "Enter the token again on the Git step. It isn't kept after a reload."
          : null
      : null;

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
      void draftSave.current?.(JSON.parse(draftKey) as OnboardingDraftPatch).catch(() => undefined);
    }, 400);
    draftTimer.current = t;
    return () => {
      clearTimeout(t);
    };
  }, [draftKey, slugTooLong]);
  async function persistDraft() {
    if (draftTimer.current) {
      clearTimeout(draftTimer.current);
      draftTimer.current = null;
    }
    if (onboarding) {
      queuedDraft.current = draftKey;
      await onboarding.saveDraft(draft);
    }
  }
  const intent = () => (onboarding ? { revision: onboarding.revision() } : undefined);
  function changeRepository(url: string) {
    setRepoUrl(url);
    // The token refusal judged the previous repository's coverage.
    clearFieldErrors("repoUrl", "gitToken", ...(slugTouched ? [] : (["slug"] as const)));
    if (!slugTouched) setSlug(slugFromRepositoryUrl(url));
  }
  const submitting = useRef(false);
  const [pending, setPending] = useState(false);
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

  const sealGitToken = useSealGitToken(accountId);

  async function handleCreate(): Promise<void> {
    if (
      created ||
      repositoryAttention ||
      description.length > PROJECT_DESCRIPTION_MAX ||
      slugTooLong
    )
      return;
    await persistDraft();
    if (!hasRepository) {
      if (!slug.trim()) {
        setFieldErrors({ slug: "Slug is required" });
        return;
      }
      try {
        await create({
          accountId,
          slug: slug.trim().toLowerCase().replace(/\s+/g, "-"),
          description,
          memoryEnabled,
          playbookIds,
          defaultKinds,
          onboarding: intent(),
        });
      } catch (error) {
        if (onboarding) void onboarding.refresh();
        fail(error, (failure) => errorText(failure, "Could not create project"));
      }
      return;
    }
    if (runtimeRequired) {
      toast.error(REPOSITORY_RUNTIME_REQUIRED);
      return;
    }
    if (!slug.trim() || !safeRepoUrl) {
      setFieldErrors({
        ...(!slug.trim() && { slug: "Slug is required" }),
        ...(!safeRepoUrl && { repoUrl: "Repository URL is required" }),
      });
      return;
    }
    // The URL is judged before its credential, as the server does: a URL that names
    // no repository has no coverage, which is not a reason to ask for a token.
    const urlError = onboarding ? null : repositoryUrlError(safeRepoUrl);
    if (urlError) {
      setFieldErrors({ repoUrl: urlError });
      return;
    }
    const tokenError = onboarding ? null : gitTokenRequiredError(gitToken.trim(), coverage);
    if (tokenError) {
      setFieldErrors({ gitToken: tokenError });
      return;
    }
    if (!onboarding && gitToken.trim()) {
      // Sealing binds the token to the repository's origin; a URL it cannot bind
      // (another scheme, embedded credentials, a fragment) is the URL's error.
      try {
        gitTransportTokenBinding(safeRepoUrl);
      } catch (error) {
        setFieldErrors({ repoUrl: errorText(error, "Invalid repository URL") });
        return;
      }
    }
    try {
      // The project starts on the remote's default branch; Settings can change it.
      const result = onboarding
        ? await utils.client.project.probeRepository.mutate({
            accountId,
            repoUrl: safeRepoUrl,
            gitToken: repository?.gitToken,
            connection: connection ?? undefined,
          })
        : await probeRepo.mutateAsync({
            accountId,
            repoUrl: safeRepoUrl,
            gitToken: await sealGitToken(gitToken, safeRepoUrl),
            connection: undefined,
          });
      await create({
        accountId,
        slug: slug.trim().toLowerCase().replace(/\s+/g, "-"),
        repoUrl: safeRepoUrl,
        defaultBranch: result.defaultBranch,
        gitProvider: result.gitProvider,
        gitToken: onboarding ? repository?.gitToken : await sealGitToken(gitToken, safeRepoUrl),
        description,
        connection: onboarding ? (connection ?? undefined) : undefined,
        memoryEnabled,
        playbookIds,
        defaultKinds,
        onboarding: intent(),
      });
      setGitToken("");
    } catch (error) {
      if (onboarding) void onboarding.refresh();
      fail(error, (failure) =>
        failure instanceof Error
          ? repositorySetupError(failure, "Could not seal git token")
          : errorText(failure, "Could not seal git token"),
      );
    }
  }

  function submit(e: React.SyntheticEvent<HTMLFormElement>): void {
    e.preventDefault();
    if (submitting.current) return;
    submitting.current = true;
    setPending(true);
    void handleCreate()
      .catch((error: Error) => {
        fail(error);
      })
      .finally(() => {
        submitting.current = false;
        setPending(false);
      });
  }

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
                error={fieldErrors.repoUrl ?? null}
              />
              <GitTokenRow
                id="proj-token"
                testId="new-project-token"
                value={gitToken}
                onChange={(next) => {
                  setGitToken(next);
                  clearFieldErrors("gitToken");
                }}
                provider={gitProviderFromUrl(repoUrl)}
                coveredBy={coverage.coveredBy}
                disabled={pending}
                error={fieldErrors.gitToken ?? null}
              />
            </>
          ) : null}
        </>
      ) : null}
      {memoryChoice}
      {playbookChoice}
      {runtimeRequired ? <RepositoryRuntimeRequired onConnect={onConnectRuntime} /> : null}
      {repositoryAttention ? (
        <SettingsAttentionCallout>{repositoryAttention}</SettingsAttentionCallout>
      ) : null}
      {/* Back rides the left slot — the same slot the workflow and role forms
          give to Archive: an action on the thing being edited, not on the
          form. In onboarding it goes back to the Git step. */}
      <SettingsFormActions
        submitLabel="Create"
        onCancel={onCancel ?? (() => undefined)}
        cancelLabel={cancelLabel}
        pending={pending}
        disabled={
          created ||
          runtimeRequired ||
          !!repositoryAttention ||
          description.length > PROJECT_DESCRIPTION_MAX
        }
        submitTestId="new-project-save"
      >
        {onboarding ? (
          <button
            type="button"
            className="btn btn-ghost"
            onClick={() => {
              if (submitting.current || slugTooLong) return;
              // The flush holds the form like Create does, so a refusal names the
              // slug still in the field.
              submitting.current = true;
              setPending(true);
              void persistDraft()
                .then(onboarding.onBack)
                .catch((error: Error) => {
                  fail(error);
                })
                .finally(() => {
                  submitting.current = false;
                  setPending(false);
                });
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
