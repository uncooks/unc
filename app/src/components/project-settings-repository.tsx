"use client";
import {
  DEFAULT_BRANCH_NAME_TEMPLATE,
  previewBranchName,
  validateBranchNameTemplate,
} from "@/lib/branch-name-template";
import { PendingIcon } from "@/components/ui/pending-icon";
import {
  useKbsKeyPending,
  KbsKeyPendingNotice,
} from "@/components/settings/kbs-key-pending-notice";
import { getVerifiedSealingKey } from "@/lib/kbs-account-key";
import { ExternalFailureStatus } from "./settings/external-failure-status";

import { errorText } from "@/lib/error-text";
import { ForgeAutomationStatus } from "./settings/forge-automation";

import { gitTransportTokenBinding, computeLast4, sealSecret } from "@/lib/sealed-secret";

import {
  RepositoryRuntimeRequired,
  repositorySetupError,
  REPOSITORY_RUNTIME_REQUIRED,
} from "@/components/repository-runtime-required";
import { useEffect, useRef, useState, type ReactNode, type SyntheticEvent } from "react";
import { CircleHelp, GitBranch, KeyRound, RefreshCw, Webhook } from "lucide-react";
import { toast } from "sonner";
import { trpc } from "@/components/providers";
import { cn } from "@/lib/utils";
import { Dialog, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useProjectSettingSource } from "@/hooks/use-project-setting";
import { useAsyncControl } from "@/hooks/use-async-control";
import { TemplateFieldEditor } from "@/components/template-field-editor";
import type { MilkdownComposerHandle } from "@/components/milkdown-editor";
import { InlineEdit } from "@/components/ui/inline-edit";
import { INLINE_SAVE_GUTTER, InlineSaveCheck } from "@/components/ui/inline-save-check";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import {
  SettingsDialogActions,
  SettingsDialogContent,
  SettingsFormActions,
  SettingsLoading,
  SettingsAttentionCallout,
  SettingsRow,
  SettingsSection,
} from "@/components/ui/settings";
import { openOwnSubview, useSettingsSubview } from "@/components/settings/settings-modal-shell";
import {
  DefaultBranchRow,
  GitTokenRow,
  RepoUrlRow,
  gitProviderFromUrl,
  gitTokenRequiredError,
  isHttpRepositoryUrl,
  useRepositoryCoverage,
  type LegacyCoverage,
} from "@/components/repository-fields";
import { gitProviderLabel } from "@/lib/git-provider-options";
import {
  BRANCH_RULES_UNCHECKED,
  settingsProblemMessage,
  type ConnectionProblem,
  type ProjectConnectionView,
} from "@/lib/connection-label";
import { useSettingsModalOptional } from "@/contexts/settings-modal";
import { ProjectRemotesSection } from "@/components/project-settings-remotes";
import { RemoteSurfacesRetry, StaleRepositoryForm } from "@/components/repository-cutover";
import {
  StaleRepositoryFormError,
  SupersededActionError,
  useCutoverFence,
  useFormActions,
  useRemoteSurfaces,
} from "@/hooks/use-remote-surfaces";

interface ProjectFormData {
  id: string;
  /** Repository metadata is null until a repository is attached. */
  repoUrl: string | null;
  defaultBranch: string | null;
  branchNameTemplate: string | null;
  gitProvider: "github" | "gitlab" | null;
  accountId: string;
  accountSlug: string;
  gitToken: { last4: string | null } | null;
  /** Server-decided connection; null for a repo-less project. */
  connection: ProjectConnectionView | null;
  /**
   * Who the token belongs to on the forge, resolved when it was last validated.
   * Null when the provider would not say — GitHub returns no email unless the
   * token carries `user:email` — which is why the row shows the login as a
   * fallback and says plainly when neither is known.
   */
  gitTokenLogin: string | null;
  gitTokenEmail: string | null;
}

/**
 * Repository & Git connection details, in the General tab.
 *
 * Each inline edit saves one field. `project.update` merges the patch onto
 * the stored row and revalidates the repository credentials as a whole.
 *
 * The one case that pattern cannot express is ATTACHING a repository to a
 * repo-less project: `project.update` needs URL, branch and token in a single
 * call, and a row saves one field. A repo-less project shows an attach action
 * in place of the rows, opening `RepoAttachForm` as a subview.
 *
 * Which of the two contracts renders is the served capability's answer, read
 * live: nothing renders until it resolves, and the project remotes section
 * takes over once its procedures are served.
 */
