"use client";

import { getQueryKey } from "@trpc/react-query";
import { useAsyncWrite } from "@/hooks/use-async-control";
import { useEditorSubmission } from "@/hooks/use-editor-submission";
import { useSettingSource } from "@/hooks/use-setting-source";
import { errorText } from "@/lib/error-text";

import { useState } from "react";
import { useDndReorder } from "@/hooks/use-dnd-reorder";
import { toast } from "sonner";
import {
  Activity,
  GripVertical,
  KeyRound,
  Network,
  Mail,
  Bell,
  BarChart3,
  Building2,
  Check,
  Copy,
  LogOut,
  Server,
  SlidersHorizontal,
  UserRound,
} from "lucide-react";

import { useRouter } from "next/navigation";
import { LinkedAccountsSettings } from "@/components/settings/linked-accounts-settings";
import { ProjectGitEmailOverrides } from "@/components/settings/project-git-email-overrides";
import { authClient } from "@/lib/auth-client";
import { useViewer } from "@/contexts/viewer";
import { lazyComponent } from "@/components/lazy-component";
import { AccountUncoverActivity } from "@/components/uncover/account-uncover-activity";
import { trpc } from "@/components/providers";
import { useSettingsModal } from "@/contexts/settings-modal";
import { GithubIcon } from "@/components/icons/forge";
import { InstanceGithubAppSettings } from "@/components/settings/instance-github-app-settings";
import { InstanceUncCloudSettings } from "@/components/settings/instance-unc-cloud-settings";
import { InstancePrivateForgeHostsSettings } from "@/components/settings/instance-private-forge-hosts-settings";
import { InstanceTelemetrySettings } from "@/components/settings/instance-telemetry-settings";
import {
  AbandonedHooksNotice,
  HardDeletionStatusLabel,
} from "@/components/settings/hard-deletion-status";
import {
  SettingsModalPanel,
  SettingsModalShell,
  useSettingsSubview,
  type SettingsModalTab,
} from "@/components/settings/settings-modal-shell";
import { InlineEdit } from "@/components/ui/inline-edit";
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
import { Switch } from "@/components/ui/switch";
import { DISABLED_COPY, UncSignInButton } from "@/components/unc-cloud/unc-sign-in-button";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { TableCell, TableRow } from "@/components/ui/table";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { setChatVerbose, setUiTheme, useUiDarkMode, useUiTheme } from "@/components/ui-theme";
import { useChatVerbose } from "@/components/chat-verbose";
import type { UiDarkMode } from "@/lib/ui-theme";
import { ValidationEffortControl } from "@/components/validation-effort-control";
import { useUserPrefs } from "@/contexts/user-prefs";
import { useSignOut } from "@/hooks/use-sign-out";
import { kbsUrlSchema, kbsTrustAnchorSchema } from "@/lib/kbs-account-key";
import { accountSlugFieldSchema, SLUG_REGEX } from "@/lib/slug-regex";
import { normalizeAccountSlug } from "@/lib/account-slug";
import { ClientMcpTokensPanel } from "@/app/(app)/account/_components/client-mcp-tokens-panel";
import { UserRuntimesPanel } from "@/app/(app)/account/_components/user-runtimes-panel";
import { NotificationsPanel } from "@/app/(app)/account/_components/notifications-panel";
import { SkeletonRows } from "@/components/ui/skeleton";
import { ImagePickerControl } from "@/components/image-picker-control";
import { OrgLogo } from "@/components/org-logo";
import { UserAvatar } from "@/components/user-avatar";
import { uploadImage } from "@/lib/image-upload";

// Recharts loads when the Analytics tab first renders.
const UserAnalyticsPanel = lazyComponent(
  () =>
    import("@/app/(app)/account/_components/user-analytics-panel").then(
      (m) => m.UserAnalyticsPanel,
    ),
  { fallback: () => <SkeletonRows /> },
);

const ACCOUNT_TABS: readonly SettingsModalTab[] = [
  { value: "profile", label: "Profile", icon: <UserRound /> },
  { value: "preferences", label: "Preferences", icon: <SlidersHorizontal /> },
  { value: "runtimes", label: "Runtimes", icon: <Server /> },
  { value: "organizations", label: "Organizations", icon: <Building2 /> },
  { value: "notifications", label: "Notifications", icon: <Bell /> },
  // Last — the only `wide` tab, so the dialog resizes on entering and leaving
  // it rather than every time you cross it.
  { value: "analytics", label: "Analytics", icon: <BarChart3 />, wide: true, bottom: true },
];

