import { lockGitCoverageChange } from "@/server/git/coverage-gates";
import { lockNormalWorkAccounts, lockNormalWorkProjects } from "@/server/db/normal-work-authority";
import { publishRepositoryGrantLoss } from "@/server/git/repository-grant-loss";
import { visibleIntegrationProvider } from "@/server/integrations/visible-provider";
import { listProjectWakeBots } from "@/server/integrations/wake-bot-settings";
import { MAX_INPUT_IDS } from "@/server/trpc/input-bounds";
import { latestResultCardObservation } from "@/server/integrations/slack/result-card-projections";
import { taskChannels } from "@/server/db/schema";
import {
  prepareDirectoryRoutingMetadata,
  withRoutingMetadataRetry,
} from "@/server/integrations/routing/metadata-authority";
import {
  AccountDeletionStartedError,
  lockAccountNotDeleting,
} from "@/server/db/account-deletion-authority";
import {
  requestBindingChannelRebind,
  requestInstallationChannelRebind,
} from "@/server/integrations/outbound/channel-rebind-demand";
import { setConnectionDefaultProject } from "@/server/integrations/routing/admission";
import { seedLoopsForBinding } from "@/server/integrations/routing/loop-seeds";
import { syntheticGitlabComIntegrationProjection } from "@/server/integrations/slack/provider-storage";
import { onMcpCredentialsChanged } from "@/server/mcp/live-config";
import { captureGrantChange, emitIntegrationChange } from "@/server/integrations/change-events";
import { mergeDueDemandForColumn } from "@/server/scheduler/retry-demand";
import { requestBindingChannelStatusRefresh } from "@/server/integrations/outbound/status-refresh";
// Directory + identity administration.
//
// Two halves that deliberately live together because they answer one question —
// "who is this person?" — from two directions:
//
//   * the unc-side roster (`project_members`, `members.title`), which is what
//     agents are told at spawn, and
//   * the Slack-side binding (`external_identities`), which is what turns a
//     Slack id into an unc user.
//
// **The unc-side half is descriptive metadata only.** Nothing here or anywhere
// else may read `project_members` to decide what someone is allowed to do; see
// the table comment in `db/schema.ts`. This router is one of exactly three
// files permitted to touch it, and a test enforces that.
//
// The UI for all of this is W14's. These procedures are the server half.
import { TRPCError } from "@trpc/server";
import { and, asc, eq, gt, inArray, isNotNull, isNull, ne, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { z } from "zod";
import { isSlackRateLimitRecent } from "@/lib/slack-rate-limit";
import { bindRejectionMessage, type SlackBindingPairCheck } from "@/lib/slack-binding-pair";
import type { AppDb } from "@/server/db/client";
import {
  accounts,
  accountIntegrationProjects,
  accountIntegrations,
  externalIdentities,
  externalIdentityClaims,
  members,
  projectIntegrations,
  projectMembers,
  projects,
  runtimes,
  taskStates,
  tasks,
  users,
  workflows,
  MEMBER_TITLE_MAX,
  PROJECT_RESPONSIBILITY_MAX,
} from "@/server/db/schema";
import {
  asSlackAccountIntegration,
  createSlackAuthTestClient,
  defaultAccountSlackClientFactory,
  isSlackBotUser,
  probeSlackInstallationHealth,
  SlackApiError,
  flattenSlackBindingContext,
  type SlackClient,
} from "@/server/integrations/slack/client";
import {
  connectSlackInstallation,
  rotateSlackInstallationCredentials,
  SlackAdminError,
} from "@/server/integrations/slack/admin";
import { isSlackUserEligibleForAutoBinding } from "@/server/integrations/slack/eligibility";
import { mapIdentityByAdmin } from "@/server/integrations/slack/identity";
import { issueAdminClaimToken, redeemClaim } from "@/server/integrations/slack/claim";
import {
  requestCanvasSyncForAccountIntegration,
  requestCanvasSyncForDmOwner,
  requestCanvasSyncForProjects,
} from "@/server/integrations/slack/canvas-sync-requests";
import { resolveUsableExternalPublicOrigin } from "@/server/lib/external-origin";
import { requestRosterScan } from "@/server/integrations/slack/roster";
import { invalidateSlackSelfIdentityCache } from "@/server/integrations/slack/echo";
import {
  assertAdminOfAccount,
  assertRuntimeEligible,
  assertMemberOfAccount,
  getProjectForUser,
} from "@/server/trpc/access";
import { protectedProcedure, router } from "@/server/trpc/init";
import { assertGeneralWorkflow, lockWorkflowForKind } from "@/server/engine/workflow-kind";
import {
  assessRuntimeDispatchabilityFor,
  lockRuntimeForRouting,
} from "@/server/engine/runtime-dispatchability";
import { runtimeMatchesTaskOwner } from "@/server/engine/runtime-pinning";
import {
  listSlackProjectBindingProjections,
  listAccountIntegrationGrantProjectIds,
  disconnectSlackInstallationStorage,
  getRedactedAccountIntegrationProjection,
  listRedactedAccountIntegrationProjections,
  listRedactedProjectIntegrationProjections,
  listSlackAccountBindingProjections,
  listSlackBindingAdminContexts,
  loadSlackAccountIntegration,
  loadSlackInstallationAdminProjection,
  readSlackBindingTaskNotifications,
  setSlackInstallationPolicy,
  updateSlackBindingPolicy,
  writeSlackBindingSettingsRow,
  writeSlackInstallationPolicyInTransaction,
} from "@/server/integrations/slack/provider-storage";

type DirectoryTx = Parameters<Parameters<AppDb["transaction"]>[0]>[0];
type DirectoryDb = AppDb | DirectoryTx;

/** Trimmed value, or null for absent/blank. */
function normalizeText(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed.length === 0 ? null : trimmed;
}

const accessModeSchema = z.enum(["all_projects", "selected_projects"]);
const accessProjectSchema = z.object({
  projectId: z.string().min(1),
  runtimeId: z.string().min(1).nullable(),
  workflowId: z.string().min(1).nullable(),
});

interface AccessProjectInput {
  projectId: string;
  runtimeId: string | null;
  workflowId: string | null;
}

interface AccessRuleInput {
  mode: "all_projects" | "selected_projects";
  projects: AccessProjectInput[];
}

// A Selected edit excludes readers of this project, including absence
// checks. Replacing All with its complement needs the whole definition.
async function lockProjectAccessEdit(
  tx: DirectoryTx,
  original: Awaited<ReturnType<typeof getAccountIntegrationForAdmin>>,
  input: { accountIntegrationId: string; projectId: string; accessRevision: number },
) {
  const git = isCoverageProvider(original.provider);
  const selected = git && original.accessMode === "selected_projects";
  if (git) {
    await lockNormalWorkAccounts(tx, { accountIds: [original.accountId] });
    if (selected) await lockGitCoverageChange(tx, original.accountId, input.projectId);
  }
  const [integration] = await tx
    .select()
    .from(accountIntegrations)
    .where(visibleIntegrationId(input.accountIntegrationId))
    .limit(1)
    .for(selected ? "no key update" : "update");
  if (!integration) {
    throw new TRPCError({ code: "NOT_FOUND", message: "integration_not_found" });
  }
  if (
    integration.accountId !== original.accountId ||
    integration.provider !== original.provider ||
    (git && integration.accessMode !== original.accessMode) ||
    integration.accessRevision !== input.accessRevision
  ) {
    throw new TRPCError({ code: "CONFLICT", message: "integration_access_changed" });
  }
  return { integration, selected };
}

function visibleIntegrationId(id: string) {
  return and(visibleIntegrationProvider(), eq(accountIntegrations.id, id));
}

async function getAccountIntegrationForAdmin(
  ctx: { db: Parameters<typeof assertAdminOfAccount>[0]; session: { user: { id: string } } },
  accountIntegrationId: string,
) {
  const integration = await getRedactedAccountIntegrationProjection(ctx.db, accountIntegrationId);
  if (!integration) {
    throw new TRPCError({ code: "NOT_FOUND", message: "integration_not_found" });
  }
  await assertAdminOfAccount(ctx.db, ctx.session.user.id, integration.accountId);
  if (integration.provider === "gitlab_instance") {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: `GitLab instance integration ${integration.id} is not a project integration`,
    });
  }
  if (integration.provider === "slack" && !integration.externalWorkspaceId) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: `Slack integration ${integration.id} has no workspace id; reconnect it`,
    });
  }
  return { ...integration, provider: integration.provider };
}

/** Coverage providers own their lifecycle writers; only grants are managed here. */
function isCoverageProvider(provider: string): provider is "github_app" | "gitlab_bot" {
  return provider === "github_app" || provider === "gitlab_bot";
}

function coverageProviderRefusal(provider: "github_app" | "gitlab_bot"): TRPCError {
  const label = provider === "github_app" ? "GitHub App" : "GitLab bot";
  return new TRPCError({
    code: "BAD_REQUEST",
    message: `${label} integrations have no credentials or Slack settings to manage here`,
  });
}

/** GitHub App installations and GitLab bots have no credentials or Slack lifecycle to manage here. */
function assertNotGithubApp(provider: string): void {
  if (isCoverageProvider(provider)) throw coverageProviderRefusal(provider);
}

/** `assertNotGithubApp` for a procedure whose loader refuses non-Slack rows first. */
async function refuseGithubAppForAdmin(
  ctx: { db: Parameters<typeof assertAdminOfAccount>[0]; session: { user: { id: string } } },
  accountIntegrationId: string,
): Promise<void> {
  const [row] = await ctx.db
    .select({ provider: accountIntegrations.provider, accountId: accountIntegrations.accountId })
    .from(accountIntegrations)
    .where(eq(accountIntegrations.id, accountIntegrationId))
    .limit(1);
  if (!row || !isCoverageProvider(row.provider)) return;
  await assertAdminOfAccount(ctx.db, ctx.session.user.id, row.accountId);
  throw coverageProviderRefusal(row.provider);
}

/** A coverage provider's grant change changes which projects may use it. */
async function emitGithubAppAccessChange(
  tx: DirectoryTx,
  integration: { id: string; accountId: string; provider: string; lifecycleRevision: number },
  accessRevision: number,
  grantChange: Awaited<ReturnType<typeof captureGrantChange>> | undefined,
): Promise<void> {
  if (!isCoverageProvider(integration.provider) || !grantChange) return;

  await emitIntegrationChange(tx, {
    accountId: integration.accountId,
    integrationId: integration.id,
    provider: integration.provider,
    kind: await grantChange(),
    lifecycleRevision: integration.lifecycleRevision,
    accessRevision,
  });
}

async function getSlackAccountIntegrationForAdmin(
  ctx: { db: Parameters<typeof assertAdminOfAccount>[0]; session: { user: { id: string } } },
  accountIntegrationId: string,
) {
  const integration = await loadSlackInstallationAdminProjection(ctx.db, accountIntegrationId);
  if (!integration) {
    throw new TRPCError({ code: "NOT_FOUND", message: "integration_not_found" });
  }
  await assertAdminOfAccount(ctx.db, ctx.session.user.id, integration.accountId);
  return integration;
}

function assertDistinctAccessProjects(projectsInput: readonly AccessProjectInput[]): void {
  const ids = new Set<string>();
  for (const { projectId } of projectsInput) {
    if (ids.has(projectId)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: `Project ${projectId} is listed more than once`,
      });
    }
    ids.add(projectId);
  }
}