export function ProjectSettingsRepository({
  projectId,
  focusWebhook,
}: {
  projectId: string;
  focusWebhook?: boolean;
}) {
  const { data: project, isLoading } = trpc.project.get.useQuery({ id: projectId });
  const { surfaces, error: surfacesError, retry } = useRemoteSurfaces();

  /* `key` resets row-local state (dialog drafts) on project switch. */
  if (project && surfaces?.remotes)
    return <ProjectRemotesSection key={project.id} project={project} />;
  return (
    <SettingsSection
      title="Repository & Git"
      description="Where this project's code lives and how agents authenticate to it."
    >
      {surfacesError ? (
        <RemoteSurfacesRetry onRetry={retry} />
      ) : isLoading || !project || !surfaces ? (
        <SettingsLoading />
      ) : (
        /* `key` resets row-local state (dialog drafts) on project switch. */
        <RepositoryRows key={project.id} project={project} focusWebhook={focusWebhook} />
      )}
    </SettingsSection>
  );
}

/**
 * What agents clone and push with, read-only: the policy's answer from the
 * server. An App or bot links to its row in org integrations. Each blocking
 * problem renders as a full-width callout under the row.
 */
export function ProjectConnectionRow({
  connection,
  failureStatus,
  onOpenIntegration,
  onRefresh,
  refreshing = false,
  problemText = settingsProblemMessage,
  openAnyIntegration = false,
}: {
  connection: ProjectConnectionView;
  failureStatus?: ReactNode;
  onOpenIntegration?: (integrationId: string) => void;
  onRefresh?: () => void;
  refreshing?: boolean;
  /** Copy for one blocking problem; the default names the project's Git token. */
  problemText?: (problem: ConnectionProblem) => string;
  /** Offer Open for an account PAT too, not only an App or bot. */
  openAnyIntegration?: boolean;
}) {
  const integrationId =
    openAnyIntegration || connection.kind === "github_app" || connection.kind === "gitlab_bot"
      ? connection.integrationId
      : null;
  return (
    <>
      <SettingsRow
        label="Connection"
        description="What agents clone and push with. Set in org integrations."
        className="max-sm:flex-col max-sm:items-stretch max-sm:gap-1.5"
        data-testid="settings-connection-row"
      >
        <span className="flex min-w-0 items-center gap-2">
          <span
            className="min-w-0 break-words text-14 text-t2"
            data-testid="settings-connection-label"
          >
            {connection.label}
          </span>
          {failureStatus}
          {onRefresh ? (
            <button
              type="button"
              className="btn btn-ghost shrink-0"
              data-testid="settings-connection-refresh"
              disabled={refreshing}
              onClick={onRefresh}
            >
              <PendingIcon pending={refreshing} icon={RefreshCw} className="size-3.5" />
              Refresh
            </button>
          ) : null}
          {integrationId && onOpenIntegration ? (
            <button
              type="button"
              className="btn btn-ghost shrink-0"
              data-testid="settings-connection-open"
              onClick={() => {
                onOpenIntegration(integrationId);
              }}
            >
              Open →
            </button>
          ) : null}
        </span>
      </SettingsRow>
      {connection.warnings
        .filter((warning) => warning.code === BRANCH_RULES_UNCHECKED)
        .map((warning) => (
          <SettingsAttentionCallout
            key={warning.code}
            className="mb-2"
            data-testid={`settings-connection-warning-${warning.code}`}
          >
            {warning.message}
          </SettingsAttentionCallout>
        ))}
      {connection.problems.map((problem) => (
        <SettingsAttentionCallout
          key={problem.code}
          className="mb-2"
          data-testid={`settings-connection-problem-${problem.code}`}
        >
          {problemText(problem)}
        </SettingsAttentionCallout>
      ))}
    </>
  );
}

const BRANCH_NAME_TOKENS = [
  { path: "label", description: "Task label, or unc" },
  { path: "channel", description: "Originating issue number" },
  { path: "number", description: "Task number (required)" },
  { path: "slug", description: "Task slug" },
];

function normalizeBranchTemplate(value: string): string {
  const trimmed = value.trim();
  return trimmed === DEFAULT_BRANCH_NAME_TEMPLATE ? "" : trimmed;
}