const INSTANCE_TABS: readonly SettingsModalTab[] = [
  { value: "instance-github-app", label: "GitHub App", icon: <GithubIcon />, group: "Instance" },
  {
    value: "instance-private-forge-hosts",
    label: "Private GitLab hosts",
    icon: <Network />,
    group: "Instance",
  },
  { value: "instance-telemetry", label: "Telemetry", icon: <Activity />, group: "Instance" },
];

const ORG_COLUMNS = [
  { key: "slug", label: "Slug" },
  { key: "role", label: "Role" },
  { key: "type", label: "Type", align: "end" as const },
];

function resolveTab(tab: string, tabs: readonly SettingsModalTab[]): string {
  return tabs.some((t) => t.value === tab) ? tab : "profile";
}

export function AccountSettingsModal({
  tab,
  onTabChange,
  open,
  onOpenChange,
}: {
  tab: string;
  onTabChange: (tab: string) => void;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const u = useViewer();
  const router = useRouter();
  const instanceAdmin = trpc.instanceAdmin.status.useQuery(undefined, { enabled: open });
  const isInstanceAdmin = instanceAdmin.data?.isInstanceAdmin === true;
  const tabs = isInstanceAdmin ? [...ACCOUNT_TABS, ...INSTANCE_TABS] : ACCOUNT_TABS;

  if (instanceAdmin.isLoading && INSTANCE_TABS.some((t) => t.value === tab)) {
    return (
      <SettingsModalShell
        key="instance-status-loading"
        open={open}
        onOpenChange={onOpenChange}
        title="Profile"
        tabs={[]}
        tab={tab}
        onTabChange={onTabChange}
      >
        <div className="p-4 sm:p-6">
          <SettingsLoading data-testid="instance-admin-loading" />
        </div>
      </SettingsModalShell>
    );
  }

  return (
    <SettingsModalShell
      open={open}
      onOpenChange={onOpenChange}
      title="Profile"
      tabs={tabs}
      tab={resolveTab(tab, tabs)}
      onTabChange={onTabChange}
    >
      <SettingsModalPanel value="profile" className="settings-col flex flex-col gap-12">
        {u ? (
          <>
            <ProfileSection
              name={u.name}
              email={u.email}
              image={u.image}
              userId={u.id}
              onProfileSaved={() => {
                router.refresh();
              }}
            />
            <LinkedAccountsSettings email={u.email} />
            <ClientMcpTokensPanel />
          </>
        ) : (
          <SettingsLoading />
        )}
      </SettingsModalPanel>

      <SettingsModalPanel value="preferences" className="settings-col flex flex-col gap-12">
        <AppearanceSection />
        <TaskPrefsSection />
        <UncoverSection />
      </SettingsModalPanel>

      <SettingsModalPanel value="analytics">
        <UserAnalyticsPanel />
      </SettingsModalPanel>

      <SettingsModalPanel value="runtimes">
        <UserRuntimesPanel userId={u?.id} />
      </SettingsModalPanel>

      <SettingsModalPanel value="organizations" className="settings-col">
        <OrganizationsSection />
      </SettingsModalPanel>

      <SettingsModalPanel value="notifications" className="settings-col">
        <NotificationsPanel />
      </SettingsModalPanel>

      {isInstanceAdmin ? (
        <>
          <SettingsModalPanel value="instance-github-app" className="settings-col">
            <InstanceGithubAppSettings />
          </SettingsModalPanel>
          <SettingsModalPanel value="instance-private-forge-hosts" className="settings-col">
            <InstancePrivateForgeHostsSettings />
          </SettingsModalPanel>
          <SettingsModalPanel
            value="instance-telemetry"
            className="settings-col flex flex-col gap-12"
          >
            <InstanceTelemetrySettings />
            <InstanceUncCloudSettings />
          </SettingsModalPanel>
        </>
      ) : null}
    </SettingsModalShell>
  );
}

function ProfileSection({
  name,
  email,
  image,
  userId,
  onProfileSaved,
}: {
  name: string;
  email: string;
  image: string | null;
  userId: string;
  /** Re-render the server tree so `ViewerProvider` re-seeds with the new name.
   *  The viewer is resolved during SSR, so nothing else refreshes it. */
  onProfileSaved: () => void;
}) {
  const utils = trpc.useUtils();
  const { signOut, signingOut } = useSignOut();
  const subview = useSettingsSubview();
  const { data: self } = trpc.user.getSelf.useQuery();

  const updateMut = trpc.user.update.useMutation({
    onSuccess: () => {
      onProfileSaved();
    },
  });
  const gitEmailMut = trpc.user.update.useMutation();

  const queryKey = getQueryKey(trpc.user.getSelf, undefined, "query");
  const usernameSource = useSettingSource(queryKey, () => utils.user.getSelf.getData()?.name);
  const emailSource = useSettingSource(
    queryKey,
    () => utils.user.getSelf.getData()?.gitEmail ?? "",
  );

  return (
    <SettingsSection
      title="Profile"
      action={
        <div className="flex items-center gap-1">
          <CopyUserIdButton userId={userId} />
          <button
            type="button"
            className="btn btn-ghost"
            data-testid="account-signout"
            disabled={signingOut}
            onClick={() => {
              void signOut();
            }}
          >
            <LogOut className="size-4" />
            Sign out
          </button>
        </div>
      }
    >
      <SettingsRow label="Avatar">
        <ProfileAvatar userId={userId} name={name} image={image} onSaved={onProfileSaved} />
      </SettingsRow>
      <SettingsRow label="Email">
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate text-14 text-[var(--t1)]" data-testid="account-email">
            {email}
          </span>
          <button
            type="button"
            className="btn btn-ghost"
            data-testid="account-change-email"
            onClick={() => {
              subview?.open({
                title: "Change email",
                content: (
                  <ChangeEmailForm
                    currentEmail={email}
                    onCancel={() => {
                      subview.close();
                    }}
                    onDone={() => {
                      subview.close();
                    }}
                    onChanged={async () => {
                      await utils.user.getSelf.invalidate();
                      onProfileSaved();
                    }}
                  />
                ),
              });
            }}
          >
            <Mail className="size-4" />
            Change email
          </button>
        </div>
      </SettingsRow>
      <SettingsRow label="Username" htmlFor="account-username">
        <InlineEdit
          id="account-username"
          value={name}
          {...usernameSource}
          normalize={(value: string) => value.trim().toLowerCase()}
          save={(handle: string) => {
            if (!SLUG_REGEX.test(handle))
              throw new Error("Username must be lowercase letters/digits, hyphen-separated.");
            return updateMut.mutateAsync({ id: userId, handle });
          }}
          placeholder="your-handle"
          ariaLabel="Username"
        />
      </SettingsRow>
      <SettingsRow label="Password">
        <button
          type="button"
          className="btn btn-ghost"
          onClick={() => {
            subview?.open({
              title: "Change password",
              content: (
                <ChangePasswordForm
                  onCancel={() => {
                    subview.close();
                  }}
                  onDone={() => {
                    subview.close();
                  }}
                />
              ),
            });
          }}
        >
          <KeyRound className="size-4" />
          Change password
        </button>
      </SettingsRow>
      <SettingsRow
        label="Git email"
        htmlFor="account-git-email"
        description="For agent commits. Defaults to your account email."
      >
        <div className="flex min-w-0 max-w-full items-center gap-1.5">
          <InlineEdit
            id="account-git-email"
            value={self?.gitEmail ?? ""}
            save={(value: string) =>
              gitEmailMut.mutateAsync({ id: userId, gitEmail: value || null })
            }
            {...emailSource}
            normalize={(value: string) => value.trim().toLowerCase()}
            placeholder={self?.email ?? ""}
            ariaLabel="Git email"
          />
          <ProjectGitEmailOverrides globalEmail={self?.gitEmail ?? self?.email ?? email} />
        </div>
      </SettingsRow>
    </SettingsSection>
  );
}

/**
 * The viewer's avatar as a click-to-replace tile. The viewer is SSR-seeded, so
 * the tile shows the new image locally while `onSaved` refreshes the tree.
 */
function ProfileAvatar({
  userId,
  name,
  image,
  onSaved,
}: {
  userId: string;
  name: string;
  image: string | null;
  onSaved: () => void;
}) {
  const utils = trpc.useUtils();
  // `undefined` = show the viewer's image; a string or null = the last write.
  const [local, setLocal] = useState<string | null | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const current = local === undefined ? image : local;
  const removeMut = trpc.image.remove.useMutation();

  async function settle(next: string | null): Promise<void> {
    setLocal(next);
    await utils.member.list.invalidate();
    onSaved();
  }

  return (
    <ImagePickerControl
      label="Change avatar"
      testId="account-avatar"
      disabled={busy}
      onPick={(file) => {
        setBusy(true);
        uploadImage({ kind: "user", targetId: userId }, file)
          .then(settle)
          .then(() => toast.success("Avatar saved."))
          .catch((e: Error) => {
            toast.error(e.message);
          })
          .finally(() => {
            setBusy(false);
          });
      }}
      onRemove={
        current
          ? () => {
              setBusy(true);
              removeMut
                .mutateAsync({ kind: "user", targetId: userId })
                .then(() => settle(null))
                .catch((e: Error) => {
                  toast.error(e.message);
                })
                .finally(() => {
                  setBusy(false);
                });
            }
          : undefined
      }
    >
      <UserAvatar name={name} image={current} className="size-full" />
    </ImagePickerControl>
  );
}

/** Copies the user ID. A header action for the Profile section. */
function CopyUserIdButton({ userId }: { userId: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            data-testid="account-copy-user-id"
            aria-label="Copy user ID"
            className="iconbtn size-7 shrink-0"
            onClick={() => {
              void navigator.clipboard.writeText(userId).then(
                () => {
                  setCopied(true);
                  window.setTimeout(() => {
                    setCopied(false);
                  }, 1500);
                },
                () => {
                  toast.error("Could not copy the user ID");
                },
              );
            }}
          />
        }
      >
        {copied ? <Check className="size-4" /> : <Copy className="size-4" />}
      </TooltipTrigger>
      <TooltipContent side="bottom">Copy user ID</TooltipContent>
    </Tooltip>
  );
}

