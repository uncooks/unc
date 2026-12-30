"use client";

import {
  useCallback,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  type ReactNode,
  type SyntheticEvent,
} from "react";
import { useQueryClient } from "@tanstack/react-query";
import { getQueryKey } from "@trpc/react-query";
import { GitBranch, RefreshCw, Trash2 } from "lucide-react";
import { toast } from "sonner";

import { RemoteForge } from "./settings/forge-automation";
import { RemoteWebhook } from "./settings/remote-webhook";
import { trpc } from "@/components/providers";
import { PendingIcon } from "@/components/ui/pending-icon";
import { Spinner } from "@/components/ui/spinner";
import { Dialog, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { InlineEdit } from "@/components/ui/inline-edit";
import {
  SettingsAddButton,
  SettingsAttentionCallout,
  SettingsDialogContent,
  SettingsFormActions,
  SettingsLoading,
  SettingsRow,
  SettingsSection,
} from "@/components/ui/settings";
import { openOwnSubview, useSettingsSubview } from "@/components/settings/settings-modal-shell";
import { useSettingsModalOptional } from "@/contexts/settings-modal";
import {
  BranchNameTemplateField,
  ProjectConnectionRow,
} from "@/components/project-settings-repository";
import {
  CREDENTIAL_URL_MESSAGE,
  RepoUrlRow,
  RepositoryCoverageStatus,
  coverageProblemText,
  FIRST_REMOTE_NAME,
  normalizeRemoteName,
  remoteNameError,
  remoteRepositoryError,
  repositoryKey,
  strictRepositoryUrl,
  useRepositoryCoverage,
} from "@/components/repository-fields";
import { ReconcileRetry, RemoteFormFailureNotice } from "@/components/repository-form-feedback";
import { useDebouncedValue } from "@/hooks/use-debounced-value";
import {
  SupersededActionError,
  useFormActions,
  requireCurrentAction,
} from "@/hooks/use-form-actions";
import {
  UNVERIFIED_REPOSITORY_MESSAGE,
  useRemoteVerification,
} from "@/hooks/use-remote-verification";
import {
  NOT_CONNECTED_LABEL,
  remoteProblemMessage,
  unrefreshableProblemMessage,
} from "@/lib/connection-label";
import { errorText } from "@/lib/error-text";
import {
  UNCONFIRMED_REMOTE_CHANGE,
  addRemote,
  readRemotes,
  refreshRemoteBranchRules,
  refreshRemoteReads,
  removeRemote,
  reverifyRemote,
  setDefaultRemote,
  updateRemoteBranch,
  verifyRemote,
  watchRetirement,
  type ProjectRemote,
  type ProjectRemotesView,
  type RemoteOwner,
  type VerifiedRemote,
  type RemoteWriteResult,
  type Retirement,
} from "@/lib/project-remote-writes";
import { trpcErrorCode } from "@/lib/write-outcome";

/** The project fields the section needs beside its remotes. */
interface RemotesProject {
  id: string;
  accountId: string;
  accountSlug: string;
  branchNameTemplate: string | null;
}

const SETTINGS_CHANGED_MESSAGE = "Settings changed while you were editing. Review and save again.";
const NO_REMOTE_TO_ADD_BESIDE =
  "This project has no remote to add beside. Close this form and attach a repository.";
const TASK_HISTORY_KEPT = "Tasks that used it keep their history.";
const RECOVERY_STATE_LABEL: Record<string, string> = {
  quarantined: "Quarantined",
  retiring: "Being removed",
};

/** A repository URL in lists and dialogs, where the scheme is noise. */
function shortRepositoryUrl(url: string): string {
  return url.replace(/^https:\/\//, "");
}

function recoverySummary(remote: ProjectRemote): string {
  return `${shortRepositoryUrl(remote.repoUrl)} · ${RECOVERY_STATE_LABEL[remote.state] ?? remote.state}`;
}

/**
 * Where a remote points. Only the URL may break anywhere. The branch and the
 * connection each move to the next line whole, hyphens included, and break
 * inside only when wider than the line.
 */
function RemoteSummary({ remote }: { remote: ProjectRemote }) {
  return (
    <span data-testid={`project-remote-summary-${remote.name}`}>
      <span className="wrap-anywhere">{shortRepositoryUrl(remote.repoUrl)}</span>
      {" · "}
      <span
        className="inline-block max-w-full wrap-break-word"
        data-testid="project-remote-summary-branch"
      >
        {remote.defaultBranch}
      </span>
      {" · "}
      <span
        className="inline-block max-w-full wrap-break-word"
        data-testid="project-remote-summary-connection"
      >
        {remote.conflicted
          ? "Repository identity conflict · Git blocked"
          : (remote.connection?.label ?? NOT_CONNECTED_LABEL)}
      </span>
    </span>
  );
}

/**
 * One project's remotes. Every subview and dialog subscribes to this by
 * project and resolves its remote by ID on each render, so none acts on a
 * view or version captured when it opened.
 */
export function useProjectRemotes(owner: RemoteOwner) {
  const query = trpc.projectRemotes.get.useQuery(owner, {
    staleTime: 0,
    refetchOnMount: true,
    refetchOnWindowFocus: true,
    retry: false,
  });
  const { error, refetch } = query;
  const view = query.data;
  return {
    view,
    attached: view?.remotes.filter((remote) => remote.state === "attached") ?? [],
    /** Quarantined rows can be verified or removed; retiring rows resume removal. */
    recovery: view?.remotes.filter((remote) => remote.state !== "attached") ?? [],
    pending: query.isPending,
    error: view ? null : error,
    retry: () => {
      void refetch();
    },
  };
}

/** A direct read of the remotes, ordered against this page's own reads of them. */
function useRemotesRead(owner: RemoteOwner): () => Promise<ProjectRemotesView> {
  const utils = trpc.useUtils();
  const queryClient = useQueryClient();
  return () => {
    const key = { accountId: owner.accountId, projectId: owner.projectId };
    const queryKey = getQueryKey(trpc.projectRemotes.get, key, "query");
    return readRemotes(utils, key, { queryClient, queryKey });
  };
}

/** The latest cached view, for checks made after an awaited request. */
function cachedView(
  utils: ReturnType<typeof trpc.useUtils>,
  owner: RemoteOwner,
  fallback: ProjectRemotesView,
): ProjectRemotesView {
  return utils.projectRemotes.get.getData(owner) ?? fallback;
}

function useOpenIntegrations(accountSlug: string) {
  const modal = useSettingsModalOptional();
  if (!modal) return undefined;
  return (integrationId?: string) => {
    modal.openOrgSettings(accountSlug, "integrations", integrationId ? { integrationId } : {});
  };
}

/**
 * Repository & Git on the project remotes contract. The layout follows the
 * attached count: none offers Attach, one keeps the single-repository rows,
 * and several list each remote with its own actions.
 */
/** Rows whose control is text and buttons stack on a narrow screen, as field rows do. */
const STACK_NARROW = "max-sm:flex-col max-sm:items-stretch max-sm:gap-1.5";

export function ProjectRemotesSection({ project }: { project: RemotesProject }) {
  const owner = { accountId: project.accountId, projectId: project.id };
  const remotes = useProjectRemotes(owner);
  const subview = useSettingsSubview();
  const actions = useFormActions();
  const openIntegrations = useOpenIntegrations(project.accountSlug);
  const { view } = remotes;
  const multi = remotes.attached.length >= 2;
  const single = remotes.attached.length === 1 ? remotes.attached[0] : undefined;

  const settings = useSettingsModalOptional();
  const target = settings?.target;
  const focus =
    target?.kind === "project" && target.projectId === project.id ? target.focus : undefined;
  const focusId = target?.kind === "project" ? target.remoteId : undefined;
  const read = useEffectEvent(useRemotesRead(owner));
  function manage(remote: ProjectRemote, section?: "webhook" | "forge") {
    if (!subview) return;
    openOwnSubview(subview, (dismiss) => ({
      title: remote.name,
      isolateCovered: true,
      content: (
        <ManageRemoteSubview
          owner={owner}
          remoteId={remote.id}
          onOpenIntegrations={openIntegrations}
          onClose={dismiss}
          focus={section}
        />
      ),
    }));
  }
  const [failedFocus, setFailedFocus] = useState<string>();
  const [focusAttempt, setFocusAttempt] = useState(0);
  const consume = useEffectEvent((fresh: ProjectRemotesView) => {
    setFailedFocus(undefined);
    settings?.clearProjectFocus();
    const attached = fresh.remotes.filter((r) => r.state === "attached");
    const remote = attached.find((r) => r.id === focusId);
    if (!remote) {
      toast.error("This repository is no longer available. Check settings again.");
      return;
    }
    if (attached.length > 1) manage(remote, focus);
    else focusSection(remote.id, focus);
  });
  useEffect(() => {
    if (!focus) return;
    let active = true;
    void read().then(
      (fresh) => {
        if (active) consume(fresh);
      },
      () => {
        if (active) setFailedFocus(focusId);
      },
    );
    return () => {
      active = false;
    };
  }, [focus, focusId, focusAttempt]);

  function openAddForm(mode: "attach" | "add"): void {
    if (!subview) return;
    openOwnSubview(subview, (dismiss) => ({
      title: mode === "attach" ? "Attach repository" : "Add remote",
      content: (
        <RemoteAddForm
          owner={owner}
          mode={mode}
          onOpenIntegrations={openIntegrations}
          onDone={dismiss}
        />
      ),
    }));
  }

  /** The attached repository replaces the row that verified it, so the section says so. */
  function announceVerified(answer: VerifiedRemote | undefined): void {
    if (!actions.alive()) return;
    if (answer?.missingBranch)
      toast.warning(
        `Repository verified. Branch ${answer.missingBranch} no longer exists, so the default branch is now ${answer.defaultBranch}.`,
      );
    else toast.success("Repository verified.");
  }

  const recovery = remotes.recovery.map((remote) =>
    view && remote.state === "quarantined" ? (
      <QuarantinedRow
        key={remote.id}
        owner={owner}
        remote={remote}
        view={view}
        onVerified={announceVerified}
      />
    ) : (
      <SettingsRow
        key={remote.id}
        label={<span className="text-t3">{remote.name}</span>}
        description={recoverySummary(remote)}
        className={STACK_NARROW}
        data-testid={`project-remote-recovery-${remote.name}`}
      >
        {view && remote.state === "retiring" ? (
          <RemoveRemoteDialog
            key={view.version}
            owner={owner}
            remote={remote}
            view={view}
            last={false}
            open
          />
        ) : null}
      </SettingsRow>
    ),
  );
  let body: ReactNode;
  if (remotes.pending) body = <SettingsLoading />;
  else if (!view)
    body = (
      <div role="alert" className="flex flex-wrap items-center gap-3 text-13 text-t2">
        <span>{errorText(remotes.error, "Couldn't load this project's repositories.")}</span>
        <button type="button" className="btn btn-ghost" onClick={remotes.retry}>
          Retry
        </button>
      </div>
    );
  else if (remotes.attached.length === 0)
    body = (
      <>
        <SettingsRow
          label="Repository"
          description="None — agents work in a scratch workspace and produce answers, not commits."
          data-testid="project-repo-less-note"
        >
          <button
            type="button"
            className="btn btn-success"
            data-testid="project-remote-attach-open"
            onClick={() => {
              openAddForm("attach");
            }}
          >
            <GitBranch width={14} height={14} />
            Attach repository
          </button>
        </SettingsRow>
        {recovery}
      </>
    );
  else if (single) {
    const remote = single;
    body = (
      <>
        <SettingsRow
          label="Repository URL"
          className={STACK_NARROW}
          data-testid="project-remote-single"
        >
          <span className="flex min-w-0 items-center gap-2">
            <span className="min-w-0 break-all text-14 text-t2" data-testid="project-remote-url">
              {remote.repoUrl}
            </span>
            <button
              type="button"
              className="btn btn-ghost shrink-0"
              data-testid="project-remote-edit"
              onClick={() => {
                if (!subview) return;
                openOwnSubview(subview, (dismiss) => ({
                  title: "Repository",
                  content: (
                    <RepositorySubview
                      owner={owner}
                      remoteId={remote.id}
                      onOpenIntegrations={openIntegrations}
                      onClose={dismiss}
                    />
                  ),
                }));
              }}
            >
              Edit
            </button>
          </span>
        </SettingsRow>
        <RemoteBranchRow owner={owner} remote={remote} version={view.version} editable />
        <BranchNameTemplateField project={project} />
        <RemoteIdentity key={remote.id} remote={remote} owner={owner} />
        <RemoteConnectionRow
          key={remote.id + "-connection"}
          owner={owner}
          remote={remote}
          onOpenIntegration={openIntegrations}
        />
        <LifecycleRows key={remote.id + "-actions"} owner={owner} remote={remote} />
        {recovery}
      </>
    );
  } else
    body = (
      <>
        {remotes.attached.map((remote) => (
          <RemoteListRow
            key={remote.id}
            owner={owner}
            remote={remote}
            view={view}
            removable
            last={false}
            onManage={() => {
              manage(remote);
            }}
          />
        ))}
        {recovery}
        <BranchNameTemplateField project={project} />
      </>
    );

  return (
    <SettingsSection
      title="Repository & Git"
      description="Where this project's code lives and how agents reach it."
      data-testid="project-remotes-section"
      action={
        multi ? (
          <SettingsAddButton
            label="Add remote"
            data-testid="project-remote-add-open"
            onClick={() => {
              openAddForm("add");
            }}
          />
        ) : undefined
      }
    >
      {focus && focusId && failedFocus === focusId ? (
        <ReconcileRetry
          testId="attachment-focus"
          onRetry={() => {
            setFailedFocus(undefined);
            setFocusAttempt((n) => n + 1);
          }}
        />
      ) : null}
      {view?.orphanedHooks?.length ? (
        <SettingsRow
          label="Removed repositories"
          description={`Webhook deletion could not be confirmed for ${view.orphanedHooks.join(", ")}. A hook may still exist at the provider.`}
        />
      ) : null}
      {body}
    </SettingsSection>
  );
}

/** A repository the settings conversion could not confirm: verify it, or remove it. */
function QuarantinedRow({
  owner,
  remote,
  view,
  onVerified,
}: {
  owner: RemoteOwner;
  remote: ProjectRemote;
  view: ProjectRemotesView;
  onVerified: (answer: VerifiedRemote | undefined) => void;
}) {
  const utils = trpc.useUtils();
  const [verifying, setVerifying] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  async function verify(): Promise<void> {
    if (verifying) return;
    setVerifying(true);
    setProblem(null);
    const result = await verifyRemote(utils, {
      ...owner,
      version: view.version,
      remoteId: remote.id,
    });
    setVerifying(false);
    if (result.kind === "refused") setProblem(result.message);
    else if (result.kind === "uncertain") setProblem(UNCONFIRMED_REMOTE_CHANGE);
    else onVerified(result.verified);
  }

  return (
    <SettingsRow
      label={<span className="text-t3">{remote.name}</span>}
      description={
        <>
          <span className="block wrap-anywhere">{recoverySummary(remote)}</span>
          <span className="block">
            unc could not confirm this repository during an upgrade. Verify it to attach it, or
            remove it.
          </span>
          {problem ? (
            <span
              role="alert"
              className="block text-[var(--tone-error)]"
              data-testid="project-remote-verify-problem"
            >
              {problem}
            </span>
          ) : null}
        </>
      }
      className={STACK_NARROW}
      data-testid={`project-remote-recovery-${remote.name}`}
    >
      <span className="flex shrink-0 flex-wrap items-center gap-2">
        <button
          type="button"
          className="btn btn-success"
          data-testid={`project-remote-verify-${remote.name}`}
          disabled={verifying}
          onClick={() => {
            void verify();
          }}
        >
          {verifying ? <Spinner className="size-4" /> : null}
          Verify
        </button>
        <button
          type="button"
          className="btn btn-danger"
          data-testid={`project-remote-remove-${remote.name}`}
          disabled={verifying}
          onClick={() => {
            setRemoving(true);
          }}
        >
          Remove
        </button>
      </span>
      <RemoveRemoteDialog
        owner={owner}
        remote={remote}
        view={view}
        last={false}
        open={removing}
        onClose={() => {
          setRemoving(false);
        }}
      />
    </SettingsRow>
  );
}

function RemoteIdentity({ owner, remote }: { owner: RemoteOwner; remote: ProjectRemote }) {
  const [denied, setDenied] = useState(false);
  if (!remote.conflicted) return null;
  return (
    <SettingsRow
      label="Repository identity conflict"
      className={STACK_NARROW}
      description="Git is blocked. An organization admin must restore the original repository at this URL and reverify it."
    >
      {remote.state === "attached" && remote.recoveryVersion && !denied ? (
        <IdentityReview
          key={remote.recoveryVersion}
          owner={owner}
          remote={remote}
          onDenied={() => {
            setDenied(true);
          }}
        />
      ) : null}
    </SettingsRow>
  );
}

function IdentityReview({
  owner,
  remote,
  onDenied,
}: {
  owner: RemoteOwner;
  remote: ProjectRemote;
  onDenied: () => void;
}) {
  const [review, setReview] = useState<ProjectRemote | null>(null);
  const [pending, setPending] = useState(false);
  const utils = trpc.useUtils();
  const actions = useFormActions();
  function close() {
    actions.abandon();
    setReview(null);
  }
  async function confirm() {
    if (!review?.recoveryVersion || pending) return;
    const current = actions.begin();
    const target = { ...owner, remoteId: review.id, recoveryVersion: review.recoveryVersion };
    setPending(true);
    try {
      requireCurrentAction(current);
      const row = utils.projectRemotes.get.getData(owner)?.remotes.find((r) => r.id === review.id);
      if (
        !row?.conflicted ||
        row.state !== "attached" ||
        row.recoveryVersion !== target.recoveryVersion ||
        row.name !== review.name ||
        row.repoUrl !== review.repoUrl ||
        row.forgeRepoId !== review.forgeRepoId
      ) {
        toast.error("Repository changed. Review it again.");
        return;
      }
      const result = await reverifyRemote(utils, target);
      if (result.kind === "refused") {
        if (result.code === "FORBIDDEN") {
          onDenied();
          void utils.directory.listAccountIntegrations.invalidate();
        }
        toast.error(result.message);
      } else if (result.kind === "uncertain") {
        toast.error("Couldn't confirm verification. Reload to check the repository.");
      } else toast.success("Original repository verified.");
    } catch (error) {
      if (!(error instanceof SupersededActionError))
        toast.error(errorText(error, "Couldn't check repository setup."));
    } finally {
      if (current()) close();
      setPending(false);
    }
  }
  return (
    <>
      <button
        type="button"
        className="btn btn-ghost"
        disabled={pending}
        onClick={() => {
          setReview(remote);
        }}
      >
        Reverify original repository
      </button>
      <Dialog
        open={review !== null}
        onOpenChange={(open) => {
          if (!open) close();
        }}
      >
        <SettingsDialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Reverify original repository?</DialogTitle>
          </DialogHeader>
          {review && (
            <p className="wrap-anywhere text-13 text-t2">
              Confirm you restored {review.name} at {review.repoUrl} with original{" "}
              {review.gitProvider} repository ID {review.forgeRepoId}. This checks its identity
              without retrying work.
            </p>
          )}
          <DialogFooter>
            <button type="button" className="btn btn-ghost" onClick={close}>
              Cancel
            </button>
            <button
              type="button"
              className="btn btn-success"
              disabled={pending}
              onClick={() => {
                void confirm();
              }}
            >
              Reverify
            </button>
          </DialogFooter>
        </SettingsDialogContent>
      </Dialog>
    </>
  );
}

const REFRESH_STOPPED = {
  access: "Refresh stopped early: the forge refused this connection's access.",
  changed: "Refresh stopped early: the repository setup changed. Check it, then Refresh again.",
  member: "Refresh stopped early: you no longer have access to this organization.",
};

function RemoteConnectionRow({
  owner,
  remote,
  onOpenIntegration,
}: {
  owner: RemoteOwner;
  remote: ProjectRemote;
  onOpenIntegration?: (integrationId: string) => void;
}) {
  const utils = trpc.useUtils();
  const [refreshing, setRefreshing] = useState(false);
  if (!remote.connection) return null;
  // A read needs one selected credential and a repository whose identity is settled.
  const refreshable = remote.connection.kind !== null && !remote.conflicted;

  async function refresh(): Promise<void> {
    setRefreshing(true);
    try {
      const { result, answer } = await refreshRemoteBranchRules(utils, {
        accountId: owner.accountId,
        projectId: owner.projectId,
        remoteId: remote.id,
      });
      if (result.kind === "refused") toast.error(result.message);
      else if (result.kind === "uncertain" || !answer) toast.error(UNCONFIRMED_REMOTE_CHANGE);
      else {
        if (answer.stopped) toast.error(REFRESH_STOPPED[answer.stopped]);
        if (answer.unread.length)
          toast.warning(
            `Couldn't read the rules of ${answer.unread.join(", ")}. Try Refresh again.`,
          );
      }
    } finally {
      setRefreshing(false);
    }
  }

  return (
    <ProjectConnectionRow
      connection={remote.connection}
      problemText={(problem) =>
        refreshable
          ? remoteProblemMessage(problem)
          : unrefreshableProblemMessage(problem, remote.conflicted)
      }
      onRefresh={refreshable ? () => void refresh() : undefined}
      refreshing={refreshing}
      openAnyIntegration
      onOpenIntegration={onOpenIntegration}
    />
  );
}

/**
 * One attached remote in a list: name and default marker, then where it
 * points. `last` switches the removal copy to the return-to-no-Git variant.
 */
function RemoteListRow({
  owner,
  remote,
  view,
  removable,
  last,
  onManage,
}: {
  owner: RemoteOwner;
  remote: ProjectRemote;
  view: ProjectRemotesView;
  removable: boolean;
  last: boolean;
  onManage?: () => void;
}) {
  const utils = trpc.useUtils();
  const actions = useFormActions();
  const [settingDefault, setSettingDefault] = useState(false);
  const [removing, setRemoving] = useState(false);

  async function makeDefault(): Promise<void> {
    setSettingDefault(true);
    try {
      requireCurrentAction(actions.alive);
      const target = { ...owner, version: view.version, remoteId: remote.id };
      const result = await setDefaultRemote(utils, target);
      if (result.kind === "refused") toast.error(result.message);
      else if (
        result.kind === "uncertain" &&
        cachedView(utils, owner, view).defaultRemoteId !== remote.id
      )
        toast.error(UNCONFIRMED_REMOTE_CHANGE);
    } catch (error) {
      if (!(error instanceof SupersededActionError)) throw error;
    } finally {
      setSettingDefault(false);
    }
  }

  return (
    <>
      <SettingsRow
        label={
          <span className="wrap-anywhere">
            {remote.name}
            {remote.isDefault ? <span className="font-normal text-t3"> · Default</span> : null}
          </span>
        }
        description={<RemoteSummary remote={remote} />}
        className={`${STACK_NARROW} flex-wrap gap-y-1.5 sm:[&>div:first-child]:flex-[1_1_12rem]`}
        data-testid={`project-remote-row-${remote.name}`}
      >
        <span className="flex max-w-full flex-wrap items-center gap-2">
          {onManage && !remote.isDefault ? (
            <button
              type="button"
              className="btn btn-ghost"
              data-testid={`project-remote-set-default-${remote.name}`}
              disabled={settingDefault}
              onClick={() => {
                void makeDefault();
              }}
            >
              {settingDefault ? <Spinner className="size-4" /> : null}
              Set default
            </button>
          ) : null}
          {onManage ? (
            <button
              type="button"
              className="btn btn-ghost"
              data-testid={`project-remote-manage-${remote.name}`}
              onClick={onManage}
            >
              Manage
            </button>
          ) : null}
          {removable ? (
            <button
              type="button"
              className="btn btn-danger"
              data-testid={`project-remote-remove-${remote.name}`}
              onClick={() => {
                setRemoving(true);
              }}
            >
              Remove
            </button>
          ) : null}
        </span>
        {removable ? (
          <RemoveRemoteDialog
            owner={owner}
            remote={remote}
            view={view}
            last={last}
            open={removing}
            onClose={() => {
              setRemoving(false);
            }}
          />
        ) : null}
      </SettingsRow>
    </>
  );
}

/** Closes a subview once the remote it was opened for is no longer attached. */
function useCloseWhenDetached(
  view: ProjectRemotesView | undefined,
  remote: ProjectRemote | undefined,
  onClose: () => void,
) {
  const detached = view !== undefined && remote === undefined;
  useEffect(() => {
    if (detached) onClose();
  }, [detached, onClose]);
}

/**
 * The single-remote Edit subview: the current remote with Remove, and the
 * form that adds a second one. Several remotes get their own Add subview.
 */
function RepositorySubview({
  owner,
  remoteId,
  onOpenIntegrations,
  onClose,
}: {
  owner: RemoteOwner;
  remoteId: string;
  onOpenIntegrations?: (integrationId?: string) => void;
  onClose: () => void;
}) {
  const remotes = useProjectRemotes(owner);
  const remote = remotes.attached.find((row) => row.id === remoteId);
  useCloseWhenDetached(remotes.view, remote, onClose);
  if (!remotes.view || !remote) return <SettingsLoading />;
  return (
    <div className="settings-col flex flex-col" data-testid="project-remote-repository">
      <RemoteListRow
        owner={owner}
        remote={remote}
        view={remotes.view}
        removable
        last={remotes.attached.length === 1}
      />
      <SettingsSection variant="sub" title="Add another remote" className="mt-6">
        <RemoteAddForm
          owner={owner}
          mode="add"
          onOpenIntegrations={onOpenIntegrations}
          onDone={onClose}
        />
      </SettingsSection>
    </div>
  );
}

/** One remote of several: where it points, its default branch and its connection. */
function focusSection(id: string, focus?: "webhook" | "forge") {
  if (!focus) return;
  requestAnimationFrame(() => {
    const row = document.getElementById(focus + "-" + id);
    row?.scrollIntoView({ block: "center" });
    row?.focus({ preventScroll: true });
  });
}

function LifecycleRows({ owner, remote }: { owner: RemoteOwner; remote: ProjectRemote }) {
  const target = { ...owner, remoteId: remote.id };
  return (
    <>
      <div id={"webhook-" + remote.id} tabIndex={-1}>
        <RemoteWebhook target={target} />
      </div>
      <div id={"forge-" + remote.id} tabIndex={-1}>
        <RemoteForge target={target} />
      </div>
    </>
  );
}

function ManageRemoteSubview({
  focus,
  owner,
  remoteId,
  onOpenIntegrations,
  onClose,
}: {
  focus?: "webhook" | "forge";
  owner: RemoteOwner;
  remoteId: string;
  onOpenIntegrations?: (integrationId?: string) => void;
  onClose: () => void;
}) {
  const remotes = useProjectRemotes(owner);
  const remote = remotes.attached.find((row) => row.id === remoteId);
  useEffect(() => {
    focusSection(remoteId, focus);
  }, [remoteId, focus]);
  useCloseWhenDetached(remotes.view, remote, onClose);
  if (!remotes.view || !remote) return <SettingsLoading />;
  return (
    <div className="settings-col flex flex-col" data-testid="project-remote-manage">
      <SettingsRow label="Repository URL" className={STACK_NARROW}>
        <span className="min-w-0 break-all text-14 text-t2">{remote.repoUrl}</span>
      </SettingsRow>
      <RemoteBranchRow
        owner={owner}
        remote={remote}
        version={remotes.view.version}
        editable
        description="New tasks on this remote start from it."
      />
      <RemoteIdentity key={remote.id} remote={remote} owner={owner} />
      <RemoteConnectionRow
        key={remote.id + "-connection"}
        owner={owner}
        remote={remote}
        onOpenIntegration={onOpenIntegrations}
      />
      <LifecycleRows key={remote.id + "-actions"} owner={owner} remote={remote} />
    </div>
  );
}

function RemoteBranchRow(props: {
  owner: RemoteOwner;
  remote: ProjectRemote;
  version: string;
  editable: boolean;
  description?: string;
}) {
  if (props.editable) return <RemoteBranchEditor {...props} />;
  return (
    <SettingsRow label="Default branch" description={props.description}>
      <span className="text-14 text-t2" data-testid="project-remote-branch">
        {props.remote.defaultBranch}
      </span>
    </SettingsRow>
  );
}

/**
 * The default branch, saved against the settings version its draft was first
 * typed under, however focus moved since. If the settings changed before the save, nothing is sent and the
 * field returns to the current value.
 */
function RemoteBranchEditor({
  owner,
  remote,
  version,
  description,
}: {
  owner: RemoteOwner;
  remote: ProjectRemote;
  version: string;
  description?: string;
}) {
  const utils = trpc.useUtils();
  const actions = useFormActions();
  /** The settings version the current draft was typed against, for its whole life. */
  const drafted = useRef<string | null>(null);
  const submitted = useRef<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const id = `project-remote-branch-${remote.id}`;
  const onDraftChange = useCallback(
    (drafting: boolean) => {
      if (!drafting) drafted.current = null;
      else drafted.current ??= version;
    },
    [version],
  );

  async function save(value: string): Promise<void> {
    const target = {
      ...owner,
      version: submitted.current ?? version,
      remoteId: remote.id,
      defaultBranch: value,
    };
    requireCurrentAction(actions.alive);
    const result = await updateRemoteBranch(utils, target);
    if (result.kind === "done") return;
    const now = utils.projectRemotes.get.getData(owner);
    if (
      result.kind === "uncertain" &&
      now?.remotes.find((row) => row.id === remote.id)?.defaultBranch === value
    )
      return;
    throw new Error(result.kind === "refused" ? result.message : UNCONFIRMED_REMOTE_CHANGE);
  }

  return (
    <SettingsRow label="Default branch" htmlFor={id} description={description}>
      <div
        className="min-w-0"
        // Bubble phase, batched with the field's own change. A capture-phase update
        // re-renders the field between React's two passes and drops the keystroke.
        onInput={() => {
          setNotice(null);
        }}
      >
        <InlineEdit
          id={id}
          value={remote.defaultBranch}
          placeholder="main"
          ariaLabel="Default branch"
          data-testid="project-remote-branch-input"
          error={notice}
          validate={(raw) => (raw.trim() ? null : "Enter a default branch.")}
          onDraftChange={onDraftChange}
          requestSave={(_value, decide) => {
            // A draft typed against an older version never saves over a newer one.
            if (drafted.current !== version) {
              setNotice(SETTINGS_CHANGED_MESSAGE);
              decide(false);
              return;
            }
            submitted.current = version;
            decide(true);
          }}
          save={save}
          // Settlement already refetched the remotes view.
          confirm={() => Promise.resolve()}
        />
      </div>
    </SettingsRow>
  );
}

/** Where the removal check of one dialog session stands. */
interface RemovalAnswer {
  status: "answered";
  session: number;
  version: string;
  blockers: string[];
  retirement: Retirement;
}
type RemovalCheck =
  | { status: "checking"; review?: RemovalAnswer }
  | RemovalAnswer
  | { status: "failed"; message: string; review?: RemovalAnswer };

function retainedReview(check: RemovalCheck) {
  const prior = check.status === "answered" ? check : check.review;
  return prior;
}

function refreshingRemoval(check: RemovalCheck): RemovalCheck {
  return { status: "checking", review: retainedReview(check) };
}

function RetirementStatus({ status }: { status: NonNullable<Retirement> }) {
  if (status.kind === "settled") return <p>Hook cleanup complete.</p>;
  if (status.canFinish)
    return <p>You can finish removal now. A webhook may remain on the provider.</p>;
  return (
    <p>
      Hook cleanup pending.{" "}
      {status.notBefore
        ? `Check again after ${status.notBefore.toLocaleString()}.`
        : "Check again before finishing removal."}
    </p>
  );
}

const REMOVAL_CHECK_FAILED = "Couldn't check whether this remote can be removed.";

/**
 * Removal, confirmed against a preflight this dialog runs itself. Each opening
 * is a session: it checks the version it opened on, and only a clean answer
 * of the current session enables Remove. Recovery is one fresh read of the
 * remotes followed by at most one preflight for the version it shows; it runs
 * once by itself after a refused removal or a stale preflight, otherwise on
 * Check again. Nothing here sends Remove twice.
 */
function RemoveRemoteDialog({
  owner,
  remote,
  view,
  last,
  open,
  onClose,
}: {
  owner: RemoteOwner;
  remote: ProjectRemote;
  view: ProjectRemotesView;
  last: boolean;
  open: boolean;
  onClose?: () => void;
}) {
  const retiring = remote.state === "retiring";
  const queryClient = useQueryClient();
  const utils = trpc.useUtils();
  const readView = useRemotesRead(owner);
  const session = useRef(0);
  const [check, setCheck] = useState<RemovalCheck>({ status: "checking" });
  /** A refused removal's reason, shown until the next answer. */
  const [refusal, setRefusal] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  /** A removal is being prepared or sent: a second press sends nothing. */
  const removing = useRef(false);
  const live = (id: number) => session.current === id;
  const refreshAfterRemoval = useRef(false);
  const answer = check.status === "answered" ? check : check.review;
  const status = answer?.retirement;
  const clean =
    check.status === "answered" && check.blockers.length === 0 && (!retiring || status != null);
  const blockers = check.status === "answered" ? check.blockers : refusal ? [refusal] : [];

  /** Ends the session; the next opening starts from a fresh check. */
  function close(): void {
    session.current += 1;
    onClose?.();
  }

  /**
   * One preflight at `version`, from a "checking" state. A stale answer starts
   * the session's one recovery when allowed.
   */
  async function preflight(id: number, version: string, recoverIfStale: boolean): Promise<void> {
    try {
      const answer = await utils.client.projectRemotes.removalPreflight.query({
        ...owner,
        version,
        remoteId: remote.id,
      });
      if (!live(id)) return;
      setRefusal(null);
      setCheck({
        status: "answered",
        session: id,
        version,
        blockers: answer.blockers,
        retirement: answer.retirement,
      });
    } catch (error) {
      if (!live(id)) return;
      if (recoverIfStale && trpcErrorCode(error) === "CONFLICT") {
        await recover(id);
        return;
      }
      setCheck((prior) => ({
        review: retainedReview(prior),
        status: "failed",
        message: errorText(error, REMOVAL_CHECK_FAILED),
      }));
    }
  }

  /** A fresh read of the remotes, then one preflight for the version it shows. */
  async function recover(id: number): Promise<void> {
    setCheck(refreshingRemoval);
    let fresh: ProjectRemotesView;
    try {
      fresh = await readView();
    } catch (error) {
      if (!live(id)) return;
      setCheck((prior) => ({
        review: retainedReview(prior),
        status: "failed",
        message: errorText(error, REMOVAL_CHECK_FAILED),
      }));
      return;
    }
    if (!live(id)) return;
    // A retiring row owns the next preflight, including after reload. Never
    // transfer this session to a replacement with the same name.
    if (!fresh.remotes.some((row) => row.id === remote.id && row.state === remote.state)) {
      close();
      return;
    }
    if (retiring) setNotice(null);
    await preflight(id, fresh.version, false);
  }

  const begin = useEffectEvent(() => {
    session.current += 1;
    void preflight(session.current, view.version, true);
  });
  useEffect(() => {
    if (!open) return;
    begin();
    // However the dialog closes, its answers stay with that session.
    return () => {
      session.current += 1;
      setCheck({ status: "checking" });
      setRefusal(null);
      setNotice(null);
    };
  }, [open]);

  const refreshDrain = useEffectEvent(async () => {
    if (removing.current) {
      refreshAfterRemoval.current = true;
      return;
    }
    const id = ++session.current;
    setCheck(refreshingRemoval);
    await preflight(id, view.version, true);
  });
  useEffect(() => {
    if (!open || !retiring) return;
    return watchRetirement(queryClient, owner.projectId, () => refreshDrain());
  }, [open, retiring, queryClient, owner.projectId]);

  async function confirmRemove(): Promise<void> {
    if (!clean || !live(check.session) || removing.current) return;
    removing.current = true;
    const id = session.current;
    const target = { ...owner, version: check.version, remoteId: remote.id };
    // A refusal that says the settings or the blockers moved is recovered from here.
    const recovers = (result: RemoteWriteResult) =>
      live(id) &&
      (result.kind === "uncertain" ||
        (result.kind === "done" &&
          (retiring || (!!result.retirement && result.retirement.kind !== "settled"))) ||
        (result.kind === "refused" &&
          (result.code === "CONFLICT" || result.code === "PRECONDITION_FAILED")));
    setPending(true);
    setNotice(null);
    try {
      requireCurrentAction(() => live(id));
      const result = await removeRemote(utils, target, recovers);
      if (!live(id)) return;
      if (result.kind === "done") {
        if (
          result.retirement?.kind === "settled" &&
          "orphan" in result.retirement &&
          result.retirement.orphan
        )
          toast.warning("Repository removed. A webhook may still exist at the provider.");
        if (recovers(result)) {
          setNotice(retiring ? null : "Removal is pending. Check again before retrying.");
          await recover(id);
        } else close();
        return;
      }
      if (result.kind === "refused") {
        if (result.code === "PRECONDITION_FAILED") setRefusal(result.message);
        else setNotice(result.message);
        if (recovers(result)) await recover(id);
        return;
      }
      setNotice("Couldn't confirm removal. Check the current settings before trying again.");
      await recover(id);
    } catch (error) {
      if (!(error instanceof SupersededActionError)) throw error;
    } finally {
      removing.current = false;
      setPending(false);
      if (refreshAfterRemoval.current && live(id)) {
        refreshAfterRemoval.current = false;
        setCheck(refreshingRemoval);
        await preflight(++session.current, view.version, true);
      }
    }
  }

  function onSubmit(event: SyntheticEvent): void {
    event.preventDefault();
    void confirmRemove();
  }

  if (retiring)
    return (
      <div
        className="flex min-w-0 flex-col gap-2 text-13 text-t2"
        data-testid="project-remote-retirement"
      >
        {check.status === "checking" ? <span>Checking hook cleanup…</span> : null}
        {status ? <RetirementStatus status={status} /> : null}
        {blockers.map((blocker) => (
          <p role="alert" key={blocker}>
            {blocker}
          </p>
        ))}
        {check.status === "failed" ? <p role="alert">{check.message}</p> : null}
        {notice ? <p role="alert">{notice}</p> : null}
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            className="btn btn-ghost"
            disabled={pending || check.status === "checking"}
            onClick={() => {
              void recover(++session.current);
            }}
          >
            Check again
          </button>
          {clean ? (
            <button
              type="button"
              className="btn btn-danger"
              disabled={pending}
              onClick={() => {
                void confirmRemove();
              }}
            >
              {status?.kind === "settled" || status?.canFinish
                ? "Finish removal"
                : "Continue removal"}
            </button>
          ) : null}
        </div>
      </div>
    );

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) close();
      }}
    >
      <SettingsDialogContent className="sm:max-w-md" data-testid="project-remote-remove-dialog">
        <DialogHeader>
          <DialogTitle>Remove {remote.name}?</DialogTitle>
        </DialogHeader>
        <form className="flex flex-col gap-4" onSubmit={onSubmit}>
          {last ? (
            <p className="text-13 text-t2">
              It is this project&apos;s only repository. The project returns to no Git: new tasks
              work in a scratch workspace. {TASK_HISTORY_KEPT}
            </p>
          ) : remote.state === "quarantined" ? (
            <p className="text-13 text-t2">
              The name {remote.name} and {shortRepositoryUrl(remote.repoUrl)} become available
              again. {TASK_HISTORY_KEPT}
            </p>
          ) : (
            <p className="text-13 text-t2">
              New work stops using {shortRepositoryUrl(remote.repoUrl)}. {TASK_HISTORY_KEPT}
            </p>
          )}
          {blockers.length > 0 ? (
            <SettingsAttentionCallout data-testid="project-remote-remove-blockers">
              {blockers.map((blocker) => (
                <span key={blocker} className="block">
                  {blocker}
                </span>
              ))}
            </SettingsAttentionCallout>
          ) : null}
          {check.status === "failed" ? (
            <p role="alert" className="text-13 text-[var(--tone-error)]">
              {check.message}
            </p>
          ) : null}
          {notice ? (
            <p
              role="alert"
              className="text-13 text-[var(--tone-error)]"
              data-testid="project-remote-remove-notice"
            >
              {notice}
            </p>
          ) : null}

          <DialogFooter className="sm:justify-between">
            {blockers.length > 0 || check.status === "failed" ? (
              <button
                type="button"
                className="btn btn-ghost"
                data-testid="project-remote-remove-recheck"
                disabled={check.status === "checking" || pending}
                onClick={() => {
                  void recover(session.current);
                }}
              >
                <PendingIcon pending={check.status === "checking"} icon={RefreshCw} />
                Check again
              </button>
            ) : (
              <span />
            )}
            <span className="flex flex-wrap justify-end gap-2">
              <button type="button" className="btn btn-ghost" onClick={close}>
                Cancel
              </button>
              <button
                type="submit"
                className="btn btn-danger"
                data-testid="project-remote-remove-submit"
                disabled={!clean || pending}
              >
                <PendingIcon pending={pending} icon={Trash2} />
                Remove
              </button>
            </span>
          </DialogFooter>
        </form>
      </SettingsDialogContent>
    </Dialog>
  );
}