export function BranchNameTemplateField({
  project,
}: {
  project: Pick<ProjectFormData, "id" | "branchNameTemplate">;
}) {
  const update = trpc.project.update.useMutation();
  const remote = useAsyncControl({
    key: `${project.id}:branchNameTemplate`,
    value: project.branchNameTemplate ?? "",
    commit: (value: string) =>
      update.mutateAsync({ id: project.id, branchNameTemplate: value || null }),
    ...useProjectSettingSource(project.id, (row) => row.branchNameTemplate ?? ""),
  });
  const [draft, setDraft] = useState<string | null>(null);
  const [suggestionsOpen, setSuggestionsOpen] = useState(false);
  const [serverError, setServerError] = useState<{ value: string; message: string } | null>(null);
  const composerRef = useRef<MilkdownComposerHandle | null>(null);
  const savingRef = useRef(false);
  const value = draft ?? remote.value;
  const validation = validateBranchNameTemplate(value);
  const error = suggestionsOpen
    ? null
    : (validation ?? (serverError?.value === value ? serverError.message : null));
  const dirty = normalizeBranchTemplate(value) !== normalizeBranchTemplate(remote.value);
  const pending = remote.state === "saving";
  const preview = validation ? null : previewBranchName(value);

  function change(next: string) {
    setDraft(next);
    setServerError((current) => (current?.value === next ? current : null));
  }

  async function save() {
    if (savingRef.current) return;
    const next = composerRef.current?.getMarkdown() ?? value;
    change(next);
    const normalized = normalizeBranchTemplate(next);
    if (validateBranchNameTemplate(next) || normalized === normalizeBranchTemplate(remote.value))
      return;
    setServerError(null);
    savingRef.current = true;
    try {
      const result = await remote.set(normalized);
      // Edits during the request may still be inside the Milkdown debounce.
      const live = composerRef.current?.getMarkdown();
      if (live !== undefined && live !== next) {
        setDraft(live);
      } else if (result.ok) {
        setDraft((current) => (current === next ? null : current));
      }
      if (!result.ok) {
        setServerError({
          value: next,
          message: errorText(result.error, "Could not save branch name template"),
        });
      }
    } finally {
      savingRef.current = false;
    }
  }

  return (
    <SettingsRow
      label={
        <span className="inline-flex items-center gap-1.5">
          <span>Branch names</span>
          <Tooltip>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  className="iconbtn size-5 shrink-0 text-t3"
                  aria-label="About branch names"
                />
              }
            >
              <CircleHelp className="size-3.5" aria-hidden="true" />
            </TooltipTrigger>
            <TooltipContent side="top" className="max-w-64">
              unc force-pushes task branches; a name must not match a branch people create (only
              branches unc recorded are checked).
            </TooltipContent>
          </Tooltip>
        </span>
      }
      description="Task branch template. Type { to insert a token."
      className="flex-col items-stretch gap-1.5"
    >
      <div className="flex flex-col gap-1">
        <div
          data-async={suggestionsOpen && remote.state === "error" ? "idle" : remote.state}
          aria-invalid={error ? true : undefined}
          onFocusCapture={() => {
            // Protect edits made before Milkdown's debounced change reaches React.
            setDraft((current) => current ?? remote.value);
          }}
          onBlur={() => {
            const live = composerRef.current?.getMarkdown();
            if (live !== undefined) change(live);
          }}
          className={cn(
            "async-border relative min-w-0 rounded-md border px-2 py-1 text-13 [&_.ProseMirror]:min-h-8",
            dirty && INLINE_SAVE_GUTTER,
            error && "border-destructive",
          )}
        >
          <TemplateFieldEditor
            value={value}
            onChange={change}
            onSuggestionsOpenChange={(open) => {
              setSuggestionsOpen(open);
              if (!open) {
                const live = composerRef.current?.getMarkdown();
                if (live !== undefined) change(live);
              }
            }}
            onSubmit={() => {
              void save();
            }}
            composerRef={composerRef}
            tokens={BRANCH_NAME_TOKENS}
            singleLine
            placeholder={DEFAULT_BRANCH_NAME_TEMPLATE}
            ariaLabel="Branch names"
            testId="project-branch-name-template"
          />
          {dirty && (
            <InlineSaveCheck
              data-testid="project-branch-name-save"
              disabled={!!validation || pending || suggestionsOpen}
              onSave={() => {
                void save();
              }}
            />
          )}
        </div>
        {error && (
          <p role="alert" className="text-xs text-destructive">
            {error}
          </p>
        )}
        {preview && (
          <p className="min-w-0 break-all text-13 text-t3">
            Example: <code>{preview}</code>
          </p>
        )}
      </div>
    </SettingsRow>
  );
}