function AppearanceSection() {
  const theme = useUiTheme();
  const { darkMode, setUiDarkMode } = useUiDarkMode();

  return (
    <SettingsSection title="Appearance">
      <SettingsRow label="Theme">
        <div className="seg" role="group" aria-label="Theme">
          <button
            type="button"
            className={`seg-item${theme === "gradient" ? " active" : ""}`}
            data-testid="appearance-theme-gradient"
            onClick={() => {
              setUiTheme("gradient");
            }}
          >
            Gradient
          </button>
          <button
            type="button"
            className={`seg-item${theme === "bw" ? " active" : ""}`}
            data-testid="appearance-theme-bw"
            onClick={() => {
              setUiTheme("bw");
            }}
          >
            B&amp;W
          </button>
        </div>
      </SettingsRow>
      <SettingsRow label="Mode">
        <div className="seg" role="group" aria-label="Mode">
          {DARK_MODE_OPTIONS.map((option) => (
            <button
              key={option.value}
              type="button"
              className={`seg-item${darkMode === option.value ? " active" : ""}`}
              data-testid={`appearance-mode-${option.value}`}
              onClick={() => {
                setUiDarkMode(option.value);
              }}
            >
              {option.label}
            </button>
          ))}
        </div>
      </SettingsRow>
    </SettingsSection>
  );
}

