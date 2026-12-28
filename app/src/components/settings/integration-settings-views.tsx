"use client";

import { AsyncWriteQueue, type AsyncWriteResult } from "@/lib/async-write-queue";
import type { AsyncValueSource } from "@/lib/async-value-core";
import { useAsyncControl, useAsyncWrite } from "@/hooks/use-async-control";
import { bindRejectionMessage, type SlackBindingPairCheck } from "@/lib/slack-binding-pair";
import { slackWriteWarningCopy, type SlackWriteWarningCode } from "@/lib/slack-write-warnings";
import { useEditorSubmission } from "@/hooks/use-editor-submission";
import { PendingIcon } from "@/components/ui/pending-icon";

import {
  runtimeChoiceLabel,
  type RuntimeChoice,
  type RuntimePresentation,
} from "@/lib/runtime-choice";

import { PillsInput, type PillInputItem } from "@/components/pills-input";
import { errorDetail, errorText } from "@/lib/error-text";
import { GithubIcon, GitlabIcon } from "@/components/icons/forge";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

import { Activity, Check, RefreshCw, Trash2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";

import { AccountMcpServerForm, type McpServerFormInput } from "@/components/project-settings-mcps";
import { NoRuntimeAvailable, NoRuntimeOptions } from "./no-runtime-available";
import type { SlackBindingRuntimeProjection } from "@/server/integrations/slack/provider-storage";
import { SlackRequestUrlsSection } from "@/components/settings/slack-setup";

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
import { Checkbox } from "@/components/ui/checkbox";
import { InlineEdit } from "@/components/ui/inline-edit";
import { InlineSaveCheck } from "@/components/ui/inline-save-check";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  SettingsDetailRow,
  SettingsExpandChevron,
  rowActivation,
  SettingsAddButton,
  SettingsAttentionCallout,
  SettingsEmpty,
  SettingsFormActions,
  SettingsLoading,
  SettingsRow,
  SettingsSection,
  SettingsTable,
} from "@/components/ui/settings";
import { Spinner } from "@/components/ui/spinner";
import { Switch } from "@/components/ui/switch";
import { TableCell, TableRow } from "@/components/ui/table";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { ControlHint } from "@/components/ui/control-hint";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { gitlabAccessCanPush } from "@/lib/gitlab-bot";
import { SLACK_RATE_LIMIT_RECENCY_MS } from "@/lib/slack-rate-limit";
import { cn } from "@/lib/utils";
import type { GitlabBotMembership, GitlabBotTokenKind } from "@/server/db/json-types";
import type { AccountIntegrationStatus, SlackBindingStatus } from "@/server/trpc/routers/directory";

export type IntegrationProvider = "slack" | "mcp" | "github_app" | "gitlab_bot";
export type IntegrationAccessMode = "all_projects" | "selected_projects";
export type IntegrationStatusCode =
  | AccountIntegrationStatus
  | "binding_disabled"
  | "binding_unconfigured"
  /** Derived, like the two above: `account_integrations.status` is the
   *  CREDENTIAL verdict and is legitimately `connected` here — the token works.
   *  It says nothing about whether Slack can reach unc, which is the other half
   *  of a working connection and the half an unfinished install is missing. */
  | "setup_incomplete";

export interface IntegrationProjectOption {
  id: string;
  slug: string;
  description?: string | null;
  /** The project's repository; null for a repo-less project. */
  repoUrl?: string | null;
  runtimes?: readonly RuntimeChoice[];
  workflows?: readonly SelectOption[];
}

export interface SelectOption extends Partial<RuntimePresentation> {
  id: string;
  name: string;
}

export interface SlackProjectBindingView extends SlackBindingRuntimeProjection {
  projectId: string;
  projectSlug: string;
  workflowId: string;
  workflowName: string;
  taskNotificationsEnabled: boolean;
  bindingRevision: number;
  status?: SlackBindingStatus;
  disabled: boolean;
  /** The name-collision scan is per binding: it compares this project's roles
   *  against the workspace roster, so two projects on one workspace differ. */
  rosterScanState: "pending" | "running" | "done" | "error";
  rosterScanCompletedAt: Date | null;
  rosterScanError: string | null;
  rosterScanTruncated: boolean;
  rosterWarnings: readonly Readonly<{
    roleName: string;
    workspaceName: string;
    kind: "user" | "usergroup";
    match: "exact" | "prefix";
  }>[];
  rosterWarningsOverflow: number;
}

interface IntegrationBaseView {
  id: string;
  status: IntegrationStatusCode;
  selectedProjectCount: number;
  totalProjectCount: number;
  accessRevision: number;
}

export function formatIntegrationDateTime(date: Date): string {
  return new Intl.DateTimeFormat(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}

export { bindRejectionMessage } from "@/lib/slack-binding-pair";

export function SlackRotationSafetyNotice() {
  return (
    <>
      Rotation atomically replaces both the bot token and signing secret, resets stale app and
      self-identity state, and discards the entire previous collision result—including warnings,
      overflow, truncation, timestamps, and errors. It re-enables the workspace only after Slack
      validates the replacement bot identity. Runtime and workflow routing do not change.
    </>
  );
}

export function SlackDisconnectSafetyNotice() {
  return (
    <>
      Disconnect disables every project binding. Live Slack conversations are completed, while unc
      history is retained. Remote Slack canvases may remain until a later reconnect or cleanup
      succeeds.
    </>
  );
}

/**
 * Rate-limit state is the INSTALLATION's: `rateLimitedAt` and
 * `rateLimitedMinute` live on `slack_installation_secrets`, so one workspace
 * reports one envelope no matter how many projects use it.
 */
export function slackRateLimitDisplay(installation: {
  rateLimitedAt: Date | null;
  rateLimitedMinute: number | null;
  recentlyRateLimited: boolean;
}): { label: string; description: string } {
  if (!installation.rateLimitedAt) {
    return {
      label: "No rate limit recorded",
      description: "No Events API rate-limit envelope has been recorded for this workspace.",
    };
  }
  const recorded = `${formatIntegrationDateTime(installation.rateLimitedAt)}${installation.rateLimitedMinute != null ? ` · minute ${String(installation.rateLimitedMinute)}` : ""}`;
  if (installation.recentlyRateLimited) {
    return { label: "Recently rate-limited", description: recorded };
  }
  const windowMinutes = SLACK_RATE_LIMIT_RECENCY_MS / 60_000;
  return {
    label: "Historical rate limit",
    description: `${recorded} · historical observation outside the ${String(windowMinutes)}-minute recency window`,
  };
}

/** Whether Slack has ever delivered a verified event to this installation. */
export type SlackEventsView =
  | { status: "never_received" }
  | { status: "received"; at: Date; type: string; channelId: string | null };

/** The installation's latest observed Result card write; null on the list row. */
export type SlackResultCardsView =
  | { status: "none_observed" }
  | { status: "clean"; at: Date }
  | { status: "warned"; at: Date; warnings: SlackWriteWarningCode[] };

export interface SlackAccountIntegrationView extends IntegrationBaseView {
  provider: "slack";
  workspaceId: string;
  workspaceName: string | null;
  externalPublicOrigin: string | null;
  events: SlackEventsView;
  resultCards: SlackResultCardsView | null;
  healthCheckedAt: Date | null;
  healthError: string | null;
  rateLimit: { label: string; description: string };
  selfServeClaimEnabled: boolean;
  defaultProjectId: string | null;
  defaultProjectSlug: string | null;
  bindings: readonly SlackProjectBindingView[];
}

export interface McpAccountIntegrationView extends IntegrationBaseView {
  transport?: "http" | "stdio";
  command?: "npx" | "uvx" | null;
  package?: string | null;
  args?: string[] | null;
  env?: { name: string; last4: string | null }[];
  accountId: string;
  bearerToken: { last4: string | null } | null;
  staticHeaders: { name: string; last4: string | null }[];
  provider: "mcp";
  alias: string;
  url: string;
  authType: "none" | "bearer" | "oauth";
  oauthClientId: string | null;
  oauthScopes: string | null;
  accessMode: IntegrationAccessMode;
  selectedProjectIds: readonly string[];
  lifecycleRevision?: number;
}

export interface GitlabInstanceIntegrationView extends IntegrationBaseView {
  provider: "gitlab_instance";
  host: string;
  applicationId: string;
  secretLast4: string | null;
  readOnly: boolean;
}

export interface GithubAppIntegrationView extends IntegrationBaseView {
  provider: "github_app";
  installationId: string;
  /** Required events/permissions the App lacks, from its last capability snapshot. */
  missingCapabilities?: { events: readonly string[]; permissions: readonly string[] } | null;
  /** The App's own Permissions & events page; null until the App's owner is known. */
  appPermissionsUrl?: string | null;
  targetLogin: string;
  targetType: "User" | "Organization";
  repositorySelection: "all" | "selected";
  repoCount: number;
  suspendedAt: string | null;
  coverageSyncedAt: string | null;
  /** Display name of the binder; null once that user is gone. */
  boundBy: string | null;
  settingsUrl: string;
  accessMode: IntegrationAccessMode;
  selectedProjectIds: readonly string[];
  /** Covered repository full names, sorted. Empty on list rows. */
  repositories: readonly string[];
}

export interface GitlabBotIntegrationView extends IntegrationBaseView {
  provider: "gitlab_bot";
  host: string;
  botUserId: string;
  botLogin: string;
  tokenKind: GitlabBotTokenKind;
  tokenExpiresAt: string | null;
  tokenLast4: string | null;
  coverageRefreshedAt: string;
  /** Every direct membership at any level, sorted by path. */
  namespaces: readonly GitlabBotMembership[];
  accessMode: IntegrationAccessMode;
  selectedProjectIds: readonly string[];
}

/** `accountGitPat` status: credential health first, then per-repository GitLab membership. */
export type GitPatStatus =
  | "verified"
  | "partially_verified"
  | "membership_expired"
  | "expired"
  | "unhealthy"
  | "unverified"
  | "disabled";

/**
 * A row of the member-safe `accountGitPat.list`: provider and health only.
 * Owner, host, suffix and grants come from the admin detail on open.
 */
export interface GitPatIntegrationView {
  id: string;
  provider: "git_pat";
  gitProvider: "github" | "gitlab" | null;
  status: GitPatStatus;
}

export type AccountIntegrationView =
  | SlackAccountIntegrationView
  | McpAccountIntegrationView
  | GitlabInstanceIntegrationView
  | GithubAppIntegrationView
  | GitlabBotIntegrationView
  | GitPatIntegrationView;

/** "GitHub PAT", "GitLab PAT", or "Git PAT" when the stored provider is unreadable. */
export function gitPatName(gitProvider: "github" | "gitlab" | null): string {
  return gitProvider === "github"
    ? "GitHub PAT"
    : gitProvider === "gitlab"
      ? "GitLab PAT"
      : "Git PAT";
}

/** A short non-secret handle that tells same-provider tokens apart. */
export function gitPatShortId(id: string): string {
  return id.replace(/-/g, "").slice(0, 8);
}

export function gitPatStatusPresentation(status: GitPatStatus): {
  label: string;
  tone: "active" | "attention" | "error" | "inactive";
} {
  switch (status) {
    case "verified":
      return { label: "Verified", tone: "active" };
    case "partially_verified":
      return { label: "Partly verified", tone: "attention" };
    case "membership_expired":
      return { label: "Membership expired", tone: "error" };
    case "expired":
      return { label: "Token expired", tone: "error" };
    case "unhealthy":
      return { label: "Check failed", tone: "error" };
    case "unverified":
      return { label: "Not verified", tone: "inactive" };
    case "disabled":
      return { label: "Disabled", tone: "inactive" };
  }
}

export function GitPatStatusChip({
  status,
  className,
}: {
  status: GitPatStatus;
  className?: string;
}) {
  const view = gitPatStatusPresentation(status);
  return <span className={cn("chip", view.tone, className)}>{view.label}</span>;
}

export interface AccessRemovalPreview {
  accountIntegrationId: string;
  projectId: string;
  projectSlug: string;
  provider: IntegrationProvider;
  accessRevision: number;
  openSlackConversationCount: number;
  willDisableBinding: boolean;
  losesSlackTools: boolean;
  losesMcpTools: boolean;
  losesGithubAppTokens: boolean;
  stopsNewSlackConversations: boolean;
}

/**
 * A project whose attached remotes would stop matching a Git PAT. Potential
 * coverage only: another integration can still cover the same remotes.
 */
export interface GitPatAccessImpact {
  kind: "git_pat";
  projectId: string;
  projectSlug: string;
  remotes: readonly { remoteId: string; remoteName: string; repoUrl: string }[];
}

export type AccessImpact = AccessRemovalPreview | GitPatAccessImpact;

export interface SlackBindingInput {
  projectId: string;
  runtimeId: string;
  workflowId: string;
  taskNotificationsEnabled: boolean;
}

type SlackBindingPatch = Partial<Omit<SlackBindingInput, "projectId">>;
type SlackBindingSnapshot = Pick<
  SlackProjectBindingView,
  "runtimeId" | "workflowId" | "taskNotificationsEnabled" | "bindingRevision"
>;
interface SlackBindingActivation {
  expectedRuntimeId: string;
  expectedWorkflowId: string;
}

export class StaleIntegrationAccessError extends Error {
  constructor() {
    super("stale_integration_access");
    this.name = "StaleIntegrationAccessError";
  }
}

/**
 * An access write whose outcome is not known, already checked against a
 * current read. Its message is the whole report: nothing claims the write
 * failed or did not happen.
 */
export class UnconfirmedIntegrationAccessError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "UnconfirmedIntegrationAccessError";
  }
}

export class SlackBindingConfigurationError extends Error {
  constructor() {
    super("slack_binding_configuration_required");
    this.name = "SlackBindingConfigurationError";
  }
}

export interface SlackDetailActions {
  checkHealth: () => Promise<void>;
  rotateCredentials: (input: { botToken: string; signingSecret: string }) => Promise<void>;
  updateBinding: (
    projectId: string,
    bindingRevision: number,
    input: SlackBindingPatch,
    reenable: false | SlackBindingActivation,
  ) => Promise<void>;
  checkPair: (
    projectId: string,
    runtimeId: string,
    workflowId: string,
  ) => Promise<SlackBindingPairCheck>;
  bindingSource: (projectId: string) => {
    source: AsyncValueSource<SlackBindingSnapshot>;
    confirm: () => Promise<void>;
  };
  loadProjectOptions: (projectId: string) => Promise<{
    runtimes: readonly RuntimeChoice[];
    workflows: readonly SelectOption[];
  }>;
  addProject: (input: SlackBindingInput) => Promise<void>;
  previewRemoval: (projectId: string) => Promise<AccessRemovalPreview>;
  confirmRemoval: (preview: AccessRemovalPreview) => Promise<void>;
  disconnect: () => Promise<void>;
}