/** A revision-guarded Slack installation policy write lost to a concurrent change. */
function integrationChangedError(integration: {
  id: string;
  lifecycleRevision: number;
  accessRevision: number;
}): TRPCError {
  return new TRPCError({
    code: "CONFLICT",
    message: `Integration ${integration.id} changed while saving (expected lifecycle revision ${String(integration.lifecycleRevision)}, access revision ${String(integration.accessRevision)}); reload and retry`,
  });
}

/** A revision-guarded Slack binding settings write lost to a concurrent change. */
function bindingSettingsChangedError(projectId: string, bindingRevision: number): TRPCError {
  return new TRPCError({
    code: "CONFLICT",
    message: `The Slack binding for project ${projectId} changed while saving (expected binding revision ${String(bindingRevision)}); reload and retry`,
  });
}

interface AccessRuleIntegration {
  id: string;
  accountId: string;
  provider: "slack" | "mcp" | "github_app" | "gitlab_bot";
  accessMode: "all_projects" | "selected_projects";
  defaultProjectId: string | null;
  accessRevision: number;
}

async function validateAccessProjects(
  db: DirectoryDb,
  integration: AccessRuleIntegration,
  rule: AccessRuleInput,
  actorUserId: string,
): Promise<void> {
  assertDistinctAccessProjects(rule.projects);
  if (rule.projects.length === 0) return;
  const projectIds = rule.projects.map((project) => project.projectId);
  const rows = await db
    .select({ id: projects.id })
    .from(projects)
    .where(and(eq(projects.accountId, integration.accountId), inArray(projects.id, projectIds)));
  if (rows.length !== projectIds.length) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "project_not_in_account" });
  }
  if (integration.provider !== "slack") return;
  for (const project of rule.projects) {
    if (!project.runtimeId || !project.workflowId) {
      const missing = !project.runtimeId
        ? !project.workflowId
          ? "runtime and workflow"
          : "runtime"
        : "workflow";
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: `Project ${project.projectId} needs a default ${missing} for Slack`,
      });
    }
    await assertBindingDefaults(
      db,
      {
        projectId: project.projectId,
        runtimeId: project.runtimeId,
        workflowId: project.workflowId,
      },
      actorUserId,
    );
  }
}

async function loadGrantedProjectIds(
  db: DirectoryDb,
  accountIntegrationId: string,
): Promise<Set<string>> {
  const rows = await db
    .select({ projectId: accountIntegrationProjects.projectId })
    .from(accountIntegrationProjects)
    .where(eq(accountIntegrationProjects.accountIntegrationId, accountIntegrationId));
  return new Set(rows.map((row) => row.projectId));
}

async function computeLostProjectIds(
  db: DirectoryDb,
  integration: Pick<typeof accountIntegrations.$inferSelect, "id" | "accountId" | "accessMode">,
  rule: AccessRuleInput,
): Promise<string[]> {
  if (rule.mode === "all_projects") return [];
  const finalIds = new Set(rule.projects.map((project) => project.projectId));
  if (integration.accessMode === "all_projects") {
    const rows = await db
      .select({ id: projects.id })
      .from(projects)
      .where(eq(projects.accountId, integration.accountId));
    return rows.map((row) => row.id).filter((id) => !finalIds.has(id));
  }
  const oldIds = await loadGrantedProjectIds(db, integration.id);
  return [...oldIds].filter((id) => !finalIds.has(id));
}

async function previewAccessRule(
  db: AppDb,
  integration: AccessRuleIntegration,
  rule: AccessRuleInput,
  actorUserId: string,
) {
  await validateAccessProjects(db, integration, rule, actorUserId);
  const lostProjectIds = await computeLostProjectIds(db, integration, rule);
  const affectedRows =
    lostProjectIds.length === 0
      ? []
      : await db
          .select({
            projectId: projects.id,
            projectSlug: projects.slug,
            projectDisplayName: projects.slug,
            bindingId: projectIntegrations.id,
            bindingStatus: sql<SlackBindingStatus | null>`CASE
            WHEN ${projectIntegrations.id} IS NULL THEN NULL
            WHEN ${projectIntegrations.disabledReason} = 'access_revoked' THEN 'access_revoked'
            WHEN ${projectIntegrations.disabledReason} = 'project_deleted' THEN 'project_deleted'
            WHEN ${projectIntegrations.disabledReason} = 'disconnected' THEN 'disconnected'
            WHEN ${projectIntegrations.disabledReason} = 'uninstalled' THEN 'uninstalled'
            WHEN ${projectIntegrations.disabledReason} = 'revoked' THEN 'tokens_revoked'
            ELSE 'enabled'
          END`,
            willDisableBinding: sql<boolean>`${projectIntegrations.id} IS NOT NULL AND ${projectIntegrations.disabledAt} IS NULL`,
          })
          .from(projects)
          .leftJoin(
            projectIntegrations,
            and(
              eq(projectIntegrations.projectId, projects.id),
              eq(projectIntegrations.accountIntegrationId, integration.id),
            ),
          )
          .where(
            and(
              eq(projects.accountId, integration.accountId),
              inArray(projects.id, lostProjectIds),
            ),
          );
  const bindingIds = affectedRows.flatMap((row) => (row.bindingId ? [row.bindingId] : []));
  // Count active task channels under their current project binding.
  const openRows =
    bindingIds.length === 0
      ? []
      : await db
          .select({
            bindingId: projectIntegrations.id,
            count: sql<number>`count(${taskChannels.id})::int`,
          })
          .from(taskChannels)
          .innerJoin(tasks, eq(tasks.id, taskChannels.taskId))
          .innerJoin(
            projectIntegrations,
            and(
              eq(projectIntegrations.projectId, tasks.projectId),
              sql`${taskChannels.coordinates}->>'installationId' = ${projectIntegrations.accountIntegrationId}`,
            ),
          )
          .innerJoin(taskStates, eq(taskStates.taskId, tasks.id))
          .where(
            and(
              eq(taskChannels.provider, "slack"),
              eq(taskChannels.status, "active"),
              ne(taskStates.phase, "closed"),
              inArray(projectIntegrations.id, bindingIds),
            ),
          )
          .groupBy(projectIntegrations.id);
  const openByBinding = new Map(openRows.map((row) => [row.bindingId, row.count]));
  const affected = affectedRows.map((row) => ({
    ...row,
    openSlackConversationCount: row.bindingId ? (openByBinding.get(row.bindingId) ?? 0) : 0,
    stopsNewSlackConversations: row.projectId === integration.defaultProjectId,
  }));
  return {
    accessRevision: integration.accessRevision,
    affected,
  };
}

/**
 * Load an integration by project, asserting the caller admins its account.
 *
 * A project may carry more than one binding — uniqueness is
 * `(projectId, provider, externalWorkspaceId)` — so `integrationId` is how the
 * caller says WHICH. Omitting it is fine while a project has exactly one
 * binding and an explicit CONFLICT once it has two.
 */
async function getIntegrationForAdmin(
  ctx: { db: Parameters<typeof assertAdminOfAccount>[0]; session: { user: { id: string } } },
  args: { projectId: string; integrationId?: string },
) {
  const project = await getProjectForUser(ctx.db, ctx.session.user.id, args.projectId);
  await assertAdminOfAccount(ctx.db, ctx.session.user.id, project.accountId);
  const matches = await listSlackBindingAdminContexts(ctx.db, {
    projectId: args.projectId,
    bindingId: args.integrationId,
  });
  const match = matches[0];
  if (!match) {
    throw new TRPCError({ code: "NOT_FOUND", message: "integration_not_found" });
  }
  // Refuse to guess. `setSelfServeClaimEnabled(false)` on the wrong binding
  // reports success while leaving the door it was meant to close wide open.
  if (!args.integrationId && matches.length > 1) {
    throw new TRPCError({
      code: "CONFLICT",
      message: `Project ${args.projectId} has ${String(matches.length)} Slack bindings; pick one by integration id`,
    });
  }
  return flattenSlackBindingContext(match);
}

/** Input shared by every procedure that addresses one binding. */
const integrationTarget = {
  projectId: z.string().min(1),
  integrationId: z.string().min(1).optional(),
};

/** Input shared by every procedure that addresses one workspace's identities. */
const identityTarget = { accountIntegrationId: z.string().min(1) };

/**
 * The credential-bearing installation, for the identity procedures that must
 * actually call Slack.
 *
 * Slack identities are keyed by WORKSPACE — `(accountId, provider,
 * externalWorkspaceId, externalUserId)` — so they are addressed through the
 * connection, never through one project's binding, which would scope a
 * workspace-wide fact to whichever project the admin happened to open.
 */
async function getSlackIdentityContextForAdmin(
  ctx: { db: AppDb; session: { user: { id: string } } },
  accountIntegrationId: string,
) {
  const redacted = await getSlackAccountIntegrationForAdmin(ctx, accountIntegrationId);
  const runtime = await loadSlackAccountIntegration(ctx.db, accountIntegrationId);
  if (!runtime) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: `Slack integration ${accountIntegrationId} has no stored installation; reconnect it`,
    });
  }
  return { redacted, integration: asSlackAccountIntegration(runtime) };
}

class BindingPairError extends TRPCError {
  constructor(
    readonly field: "runtime" | "workflow" | "pair",
    readonly reason: string,
    readonly detail?: string,
  ) {
    super({ code: "BAD_REQUEST", message: reason });
  }
}

/** Preflight runtime/workflow checks; the write transaction repeats them under locks. */
async function assertBindingDefaults(
  db: DirectoryDb,
  input: { projectId: string; runtimeId: string; workflowId: string },
  actorUserId: string,
  creatorUserId?: string | null,
): Promise<void> {
  const [project] = await db
    .select({ accountId: projects.accountId })
    .from(projects)
    .where(eq(projects.id, input.projectId))
    .limit(1);
  const [runtime] = await db
    .select()
    .from(runtimes)
    .where(eq(runtimes.id, input.runtimeId))
    .limit(1);
  if (!runtime) throw new BindingPairError("runtime", "no_runtime_bound");
  if (!project) throw new TRPCError({ code: "BAD_REQUEST", message: "project_not_in_account" });
  try {
    await assertRuntimeEligible(db, runtime, project.accountId, actorUserId);
  } catch (error) {
    if (!(error instanceof TRPCError) || error.code !== "FORBIDDEN") throw error;
    throw new BindingPairError("runtime", "runtime_ineligible");
  }
  if (creatorUserId !== undefined && !runtimeMatchesTaskOwner(runtime, creatorUserId))
    throw new BindingPairError("runtime", "runtime_ineligible");
  const [workflow] = await db
    .select()
    .from(workflows)
    .where(eq(workflows.id, input.workflowId))
    .limit(1);
  assertLockedBindingWorkflow(workflow, input.projectId);
  await assertBindingModels(db, input);
}

function assertLockedBindingWorkflow(
  workflow: typeof workflows.$inferSelect | null | undefined,
  projectId: string,
): asserts workflow is typeof workflows.$inferSelect {
  if (workflow?.projectId === projectId)
    assertGeneralWorkflow(workflow, (message) => new BindingPairError("workflow", message));
  if (
    workflow?.projectId !== projectId ||
    workflow.deletedAt !== null ||
    workflow.isManagerWorkflow ||
    workflow.isGoalWorkflow
  ) {
    throw new BindingPairError("workflow", "workflow_not_in_project");
  }
}