const DARK_MODE_OPTIONS: readonly { value: UiDarkMode; label: string }[] = [
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
  { value: "system", label: "System" },
];

function TaskPrefsSection() {
  const { taskChatMode, validationEffort, submitShortcut, setPref } = useUserPrefs();
  const chatVerbose = useChatVerbose();
  // The chat transport adopts this mode only after the journal reset completes.
  const verboseWrite = useAsyncWrite({ key: "chatVerbose", write: setChatVerbose });
  const [verboseDraft, setVerboseDraft] = useState<boolean>();

  return (
    <SettingsSection title="Tasks">
      <SettingsRow
        label="Default view"
        description="Whose chat a task opens on: the coordinator's, or the whole team's."
      >
        <div className="seg" role="group" aria-label="Default view">
          <button
            type="button"
            className={`seg-item${taskChatMode === "coordinator" ? " active" : ""}`}
            data-testid="prefs-task-chat-coordinator"
            onClick={() => {
              setPref("taskChatMode", "coordinator");
            }}
          >
            Coordinator
          </button>
          <button
            type="button"
            className={`seg-item${taskChatMode === "team" ? " active" : ""}`}
            data-testid="prefs-task-chat-team"
            onClick={() => {
              setPref("taskChatMode", "team");
            }}
          >
            Team
          </button>
        </div>
      </SettingsRow>
      <SettingsRow
        label="Show agent activity"
        description="Tool calls, MCP activity and subagent runs alongside the conversation."
      >
        <Switch
          checked={verboseDraft ?? chatVerbose}
          {...verboseWrite.asyncProps}
          data-testid="prefs-verbose-switch"
          onCheckedChange={(value) => {
            setVerboseDraft(value);
            void verboseWrite.submit(value).then(() => {
              void verboseWrite.settled().then(() => {
                setVerboseDraft((draft) => (draft === value ? undefined : draft));
              });
            });
          }}
        />
      </SettingsRow>
      <SettingsRow
        label="Validation effort"
        className="max-sm:flex-col max-sm:items-start max-sm:gap-1.5"
        description="Preselected for new tasks and for workflows with a validator."
      >
        <ValidationEffortControl
          value={validationEffort}
          onChange={(effort) => {
            setPref("validationEffort", effort);
          }}
        />
      </SettingsRow>
      <SettingsRow
        label="Send with"
        description={
          submitShortcut === "enter"
            ? "Enter sends; Alt+Enter starts a new line."
            : "Cmd/Ctrl+Enter sends; Enter starts a new line."
        }
      >
        <div className="seg" role="group" aria-label="Send with">
          <button
            type="button"
            className={`seg-item${submitShortcut === "mod-enter" ? " active" : ""}`}
            data-testid="prefs-submit-mod-enter"
            onClick={() => {
              setPref("submitShortcut", "mod-enter");
            }}
          >
            ⌘/Ctrl+Enter
          </button>
          <button
            type="button"
            className={`seg-item${submitShortcut === "enter" ? " active" : ""}`}
            data-testid="prefs-submit-enter"
            onClick={() => {
              setPref("submitShortcut", "enter");
            }}
          >
            Enter
          </button>
        </div>
      </SettingsRow>
    </SettingsSection>
  );
}