type SlackBindingOptions = Awaited<ReturnType<SlackDetailActions["loadProjectOptions"]>>;
interface SlackAddDraft {
  input: SlackBindingInput;
  options: SlackBindingOptions;
}
interface SlackBindingCarryover {
  patch: SlackBindingPatch;
  options: SlackBindingOptions;
}
type SlackRemoval = { binding: SlackProjectBindingView } & (
  | { stage: "previewing"; preview: null }
  | { stage: "ready" | "removing" | "stale"; preview: AccessRemovalPreview }
);

export interface McpDetailActions {
  checkHealth?: () => Promise<void>;
  /** Supplies the latest authoritative access policy when an edit dispatches. */
  accessSource: IntegrationAccessSource;
  previewAccess: (input: {
    mode: IntegrationAccessMode;
    projectIds: readonly string[];
  }) => Promise<{
    accessRevision: number;
    /** Set by sources whose writes also fence on a lifecycle revision (Git PATs). */
    lifecycleRevision?: number;
    affected: readonly AccessImpact[];
  }>;
  /**
   * `stillShown`, under strict review, says whether the picker the choice was
   * made in is still on screen and unlocked; a source that awaits its own
   * checks reads it again before sending.
   */
  saveAccess: (
    input: {
      mode: IntegrationAccessMode;
      projectIds: readonly string[];
      accessRevision: number;
      lifecycleRevision?: number;
    },
    stillShown?: () => boolean,
  ) => Promise<void>;
  connectOAuth: () => Promise<void>;
  revokeOAuth: () => Promise<void>;
  reconnectIntegration: () => Promise<void>;
  editServer: (input: McpServerFormInput) => Promise<void>;
  disconnect: () => Promise<void>;
  removeServer: () => Promise<void>;
}

// No default-project column: it is one connection's routing detail, it is only
// ever set for Slack, and carrying it here cost the row more width than it had
// — the action column was scrolling off. It is read and changed on the
// connection itself, under "Where new work starts".
const ACCOUNT_COLUMNS = [
  { key: "integration", label: "Integration", className: "w-full" },
  { key: "health", label: "Health", className: "w-px whitespace-nowrap" },
  { key: "access", label: "Project access", className: "w-px whitespace-nowrap" },
] as const;

/** What activating a row does, for a screen reader that cannot see the chip
 *  saying the install never finished. */
function integrationRowActionLabel(integration: AccountIntegrationView): string {
  if (integration.provider === "git_pat")
    return `Manage ${gitPatName(integration.gitProvider)} ${gitPatShortId(integration.id)}`;
  const name =
    integration.provider === "slack"
      ? `Slack ${integration.workspaceName ?? integration.workspaceId}`
      : integration.provider === "gitlab_instance"
        ? `GitLab instance ${integration.host}`
        : integration.provider === "github_app"
          ? `GitHub App ${integration.targetLogin}`
          : integration.provider === "gitlab_bot"
            ? `GitLab bot @${integration.botLogin}`
            : integration.alias;
  return integration.status === "setup_incomplete"
    ? `Continue setting up ${name}`
    : `Manage ${name}`;
}

const PROJECT_COLUMNS = [
  { key: "integration", label: "Integration", className: "w-full" },
  { key: "status", label: "Status", className: "w-px whitespace-nowrap" },
] as const;

export function integrationStatusPresentation(
  status: IntegrationStatusCode,
  provider?: IntegrationProvider | "gitlab_instance",
): {
  label: string;
  tone: string;
  reason: string | null;
} {
  if (provider === "github_app" && status === "connected")
    return { label: "Active", tone: "active", reason: null };
  if (provider === "github_app" && status === "uninstalled")
    return {
      label: "Uninstalled",
      tone: "error",
      reason: "Uninstalled on GitHub. Projects can't use it. Remove it, or install the App again.",
    };
  switch (status) {
    case "connected":
      return { label: "Connected", tone: "active", reason: null };
    case "unchecked":
      return {
        label: "Not checked",
        tone: "inactive",
        reason:
          "No connection check has finished yet. An admin can check it in organization settings.",
      };
    case "credentials_invalid":
      return {
        label: "Credentials invalid",
        tone: "error",
        reason:
          "The provider rejected the saved credentials. An admin reconnects it in organization settings.",
      };
    case "oauth_disconnected":
      return {
        label: "Reconnect",
        tone: "attention",
        reason:
          "The OAuth connection is missing or expired. An admin reconnects it in organization settings.",
      };
    case "uninstalled":
      return {
        label: "Uninstalled",
        tone: "error",
        reason:
          "The provider app was uninstalled. Nothing is sent or received until an admin reconnects it.",
      };
    case "suspended":
      return {
        label: "Suspended",
        tone: "attention",
        reason:
          "GitHub suspended this installation. unc gets no tokens for it, so projects can't use it. Unsuspend it on GitHub.",
      };
    case "sync_failed":
      return {
        label: "Sync failed",
        tone: "error",
        reason:
          "unc could not read this installation's repositories from GitHub. It covers no repositories until Refresh coverage succeeds.",
      };
    case "tokens_revoked":
      return {
        label: "Credentials revoked",
        tone: "error",
        reason:
          "The provider revoked this connection's credentials. An admin reconnects it in organization settings.",
      };
    case "token_expired":
      return {
        label: "Token expired",
        tone: "error",
        reason:
          "GitLab rejected the bot token or it passed its expiry date. The bot covers no repositories until an admin adds it again with a new token.",
      };
    case "disconnected":
      return {
        label: "Disconnected",
        tone: "error",
        reason: "An admin disconnected this connection. Nothing is sent or received.",
      };
    case "binding_disabled":
      return {
        label: "Project binding disabled",
        tone: "attention",
        reason:
          "This project still has access, but its Slack binding is disabled. An admin can re-enable it in organization settings.",
      };
    case "binding_unconfigured":
      return {
        label: "Project setup required",
        tone: "attention",
        reason:
          "This project has access, but Slack needs a runtime and workflow before it can receive work.",
      };
    case "setup_incomplete":
      return {
        // One word, and no wider than "Not checked" above it. The Health column
        // sits between a capped URL and the action button with no slack left in
        // the row: a two-word chip here pushed the whole table into horizontal
        // scroll and cut the action off.
        label: "Incomplete",
        tone: "attention",
        reason:
          "Slack has never delivered an event to this workspace, so its install was never finished. An admin continues it in organization settings.",
      };
  }
}

export function StatusChip({
  status,
  provider,
}: {
  status: IntegrationStatusCode;
  provider?: IntegrationProvider | "gitlab_instance";
}) {
  const view = integrationStatusPresentation(status, provider);
  return <span className={`chip ${view.tone}`}>{view.label}</span>;
}

/**
 * Host-injected blocked-work status. It receives the healthy chip and renders
 * either that chip or a Degraded chip in its place — the pure views hold no
 * query of their own.
 */
export type FailureStatusSlot = (healthyChip: React.ReactNode) => React.ReactNode;

/**
 * The status chip, or Degraded in its place. Only a healthy ("Active",
 * "Connected") or never-checked chip yields: blocked work proves the connection
 * was used and refused, which says more than either. An attention or error
 * status (Suspended, Reconnect, Uninstalled, Credentials invalid…) names a
 * specific condition with its own fix — usually why the work is refused — so
 * it keeps the slot.
 */
export function IntegrationStatus({
  status,
  provider,
  failureStatus,
}: {
  status: IntegrationStatusCode;
  provider?: IntegrationProvider | "gitlab_instance";
  failureStatus?: FailureStatusSlot;
}) {
  const chip = <StatusChip status={status} provider={provider} />;
  const { tone } = integrationStatusPresentation(status, provider);
  return failureStatus && (tone === "active" || tone === "inactive") ? failureStatus(chip) : chip;
}

/** Pushable paths with descendants covered by a parent group omitted. */
export function gitlabBotPushablePaths(namespaces: readonly GitlabBotMembership[]): string[] {
  const pushable = namespaces.filter((entry) => gitlabAccessCanPush(entry.accessLevel));
  return pushable
    .filter(
      (entry) =>
        !pushable.some(
          (other) =>
            other !== entry && other.kind === "group" && entry.path.startsWith(`${other.path}/`),
        ),
    )
    .map((entry) => entry.path);
}

/** "host · team, other/app +2": the top-level paths the bot can push to. */
export function gitlabBotSubtitle(integration: {
  host: string;
  namespaces: readonly GitlabBotMembership[];
}): string {
  const paths = gitlabBotPushablePaths(integration.namespaces);
  if (paths.length === 0) return `${integration.host} · no namespaces it can push to`;
  const shown = paths.slice(0, 2);
  const more = paths.length > 2 ? ` +${String(paths.length - 2)}` : "";
  return `${integration.host} · ${shown.join(", ")}${more}`;
}

function abbreviatedApplicationId(applicationId: string): string {
  return applicationId.length > 16
    ? `${applicationId.slice(0, 8)}…${applicationId.slice(-4)}`
    : applicationId;
}

/** "12 selected repositories", "1 selected repository" or "All repositories (40)". */
export function githubAppRepositorySummary(integration: {
  repositorySelection: "all" | "selected";
  repoCount: number;
}): string {
  if (integration.repositorySelection === "all")
    return `All repositories (${String(integration.repoCount)})`;
  return integration.repoCount === 1
    ? "1 selected repository"
    : `${String(integration.repoCount)} selected repositories`;
}

/** "events a, b and permissions c:read", or null when the App lacks nothing. */
export function githubAppCapabilityGap(
  integration: Pick<GithubAppIntegrationView, "missingCapabilities">,
): string | null {
  const missing = integration.missingCapabilities;
  const parts = [
    missing?.events.length ? `events ${missing.events.join(", ")}` : null,
    missing?.permissions.length ? `permissions ${missing.permissions.join(", ")}` : null,
  ].filter((part) => part !== null);
  return parts.length ? parts.join(" and ") : null;
}

/** Links inside a clickable list row must not also open the row. */
function stopRowActivation(event: React.SyntheticEvent): void {
  event.stopPropagation();
}

/**
 * What the App lacks and where to fix it. Events and permissions are edited on
 * the App's own settings page — the installation page cannot change them — and
 * the installation owner then accepts the new permissions there.
 */
export function GithubAppCapabilityWarning({
  integration,
}: {
  integration: Pick<
    GithubAppIntegrationView,
    "missingCapabilities" | "appPermissionsUrl" | "settingsUrl"
  >;
}) {
  const gap = githubAppCapabilityGap(integration);
  if (!gap) return null;
  const link = "underline underline-offset-2";
  return (
    <>
      Your GitHub App is missing {gap}. Add them under the App&apos;s{" "}
      {integration.appPermissionsUrl ? (
        <a
          className={link}
          href={integration.appPermissionsUrl}
          target="_blank"
          rel="noreferrer"
          onClick={stopRowActivation}
          onKeyDown={stopRowActivation}
          data-testid="settings-github-app-permissions-link"
        >
          Permissions &amp; events
        </a>
      ) : (
        "Permissions & events"
      )}
      , then accept the new permissions on the{" "}
      <a
        className={link}
        href={integration.settingsUrl}
        target="_blank"
        rel="noreferrer"
        onClick={stopRowActivation}
        onKeyDown={stopRowActivation}
        data-testid="settings-github-app-installation-link"
      >
        installation
      </a>
      .
    </>
  );
}

export function GitPatIcon({
  gitProvider,
  className,
}: {
  gitProvider: "github" | "gitlab" | null;
  className: string;
}) {
  if (gitProvider === "github") return <GithubIcon className={className} />;
  if (gitProvider === "gitlab") return <GitlabIcon className={className} />;
  return (
    <span
      className={cn(
        "grid shrink-0 place-items-center rounded-6 bg-zinc-700 text-11 font-semibold text-white",
        className,
      )}
    >
      G
    </span>
  );
}

function ProviderIdentity({ integration }: { integration: AccountIntegrationView }) {
  if (integration.provider === "git_pat")
    return (
      <div className="flex min-w-0 items-center gap-2.5">
        <GitPatIcon gitProvider={integration.gitProvider} className="size-6 shrink-0" />
        {/* Wraps rather than truncates: the provider and the short ID are the
            only way to tell two tokens apart, so neither may be cut off. */}
        <span className="flex min-w-0 flex-col items-start">
          <span className="name min-w-0 whitespace-normal break-words">
            {gitPatName(integration.gitProvider)}
          </span>
          <span className="min-w-0 whitespace-normal text-12 text-[var(--t3)] wrap-anywhere">
            <span className="hidden sm:inline">Personal access token · </span>
            ID <span className="mono">{gitPatShortId(integration.id)}</span>
          </span>
          {/* Below `sm` the health chip moves here, so the Health column
              costs a PAT row no width on a phone. */}
          <GitPatStatusChip status={integration.status} className="mt-1 sm:hidden" />
        </span>
      </div>
    );
  if (integration.provider === "github_app") {
    const target = `${integration.targetLogin} (${integration.targetType === "Organization" ? "org" : "user"})`;
    return (
      <div className="flex min-w-0 items-center gap-2.5">
        <GithubIcon className="size-6 shrink-0" />
        <span className="flex min-w-0 flex-col">
          <span className="name truncate" title={`GitHub App · ${target}`}>
            <span className="hidden sm:inline">GitHub App · </span>
            {target}
          </span>
          <span className="flex min-w-0 flex-wrap items-center gap-x-1 text-12 text-[var(--t3)]">
            <span className="min-w-0 whitespace-normal break-words">
              {githubAppRepositorySummary(integration)}
            </span>
            {integration.boundBy ? (
              <>
                <span className="hidden sm:inline">·</span>
                <span className="min-w-0 whitespace-normal break-words">
                  bound by {integration.boundBy}
                </span>
              </>
            ) : null}
          </span>
          {githubAppCapabilityGap(integration) ? (
            <span
              className="min-w-0 whitespace-normal break-words text-12 text-[var(--tone-attention)]"
              role="status"
              data-testid="settings-github-app-capability-warning"
            >
              <GithubAppCapabilityWarning integration={integration} />
            </span>
          ) : null}
        </span>
      </div>
    );
  }
  if (integration.provider === "gitlab_bot")
    return (
      <div className="flex min-w-0 items-center gap-2.5">
        <GitlabIcon className="size-6 shrink-0" />
        <span className="flex min-w-0 flex-col">
          <span className="name min-w-0 whitespace-normal break-all">
            <span className="hidden sm:inline">GitLab bot · </span>@{integration.botLogin}
          </span>
          <span
            className="line-clamp-2 min-w-0 whitespace-normal break-words text-12 text-[var(--t3)]"
            title={gitlabBotSubtitle(integration)}
          >
            {gitlabBotSubtitle(integration)}
          </span>
        </span>
      </div>
    );
  if (integration.provider === "gitlab_instance")
    return (
      <div className="flex min-w-0 items-center gap-2.5">
        <GitlabIcon className="size-6 shrink-0" />
        <span className="flex min-w-0 flex-col">
          <span className="name truncate" title={`GitLab instance · ${integration.host}`}>
            <span className="hidden sm:inline">GitLab instance · </span>
            {integration.host}
          </span>
          {integration.readOnly ? (
            <span className="text-12 whitespace-normal text-[var(--t3)]">
              Operator-managed · read-only
            </span>
          ) : (
            <span className="flex min-w-0 flex-wrap items-center gap-x-1 text-12 text-[var(--t3)]">
              <span className="min-w-0 truncate" title={integration.applicationId}>
                OAuth app {abbreviatedApplicationId(integration.applicationId)}
              </span>
              <span className="hidden sm:inline">·</span>
              <span className="min-w-0 whitespace-normal">
                secret{" "}
                <span className="whitespace-nowrap">••••{integration.secretLast4 ?? ""}</span>
              </span>
            </span>
          )}
        </span>
      </div>
    );
  if (integration.provider === "slack") {
    return (
      <div className="flex min-w-0 items-center gap-2.5">
        <span className="grid size-6 shrink-0 place-items-center rounded-6 bg-[#4a154b] text-11 font-semibold text-white">
          SL
        </span>
        <span className="flex min-w-0 flex-col">
          <span className="name">Slack</span>
          <span className="truncate text-12 text-[var(--t3)]">
            {integration.workspaceName ? `${integration.workspaceName} · ` : null}
            <span className="mono">{integration.workspaceId}</span>
          </span>
        </span>
      </div>
    );
  }
  // Static headers on a "none" server are its credentials, so the row names no
  // auth type rather than imply none is sent.
  const auth =
    integration.authType === "none" && integration.staticHeaders.length > 0
      ? null
      : authLabel(integration.authType);
  const destination =
    integration.transport === "stdio"
      ? `${integration.command ?? ""} ${integration.package ?? ""}`
      : integration.url;
  return (
    <div className="flex min-w-0 items-center gap-2.5">
      <span className="grid size-6 shrink-0 place-items-center rounded-6 bg-zinc-700 text-11 font-semibold text-white">
        M
      </span>
      <span className="flex min-w-0 flex-col">
        <span className="mono name truncate">{integration.alias}</span>
        {/* No max-width of its own: the cell caps it. A fixed cap is a FLOOR on
            the column in auto table layout, which is what pushed the table past
            a phone viewport however few columns it had. */}
        <span className="truncate text-12 text-[var(--t3)]" title={destination}>
          {integration.transport === "stdio" || auth === null
            ? destination
            : `${destination} · ${auth}`}
        </span>
      </span>
    </div>
  );
}