async function assertBindingModels(
  db: DirectoryDb,
  input: { projectId: string; runtimeId: string | null; workflowId: string },
): Promise<void> {
  const assessment = await assessRuntimeDispatchabilityFor(db, input);
  if (assessment.kind === "blocked")
    throw new BindingPairError(
      assessment.reason === "models_unavailable" ? "pair" : "runtime",
      assessment.reason,
      assessment.detail,
    );
}

/** Recheck picker eligibility, task ownership and models on the locked runtime. */
async function assertLockedBindingDispatchable(
  tx: DirectoryTx,
  input: Parameters<typeof lockRuntimeForRouting>[1],
  workflow: typeof workflows.$inferSelect,
): Promise<void> {
  const locked = await lockRuntimeForRouting(tx, input);
  if (locked.kind === "blocked") throw new BindingPairError("runtime", locked.reason);
  await assertBindingModels(tx, {
    projectId: input.projectId,
    runtimeId: input.runtimeId,
    workflowId: workflow.id,
  });
}

function mapSlackAdminError(error: Error): never {
  if (error instanceof AccountDeletionStartedError)
    throw new TRPCError({ code: "CONFLICT", message: error.message });
  if (error instanceof SlackAdminError) {
    throw new TRPCError({
      code: error.code === "integration_lifecycle_changed" ? "CONFLICT" : "BAD_REQUEST",
      message: error.code,
    });
  }
  throw new TRPCError({ code: "BAD_REQUEST", message: "slack_auth_failed" });
}

/**
 * Two independent health axes. `credentials` answers "does the token still
 * work?" (the `auth.test` re-run, unchanged) — it says nothing about whether
 * Slack has ever delivered an event to this binding, which is what `events`
 * answers from the durable `lastInboundEvent*` columns. A binding can be
 * `credentials: valid` and `events: never_received` at the same time — that
 * combination is exactly the "Healthy" panel lied about before this column
 * existed, so the two must never be collapsed back into one label.
 */
type SlackCredentialsVerdict =
  | { status: "disabled" }
  | { status: "unchecked" }
  | { status: "valid" }
  | { status: "invalid"; reason: string };

type SlackEventsVerdict =
  | { status: "never_received" }
  | { status: "received"; at: Date; type: string; channelId: string | null };

export type AccountIntegrationStatus =
  | "connected"
  | "suspended"
  | "sync_failed"
  | "unchecked"
  | "credentials_invalid"
  | "oauth_disconnected"
  | "uninstalled"
  | "tokens_revoked"
  | "disconnected"
  | "token_expired";

export type SlackBindingStatus =
  | "enabled"
  | "access_revoked"
  | "project_deleted"
  | "disconnected"
  | "uninstalled"
  | "tokens_revoked";

function deriveCredentialsVerdict(row: {
  disabledAt: Date | null;
  healthError: string | null;
  healthCheckedAt: Date | null;
}): SlackCredentialsVerdict {
  if (row.disabledAt) return { status: "disabled" };
  if (row.healthError) return { status: "invalid", reason: row.healthError };
  if (row.healthCheckedAt) return { status: "valid" };
  return { status: "unchecked" };
}

interface EventsInput {
  lastInboundEventAt: Date | null;
  lastInboundEventType: string | null;
  lastInboundEventChannelId: string | null;
}
function deriveEventsVerdict(row: EventsInput & { provider: "gitlab_instance" }): {
  status: "not_applicable";
};
function deriveEventsVerdict(row: EventsInput): SlackEventsVerdict;
function deriveEventsVerdict(row: {
  provider?: "slack" | "mcp" | "gitlab_instance";
  lastInboundEventAt: Date | null;
  lastInboundEventType: string | null;
  lastInboundEventChannelId: string | null;
}): SlackEventsVerdict | { status: "not_applicable" } {
  if (row.provider === "gitlab_instance") return { status: "not_applicable" };
  if (!row.lastInboundEventAt || !row.lastInboundEventType) return { status: "never_received" };
  return {
    status: "received",
    at: row.lastInboundEventAt,
    type: row.lastInboundEventType,
    channelId: row.lastInboundEventChannelId,
  };
}