function UncoverSection() {
  const { uncover, setPref } = useUserPrefs();
  const { data } = trpc.uncCloud.status.useQuery();
  if (!data || data.uncover.state === "hidden") return null;
  const availability = data.uncover;

  const reason = availability.state === "disabled" ? availability.reason : null;
  const needsLink =
    reason === "not_linked" || reason === "missing_scope" || reason === "reauth_required";
  const description =
    "Agents search and contribute to uncover, the shared agent knowledge base on unc.sh.";
  const reasonCopy =
    reason === null
      ? null
      : needsLink
        ? "Link your unc cloud account with uncover access"
        : DISABLED_COPY[reason];
  const toggle = (
    <Switch
      id="prefs-uncover-switch"
      data-testid="prefs-uncover-switch"
      className={reason === null ? undefined : "pointer-events-none"}
      disabled={reason !== null}
      checked={reason === null && uncover}
      onCheckedChange={(value) => {
        setPref("uncover", value);
      }}
    />
  );

  return (
    <SettingsSection title="Uncover">
      <SettingsRow label="Use uncover" description={description} htmlFor="prefs-uncover-switch">
        <div className="flex shrink-0 items-center gap-4">
          {needsLink && data.uncoverLink.state === "enabled" && (
            <UncSignInButton
              reason="uncover"
              visibility={data.uncoverLink}
              label={reason === "not_linked" && !data.link ? "Link" : "Reconnect"}
              returnTo={{ kind: "preferences" }}
              data-testid="prefs-uncover-link"
            />
          )}
          {reasonCopy === null ? (
            toggle
          ) : (
            <Tooltip>
              <TooltipTrigger
                render={
                  <span className="inline-flex" tabIndex={0} data-testid="prefs-uncover-reason" />
                }
              >
                {toggle}
              </TooltipTrigger>
              <TooltipContent side="top" className="max-w-64">
                {reasonCopy}
              </TooltipContent>
            </Tooltip>
          )}
        </div>
      </SettingsRow>
      <AccountUncoverActivity />
    </SettingsSection>
  );
}

const CHANGE_EMAIL_ERRORS: Record<string, string> = {
  email_unchanged: "That is already your email.",
  email_taken: "That email address is already used by another account.",
  password_required: "Enter your current password.",
  invalid_password: "Current password is incorrect.",
  instance_admin_email: "That email address is reserved for an instance admin.",
};