function RepositoryRows({
  project,
  focusWebhook,
}: {
  project: ProjectFormData;
  focusWebhook?: boolean;
}) {
  const utils = trpc.useUtils();
  const subview = useSettingsSubview();
  const modal = useSettingsModalOptional();
  // Every scalar write first proves the served contract is still this one; a
  // switch re-renders the section on the project remotes contract.
  const fence = useCutoverFence("remotes", false);
  // An inline save still waiting on its check sends nothing once the rows are gone.
  const actions = useFormActions();

  const repoSource = useProjectSettingSource(project.id, (row) => row.repoUrl ?? "");
  const updateRepo = trpc.project.update.useMutation();
  const branchSource = useProjectSettingSource(project.id, (row) => row.defaultBranch ?? "");
  const updateBranch = trpc.project.update.useMutation();
  const refreshRules = trpc.project.refreshBranchRules.useMutation({
    onSuccess: async () => {
      await utils.project.invalidate();
    },
    onError: (error) => toast.error(error.message),
  });

  function openTokenForm(): void {
    if (!subview) return;
    openOwnSubview(subview, (dismiss) => ({
      title: project.gitToken !== null ? "Replace git token" : "Set git token",
      content: <GitTokenForm project={project} onDone={dismiss} />,
    }));
  }

  function openAttachForm(): void {
    if (!subview) return;
    openOwnSubview(subview, (dismiss) => ({
      title: "Attach repository",
      content: <RepoAttachForm project={project} onDone={dismiss} />,
    }));
  }

  /** A change of repository origin needs the URL/branch/token flow. */
  function canSaveRepo(value: string): boolean {
    if (!value) return false;
    let originChanged = false;
    const previous = repoSource.source.read() ?? project.repoUrl;
    if (previous) {
      try {
        originChanged =
          gitTransportTokenBinding(value).target !== gitTransportTokenBinding(previous).target;
      } catch {
        toast.error("Enter a valid repository URL.");
        return false;
      }
    }
    if (originChanged) {
      if (subview)
        openOwnSubview(subview, (dismiss) => ({
          title: "Change repository",
          content: <RepoAttachForm project={{ ...project, repoUrl: value }} onDone={dismiss} />,
        }));
      return false;
    }
    return true;
  }

  async function saveRepo(value: string): Promise<void> {
    await fence.ensure(actions.alive);
    await updateRepo.mutateAsync({ id: project.id, repoUrl: value });
    void utils.project.forgeAutomation.invalidate({ projectId: project.id });
    void utils.loop.list.invalidate({ projectId: project.id });
    void utils.loop.get.invalidate();
  }

  const hasToken = project.gitToken !== null;
  const connectionKind = project.connection?.kind ?? null;
  // Amber overwrites a stored token. With an App or bot as the connection a
  // token is a fallback, so the button is neutral; with nothing connected it is
  // the way out, so green.
  const tokenButtonTone = hasToken
    ? "btn-attention"
    : connectionKind === "github_app" || connectionKind === "gitlab_bot"
      ? null
      : "btn-success";

  // A REPO-LESS project's four repo columns are all null, and `project.update`
  // only accepts them as a complete set — the rows below save one field at a
  // time, so none of them could attach a repository on its own. A repo-less
  // project gets the attach action instead, whose form submits all three.
  if (!project.repoUrl) {
    return (
      <SettingsRow
        label="Repository"
        description="None — agents work in a scratch workspace and produce answers, not commits."
        data-testid="project-repo-less-note"
      >
        <button
          type="button"
          className="btn btn-success"
          data-testid="project-repo-attach-open"
          onClick={openAttachForm}
        >
          <GitBranch width={14} height={14} />
          Attach repository
        </button>
      </SettingsRow>
    );
  }

  return (
    <>
      <SettingsRow
        label="Repository URL"
        htmlFor="project-repo-url"
        description={`Determines the provider — currently ${gitProviderLabel(project.gitProvider)}.`}
      >
        <InlineEdit
          id="project-repo-url"
          {...repoSource}
          type="url"
          value={project.repoUrl}
          save={saveRepo}
          requestSave={(value: string, decide: (approved: boolean) => void) => {
            decide(canSaveRepo(value));
          }}
          placeholder="https://git.example.com/org/repo.git"
          ariaLabel="Repository URL"
        />
      </SettingsRow>
      <SettingsRow label="Default branch" htmlFor="project-default-branch">
        <InlineEdit
          id="project-default-branch"
          value={project.defaultBranch ?? ""}
          save={async (value: string) => {
            if (!value) throw new Error("Enter a default branch.");
            await fence.ensure(actions.alive);
            await updateBranch.mutateAsync({ id: project.id, defaultBranch: value });
          }}
          {...branchSource}
          placeholder="main"
          ariaLabel="Default branch"
        />
      </SettingsRow>
      <BranchNameTemplateField project={project} />
      {project.connection ? (
        <ProjectConnectionRow
          failureStatus={<ExternalFailureStatus projectId={project.id} retry />}
          connection={project.connection}
          refreshing={refreshRules.isPending}
          onRefresh={() => {
            refreshRules.mutate({ projectId: project.id });
          }}
          onOpenIntegration={
            modal
              ? (integrationId) => {
                  modal.openOrgSettings(project.accountSlug, "integrations", { integrationId });
                }
              : undefined
          }
        />
      ) : null}
      <SettingsRow
        label="Git token"
        description="Personal access token. Used when no app or bot covers this repository."
      >
        <button
          type="button"
          className={cn("btn", tokenButtonTone)}
          data-testid="settings-git-token-open"
          onClick={openTokenForm}
        >
          {hasToken ? <RefreshCw width={14} height={14} /> : <KeyRound width={14} height={14} />}
          {hasToken ? `••••${project.gitToken?.last4 ?? ""} · Replace` : "Set token"}
        </button>
      </SettingsRow>
      {/* The identity every agent's push carries, which is otherwise invisible:
          the token is a write-only secret, so without this there is no way to
          see WHOSE account the commits land under. Also the thing to check when
          the git-identity notice fires. */}
      {hasToken && connectionKind === "pat" && (
        <SettingsRow
          label="Token belongs to"
          description="The GitHub or GitLab account that agents push as. Commits carry each user's own git email. This account only pushes them."
        >
          <span className="text-14 text-t2" data-testid="settings-git-token-owner">
            {project.gitTokenEmail ??
              project.gitTokenLogin ??
              "Unknown — the provider did not report one"}
          </span>
        </SettingsRow>
      )}

      <WebhookRow projectId={project.id} focus={focusWebhook} />
      <ForgeAutomationStatus projectId={project.id} />
      {project.connection?.warnings
        .filter((warning) => warning.code !== BRANCH_RULES_UNCHECKED)
        .map((warning) => (
          <SettingsAttentionCallout
            key={warning.code}
            className="mb-2"
            data-testid={`settings-webhook-warning-${warning.code}`}
          >
            {warning.message}
          </SettingsAttentionCallout>
        ))}
    </>
  );
}