/**
 * Attach a first repository or add another remote: verify the exact URL, then
 * add it with the verified preview against the live settings version.
 */
function RemoteAddForm({
  owner,
  mode,
  onOpenIntegrations,
  onDone,
}: {
  owner: RemoteOwner;
  mode: "attach" | "add";
  onOpenIntegrations?: (integrationId?: string) => void;
  onDone: () => void;
}) {
  const utils = trpc.useUtils();
  const readView = useRemotesRead(owner);
  const remotes = useProjectRemotes(owner);
  const actions = useFormActions();
  const verification = useRemoteVerification(owner.accountId);
  const [name, setName] = useState("");
  const [repoUrl, setRepoUrl] = useState("");
  const [fieldErrors, setFieldErrors] = useState<{ name?: string; repoUrl?: string }>({});
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  /**
   * An add whose outcome is unknown: the remote it would have created and the
   * draft that sent it, so only that unchanged draft is closed by a match.
   */
  const [pinned, setPinned] = useState<{
    name: string;
    key: string;
    draft: { name: string; repoUrl: string };
  } | null>(null);
  /** The read that settles an unknown add: pending, or failed until its Retry succeeds. */
  const [reconciling, setReconciling] = useState<"pending" | "failed" | null>(null);
  /** The view that read answered, once the settings shown are that view. */
  const [confirmed, setConfirmed] = useState<ProjectRemotesView | null>(null);
  const runtime = trpc.runtime.repositoryStatus.useQuery(
    { accountId: owner.accountId },
    { refetchInterval: (query) => (query.state.data?.connected ? false : 5_000) },
  );
  const trimmed = repoUrl.trim();
  const strict = trimmed ? strictRepositoryUrl(trimmed) : null;
  const typed = useDebouncedValue(trimmed, 400);
  // A credential is refused at once; any other shape once typing stops.
  const strictError =
    strict?.error && (strict.error === CREDENTIAL_URL_MESSAGE || typed === trimmed)
      ? strict.error
      : null;
  const coverage = useRepositoryCoverage({
    accountId: owner.accountId,
    projectId: owner.projectId,
    repoUrl: strict?.url ?? "",
    deniedAt: verification.deniedAt,
  });
  const coverageReady = !!strict?.url && coverage.ready && coverage.settledFor === strict.url;
  const rows = remotes.view?.remotes ?? [];
  const nameNeeded = mode === "add" || rows.length > 0;
  // Add places a remote beside an attached one; with none left it would be a first attach.
  const noRemoteBeside = mode === "add" && !!remotes.view && remotes.attached.length === 0;
  const nameError = name.trim() ? remoteNameError(name, rows) : null;
  const duplicateRepository = strict?.key ? remoteRepositoryError(strict.key, rows) : null;
  // Only the read that settles the add decides, and only while the settings
  // shown are what it answered. Both keys must match: a remote of that name
  // for another repository, or this repository under another name, is
  // someone else's change.
  const settled =
    pinned !== null &&
    confirmed !== null &&
    reconciling === null &&
    remotes.view?.version === confirmed.version &&
    name === pinned.draft.name &&
    repoUrl === pinned.draft.repoUrl &&
    confirmed.remotes.some(
      (row) =>
        row.state === "attached" &&
        row.name === pinned.name &&
        repositoryKey(row.repoUrl) === pinned.key,
    );

  /** Reads the remotes from the server after an add whose outcome is unknown. */
  async function reconcile(): Promise<void> {
    setReconciling("pending");
    setConfirmed(null);
    let view: ProjectRemotesView;
    try {
      view = await readView();
    } catch {
      setReconciling("failed");
      return;
    }
    // The next Add is checked against the settings shown and sent with their
    // version: until they are this answer, the form stays read-only.
    if (utils.projectRemotes.get.getData(owner)?.version !== view.version) {
      setReconciling("failed");
      return;
    }
    setConfirmed(view);
    setReconciling(null);
  }
  useEffect(() => {
    if (settled) onDone();
  }, [settled, onDone]);

  async function submit(): Promise<void> {
    if (pending || reconciling || settled || !remotes.view || noRemoteBeside) return;
    setNotice(null);
    verification.clear();
    const url = strict?.url;
    const key = strict?.key;
    const errors = {
      name: nameNeeded ? (remoteNameError(name, rows) ?? undefined) : undefined,
      repoUrl: !trimmed
        ? "Repository URL is required."
        : (strict?.error ??
          duplicateRepository ??
          (coverageReady ? undefined : coverageProblemText(coverage.problems))),
    };
    setFieldErrors(errors);
    if (errors.name || errors.repoUrl || !url || !key) return;
    if (runtime.data?.connected === false) {
      verification.setFailure({ kind: "runtime" });
      return;
    }
    setPending(true);
    const current = actions.begin();
    const draft = { name, repoUrl };
    try {
      requireCurrentAction(current);
      let preview;
      try {
        preview = await utils.client.projectRemotes.probe.mutate({ ...owner, repoUrl: url });
      } catch (error) {
        if (trpcErrorCode(error) === "CONFLICT") void refreshRemoteReads(utils, owner);
        if (!verification.refuse(error, { repoUrl: url, projectId: owner.projectId }))
          verification.setFailure({ kind: "message", message: UNVERIFIED_REPOSITORY_MESSAGE });
        return;
      }
      requireCurrentAction(current);
      // The settings may have moved while the repository was verified.
      const live = cachedView(utils, owner, remotes.view);
      if (mode === "add" && !live.remotes.some((row) => row.state === "attached")) {
        setNotice(NO_REMOTE_TO_ADD_BESIDE);
        return;
      }
      const liveName =
        nameNeeded || live.remotes.length > 0 ? remoteNameError(name, live.remotes) : null;
      const liveRepository = remoteRepositoryError(key, live.remotes);
      if (liveName || liveRepository) {
        setFieldErrors({ name: liveName ?? undefined, repoUrl: liveRepository ?? undefined });
        return;
      }
      const normalized = normalizeRemoteName(name);
      const named = nameNeeded || live.remotes.length > 0;
      const result = await addRemote(
        utils,
        {
          ...owner,
          version: live.version,
          preview,
          ...(named ? { name: normalized } : {}),
        },
        // An open form settles an unknown outcome with its own read.
        (outcome) => outcome.kind === "uncertain" && current(),
      );
      // Settlement ran; what follows belongs to the form that sent it.
      if (!current()) return;
      if (result.kind === "done") {
        toast.success(mode === "attach" ? "Repository attached" : "Remote added");
        onDone();
        return;
      }
      if (result.kind === "refused") {
        verification.refuse(result.error, { repoUrl: url, projectId: owner.projectId });
        return;
      }
      setPinned({ name: named ? normalized : FIRST_REMOTE_NAME, key, draft });
      setNotice(UNCONFIRMED_REMOTE_CHANGE);
      await reconcile();
    } catch (error) {
      if (!(error instanceof SupersededActionError)) throw error;
    } finally {
      setPending(false);
    }
  }

  function cancel(): void {
    actions.abandon();
    onDone();
  }

  if (!remotes.view) return <SettingsLoading />;
  return (
    <form
      className="settings-col flex flex-col"
      data-testid="project-remote-form"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      {nameNeeded ? (
        <SettingsRow label="Remote name" htmlFor="project-remote-name">
          <InlineEdit
            id="project-remote-name"
            className="sm:w-80"
            value={name}
            onChange={(next) => {
              setName(next);
              setFieldErrors((current) => ({ ...current, name: undefined }));
            }}
            disabled={pending}
            placeholder="upstream"
            ariaLabel="Remote name"
            error={fieldErrors.name ?? nameError}
            data-testid="project-remote-name"
          />
        </SettingsRow>
      ) : null}
      <RepoUrlRow
        id="project-remote-url-input"
        testId="project-remote-url-input"
        value={repoUrl}
        onChange={(next) => {
          setRepoUrl(next);
          setFieldErrors((current) => ({ ...current, repoUrl: undefined }));
          verification.clear();
        }}
        disabled={pending}
        error={fieldErrors.repoUrl ?? strictError ?? duplicateRepository}
        status={
          strictError || duplicateRepository ? undefined : (
            <RepositoryCoverageStatus
              coverage={coverage}
              onOpenIntegrations={
                onOpenIntegrations
                  ? () => {
                      onOpenIntegrations();
                    }
                  : undefined
              }
              testId="project-remote-coverage"
            />
          )
        }
      />
      {verification.failure ? (
        <RemoteFormFailureNotice
          failure={verification.failure}
          onOpenIntegrations={
            onOpenIntegrations
              ? () => {
                  onOpenIntegrations();
                }
              : undefined
          }
          testId="project-remote-verification-error"
        />
      ) : null}
      {noRemoteBeside ? (
        <SettingsAttentionCallout className="mt-4" data-testid="project-remote-add-context">
          {NO_REMOTE_TO_ADD_BESIDE}
        </SettingsAttentionCallout>
      ) : null}
      {notice && !(noRemoteBeside && notice === NO_REMOTE_TO_ADD_BESIDE) ? (
        <p
          role="alert"
          className="mt-4 text-13 text-[var(--tone-error)]"
          data-testid="project-remote-unconfirmed"
        >
          {notice}
        </p>
      ) : null}
      {reconciling === "failed" ? (
        <div className="mt-4">
          <ReconcileRetry
            onRetry={() => {
              void reconcile();
            }}
            testId="project-remote-reconcile-failed"
          />
        </div>
      ) : null}

      <SettingsFormActions
        submitLabel={mode === "attach" ? "Attach" : "Add"}
        onCancel={cancel}
        pending={pending || reconciling === "pending"}
        disabled={
          !coverageReady ||
          !!duplicateRepository ||
          !!nameError ||
          noRemoteBeside ||
          reconciling !== null ||
          settled
        }
        submitTestId="project-remote-submit"
      />
    </form>
  );
}