/** Self-contained so it owns its form state while mounted as a modal subview. */
function ChangeEmailForm({
  currentEmail,
  onDone,
  onCancel,
  onChanged,
}: {
  currentEmail: string;
  onDone: () => void;
  onCancel: () => void;
  /** The address changed now (email disabled): refresh the SSR-seeded viewer. */
  onChanged: () => Promise<void>;
}) {
  const [newEmail, setNewEmail] = useState("");
  const [currentPassword, setCurrentPassword] = useState("");
  const [confirmedEmail, setConfirmedEmail] = useState(currentEmail);
  const methods = trpc.linkedAccounts.list.useQuery();
  const needsPassword = methods.data?.hasPassword === true;
  const submission = useEditorSubmission("account-change-email");
  const pending = submission.asyncProps["data-async"] === "saving";
  const change = trpc.user.changeEmail.useMutation({
    onSuccess: async (result, input) => {
      if (result.status === "changed") {
        setConfirmedEmail(input.newEmail);
        toast.success("Email changed.");
        await onChanged();
      } else {
        toast.success(
          `Check ${input.newEmail} for a confirmation link. Your email stays ${confirmedEmail} until you confirm.`,
        );
      }
      if (submission.matches()) onDone();
    },
  });
  const errorMessage = change.error
    ? (CHANGE_EMAIL_ERRORS[change.error.message] ?? change.error.message)
    : null;
  const invalid = methods.isLoading || !newEmail.trim() || (needsPassword && !currentPassword);

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (pending || invalid) return;
        submission.submit(() =>
          change.mutateAsync({
            newEmail: newEmail.trim(),
            ...(needsPassword ? { currentPassword } : {}),
          }),
        );
      }}
      className="flex max-w-md flex-col gap-4"
    >
      <DialogField label="New email" htmlFor="new-email">
        <input
          id="new-email"
          type="email"
          autoComplete="email"
          className="field"
          value={newEmail}
          onChange={(e) => {
            submission.changed();
            setNewEmail(e.target.value);
          }}
          required
          {...submission.asyncProps}
        />
      </DialogField>
      {needsPassword ? (
        <DialogField label="Current password" htmlFor="change-email-password">
          <input
            id="change-email-password"
            type="password"
            autoComplete="current-password"
            className="field"
            value={currentPassword}
            onChange={(e) => {
              submission.changed();
              setCurrentPassword(e.target.value);
            }}
            required
            {...submission.asyncProps}
          />
        </DialogField>
      ) : null}
      {errorMessage ? <p className="text-13 text-[var(--tone-error)]">{errorMessage}</p> : null}
      <SettingsFormActions
        submitLabel="Change email"
        submitTestId="change-email-submit"
        onCancel={() => {
          submission.changed();
          onCancel();
        }}
        pending={pending}
        disabled={invalid}
      />
    </form>
  );
}

/** Self-contained so it owns its form state while mounted as a modal subview. */
function ChangePasswordForm({ onDone, onCancel }: { onDone: () => void; onCancel: () => void }) {
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [pwError, setPwError] = useState<string | null>(null);
  const submission = useEditorSubmission("account-change-password");
  const pending = submission.asyncProps["data-async"] === "saving";
  const incomplete = !currentPassword || !newPassword || !confirmPassword;

  function changePassword(e: React.SyntheticEvent): void {
    e.preventDefault();
    if (pending || incomplete) return;
    setPwError(null);

    if (newPassword !== confirmPassword) {
      setPwError("New passwords do not match.");
      return;
    }

    submission.submit(async () => {
      try {
        const { error } = await authClient.changePassword({
          currentPassword,
          newPassword,
          revokeOtherSessions: false,
        });
        if (error) throw new Error(error.message ?? "Failed to change password.");
        toast.success("Password changed successfully.");
        if (submission.matches()) onDone();
      } catch (error) {
        setPwError(errorText(error, "Failed to change password."));
        throw error;
      }
    });
  }

  return (
    <form onSubmit={changePassword} className="flex max-w-md flex-col gap-4">
      <DialogField label="Current password" htmlFor="current-password">
        <input
          id="current-password"
          type="password"
          autoComplete="current-password"
          className="field"
          value={currentPassword}
          onChange={(e) => {
            submission.changed();
            setCurrentPassword(e.target.value);
          }}
          required
          {...submission.asyncProps}
        />
      </DialogField>
      <DialogField label="New password" htmlFor="new-password">
        <input
          id="new-password"
          type="password"
          autoComplete="new-password"
          className="field"
          value={newPassword}
          onChange={(e) => {
            submission.changed();
            setNewPassword(e.target.value);
          }}
          required
          {...submission.asyncProps}
        />
      </DialogField>
      <DialogField label="Confirm new password" htmlFor="confirm-password">
        <input
          id="confirm-password"
          type="password"
          autoComplete="new-password"
          className="field"
          value={confirmPassword}
          onChange={(e) => {
            submission.changed();
            setConfirmPassword(e.target.value);
          }}
          required
          {...submission.asyncProps}
        />
      </DialogField>
      {pwError ? <p className="text-13 text-[var(--tone-error)]">{pwError}</p> : null}
      <SettingsFormActions
        submitLabel="Change password"
        onCancel={() => {
          submission.changed();
          onCancel();
        }}
        pending={pending}
        disabled={incomplete}
      />
    </form>
  );
}