/** Only what the client can decide ALONE. Anything about whether the repo
 *  exists, is reachable, or the token may read it is the server's answer. */
export function localAttachErrors(
  repoUrl: string,
  gitToken: string,
  coverage: LegacyCoverage,
): string[] {
  const errors: string[] = [];
  if (!repoUrl) {
    errors.push("Repository URL is required.");
  } else if (!isHttpRepositoryUrl(repoUrl)) {
    errors.push("Paste a full https:// repository URL.");
  }
  const tokenError = repoUrl ? gitTokenRequiredError(gitToken, coverage) : null;
  if (tokenError) errors.push(tokenError);
  return errors;
}

/**
 * Attach a repository to a repo-less project, in the create form's two steps:
 * URL + token, probed for the provider and default branch, then the branch to
 * confirm. The write is ONE `project.update` call because that mutation only
 * accepts the repo columns as a complete set.
 *
 * Two things here are deliberate and easy to "improve" into a lie:
 *
 * 1. ERRORS FROM THE SERVER ARE FORM-LEVEL, never pinned to a field. The probe
 *    and the update collapse every `GitProviderError` into one unstructured
 *    BAD_REQUEST, and credential validation is ambiguous on purpose — a GitHub
 *    404 means "repository missing, private, or token lacks access"
 *    (`validate-project-credentials.ts`). Attributing that to the URL or to the
 *    token would require guessing from the message text, and the guess would be
 *    wrong often enough to send people to the wrong field.
 * 2. NO `gitProvider` IS SENT. The server derives it from the URL; a
 *    client-supplied one can only contradict it.
 */
