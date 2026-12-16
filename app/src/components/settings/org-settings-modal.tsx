"use client";
import { accountLandingUrl } from "@/lib/account-landing-url";
import { useTenantHost } from "@/contexts/tenant-host";
import { PendingIcon } from "@/components/ui/pending-icon";
import { Trash2 } from "lucide-react";

import { getQueryKey } from "@trpc/react-query";
import { useSettingSource } from "@/hooks/use-setting-source";
import { useAsyncControl } from "@/hooks/use-async-control";
import { useEditorSubmission } from "@/hooks/use-editor-submission";

import { Copy, FolderGit2, Plug, Server, Settings as SettingsIcon, Users } from "lucide-react";
import { useMemo, useState } from "react";
import { toast } from "sonner";

import { KbsSettingsPanel } from "./kbs-settings-panel";
import { trpc } from "@/components/providers";
import {
  SettingsModalPanel,
  SettingsModalShell,
  openOwnSubview,
  useSettingsSubview,
  type SettingsModalTab,
} from "@/components/settings/settings-modal-shell";
import { ProjectCreateForm } from "@/components/project-create-form";
import { useMissingProcedureRecheck, useRemoteSurfaces } from "@/hooks/use-remote-surfaces";
import { UncCloudAction, UncSignInButton } from "@/components/unc-cloud/unc-sign-in-button";
import { CloudRuntimeStub } from "@/components/unc-cloud/cloud-runtime-stub";
import { RuntimesSettingsTable } from "@/components/runtimes-settings-table";
import { AccountIntegrationsSettings } from "@/components/settings/account-integrations-settings";
import type { HardDeletionBlockedReason, HardDeletionConsent } from "@/server/engine/hard-deletion";
import {
  AbandonedHooksNotice,
  hardDeletionBlockedCopy,
  hardDeletionForceFor,
  hardDeletionForceLabel,
  HardDeletionStatusLabel,
} from "@/components/settings/hard-deletion-status";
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
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty";
import { InlineEdit } from "@/components/ui/inline-edit";
import { ImagePickerControl } from "@/components/image-picker-control";
import { OrgLogo } from "@/components/org-logo";
import { uploadImage } from "@/lib/image-upload";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  DialogField,
  SettingsAddButton,
  SettingsFormActions,
  SettingsLoading,
  SettingsRow,
  SettingsSection,
  SettingsTable,
  rowActivation,
} from "@/components/ui/settings";
import { useSettingsModal } from "@/contexts/settings-modal";
import { TableCell, TableRow } from "@/components/ui/table";
import { accountSlugFieldSchema } from "@/lib/slug-regex";
import { normalizeAccountSlug } from "@/lib/account-slug";
import { inviteeLabel } from "@/lib/invitee-label";

const ORG_TABS: readonly SettingsModalTab[] = [
  { value: "projects", label: "Projects", icon: <FolderGit2 /> },
  { value: "members", label: "Members", icon: <Users /> },
  { value: "integrations", label: "Integrations", icon: <Plug /> },
  { value: "runtimes", label: "Runtimes", icon: <Server /> },
  { value: "settings", label: "Settings", icon: <SettingsIcon /> },
];

function resolveTab(tab: string): string {
  return ORG_TABS.some((t) => t.value === tab) ? tab : "projects";
}