/** "No token", the edit form's wording: static headers still authenticate a
 *  server whose type is "none" (an `Authorization` header is the common case),
 *  so it is never "No auth". */
function authLabel(authType: McpAccountIntegrationView["authType"]): string {
  if (authType === "oauth") return "OAuth";
  if (authType === "bearer") return "Bearer";
  return "No token";
}

export function AccountIntegrationListView({
  integrations,
  isLoading,
  canManage,
  onManage,
  onAddMcp,
  onConnectSlack,
  onAddGithubApp,
  onAddGitlabInstance,
  onAddGitlabBot,
  onAddGitPat,
  patListStatus,
  suppressEmpty = false,
  highlightedIntegrationId = null,
  renderFailureStatus,
}: {
  integrations: readonly AccountIntegrationView[];
  isLoading: boolean;
  canManage: boolean;
  /** The row a deep link focused; highlighted until the host clears it. */
  highlightedIntegrationId?: string | null;
  /** Degraded in place of the row's healthy chip; see `IntegrationStatus`. */
  renderFailureStatus?: (integrationId: string, healthyChip: React.ReactNode) => React.ReactNode;
  onManage: (integration: AccountIntegrationView) => void;
  onAddMcp: () => void;
  onConnectSlack: () => void;
  onAddGithubApp?: () => void;
  onAddGitlabInstance?: () => void;
  onAddGitlabBot?: () => void;
  onAddGitPat?: () => void;
  /** Loading or failure of the separate PAT list, shown without hiding native rows. */
  patListStatus?: React.ReactNode;
  /** The visible rows may be incomplete (PAT list loading or failed): no empty state. */
  suppressEmpty?: boolean;
}) {
  const opens = (integration: AccountIntegrationView): boolean =>
    canManage && !(integration.provider === "gitlab_instance" && integration.readOnly);
  return (
    <SettingsSection
      title="Integrations"
      description="Connected once for the organization. Projects use them through the access rule below."
      action={
        canManage ? (
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <SettingsAddButton label="Add integration" data-testid="settings-add-integration" />
              }
            />
            <DropdownMenuContent align="end">
              <DropdownMenuItem onClick={onConnectSlack} data-testid="settings-connect-slack">
                <span className="grid size-4 shrink-0 place-items-center rounded bg-[#4a154b] text-11 font-semibold text-white">
                  SL
                </span>
                Slack
              </DropdownMenuItem>
              <DropdownMenuItem onClick={onAddMcp} data-testid="settings-add-mcp">
                <span className="grid size-4 shrink-0 place-items-center rounded bg-zinc-700 text-11 font-semibold text-white">
                  M
                </span>
                MCP server
              </DropdownMenuItem>
              {onAddGithubApp ? (
                <DropdownMenuItem onClick={onAddGithubApp} data-testid="settings-add-github-app">
                  <GithubIcon className="size-4 shrink-0" />
                  GitHub App
                </DropdownMenuItem>
              ) : null}
              {onAddGitlabInstance ? (
                <DropdownMenuItem
                  onClick={onAddGitlabInstance}
                  data-testid="settings-add-gitlab-instance"
                >
                  <GitlabIcon className="size-4 shrink-0" />
                  GitLab instance
                </DropdownMenuItem>
              ) : null}
              {onAddGitlabBot ? (
                <DropdownMenuItem onClick={onAddGitlabBot} data-testid="settings-add-gitlab-bot">
                  <GitlabIcon className="size-4 shrink-0" />
                  GitLab bot
                </DropdownMenuItem>
              ) : null}
              {onAddGitPat ? (
                <DropdownMenuItem onClick={onAddGitPat} data-testid="settings-add-git-pat">
                  <GitPatIcon gitProvider={null} className="size-4 shrink-0 rounded text-11" />
                  Git personal access token
                </DropdownMenuItem>
              ) : null}
            </DropdownMenuContent>
          </DropdownMenu>
        ) : undefined
      }
      data-testid="settings-account-integrations"
    >
      {isLoading ? (
        <SettingsLoading />
      ) : integrations.length === 0 ? (
        suppressEmpty ? null : (
          <SettingsEmpty
            title="No integrations connected"
            description={
              canManage
                ? "Connect Slack, an MCP server, the GitHub App, a GitLab instance, a GitLab bot or a Git personal access token for this organization."
                : "An owner or admin can add integrations for this organization."
            }
          />
        )
      ) : (
        <SettingsTable
          columns={ACCOUNT_COLUMNS}
          className="tone-ink"
          data-testid="settings-account-integrations-table"
        >
          {/* The row IS the control. A trailing button column cost the table
              more width than it had, and every row had exactly one action, so
              the button was never a choice — it was a second place to click the
              thing already under the pointer. */}
          {integrations.map((integration) => (
            <TableRow
              key={integration.id}
              data-testid={`settings-integration-row-${integration.id}`}
              data-integration-id={integration.id}
              data-highlighted={highlightedIntegrationId === integration.id || undefined}
              className={cn(
                opens(integration) && "cursor-pointer",
                highlightedIntegrationId === integration.id && "bg-[var(--bubble)]",
              )}
              tabIndex={opens(integration) ? 0 : undefined}
              // `<tr role="button">` would cost the row its cell semantics, so
              // it stays a row and announces its one action instead.
              aria-label={opens(integration) ? integrationRowActionLabel(integration) : undefined}
              onClick={
                opens(integration)
                  ? () => {
                      onManage(integration);
                    }
                  : undefined
              }
              onKeyDown={
                opens(integration)
                  ? (event) => {
                      if (event.key !== "Enter" && event.key !== " ") return;
                      event.preventDefault();
                      onManage(integration);
                    }
                  : undefined
              }
            >
              {/* `max-w-0` is the CSS table truncation idiom: it drops this
                  cell's min-content floor to zero, so the identity yields and
                  the two chip columns — which cannot truncate — keep their
                  width. Without it the table cannot fit a phone viewport. */}
              <TableCell className="w-full max-w-0">
                <ProviderIdentity integration={integration} />
              </TableCell>
              <TableCell className="w-px whitespace-nowrap">
                {integration.provider === "gitlab_instance" ? (
                  <span className="chip active">Configured</span>
                ) : integration.provider === "git_pat" ? (
                  // No per-row failure query: the list stays one member-safe read.
                  <GitPatStatusChip status={integration.status} className="max-sm:hidden" />
                ) : (
                  <IntegrationStatus
                    status={integration.status}
                    provider={integration.provider}
                    failureStatus={
                      renderFailureStatus
                        ? (chip) => renderFailureStatus(integration.id, chip)
                        : undefined
                    }
                  />
                )}
              </TableCell>
              <TableCell className="w-px whitespace-nowrap">
                {/* The member-safe PAT list carries no grants; they are on Manage. */}
                {integration.provider === "git_pat" ? null : (
                  <span className="chip inactive pill whitespace-nowrap">
                    {integration.provider === "gitlab_instance"
                      ? "Sign-in only"
                      : (integration.provider === "mcp" ||
                            integration.provider === "github_app" ||
                            integration.provider === "gitlab_bot") &&
                          integration.accessMode === "all_projects"
                        ? "All projects"
                        : `${String(integration.selectedProjectCount)} of ${String(integration.totalProjectCount)} projects`}
                  </span>
                )}
              </TableCell>
            </TableRow>
          ))}
        </SettingsTable>
      )}
      {isLoading ? null : patListStatus}
    </SettingsSection>
  );
}

// Preserve a row’s queue when switching between the overview and a subview.
class SlackBindingQueues {
  private readonly queues = new Map<string, AsyncWriteQueue>();

  forProject(projectId: string): AsyncWriteQueue {
    const existing = this.queues.get(projectId);
    if (existing) return existing;
    const queue = new AsyncWriteQueue();
    this.queues.set(projectId, queue);
    return queue;
  }
}