function RepoAttachForm({ project, onDone }: { project: ProjectFormData; onDone: () => void }) {
  const kbsKeyPending = useKbsKeyPending(project.accountId);
  const runtime = trpc.runtime.repositoryStatus.useQuery(
    { accountId: project.accountId },
    { refetchInterval: 5_000 },
  );
  // Only a resolved `connected: false` blocks: while the status loads the form
  // renders its ready shape, and the server still refuses a probe with no runtime.
  const runtimeRequired = runtime.data?.connected === false;
  const utils = trpc.useUtils();
  const [step, setStep] = useState<1 | 2>(1);
  const [repoUrl, setRepoUrl] = useState(project.repoUrl ?? "");
  const [defaultBranch, setDefaultBranch] = useState("");
  const [gitToken, setGitToken] = useState("");
  const [detected, setDetected] = useState<"github" | "gitlab" | null>(null);
  const [errors, setErrors] = useState<string[]>([]);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const coverage = useRepositoryCoverage({
    accountId: project.accountId,
    repoUrl,
    projectId: project.id,
  });

  const probe = trpc.project.probeRepository.useMutation();
  const attach = trpc.project.update.useMutation({
    onSuccess: async () => {
      setConfirmOpen(false);
      // Never leave a token in component state once it is stored.
      setGitToken("");
      await Promise.all([
        utils.project.get.invalidate({ id: project.id }),
        utils.playbook.listForProject.invalidate({ projectId: project.id }),
        utils.project.forgeAutomation.invalidate({ projectId: project.id }),
        utils.loop.list.invalidate({ projectId: project.id }),
        utils.loop.get.invalidate(),
      ]);
      toast.success(project.repoUrl ? "Repository updated" : "Repository attached");
      onDone();
    },
    onError: (e) => {
      // Close the confirmation: the error region lives in the form behind it,
      // and nothing was written, so there is no confirmation left to give.
      setConfirmOpen(false);
      setErrors([repositorySetupError(e, "Could not reach the repository")]);
    },
  });
  const [sealing, setSealing] = useState(false);
  const fence = useCutoverFence("remotes", false);
  const actions = useFormActions();
  /**
   * Each opening of the confirmation is a session; closing or reopening it ends
   * the session, so a confirmation still preparing sends nothing.
   */
  const confirmSession = useRef(0);
  const confirming = useRef(false);
  const pending = sealing || probe.isPending || attach.isPending;
  /** The sealed PAT, or undefined when none was typed (an App or bot may cover the repository). */
  async function sealGitToken() {
    if (!gitToken.trim()) return undefined;
    const key = await getVerifiedSealingKey(
      await utils.account.publicKey.fetch({ accountId: project.accountId }),
      { accountId: project.accountId },
    );
    const plaintext = gitToken.trim();
    return {
      envelope: await sealSecret(
        key.publicKey,
        key.kid,
        plaintext,
        gitTransportTokenBinding(repoUrl.trim()),
      ),
      last4: computeLast4(plaintext),
    };
  }
  function openConfirm(): void {
    confirmSession.current += 1;
    setConfirmOpen(true);
  }
  function closeConfirm(): void {
    confirmSession.current += 1;
    setConfirmOpen(false);
  }
  async function confirmAttach(): Promise<void> {
    if (runtimeRequired) {
      setErrors([REPOSITORY_RUNTIME_REQUIRED]);
      return;
    }
    // One confirmation at a time: a second press while it prepares is ignored.
    if (confirming.current) return;
    confirming.current = true;
    const session = confirmSession.current;
    const current = () => actions.alive() && confirmSession.current === session;
    setSealing(true);
    try {
      // Sealed first, so the capability check is the last await before sending.
      const gitToken = await sealGitToken();
      await fence.ensure(current);
      await attach.mutateAsync({
        id: project.id,
        repoUrl: repoUrl.trim(),
        defaultBranch: defaultBranch.trim(),
        gitToken,
      });
    } catch (error) {
      if (error instanceof SupersededActionError) return;
      if (error instanceof StaleRepositoryFormError) closeConfirm();
      else setErrors([errorText(error, "Could not seal git token")]);
    } finally {
      confirming.current = false;
      setSealing(false);
    }
  }

  async function next(): Promise<void> {
    if (runtimeRequired) {
      setErrors([REPOSITORY_RUNTIME_REQUIRED]);
      return;
    }
    const local = localAttachErrors(repoUrl.trim(), gitToken.trim(), coverage);
    setErrors(local);
    if (local.length > 0) return;
    setSealing(true);
    const current = actions.begin();
    try {
      const gitToken = await sealGitToken();
      await fence.ensure(current);
      const result = await probe.mutateAsync({
        accountId: project.accountId,
        repoUrl: repoUrl.trim(),
        gitToken,
        projectId: project.id,
      });
      setDetected(result.gitProvider);
      setDefaultBranch(result.defaultBranch);
      setStep(2);
    } catch (e) {
      if (e instanceof StaleRepositoryFormError || e instanceof SupersededActionError) return;
      setErrors([
        e instanceof Error
          ? repositorySetupError(e, "Could not reach the repository")
          : errorText(e, "Could not reach the repository"),
      ]);
    } finally {
      setSealing(false);
    }
  }

  /** Cancel ends the pending check: an unsent probe stays unsent. */
  function cancel(): void {
    actions.abandon();
    closeConfirm();
    onDone();
  }

  function onSubmit(e: SyntheticEvent): void {
    e.preventDefault();
    if (runtimeRequired) {
      setErrors([REPOSITORY_RUNTIME_REQUIRED]);
      return;
    }
    if (step === 1) {
      void next();
      return;
    }
    if (!defaultBranch.trim()) {
      setErrors(["Default branch is required."]);
      return;
    }
    setErrors([]);
    // Confirm FIRST. Attaching fences every agent session on this project, and
    // the confirmation is what makes that a decision rather than a side effect.
    openConfirm();
  }

  if (fence.stale) return <StaleRepositoryForm onClose={cancel} />;
  if (kbsKeyPending) return <KbsKeyPendingNotice />;
  return (
    <>
      <form
        className="settings-col flex flex-col"
        data-testid="project-repo-attach-panel"
        onSubmit={onSubmit}
      >
        {step === 1 ? (
          <>
            <RepoUrlRow
              id="project-attach-repo-url"
              testId="project-repo-attach-url"
              value={repoUrl}
              onChange={setRepoUrl}
              disabled={pending}
            />
            <GitTokenRow
              id="project-attach-token"
              testId="project-repo-attach-token"
              value={gitToken}
              onChange={setGitToken}
              provider={gitProviderFromUrl(repoUrl)}
              coveredBy={coverage.coveredBy}
              disabled={pending}
            />
          </>
        ) : (
          <>
            <p className="shead-desc">
              Detected <span className="text-t1 font-medium">{gitProviderLabel(detected)}</span>.
              The default branch below was read from the remote; change it if you need something
              else.
            </p>
            <DefaultBranchRow
              id="project-attach-branch"
              testId="project-repo-attach-branch"
              value={defaultBranch}
              onChange={setDefaultBranch}
              disabled={pending}
            />
          </>
        )}

        {errors.length > 0 ? (
          <div
            className="mt-4 flex flex-col gap-1 text-13 text-[var(--tone-error)]"
            role="alert"
            data-testid="project-repo-attach-error"
          >
            {errors.map((error) => (
              <p key={error}>{error}</p>
            ))}
          </div>
        ) : null}

        {runtimeRequired ? <RepositoryRuntimeRequired /> : null}
        <SettingsFormActions
          disabled={runtimeRequired}
          submitLabel={
            step === 1 ? "Next" : project.repoUrl ? "Change repository" : "Attach repository"
          }
          onCancel={cancel}
          pending={pending}
          submitTestId={step === 1 ? "project-repo-attach-next" : "project-repo-attach-submit"}
        >
          {step === 2 ? (
            <button
              type="button"
              className="btn btn-ghost"
              data-testid="project-repo-attach-back"
              disabled={pending}
              onClick={() => {
                setErrors([]);
                setStep(1);
              }}
            >
              Back
            </button>
          ) : null}
        </SettingsFormActions>
      </form>

      {/* A SIBLING of the form, not a child. React propagates events along the
          React tree even across a portal, so a dialog rendered inside the form
          would have its own submit bubble into `onSubmit` and re-open itself. */}
      <AttachConfirmDialog
        runtimeRequired={runtimeRequired}
        replacing={project.repoUrl !== null}
        open={confirmOpen}
        pending={sealing || attach.isPending}
        onClose={closeConfirm}
        onConfirm={() => {
          void confirmAttach();
        }}
      />
    </>
  );
}