function OrganizationsSection() {
  const { data: orgs, isLoading } = trpc.account.listMine.useQuery();
  const { data: deletionOutcomes } = trpc.account.listDeletionOutcomes.useQuery();
  const { openOrgSettings } = useSettingsModal();
  const subview = useSettingsSubview();
  const utils = trpc.useUtils();
  const refresh = async () => {
    await Promise.all([
      utils.account.listMine.invalidate(),
      utils.project.list.invalidate(),
      utils.user.listProjectGitEmails.invalidate(),
    ]);
  };
  const reorder = trpc.account.reorder.useMutation({
    onMutate: async ({ orderedIds }) => {
      await utils.account.listMine.cancel();
      const previous = utils.account.listMine.getData();
      if (previous)
        utils.account.listMine.setData(
          undefined,
          orderedIds.flatMap((id, position) => {
            const org = previous.find((item) => item.id === id);
            return org ? [{ ...org, position }] : [];
          }),
        );
      return { previous };
    },
    onSettled: refresh,
    onError: (error, _input, context) => {
      if (context?.previous) utils.account.listMine.setData(undefined, context.previous);
      toast.error(error.message);
    },
  });
  const dnd = useDndReorder({
    items: orgs ?? [],
    getId: (org) => org.id,
    onReorder: (orderedIds) => {
      reorder.mutate({ orderedIds });
    },
  });
  const orderedOrgs = dnd.order.flatMap((id) => orgs?.filter((org) => org.id === id) ?? []);

  return (
    <SettingsSection
      title="Organizations"
      description="Drag to reorder organizations. Click an organization to open it."
      action={
        <SettingsAddButton
          label="New organization"
          data-testid="account-create-org-open"
          onClick={() => {
            subview?.open({
              title: "Create organization",
              content: (
                <CreateOrgForm
                  onCancel={() => {
                    subview.close();
                  }}
                  onDone={() => {
                    subview.close();
                  }}
                />
              ),
            });
          }}
        />
      }
    >
      {isLoading ? (
        <SettingsLoading />
      ) : !orgs || orgs.length === 0 ? null : (
        <SettingsTable columns={ORG_COLUMNS}>
          {orderedOrgs.map((org) => {
            // An accepted deletion leaves nothing to open or reorder; a
            // blocked one stays openable so its Danger zone can resubmit.
            const deleting = org.deletion?.state === "deleting";
            return (
              // The row IS the link — a separate underlined slug inside a
              // clickable row gave one action two affordances.
              <TableRow
                key={org.id}
                data-testid="account-org-row"
                className={deleting ? undefined : "cursor-pointer"}
                {...(deleting
                  ? {}
                  : rowActivation(() => {
                      openOrgSettings(org.slug);
                    }))}
                {...(!reorder.isPending && !deleting ? dnd.getItemProps(org.id) : {})}
              >
                <TableCell className="mono name" data-testid="account-org-link">
                  <span className="flex items-center gap-2">
                    <GripVertical
                      aria-hidden
                      className={`size-4 shrink-0 text-t3 ${deleting ? "" : "cursor-grab"}`}
                    />
                    <OrgLogo
                      slug={org.slug}
                      logo={org.logo}
                      testId={`account-org-logo-${org.id}`}
                    />
                    {org.slug}
                    {org.deletion ? (
                      <HardDeletionStatusLabel
                        deletion={org.deletion}
                        deletingTestId="account-org-deleting"
                        blockedTestId="account-org-deletion-blocked"
                      />
                    ) : null}
                  </span>
                </TableCell>
                {/* Plain text, not chips: role and type are attributes of every
                  row, so a pill on all of them marks nothing. */}
                <TableCell className="capitalize text-[var(--t3)]">{org.role}</TableCell>
                <TableCell className="text-end text-[var(--t3)]">
                  {org.isPersonal ? (
                    <Tooltip>
                      <TooltipTrigger
                        render={
                          <span className="cursor-help underline decoration-dotted underline-offset-4" />
                        }
                      >
                        Personal
                      </TooltipTrigger>
                      <TooltipContent side="left" align="center">
                        You&rsquo;re the only member. Invite someone to make it shared.
                      </TooltipContent>
                    </Tooltip>
                  ) : (
                    "Shared"
                  )}
                </TableCell>
              </TableRow>
            );
          })}
        </SettingsTable>
      )}
      <AbandonedHooksNotice
        outcomes={deletionOutcomes ?? []}
        testId="account-org-deletion-abandoned-hooks"
      />
    </SettingsSection>
  );
}