export function OrgSettingsModal({
  accountSlug,
  tab,
  onTabChange,
  open,
  onOpenChange,
}: {
  accountSlug: string;
  tab: string;
  onTabChange: (tab: string) => void;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  // Keyed by slug (the sidebar has it), and held in local state so a rename can
  // repoint the query without a route change — settings no longer live at a URL.
  const [slug, setSlug] = useState(accountSlug);
  const { data, isLoading, error } = trpc.account.getBySlug.useQuery({ slug });

  const title = slug;

  return (
    <SettingsModalShell
      open={open}
      onOpenChange={onOpenChange}
      title={title}
      tabs={ORG_TABS}
      tab={resolveTab(tab)}
      onTabChange={onTabChange}
    >
      {isLoading || (!data && !error) ? (
        // A panel's own padding, so the rows land where these stand.
        <div className="min-h-0 flex-1 p-4 sm:p-6">
          <SettingsLoading />
        </div>
      ) : error ? (
        <div className="flex min-h-0 flex-1 flex-col p-6">
          <Empty className="border border-dashed">
            <EmptyHeader>
              <EmptyTitle>
                {error.data?.code === "FORBIDDEN" ? "Access denied" : "Organization not found"}
              </EmptyTitle>
              <EmptyDescription>
                {error.data?.code === "FORBIDDEN"
                  ? "You are not a member of this organization."
                  : `No organization with slug "${slug}" exists.`}
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        </div>
      ) : (
        <>
          <SettingsModalPanel value="projects">
            <ProjectsTab accountId={data.id} accountSlug={data.slug} myRole={data.myRole} />
          </SettingsModalPanel>

          <SettingsModalPanel value="members" className="flex flex-col gap-8">
            <MembersTab accountId={data.id} myRole={data.myRole} myUserId={data.myUserId} />
            <InvitationsTab accountId={data.id} accountSlug={data.slug} myRole={data.myRole} />
          </SettingsModalPanel>

          <SettingsModalPanel value="integrations">
            <AccountIntegrationsSettings
              accountId={data.id}
              accountSlug={data.slug}
              myRole={data.myRole}
            />
          </SettingsModalPanel>

          <SettingsModalPanel value="runtimes">
            <RuntimesTab accountId={data.id} accountSlug={data.slug} myRole={data.myRole} />
          </SettingsModalPanel>

          <SettingsModalPanel value="settings" className="settings-col flex flex-col gap-8">
            <KbsSettingsPanel
              accountId={data.id}
              canManage={data.myRole === "owner" || data.myRole === "admin"}
            />
            <SettingsTab
              data={data}
              onRenamed={(next) => {
                setSlug(next);
              }}
              onDeleted={() => {
                onOpenChange(false);
              }}
            />
          </SettingsModalPanel>
        </>
      )}
    </SettingsModalShell>
  );
}

interface OrgData {
  id: string;
  slug: string;
  logo: string | null;
  myRole: string;
  myUserId: string;
}

function formatDate(date: Date): string {
  return date.toLocaleDateString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
}

const PROJECT_COLUMNS = [
  { key: "slug", label: "Slug" },
  { key: "repo", label: "Repository" },
  { key: "branch", label: "Default branch" },
  { key: "actions", label: "Actions", align: "end" as const },
];

interface SlackTeardownPreview {
  hasSlackBindings: boolean;
  willRevokeAllTokens: boolean;
}

function accountSlackTeardownClause(
  preview: SlackTeardownPreview | undefined,
  isLoading: boolean,
): string {
  if (isLoading) return "Checking whether its Slack app's access token can be revoked…";
  if (!preview?.hasSlackBindings) return "";
  return preview.willRevokeAllTokens
    ? "Any connected Slack app's access token will be revoked so it can no longer act — the app itself stays installed in each workspace with its Request URL pointing at nothing, and an admin must remove it there."
    : "One or more Slack app access tokens will stay live — another project still uses the same Slack app — so revoke them yourself or remove the apps from each workspace if you want to fully cut them off.";
}

function projectSlackTeardownClause(
  preview: { hasSlackBindings: boolean; keepsAccountIntegrationsConnected: boolean } | undefined,
  isLoading: boolean,
): string {
  if (isLoading) return "Checking this project's Slack connections…";
  if (!preview?.hasSlackBindings || !preview.keepsAccountIntegrationsConnected) return "";
  return "This project's Slack bindings are removed, but the organization's Slack installation stays connected, even if this is its only project. Removing the Slack app is a separate action.";
}

interface DeleteTarget {
  id: string;
  slug: string;
  blocked: HardDeletionBlockedReason | null;
  consent: HardDeletionConsent | null;
}

type ProjectRepository =
  | { state: "unresolved" }
  | { state: "none" }
  | { state: "resolved"; repoUrl: string; defaultBranch: string; more: number };

/**
 * Where each project's code lives, for the Projects table. Scalar columns on
 * the legacy contract; the default remote on the project remotes contract.
 * Until the contract and its list resolve, a project's repository is unknown,
 * which is not the same as having none.
 */
function useProjectRepositories(accountId: string) {
  const { surfaces } = useRemoteSurfaces();
  const remotes = trpc.projectRemotes.list.useQuery(
    { accountId },
    {
      enabled: surfaces?.remotes === true,
      staleTime: 0,
      refetchOnMount: true,
      refetchOnWindowFocus: true,
      // A missing procedure stays missing: the served contract is re-read at once instead.
      retry: false,
    },
  );
  useMissingProcedureRecheck(remotes.error);
  const byProject = useMemo(
    () => new Map((remotes.data ?? []).map((view) => [view.projectId, view])),
    [remotes.data],
  );
  return (row: {
    id: string;
    repoUrl: string | null;
    defaultBranch: string | null;
  }): ProjectRepository => {
    if (surfaces === undefined) return { state: "unresolved" };
    if (!surfaces.remotes)
      return row.repoUrl
        ? {
            state: "resolved",
            repoUrl: row.repoUrl,
            defaultBranch: row.defaultBranch ?? "",
            more: 0,
          }
        : { state: "none" };
    const view = remotes.isSuccess ? byProject.get(row.id) : undefined;
    if (!view) return { state: "unresolved" };
    const attached = view.remotes.filter((remote) => remote.state === "attached");
    const main = attached.find((remote) => remote.isDefault);
    return main
      ? {
          state: "resolved",
          repoUrl: main.repoUrl,
          defaultBranch: main.defaultBranch,
          more: attached.length - 1,
        }
      : { state: "none" };
  };
}

function ProjectRepositoryCells({ repository }: { repository: ProjectRepository }) {
  if (repository.state !== "resolved") {
    const text = repository.state === "none" ? "—" : "…";
    const tone = repository.state === "none" ? "text-[var(--t1)]" : "text-t3";
    return (
      <>
        <TableCell className={`w-full max-w-0 truncate ${tone}`}>{text}</TableCell>
        <TableCell className={`mono ${tone}`}>{text}</TableCell>
      </>
    );
  }
  return (
    <>
      <TableCell className="w-full max-w-0 truncate text-[var(--t1)]" title={repository.repoUrl}>
        {repository.repoUrl}
        {repository.more > 0 ? (
          <span className="ml-1.5 text-t3">+{String(repository.more)}</span>
        ) : null}
      </TableCell>
      <TableCell className="mono text-[var(--t1)]">{repository.defaultBranch || "—"}</TableCell>
    </>
  );
}

function ProjectsTab({
  accountId,
  accountSlug,
  myRole,
}: {
  accountId: string;
  accountSlug: string;
  myRole: string;
}) {
  const utils = trpc.useUtils();
  const subview = useSettingsSubview();
  const { openProjectSettings, openOrgSettings } = useSettingsModal();
  const { data: rows, isLoading, error } = trpc.project.listForAccount.useQuery({ accountId });
  const repositories = useProjectRepositories(accountId);
  const { data: deletionOutcomes } = trpc.project.listDeletionOutcomes.useQuery({ accountId });
  const [deleteTarget, setDeleteTarget] = useState<DeleteTarget | null>(null);
  const [requestedAbandonCanvases, setForceAbandonCanvases] = useState(false);
  const [requestedAbandonSlackTokens, setForceAbandonSlackTokens] = useState(false);
  const isOwner = myRole === "owner";
  const canDelete = isOwner || myRole === "admin";
  const forceAbandonCanvases = isOwner && requestedAbandonCanvases;
  const forceAbandonSlackTokens = isOwner && requestedAbandonSlackTokens;
  const teardownPreview = trpc.project.previewSlackTeardown.useQuery(
    { accountId, id: deleteTarget?.id ?? "" },
    { enabled: canDelete && deleteTarget != null },
  );

  function openDelete(target: DeleteTarget): void {
    // Resubmitting a Slack-blocked deletion asks the owner for the consent it
    // needs, on top of every consent the request already carries.
    const force = isOwner
      ? hardDeletionForceFor(target.blocked, target.consent)
      : hardDeletionForceFor(null);
    setForceAbandonCanvases(force.canvases);
    setForceAbandonSlackTokens(force.tokens);
    setDeleteTarget(target);
  }

  const deleteMut = trpc.project.deleteForAccount.useMutation({
    onSuccess: async (result) => {
      await Promise.all([
        utils.project.listForAccount.invalidate({ accountId }),
        utils.project.list.invalidate(),
        utils.account.getBySlug.invalidate({ slug: accountSlug }),
      ]);
      if (result.status === "blocked") {
        if (deleteTarget)
          openDelete({
            ...deleteTarget,
            blocked: result.reason,
            consent: { canvases: forceAbandonCanvases, tokens: forceAbandonSlackTokens },
          });
        toast.error(
          isOwner
            ? hardDeletionBlockedCopy(result.reason)
            : `${hardDeletionBlockedCopy(result.reason)} — ask the organization owner`,
        );
        return;
      }
      toast.success(result.status === "deleting" ? "Project is being deleted" : "Project deleted");
      setDeleteTarget(null);
      setForceAbandonCanvases(false);
      setForceAbandonSlackTokens(false);
    },
    onError: (e) => {
      toast.error(e.message);
    },
  });

  const sortedRows = useMemo(() => {
    const list = rows ?? [];
    return [...list].sort((a, b) => a.slug.localeCompare(b.slug));
  }, [rows]);

  async function onProjectCreated(): Promise<void> {
    await Promise.all([
      utils.project.listForAccount.invalidate({ accountId }),
      utils.account.getBySlug.invalidate({ slug: accountSlug }),
    ]);
  }

  return (
    <SettingsSection
      title="Projects"
      description="Repositories tracked in this organization."
      action={
        <SettingsAddButton
          label="New project"
          data-testid="org-add-project"
          onClick={() => {
            if (!subview) return;
            openOwnSubview(subview, (dismiss) => ({
              title: "New project",
              content: (
                <ProjectCreateForm
                  accountId={accountId}
                  onOpenIntegrations={() => {
                    openOrgSettings(accountSlug, "integrations");
                  }}
                  onCancel={dismiss}
                  onCreated={() => {
                    void onProjectCreated();
                    dismiss();
                  }}
                />
              ),
            }));
          }}
        />
      }
    >
      {isLoading ? (
        <SettingsLoading />
      ) : error ? (
        <p className="text-13 text-[var(--tone-error)]">{error.message}</p>
      ) : sortedRows.length === 0 ? null : (
        <SettingsTable columns={PROJECT_COLUMNS} data-testid="org-projects-table">
          {sortedRows.map((row) => (
            <TableRow
              key={row.id}
              data-testid={`org-project-row-${row.id}`}
              className={row.deletion ? undefined : "cursor-pointer"}
              // The project's own settings are its edit view. One settings modal
              // is open at a time, so this replaces the organization's. A
              // project with an accepted deletion has no settings to open.
              {...(row.deletion
                ? {}
                : rowActivation(() => {
                    openProjectSettings(row.id);
                  }))}
            >
              <TableCell className="mono name">{row.slug}</TableCell>
              <ProjectRepositoryCells repository={repositories(row)} />
              <TableCell className="text-end">
                {row.deletion?.state === "deleting" ? (
                  <HardDeletionStatusLabel
                    deletion={row.deletion}
                    deletingTestId={`org-project-deleting-${row.id}`}
                    blockedTestId={`org-project-deletion-blocked-${row.id}`}
                  />
                ) : (
                  <span className="inline-flex items-center gap-2">
                    {row.deletion ? (
                      <HardDeletionStatusLabel
                        deletion={row.deletion}
                        deletingTestId={`org-project-deleting-${row.id}`}
                        blockedTestId={`org-project-deletion-blocked-${row.id}`}
                      />
                    ) : null}
                    {canDelete ? (
                      <button
                        type="button"
                        className="btn btn-danger"
                        data-testid={`org-project-delete-${row.id}`}
                        onClick={() => {
                          openDelete({
                            id: row.id,
                            slug: row.slug,
                            blocked: row.deletion?.state === "blocked" ? row.deletion.reason : null,
                            consent: row.deletion?.consent ?? null,
                          });
                        }}
                      >
                        Remove
                      </button>
                    ) : null}
                  </span>
                )}
              </TableCell>
            </TableRow>
          ))}
        </SettingsTable>
      )}
      <AbandonedHooksNotice
        outcomes={deletionOutcomes ?? []}
        testId="org-project-deletion-abandoned-hooks"
      />

      <AlertDialog
        open={canDelete && deleteTarget != null}
        onOpenChange={(o) => {
          if (!o) {
            setDeleteTarget(null);
            setForceAbandonCanvases(false);
            setForceAbandonSlackTokens(false);
          }
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove project?</AlertDialogTitle>
            {deleteTarget?.blocked ? (
              <p
                className="text-13 text-[var(--tone-error)]"
                data-testid="org-project-delete-blocked-reason"
              >
                {hardDeletionBlockedCopy(deleteTarget.blocked)}
                {!isOwner && deleteTarget.blocked !== "failed"
                  ? ". Only the organization owner can remove it anyway."
                  : null}
              </p>
            ) : null}
            <AlertDialogDescription>
              {deleteTarget
                ? forceAbandonCanvases && forceAbandonSlackTokens
                  ? `Slack can no longer remove one or more canvases for "${deleteTarget.slug}" and is not revoking its access token right now. Removing anyway permanently abandons the recorded canvas IDs in Slack and abandons the token instead of revoking it — it stays live, and anyone holding it can keep using it, until an admin revokes it manually or removes the app from the workspace. Its tasks, agents, Slack conversations, and memories are deleted. This action is audit-logged and cannot be undone.`
                  : forceAbandonCanvases
                    ? `Slack can no longer remove one or more canvases for "${deleteTarget.slug}". Removing anyway permanently abandons the recorded canvas IDs in Slack, and deletes its tasks, agents, Slack conversations, and memories. ${projectSlackTeardownClause(teardownPreview.data, teardownPreview.isLoading)} This action is audit-logged and cannot be undone.`
                    : forceAbandonSlackTokens
                      ? // A transient revoke failure (network/rate-limit) is the
                        // only way to reach this state — a shared-token skip
                        // succeeds silently instead of throwing
                        // (SlackTokenRevokeBlockedError), so this copy never
                        // needs a sharing check: by construction, getting here
                        // already means the token was NOT shared.
                        `Slack is not revoking the access token for "${deleteTarget.slug}" right now. Removing anyway abandons the token instead of revoking it — it stays live, and anyone holding it can keep using it, until an admin revokes it manually or removes the app from the workspace. This action is audit-logged and cannot be undone.`
                      : `"${deleteTarget.slug}" and all its tasks, agents, Slack conversations, and memories will be permanently deleted. ${projectSlackTeardownClause(teardownPreview.data, teardownPreview.isLoading)} This cannot be undone.`
                : null}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleteMut.isPending}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              data-testid="org-project-delete-confirm"
              disabled={
                !canDelete ||
                deleteMut.isPending ||
                deleteTarget == null ||
                teardownPreview.isLoading
              }
              onClick={(e) => {
                e.preventDefault();
                if (canDelete && deleteTarget) {
                  deleteMut.mutate({
                    accountId,
                    id: deleteTarget.id,
                    ...(forceAbandonCanvases ? { forceAbandonSlackCanvases: true as const } : {}),
                    ...(forceAbandonSlackTokens ? { forceAbandonSlackTokens: true as const } : {}),
                  });
                }
              }}
            >
              <PendingIcon pending={deleteMut.isPending} icon={Trash2} data-icon="inline-start" />
              {hardDeletionForceLabel(
                { canvases: forceAbandonCanvases, tokens: forceAbandonSlackTokens },
                "Remove",
              )}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </SettingsSection>
  );
}

type SettableRole = "admin" | "member";
const SETTABLE_ROLES: readonly SettableRole[] = ["admin", "member"];

function isSettableRole(v: string | null): v is SettableRole {
  return v != null && (SETTABLE_ROLES as readonly string[]).includes(v);
}

const MEMBER_COLUMNS = [
  { key: "member", label: "Member" },
  // Its own column, not a second line under the name: an email is how you
  // actually identify a person, and stacked it read as the name's caption.
  { key: "email", label: "Email" },
  { key: "role", label: "Role" },
  { key: "actions", label: "", align: "end" as const, className: "w-10" },
];

function MembersTab({
  accountId,
  myRole,
  myUserId,
}: {
  accountId: string;
  myRole: string;
  myUserId: string;
}) {
  const utils = trpc.useUtils();
  const isAdmin = myRole === "admin" || myRole === "owner";
  const { data: members, isLoading, error } = trpc.member.list.useQuery({ accountId });
  const [removeTargetId, setRemoveTargetId] = useState<string | null>(null);

  const removeTarget = useMemo(
    () => (members ?? []).find((m) => m.memberId === removeTargetId) ?? null,
    [members, removeTargetId],
  );

  const removeMut = trpc.member.remove.useMutation({
    onSuccess: async () => {
      await utils.member.list.invalidate({ accountId });
      await utils.account.getBySlug.invalidate();
      toast.success("Member removed");
      setRemoveTargetId(null);
    },
    onError: (e) => {
      toast.error(e.message);
    },
  });

  return (
    <SettingsSection
      title="Members"
      description={
        isAdmin
          ? "Members of this organization. Change roles or remove members."
          : "Members of this organization."
      }
    >
      {isLoading ? (
        <SettingsLoading />
      ) : error ? (
        <p className="text-13 text-[var(--tone-error)]">{error.message}</p>
      ) : !members || members.length === 0 ? null : (
        <SettingsTable columns={MEMBER_COLUMNS} data-testid="members-table">
          {members.map((m) => {
            const isOwner = m.role === "owner";
            const isSelf = m.userId === myUserId;
            const canChange = isAdmin && !isOwner;
            const canRemove = isAdmin && !isOwner && !isSelf;
            return (
              <TableRow key={m.memberId} data-testid={`member-row-${m.userId}`}>
                <TableCell className="name whitespace-nowrap">{m.name}</TableCell>
                <TableCell className="text-[var(--t1)]">{m.email}</TableCell>
                <TableCell>
                  {canChange ? (
                    <OrgMemberRole accountId={accountId} member={m} />
                  ) : (
                    // Plain text: every row has a role, so a pill on all of
                    // them marks nothing — and beside the editable rows' select
                    // it read as a third control state.
                    <span className="capitalize text-[var(--t3)]">{m.role}</span>
                  )}
                </TableCell>
                <TableCell className="text-end">
                  {canRemove ? (
                    <button
                      type="button"
                      className="btn btn-danger"
                      data-testid={`member-remove-${m.userId}`}
                      onClick={() => {
                        setRemoveTargetId(m.memberId);
                      }}
                    >
                      Remove
                    </button>
                  ) : null}
                </TableCell>
              </TableRow>
            );
          })}
        </SettingsTable>
      )}

      <AlertDialog
        open={removeTarget != null}
        onOpenChange={(open) => {
          if (!open) setRemoveTargetId(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove member?</AlertDialogTitle>
            <AlertDialogDescription>
              {removeTarget
                ? `Remove ${removeTarget.name} (${removeTarget.email}) from this organization. They will lose access immediately.`
                : null}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={removeMut.isPending}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              data-testid="member-remove-confirm"
              disabled={removeMut.isPending || !removeTarget}
              onClick={(e) => {
                e.preventDefault();
                if (!removeTarget) return;
                removeMut.mutate({ accountId, memberId: removeTarget.memberId });
              }}
            >
              <PendingIcon pending={removeMut.isPending} icon={Trash2} data-icon="inline-start" />
              Remove
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </SettingsSection>
  );
}

const INVITE_COLUMNS = [
  { key: "email", label: "Email" },
  { key: "role", label: "Role" },
  { key: "inviter", label: "Inviter" },
  { key: "expires", label: "Expires" },
  { key: "actions", label: "", align: "end" as const, className: "w-10" },
];

export function InvitationsTab({
  accountId,
  accountSlug,
  myRole,
}: {
  accountId: string;
  accountSlug: string;
  myRole: string;
}) {
  const { policy } = useTenantHost();
  const utils = trpc.useUtils();
  const subview = useSettingsSubview();
  const isAdmin = myRole === "admin" || myRole === "owner";

  const { data: invites, isLoading, error } = trpc.invitation.list.useQuery({ accountId });

  const [revokeTarget, setRevokeTarget] = useState<{ id: string; invitee: string } | null>(null);

  const revokeMut = trpc.invitation.revoke.useMutation({
    onSuccess: async () => {
      await utils.invitation.list.invalidate({ accountId });
      toast.success("Invitation revoked");
      setRevokeTarget(null);
    },
    onError: (e) => {
      toast.error(e.message);
    },
  });

  function openInvite(): void {
    subview?.open({
      title: "Invite member",
      content: (
        <InviteMemberForm
          accountId={accountId}
          onCancel={() => {
            subview.close();
          }}
          onDone={() => {
            subview.close();
          }}
        />
      ),
    });
  }

  function copyInviteLink(id: string): void {
    if (typeof window === "undefined") return;
    const url = accountLandingUrl(
      `/invitations/${encodeURIComponent(id)}`,
      accountSlug,
      policy,
      policy.subdomains ? policy.canonicalOrigin : window.location.origin,
    );
    void navigator.clipboard.writeText(url).then(
      () => {
        toast.success("Invitation link copied");
      },
      () => {
        toast.error("Could not copy link");
      },
    );
  }

  return (
    <SettingsSection
      title="Invitations"
      description="Invitations that haven't been accepted or revoked."
      action={
        isAdmin ? (
          <SettingsAddButton
            label="Invite member"
            data-testid="invitation-create-open"
            onClick={openInvite}
          />
        ) : undefined
      }
    >
      {isLoading ? (
        <SettingsLoading />
      ) : error ? (
        <p className="text-13 text-[var(--tone-error)]">{error.message}</p>
      ) : !invites || invites.length === 0 ? null : (
        <SettingsTable columns={INVITE_COLUMNS} data-testid="invitations-table">
          {invites.map((inv) => (
            <TableRow
              key={inv.id ?? inviteeLabel(inv)}
              data-testid={`invitation-row-${inviteeLabel(inv)}`}
            >
              <TableCell className="text-[var(--t1)]">{inviteeLabel(inv)}</TableCell>
              {/* Plain text, not a chip — every invitation has a role. */}
              <TableCell className="capitalize text-[var(--t3)]">{inv.role ?? "member"}</TableCell>
              <TableCell className="text-[var(--t1)]">{inv.inviterName ?? inv.inviterId}</TableCell>
              <TableCell className="text-[var(--t3)]">{formatDate(inv.expiresAt)}</TableCell>
              <TableCell className="text-end">
                {isAdmin && inv.id != null ? (
                  <InvitationActions
                    id={inv.id}
                    onCopy={inv.copyable ? copyInviteLink : undefined}
                    onRevoke={(id) => {
                      setRevokeTarget({ id, invitee: inviteeLabel(inv) });
                    }}
                  />
                ) : null}
              </TableCell>
            </TableRow>
          ))}
        </SettingsTable>
      )}

      <AlertDialog
        open={revokeTarget != null}
        onOpenChange={(open) => {
          if (!open) setRevokeTarget(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Revoke invitation?</AlertDialogTitle>
            <AlertDialogDescription>
              {revokeTarget
                ? `Revoke the invitation for ${revokeTarget.invitee}. The share link will stop working immediately.`
                : null}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={revokeMut.isPending}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              data-testid="invitation-revoke-confirm"
              disabled={revokeMut.isPending || !revokeTarget}
              onClick={(e) => {
                e.preventDefault();
                if (!revokeTarget) return;
                revokeMut.mutate({ accountId, invitationId: revokeTarget.id });
              }}
            >
              <PendingIcon pending={revokeMut.isPending} icon={Trash2} data-icon="inline-start" />
              Revoke
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </SettingsSection>
  );
}

/** Copy is available only for manual delivery. */
function InvitationActions({
  id,
  onCopy,
  onRevoke,
}: {
  id: string;
  onCopy: ((id: string) => void) | undefined;
  onRevoke: (id: string) => void;
}) {
  return (
    <div className="flex justify-end gap-1">
      {onCopy && (
        <button
          type="button"
          className="iconbtn size-7"
          aria-label="Copy invitation link"
          data-testid={`invitation-copy-${id}`}
          onClick={() => {
            onCopy(id);
          }}
        >
          <Copy width={14} height={14} />
        </button>
      )}
      <button
        type="button"
        className="btn btn-danger"
        data-testid={`invitation-revoke-${id}`}
        onClick={() => {
          onRevoke(id);
        }}
      >
        Remove
      </button>
    </div>
  );
}

/** Self-contained so it owns its form state while mounted as a modal subview. */
function InviteMemberForm({
  accountId,
  onDone,
  onCancel,
}: {
  accountId: string;
  onDone: () => void | Promise<void>;
  onCancel: () => void;
}) {
  const [identifier, setIdentifier] = useState("");
  const [role, setRole] = useState<SettableRole>("member");
  const [createError, setCreateError] = useState<string | null>(null);
  const utils = trpc.useUtils();
  const submission = useEditorSubmission(`invite-member:${accountId}`);
  const pending = submission.asyncProps["data-async"] === "saving";

  const createMut = trpc.invitation.create.useMutation({
    onSuccess: async (created) => {
      toast.success(
        created.emailed
          ? `Invitation emailed to ${inviteeLabel(created)}`
          : "Invitation created. Copy its link to share it.",
      );
      await utils.invitation.list.invalidate({ accountId });
      if (submission.matches()) await onDone();
    },
    onError: (e) => {
      setCreateError(e.message);
    },
  });

  function submit(e: React.SyntheticEvent<HTMLFormElement>): void {
    e.preventDefault();
    if (pending) return;
    const trimmed = identifier.trim();
    if (!trimmed) {
      setCreateError("Email or handle required.");
      return;
    }
    setCreateError(null);
    submission.submit(() => createMut.mutateAsync({ accountId, identifier: trimmed, role }));
  }

  return (
    <form
      onSubmit={submit}
      className="settings-col flex flex-col"
      data-testid="invitation-create-form"
    >
      <SettingsRow
        label="Email or handle"
        htmlFor="invite-identifier"
        description="An email address, or the handle of an existing user. They receive a share link."
      >
        <InlineEdit
          id="invite-identifier"
          value={identifier}
          onChange={(value) => {
            submission.changed();
            setIdentifier(value);
          }}
          {...submission.asyncProps}
          placeholder="alice@example.com or alice"
          ariaLabel="Email or handle"
          data-testid="invite-identifier"
        />
      </SettingsRow>
      <SettingsRow label="Role" htmlFor="invite-role">
        <Select
          value={role}
          onValueChange={(v) => {
            if (isSettableRole(v) && v !== role) {
              submission.changed();
              setRole(v);
            }
          }}
        >
          <SelectTrigger
            {...submission.asyncProps}
            id="invite-role"
            data-testid="invite-role"
            className="w-40 capitalize"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent align="end">
            {SETTABLE_ROLES.map((r) => (
              <SelectItem key={r} value={r} className="capitalize">
                {r}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </SettingsRow>
      {createError ? <p className="text-13 text-[var(--tone-error)]">{createError}</p> : null}
      <SettingsFormActions
        submitLabel="Send invitation"
        onCancel={() => {
          submission.changed();
          onCancel();
        }}
        pending={pending}
        disabled={identifier.trim().length === 0}
        submitTestId="invitation-create-submit"
      />
    </form>
  );
}

function RuntimesTab({
  accountId,
  accountSlug,
  myRole,
}: {
  accountId: string;
  accountSlug: string;
  myRole: string;
}) {
  const utils = trpc.useUtils();
  const isAdmin = myRole === "admin" || myRole === "owner";
  const subview = useSettingsSubview();
  const { data: cloud } = trpc.uncCloud.status.useQuery({ accountId });
  const { data: rows, isLoading } = trpc.runtime.listForAccount.useQuery(
    { accountId },
    { refetchInterval: 30_000, refetchIntervalInBackground: false },
  );

  const link = cloud?.link;
  const leadingAction =
    cloud && cloud.runtimes.state !== "hidden" ? (
      link && !link.reauthRequired && link.scopes.includes("unc.runtimes") ? (
        <UncCloudAction
          visibility={cloud.runtimes}
          label="Add cloud runtime"
          data-testid="org-add-cloud-runtime"
          onClick={() => {
            subview?.open({
              title: "Add cloud runtime",
              content: <CloudRuntimeStub accountId={accountId} orgSlug={link.orgSlug} />,
            });
          }}
        />
      ) : (
        <UncSignInButton
          reason="runtimes"
          accountId={accountId}
          visibility={cloud.runtimes}
          label="Add cloud runtime"
          returnTo={{ kind: "org-runtimes", accountSlug }}
          data-testid="org-add-cloud-runtime"
        />
      )
    ) : undefined;
  return (
    <RuntimesSettingsTable
      description={
        <>
          Use a Shared runtime for any member, or dedicate one to a single person. Connect with the{" "}
          <code className="text-xs">unc connect</code> command.
        </>
      }
      rows={rows}
      isLoading={isLoading}
      canCreate={isAdmin}
      leadingAction={leadingAction}
      accountId={accountId}
      createDialogTitle="Add runtime"
      onInvalidate={async () => {
        await Promise.all([
          utils.runtime.listForAccount.invalidate({ accountId }),
          utils.runtime.listDedicatedToMe.invalidate(),
          utils.runtime.listForProject.invalidate(),
          utils.runtime.list.invalidate(),
        ]);
      }}
      testIds={{
        addButton: "org-add-runtime",
        table: "org-runtimes-table",
        row: (id) => `org-runtime-row-${id}`,
        dialog: "org-runtime-dialog",
        deleteButton: (id) => `org-runtime-delete-${id}`,
        deleteConfirm: "org-runtime-delete-confirm",
      }}
    />
  );
}

function SettingsTab({
  data,
  onRenamed,
  onDeleted,
}: {
  data: OrgData;
  onRenamed: (slug: string) => void;
  onDeleted: () => void;
}) {
  const isOwner = data.myRole === "owner";
  const isAdmin = isOwner || data.myRole === "admin";

  return (
    <>
      <LogoSection data={data} editable={isAdmin} />
      {isOwner ? (
        <>
          <RenameSlugSection accountId={data.id} currentSlug={data.slug} onRenamed={onRenamed} />
          <DangerZoneSection accountId={data.id} slug={data.slug} onDeleted={onDeleted} />
        </>
      ) : (
        <SettingsSection
          title="Rename and delete"
          description="Only the organization owner can rename or delete it."
        />
      )}
    </>
  );
}

/** The organization logo as a click-to-replace tile; read-only below admin. */
function LogoSection({ data, editable }: { data: OrgData; editable: boolean }) {
  const utils = trpc.useUtils();
  const [busy, setBusy] = useState(false);
  const removeMut = trpc.image.remove.useMutation();

  async function refresh(): Promise<void> {
    await Promise.all([
      utils.account.getBySlug.invalidate({ slug: data.slug }),
      utils.account.listMine.invalidate(),
      utils.account.get.invalidate(),
    ]);
  }
  function run(work: Promise<object | string>, success: string): void {
    setBusy(true);
    work
      .then(refresh)
      .then(() => toast.success(success))
      .catch((e: Error) => {
        toast.error(e.message);
      })
      .finally(() => {
        setBusy(false);
      });
  }

  return (
    <SettingsSection title="Logo">
      <SettingsRow label="Logo">
        <ImagePickerControl
          label="Change logo"
          testId="org-logo"
          shape="square"
          disabled={busy}
          onPick={
            editable
              ? (file) => {
                  run(uploadImage({ kind: "account", targetId: data.id }, file), "Logo saved.");
                }
              : undefined
          }
          onRemove={
            editable && data.logo
              ? () => {
                  run(
                    removeMut.mutateAsync({ kind: "account", targetId: data.id }),
                    "Logo removed.",
                  );
                }
              : undefined
          }
        >
          <OrgLogo slug={data.slug} logo={data.logo} className="size-full rounded-none text-16" />
        </ImagePickerControl>
      </SettingsRow>
    </SettingsSection>
  );
}

function RenameSlugSection({
  accountId,
  currentSlug,
  onRenamed,
}: {
  accountId: string;
  currentSlug: string;
  onRenamed: (slug: string) => void;
}) {
  const utils = trpc.useUtils();

  const renameMut = trpc.account.updateSlug.useMutation({
    onSuccess: (result) => {
      void utils.user.listProjectGitEmails.invalidate();
      onRenamed(result.slug);
    },
  });
  const slugSource = useSettingSource(
    getQueryKey(trpc.account.listMine, undefined, "query"),
    () => utils.account.listMine.getData()?.find((row) => row.id === accountId)?.slug,
  );

  return (
    <SettingsSection
      title="Rename organization"
      description="Change the URL slug for this organization. The organization URL changes when you rename it."
    >
      <SettingsRow label="Slug" htmlFor="org-slug">
        <InlineEdit
          id="org-slug"
          value={currentSlug}
          {...slugSource}
          save={async (slug: string) => {
            const parsed = accountSlugFieldSchema().safeParse(normalizeAccountSlug(slug));
            if (!parsed.success) throw new Error(parsed.error.issues[0]?.message ?? "Invalid slug");
            try {
              await renameMut.mutateAsync({ accountId, slug: parsed.data });
            } catch (error) {
              if (error instanceof Error && error.message === "slug_taken")
                throw new Error("That slug is already taken.");
              throw error;
            }
          }}
          placeholder="my-org"
          ariaLabel="Organization slug"
        />
      </SettingsRow>
    </SettingsSection>
  );
}

function DangerZoneSection({
  accountId,
  slug,
  onDeleted,
}: {
  accountId: string;
  slug: string;
  onDeleted: () => void;
}) {
  const utils = trpc.useUtils();
  const [confirming, setConfirming] = useState(false);
  const [confirmSlug, setConfirmSlug] = useState("");
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [forceAbandonCanvases, setForceAbandonCanvases] = useState(false);
  const [forceAbandonSlackTokens, setForceAbandonSlackTokens] = useState(false);
  const teardownPreview = trpc.account.previewSlackTeardown.useQuery(
    { accountId },
    { enabled: confirming },
  );
  const { data: myOrgs } = trpc.account.listMine.useQuery();
  const deletion = myOrgs?.find((org) => org.id === accountId)?.deletion ?? null;
  const blocked = deletion?.state === "blocked" ? deletion.reason : null;

  const deleteMut = trpc.account.delete.useMutation({
    onSuccess: async (result) => {
      await Promise.all([utils.account.listMine.invalidate(), utils.project.list.invalidate()]);
      if (result.status === "blocked") {
        // The consents just submitted stay confirmed; the refusal adds its own.
        const force = hardDeletionForceFor(result.reason, {
          canvases: forceAbandonCanvases,
          tokens: forceAbandonSlackTokens,
        });
        setForceAbandonCanvases(force.canvases);
        setForceAbandonSlackTokens(force.tokens);
        setDeleteError(hardDeletionBlockedCopy(result.reason));
        return;
      }
      toast.success(
        result.status === "deleting" ? "Organization is being deleted" : "Organization deleted",
      );
      onDeleted();
    },
    onError: (e) => {
      setDeleteError(e.message);
    },
  });

  function startDelete(): void {
    // Resubmitting a Slack-blocked deletion opens on every consent it needs.
    const force = hardDeletionForceFor(blocked, deletion?.consent);
    setConfirming(true);
    setConfirmSlug("");
    setDeleteError(null);
    setForceAbandonCanvases(force.canvases);
    setForceAbandonSlackTokens(force.tokens);
  }

  function cancelDelete(): void {
    setConfirming(false);
    setConfirmSlug("");
    setDeleteError(null);
    setForceAbandonCanvases(false);
    setForceAbandonSlackTokens(false);
  }

  function submitDelete(e: React.SyntheticEvent<HTMLFormElement>): void {
    e.preventDefault();
    if (deleteMut.isPending || teardownPreview.isLoading) return;
    if (confirmSlug !== slug) {
      setDeleteError(`Type "${slug}" to confirm deletion.`);
      return;
    }
    deleteMut.mutate({
      accountId,
      ...(forceAbandonCanvases ? { forceAbandonSlackCanvases: true as const } : {}),
      ...(forceAbandonSlackTokens ? { forceAbandonSlackTokens: true as const } : {}),
    });
  }

  return (
    <SettingsSection
      title={<span className="text-[var(--tone-error)]">Danger zone</span>}
      description="Irreversible actions. Proceed with caution."
    >
      {!confirming ? (
        <SettingsRow
          label="Remove this organization"
          description={
            blocked ? (
              <span className="text-[var(--tone-error)]" data-testid="org-delete-blocked-reason">
                {hardDeletionBlockedCopy(blocked)}
              </span>
            ) : (
              "Permanently removes the organization and all its data."
            )
          }
        >
          <button
            type="button"
            className="btn btn-danger"
            data-testid="org-delete-start"
            onClick={startDelete}
          >
            Remove organization
          </button>
        </SettingsRow>
      ) : (
        <form onSubmit={submitDelete} className="flex flex-col gap-4 pt-2">
          <p className="text-13 text-[var(--t3)]">
            {forceAbandonCanvases && forceAbandonSlackTokens
              ? "Slack can no longer clean up one or more canvases and is not revoking one or more access tokens right now. Removing anyway permanently abandons the canvases' recorded IDs and abandons the tokens instead of revoking them — they stay live, and anyone holding them can keep using them, until an admin revokes them manually or removes the app from each workspace. All projects, tasks, agents, Slack conversations, and members will be permanently deleted. This action is audit-logged. "
              : forceAbandonCanvases
                ? `Slack can no longer clean up one or more canvases. Removing anyway permanently abandons their recorded IDs and writes an audit log. All projects, tasks, agents, Slack conversations, and members will be permanently deleted. ${accountSlackTeardownClause(teardownPreview.data, teardownPreview.isLoading)} `
                : forceAbandonSlackTokens
                  ? // A transient revoke failure is the only way to reach this
                    // state — a shared-token skip succeeds silently instead of
                    // throwing, so this copy never needs a sharing check either.
                    "Slack is not revoking one or more access tokens right now. Removing anyway abandons them instead of revoking them — they stay live, and anyone holding them can keep using them, until an admin revokes them manually or removes the app from each workspace. This action is audit-logged. "
                  : `All projects, tasks, agents, Slack conversations, and members will be permanently deleted. ${accountSlackTeardownClause(teardownPreview.data, teardownPreview.isLoading)} `}
            Type <strong className="text-[var(--t1)]">{slug}</strong> below to confirm.
          </p>
          <DialogField
            label={
              <>
                Type <code className="font-mono text-13">{slug}</code> to confirm
              </>
            }
            htmlFor="org-delete-confirm"
          >
            <input
              id="org-delete-confirm"
              className="field"
              data-testid="org-delete-confirm-input"
              value={confirmSlug}
              onChange={(e) => {
                setConfirmSlug(e.target.value);
              }}
              disabled={deleteMut.isPending}
              data-async={deleteMut.isPending ? "saving" : deleteError ? "error" : "idle"}
              autoComplete="off"
              placeholder={slug}
            />
          </DialogField>
          {deleteError ? <p className="text-13 text-[var(--tone-error)]">{deleteError}</p> : null}
          <div className="flex gap-2">
            <button
              type="button"
              className="btn btn-ghost"
              onClick={cancelDelete}
              disabled={deleteMut.isPending}
            >
              Cancel
            </button>
            <button
              type="submit"
              className="btn btn-danger"
              data-testid="org-delete-submit"
              disabled={deleteMut.isPending || confirmSlug !== slug || teardownPreview.isLoading}
            >
              <PendingIcon pending={deleteMut.isPending} icon={Trash2} className="size-4" />
              {hardDeletionForceLabel(
                { canvases: forceAbandonCanvases, tokens: forceAbandonSlackTokens },
                "Remove organization",
              )}
            </button>
          </div>
        </form>
      )}
    </SettingsSection>
  );
}

function OrgMemberRole({
  accountId,
  member,
}: {
  accountId: string;
  member: { memberId: string; userId: string; role: string };
}) {
  const utils = trpc.useUtils();
  const input = { accountId };
  const source = useSettingSource(
    getQueryKey(trpc.member.list, input, "query"),
    () => utils.member.list.getData(input)?.find((row) => row.memberId === member.memberId)?.role,
  );
  const mutation = trpc.member.setRole.useMutation();
  const setting = useAsyncControl({
    key: `${accountId}:${member.memberId}:role`,
    value: member.role,
    ...source,
    commit: (role) => {
      if (!isSettableRole(role)) throw new Error("Choose a valid member role.");
      return mutation.mutateAsync({ accountId, memberId: member.memberId, role });
    },
  });
  return (
    <Select
      value={setting.value}
      onValueChange={(role) => {
        if (isSettableRole(role)) void setting.set(role);
      }}
    >
      <SelectTrigger
        size="sm"
        className="w-[120px]"
        data-testid={`member-role-select-${member.userId}`}
        {...setting.asyncProps}
      >
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {SETTABLE_ROLES.map((role) => (
          <SelectItem key={role} value={role}>
            {role}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