/**
 * Unconditional gate in front of the attach mutation.
 *
 * NOT gated on an agent count, and there is deliberately no count procedure to
 * gate on. `invalidateAgentExecutionTargets` selects EVERY agent whose
 * `executionProjectId` is this project — it does not filter to live ones — and
 * rewrites each to `errored` with `stopReason = execution_repo_invalidated`,
 * bumping the execution generation. A zero-count fast path would therefore skip
 * the confirmation for a project holding only stopped or completed sessions that
 * this still destroys, and any count read in the client can race an agent
 * created between render and submit.
 *
 * The copy separates that durable fence from the teardown because only the
 * fence is guaranteed. `StopAgent`/`RemoveWorktree` are an attempt, and the
 * copy must claim nothing beyond the attempt — no timing, no retry, no list of
 * conditions. Three earlier versions each replaced one false guarantee with a
 * narrower one and were false again in a case the author had not enumerated;
 * the enumerating is the bug, not the particular case that caught it.
 * `tests/engine/execution-repo-invalidation-teardown.test.ts` is the record of
 * what actually happens, including the shapes where nothing is ever torn down.
 * Read it before touching this paragraph — and if the behaviour changes, that
 * matrix, not this comment, is what the copy must be checked against.
 */
function AttachConfirmDialog({
  runtimeRequired,
  replacing,
  open,
  pending,
  onClose,
  onConfirm,
}: {
  runtimeRequired: boolean;
  replacing: boolean;
  open: boolean;
  pending: boolean;
  onClose: () => void;
  onConfirm: () => void;
}) {
  return (
    <Dialog
      open={open}
      onOpenChange={(v) => {
        if (!v) onClose();
      }}
    >
      <SettingsDialogContent className="sm:max-w-md" data-testid="project-repo-attach-confirm">
        <DialogHeader>
          <DialogTitle>{replacing ? "Change repository?" : "Attach this repository?"}</DialogTitle>
        </DialogHeader>
        <form
          className="flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            onConfirm();
          }}
        >
          <p className="text-13 text-[var(--t2)]">
            An agent&apos;s execution repository is fixed when it is created, so giving this project
            a repository permanently invalidates <strong>every agent session on it</strong> —
            running, stopped and completed alike, and none of them can ever be resumed. Stopping a
            still-live process and removing its worktree is only attempted, not guaranteed — it may
            never happen.
          </p>
          <p className="text-13 text-[var(--t2)]">
            Tasks, documents and memories are untouched. New sessions start against the repository
            you are attaching.
          </p>
          {runtimeRequired ? (
            <p role="status" className="text-13 text-t2">
              {REPOSITORY_RUNTIME_REQUIRED}
            </p>
          ) : null}
          <SettingsDialogActions
            disabled={runtimeRequired}
            submitLabel={replacing ? "Change repository" : "Attach repository"}
            pending={pending}
            onCancel={onClose}
            submitTestId="project-repo-attach-confirm-submit"
          />
        </form>
      </SettingsDialogContent>
    </Dialog>
  );
}

/** Set or replace the project's token. The token is write-only, so the field
 *  starts empty rather than holding a value to edit; an invalid one is
 *  rejected by the server and the stored one is kept. */