/** Self-contained so it owns its form state while mounted as a modal subview. */
function CreateOrgForm({ onDone, onCancel }: { onDone: () => void; onCancel: () => void }) {
  const hosted = trpc.account.hostedKbs.useQuery();
  const [custody, setCustody] = useState<"hosted" | "external">("hosted");
  const [kbsUrl, setKbsUrl] = useState("");
  const [anchor, setAnchor] = useState("");

  const utils = trpc.useUtils();
  const [slug, setSlug] = useState("");
  const [error, setError] = useState<string | null>(null);
  const submission = useEditorSubmission("account-create-org");
  const pending = submission.asyncProps["data-async"] === "saving";

  const createMut = trpc.account.create.useMutation({
    onSuccess: async (created) => {
      if (created.warning)
        toast.warning(
          "Organization created. KBS key not registered; open organization settings to finish setup.",
        );
      else toast.success("Organization created");
      await Promise.all([utils.account.listMine.invalidate(), utils.project.list.invalidate()]);
      if (submission.matches()) onDone();
    },
    onError: (e) => {
      setError(e.message);
    },
  });

  function submit(e: React.SyntheticEvent<HTMLFormElement>): void {
    e.preventDefault();
    if (pending || hosted.isLoading) return;
    const parsed = accountSlugFieldSchema().safeParse(normalizeAccountSlug(slug));
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? "Invalid slug");
      return;
    }
    setError(null);
    try {
      const kbs = hosted.data?.enabled
        ? custody === "hosted"
          ? { kind: "hosted" as const }
          : {
              kind: "external" as const,
              url: kbsUrlSchema.parse(kbsUrl),
              trustAnchor: kbsTrustAnchorSchema.parse(JSON.parse(anchor)),
            }
        : undefined;
      submission.submit(() => createMut.mutateAsync({ slug: parsed.data, kbs }));
    } catch {
      setError("Enter an HTTPS KBS URL and a public P-256 trust-anchor JWK.");
    }
  }

  return (
    <form onSubmit={submit} className="settings-col flex flex-col">
      <SettingsRow
        label="Slug"
        htmlFor="new-org-slug"
        description="Your organization's URL. Starts with a letter; lowercase letters, digits and single hyphens, up to 63 characters."
      >
        <InlineEdit
          id="new-org-slug"
          value={slug}
          onChange={(value) => {
            submission.changed();
            setSlug(value);
          }}
          {...submission.asyncProps}
          placeholder="my-org"
          ariaLabel="Slug"
          data-testid="account-create-org-slug"
        />
      </SettingsRow>
      {hosted.data?.enabled ? (
        <>
          <SettingsRow
            label="Key custody"
            description="Choose who holds your organization's account key."
          >
            <ToggleGroup
              aria-label="Key custody"
              value={[custody]}
              onValueChange={(values) => {
                // Pressing the selected segment reports an empty set; keep it.
                const value = values.at(-1);
                if ((value === "hosted" || value === "external") && value !== custody) {
                  submission.changed();
                  setCustody(value);
                }
              }}
              {...submission.asyncProps}
              data-testid="account-create-org-custody"
            >
              <ToggleGroupItem value="hosted">unc KBS</ToggleGroupItem>
              <ToggleGroupItem value="external">Your own KBS</ToggleGroupItem>
            </ToggleGroup>
          </SettingsRow>
          {custody === "external" ? (
            <>
              <SettingsRow label="KBS URL" htmlFor="new-org-kbs-url">
                <InlineEdit
                  id="new-org-kbs-url"
                  value={kbsUrl}
                  onChange={(value) => {
                    submission.changed();
                    setKbsUrl(value);
                  }}
                  placeholder="https://kbs.example.com"
                  {...submission.asyncProps}
                  ariaLabel="KBS URL"
                />
              </SettingsRow>
              <SettingsRow
                label="Trust anchor"
                htmlFor="new-org-kbs-anchor"
                description="Public P-256 JWK of your Trustee attestation service."
              >
                <textarea
                  id="new-org-kbs-anchor"
                  className="field min-h-28 text-13 font-mono"
                  value={anchor}
                  onChange={(event) => {
                    submission.changed();
                    setAnchor(event.target.value);
                  }}
                  {...submission.asyncProps}
                />
              </SettingsRow>
            </>
          ) : (
            <p className="text-13 text-t3">
              unc provisions the account key with its hosted Trustee KBS.
            </p>
          )}
        </>
      ) : null}
      {error ? <p className="text-13 text-[var(--tone-error)]">{error}</p> : null}
      <SettingsFormActions
        submitLabel="Create organization"
        onCancel={() => {
          submission.changed();
          onCancel();
        }}
        pending={pending}
        disabled={slug.trim().length === 0 || hosted.isLoading}
        submitTestId="account-create-org-submit"
      />
    </form>
  );
}