export const directoryRouter = router({
  /* ——— unc-side roster (descriptive, never authorization) ——— */

  listProjectMembers: protectedProcedure
    .input(z.object({ projectId: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const rows = await ctx.db
        .select({
          userId: projectMembers.userId,
          name: users.name,
          email: users.email,
          title: members.title,
          responsibility: projectMembers.responsibility,
          createdAt: projectMembers.createdAt,
        })
        .from(projectMembers)
        .innerJoin(
          members,
          and(
            eq(members.organizationId, projectMembers.accountId),
            eq(members.userId, projectMembers.userId),
          ),
        )
        .innerJoin(users, eq(users.id, projectMembers.userId))
        .where(
          and(eq(projectMembers.projectId, input.projectId), eq(projectMembers.inDirectory, true)),
        )
        .orderBy(asc(projectMembers.createdAt), asc(projectMembers.userId));
      return rows;
    }),

  upsertProjectMember: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        userId: z.string().min(1),
        // Capped because it is injected into every agent prompt on every spawn.
        responsibility: z.string().max(PROJECT_RESPONSIBILITY_MAX).nullable().optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      await assertAdminOfAccount(ctx.db, ctx.session.user.id, project.accountId);
      // The composite FK would reject this anyway; the explicit check makes it a
      // domain error rather than a 23503.
      await assertMemberOfAccount(ctx.db, input.userId, project.accountId);

      const responsibility = normalizeText(input.responsibility);
      // Upsert rather than read-then-insert: two admins curating the same person
      // concurrently would otherwise surface a raw unique violation as a 500.
      const [row] = await ctx.db
        .insert(projectMembers)
        .values({
          id: ulid(),
          accountId: project.accountId,
          projectId: input.projectId,
          userId: input.userId,
          responsibility,
          inDirectory: true,
        })
        .onConflictDoUpdate({
          target: [projectMembers.projectId, projectMembers.userId],
          set: {
            responsibility,
            inDirectory: true,
            updatedAt: new Date(),
            createdAt: sql`CASE WHEN ${projectMembers.inDirectory} THEN ${projectMembers.createdAt} ELSE date_trunc('milliseconds', now()) END`,
          },
        })
        .returning();
      return { id: row?.id ?? "" };
    }),

  removeProjectMember: protectedProcedure
    .input(z.object({ projectId: z.string().min(1), userId: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      await assertAdminOfAccount(ctx.db, ctx.session.user.id, project.accountId);
      await ctx.db.transaction(async (tx) => {
        const memberKey = and(
          eq(projectMembers.projectId, input.projectId),
          eq(projectMembers.userId, input.userId),
        );
        const [row] = await tx
          .select({ gitEmail: projectMembers.gitEmail })
          .from(projectMembers)
          .where(memberKey)
          .for("update");
        if (!row) return;
        if (row.gitEmail === null) {
          await tx.delete(projectMembers).where(memberKey);
        } else {
          await tx
            .update(projectMembers)
            .set({ inDirectory: false, responsibility: null, updatedAt: new Date() })
            .where(memberKey);
        }
      });
      return { ok: true };
    }),

  setMemberTitle: protectedProcedure
    .input(
      z.object({
        accountId: z.string().min(1),
        userId: z.string().min(1),
        title: z.string().max(MEMBER_TITLE_MAX).nullable(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await assertAdminOfAccount(ctx.db, ctx.session.user.id, input.accountId);
      await ctx.db
        .update(members)
        .set({ title: normalizeText(input.title) })
        .where(and(eq(members.organizationId, input.accountId), eq(members.userId, input.userId)));
      return { ok: true };
    }),

  /** Member-safe account inventory. Credentials never enter this projection. */
  listAccountIntegrations: protectedProcedure
    .input(z.object({ accountId: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      await assertMemberOfAccount(ctx.db, ctx.session.user.id, input.accountId);
      const rows = await listRedactedAccountIntegrationProjections(ctx.db, input.accountId);
      const synthetic = syntheticGitlabComIntegrationProjection(input.accountId);
      if (synthetic) rows.push(synthetic);
      return rows.map((row) =>
        row.provider === "gitlab_instance"
          ? { ...row, events: deriveEventsVerdict({ ...row, provider: "gitlab_instance" }) }
          : { ...row, events: deriveEventsVerdict(row) },
      );
    }),

  getAccountIntegration: protectedProcedure
    .input(z.object({ id: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      const [owner] = await ctx.db
        .select({ accountId: accountIntegrations.accountId })
        .from(accountIntegrations)
        .where(visibleIntegrationId(input.id))
        .limit(1);
      if (!owner) {
        throw new TRPCError({ code: "NOT_FOUND", message: "integration_not_found" });
      }
      await assertMemberOfAccount(ctx.db, ctx.session.user.id, owner.accountId);
      // Read the installation's access revision before its grants. If an
      // access write races these reads, its newer revision must not be paired
      // with an older grant set in a client CAS baseline.
      const integration = await getRedactedAccountIntegrationProjection(ctx.db, input.id);
      if (!integration) {
        throw new TRPCError({ code: "NOT_FOUND", message: "integration_not_found" });
      }
      const [grantedProjectIds, bindings] = await Promise.all([
        listAccountIntegrationGrantProjectIds(ctx.db, integration.id),
        listSlackAccountBindingProjections(ctx.db, integration.id),
      ]);
      const detail = {
        id: integration.id,
        accountId: integration.accountId,
        host: integration.host,
        applicationId: integration.applicationId,
        secretLast4: integration.secretLast4,
        health: integration.health,
        readOnly: integration.readOnly,
        signInOnly: integration.signInOnly,
        displayName: integration.displayName,
        accessMode: integration.accessMode,
        accessRevision: integration.accessRevision,
        lifecycleRevision: integration.lifecycleRevision,
        externalWorkspaceId: integration.externalWorkspaceId,
        externalWorkspaceName: integration.externalWorkspaceName,
        alias: integration.alias,
        url: integration.url,
        transport: integration.transport,
        command: integration.command,
        package: integration.package,
        args: integration.args,
        env: integration.env,
        authType: integration.authType,
        oauthClientId: integration.oauthClientId,
        oauthScopes: integration.oauthScopes,
        disabledAt: integration.disabledAt,
        disabledReason: integration.disabledReason,
        defaultProjectId: integration.defaultProjectId,
        selfServeClaimEnabled: integration.selfServeClaimEnabled,
        healthCheckedAt: integration.healthCheckedAt,
        healthError: integration.healthError,
        status: integration.status,
        // Inbound telemetry and rate-limit state are installation-wide, not per
        // binding: both live on `slack_installation_secrets`, so the connection
        // detail is where they are read.
        rateLimitedAt: integration.rateLimitedAt,
        rateLimitedMinute: integration.rateLimitedMinute,
        recentlyRateLimited: isSlackRateLimitRecent(integration.rateLimitedAt, new Date()),
        hasBotToken: integration.hasBotToken,
        hasSigningSecret: integration.hasSigningSecret,
        hasBearerToken: integration.hasBearerToken,
        bearerToken: integration.bearerToken,
        staticHeaders: integration.staticHeaders,
        hasOauthConnection: integration.hasOauthConnection,
        hasRefreshToken: integration.hasRefreshToken,
        tokenExpiresAt: integration.tokenExpiresAt,
        createdAt: integration.createdAt,
        updatedAt: integration.updatedAt,
        grantedProjectIds,
        bindings,
        githubApp: integration.githubApp ?? null,
        githubAppCoverage: integration.githubAppCoverage ?? null,
        gitlabBot: integration.gitlabBot ?? null,
      };
      return integration.provider === "gitlab_instance"
        ? {
            ...detail,
            provider: integration.provider,
            events: deriveEventsVerdict({ ...integration, provider: "gitlab_instance" }),
          }
        : {
            ...detail,
            provider: integration.provider,
            events: deriveEventsVerdict(integration),
            resultCards:
              integration.provider === "slack"
                ? await latestResultCardObservation(ctx.db, integration.id)
                : null,
          };
    }),

  /** Member-safe project inventory, including disabled rows the member can still access. */
  listProjectIntegrations: protectedProcedure
    .input(z.object({ projectId: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const [accountRows, integrations, wakeBots] = await Promise.all([
        ctx.db
          .select({
            accountSlug: accounts.slug,
            totalAccountIntegrations: sql<number>`(
              SELECT count(*)::int FROM ${accountIntegrations}
              WHERE ${accountIntegrations.accountId} = ${project.accountId}
                AND ${visibleIntegrationProvider()} AND ${accountIntegrations.provider} <> 'gitlab_instance'
            )`,
          })
          .from(accounts)
          .where(eq(accounts.id, project.accountId))
          .limit(1),
        listRedactedProjectIntegrationProjections(ctx.db, {
          accountId: project.accountId,
          projectId: input.projectId,
        }),
        listProjectWakeBots(ctx.db, input.projectId),
      ]);
      const account = accountRows[0];
      if (!account) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: `Organization ${project.accountId} not found`,
        });
      }
      return {
        integrations: integrations.map((integration) => ({
          ...integration,
          wakeBots: ["slack", "github_app", "gitlab_bot"].includes(integration.provider)
            ? wakeBots
                .filter((bot) => bot.accountIntegrationId === integration.id)
                .map(({ entityId, name }) => ({ entityId, name }))
            : [],
        })),
        totalAccountIntegrations: account.totalAccountIntegrations,
        accountSlug: account.accountSlug,
      };
    }),

  connectSlack: protectedProcedure
    .input(
      z.object({
        accountId: z.string().min(1),
        externalWorkspaceId: z.string().min(1).max(64),
        botToken: z.string().min(1).max(512),
        signingSecret: z.string().min(1).max(512),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await assertAdminOfAccount(ctx.db, ctx.session.user.id, input.accountId);
      try {
        return await connectSlackInstallation(ctx.db, {
          accountId: input.accountId,
          createdBy: ctx.session.user.id,
          externalWorkspaceId: input.externalWorkspaceId,
          botToken: input.botToken,
          signingSecret: input.signingSecret,
        });
      } catch (error) {
        return mapSlackAdminError(error instanceof Error ? error : new Error("slack_auth_failed"));
      }
    }),

  previewIntegrationAccess: protectedProcedure
    .input(
      z.object({
        accountIntegrationId: z.string().min(1),
        mode: accessModeSchema,
        projects: z.array(accessProjectSchema).max(MAX_INPUT_IDS),
      }),
    )
    .query(async ({ ctx, input }) => {
      const integration = await getAccountIntegrationForAdmin(ctx, input.accountIntegrationId);
      return previewAccessRule(ctx.db, integration, input, ctx.session.user.id);
    }),

  setIntegrationAccess: protectedProcedure
    .input(
      z.object({
        accountIntegrationId: z.string().min(1),
        mode: accessModeSchema,
        projects: z.array(accessProjectSchema).max(MAX_INPUT_IDS),
        accessRevision: z.number().int().nonnegative(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const original = await getAccountIntegrationForAdmin(ctx, input.accountIntegrationId);
      const now = new Date();
      const result = await ctx.db.transaction(async (tx) => {
        await lockAccountNotDeleting(tx, original.accountId);
        const [integration] = await tx
          .select()
          .from(accountIntegrations)
          .where(visibleIntegrationId(input.accountIntegrationId))
          .limit(1)
          .for("update");
        if (!integration || integration.provider === "git_pat") {
          throw new TRPCError({ code: "NOT_FOUND", message: "integration_not_found" });
        }
        if (integration.provider === "gitlab_instance") {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: `GitLab instance integration ${integration.id} is not a project integration`,
          });
        }
        if (integration.accessRevision !== input.accessRevision) {
          throw new TRPCError({ code: "CONFLICT", message: "integration_access_changed" });
        }
        const slackStorage =
          integration.provider === "slack"
            ? await loadSlackInstallationAdminProjection(tx, integration.id)
            : null;
        if (integration.provider === "slack" && !slackStorage) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: `Slack integration ${integration.id} has no stored installation; reconnect it`,
          });
        }
        await validateAccessProjects(
          tx,
          {
            id: integration.id,
            accountId: integration.accountId,
            provider: integration.provider,
            accessMode: integration.accessMode,
            defaultProjectId: slackStorage?.defaultProjectId ?? null,
            accessRevision: integration.accessRevision,
          },
          input,
          ctx.session.user.id,
        );
        const grantChange = isCoverageProvider(integration.provider)
          ? await captureGrantChange(tx, integration.accountId, integration.id)
          : undefined;
        const lostProjectIds = await computeLostProjectIds(tx, integration, input);

        await tx
          .delete(accountIntegrationProjects)
          .where(eq(accountIntegrationProjects.accountIntegrationId, integration.id));
        if (input.mode === "selected_projects" && input.projects.length > 0) {
          await tx.insert(accountIntegrationProjects).values(
            input.projects.map((project) => ({
              accountId: integration.accountId,
              accountIntegrationId: integration.id,
              projectId: project.projectId,
            })),
          );
        }

        const disabledBindingIds: string[] = [];
        if (lostProjectIds.length > 0) {
          const disabledBindings = await tx
            .update(projectIntegrations)
            .set({
              disabledAt: sql`coalesce(${projectIntegrations.disabledAt}, ${now})`,
              disabledReason: sql`coalesce(${projectIntegrations.disabledReason}, 'access_revoked')`,
              bindingRevision: sql`${projectIntegrations.bindingRevision} + 1`,
              teardownPendingAt: sql`coalesce(${projectIntegrations.teardownPendingAt}, ${now})`,
              teardownNextAttemptAt: mergeDueDemandForColumn(
                projectIntegrations.teardownNextAttemptAt,
                sql`${now}::timestamptz`,
              ),
              updatedAt: now,
            })
            .where(
              and(
                eq(projectIntegrations.accountIntegrationId, integration.id),
                inArray(projectIntegrations.projectId, lostProjectIds),
              ),
            )
            .returning({ id: projectIntegrations.id });
          disabledBindingIds.push(...disabledBindings.map((binding) => binding.id));
        }

        const defaultProjectId = slackStorage?.defaultProjectId ?? null;
        const defaultLost = defaultProjectId !== null && lostProjectIds.includes(defaultProjectId);
        if (slackStorage && defaultLost) {
          const cleared = await writeSlackInstallationPolicyInTransaction(
            tx,
            {
              accountIntegrationId: integration.id,
              accountId: integration.accountId,
              lifecycleRevision: integration.lifecycleRevision,
              accessRevision: integration.accessRevision,
            },
            { defaultProjectId: null },
            now,
          );
          if (!cleared) throw integrationChangedError(integration);
          await setConnectionDefaultProject(
            tx,
            {
              accountId: integration.accountId,
              provider: "slack",
              connectionKey: integration.id,
            },
            null,
          );
        }
        const [updated] = await tx
          .update(accountIntegrations)
          .set({
            accessMode: input.mode,
            accessRevision: sql`${accountIntegrations.accessRevision} + 1`,
            updatedAt: now,
          })
          .where(eq(accountIntegrations.id, integration.id))
          .returning({ accessRevision: accountIntegrations.accessRevision });
        for (const bindingId of disabledBindingIds.sort())
          await requestBindingChannelRebind(tx, bindingId, { disableBinding: true });
        await requestInstallationChannelRebind(tx, integration.id);
        // Which projects the installation reaches decides Canvas eligibility.
        if (integration.provider === "slack")
          await requestCanvasSyncForAccountIntegration(tx, integration.id);
        await emitGithubAppAccessChange(
          tx,
          integration,
          updated?.accessRevision ?? input.accessRevision + 1,
          grantChange,
        );
        return {
          accessRevision: updated?.accessRevision ?? input.accessRevision + 1,
          stoppedProjectIds: lostProjectIds,
          defaultProjectCleared: defaultLost,
        };
      });
      if (isCoverageProvider(original.provider))
        await publishRepositoryGrantLoss(ctx.db, result.stoppedProjectIds);
      await onMcpCredentialsChanged(ctx.db, input.accountIntegrationId);
      return result;
    }),

  grantProjectAccess: protectedProcedure
    .input(
      z.object({
        accountIntegrationId: z.string().min(1),
        projectId: z.string().min(1),
        accessRevision: z.number().int().nonnegative(),
        binding: z
          .object({
            runtimeId: z.string().min(1),
            workflowId: z.string().min(1),
            taskNotificationsEnabled: z.boolean().default(true),
          })
          .optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const original = await getAccountIntegrationForAdmin(ctx, input.accountIntegrationId);
      const now = new Date();
      const result = await withRoutingMetadataRetry(() =>
        ctx.db.transaction(async (tx) => {
          const git = isCoverageProvider(original.provider);
          const preparedBindingId = git
            ? null
            : await prepareDirectoryRoutingMetadata(
                tx,
                {
                  accountId: original.accountId,
                  provider: original.provider,
                  connectionKey: original.id,
                },
                input.projectId,
                ctx.session.user.id,
              );
          const { integration } = await lockProjectAccessEdit(tx, original, input);
          if (integration.provider !== "slack" && input.binding) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: `${integration.provider} integration ${integration.id} does not take a Slack binding`,
            });
          }

          const [existingBinding] =
            integration.provider === "slack"
              ? await tx
                  .select()
                  .from(projectIntegrations)
                  .where(
                    and(
                      eq(projectIntegrations.accountIntegrationId, integration.id),
                      eq(projectIntegrations.projectId, input.projectId),
                    ),
                  )
                  .limit(1)
                  .for("update")
              : [];
          const [project] = await tx
            .select({ id: projects.id })
            .from(projects)
            .where(
              and(eq(projects.id, input.projectId), eq(projects.accountId, integration.accountId)),
            )
            .limit(1)
            .for("share");
          if (!project) {
            throw new TRPCError({ code: "BAD_REQUEST", message: "project_not_in_account" });
          }

          if (git)
            await lockNormalWorkProjects(tx, [input.projectId], "share", { nonWaiting: true });
          let bindingId: string | null = existingBinding?.id ?? null;
          let bindingRevision: number | null = existingBinding?.bindingRevision ?? null;
          let bindingSetChanged = false;
          if (integration.provider === "slack") {
            if (!existingBinding && !input.binding) {
              throw new TRPCError({
                code: "PRECONDITION_FAILED",
                message: "slack_binding_configuration_required",
              });
            }
            if (existingBinding?.disabledAt != null && !input.binding) {
              throw new TRPCError({
                code: "PRECONDITION_FAILED",
                message: "slack_binding_configuration_required",
              });
            }
            if (input.binding) {
              const lockedWorkflow = await lockWorkflowForKind(
                tx,
                input.binding.workflowId,
                "share",
              );
              assertLockedBindingWorkflow(lockedWorkflow, input.projectId);
              await assertLockedBindingDispatchable(
                tx,
                {
                  runtimeId: input.binding.runtimeId,
                  projectId: input.projectId,
                  accountId: integration.accountId,
                  actorUserId: ctx.session.user.id,
                  creatorUserId: existingBinding?.createdBy ?? ctx.session.user.id,
                },
                lockedWorkflow,
              );
              if (existingBinding) {
                const [updatedBinding] = await tx
                  .update(projectIntegrations)
                  .set({
                    runtimeId: input.binding.runtimeId,
                    workflowId: input.binding.workflowId,
                    disabledAt: null,
                    disabledReason: null,
                    bindingRevision:
                      existingBinding.disabledAt !== null
                        ? sql`${projectIntegrations.bindingRevision} + 1`
                        : existingBinding.bindingRevision,
                    settingsRevision: sql`${projectIntegrations.settingsRevision} + 1`,
                    teardownPendingAt: null,
                    teardownNextAttemptAt: null,
                    updatedAt: now,
                  })
                  .where(eq(projectIntegrations.id, existingBinding.id))
                  .returning();
                bindingRevision =
                  updatedBinding?.bindingRevision ??
                  existingBinding.bindingRevision + (existingBinding.disabledAt !== null ? 1 : 0);
                const settingsWritten = await writeSlackBindingSettingsRow(tx, {
                  accountIntegrationId: integration.id,
                  accountId: integration.accountId,
                  lifecycleRevision: integration.lifecycleRevision,
                  accessRevision: integration.accessRevision,
                  bindingId: existingBinding.id,
                  bindingRevision: bindingRevision,
                  projectId: input.projectId,
                  values: {
                    taskNotificationsEnabled: input.binding.taskNotificationsEnabled,
                    rosterScanState: "pending",
                  },
                });
                if (!settingsWritten)
                  throw bindingSettingsChangedError(input.projectId, bindingRevision);
                await requestBindingChannelStatusRefresh(tx, {
                  projectId: input.projectId,
                  provider: "slack",
                  connectionKey: integration.id,
                });
                bindingSetChanged = existingBinding.disabledAt !== null;
              } else {
                const slackStorage = await loadSlackInstallationAdminProjection(tx, integration.id);
                if (!slackStorage) {
                  throw new TRPCError({
                    code: "PRECONDITION_FAILED",
                    message: `Slack integration ${integration.id} has no stored installation; reconnect it`,
                  });
                }
                if (!preparedBindingId) throw Error("Missing Slack binding preparation");
                bindingId = preparedBindingId;
                await tx.insert(projectIntegrations).values({
                  id: bindingId,
                  accountId: integration.accountId,
                  accountIntegrationId: integration.id,
                  projectId: input.projectId,
                  runtimeId: input.binding.runtimeId,
                  workflowId: input.binding.workflowId,
                  createdBy: ctx.session.user.id,
                  createdAt: now,
                  updatedAt: now,
                });
                const settingsWritten = await writeSlackBindingSettingsRow(tx, {
                  accountIntegrationId: integration.id,
                  accountId: integration.accountId,
                  lifecycleRevision: integration.lifecycleRevision,
                  accessRevision: integration.accessRevision,
                  bindingId,
                  bindingRevision: 0,
                  projectId: input.projectId,
                  createdAt: now,
                  values: {
                    taskNotificationsEnabled: input.binding.taskNotificationsEnabled,
                    rosterScanState: "pending",
                    rosterScanStartedAt: null,
                    rosterScanCompletedAt: null,
                    rosterScanError: null,
                    rosterScanTruncated: false,
                    rosterWarningsOverflow: 0,
                    rosterWarnings: [],
                  },
                });
                if (!settingsWritten) throw bindingSettingsChangedError(input.projectId, 0);
                bindingRevision = 0;
                bindingSetChanged = true;
              }
              // A connection with no default project routes nothing new: an
              // unparented message is refused rather than guessed at. The first
              // project to get an enabled binding therefore adopts the default,
              // mirroring `revokeProjectAccess`, which clears it when that same
              // project leaves.
              const slackPolicy = await loadSlackInstallationAdminProjection(tx, integration.id);
              if (slackPolicy?.defaultProjectId === null) {
                const adopted = await writeSlackInstallationPolicyInTransaction(
                  tx,
                  {
                    accountIntegrationId: integration.id,
                    accountId: integration.accountId,
                    lifecycleRevision: integration.lifecycleRevision,
                    accessRevision: integration.accessRevision,
                  },
                  { defaultProjectId: input.projectId },
                );
                if (!adopted) throw integrationChangedError(integration);
                bindingSetChanged = true;
              }
            }
          }

          const grantChange = isCoverageProvider(integration.provider)
            ? await captureGrantChange(tx, integration.accountId, integration.id)
            : undefined;
          let accessChanged = bindingSetChanged;
          if (integration.accessMode === "selected_projects") {
            const inserted = await tx
              .insert(accountIntegrationProjects)
              .values({
                accountId: integration.accountId,
                accountIntegrationId: integration.id,
                projectId: input.projectId,
              })
              .onConflictDoNothing()
              .returning();
            if (inserted.length > 0) accessChanged = true;
          }
          let accessRevision = integration.accessRevision;
          if (accessChanged) {
            const [updated] = await tx
              .update(accountIntegrations)
              .set({
                accessRevision: sql`${accountIntegrations.accessRevision} + 1`,
                updatedAt: now,
              })
              .where(eq(accountIntegrations.id, integration.id))
              .returning({ accessRevision: accountIntegrations.accessRevision });
            await requestInstallationChannelRebind(tx, integration.id);
            accessRevision = updated?.accessRevision ?? integration.accessRevision + 1;
            if (integration.provider === "slack")
              await requestCanvasSyncForProjects(tx, [input.projectId]);
            await emitGithubAppAccessChange(tx, integration, accessRevision, grantChange);
          }
          if (integration.provider === "slack") {
            const policy = await loadSlackInstallationAdminProjection(tx, integration.id);
            await setConnectionDefaultProject(
              tx,
              {
                accountId: integration.accountId,
                provider: "slack",
                connectionKey: integration.id,
              },
              policy?.defaultProjectId ?? null,
            );
            await seedLoopsForBinding(tx, {
              connection: {
                accountId: integration.accountId,
                provider: "slack",
                connectionKey: integration.id,
              },
              projectId: input.projectId,
              createdBy: ctx.session.user.id,
            });
          }
          return { accessRevision, granted: true, bindingId, bindingRevision };
        }),
      );
      await onMcpCredentialsChanged(ctx.db, input.accountIntegrationId);
      return result;
    }),

  /** Advisory only; editProjectBinding repeats admission against the locked pair. */
  checkBindingPair: protectedProcedure
    .input(
      z.object({
        accountIntegrationId: z.string().min(1),
        projectId: z.string().min(1),
        runtimeId: z.string().min(1),
        workflowId: z.string().min(1),
      }),
    )
    .query(async ({ ctx, input }): Promise<SlackBindingPairCheck> => {
      const integration = await getAccountIntegrationForAdmin(ctx, input.accountIntegrationId);
      const [binding] = await ctx.db
        .select({ createdBy: projectIntegrations.createdBy })
        .from(projectIntegrations)
        .where(
          and(
            eq(projectIntegrations.accountIntegrationId, integration.id),
            eq(projectIntegrations.accountId, integration.accountId),
            eq(projectIntegrations.projectId, input.projectId),
          ),
        )
        .limit(1);
      if (integration.provider !== "slack" || !binding)
        throw new TRPCError({ code: "NOT_FOUND", message: "Slack binding not found" });
      try {
        await assertBindingDefaults(ctx.db, input, ctx.session.user.id, binding.createdBy);
        return { ok: true };
      } catch (error) {
        if (!(error instanceof BindingPairError)) throw error;
        return {
          ok: false,
          field: error.field,
          reason: error.reason,
          message: bindRejectionMessage(
            error.detail ? `${error.reason}: ${error.detail}` : error.reason,
          ),
        };
      }
    }),

  editProjectBinding: protectedProcedure
    .input(
      z
        .object({
          accountIntegrationId: z.string().min(1),
          projectId: z.string().min(1),
          runtimeId: z.string().min(1).optional(),
          workflowId: z.string().min(1).optional(),
          taskNotificationsEnabled: z.boolean().optional(),
          bindingRevision: z.number().int().nonnegative(),
          reenable: z.boolean().default(false),
          expectedRuntimeId: z.string().min(1).optional(),
          expectedWorkflowId: z.string().min(1).optional(),
        })
        .refine(
          (input) =>
            input.reenable ||
            input.runtimeId !== undefined ||
            input.workflowId !== undefined ||
            input.taskNotificationsEnabled !== undefined,
          "Specify a binding field or re-enable",
        )
        .refine(
          (input) =>
            !input.reenable ||
            (input.expectedRuntimeId !== undefined && input.expectedWorkflowId !== undefined),
          "Re-enable requires the displayed runtime and workflow",
        )
        .refine(
          (input) =>
            !input.reenable ||
            ((input.runtimeId === undefined || input.runtimeId === input.expectedRuntimeId) &&
              (input.workflowId === undefined || input.workflowId === input.expectedWorkflowId)),
          "Re-enable cannot change the displayed routing pair",
        ),
    )
    .mutation(async ({ ctx, input }) => {
      const original = await getAccountIntegrationForAdmin(ctx, input.accountIntegrationId);
      const now = new Date();
      return ctx.db.transaction(async (tx) => {
        await lockAccountNotDeleting(tx, original.accountId);
        const [integration] = await tx
          .select()
          .from(accountIntegrations)
          .where(visibleIntegrationId(input.accountIntegrationId))
          .limit(1)
          .for("update");
        if (!integration) {
          throw new TRPCError({ code: "NOT_FOUND", message: "integration_not_found" });
        }
        const [binding] = await tx
          .select()
          .from(projectIntegrations)
          .where(
            and(
              eq(projectIntegrations.accountIntegrationId, integration.id),
              eq(projectIntegrations.projectId, input.projectId),
            ),
          )
          .limit(1)
          .for("update");
        if (!binding) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: `Project ${input.projectId} has no binding to integration ${integration.id}`,
          });
        }
        if (binding.bindingRevision !== input.bindingRevision) {
          throw new TRPCError({
            code: "CONFLICT",
            message: `The binding for project ${input.projectId} is at revision ${String(binding.bindingRevision)}, but you edited revision ${String(input.bindingRevision)}; reload and retry`,
          });
        }
        if (
          input.reenable &&
          (binding.runtimeId !== input.expectedRuntimeId ||
            binding.workflowId !== input.expectedWorkflowId)
        )
          throw bindingSettingsChangedError(input.projectId, input.bindingRevision);
        if (input.reenable && integration.accessMode === "selected_projects") {
          const [grant] = await tx
            .select({ projectId: accountIntegrationProjects.projectId })
            .from(accountIntegrationProjects)
            .where(
              and(
                eq(accountIntegrationProjects.accountIntegrationId, integration.id),
                eq(accountIntegrationProjects.projectId, input.projectId),
              ),
            )
            .limit(1);
          if (!grant) {
            throw new TRPCError({
              code: "PRECONDITION_FAILED",
              message: `Project ${input.projectId} no longer has access to integration ${integration.id}`,
            });
          }
        }
        const runtimeId = input.runtimeId ?? binding.runtimeId;
        const workflowId = input.workflowId ?? binding.workflowId;
        if (input.reenable || input.runtimeId !== undefined || input.workflowId !== undefined) {
          const lockedWorkflow = await lockWorkflowForKind(tx, workflowId, "share");
          assertLockedBindingWorkflow(lockedWorkflow, input.projectId);
          if (input.reenable || runtimeId !== null)
            await assertLockedBindingDispatchable(
              tx,
              {
                runtimeId,
                projectId: input.projectId,
                accountId: integration.accountId,
                actorUserId: ctx.session.user.id,
                creatorUserId: binding.createdBy,
              },
              lockedWorkflow,
            );
        }
        const reenabled = input.reenable && binding.disabledAt !== null;
        const notificationChanged =
          input.taskNotificationsEnabled !== undefined &&
          input.taskNotificationsEnabled !==
            (await readSlackBindingTaskNotifications(tx, binding.id));
        const changed =
          runtimeId !== binding.runtimeId ||
          workflowId !== binding.workflowId ||
          notificationChanged ||
          reenabled;
        const bindingRevision = binding.bindingRevision + (reenabled ? 1 : 0);
        if (changed) {
          await tx
            .update(projectIntegrations)
            .set({
              runtimeId: input.runtimeId,
              workflowId: input.workflowId,
              bindingRevision,
              settingsRevision: sql`${projectIntegrations.settingsRevision} + 1`,
              ...(reenabled
                ? {
                    disabledAt: null,
                    disabledReason: null,
                    teardownPendingAt: null,
                    teardownNextAttemptAt: null,
                  }
                : {}),
              updatedAt: now,
            })
            .where(eq(projectIntegrations.id, binding.id));
        }
        const settingsWritten = await writeSlackBindingSettingsRow(tx, {
          accountIntegrationId: integration.id,
          accountId: integration.accountId,
          lifecycleRevision: integration.lifecycleRevision,
          accessRevision: integration.accessRevision,
          bindingId: binding.id,
          bindingRevision,
          projectId: input.projectId,
          values:
            input.taskNotificationsEnabled === undefined
              ? {}
              : { taskNotificationsEnabled: input.taskNotificationsEnabled },
        });
        if (!settingsWritten) throw bindingSettingsChangedError(input.projectId, bindingRevision);
        await requestBindingChannelStatusRefresh(tx, {
          projectId: input.projectId,
          provider: integration.provider,
          connectionKey: integration.id,
        });
        let accessRevision = integration.accessRevision;
        if (reenabled) {
          const [updatedIntegration] = await tx
            .update(accountIntegrations)
            .set({
              accessRevision: sql`${accountIntegrations.accessRevision} + 1`,
              updatedAt: now,
            })
            .where(eq(accountIntegrations.id, integration.id))
            .returning({ accessRevision: accountIntegrations.accessRevision });
          await requestInstallationChannelRebind(tx, integration.id);
          accessRevision = updatedIntegration?.accessRevision ?? integration.accessRevision + 1;
        }
        if (input.reenable && integration.provider === "slack")
          await requestCanvasSyncForProjects(tx, [input.projectId]);
        return {
          bindingId: binding.id,
          bindingRevision,
          accessRevision,
        };
      });
    }),

  revokeProjectAccess: protectedProcedure
    .input(
      z.object({
        accountIntegrationId: z.string().min(1),
        projectId: z.string().min(1),
        accessRevision: z.number().int().nonnegative(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const original = await getAccountIntegrationForAdmin(ctx, input.accountIntegrationId);
      const now = new Date();
      const result = await ctx.db.transaction(async (tx) => {
        const { integration, selected } = await lockProjectAccessEdit(tx, original, input);
        const slackStorage =
          integration.provider === "slack"
            ? await loadSlackInstallationAdminProjection(tx, integration.id)
            : null;
        const accountProjects = await tx
          .select({ id: projects.id })
          .from(projects)
          .where(
            and(
              eq(projects.accountId, integration.accountId),
              selected ? eq(projects.id, input.projectId) : undefined,
            ),
          )
          .for("share");
        if (!accountProjects.some((project) => project.id === input.projectId)) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "project_not_in_account" });
        }

        const grantChange = isCoverageProvider(integration.provider)
          ? await captureGrantChange(tx, integration.accountId, integration.id)
          : undefined;
        let changed = integration.accessMode === "all_projects";
        if (integration.accessMode === "all_projects") {
          await tx
            .delete(accountIntegrationProjects)
            .where(eq(accountIntegrationProjects.accountIntegrationId, integration.id));
          const remaining = accountProjects.filter((project) => project.id !== input.projectId);
          if (remaining.length > 0) {
            await tx.insert(accountIntegrationProjects).values(
              remaining.map((project) => ({
                accountId: integration.accountId,
                accountIntegrationId: integration.id,
                projectId: project.id,
              })),
            );
          }
        } else {
          const deleted = await tx
            .delete(accountIntegrationProjects)
            .where(
              and(
                eq(accountIntegrationProjects.accountIntegrationId, integration.id),
                eq(accountIntegrationProjects.projectId, input.projectId),
              ),
            )
            .returning();
          changed = deleted.length > 0;
        }
        if (!changed) {
          return {
            accessRevision: integration.accessRevision,
            revoked: true,
            defaultProjectCleared: false,
          };
        }

        const disabledBindings = await tx
          .update(projectIntegrations)
          .set({
            disabledAt: sql`coalesce(${projectIntegrations.disabledAt}, ${now})`,
            disabledReason: sql`coalesce(${projectIntegrations.disabledReason}, 'access_revoked')`,
            bindingRevision: sql`${projectIntegrations.bindingRevision} + 1`,
            teardownPendingAt: sql`coalesce(${projectIntegrations.teardownPendingAt}, ${now})`,
            teardownNextAttemptAt: mergeDueDemandForColumn(
              projectIntegrations.teardownNextAttemptAt,
              sql`${now}::timestamptz`,
            ),
            updatedAt: now,
          })
          .where(
            and(
              eq(projectIntegrations.accountIntegrationId, integration.id),
              eq(projectIntegrations.projectId, input.projectId),
            ),
          )
          .returning({ id: projectIntegrations.id });
        if (integration.provider === "slack")
          await requestCanvasSyncForProjects(tx, [input.projectId]);
        const defaultProjectCleared = slackStorage?.defaultProjectId === input.projectId;
        if (slackStorage && defaultProjectCleared) {
          const cleared = await writeSlackInstallationPolicyInTransaction(
            tx,
            {
              accountIntegrationId: integration.id,
              accountId: integration.accountId,
              lifecycleRevision: integration.lifecycleRevision,
              accessRevision: integration.accessRevision,
            },
            { defaultProjectId: null },
            now,
          );
          if (!cleared) throw integrationChangedError(integration);
          await setConnectionDefaultProject(
            tx,
            {
              accountId: integration.accountId,
              provider: "slack",
              connectionKey: integration.id,
            },
            null,
          );
        }
        const [updated] = await tx
          .update(accountIntegrations)
          .set({
            accessMode: "selected_projects",
            accessRevision: sql`${accountIntegrations.accessRevision} + 1`,
            updatedAt: now,
          })
          .where(eq(accountIntegrations.id, integration.id))
          .returning({ accessRevision: accountIntegrations.accessRevision });
        for (const bindingId of disabledBindings.map((binding) => binding.id).sort())
          await requestBindingChannelRebind(tx, bindingId, { disableBinding: true });
        await requestInstallationChannelRebind(tx, integration.id);
        await emitGithubAppAccessChange(
          tx,
          integration,
          updated?.accessRevision ?? integration.accessRevision + 1,
          grantChange,
        );
        return {
          accessRevision: updated?.accessRevision ?? integration.accessRevision + 1,
          revoked: true,
          defaultProjectCleared,
        };
      });
      if (isCoverageProvider(original.provider) && result.accessRevision !== input.accessRevision)
        await publishRepositoryGrantLoss(ctx.db, [input.projectId]);
      await onMcpCredentialsChanged(ctx.db, input.accountIntegrationId);
      return result;
    }),

  setDefaultProject: protectedProcedure
    .input(
      z.object({
        accountIntegrationId: z.string().min(1),
        projectId: z.string().min(1).nullable(),
        accessRevision: z.number().int().nonnegative(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const original = await getAccountIntegrationForAdmin(ctx, input.accountIntegrationId);
      return withRoutingMetadataRetry(() =>
        ctx.db.transaction(async (tx) => {
          if (input.projectId !== null)
            await prepareDirectoryRoutingMetadata(
              tx,
              {
                accountId: original.accountId,
                provider: original.provider,
                connectionKey: original.id,
              },
              input.projectId,
              ctx.session.user.id,
            );
          const [integration] = await tx
            .select()
            .from(accountIntegrations)
            .where(visibleIntegrationId(input.accountIntegrationId))
            .limit(1)
            .for("update");
          if (!integration) {
            throw new TRPCError({ code: "NOT_FOUND", message: "integration_not_found" });
          }
          if (integration.accessRevision !== input.accessRevision) {
            throw new TRPCError({ code: "CONFLICT", message: "integration_access_changed" });
          }
          const slackStorage = await loadSlackInstallationAdminProjection(tx, integration.id);
          if (integration.provider !== "slack") {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: `Integration ${integration.id} is a ${integration.provider} integration; this action needs a Slack integration`,
            });
          }
          if (!slackStorage) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: `Slack integration ${integration.id} has no stored installation; reconnect it`,
            });
          }
          if (input.projectId) {
            const [binding] = await tx
              .select({ id: projectIntegrations.id })
              .from(projectIntegrations)
              .leftJoin(
                accountIntegrationProjects,
                and(
                  eq(accountIntegrationProjects.accountIntegrationId, integration.id),
                  eq(accountIntegrationProjects.projectId, input.projectId),
                ),
              )
              .where(
                and(
                  eq(projectIntegrations.accountIntegrationId, integration.id),
                  eq(projectIntegrations.projectId, input.projectId),
                  isNull(projectIntegrations.disabledAt),
                  integration.accessMode === "selected_projects"
                    ? isNotNull(accountIntegrationProjects.projectId)
                    : undefined,
                ),
              )
              .limit(1)
              .for("share");
            if (!binding) {
              throw new TRPCError({
                code: "PRECONDITION_FAILED",
                message: `Project ${input.projectId} has no enabled Slack binding with access to integration ${integration.id}, so it cannot be the default`,
              });
            }
          }
          const policyWritten = await writeSlackInstallationPolicyInTransaction(
            tx,
            {
              accountIntegrationId: integration.id,
              accountId: integration.accountId,
              lifecycleRevision: integration.lifecycleRevision,
              accessRevision: integration.accessRevision,
            },
            { defaultProjectId: input.projectId },
          );
          if (!policyWritten) throw integrationChangedError(integration);
          await setConnectionDefaultProject(
            tx,
            {
              accountId: integration.accountId,
              provider: "slack",
              connectionKey: integration.id,
            },
            input.projectId,
          );
          if (input.projectId) {
            await seedLoopsForBinding(tx, {
              connection: {
                accountId: integration.accountId,
                provider: "slack",
                connectionKey: integration.id,
              },
              projectId: input.projectId,
              createdBy: ctx.session.user.id,
            });
          }
          const [updated] = await tx
            .update(accountIntegrations)
            .set({
              accessRevision: sql`${accountIntegrations.accessRevision} + 1`,
              updatedAt: new Date(),
            })
            .where(eq(accountIntegrations.id, integration.id))
            .returning({ accessRevision: accountIntegrations.accessRevision });
          await requestInstallationChannelRebind(tx, integration.id);
          return {
            defaultProjectId: input.projectId,
            accessRevision: updated?.accessRevision ?? input.accessRevision + 1,
          };
        }),
      );
    }),

  setSelfServeClaimEnabled: protectedProcedure
    .input(
      z.object({
        accountIntegrationId: z.string().min(1),
        enabled: z.boolean(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const integration = await getSlackAccountIntegrationForAdmin(ctx, input.accountIntegrationId);
      const updated = await setSlackInstallationPolicy(
        ctx.db,
        {
          accountIntegrationId: integration.id,
          accountId: integration.accountId,
          lifecycleRevision: integration.lifecycleRevision,
          accessRevision: integration.accessRevision,
        },
        { selfServeClaimEnabled: input.enabled },
      );
      if (!updated) {
        throw new TRPCError({ code: "NOT_FOUND", message: "integration_not_found" });
      }
      return { id: updated.id, selfServeClaimEnabled: updated.selfServeClaimEnabled };
    }),

  /* ——— Slack-side bindings ——— */

  /**
   * Member-safe capability projection for the Slack settings surface.
   * Kept separate from the binding rows so an empty inventory can still hide
   * every administrative affordance without inferring authority client-side.
   */
  integrationCapabilities: protectedProcedure
    .input(z.object({ projectId: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const { role } = await assertMemberOfAccount(ctx.db, ctx.session.user.id, project.accountId);
      return { canManage: role === "owner" || role === "admin" };
    }),

  /**
   * Membership-safe binding inventory for project settings. Deliberately
   * selects an allowlist: bot/signing credentials and bot/app identifiers are
   * not part of the response shape, so broadening access from admins to every
   * project member cannot disclose an installation secret.
   */
  listIntegrations: protectedProcedure
    .input(z.object({ projectId: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      // Explicit project membership fence. The adapter projection is descriptive;
      // it does not substitute for authorization.
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const rows = await listSlackProjectBindingProjections(ctx.db, input.projectId);
      const observedAt = new Date();
      return rows.map((row) => ({
        ...row,
        selfServeClaimEnabled: row.selfServeClaimEnabled,
        recentlyRateLimited: isSlackRateLimitRecent(row.rateLimitedAt, observedAt),
        credentials: deriveCredentialsVerdict(row),
        events: deriveEventsVerdict(row),
      }));
    }),

  listIdentities: protectedProcedure
    .input(z.object(identityTarget))
    .query(async ({ ctx, input }) => {
      const integration = await getSlackAccountIntegrationForAdmin(ctx, input.accountIntegrationId);
      return ctx.db
        .select({
          id: externalIdentities.id,
          externalUserId: externalIdentities.externalUserId,
          userId: externalIdentities.userId,
          name: users.name,
          email: users.email,
          provenance: externalIdentities.provenance,
          mappedByUserId: externalIdentities.mappedByUserId,
          membershipGrantedAt: externalIdentities.membershipGrantedAt,
          createdAt: externalIdentities.createdAt,
        })
        .from(externalIdentities)
        .innerJoin(users, eq(users.id, externalIdentities.userId))
        .where(
          and(
            eq(externalIdentities.accountId, integration.accountId),
            eq(externalIdentities.provider, "slack"),
            eq(externalIdentities.externalWorkspaceId, integration.externalWorkspaceId),
          ),
        )
        .orderBy(asc(externalIdentities.createdAt));
    }),

  /**
   * Resolve one Slack member id for the admin mapping form.
   *
   * There is no name-search endpoint on a bot token, so the admin pastes a
   * member id (Slack's own "Copy member ID") and this confirms who it is.
   * Nothing is persisted — the workspace roster is never stored.
   */
  lookupExternalUser: protectedProcedure
    .input(z.object({ ...identityTarget, externalUserId: z.string().min(1).max(64) }))
    .query(async ({ ctx, input }) => {
      const { integration } = await getSlackIdentityContextForAdmin(
        ctx,
        input.accountIntegrationId,
      );
      try {
        // Inside the try: the factory itself throws for an installation Slack
        // has told us is gone, and that must surface as the same shaped refusal
        // as any other Slack failure rather than a 500.
        const client = defaultAccountSlackClientFactory(integration);
        const [authTest, user] = await Promise.all([
          client.authTest(),
          client.usersInfo(input.externalUserId),
        ]);
        const eligibility = isSlackUserEligibleForAutoBinding(user, { integration, authTest });
        const [pendingClaim] = await ctx.db
          .select({ id: externalIdentityClaims.id })
          .from(externalIdentityClaims)
          .where(
            and(
              eq(externalIdentityClaims.accountId, integration.accountId),
              eq(externalIdentityClaims.provider, "slack"),
              eq(externalIdentityClaims.externalWorkspaceId, integration.externalWorkspaceId),
              eq(externalIdentityClaims.externalUserId, user.id),
              isNull(externalIdentityClaims.consumedAt),
              gt(externalIdentityClaims.expiresAt, new Date()),
            ),
          )
          .limit(1);
        return {
          externalUserId: user.id,
          displayName:
            user.profile?.display_name ?? user.profile?.real_name ?? user.name ?? user.id,
          email: user.profile?.email ?? null,
          deleted: user.deleted === true,
          isBot: isSlackBotUser(user),
          // Surfaced so an admin mapping an ineligible user knows they are
          // overriding the automatic-route exclusion on purpose.
          autoBindingEligible: eligibility.eligible,
          ineligibilityReason: eligibility.eligible ? null : eligibility.reason,
          claimPending: pendingClaim !== undefined,
        };
      } catch (err) {
        if (err instanceof SlackApiError)
          throw new TRPCError({ code: "BAD_REQUEST", message: err.code });
        console.error("[directory] Slack user lookup failed:", err);
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `Slack lookup for user ${input.externalUserId} failed`,
        });
      }
    }),

  /**
   * Send or rotate an email-bound claim link at an account admin's request.
   * Resource/auth/admin failures stay tRPC errors; operational refusal is the
   * closed result union returned to settings UI callers.
   */
  sendIdentityClaim: protectedProcedure
    .input(z.object({ ...identityTarget, externalUserId: z.string().min(1).max(64) }))
    .mutation(async ({ ctx, input }) => {
      const { integration } = await getSlackIdentityContextForAdmin(
        ctx,
        input.accountIntegrationId,
      );
      if (integration.disabledAt != null) {
        return { status: "unavailable", reason: "integration_disabled" } as const;
      }

      // These checks precede even constructing the Slack client. A disabled
      // installation or unusable origin must cause zero outbound calls.
      const publicOrigin = resolveUsableExternalPublicOrigin();
      if (!publicOrigin) {
        return { status: "unavailable", reason: "no_public_origin" } as const;
      }

      let client: SlackClient;
      try {
        client = defaultAccountSlackClientFactory(integration);
      } catch {
        return { status: "unavailable", reason: "slack_unavailable" } as const;
      }

      let authTest: Awaited<ReturnType<SlackClient["authTest"]>>;
      try {
        authTest = await client.authTest();
      } catch {
        return { status: "unavailable", reason: "slack_unavailable" } as const;
      }

      let slackUser: Awaited<ReturnType<SlackClient["usersInfo"]>>;
      try {
        slackUser = await client.usersInfo(input.externalUserId);
      } catch (error) {
        return {
          status: "unavailable",
          reason:
            error instanceof SlackApiError && error.code === "user_not_found"
              ? "external_user_not_found"
              : "slack_unavailable",
        } as const;
      }

      const eligibility = isSlackUserEligibleForAutoBinding(slackUser, {
        integration,
        authTest,
      });
      if (!eligibility.eligible) {
        return { status: "unavailable", reason: eligibility.reason } as const;
      }
      if (!slackUser.profile?.email?.trim()) {
        return { status: "unavailable", reason: "no_email" } as const;
      }

      const [bound] = await ctx.db
        .select({ id: externalIdentities.id })
        .from(externalIdentities)
        .where(
          and(
            eq(externalIdentities.accountId, integration.accountId),
            eq(externalIdentities.provider, "slack"),
            eq(externalIdentities.externalWorkspaceId, integration.externalWorkspaceId),
            eq(externalIdentities.externalUserId, slackUser.id),
          ),
        )
        .limit(1);
      if (bound) return { status: "unavailable", reason: "already_bound" } as const;

      return issueAdminClaimToken(ctx.db, {
        // Issued from the connection, so there is no binding to record as
        // provenance — `originProjectId`/`originIntegrationId` stay null.
        integration: {
          accountId: integration.accountId,
          accountIntegrationId: integration.id,
          provider: "slack",
          externalWorkspaceId: integration.externalWorkspaceId,
          selfServeClaimEnabled: integration.selfServeClaimEnabled,
        },
        slackUser,
        authTest,
        client,
        publicOrigin,
      });
    }),

  /**
   * Route 3: map by hand. Deliberately not eligibility-gated — binding an
   * external collaborator is legitimate when a human decides it.
   */
  mapIdentity: protectedProcedure
    .input(
      z.object({
        ...identityTarget,
        externalUserId: z.string().min(1).max(64),
        userId: z.string().min(1),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const integration = await getSlackAccountIntegrationForAdmin(ctx, input.accountIntegrationId);
      try {
        const row = await mapIdentityByAdmin(ctx.db, {
          accountId: integration.accountId,
          provider: "slack",
          externalWorkspaceId: integration.externalWorkspaceId,
          externalUserId: input.externalUserId,
          userId: input.userId,
          actorUserId: ctx.session.user.id,
        });
        return { id: row.id };
      } catch (err) {
        const message = err instanceof Error ? err.message : "map_failed";
        if (message === "not_a_member") {
          throw new TRPCError({ code: "BAD_REQUEST", message });
        }
        if (message === "already_bound") {
          throw new TRPCError({ code: "CONFLICT", message });
        }
        throw err;
      }
    }),

  unmapIdentity: protectedProcedure
    .input(z.object({ ...identityTarget, identityId: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      const integration = await getSlackAccountIntegrationForAdmin(ctx, input.accountIntegrationId);
      await ctx.db.transaction(async (tx) => {
        const removed = await tx
          .delete(externalIdentities)
          .where(
            and(
              eq(externalIdentities.id, input.identityId),
              eq(externalIdentities.accountId, integration.accountId),
              // The identity must belong to THIS workspace, not merely to the
              // account: one account can hold several Slack connections.
              eq(externalIdentities.externalWorkspaceId, integration.externalWorkspaceId),
            ),
          )
          .returning();
        // The owner's DM tasks stop sharing their Canvases with this Slack user.
        for (const row of removed)
          await requestCanvasSyncForDmOwner(tx, { accountId: row.accountId, userId: row.userId });
      });
      return { ok: true };
    }),

  /* ——— the binding itself ——— */

  /** Update routing defaults for future conversations only. */
  updateIntegrationSettings: protectedProcedure
    .input(
      z.object({
        ...integrationTarget,
        runtimeId: z.string().min(1),
        workflowId: z.string().min(1),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const integration = await getIntegrationForAdmin(ctx, input);
      await assertBindingDefaults(ctx.db, input, ctx.session.user.id);
      await ctx.db.transaction(async (tx) => {
        const [binding] = await tx
          .select()
          .from(projectIntegrations)
          .where(eq(projectIntegrations.id, integration.id))
          .limit(1)
          .for("update");
        if (!binding) throw new TRPCError({ code: "NOT_FOUND", message: "integration_not_found" });

        const lockedWorkflow = await lockWorkflowForKind(tx, input.workflowId, "share");
        assertLockedBindingWorkflow(lockedWorkflow, input.projectId);
        await assertLockedBindingDispatchable(
          tx,
          {
            runtimeId: input.runtimeId,
            projectId: input.projectId,
            accountId: integration.accountId,
            actorUserId: ctx.session.user.id,
            creatorUserId: binding.createdBy,
          },
          lockedWorkflow,
        );
        await tx
          .update(projectIntegrations)
          .set({
            runtimeId: input.runtimeId,
            workflowId: input.workflowId,
            settingsRevision: sql`${projectIntegrations.settingsRevision} + 1`,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(projectIntegrations.id, integration.id),
              eq(projectIntegrations.accountId, integration.accountId),
              eq(projectIntegrations.projectId, input.projectId),
            ),
          );
      });
      return { id: integration.id };
    }),

  /**
   * Rotate the complete credential pair and re-enable only after fresh proof.
   * The lifecycle revision is captured before auth.test and CASed afterwards;
   * callers must invoke the procedure again after a conflict so validation is
   * repeated against the newly-read binding.
   */
  rotateIntegrationCredentials: protectedProcedure
    .input(
      z.object({
        accountIntegrationId: z.string().min(1),
        botToken: z.string().min(1).max(512),
        signingSecret: z.string().min(1).max(512),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const original = await getSlackAccountIntegrationForAdmin(
        ctx,
        input.accountIntegrationId,
      ).catch(async (error: Error) => {
        await refuseGithubAppForAdmin(ctx, input.accountIntegrationId);
        throw error;
      });
      try {
        const rotated = await rotateSlackInstallationCredentials(ctx.db, original, input);
        invalidateSlackSelfIdentityCache(original.id);
        return rotated;
      } catch (error) {
        return mapSlackAdminError(error instanceof Error ? error : new Error("slack_auth_failed"));
      }
    }),

  /** Manual disconnect uses the same fenced drain as uninstall/revocation. */
  disconnectIntegration: protectedProcedure
    .input(z.object({ accountIntegrationId: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      const original = await getAccountIntegrationForAdmin(ctx, input.accountIntegrationId);
      assertNotGithubApp(original.provider);
      const now = new Date();
      if (original.provider === "slack") {
        const disconnected = await disconnectSlackInstallationStorage(
          ctx.db,
          {
            accountIntegrationId: original.id,
            accountId: original.accountId,
            lifecycleRevision: original.lifecycleRevision,
            accessRevision: original.accessRevision,
          },
          now,
        );
        if (!disconnected) {
          throw new TRPCError({ code: "CONFLICT", message: "integration_lifecycle_changed" });
        }
        return disconnected;
      }
      const result = await ctx.db.transaction(async (tx) => {
        const [integration] = await tx
          .select()
          .from(accountIntegrations)
          .where(visibleIntegrationId(original.id))
          .limit(1)
          .for("update");
        if (!integration) {
          throw new TRPCError({ code: "NOT_FOUND", message: "integration_not_found" });
        }
        if (integration.lifecycleRevision !== original.lifecycleRevision) {
          throw new TRPCError({ code: "CONFLICT", message: "integration_lifecycle_changed" });
        }
        if (integration.disabledAt === null) {
          await tx
            .update(accountIntegrations)
            .set({
              disabledAt: now,
              disabledReason: "disconnected",
              lifecycleRevision: sql`${accountIntegrations.lifecycleRevision} + 1`,
              accessRevision: sql`${accountIntegrations.accessRevision} + 1`,
              teardownPendingAt: now,
              teardownNextAttemptAt: mergeDueDemandForColumn(
                accountIntegrations.teardownNextAttemptAt,
                sql`${now}::timestamptz`,
              ),
              updatedAt: now,
            })
            .where(eq(accountIntegrations.id, integration.id));
          await tx
            .update(projectIntegrations)
            .set({
              disabledAt: sql`coalesce(${projectIntegrations.disabledAt}, ${now})`,
              disabledReason: sql`coalesce(${projectIntegrations.disabledReason}, 'disconnected')`,
              bindingRevision: sql`${projectIntegrations.bindingRevision} + 1`,
              teardownPendingAt: sql`coalesce(${projectIntegrations.teardownPendingAt}, ${now})`,
              teardownNextAttemptAt: mergeDueDemandForColumn(
                projectIntegrations.teardownNextAttemptAt,
                sql`${now}::timestamptz`,
              ),
              updatedAt: now,
            })
            .where(eq(projectIntegrations.accountIntegrationId, integration.id));
        }
        await requestInstallationChannelRebind(tx, integration.id, { disableAccess: true });
        return { accountIntegrationId: integration.id, retryRequired: true };
      });
      await onMcpCredentialsChanged(ctx.db, input.accountIntegrationId);
      return result;
    }),

  reconnectIntegration: protectedProcedure
    .input(
      z.object({
        accountIntegrationId: z.string().min(1),
        lifecycleRevision: z.number().int().nonnegative(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const original = await getAccountIntegrationForAdmin(ctx, input.accountIntegrationId);
      assertNotGithubApp(original.provider);
      const now = new Date();
      const result = await ctx.db.transaction(async (tx) => {
        await lockAccountNotDeleting(tx, original.accountId);
        const [integration] = await tx
          .select()
          .from(accountIntegrations)
          .where(visibleIntegrationId(input.accountIntegrationId))
          .limit(1)
          .for("update");
        if (!integration) {
          throw new TRPCError({ code: "NOT_FOUND", message: "integration_not_found" });
        }
        if (integration.lifecycleRevision !== input.lifecycleRevision) {
          throw new TRPCError({ code: "CONFLICT", message: "integration_lifecycle_changed" });
        }
        if (integration.provider === "slack") {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "slack_reconnect_requires_credential_rotation",
          });
        }
        if (integration.disabledAt === null) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: `Integration ${integration.id} is still connected; disconnect it before reconnecting`,
          });
        }
        const [reconnected] = await tx
          .update(accountIntegrations)
          .set({
            disabledAt: null,
            disabledReason: null,
            lifecycleRevision: sql`${accountIntegrations.lifecycleRevision} + 1`,
            accessRevision: sql`${accountIntegrations.accessRevision} + 1`,
            teardownPendingAt: null,
            teardownNextAttemptAt: null,
            updatedAt: now,
          })
          .where(eq(accountIntegrations.id, integration.id))
          .returning({
            accountIntegrationId: accountIntegrations.id,
            lifecycleRevision: accountIntegrations.lifecycleRevision,
          });
        if (!reconnected) {
          throw new TRPCError({ code: "CONFLICT", message: "integration_lifecycle_changed" });
        }
        await requestInstallationChannelRebind(tx, integration.id);
        return reconnected;
      });
      await onMcpCredentialsChanged(ctx.db, input.accountIntegrationId);
      return result;
    }),

  /** Explicit health probe with no secret-bearing failure surface. */
  checkIntegrationHealth: protectedProcedure
    .input(z.object({ accountIntegrationId: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      const integration = await getAccountIntegrationForAdmin(ctx, input.accountIntegrationId);
      assertNotGithubApp(integration.provider);
      const checkedAt = new Date();
      if (integration.disabledAt != null) {
        return {
          status: "disabled",
          checkedAt,
          error: "integration_disabled",
          credentials: { status: "disabled" } as const,
        } as const;
      }

      if (integration.provider !== "slack") {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `Integration ${integration.id} is a ${integration.provider} integration; this action needs a Slack integration`,
        });
      }
      const outcome = await probeSlackInstallationHealth(
        ctx.db,
        {
          accountIntegrationId: integration.id,
          accountId: integration.accountId,
          lifecycleRevision: integration.lifecycleRevision,
          accessRevision: integration.accessRevision,
        },
        checkedAt,
        createSlackAuthTestClient,
      );
      if (outcome.status === "stale") {
        return {
          status: "stale",
          checkedAt,
          error: "integration_lifecycle_changed",
          credentials: deriveCredentialsVerdict(integration),
        } as const;
      }
      return outcome.status === "healthy"
        ? ({
            status: "healthy",
            checkedAt,
            error: null,
            credentials: { status: "valid" } as const,
          } as const)
        : ({
            status: "unhealthy",
            checkedAt,
            error: outcome.error,
            credentials: { status: "invalid", reason: outcome.error } as const,
          } as const);
    }),

  /** Binding-wide default for Slack task progress reactions. */
  setIntegrationTaskNotificationsEnabled: protectedProcedure
    .input(z.object({ ...integrationTarget, enabled: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      const integration = await getIntegrationForAdmin(ctx, input);
      const policy =
        integration.taskNotificationsEnabled === input.enabled
          ? null
          : await updateSlackBindingPolicy(
              ctx.db,
              {
                accountIntegrationId: integration.accountIntegrationId,
                accountId: integration.accountId,
                lifecycleRevision: integration.lifecycleRevision,
                accessRevision: integration.accessRevision,
                bindingId: integration.id,
                bindingRevision: integration.bindingRevision,
                projectId: integration.projectId,
              },
              { taskNotificationsEnabled: input.enabled },
            );
      return { integrationId: integration.id, enabled: input.enabled, changed: policy !== null };
    }),

  /* ——— roster scan + self-serve toggle ——— */

  rosterStatus: protectedProcedure
    .input(z.object(integrationTarget))
    .query(async ({ ctx, input }) => {
      const integration = await getIntegrationForAdmin(ctx, input);
      return {
        integrationId: integration.id,
        externalWorkspaceId: integration.externalWorkspaceId,
        state: integration.rosterScanState,
        startedAt: integration.rosterScanStartedAt,
        completedAt: integration.rosterScanCompletedAt,
        error: integration.rosterScanError,
        // A capped walk is not a clean bill of health.
        truncated: integration.rosterScanTruncated,
        warnings: integration.rosterWarnings,
        warningsOverflow: integration.rosterWarningsOverflow,
        selfServeClaimEnabled: integration.selfServeClaimEnabled,
        // A dead binding is silent in every other way — it neither sends nor
        // routes — so the binding panel is the only place it can surface.
        disabledAt: integration.disabledAt,
        disabledReason: integration.disabledReason,
      };
    }),

  /** Re-arm the scan. Never walks the workspace inline — that is minutes of work. */
  rescanRoster: protectedProcedure
    .input(z.object(integrationTarget))
    .mutation(async ({ ctx, input }) => {
      const integration = await getIntegrationForAdmin(ctx, input);
      if (integration.disabledAt != null) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "integration_disabled" });
      }
      if (!(await requestRosterScan(ctx.db, integration.id))) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "integration_disabled" });
      }
      return { ok: true };
    }),

  /* ——— claim redemption ——— */

  /**
   * Redeem a claim token. Any authenticated user may CALL this; whether it
   * succeeds is decided entirely inside `redeemClaim` (email binding,
   * single-use consumption, fresh workspace-eligibility check). Deliberately a
   * MUTATION: the landing page must never consume on GET, because Slack unfurls
   * links server-side and would burn the claim rendering a preview.
   */
  redeemClaim: protectedProcedure
    .input(z.object({ token: z.string().min(1).max(256) }))
    .mutation(async ({ ctx, input }) => {
      return redeemClaim(ctx.db, {
        token: input.token,
        userId: ctx.session.user.id,
        userEmail: ctx.session.user.email,
        slackClient: defaultAccountSlackClientFactory,
      });
    }),
});