function GitTokenForm({ project, onDone }: { project: ProjectFormData; onDone: () => void }) {
  const kbsKeyPending = useKbsKeyPending(project.accountId);
  const utils = trpc.useUtils();
  const [token, setToken] = useState("");
  const [sealing, setSealing] = useState(false);
  const update = trpc.project.update.useMutation({
    onSuccess: async () => {
      await Promise.all([
        utils.project.get.invalidate({ id: project.id }),
        utils.project.forgeAutomation.invalidate({ projectId: project.id }),
        utils.loop.list.invalidate({ projectId: project.id }),
        utils.loop.get.invalidate(),
      ]);
      setToken("");
      toast.success("Git token saved");
      onDone();
    },
  });
  const fence = useCutoverFence("remotes", false);
  const actions = useFormActions();

  if (fence.stale) return <StaleRepositoryForm onClose={onDone} />;
  if (kbsKeyPending) return <KbsKeyPendingNotice />;
  return (
    <form
      className="settings-col flex flex-col"
      data-testid="settings-git-token-form"
      onSubmit={(e) => {
        e.preventDefault();
        const trimmed = token.trim();
        if (!trimmed) return;
        setSealing(true);
        const current = actions.begin();
        void (async () => {
          try {
            // Sealed first, so the capability check is the last await before sending.
            const key = await getVerifiedSealingKey(
              await utils.account.publicKey.fetch({ accountId: project.accountId }),
              { accountId: project.accountId },
            );
            const gitToken = {
              envelope: await sealSecret(
                key.publicKey,
                key.kid,
                trimmed,
                gitTransportTokenBinding(project.repoUrl ?? ""),
              ),
              last4: computeLast4(trimmed),
            };
            await fence.ensure(current);
            await update.mutateAsync({ id: project.id, gitToken });
          } catch (error) {
            if (
              !(error instanceof StaleRepositoryFormError || error instanceof SupersededActionError)
            )
              toast.error(errorText(error, "Could not seal git token"));
          } finally {
            setSealing(false);
          }
        })();
      }}
    >
      <GitTokenRow
        id="git-token"
        testId="settings-git-token-input"
        value={token}
        onChange={setToken}
        provider={project.gitProvider}
        disabled={sealing || update.isPending}
      />
      <SettingsFormActions
        submitLabel="Save"
        onCancel={() => {
          actions.abandon();
          onDone();
        }}
        pending={sealing || update.isPending}
        disabled={token.trim().length === 0}
        submitTestId="settings-git-token-submit"
      />
    </form>
  );
}

export function WebhookRow({ projectId, focus }: { projectId: string; focus?: boolean }) {
  const button = useRef<HTMLButtonElement>(null);
  const fence = useCutoverFence("remotes", false);
  const actions = useFormActions();
  const [checking, setChecking] = useState(false);
  const clearFocus = useSettingsModalOptional()?.clearProjectFocus;
  const utils = trpc.useUtils();
  const { data, isLoading } = trpc.project.getWebhookStatus.useQuery({ id: projectId });
  const setupWebhook = trpc.project.setupWebhook.useMutation({
    onSuccess: () => {
      toast.success("Webhook registered");
    },
    onError: (e) => {
      toast.error(e.message);
    },
    // A refused re-register clears the old hook and records a denial, which
    // the status and the connection's warnings both show.
    onSettled: async () => {
      await Promise.all([
        utils.project.getWebhookStatus.invalidate({ id: projectId }),
        utils.project.get.invalidate({ id: projectId }),
        utils.project.forgeAutomation.invalidate({ projectId }),
        utils.loop.list.invalidate({ projectId }),
        utils.loop.get.invalidate(),
      ]);
    },
  });

  const isSet = data?.isSet ?? false;
  const appDelivery = data?.source === "github_app";

  useEffect(() => {
    if (!focus || !data || setupWebhook.isPending) return;
    const frame = requestAnimationFrame(() => {
      button.current?.scrollIntoView({ block: "center" });
      button.current?.focus({ preventScroll: true });
      clearFocus?.();
    });
    return () => {
      cancelAnimationFrame(frame);
    };
  }, [clearFocus, data, focus, setupWebhook.isPending]);

  return (
    <SettingsRow
      label="Webhook"
      description="Lets the provider notify unc about pushes, pipelines and review comments."
    >
      {appDelivery ? (
        <span className="text-sm text-muted-foreground">Delivered by GitHub App</span>
      ) : (
        <>
          {data?.authentication && (
            <span className="text-sm text-muted-foreground">
              {data.authentication === "signed" ? "Signed" : "Secret token"}
            </span>
          )}
          <button
            ref={button}
            type="button"
            // Amber overwrites an existing registration, green creates the first.
            className={cn("btn", isSet ? "btn-attention" : "btn-success")}
            data-testid="settings-webhook-setup"
            disabled={checking || isLoading || setupWebhook.isPending || fence.stale}
            onClick={() => {
              setChecking(true);
              void fence
                .ensure(actions.begin())
                .then(
                  () => {
                    setupWebhook.mutate({ id: projectId });
                  },
                  () => {
                    toast.error("Repository setup changed. Check settings again.");
                  },
                )
                .finally(() => {
                  setChecking(false);
                });
            }}
          >
            <PendingIcon
              pending={setupWebhook.isPending}
              icon={isSet ? RefreshCw : Webhook}
              className="size-3.5"
            />
            {isSet ? "Re-register" : "Register"}
          </button>
        </>
      )}
    </SettingsRow>
  );
}