export function SlackConnectionDetailView({
  integration,
  projects,
  actions,
  selfServeClaim,
  defaultProject,
  failureStatus,
  identities,
}: {
  integration: SlackAccountIntegrationView;
  projects: readonly IntegrationProjectOption[];
  actions: SlackDetailActions;
  selfServeClaim: {
    value: boolean;
    asyncProps: { "data-async": string };
    set: (enabled: boolean) => Promise<AsyncWriteResult>;
  };
  defaultProject: {
    value: string;
    asyncProps: { "data-async": string };
    set: (value: string) => Promise<AsyncWriteResult>;
  };
  failureStatus?: FailureStatusSlot;
  /** The workspace's user connections. A slot rather than a rendered child:
   *  this file is presentational, and that panel queries on its own. */
  identities?: React.ReactNode;
}) {
  const [mode, setMode] = useState<"overview" | "add" | "credentials">("overview");
  const [bindingDrafts, setBindingDrafts] = useState(
    () => new Map<string, SlackBindingCarryover>(),
  );
  const addSession = useRef(0);
  const [removal, setRemoval] = useState<SlackRemoval | null>(null);
  const removalRef = useRef<SlackRemoval | null>(null);
  const savingBindings = useRef(new Map<string, number>());
  const [bindingQueues] = useState(() => new SlackBindingQueues());
  const [savingProjectIds, setSavingProjectIds] = useState<ReadonlySet<string>>(() => new Set());
  const disconnected = integration.status === "disconnected";

  const run = async (work: () => Promise<void>, success: string): Promise<void> => {
    try {
      await work();
      toast.success(success);
    } catch (error) {
      // `bindRejectionMessage` passes anything it does not recognise straight
      // through, so an unmapped server code still beats a generic sentence.
      toast.error(
        error instanceof SlackBindingConfigurationError
          ? "Choose a runtime and workflow before adding this project."
          : errorText(error, "The integration could not be updated", bindRejectionMessage),
      );
      throw error;
    }
  };

  const selectRemoval = (next: SlackRemoval | null): void => {
    removalRef.current = next;
    setRemoval(next);
  };
  const isActiveRemoval = (request: SlackRemoval): boolean => removalRef.current === request;

  const clearBindingDraft = (projectId: string): void => {
    setBindingDrafts((drafts) => {
      if (!drafts.has(projectId)) return drafts;
      const next = new Map(drafts);
      next.delete(projectId);
      return next;
    });
  };

  // Register at enqueue time so removal excludes writes waiting behind a
  // routing check or another field.
  function beginBindingWrite(projectId: string): (() => void) | null {
    if (removalRef.current?.binding.projectId === projectId) return null;
    const pending = savingBindings.current;
    pending.set(projectId, (pending.get(projectId) ?? 0) + 1);
    setSavingProjectIds(new Set(pending.keys()));
    return () => {
      const remaining = (pending.get(projectId) ?? 1) - 1;
      if (remaining > 0) pending.set(projectId, remaining);
      else pending.delete(projectId);
      setSavingProjectIds(new Set(pending.keys()));
    };
  }

  const openRemoval = async (binding: SlackProjectBindingView): Promise<void> => {
    if (removalRef.current || savingBindings.current.has(binding.projectId)) return;
    const request: SlackRemoval = { binding, stage: "previewing", preview: null };
    selectRemoval(request);
    try {
      const preview = await actions.previewRemoval(binding.projectId);
      if (isActiveRemoval(request)) selectRemoval({ binding, stage: "ready", preview });
    } catch (error) {
      if (!isActiveRemoval(request)) return;
      toast.error(
        `Could not preview what stops for ${binding.projectSlug}: ${errorDetail(error)}. Nothing has been removed.`,
      );
      selectRemoval(null);
    }
  };

  const confirmRemoval = async (): Promise<void> => {
    const request = removalRef.current;
    if (request?.stage !== "ready") return;
    const { preview } = request;
    selectRemoval({ ...request, stage: "removing" });
    try {
      await actions.confirmRemoval(preview);
      toast.success(`${preview.projectSlug} removed`);
      clearBindingDraft(request.binding.projectId);
      selectRemoval(null);
    } catch (error) {
      if (error instanceof StaleIntegrationAccessError) {
        selectRemoval({ ...request, stage: "stale" });
      } else {
        selectRemoval(request);
        toast.error(
          `${preview.projectSlug} could not be removed: ${errorDetail(error)}. Nothing has changed.`,
        );
      }
    }
  };

  if (mode === "add") {
    const availableProjects = projects.filter(
      (project) => !integration.bindings.some((binding) => binding.projectId === project.id),
    );
    return (
      <SlackAddProjectForm
        projects={availableProjects}
        loadProjectOptions={actions.loadProjectOptions}
        onCancel={() => {
          addSession.current += 1;
          setMode("overview");
        }}
        onSubmit={async (input, matches, readDraft) => {
          const session = addSession.current;
          await run(() => actions.addProject(input), "Project added to Slack");
          if (session !== addSession.current) return;
          const draft = readDraft();
          // A different project is still an Add. Carry only fields that the
          // user changed for this newly added binding.
          if (draft.input.projectId !== input.projectId) return;
          if (!matches()) {
            const patch: SlackBindingPatch = {};
            if (draft.input.runtimeId && draft.input.runtimeId !== input.runtimeId)
              patch.runtimeId = draft.input.runtimeId;
            if (draft.input.workflowId && draft.input.workflowId !== input.workflowId)
              patch.workflowId = draft.input.workflowId;
            if (draft.input.taskNotificationsEnabled !== input.taskNotificationsEnabled)
              patch.taskNotificationsEnabled = draft.input.taskNotificationsEnabled;
            if (Object.keys(patch).length)
              setBindingDrafts((drafts) =>
                new Map(drafts).set(input.projectId, { patch, options: draft.options }),
              );
          }
          setMode("overview");
        }}
      />
    );
  }

  if (mode === "credentials") {
    return (
      <SlackCredentialForm
        onCancel={() => {
          setMode("overview");
        }}
        onSubmit={async (input, matches) => {
          await run(() => actions.rotateCredentials(input), "Slack credentials updated");
          if (matches()) setMode("overview");
        }}
      />
    );
  }

  return (
    <div className="flex flex-col gap-8" data-testid="settings-slack-detail">
      <SettingsSection title="Connection">
        <div className="settings-col">
          <SettingsRow label="Workspace">
            <span className="flex min-w-0 items-center gap-2 text-13">
              {integration.workspaceName ?? "Slack"}
              <span className="mono text-[var(--t3)]">{integration.workspaceId}</span>
            </span>
          </SettingsRow>
          <SettingsRow
            label="Connection status"
            // The chip alone never said WHY, or how stale the verdict is. Both
            // come from the same health check the button beside it re-runs.
            description={
              integration.healthError
                ? `Slack rejected the saved credentials: ${integration.healthError}`
                : integration.healthCheckedAt
                  ? `Last checked ${formatIntegrationDateTime(integration.healthCheckedAt)}`
                  : "Never checked"
            }
            data-testid="settings-slack-credentials-row"
          >
            <div className="flex flex-wrap items-center gap-2">
              <IntegrationStatus status={integration.status} failureStatus={failureStatus} />
              <IntegrationActionButton
                icon={Activity}
                run={() => run(actions.checkHealth, "Connection checked")}
                testId="settings-slack-health-check"
              >
                Check now
              </IntegrationActionButton>
              <button
                type="button"
                className={disconnected ? "btn btn-primary" : "btn btn-ghost"}
                onClick={() => {
                  setMode("credentials");
                }}
                data-testid="settings-slack-reconnect"
              >
                {disconnected ? "Reconnect" : "Rotate credentials"}
              </button>
            </div>
          </SettingsRow>
          {/* Slack has no reconnect-in-place: `reconnectIntegration` refuses it
              with `slack_reconnect_requires_credential_rotation`, because the
              token must be re-proved. So the disconnected state says what the
              one way back is, and what it does not bring back with it. */}
          {disconnected ? (
            <p className="text-13 text-t3" data-testid="settings-slack-disconnected-notice">
              This workspace is disconnected. Rotating its credentials reconnects it — the projects
              below stay disabled and are re-enabled one at a time afterwards.
            </p>
          ) : null}
          <SettingsRow
            label={integration.rateLimit.label}
            description={integration.rateLimit.description}
            data-testid="settings-slack-rate-limit-row"
          />
          <SettingsRow
            label={
              integration.events.status === "received"
                ? "Receiving events"
                : "No events received yet"
            }
            description={
              integration.events.status === "received"
                ? `Last event ${formatIntegrationDateTime(integration.events.at)} — ${integration.events.type}${integration.events.channelId ? ` in ${integration.events.channelId}` : ""}`
                : undefined
            }
            data-testid="settings-slack-events-row"
          />
          {integration.resultCards ? (
            <SettingsRow
              label={
                integration.resultCards.status === "none_observed"
                  ? "No Result card write observed yet"
                  : integration.resultCards.status === "clean"
                    ? "Last Result card write: no Slack warnings"
                    : "Last Result card write: Slack warned"
              }
              description={
                integration.resultCards.status === "none_observed"
                  ? undefined
                  : `Observed ${formatIntegrationDateTime(integration.resultCards.at)}${
                      integration.resultCards.status === "warned"
                        ? ` — ${slackWriteWarningCopy(integration.resultCards.warnings)}`
                        : ""
                    }`
              }
              data-testid="settings-slack-result-cards-row"
            />
          ) : null}
          <SettingsRow
            label="Self-serve claim"
            description="Workspace members may claim an unc account from Slack."
          >
            <Switch
              checked={selfServeClaim.value}
              {...selfServeClaim.asyncProps}
              onCheckedChange={(enabled) => {
                void selfServeClaim.set(enabled);
              }}
              aria-label="Slack self-serve claim"
              data-testid="settings-slack-self-serve-switch"
            />
          </SettingsRow>
        </div>
      </SettingsSection>

      <SettingsSection
        title="Projects"
        description="Which projects may use this workspace, and where their work lands."
        action={
          <button
            type="button"
            className="btn btn-ghost"
            onClick={() => {
              setMode("add");
            }}
          >
            Add project
          </button>
        }
      >
        <SettingsTable columns={SLACK_PROJECT_COLUMNS}>
          {integration.bindings.map((binding) => (
            <SlackBindingRow
              key={binding.projectId}
              binding={binding}
              draft={bindingDrafts.get(binding.projectId)}
              queue={bindingQueues.forProject(binding.projectId)}
              writePending={savingProjectIds.has(binding.projectId)}
              removing={
                removal?.binding.projectId === binding.projectId ? removal.stage : undefined
              }
              actions={actions}
              beginWrite={() => beginBindingWrite(binding.projectId)}
              onConsumeDraft={() => {
                clearBindingDraft(binding.projectId);
              }}
              onRemove={() => {
                void openRemoval(binding);
              }}
            />
          ))}
        </SettingsTable>
        <p className="mt-3 text-12 text-[var(--t3)]">
          Removing the last project is allowed. The workspace stays connected and reaches no
          project.
        </p>
      </SettingsSection>

      {/* One binding needs no picker: `grantProjectAccess` makes the first
          project the default, so the only selectable answer is already the
          answer. The section appears once a second project makes it a real
          choice. */}
      {integration.bindings.length > 1 ? (
        <SettingsSection
          title="Where new work starts"
          description="A reply goes back to its task's project. A conversation that continues nothing needs one project named here."
        >
          <div className="settings-col">
            <SettingsRow
              label="A new Slack conversation creates a task in"
              description="Leave this unset and unc refuses that message instead of picking a project for you."
            >
              <Select
                value={defaultProject.value}
                onValueChange={(value) => {
                  if (value) void defaultProject.set(value);
                }}
              >
                <SelectTrigger {...defaultProject.asyncProps}>
                  <SelectValue>
                    {(value: string) =>
                      value === "none"
                        ? "Not set"
                        : (integration.bindings.find((binding) => binding.projectId === value)
                            ?.projectSlug ?? "Not set")
                    }
                  </SelectValue>
                </SelectTrigger>
                <SelectContent align="end">
                  <SelectItem value="none">Not set</SelectItem>
                  {integration.bindings.map((binding) => (
                    <SelectItem key={binding.projectId} value={binding.projectId}>
                      {binding.projectSlug}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </SettingsRow>
          </div>
        </SettingsSection>
      ) : null}

      {identities}

      <SlackRequestUrlsSection
        integrationId={integration.id}
        externalPublicOrigin={integration.externalPublicOrigin}
      />

      {/* Nothing to offer on an already-disconnected workspace — the way out of
          that state is Reconnect, up in Connection. */}
      {disconnected ? null : (
        <SettingsSection
          title="Disconnect"
          // Says what disconnect IS — reversible, and not a delete. A workspace
          // cannot be removed: its tasks, messages, document bindings and
          // receipts reference the binding under `restrict` FKs, so removal
          // would mean destroying that history.
          description="Disconnecting stops every project from sending to or receiving from this workspace. It stays listed here and is reconnected by rotating its credentials; a workspace is never removed, because the work that came through it still refers to it."
          action={
            <DisconnectControl
              title={`Disconnect ${integration.workspaceName ?? "Slack"}?`}
              description={
                <>
                  <SlackDisconnectSafetyNotice /> No project sends to or receives from this
                  workspace until it is reconnected, and each project is re-enabled one at a time
                  afterwards.
                </>
              }
              confirmLabel="Disconnect Slack"
              testId="settings-slack-disconnect"
              onConfirm={async () => {
                await actions.disconnect();
                toast.success("Slack disconnected");
              }}
            />
          }
        />
      )}

      <AlertDialog
        open={removal != null}
        onOpenChange={(open) => {
          if (!open && removalRef.current?.stage !== "removing") selectRemoval(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              Remove {removal?.binding.projectSlug} from this Slack connection?
            </AlertDialogTitle>
            <AlertDialogDescription render={<div />}>
              {!removal?.preview ? (
                <span className="flex items-center gap-2">
                  <Spinner className="size-4" /> Checking what stops…
                </span>
              ) : (
                <RemovalEffects preview={removal.preview} stale={removal.stage === "stale"} />
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={removal?.stage === "removing"}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={removal?.stage !== "ready"}
              data-testid="settings-integration-remove-project-confirm"
              onClick={(event) => {
                event.preventDefault();
                void confirmRemoval();
              }}
            >
              <PendingIcon pending={removal?.stage === "removing"} icon={Trash2} />
              Remove {removal?.binding.projectSlug}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

function SlackCredentialForm({
  onCancel,
  onSubmit,
}: {
  onCancel: () => void;
  onSubmit: (
    input: { botToken: string; signingSecret: string },
    matches: () => boolean,
  ) => Promise<void>;
}) {
  const [botToken, setBotToken] = useState("");
  const [signingSecret, setSigningSecret] = useState("");
  const submission = useEditorSubmission("slack-credentials");
  const saving = submission.asyncProps["data-async"] === "saving";
  return (
    <form
      className="settings-col flex flex-col"
      data-testid="settings-slack-rotation-form"
      onSubmit={(event) => {
        event.preventDefault();
        if (saving) return;
        const input = { botToken: botToken.trim(), signingSecret: signingSecret.trim() };
        if (!input.botToken || !input.signingSecret) {
          toast.error("Bot token and signing secret are required");
          return;
        }
        submission.submit(() => onSubmit(input, submission.matches));
      }}
    >
      <SettingsSection
        title="Slack credentials"
        description={<SlackRotationSafetyNotice />}
        data-testid="settings-slack-rotation-review"
      >
        <SettingsRow label="Bot token" htmlFor="slack-rotation-bot-token">
          <InlineEdit
            id="slack-rotation-bot-token"
            type="password"
            value={botToken}
            onChange={(value) => {
              submission.changed();
              setBotToken(value);
            }}
            {...submission.asyncProps}
            placeholder="xoxb-..."
            ariaLabel="Slack bot token"
            data-testid="settings-slack-rotation-bot-token"
          />
        </SettingsRow>
        <SettingsRow label="Signing secret" htmlFor="slack-rotation-signing-secret">
          <InlineEdit
            id="slack-rotation-signing-secret"
            type="password"
            value={signingSecret}
            onChange={(value) => {
              submission.changed();
              setSigningSecret(value);
            }}
            {...submission.asyncProps}
            placeholder="Signing secret"
            ariaLabel="Slack signing secret"
            data-testid="settings-slack-rotation-signing-secret"
          />
        </SettingsRow>
      </SettingsSection>
      <SettingsFormActions
        submitLabel="Save credentials"
        onCancel={() => {
          submission.changed();
          onCancel();
        }}
        pending={saving}
        disabled={!botToken.trim() || !signingSecret.trim()}
      />
    </form>
  );
}

const SLACK_PROJECT_COLUMNS = [
  { key: "project", label: "Project" },
  { key: "runtime", label: "Runtime" },
  { key: "workflow", label: "Workflow" },
  { key: "progress", label: "Post progress to Slack" },
  { key: "actions", label: "", align: "end" as const },
] as const;

/**
 * The scan's verdict for one binding, with the collided names behind a
 * tooltip. `rosterWarningsOverflow` is the count the scan stopped recording,
 * so a truncated scan says so rather than implying it found only these.
 */
function SlackCollisionVerdict({ binding }: { binding: SlackProjectBindingView }) {
  const count = binding.rosterWarnings.length;
  const verdict =
    binding.rosterScanState === "error"
      ? { text: "Name scan failed", tone: "text-[var(--tone-error)]" }
      : binding.rosterScanState === "running"
        ? { text: "Scanning names…", tone: "text-t3" }
        : binding.rosterScanState === "pending"
          ? { text: "Name scan queued", tone: "text-t3" }
          : count === 0
            ? { text: "No name collisions", tone: "text-t3" }
            : {
                text: `${String(count)}${binding.rosterWarningsOverflow > 0 ? "+" : ""} name collision${count === 1 && binding.rosterWarningsOverflow === 0 ? "" : "s"}`,
                tone: "text-[var(--tone-attention)]",
              };
  const detail =
    binding.rosterScanState === "error"
      ? (binding.rosterScanError ?? "The workspace roster could not be read.")
      : count > 0
        ? binding.rosterWarnings
            .map((warning) => `${warning.roleName} ↔ ${warning.workspaceName}`)
            .join(", ")
        : binding.rosterScanCompletedAt
          ? `Last run ${formatIntegrationDateTime(binding.rosterScanCompletedAt)}`
          : "Never run";

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            className={`mt-1 block cursor-help text-12 ${verdict.tone}`}
            data-testid="settings-slack-collision-status"
          />
        }
      >
        {verdict.text}
      </TooltipTrigger>
      <TooltipContent side="top" className="max-w-64">
        {binding.rosterScanTruncated ? `${detail} · scan truncated` : detail}
      </TooltipContent>
    </Tooltip>
  );
}

type RoutingField = "runtimeId" | "workflowId";
type HeldRouting = Partial<Record<RoutingField, { value: string; generation: number }>>;
interface RoutingAttempt {
  field: RoutingField;
  generation: number;
}

function isBindingConflict(error: object): boolean {
  const data = "data" in error ? error.data : null;
  return !!data && typeof data === "object" && "code" in data && data.code === "CONFLICT";
}

function routingRefusalField(reason: string, fallback: RoutingField): RoutingField {
  if (reason === "no_runtime_bound" || reason === "runtime_ineligible") return "runtimeId";
  if (reason === "workflow_not_in_project" || reason === "The Manager workflow is protected")
    return "workflowId";
  return fallback;
}

function SlackBindingRow({
  binding,
  draft,
  queue,
  writePending,
  removing,
  actions,
  beginWrite,
  onConsumeDraft,
  onRemove,
}: {
  binding: SlackProjectBindingView;
  draft?: SlackBindingCarryover;
  queue: AsyncWriteQueue;
  writePending: boolean;
  removing?: SlackRemoval["stage"];
  actions: SlackDetailActions;
  beginWrite: () => (() => void) | null;
  onConsumeDraft: () => void;
  onRemove: () => void;
}) {
  const { projectId } = binding;
  const { source, confirm } = actions.bindingSource(projectId);
  const baseline = source.read() ?? binding;
  const [held, setHeld] = useState<HeldRouting>({});
  const heldRef = useRef<HeldRouting>({});
  const generation = useRef(0);
  const routingPending = useRef(0);
  const activationPending = useRef(false);
  const consumedDraft = useRef<SlackBindingCarryover | undefined>(undefined);
  const [lastField, setLastField] = useState<RoutingField>();
  const [routingError, setRoutingError] = useState<{ field: RoutingField; message: string }>();
  const runtimeId = held.runtimeId?.value ?? baseline.runtimeId ?? "";
  const workflowId = held.workflowId?.value ?? baseline.workflowId;
  const routingDirty =
    runtimeId !== (baseline.runtimeId ?? "") || workflowId !== baseline.workflowId;
  const runtimeError =
    routingDirty && routingError?.field === "runtimeId" ? routingError.message : null;
  const workflowError =
    routingDirty && routingError?.field === "workflowId" ? routingError.message : null;

  function readBinding(): SlackBindingSnapshot {
    const current = source.read();
    if (!current) throw new Error("Slack binding is no longer available");
    return current;
  }

  // Notifications are independent of the routing pair, even when the pair is
  // incomplete or an incompatible choice is held in one of the pickers.
  const notifications = useAsyncControl({
    key: `slack-binding:${projectId}:notifications`,
    queue,
    value: binding.taskNotificationsEnabled,
    source: { ...source, read: () => source.read()?.taskNotificationsEnabled },
    confirm,
    commit: async (taskNotificationsEnabled) => {
      for (let attempt = 0; ; attempt++) {
        const current = readBinding();
        if (current.taskNotificationsEnabled === taskNotificationsEnabled) return;
        try {
          await actions.updateBinding(
            projectId,
            current.bindingRevision,
            { taskNotificationsEnabled },
            false,
          );
          return;
        } catch (error) {
          if (!(error instanceof Error) || !isBindingConflict(error)) throw error;
          await confirm();
          if (attempt !== 0) throw error;
        }
      }
    },
    errorMessage: (error) => bindRejectionMessage(error.message),
  });

  function changeNotifications(value: boolean): void {
    const end = beginWrite();
    if (!end) return;
    void notifications.set(value).finally(end);
  }

  const routingKey = `slack-binding:${projectId}:routing`;
  const routingFeedback = useAsyncWrite({ key: routingKey, queue, write: () => Promise.resolve() });

  function publishHeld(next: HeldRouting): void {
    heldRef.current = next;
    setHeld(next);
  }

  function acknowledgeRouting(submitted: HeldRouting): void {
    const next = { ...heldRef.current };
    // A later edit to a field, including a revert to the pre-write
    // value, belongs to its own queue operation.
    if (next.runtimeId === submitted.runtimeId) delete next.runtimeId;
    if (next.workflowId === submitted.workflowId) delete next.workflowId;
    publishHeld(next);
  }

  async function writeRouting(attempt: RoutingAttempt): Promise<void> {
    if (generation.current !== attempt.generation) return;
    const submitted = heldRef.current;
    for (let retry = 0; ; retry++) {
      try {
        const current = readBinding();
        const candidateRuntime = submitted.runtimeId?.value ?? current.runtimeId ?? "";
        const candidateWorkflow = submitted.workflowId?.value ?? current.workflowId;
        const patch: SlackBindingPatch = {};
        if (candidateRuntime && candidateRuntime !== current.runtimeId)
          patch.runtimeId = candidateRuntime;
        if (candidateWorkflow !== current.workflowId) patch.workflowId = candidateWorkflow;
        if (!Object.keys(patch).length) {
          acknowledgeRouting(submitted);
          return;
        }
        if (candidateRuntime) {
          const result = await actions.checkPair(projectId, candidateRuntime, candidateWorkflow);
          if (generation.current !== attempt.generation) return;
          if (!result.ok) {
            setRoutingError({
              field:
                result.field === "pair"
                  ? attempt.field
                  : result.field === "runtime"
                    ? "runtimeId"
                    : "workflowId",
              message: result.message,
            });
            throw new Error(result.message);
          }
        }
        await actions.updateBinding(projectId, current.bindingRevision, patch, false);
        acknowledgeRouting(submitted);
        return;
      } catch (error) {
        if (error instanceof Error && isBindingConflict(error)) {
          try {
            await confirm();
          } catch {
            // Keep the held choice and report the authoritative write refusal.
            if (generation.current === attempt.generation)
              setRoutingError({ field: attempt.field, message: error.message });
            throw error;
          }
          if (generation.current !== attempt.generation) return;
          if (retry === 0) continue;
        }
        if (generation.current !== attempt.generation) return;
        const message = errorText(error, "Could not update routing", bindRejectionMessage);
        // Preserve the more specific field and explanation from a pair check.
        setRoutingError(
          (current) =>
            current ?? {
              field: routingRefusalField(errorDetail(error), attempt.field),
              message,
            },
        );
        throw error;
      }
    }
  }

  function changeRouting(field: RoutingField, value: string): void {
    const end = beginWrite();
    if (!end) return;
    const attempt = { field, generation: ++generation.current };
    const next = { ...heldRef.current };
    if (field === "runtimeId" && value === "") delete next.runtimeId;
    else next[field] = { value, generation: attempt.generation };
    publishHeld(next);
    setLastField(field);
    setRoutingError(undefined);
    routingPending.current++;
    // Advisory failures and server refusals remain visible beside their field
    // while the choice is held.
    const work = queue.enqueue(routingKey, () => writeRouting(attempt));
    void routingFeedback
      .track(work.then((result) => (result.ok ? result : { ok: false })))
      .finally(() => {
        routingPending.current--;
        end();
      });
  }

  const reenable = useAsyncWrite({
    key: `slack-binding:${projectId}:reenable`,
    queue,
    write: async ({ revision, pair }: { revision: number; pair: SlackBindingActivation }) => {
      try {
        await actions.updateBinding(projectId, revision, {}, pair);
        toast.success(`${binding.projectSlug} re-enabled`);
      } catch (error) {
        // Activation is fenced to the displayed pair the user approved.
        await confirm().catch(() => undefined);
        throw error;
      }
    },
    errorMessage: (error) => bindRejectionMessage(error.message),
  });

  useEffect(() => {
    if (!draft || consumedDraft.current === draft) return;
    consumedDraft.current = draft;
    onConsumeDraft();
    if (draft.patch.runtimeId !== undefined) changeRouting("runtimeId", draft.patch.runtimeId);
    if (draft.patch.workflowId !== undefined) changeRouting("workflowId", draft.patch.workflowId);
    if (draft.patch.taskNotificationsEnabled !== undefined)
      changeNotifications(draft.patch.taskNotificationsEnabled);
    // Only a new carryover should enqueue writes; use the handlers from that render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft]);

  const [options, setOptions] = useState<{
    runtimes: readonly SelectOption[];
    workflows: readonly SelectOption[];
  }>(
    draft?.options ?? {
      runtimes: binding.runtimeId
        ? [{ id: binding.runtimeId, name: binding.runtimeName ?? "Unavailable runtime" }]
        : [],
      workflows: [{ id: binding.workflowId, name: binding.workflowName }],
    },
  );
  const [optionsLoaded, setOptionsLoaded] = useState(
    !!draft && (draft.options.runtimes.length > 0 || draft.options.workflows.length > 0),
  );
  const [optionsPending, setOptionsPending] = useState(false);
  const routingLocked = !!removing || (optionsPending && !optionsLoaded);
  // Options refresh on every open; the bound runtime's name follows the live binding meanwhile.
  const runtimeOptions = options.runtimes.map((row) =>
    row.id === binding.runtimeId && binding.runtimeName
      ? { ...row, name: binding.runtimeName }
      : row,
  );
  const saving =
    writePending ||
    routingFeedback.state === "saving" ||
    notifications.state === "saving" ||
    reenable.state === "saving";
  const canReenable = !removing && !saving && !routingDirty && !!runtimeId && !!workflowId;

  const loadOptions = (): void => {
    if (optionsPending) return;
    setOptionsPending(true);
    void actions
      .loadProjectOptions(binding.projectId)
      .then(
        (next) => {
          setOptions(next);
          setOptionsLoaded(true);
        },
        (error) => {
          toast.error(
            `Could not load runtimes and workflows for ${binding.projectSlug}: ${errorDetail(error)}`,
          );
        },
      )
      .finally(() => {
        setOptionsPending(false);
      });
  };

  return (
    <TableRow>
      <TableCell>
        <span className="inline-flex items-center gap-2 name">
          <Check className="size-3.5" />
          {binding.projectSlug}
        </span>
        {binding.disabled ? (
          <span className="mt-1 block text-12 text-[var(--tone-attention)]">
            Access granted, binding disabled
          </span>
        ) : null}
        {/* The scan compares THIS project's role names against the workspace
            roster, so its verdict belongs on the project's own row rather than
            on the connection header. */}
        <SlackCollisionVerdict binding={binding} />
      </TableCell>
      <TableCell>
        <ControlHint
          hint={runtimeError}
          role="alert"
          focusLabel={routingLocked ? "Runtime" : undefined}
          className="flex"
        >
          {(describedBy) => (
            <Select
              value={runtimeId}
              disabled={routingLocked}
              onOpenChange={(open) => {
                if (open) loadOptions();
              }}
              onValueChange={(value) => {
                if (value || (value === "" && baseline.runtimeId === null && !saving))
                  changeRouting("runtimeId", value);
              }}
            >
              <SelectTrigger
                data-async={
                  runtimeError
                    ? "error"
                    : lastField === "runtimeId"
                      ? routingFeedback.state
                      : "idle"
                }
                size="sm"
                aria-label="Runtime"
                aria-invalid={runtimeError ? true : undefined}
                aria-describedby={describedBy}
                data-testid="settings-slack-binding-runtime"
              >
                <SelectValue placeholder="Needs a runtime">
                  {(value: string) =>
                    runtimeChoiceLabel(
                      runtimeOptions.find((row) => row.id === value) ?? {
                        name:
                          value === binding.runtimeId
                            ? (binding.runtimeName ?? "Unavailable runtime")
                            : value || "Needs a runtime",
                      },
                    )
                  }
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                {baseline.runtimeId === null && held.runtimeId && !saving ? (
                  <SelectItem value="">Needs a runtime</SelectItem>
                ) : null}
                {optionsLoaded && runtimeOptions.length === 0 ? (
                  <NoRuntimeOptions testId="settings-slack-binding-no-runtime" />
                ) : null}
                {binding.runtimeId &&
                !runtimeOptions.some((row) => row.id === binding.runtimeId) ? (
                  <SelectItem value={binding.runtimeId} disabled={runtimeId === binding.runtimeId}>
                    {binding.runtimeName ?? "Unavailable runtime"}
                  </SelectItem>
                ) : null}
                {runtimeOptions.map((row) => (
                  <SelectItem key={row.id} value={row.id}>
                    {runtimeChoiceLabel(row)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
        </ControlHint>
      </TableCell>
      <TableCell>
        <ControlHint
          hint={workflowError}
          role="alert"
          focusLabel={routingLocked ? "Workflow" : undefined}
          className="flex"
        >
          {(describedBy) => (
            <Select
              value={workflowId}
              disabled={routingLocked}
              onOpenChange={(open) => {
                if (open) loadOptions();
              }}
              onValueChange={(value) => {
                if (value) changeRouting("workflowId", value);
              }}
            >
              <SelectTrigger
                data-async={
                  workflowError
                    ? "error"
                    : lastField === "workflowId"
                      ? routingFeedback.state
                      : "idle"
                }
                size="sm"
                aria-label="Workflow"
                data-testid="settings-slack-binding-workflow"
                aria-invalid={workflowError ? true : undefined}
                aria-describedby={describedBy}
              >
                <SelectValue>
                  {(value: string) =>
                    value === binding.workflowId
                      ? binding.workflowName
                      : (options.workflows.find((row) => row.id === value)?.name ?? value)
                  }
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                {!options.workflows.some((row) => row.id === binding.workflowId) ? (
                  <SelectItem
                    value={binding.workflowId}
                    disabled={workflowId === binding.workflowId}
                  >
                    {binding.workflowName}
                  </SelectItem>
                ) : null}
                {options.workflows.map((row) => (
                  <SelectItem key={row.id} value={row.id}>
                    {row.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
        </ControlHint>
      </TableCell>
      <TableCell>
        <Switch
          checked={notifications.value}
          {...notifications.asyncProps}
          disabled={!!removing}
          onCheckedChange={changeNotifications}
          aria-label={`Post ${binding.projectSlug} progress to Slack`}
        />
      </TableCell>
      <TableCell className="text-end">
        <div className="flex justify-end gap-2">
          {binding.disabled ? (
            <button
              type="button"
              className="btn btn-primary"
              data-testid="settings-slack-binding-reenable"
              disabled={!canReenable}
              onClick={() => {
                if (!canReenable || activationPending.current || routingPending.current) return;
                const end = beginWrite();
                if (!end) return;
                activationPending.current = true;
                void reenable
                  .submit({
                    revision: baseline.bindingRevision,
                    pair: { expectedRuntimeId: runtimeId, expectedWorkflowId: workflowId },
                  })
                  .finally(() => {
                    activationPending.current = false;
                    end();
                  });
              }}
            >
              <PendingIcon pending={reenable.state === "saving"} icon={Check} />
              Re-enable
            </button>
          ) : null}
          <button
            type="button"
            className="btn btn-ghost"
            disabled={!!removing || saving}
            onClick={() => {
              if (!removing && !saving) onRemove();
            }}
          >
            <PendingIcon
              pending={removing === "previewing" || removing === "removing"}
              icon={Trash2}
            />
            Remove
          </button>
        </div>
      </TableCell>
    </TableRow>
  );
}

/**
 * The per-project effects of a confirmation. A long list scrolls inside the
 * dialog, so its title and actions stay on screen at any viewport height; long
 * URLs wrap anywhere so the list never widens the dialog.
 */
export function ImpactList({
  label,
  children,
}: React.PropsWithChildren<{
  /** Names what the region lists, for assistive technology. */
  label: string;
}>) {
  return (
    <span
      role="region"
      aria-label={label}
      tabIndex={0}
      className="-mx-1 flex max-h-[50dvh] min-w-0 flex-col gap-4 overflow-y-auto px-1 text-left wrap-anywhere outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
      data-testid="settings-impact-list"
    >
      {children}
    </span>
  );
}

/**
 * A project whose remotes would stop matching a Git PAT. Matching is potential
 * coverage, so the copy never says that work stops.
 */
export function GitPatRemovalEffects({ impact }: { impact: GitPatAccessImpact }) {
  return (
    <span className="flex flex-col gap-1.5 text-left" data-testid="settings-git-pat-lost-project">
      <span>
        <span className="font-semibold text-[var(--t1)]">{impact.projectSlug}</span> no longer
        matches this token for:
      </span>
      <ul className="list-disc space-y-1 pl-5">
        {impact.remotes.map((remote) => (
          <li key={remote.remoteId} className="min-w-0 wrap-anywhere">
            {remote.remoteName} <span className="font-mono text-12">{remote.repoUrl}</span>
          </li>
        ))}
      </ul>
      <span>
        Another integration may still cover these remotes. Existing tasks and history stay.
      </span>
    </span>
  );
}

function RemovalEffects({ preview, stale }: { preview: AccessRemovalPreview; stale: boolean }) {
  if (stale) {
    return (
      <SettingsAttentionCallout>
        This connection changed after the preview. Close this confirmation, review the current
        project access, and remove it again.
      </SettingsAttentionCallout>
    );
  }
  return (
    <span className="flex flex-col gap-3 text-left">
      <span>
        {preview.projectSlug} loses access immediately, including agents that are mid-task.
      </span>
      <span className="font-semibold text-[var(--t1)]">What stops</span>
      <ul className="list-disc space-y-1 pl-5">
        {preview.willDisableBinding && preview.openSlackConversationCount === 0 ? (
          <li>No open Slack conversations are receiving replies</li>
        ) : null}
        {preview.willDisableBinding && preview.openSlackConversationCount > 0 ? (
          <li>
            {preview.openSlackConversationCount} open Slack{" "}
            {preview.openSlackConversationCount === 1 ? "conversation stops" : "conversations stop"}{" "}
            receiving replies
          </li>
        ) : null}
        {preview.losesSlackTools ? <li>Agents lose the Slack tools on their next call</li> : null}
        {preview.losesMcpTools ? (
          <li>Agents lose this MCP server&apos;s tools on their next call</li>
        ) : null}
        {preview.losesGithubAppTokens ? (
          <li>
            Git operations in {preview.projectSlug} stop using{" "}
            {preview.provider === "gitlab_bot" ? "this bot's token" : "this installation's tokens"}.
          </li>
        ) : null}
        {preview.stopsNewSlackConversations ? (
          <li>New Slack conversations can no longer start in {preview.projectSlug}</li>
        ) : null}
      </ul>
      {preview.provider === "github_app" || preview.provider === "gitlab_bot" ? (
        <span>Existing tasks and history stay.</span>
      ) : (
        <span>
          Existing tasks, messages and Slack links stay as historical records. Granting access again
          enables future use. It does not reopen conversations or retry refused writes.
        </span>
      )}
    </span>
  );
}

/**
 * One binding, configured in full. Two surfaces write one: Manage adds a
 * further project to a connection that already has one, and the install
 * wizard's step 5 creates the first — which `grantProjectAccess` also adopts as
 * the default project. The fields are identical; only what the project row is
 * called and what the submit button promises differ, so those are props rather
 * than a second copy of the form.
 */
export function SlackAddProjectForm({
  projects,
  pending,
  loadProjectOptions,
  onCancel,
  onSubmit,
  projectLabel = "Project",
  projectDescription = "Projects in this organization that do not use this workspace yet.",
  submitLabel = "Add project",
  cancelLabel,
  secondaryAction,
}: {
  projects: readonly IntegrationProjectOption[];
  pending?: boolean;
  loadProjectOptions: SlackDetailActions["loadProjectOptions"];
  onCancel: () => void;
  onSubmit: (
    input: SlackBindingInput,
    matches: () => boolean,
    readDraft: () => SlackAddDraft,
  ) => Promise<void>;
  projectLabel?: React.ReactNode;
  projectDescription?: React.ReactNode;
  submitLabel?: string;
  cancelLabel?: string;
  secondaryAction?: React.ReactNode;
}) {
  const optionsRequest = useRef(0);
  const submission = useEditorSubmission("slack-add-project");
  const saving = submission.asyncProps["data-async"] === "saving";
  const [draft, setDraft] = useState<SlackAddDraft>({
    input: { projectId: "", runtimeId: "", workflowId: "", taskNotificationsEnabled: true },
    options: { runtimes: [], workflows: [] },
  });
  const draftRef = useRef(draft);
  const {
    input: { projectId, runtimeId, workflowId, taskNotificationsEnabled },
    options,
  } = draft;
  const [optionsPending, setOptionsPending] = useState(false);
  const project = projects.find((row) => row.id === projectId);
  const canSubmit = !!project && !optionsPending && !!runtimeId && !!workflowId;

  const editDraft = (patch: Partial<SlackBindingInput>, options?: SlackBindingOptions) => {
    const current = draftRef.current;
    const next = { input: { ...current.input, ...patch }, options: options ?? current.options };
    draftRef.current = next;
    setDraft(next);
  };

  const fetchOptions = (forProjectId: string, blocking: boolean): void => {
    const request = ++optionsRequest.current;
    if (blocking) setOptionsPending(true);
    void loadProjectOptions(forProjectId)
      .then(
        (nextOptions) => {
          if (request === optionsRequest.current) editDraft({}, nextOptions);
        },
        (error) => {
          if (request !== optionsRequest.current) return;
          toast.error(
            `Could not load runtimes and workflows for project ${forProjectId}: ${errorDetail(error)}`,
          );
        },
      )
      .finally(() => {
        if (request === optionsRequest.current) setOptionsPending(false);
      });
  };

  /** Reopening a picker refreshes the chosen project's options without blocking it. */
  const refreshOptions = (open: boolean): void => {
    const current = draftRef.current.input.projectId;
    if (open && current && !optionsPending) fetchOptions(current, false);
  };

  const chooseProject = (nextProjectId: string | null): void => {
    if (
      !projects.some((row) => row.id === nextProjectId) ||
      !nextProjectId ||
      nextProjectId === draftRef.current.input.projectId
    )
      return;
    submission.changed();
    editDraft(
      { projectId: nextProjectId, runtimeId: "", workflowId: "" },
      { runtimes: [], workflows: [] },
    );
    fetchOptions(nextProjectId, true);
  };

  return (
    <form
      className="settings-col flex flex-col"
      data-testid="settings-slack-add-project"
      onSubmit={(event) => {
        event.preventDefault();
        if (pending || saving) return;
        if (!canSubmit) {
          toast.error("Project, runtime, and workflow are required");
          return;
        }
        submission.submit(() => onSubmit(draft.input, submission.matches, () => draftRef.current));
      }}
    >
      <SettingsRow label={projectLabel} description={projectDescription}>
        <Select value={project?.id ?? null} onValueChange={chooseProject}>
          <SelectTrigger {...submission.asyncProps}>
            <SelectValue placeholder="Select a project">
              {(value: string | null) =>
                projects.find((row) => row.id === value)?.slug ?? "Select a project"
              }
            </SelectValue>
          </SelectTrigger>
          <SelectContent align="end">
            {projects.map((row) => (
              <SelectItem key={row.id} value={row.id}>
                {row.slug}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </SettingsRow>
      <SettingsRow
        label="Runtime"
        htmlFor="settings-slack-runtime"
        description="The machine that runs tasks created from Slack. Only the assignee can start tasks on a Dedicated runtime."
      >
        {project && !optionsPending && options.runtimes.length === 0 ? (
          <NoRuntimeAvailable testId="settings-slack-no-runtime" />
        ) : (
          <Select
            value={runtimeId || null}
            disabled={optionsPending || !project}
            onOpenChange={refreshOptions}
            onValueChange={(value) => {
              if (value) {
                submission.changed();
                editDraft({ runtimeId: value });
              }
            }}
          >
            <SelectTrigger
              {...submission.asyncProps}
              id="settings-slack-runtime"
              aria-label="Runtime"
              data-testid="settings-slack-runtime"
            >
              <SelectValue placeholder="Select a runtime">
                {(value: string | null) => {
                  const runtime = options.runtimes.find((row) => row.id === value);
                  return runtime ? runtimeChoiceLabel(runtime) : "Select a runtime";
                }}
              </SelectValue>
            </SelectTrigger>
            <SelectContent align="end">
              {options.runtimes.map((row) => (
                <SelectItem key={row.id} value={row.id}>
                  {runtimeChoiceLabel(row)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
      </SettingsRow>
      <SettingsRow
        label="Workflow"
        description="Standard creates a conversational task. Collab creates a collab task."
      >
        <Select
          value={workflowId || null}
          disabled={optionsPending || !project}
          onOpenChange={refreshOptions}
          onValueChange={(value) => {
            if (value) {
              submission.changed();
              editDraft({ workflowId: value });
            }
          }}
        >
          <SelectTrigger {...submission.asyncProps}>
            <SelectValue placeholder="Select a workflow">
              {(value: string | null) =>
                options.workflows.find((row) => row.id === value)?.name ?? "Select a workflow"
              }
            </SelectValue>
          </SelectTrigger>
          <SelectContent align="end">
            {options.workflows.map((row) => (
              <SelectItem key={row.id} value={row.id}>
                {row.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </SettingsRow>
      <SettingsRow
        label="Post progress to Slack"
        description="Task status updates are posted back into the conversation that started the work."
      >
        <Switch
          checked={taskNotificationsEnabled}
          {...submission.asyncProps}
          onCheckedChange={(value) => {
            submission.changed();
            editDraft({ taskNotificationsEnabled: value });
          }}
          aria-label="Post progress to Slack"
        />
      </SettingsRow>
      <SettingsFormActions
        submitLabel={submitLabel}
        onCancel={() => {
          submission.changed();
          onCancel();
        }}
        cancelLabel={cancelLabel}
        pending={pending === true || saving}
        disabled={!canSubmit}
      >
        {secondaryAction}
      </SettingsFormActions>
    </form>
  );
}

interface IntegrationAccessSnapshot {
  accessMode: IntegrationAccessMode;
  grantedProjectIds: readonly string[];
  accessRevision: number;
  /** Git PATs fence access writes on both revisions; natives leave it unset. */
  lifecycleRevision?: number;
}

interface IntegrationAccessSource {
  read: () => IntegrationAccessSnapshot | undefined;
  refresh: () => Promise<void>;
}

export type IntegrationAccessActions = Pick<
  McpDetailActions,
  "accessSource" | "previewAccess" | "saveAccess"
>;

/**
 * All / Selected project access with the removal preview. A narrowing that
 * takes access away from a project shows what stops there before it saves.
 */
/** All / Selected projects toggle and, for Selected, one checkbox per project. */
export function ProjectAccessControls({
  mode,
  onModeChange,
  selected,
  onSelectedChange,
  onProjectChange,
  projects,
  disabled,
  asyncState,
}: {
  mode: IntegrationAccessMode;
  onModeChange: (mode: IntegrationAccessMode) => void;
  selected: ReadonlySet<string>;
  onSelectedChange?: (selected: Set<string>) => void;
  onProjectChange?: (projectId: string, checked: boolean) => void;
  projects: readonly IntegrationProjectOption[];
  disabled?: boolean;
  asyncState?: "idle" | "saving" | "saved" | "error";
}) {
  return (
    <>
      <ToggleGroup
        value={[mode]}
        disabled={disabled}
        data-async={asyncState}
        onValueChange={(values) => {
          const next = values[values.length - 1];
          if (next === "all_projects" || next === "selected_projects") onModeChange(next);
        }}
        className="mb-2"
      >
        <ToggleGroupItem value="all_projects">All projects</ToggleGroupItem>
        <ToggleGroupItem value="selected_projects">Selected projects</ToggleGroupItem>
      </ToggleGroup>
      {mode === "selected_projects" ? (
        <div className="settings-col flex flex-col py-1">
          {projects.map((project) => (
            <label
              key={project.id}
              className="flex min-h-9 cursor-pointer items-center gap-2 px-2 text-13"
            >
              <Checkbox
                checked={selected.has(project.id)}
                disabled={disabled}
                data-async={asyncState}
                onCheckedChange={(checked) => {
                  if (onProjectChange) {
                    onProjectChange(project.id, checked);
                    return;
                  }
                  const next = new Set(selected);
                  if (checked) next.add(project.id);
                  else next.delete(project.id);
                  onSelectedChange?.(next);
                }}
              />
              <span className="flex min-w-0 flex-col">
                <span>{project.slug}</span>
                {project.description ? (
                  <span className="break-words text-12 text-[var(--t3)]">
                    {project.description}
                  </span>
                ) : null}
              </span>
            </label>
          ))}
        </div>
      ) : null}
    </>
  );
}

type AccessEdit =
  | { kind: "mode"; mode: IntegrationAccessMode }
  | { kind: "project"; projectId: string; checked: boolean };

interface AccessProposal {
  mode: IntegrationAccessMode;
  projectIds: readonly string[];
}

interface AccessConfirmation {
  input: AccessProposal & { accessRevision: number; lifecycleRevision?: number };
  affected: readonly AccessImpact[];
  stage: "ready" | "saving" | "stale";
  resolve: () => void;
  reject: (error: Error) => void;
}

function applyAccessEdit(
  base: AccessProposal,
  edit: AccessEdit,
  projects: readonly IntegrationProjectOption[],
): AccessProposal {
  if (edit.kind === "mode") {
    if (edit.mode === base.mode) return base;
    return {
      mode: edit.mode,
      projectIds: edit.mode === "all_projects" ? [] : projects.map((project) => project.id),
    };
  }
  if (base.mode !== "selected_projects") return base;
  const selected = new Set(base.projectIds);
  if (selected.has(edit.projectId) === edit.checked) return base;
  if (edit.checked) selected.add(edit.projectId);
  else selected.delete(edit.projectId);
  return { ...base, projectIds: [...selected] };
}

export function IntegrationProjectAccessSection({
  integrationName,
  provider,
  accessMode,
  selectedProjectIds,
  accessRevision,
  lifecycleRevision,
  projects,
  actions,
  strictReview = false,
  disabled = false,
}: {
  /** Names the integration in the confirmation title. */
  integrationName: string;
  provider: IntegrationProvider | "git_pat";
  accessMode: IntegrationAccessMode;
  selectedProjectIds: readonly string[];
  accessRevision: number;
  lifecycleRevision?: number;
  projects: readonly IntegrationProjectOption[];
  actions: IntegrationAccessActions;
  /**
   * One decision at a time: controls lock while any access job runs, and a
   * revision mismatch drops the click for review instead of replaying it.
   */
  strictReview?: boolean;
  disabled?: boolean;
}) {
  const [queue] = useState(() => new AsyncWriteQueue());
  const sequence = useRef(0);
  const [pendingEdits, setPendingEdits] = useState<AccessEdit[]>([]);
  const status = useAsyncWrite({
    key: "integration-project-access",
    write: () => Promise.resolve(),
  });
  const [confirmation, setConfirmation] = useState<AccessConfirmation | null>(null);
  const confirmationRef = useRef<AccessConfirmation | null>(null);
  const live = useRef(true);
  const latestProjects = useRef(projects);
  useEffect(() => {
    latestProjects.current = projects;
  }, [projects]);
  const disabledRef = useRef(disabled);
  useEffect(() => {
    disabledRef.current = disabled;
  }, [disabled]);
  /** Strict review hands the source a guard on the picker; other sources take the input alone. */
  const save = (input: Parameters<IntegrationAccessActions["saveAccess"]>[0]): Promise<void> =>
    strictReview
      ? actions.saveAccess(input, () => live.current && !disabledRef.current)
      : actions.saveAccess(input);

  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
      const request = confirmationRef.current;
      if (request && request.stage !== "saving") {
        confirmationRef.current = null;
        request.resolve();
      }
    };
  }, []);

  const displayBase = actions.accessSource.read() ?? {
    accessMode,
    grantedProjectIds: selectedProjectIds,
    accessRevision,
    lifecycleRevision,
  };
  const shown = pendingEdits.reduce((base, edit) => applyAccessEdit(base, edit, projects), {
    mode: displayBase.accessMode,
    projectIds: displayBase.grantedProjectIds,
  });
  const selected = new Set(shown.projectIds);

  function showConfirmation(next: AccessConfirmation | null): void {
    confirmationRef.current = next;
    if (live.current) setConfirmation(next);
  }

  function finishConfirmation(request: AccessConfirmation, error?: Error): void {
    if (confirmationRef.current?.resolve !== request.resolve) return;
    showConfirmation(null);
    if (error) request.reject(error);
    else request.resolve();
  }

  async function confirmRemoval(): Promise<void> {
    const request = confirmationRef.current;
    if (request?.stage !== "ready") return;
    showConfirmation({ ...request, stage: "saving" });
    try {
      await save(request.input);
      finishConfirmation(request);
    } catch (error) {
      if (confirmationRef.current?.resolve !== request.resolve) return;
      if (error instanceof StaleIntegrationAccessError) {
        // The approval is tied to this preview's exact revision. Even if a
        // refreshed proposal looks similar, it needs a new user decision.
        if (live.current) await actions.accessSource.refresh().catch(() => undefined);
        if (!live.current) finishConfirmation(request);
        else showConfirmation({ ...request, stage: "stale" });
      } else if (error instanceof UnconfirmedIntegrationAccessError) {
        finishConfirmation(request, error);
      } else {
        finishConfirmation(
          request,
          new Error(
            `Project access could not be saved: ${errorDetail(error)}. Nothing has changed.`,
            { cause: error },
          ),
        );
      }
    }
  }

  async function applyEdit(edit: AccessEdit): Promise<void> {
    for (let attempt = 0; attempt < (strictReview ? 1 : 2); attempt++) {
      const baseline = actions.accessSource.read();
      if (!baseline) throw new Error("Could not read the current project access.");
      const base = { mode: baseline.accessMode, projectIds: baseline.grantedProjectIds };
      const proposed = applyAccessEdit(base, edit, latestProjects.current);
      if (proposed === base) {
        if (edit.kind === "project" && !edit.checked && base.mode === "all_projects")
          throw new Error("Select individual projects before removing project access.");
        return;
      }
      const preview = await actions.previewAccess(proposed).catch((error: Error) => {
        throw new Error(
          `Could not preview the access change: ${errorDetail(error)}. Nothing has changed.`,
          { cause: error },
        );
      });
      // Strict review decides against what was on screen: once the section
      // is gone or locked, a write that has not been sent is dropped.
      if (strictReview && (!live.current || disabledRef.current)) return;
      if (
        preview.accessRevision === baseline.accessRevision &&
        preview.lifecycleRevision === baseline.lifecycleRevision
      ) {
        const input =
          preview.lifecycleRevision === undefined
            ? { ...proposed, accessRevision: preview.accessRevision }
            : {
                ...proposed,
                accessRevision: preview.accessRevision,
                lifecycleRevision: preview.lifecycleRevision,
              };
        if (preview.affected.length > 0) {
          if (!live.current) return;
          // Keep this job in the lane until the frozen proposal is either
          // committed or dismissed; later clicks must not pass the dialog.
          return new Promise<void>((resolve, reject) => {
            showConfirmation({
              input,
              affected: preview.affected,
              stage: "ready",
              resolve,
              reject,
            });
          });
        }
        try {
          await save(input);
          return;
        } catch (error) {
          if (error instanceof UnconfirmedIntegrationAccessError) throw error;
          if (!(error instanceof StaleIntegrationAccessError)) {
            throw new Error(
              `Project access could not be saved: ${errorDetail(error)}. Nothing has changed.`,
              { cause: error },
            );
          }
        }
      }
      // The preview and base must describe the same access revision. The
      // mutation can also race a later write, even after a matching preview.
      // Strict review only reloads: the click was decided against old state.
      if (strictReview) await actions.accessSource.refresh().catch(() => undefined);
      else if (attempt === 0) await actions.accessSource.refresh();
    }
    throw new Error("Project access changed elsewhere. Review the current access and try again.");
  }

  function submit(edit: AccessEdit): void {
    setPendingEdits((current) => [...current, edit]);
    // A separate key for every click keeps checkbox and mode edits in click
    // order, including changes that would otherwise coalesce.
    const key = `access:${String(++sequence.current)}`;
    void status.track(queue.enqueue(key, () => applyEdit(edit))).then(() => {
      queue.clearFailure(key);
      if (live.current) setPendingEdits((current) => current.filter((item) => item !== edit));
    });
  }

  const confirming = confirmation?.stage === "saving";
  const locked = disabled || (strictReview && (pendingEdits.length > 0 || confirmation != null));
  // Counts only projects the picker can show, so the summary never reads "1 of 0".
  const selectedShown = projects.filter((project) => selected.has(project.id)).length;
  return (
    <>
      <SettingsSection title="Project access" data-testid={`settings-${provider}-project-access`}>
        <ProjectAccessControls
          disabled={locked}
          mode={shown.mode}
          onModeChange={(mode) => {
            submit({ kind: "mode", mode });
          }}
          selected={selected}
          onProjectChange={(projectId, checked) => {
            submit({ kind: "project", projectId, checked });
          }}
          projects={projects}
          asyncState={status.state}
        />
        <p className="mt-3 text-12 text-[var(--t3)]">
          {shown.mode === "all_projects"
            ? "Current and future projects"
            : `${String(selectedShown)} of ${String(projects.length)} selected`}
        </p>
      </SettingsSection>
      <AlertDialog
        open={confirmation != null}
        onOpenChange={(open) => {
          const request = confirmationRef.current;
          if (!open && request && request.stage !== "saving") finishConfirmation(request);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove project access to {integrationName}?</AlertDialogTitle>
            <AlertDialogDescription render={<div />}>
              {confirmation?.stage === "stale" ? (
                <SettingsAttentionCallout>
                  Someone changed this connection while you were deciding. Close this confirmation,
                  review the current access, and try again.
                </SettingsAttentionCallout>
              ) : (
                <ImpactList
                  label={provider === "git_pat" ? "Affected remotes" : "Project access impact"}
                >
                  {confirmation?.affected.map((affected) =>
                    "kind" in affected ? (
                      <GitPatRemovalEffects key={affected.projectId} impact={affected} />
                    ) : (
                      <RemovalEffects key={affected.projectId} preview={affected} stale={false} />
                    ),
                  )}
                </ImpactList>
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={confirming}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={confirmation?.stage !== "ready"}
              onClick={(event) => {
                event.preventDefault();
                void confirmRemoval();
              }}
            >
              <PendingIcon pending={confirming} icon={Check} />
              Remove access
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

export function McpConnectionDetailView({
  integration,
  projects,
  actions,
  failureStatus,
}: {
  integration: McpAccountIntegrationView;
  projects: readonly IntegrationProjectOption[];
  actions: McpDetailActions;
  failureStatus?: FailureStatusSlot;
}) {
  const [detailMode, setDetailMode] = useState<"overview" | "edit">("overview");
  const [editPending, setEditPending] = useState(false);
  const auth = useEditorSubmission("mcp-auth");
  const [authAction, setAuthAction] = useState<"connect" | "revoke">("connect");
  const authPending = auth.asyncProps["data-async"] === "saving";

  const runAction = async (action: () => Promise<void>, success?: string): Promise<void> => {
    try {
      await action();
      if (success) toast.success(success);
    } catch (error) {
      toast.error(`The connection could not be changed: ${errorDetail(error)}`);
      throw error;
    }
  };

  if (detailMode === "edit") {
    return (
      <AccountMcpServerForm
        accountId={integration.accountId}
        value={{
          transport: integration.transport,
          command: integration.command,
          package: integration.package,
          args: integration.args,
          env: integration.env,
          bearerToken: integration.bearerToken,
          staticHeaders: integration.staticHeaders,
          alias: integration.alias,
          url: integration.url,
          authType: integration.authType,
          oauthClientId: integration.oauthClientId,
          oauthScopes: integration.oauthScopes,
        }}
        pending={editPending}
        onCancel={() => {
          setDetailMode("overview");
        }}
        onSubmit={async (input) => {
          setEditPending(true);
          try {
            await actions.editServer(input);
            toast.success("MCP server updated");
            setDetailMode("overview");
          } catch (error) {
            toast.error(`The MCP server could not be updated: ${errorDetail(error)}`);
          } finally {
            setEditPending(false);
          }
        }}
      />
    );
  }

  return (
    <div className="flex flex-col gap-8" data-testid="settings-mcp-detail">
      <SettingsSection
        title="Server"
        action={
          <button
            type="button"
            className="btn btn-ghost"
            onClick={() => {
              setDetailMode("edit");
            }}
          >
            Edit server
          </button>
        }
      >
        <div className="settings-col">
          <SettingsRow
            label="Alias"
            description="How agents address it. Unique across the organization."
          >
            <span className="mono">{integration.alias}</span>
          </SettingsRow>
          {integration.transport === "stdio" ? (
            <>
              <SettingsRow label="Launcher">
                <span className="mono">{integration.command}</span>
              </SettingsRow>
              <SettingsRow label="Package">
                <span className="mono break-all">{integration.package}</span>
              </SettingsRow>
              <SettingsRow label="Arguments">
                <div className="flex flex-col gap-1 mono">
                  {integration.args?.length ? (
                    integration.args.map((arg, index) => (
                      <span key={index} className="whitespace-pre-wrap break-all">
                        {arg || '""'}
                      </span>
                    ))
                  ) : (
                    <span>None</span>
                  )}
                </div>
              </SettingsRow>
              <SettingsRow label="Environment variables">
                <div className="flex flex-col gap-1 mono">
                  {integration.env?.length ? (
                    integration.env.map((entry) => (
                      <span key={entry.name}>
                        {entry.name}: ••••{entry.last4 ?? ""}
                      </span>
                    ))
                  ) : (
                    <span>None</span>
                  )}
                </div>
              </SettingsRow>
            </>
          ) : (
            <>
              <SettingsRow label="URL">
                <span className="mono max-w-80 truncate" title={integration.url}>
                  {integration.url}
                </span>
              </SettingsRow>
              <SettingsRow
                label="Authentication"
                description={
                  integration.status === "oauth_disconnected"
                    ? integrationStatusPresentation(integration.status).reason
                    : undefined
                }
              >
                <div className="flex items-center gap-2">
                  <span>{authLabel(integration.authType)}</span>
                  {integration.authType === "oauth" ? (
                    <>
                      <button
                        type="button"
                        className="btn btn-ghost"
                        disabled={authPending}
                        onClick={() => {
                          if (authPending) return;
                          setAuthAction("connect");
                          auth.submit(() => runAction(actions.connectOAuth));
                        }}
                      >
                        <PendingIcon
                          pending={authPending && authAction === "connect"}
                          icon={RefreshCw}
                        />
                        Reconnect OAuth
                      </button>
                      {integration.status === "connected" ? (
                        <button
                          type="button"
                          className="btn btn-ghost"
                          disabled={authPending}
                          onClick={() => {
                            if (authPending) return;
                            setAuthAction("revoke");
                            auth.submit(() => runAction(actions.revokeOAuth, "OAuth disconnected"));
                          }}
                        >
                          <PendingIcon
                            pending={authPending && authAction === "revoke"}
                            icon={Check}
                          />
                          Disconnect OAuth
                        </button>
                      ) : null}
                    </>
                  ) : null}
                </div>
              </SettingsRow>
              <SettingsRow label="Stored credentials">
                <div className="flex flex-col gap-1 mono">
                  {integration.bearerToken ? (
                    <span>Bearer: ••••{integration.bearerToken.last4 ?? ""}</span>
                  ) : null}
                  {integration.staticHeaders.map((header) => (
                    <span key={header.name}>
                      {header.name}: ••••{header.last4 ?? ""}
                    </span>
                  ))}
                  {!integration.bearerToken && integration.staticHeaders.length === 0 ? (
                    <span>None</span>
                  ) : null}
                </div>
              </SettingsRow>
            </>
          )}
          <SettingsRow label="Connection status">
            <div className="flex items-center gap-2">
              <IntegrationStatus status={integration.status} failureStatus={failureStatus} />
              {actions.checkHealth ? (
                <IntegrationActionButton
                  icon={Activity}
                  run={() => runAction(actions.checkHealth ?? (() => Promise.resolve()))}
                >
                  Check now
                </IntegrationActionButton>
              ) : null}
            </div>
          </SettingsRow>
        </div>
      </SettingsSection>
      <IntegrationProjectAccessSection
        integrationName={integration.alias}
        provider="mcp"
        accessMode={integration.accessMode}
        selectedProjectIds={integration.selectedProjectIds}
        accessRevision={integration.accessRevision}
        projects={projects}
        actions={actions}
      />
      {integration.status === "disconnected" ? (
        <SettingsSection
          title="Reconnect"
          description="Reconnect this saved server without changing its URL, authentication, or project access."
          action={
            <IntegrationActionButton
              className="btn btn-primary"
              icon={RefreshCw}
              run={() => runAction(actions.reconnectIntegration, "MCP server reconnected")}
            >
              Reconnect server
            </IntegrationActionButton>
          }
        />
      ) : (
        <SettingsSection
          title="Disconnect"
          description="Disconnecting makes these tools unavailable while project access stays intact."
          action={
            <DisconnectControl
              title={`Disconnect ${integration.alias}?`}
              description="Agents lose this server's tools. The connection remains listed so an admin can see and repair it."
              confirmLabel="Disconnect server"
              onConfirm={actions.disconnect}
            />
          }
        />
      )}
      <SettingsSection
        title="Remove server"
        description="Deletes the saved server and its stored credentials. It disappears from every project."
        action={
          <DisconnectControl
            title={`Remove ${integration.alias}?`}
            description="Agents lose this server's tools. The saved connection and its stored credentials are deleted."
            confirmLabel="Remove server"
            onConfirm={actions.removeServer}
          />
        }
      />
    </div>
  );
}

function IntegrationActionButton({
  children,
  className = "btn btn-ghost",
  icon,
  run,
  testId,
}: {
  children: string;
  className?: string;
  icon: typeof Check;
  run: () => Promise<void>;
  testId?: string;
}) {
  const submission = useEditorSubmission(children);
  const pending = submission.asyncProps["data-async"] === "saving";
  return (
    <button
      type="button"
      className={className}
      disabled={pending}
      data-testid={testId}
      onClick={() => {
        submission.submit(run);
      }}
    >
      <PendingIcon pending={pending} icon={icon} />
      {children}
    </button>
  );
}

export function DisconnectControl({
  title,
  description,
  confirmLabel,
  pending: externalPending,
  onConfirm,
  testId,
}: {
  title: string;
  description: React.ReactNode;
  confirmLabel: string;
  pending?: boolean;
  onConfirm: () => Promise<void>;
  /** Names the trigger for the e2e specs, which have to tell a connection's
   *  disconnect apart from the MCP server's on the same shaped screen. */
  testId?: string;
}) {
  const [open, setOpen] = useState(false);
  const submission = useEditorSubmission(confirmLabel);
  const pending = externalPending === true || submission.asyncProps["data-async"] === "saving";
  return (
    <>
      <button
        type="button"
        className="btn btn-danger"
        disabled={pending}
        onClick={() => {
          setOpen(true);
        }}
        data-testid={testId}
      >
        {confirmLabel}
      </button>
      <AlertDialog
        open={open}
        onOpenChange={(next) => {
          if (next || !pending) setOpen(next);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{title}</AlertDialogTitle>
            <AlertDialogDescription>{description}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={pending}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={pending}
              onClick={(event) => {
                event.preventDefault();
                if (pending) return;
                submission.submit(async () => {
                  try {
                    await onConfirm();
                    setOpen(false);
                  } catch (error) {
                    toast.error(
                      `The connection could not be changed: ${errorDetail(error)}. Nothing has been removed.`,
                    );
                    throw error;
                  }
                });
              }}
            >
              <PendingIcon pending={pending} icon={Trash2} />
              {confirmLabel}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

export interface ProjectIntegrationView {
  id: string;
  wakeBots?: readonly WakeBotView[];
  provider: IntegrationProvider;
  status: IntegrationStatusCode;
  workspaceId?: string;
  workspaceName?: string | null;
  displayName?: string;
  alias?: string;
  url?: string;
  runtimeName?: string | null;
  workflowName?: string;
  isDefaultProject?: boolean;
}

/** What the project should know beyond the chip: why it is not connected, or
 *  where Slack work lands. Null when the chip says it all. */
function projectIntegrationDetail(integration: ProjectIntegrationView): string | null {
  if (integration.status !== "connected")
    return integrationStatusPresentation(integration.status).reason;
  if (integration.provider === "slack")
    return `${integration.runtimeName ?? "Needs a runtime"} · ${integration.workflowName ?? ""}${
      integration.isDefaultProject ? " · new work starts here" : ""
    }`;
  return null;
}

function ProjectProviderIdentity({ integration }: { integration: ProjectIntegrationView }) {
  const detail = projectIntegrationDetail(integration);
  const detailLine = detail ? (
    <span className="whitespace-normal text-12 text-[var(--t3)]">{detail}</span>
  ) : null;
  if (integration.provider === "slack") {
    return (
      <div className="flex min-w-0 items-center gap-2.5">
        <span className="grid size-6 shrink-0 place-items-center rounded-6 bg-[#4a154b] text-11 font-semibold text-white">
          SL
        </span>
        <span className="flex min-w-0 flex-col">
          <span className="name">Slack</span>
          <span className="truncate text-12 text-[var(--t3)]">
            {integration.workspaceName ?? integration.workspaceId ?? "Workspace"}
          </span>
          {detailLine}
        </span>
      </div>
    );
  }
  if (integration.provider === "github_app" || integration.provider === "gitlab_bot") {
    const github = integration.provider === "github_app";
    return (
      <div className="flex min-w-0 items-center gap-2.5">
        {github ? (
          <GithubIcon className="size-6 shrink-0" />
        ) : (
          <GitlabIcon className="size-6 shrink-0" />
        )}
        <span className="flex min-w-0 flex-col">
          <span className="name">{github ? "GitHub App" : "GitLab bot"}</span>
          <span className="truncate text-12 text-[var(--t3)]">
            {integration.workspaceName ?? integration.displayName}
          </span>
          {detailLine}
        </span>
      </div>
    );
  }
  return (
    <div className="flex min-w-0 items-center gap-2.5">
      <span className="grid size-6 shrink-0 place-items-center rounded-6 bg-zinc-700 text-11 font-semibold text-white">
        M
      </span>
      <span className="flex min-w-0 flex-col">
        <span className="mono name truncate">{integration.alias ?? "MCP"}</span>
        {/* No max-width of its own: the cell caps it, as in the organization
            table. */}
        <span className="truncate text-12 text-[var(--t3)]" title={integration.url}>
          {integration.url}
        </span>
        {detailLine}
      </span>
    </div>
  );
}

interface WakeBotView {
  entityId: string;
  name: string | null;
}

type SaveWakeBots = (
  integrationId: string,
  keep: string[],
  add: string[],
) => Promise<readonly WakeBotView[]>;

function ProjectIntegrationRow({
  integration,
  canManage,
  onSaveWakeBots,
}: {
  integration: ProjectIntegrationView;
  canManage: boolean;
  onSaveWakeBots?: SaveWakeBots;
}) {
  const [expanded, setExpanded] = useState(false);
  const expandable = integration.provider !== "mcp";
  const bots = integration.wakeBots ?? [];
  return (
    <>
      <TableRow
        data-testid={`settings-project-integration-row-${integration.id}`}
        {...(expandable
          ? rowActivation(() => {
              setExpanded(!expanded);
            })
          : {})}
        aria-expanded={expandable ? expanded : undefined}
        className={expandable ? "cursor-pointer" : undefined}
      >
        <TableCell className="w-full max-w-0">
          <div className="flex min-w-0 items-center gap-2">
            {expandable ? (
              <SettingsExpandChevron expanded={expanded} />
            ) : (
              <span className="size-5 shrink-0" />
            )}
            <ProjectProviderIdentity integration={integration} />
            {!expanded && bots.length > 0 && (
              <span className="chip inactive pill shrink-0 whitespace-nowrap">
                {bots.length} wake {bots.length === 1 ? "bot" : "bots"}
              </span>
            )}
          </div>
        </TableCell>
        <TableCell className="w-px whitespace-nowrap">
          <StatusChip status={integration.status} />
        </TableCell>
      </TableRow>
      {expandable && expanded && (
        <SettingsDetailRow
          colSpan={PROJECT_COLUMNS.length}
          data-testid={`settings-project-integration-detail-${integration.id}`}
        >
          <WakeBotsEditor integration={integration} canManage={canManage} onSave={onSaveWakeBots} />
        </SettingsDetailRow>
      )}
    </>
  );
}

function WakeBotsEditor({
  integration,
  canManage,
  onSave,
}: {
  integration: ProjectIntegrationView;
  canManage: boolean;
  onSave?: SaveWakeBots;
}) {
  const bots = integration.wakeBots ?? [];
  const label = (name: string) =>
    integration.provider === "slack" ? `@${name.replace(/^@/, "")}` : name;
  const [items, setItems] = useState<PillInputItem[]>(
    bots.map((bot) => ({ id: bot.entityId, label: label(bot.name ?? bot.entityId) })),
  );
  const [draft, setDraft] = useState("");
  const addNames = (names: string[]) => {
    submission.changed();
    setItems((current) => {
      const next = [...current];
      for (const name of names) {
        const formatted = label(name);
        if (!next.some((item) => item.label.toLowerCase() === formatted.toLowerCase())) {
          next.push({ id: `new:${formatted}`, label: formatted });
        }
      }
      return next;
    });
  };
  const submission = useEditorSubmission(`wake-bots:${integration.id}`);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const dirty =
    !!draft.trim() ||
    items.length !== bots.length ||
    items.some((item) => !bots.some((bot) => bot.entityId === item.id));
  const save = async (buffer: string) => {
    if (!canManage || !onSave) return;
    const values = [...items];
    for (const name of buffer
      .split(",")
      .map((name) => name.trim())
      .filter(Boolean)) {
      const formatted = label(name);
      if (!values.some((item) => item.label.toLowerCase() === formatted.toLowerCase()))
        values.push({ id: `new:${formatted}`, label: formatted });
    }
    const existingIds = new Set(bots.map((bot) => bot.entityId));
    setPending(true);
    setError(null);
    try {
      const saved = await onSave(
        integration.id,
        values.filter((item) => existingIds.has(item.id)).map((item) => item.id),
        values.filter((item) => !existingIds.has(item.id)).map((item) => item.label),
      );
      const acknowledged = saved.map((bot) => ({
        id: bot.entityId,
        label: label(bot.name ?? bot.entityId),
      }));
      if (!submission.matches()) {
        setItems((current) =>
          current.map(
            (item) =>
              acknowledged.find(
                (savedItem) => savedItem.label.toLowerCase() === item.label.toLowerCase(),
              ) ?? item,
          ),
        );
        return;
      }
      setItems(acknowledged);
      setDraft("");
    } catch (cause) {
      const message = errorText(cause, "Could not save wake bots");
      setError(message);
      if (!submission.matches()) throw cause;
      setDraft("");
      setItems(
        values.map((item) => ({
          ...item,
          error: message.includes(item.label.replace(/^@/, "")) ? message : undefined,
        })),
      );
      throw cause;
    } finally {
      setPending(false);
    }
  };
  const submit = (buffer: string): void => {
    if (!canManage || !onSave || pending || !dirty) return;
    // Submit the captured buffer with the current items so Enter includes
    // newly committed pills before React renders them.
    submission.submit(() => save(buffer));
  };
  return (
    <div className="space-y-3 px-5 py-4 sm:pl-10">
      <div>
        <h3 className="text-13 font-semibold">Wake bots</h3>
        <p className="shead-desc">
          These bots act like a member: they can create tasks, @unc and wake a task once. Other bots
          reach the agent as context with the next message.
        </p>
      </div>
      <div {...submission.asyncProps} className="rounded-8">
        <PillsInput
          items={items}
          inputValue={draft}
          onInputValueChange={(value) => {
            if (value === draft) return;
            submission.changed();
            setDraft(value);
          }}
          onAdd={addNames}
          onSubmit={submit}
          trailing={
            canManage && dirty ? (
              <InlineSaveCheck
                data-testid="settings-wake-bots-save"
                disabled={pending || !onSave}
                onSave={() => {
                  submit(draft);
                }}
              />
            ) : undefined
          }
          onRemove={(id) => {
            submission.changed();
            setItems((current) => current.filter((item) => item.id !== id));
          }}
          readOnly={!canManage}
          ariaLabel="Wake bots"
          placeholder="No wake bots: bot activity reaches the agent as context only"
          error={error}
        />
      </div>
      {error && (
        <p role="alert" className="text-12 text-destructive">
          {error}
        </p>
      )}
      <p className="shead-desc">
        {canManage
          ? "Names are resolved to the bot’s account on save. Separate names with commas."
          : "Only organization owners and admins can change wake bots."}
      </p>
    </div>
  );
}

export function ProjectIntegrationListView({
  projectSlug,
  accountSlug,
  canManage = false,
  onSaveWakeBots,
  integrations,
  totalAccountIntegrations,
  isLoading,
  onOpenOrganizationSettings,
}: {
  projectSlug: string;
  accountSlug: string;
  canManage?: boolean;
  onSaveWakeBots?: SaveWakeBots;
  integrations: readonly ProjectIntegrationView[];
  totalAccountIntegrations: number;
  isLoading: boolean;
  onOpenOrganizationSettings: () => void;
}) {
  return (
    <SettingsSection
      title="Available integrations"
      description={`Managed in ${accountSlug}'s organization settings. Agents in this project can use their tools.`}
      action={
        integrations.length > 0 ? (
          <button type="button" className="btn btn-ghost" onClick={onOpenOrganizationSettings}>
            Organization settings
          </button>
        ) : undefined
      }
      data-testid="settings-project-integrations"
    >
      {isLoading ? (
        <SettingsLoading />
      ) : integrations.length === 0 ? (
        <SettingsEmpty
          title="No integrations reach this project"
          description={
            <>
              {totalAccountIntegrations === 0
                ? `${accountSlug} has no connected integrations. An owner or admin can add one in organization settings.`
                : `${accountSlug} has ${String(totalAccountIntegrations)} ${totalAccountIntegrations === 1 ? "connection" : "connections"}. An owner or admin limited each one to projects that do not include ${projectSlug}.`}
              <button
                type="button"
                className="btn btn-ghost mt-3 block"
                onClick={onOpenOrganizationSettings}
              >
                Organization settings
              </button>
            </>
          }
        />
      ) : (
        <SettingsTable columns={PROJECT_COLUMNS} data-testid="settings-project-integrations-table">
          {integrations.map((integration) => (
            <ProjectIntegrationRow
              key={integration.id}
              integration={integration}
              canManage={canManage}
              onSaveWakeBots={onSaveWakeBots}
            />
          ))}
        </SettingsTable>
      )}
    </SettingsSection>
  );
}
