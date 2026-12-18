import { taskPinColumns, taskLinkMetadata } from "@/server/git/task-repository-metadata";
import { taskVisibleToUserSql } from "@/server/db/task-visibility";
import { editorRepository, repositoryScope } from "@/server/trpc/task-repository-read";
import { createRemoteProvider } from "@/server/git/remote-credentials";
import {
  combineEditorBranchRule,
  readBranchPolicyEvidence,
  readEditorBranchSigningRule,
  recheckEditorBranchSigningRule,
} from "@/server/git/remote-branch-rules";
import { TaskRepositoryUnavailable } from "@/server/git/task-repository";
import { signedCommitsBaseMessage } from "@/lib/connection-label";
import { InputFieldsError } from "@/server/trpc/input-fields-error";
import {
  BRANCH_NAME_TEMPLATE_MAX_LENGTH,
  DEFAULT_BRANCH_NAME_TEMPLATE,
  validateBranchNameTemplate,
} from "@/lib/branch-name-template";
import { MAX_INPUT_IDS } from "@/server/trpc/input-bounds";
import {
  forgeFailureDetail,
  forgeFailureReason,
  providerErrorCause,
} from "@/server/engine/chat-failure-copy";
import { publishLoopChanged } from "@/server/engine/user-signals";
import { withRuntimeMutationRetry } from "@/server/trpc/runtime-mutation-retry";
import { seedManagerWorkflow } from "@/server/engine/manager-workflow";
import { createOnboardingManagerTasks } from "@/server/engine/manager-task-creation";
import { loadManagerHome } from "@/server/engine/manager-home";
import { clearExternalFailureCauses } from "@/server/external-failure/cause";
import { warmProjectRepository } from "@/server/engine/project-repo-warmup";
import { settleOwnedHandoffReturns } from "@/server/engine/handoff-return";
import {
  connectForgeAutomation,
  connectForgeAutomationInput,
  getForgeAutomationStatus,
  forgeAutomationOptions,
} from "@/server/integrations/forge/automation";
import {
  deleteOrAcceptHardDeletion,
  loadHardDeletionStates,
  loadProjectDeletionOutcomes,
} from "@/server/engine/hard-deletion";
import { projectAccessSql } from "@/server/db/normal-work-authority";
import { lockAccountNotDeleting } from "@/server/db/account-deletion-authority";
import {
  withHandoffProjectLabelWrite,
  withHandoffHistoryRetry,
} from "@/server/engine/handoff-reference-history";
import { handoffRevocationDemand } from "@/server/engine/handoff-return-inputs";
import {
  productionTaskEntityMutationBoundary,
  publishCommittedTaskMutation,
} from "@/server/engine/user-signals";
import { taskHandoffs } from "@/server/db/schema";
import { raiseMemorySeqCounter } from "@/server/engine/memory/seq";
import { decryptAppSecret } from "@/server/app-secrets";
import { serverEnv } from "@/env/server";
import { onboardingIntentSchema, type OnboardingIntent } from "@/lib/onboarding";
import { lockOnboarding, writeOnboarding } from "@/server/onboarding/progress";
import { loadProjectHookMode } from "@/server/git/github-app/project-hook-mode";
import { armProjectWebhookReconciles } from "@/server/git/gitlab-bot/webhook-reconcile";
import { withWebhookSetupFailure } from "@/server/git/webhook-setup-failure";
import { armProjectHookReconcile } from "@/server/git/github-app/project-hook-demand";
import {
  defaultRepositoryConnections,
  mountedMetadataMode,
  projectRepositoryMetadata,
} from "@/server/git/project-repository-metadata";
import { GITLAB_BOT_WEBHOOK_DENIED_MESSAGE } from "@/lib/gitlab-bot";
import { repoUrlHost } from "@/server/git/gitlab-bot/coverage";
import {
  gitTransportTokenBinding,
  sameGitTransportTokenOrigin,
  sealedSecretInputSchema,
  type SealedSecretInput,
} from "@/lib/sealed-secret";
import { requireSecretBinding } from "@/server/kbs/bindings";

import { readProjectPat, type GitActor } from "@/server/git/credentials";
import {
  projectHasGitToken,
  listProjection,
  putSealedSecret,
  SECRET_NAMES,
} from "@/server/kbs/secrets-store";
import { projectRepoSelection } from "@/server/engine/repo";
import {
  assertCoverageFence,
  resolveProjectConnections,
  resolveTargetConnection,
  toConnectionView,
} from "@/server/git/connection";
import {
  UNCOVERED_REPOSITORY_MESSAGE,
  type CoverageFence,
  type ProjectConnectionView,
} from "@/lib/connection-label";
import {
  connectionInputSchema,
  selectValidationCredential,
  type ConnectionInput,
} from "@/server/git/select-validation-credential";
import { secretExistsSql } from "@/server/kbs/secrets-store";
import { mutateProjectQuotaPolicy } from "@/server/engine/project-quota-policy";
import { armProjectRetentionPolicyChange } from "@/server/scheduler/due-work-producers";
import { withNotificationPublicationTransaction } from "@/server/notifications/notifications";
import crypto from "node:crypto";
import { inArray, and, asc, eq, max, or, sql } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import type { AppDb } from "@/server/db/client";
import {
  accounts,
  artifacts,
  documentKinds,
  gitProviderEnum,
  hardDeletionRequests,
  members,
  memories,
  memoryKinds,
  projectCommandGuardrails,
  projectLinks,
  PROJECT_CLEANUP_COMMAND_MAX,
  PROJECT_DESCRIPTION_MAX,
  projects,
  roles,
  tasks,
} from "@/server/db/schema";
import { installPlaybooks, resolvePlaybooks } from "@/server/playbooks/install";
import { insertProjectDefaultKinds } from "@/server/playbooks/project-kinds";
import { playbookSource } from "@/server/playbooks/source";
import {
  PRE_PUSH_HOOK_TIMEOUT_MAX_SECONDS,
  PRE_PUSH_HOOK_TIMEOUT_MIN_SECONDS,
} from "@/lib/pre-push-hook";
import { RESERVED_DOCUMENT_KINDS } from "@/lib/document-markdown";
import { parseUncRef } from "@/lib/unc-ref";
import { taskNumberSchema } from "@/lib/task-schemas";
import { loadResultTaskViewById } from "@/server/engine/results/task-view";
import { resolveUncRefTarget } from "@/server/engine/unc-ref-targets";
import { AGENT_AUDIENCE_ALL } from "@/lib/guardrails";
import { SEED_COMMAND_DENIALS } from "@/server/engine/project-guardrails";
import { MANAGER_DEFAULT_AGENT, MANAGER_ROLE_NAME } from "@/server/engine/manager";
import { aggregateAvailableAdapters } from "@/lib/available-adapters";
import { listAccountRuntimeCatalogs } from "@/server/runtime/account-catalog";
import {
  UNC_KIND_DESCRIPTION,
  UNC_KIND_NAME,
  UNC_SEED_MEMORIES,
} from "@/server/engine/prompts/unc";
import { hasRepo, requireRepo, RepoRequiredError } from "@/server/engine/repo";
import { GitProviderError, isTransientNetworkError } from "@/server/git/errors";
import { isTransientProviderError } from "@/server/external-failure/classify";
import type { ListFilesResult } from "@/server/git/provider-types";
import { createGitProviderForProject } from "@/server/git/provider";
import { refreshProjectBranchRules } from "@/server/git/branch-rules";
import { probeProjectRepository } from "@/server/git/probe-repository";
import { canonicalRepoUrl, inferGitProvider, repoUrlInputSchema } from "@/server/git/repo-url";
import {
  checkBranchExists,
  validateProjectGitCredentials,
  type GitTokenOwner,
} from "@/server/git/validate-project-credentials";
import {
  repointProjectRepository,
  setupProjectWebhook,
  WebhookTargetChangedError,
  type WebhookSetupOutcome,
} from "@/server/git/webhook-setup";
import { projectSlugFieldSchema } from "@/lib/slug-regex";
import { harnessSettingsSchema } from "@/lib/harness-settings";
import {
  assertAdminOfAccount,
  assertMemberOfAccount,
  assertOwnerOfAccount,
  getProjectForAccount,
  getProjectForAccountDeletion,
  getProjectForUser,
  withProjectReadSnapshot,
} from "@/server/trpc/access";
import { resolveProjectRoute, resolveTaskRoute } from "@/server/routing/resolve";
import { protectedProcedure, router } from "@/server/trpc/init";
import {
  publishNoticesToConnectedMembers,
  publishProjectChanged,
  publishProjectListChanged,
} from "@/server/engine/user-signals";
import { invalidateAgentExecutionTargets } from "@/server/engine/agent-execution-repo";
import { previewSlackProjectTeardown } from "@/server/integrations/slack/teardown";
import { validatorMaxTodosSchema } from "@/lib/project-session-policy";

const gitProviderSchema = z.enum(gitProviderEnum);

interface CreateProjectInAccountInput {
  onboarding?: OnboardingIntent;
  slug: string;
  description?: string;
  /**
   * The repo group is all-or-nothing (see the `projects` schema comment). Omit
   * every field to create a REPO-LESS superproject: no clone, no validation, no
   * webhook — its agents run in the runtime's scratch workspace and it hosts
   * conversational tasks only.
   */
  repoUrl?: string;
  defaultBranch?: string;
  gitProvider?: (typeof gitProviderEnum)[number];
  /** Optional with a repository: an App or bot covering it validates instead. */
  gitToken?: SealedSecretInput;
  /** Assertion of the credential that must validate the repository; never stored. */
  connection?: ConnectionInput;
  /** The project's memory master switch (`projects.memoryEnabled`). Default true. */
  memoryEnabled?: boolean;
  /** Playbooks to install; pick only compatible playbooks if no repository is configured. */
  playbookIds?: string[];
  /** Seed memory kinds, document kinds and labels based on repository presence. Default true. */
  defaultKinds?: boolean;
  /** User requesting project setup and owning its onboarding Manager tasks. */
  createdBy: string;
  /** Pre-create the onboarding Manager tasks (`createOnboardingManagerTasks`). Default true. */
  onboardingManagerTasks?: boolean;
}

/** Explicit browser fields. Repository coordinates come from the authorized metadata batch. */
function browserProjectColumns() {
  return {
    id: projects.id,
    slug: projects.slug,
    accountId: projects.accountId,
    branchNameTemplate: projects.branchNameTemplate,
    description: projects.description,
    managerRoleId: projects.managerRoleId,
    nudgeOnMergeConflict: projects.nudgeOnMergeConflict,
    autoResumeOnQuota: projects.autoResumeOnQuota,
    memoryEnabled: projects.memoryEnabled,
    memoryEmbeddingSearch: projects.memoryEmbeddingSearch,
    cleanupCommand: projects.cleanupCommand,
    taskDataRetentionDays: projects.taskDataRetentionDays,
    prePushHookTimeoutSeconds: projects.prePushHookTimeoutSeconds,
    conversationRetentionOverrideDays: projects.conversationRetentionOverrideDays,
    position: projects.position,
    validatorMaxTodos: projects.validatorMaxTodos,
    harnessSettings: projects.harnessSettings,
    createdAt: projects.createdAt,
    gitTokenLogin: mountedMetadataMode === "pre-cutover" ? projects.gitTokenLogin : sql<null>`null`,
    gitTokenEmail: mountedMetadataMode === "pre-cutover" ? projects.gitTokenEmail : sql<null>`null`,
  };
}

async function loadBrowserProject(tx: SetupTx, id: string) {
  const [row] = await tx
    .select({
      project: browserProjectColumns(),
      accountSlug: accounts.slug,
      source: connectionColumns(),
    })
    .from(projects)
    .innerJoin(accounts, eq(accounts.id, projects.accountId))
    .where(eq(projects.id, id));
  if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "Project not found" });
  const [view] = await withConnections(tx, [row]);
  if (!view) throw new TRPCError({ code: "NOT_FOUND", message: "Project not found" });
  const token = view.legacy
    ? (await listProjection(tx, "project", id)).find((item) => item.name === SECRET_NAMES.gitToken)
    : null;
  return {
    ...row.project,
    ...view.summary,
    gitTokenLogin: view.legacy ? row.project.gitTokenLogin : null,
    gitTokenEmail: view.legacy ? row.project.gitTokenEmail : null,
    accountSlug: row.accountSlug,
    gitToken: token ? { last4: token.last4 } : null,
    connection: view.connection,
  };
}

function mutationProjectView(db: AppDb, id: string) {
  return db.transaction((tx) => loadBrowserProject(tx, id), { isolationLevel: "repeatable read" });
}

type SetupTx = import("@/server/task-state/tx").Tx;
export async function setupAccountProject(
  db: AppDb,
  accountId: string,
  input: Omit<
    CreateProjectInAccountInput,
    "repoUrl" | "defaultBranch" | "gitProvider" | "connection" | "gitToken" | "onboarding"
  >,
  setup: {
    hasRepository: boolean;
    legacy?: Pick<
      typeof projects.$inferInsert,
      | "repoUrl"
      | "defaultBranch"
      | "gitProvider"
      | "forgeRepoId"
      | "gitTokenLogin"
      | "gitTokenEmail"
    >;
    lock(tx: SetupTx): Promise<void>;
    attach(tx: SetupTx, id: string): Promise<void>;
    finish?(tx: SetupTx, id: string): Promise<void>;
  },
) {
  const hasRepository = setup.hasRepository;
  const description = input.description?.trim();
  const memoryEnabled = input.memoryEnabled ?? true;
  const playbooks = await resolvePlaybooks(
    playbookSource(),
    input.playbookIds ?? [],
    hasRepository,
  );
  const adapters =
    playbooks.length > 0
      ? aggregateAvailableAdapters(await listAccountRuntimeCatalogs(db, accountId))
      : [];
  const id = crypto.randomUUID();
  const managerRoleId = crypto.randomUUID();
  const maxRows = await db
    .select({ value: max(projects.position) })
    .from(projects)
    .where(eq(projects.accountId, accountId));
  const nextPosition = (maxRows[0]?.value ?? -1) + 1;
  await withNotificationPublicationTransaction(db, async (tx) => {
    await setup.lock(tx);
    await tx.insert(projects).values({
      id,
      accountId,
      slug: input.slug,
      ...setup.legacy,
      description: description && description.length > 0 ? description : null,
      position: nextPosition,
      memoryEnabled,
    });
    await setup.attach(tx, id);
    await tx.insert(roles).values({
      id: managerRoleId,
      projectId: id,
      name: MANAGER_ROLE_NAME,
      description: MANAGER_ROLE_NAME,
      // Prompt additions; the built-in instructions come from `manager.md`.
      systemPrompt: "",
      agent: { ...MANAGER_DEFAULT_AGENT },
    });
    await tx.update(projects).set({ managerRoleId }).where(eq(projects.id, id));
    await seedManagerWorkflow(tx, id);

    // Every project can hold documents, and the documents.kind foreign key
    // requires the reserved document kinds even when default kinds are skipped.
    await tx.insert(documentKinds).values(
      RESERVED_DOCUMENT_KINDS.map((kind) => ({
        id: crypto.randomUUID(),
        projectId: id,
        ...kind,
      })),
    );

    // Seed the reserved `unc` kind and its guidance memories.
    const uncKindId = crypto.randomUUID();
    await tx.insert(memoryKinds).values({
      id: uncKindId,
      projectId: id,
      name: UNC_KIND_NAME,
      description: UNC_KIND_DESCRIPTION,
    });

    const now = new Date();
    const seedRows = UNC_SEED_MEMORIES.map((m, i) => ({
      id: crypto.randomUUID(),
      projectId: id,
      seq: i + 1,
      description: m.description,
      kindId: uncKindId,
      content: m.content,
      readOnly: false,
      visibility: m.visibility,
      createdByAgentId: null,
      createdAt: now,
      updatedAt: now,
    }));
    await tx.insert(memories).values(seedRows);
    await raiseMemorySeqCounter(tx, id, seedRows.length + 1);

    // Deny the commands that hold a turn open waiting for something else.
    await tx.insert(projectCommandGuardrails).values(
      SEED_COMMAND_DENIALS.map((denial, i) => ({
        id: crypto.randomUUID(),
        projectId: id,
        name: denial.name,
        reason: denial.reason,
        commandPrefix: [...denial.commandPrefix],
        audienceMask: AGENT_AUDIENCE_ALL,
        position: i,
        createdAt: now,
        updatedAt: now,
      })),
    );

    if (input.defaultKinds ?? true) await insertProjectDefaultKinds(tx, id, hasRepository);
    if (playbooks.length > 0) await installPlaybooks(tx, id, playbooks, adapters);
    if (input.onboardingManagerTasks ?? true)
      await createOnboardingManagerTasks(tx, {
        projectId: id,
        userId: input.createdBy,
        code: hasRepository,
        memoryEnabled,
      });
    await setup.finish?.(tx, id);
  });
  return id;
}

export async function createProjectInAccount(
  db: AppDb,
  accountId: string,
  input: CreateProjectInAccountInput,
  actor: GitActor = null,
) {
  // A repo-less project has nothing to validate — and must not be sent through
  // the provider at all, which is why this is keyed on the input rather than on
  // a "skip validation" flag a caller could get wrong.
  const repo =
    input.repoUrl && input.defaultBranch && input.gitProvider
      ? {
          repoUrl: canonicalRepoUrl(input.repoUrl),
          gitToken: input.gitToken ?? null,
          defaultBranch: input.defaultBranch,
          gitProvider: input.gitProvider,
        }
      : null;
  // Resolved during validation so the round trip is paid once, here, rather than
  // by anything that later wants to know who the token is. Only a PAT names an
  // owner; App or bot validation leaves it null.
  let tokenOwner: GitTokenOwner | null = null;
  let forgeRepoId: string | null = null;
  if (repo) {
    if (repo.gitToken)
      requireSecretBinding(repo.gitToken.envelope, gitTransportTokenBinding(repo.repoUrl));
    try {
      const selection = await selectValidationCredential(
        db,
        { accountId, projectId: null, repoUrl: repo.repoUrl, gitProvider: repo.gitProvider },
        { connection: input.connection, newPat: repo.gitToken?.envelope ?? null, actor },
        (credential) =>
          validateProjectGitCredentials(
            {
              accountId,
              repoUrl: repo.repoUrl,
              gitProvider: repo.gitProvider,
              defaultBranch: repo.defaultBranch,
              actor,
              ...credential,
            },
            db,
          ),
      );
      tokenOwner = selection.patResult;
      forgeRepoId = selection.forgeRepoId;
    } catch (e) {
      rethrowGitValidation(e as Error);
    }
  }
  const id = await setupAccountProject(db, accountId, input, {
    hasRepository: repo !== null,
    legacy: {
      repoUrl: repo?.repoUrl,
      defaultBranch: repo?.defaultBranch,
      gitProvider: repo?.gitProvider,
      forgeRepoId,
      gitTokenLogin: tokenOwner?.login,
      gitTokenEmail: tokenOwner?.email?.toLowerCase(),
    },
    async lock(tx) {
      await lockAccountNotDeleting(tx, accountId);
      if (input.onboarding) {
        if (!actor?.userId)
          throw new TRPCError({
            code: "FORBIDDEN",
            message: "Creating the onboarding project needs a signed-in user",
          });
        await lockOnboarding(tx, actor.userId, input.onboarding.revision, accountId, "project");
        await writeOnboarding(tx, { completedAt: new Date() });
      }
    },
    async attach(tx, id) {
      if (repo?.gitToken)
        await putSealedSecret(tx, {
          accountId,
          scope: "project",
          scopeId: id,
          name: SECRET_NAMES.gitToken,
          ...repo.gitToken,
        });
      if (repo) {
        await armProjectHookReconcile(tx, [id]);
      }
    },
  });
  if (repo) {
    // Await bounded admission, not the runtime's background repository preparation.
    await warmProjectRepository(db, {
      projectId: id,
      accountId,
      repoUrl: repo.repoUrl,
      createdBy: input.createdBy,
    });
    await refreshProjectBranchRules(db, id, actor);
  }
  const rows = await db
    .select(projectRepoSelection())
    .from(projects)
    .where(eq(projects.id, id))
    .limit(1);
  const project = rows[0];

  // Best-effort webhook auto-registration. Don't fail project creation if the
  // token lacks hook scope or the provider rejects — the user can retry from
  // Settings → Webhook. App delivery doesn't need a project webhook.
  if (project && repo) {
    try {
      if ((await loadProjectHookMode(db, project.id))?.mode !== "app")
        await withWebhookSetupFailure(db, project, (options) =>
          setupProjectWebhook(db, project, actor, options),
        );
    } catch (err) {
      console.warn(`[project.create] webhook auto-setup failed for ${project.id}:`, err);
    }
  }

  await publishProjectListChanged(db, accountId);
  await publishNoticesToConnectedMembers(db, accountId);
  return project ? await mutationProjectView(db, project.id) : undefined;
}

const listFilesCache = new Map<string, { at: number; result: ListFilesResult }>();
const LIST_FILES_TTL_MS = 60_000;

/** The provider `repoUrl` names; a URL that is no project path refuses the `repoUrl` input. */
function repositoryUrlProvider(repoUrl: string): "github" | "gitlab" {
  try {
    return inferGitProvider(repoUrl);
  } catch (e) {
    if (!(e instanceof GitProviderError)) throw e;
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: e.message,
      cause: new InputFieldsError({ repoUrl: e.message }),
    });
  }
}

function rethrowGitValidation(e: Error): never {
  if (e instanceof GitProviderError) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: e.wireDetail
        ? forgeFailureReason({
            ...forgeFailureDetail(e),
            cause: providerErrorCause(e),
            operation: "verify repository credentials",
          })
        : e.message,
    });
  }
  throw e;
}

/**
 * A repo-requiring operation on a repo-less project is a precondition failure,
 * not a server error: `createGitProviderForProject` throws `RepoRequiredError`
 * and the client should see a clear 412 rather than a 500.
 *
 * Exported for tests.
 */
export function rethrowRepoRequired(e: Error): never {
  if (e instanceof RepoRequiredError) {
    throw new TRPCError({ code: "PRECONDITION_FAILED", message: e.message });
  }
  throw e;
}

/** The errno-style code (`ECONNRESET`, `UND_ERR_CONNECT_TIMEOUT`) or abort name on a transport failure's cause chain. */
function transportFailureCode(e: Error): string | null {
  let current: Error | null | undefined = e;
  for (let depth = 0; depth < 5 && current instanceof Error; depth += 1) {
    const code = (current as Error & { code?: string | number }).code;
    if (typeof code === "string" && /^[A-Z][A-Z0-9_]+$/.test(code)) return code;
    if (current.name === "AbortError" || current.name === "TimeoutError") return current.name;
    current = (current as Error & { cause?: Error | null | undefined }).cause;
  }
  return null;
}

/** Exported for tests. `repoUrl` and `action` name the host and operation in transient-failure copy. */
export function rethrowListFilesError(
  e: Error,
  repoUrl?: string | null,
  action = "listing files",
): never {
  const host = repoUrl ? repoUrlHost(repoUrl) : null;
  if (e instanceof GitProviderError && e.wireDetail) {
    throw new TRPCError({
      code: isTransientProviderError(e) ? "TIMEOUT" : "BAD_REQUEST",
      message: forgeFailureReason({
        ...forgeFailureDetail(e),
        cause: providerErrorCause(e),
        operation: action === "listing files" ? "list files" : "check the branch",
      }),
      cause: e,
    });
  }
  if (e instanceof GitProviderError && isTransientProviderError(e)) {
    console.error("[project] repository unavailable:", e);
    const detail = e.statusCode !== null ? `HTTP ${e.statusCode}` : (e.errorClass ?? "no status");
    throw new TRPCError({
      code: "TIMEOUT",
      message: `${host ?? "The repository host"} returned ${detail} while ${action}; retry`,
      cause: e,
    });
  }
  if (e instanceof GitProviderError) {
    throw new TRPCError({ code: "BAD_REQUEST", message: e.message, cause: e });
  }
  if (isTransientNetworkError(e)) {
    console.error("[project] repository transport failed:", e);
    const code = transportFailureCode(e);
    throw new TRPCError({
      code: "TIMEOUT",
      message: `Could not reach ${host ?? "the repository host"}${code ? ` (${code})` : ""} while ${action}; retry`,
      cause: e,
    });
  }
  throw e;
}

function connectionColumns() {
  return {
    id: projects.id,
    accountId: projects.accountId,
    forgeRepoId: mountedMetadataMode === "pre-cutover" ? projects.forgeRepoId : sql<null>`null`,
    hasGitToken:
      mountedMetadataMode === "pre-cutover"
        ? secretExistsSql("project", sql`projects.id`, SECRET_NAMES.gitToken)
        : sql<boolean>`false`,
    webhookId: mountedMetadataMode === "pre-cutover" ? projects.webhookId : sql<null>`null`,
    webhookBotDenied:
      mountedMetadataMode === "pre-cutover" ? projects.webhookBotDenied : sql<null>`null`,
  };
}

type ConnectionSource = Pick<
  typeof projects.$inferSelect,
  "id" | "accountId" | "forgeRepoId" | "webhookId" | "webhookBotDenied"
> & { hasGitToken: boolean };

/** Call within the authorized page snapshot. Never mix scalar and attached credentials. */
async function withConnections<T extends { source: ConnectionSource }>(tx: SetupTx, rows: T[]) {
  const metadata = await projectRepositoryMetadata(
    tx,
    rows.map((r) => r.source.id),
    mountedMetadataMode,
    { includeDeleting: true },
  );
  const defaults = await defaultRepositoryConnections(tx, metadata);
  const legacyRows = rows.flatMap(({ source }) => {
    const repo = metadata.get(source.id);
    return repo?.legacy ? [{ ...source, ...repo.summary }] : [];
  });
  const connections = await resolveProjectConnections(tx, legacyRows);
  const scalar = new Map(legacyRows.map((r, i) => [r.id, connections[i]]));
  return rows.map(({ source, ...row }) => {
    const repo = metadata.get(source.id);
    if (!repo || repo.accountId !== source.accountId)
      throw new TRPCError({ code: "NOT_FOUND", message: "Project not found" });
    const old = scalar.get(source.id);
    const view = defaults.get(source.id);
    let connection: ProjectConnectionView | null = old ? toConnectionView(old, source) : null;
    if (view) {
      const { kind, integrationId, label, ready, problems, warnings } = view;
      connection = { kind, integrationId, label, ready, problems, warnings };
    }
    return { row, summary: repo.summary, legacy: repo.legacy, connection };
  });
}

/** A project id from browser input must belong to the account the call names. */
async function projectInAccount(
  db: AppDb,
  userId: string,
  accountId: string,
  projectId: string | undefined,
): Promise<typeof projects.$inferSelect | null> {
  if (projectId === undefined) return null;
  const project = await getProjectForUser(db, userId, projectId);
  if (project.accountId !== accountId)
    throw new TRPCError({ code: "NOT_FOUND", message: "Project not found" });
  return project;
}

/** The stored PAT, when it can reach `repoUrl`: same origin as the project's repository. */
async function storedPatFor(
  db: AppDb,
  project: typeof projects.$inferSelect | null,
  repoUrl: string,
): Promise<SealedSecretInput["envelope"] | null> {
  if (!project?.repoUrl) return null;
  if (!sameGitTransportTokenOrigin(project.repoUrl, repoUrl)) return null;
  return (await readProjectPat(db, project.id, project))?.envelope ?? null;
}

import { setProjectWakeBots } from "@/server/integrations/wake-bot-settings";

export function projectDeletionProcedure(remove: typeof deleteOrAcceptHardDeletion) {
  return protectedProcedure
    .input(
      z.object({
        accountId: z.string().min(1),
        id: z.string().min(1),
        forceAbandonSlackCanvases: z.literal(true).optional(),
        forceAbandonSlackTokens: z.literal(true).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await assertAdminOfAccount(ctx.db, ctx.session.user.id, input.accountId);
      if (input.forceAbandonSlackCanvases === true) {
        await assertOwnerOfAccount(ctx.db, ctx.session.user.id, input.accountId);
      }
      if (input.forceAbandonSlackTokens === true) {
        await assertOwnerOfAccount(ctx.db, ctx.session.user.id, input.accountId);
      }
      await getProjectForAccountDeletion(ctx.db, ctx.session.user.id, input.id, input.accountId);
      return await remove(ctx.db, {
        target: { kind: "project", accountId: input.accountId, projectId: input.id },
        actorUserId: ctx.session.user.id,
        forceAbandonSlackCanvases: input.forceAbandonSlackCanvases === true,
        forceAbandonSlackTokens: input.forceAbandonSlackTokens === true,
      });
    });
}

export const projectRouter = router({
  setWakeBots: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        accountIntegrationId: z.string().min(1),
        keep: z.array(z.string().min(1)).max(50),
        add: z.array(z.string().trim().min(1).max(256)).max(50),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      await assertAdminOfAccount(ctx.db, ctx.session.user.id, project.accountId);
      return setProjectWakeBots(ctx.db, input);
    }),
  forgeAutomation: protectedProcedure
    .input(z.object({ projectId: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      return {
        status: await getForgeAutomationStatus(ctx.db, project.id),
        options: await forgeAutomationOptions(
          ctx.db,
          project.id,
          project.accountId,
          ctx.session.user.id,
        ),
      };
    }),
  connectForgeAutomation: protectedProcedure
    .input(connectForgeAutomationInput)
    .mutation(async ({ ctx, input }) => {
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      await assertAdminOfAccount(ctx.db, ctx.session.user.id, project.accountId);
      const result = await connectForgeAutomation(ctx.db, input, ctx.session.user.id);
      // Connect republishes and re-keys loops; open Loops pages refetch.
      await publishLoopChanged(ctx.db, input.projectId);
      return result;
    }),
  list: protectedProcedure.query(({ ctx }) =>
    ctx.db.transaction(
      async (tx) => {
        const userId = ctx.session.user.id;
        const rows = await tx
          .select({
            source: connectionColumns(),
            id: projects.id,
            slug: projects.slug,
            accountId: projects.accountId,
            accountSlug: accounts.slug,
            accountPosition: members.position,
            description: projects.description,
            managerRoleId: projects.managerRoleId,
            webhookId: mountedMetadataMode === "pre-cutover" ? projects.webhookId : sql<null>`null`,
            nudgeOnMergeConflict: projects.nudgeOnMergeConflict,
            autoResumeOnQuota: projects.autoResumeOnQuota,
            memoryEmbeddingSearch: projects.memoryEmbeddingSearch,
            position: projects.position,
            createdAt: projects.createdAt,
          })
          .from(projects)
          .innerJoin(accounts, eq(accounts.id, projects.accountId))
          .innerJoin(
            members,
            and(eq(members.organizationId, projects.accountId), eq(members.userId, userId)),
          )
          .where(projectAccessSql(projects.id))
          .orderBy(asc(projects.position), asc(projects.createdAt));
        return (await withConnections(tx, rows)).map(({ row, summary, legacy, connection }) => ({
          ...row,
          ...summary,
          webhookId: legacy ? row.webhookId : null,
          connection,
        }));
      },
      { isolationLevel: "repeatable read" },
    ),
  ),

  /**
   * Resolve human-readable route slugs to internal ids for the client-side
   * route-entity context ([RouteEntityProvider]). Membership-checked; returns
   * null when the account/project slug is unknown or inaccessible, or when a
   * requested task `number` doesn't exist in the resolved project.
   */
  resolveRoute: protectedProcedure
    .input(
      z.object({
        accountSlug: z.string().min(1),
        projectSlug: z.string().min(1),
        // Bounded: `resolveTaskRoute` compares against the `integer` column.
        number: taskNumberSchema.optional(),
      }),
    )
    .query(async ({ ctx, input }) => {
      const project = await resolveProjectRoute(
        ctx.db,
        ctx.session.user.id,
        input.accountSlug,
        input.projectSlug,
      );
      if (!project) return null;
      let taskId: string | null = null;
      if (input.number !== undefined) {
        const task = await resolveTaskRoute(ctx.db, project.id, input.number);
        taskId = task?.id ?? null;
      }
      return { projectId: project.id, taskId };
    }),

  /**
   * Persist a new project order within an account (global, shared across org
   * members). `orderedIds` is the desired order of the account's projects;
   * each row's position is set to its index. Membership in the account is
   * required. Ids outside the account are ignored.
   */
  reorder: protectedProcedure
    .input(
      z.object({
        accountId: z.string().min(1),
        orderedIds: z.array(z.string().min(1)).max(MAX_INPUT_IDS),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await assertMemberOfAccount(ctx.db, ctx.session.user.id, input.accountId);
      const rows = await ctx.db
        .select({ id: projects.id })
        .from(projects)
        .where(and(eq(projects.accountId, input.accountId), projectAccessSql(projects.id)));
      const owned = new Set(rows.map((r) => r.id));
      await ctx.db.transaction(async (tx) => {
        let position = 0;
        for (const id of input.orderedIds) {
          if (!owned.has(id)) continue;
          await tx
            .update(projects)
            .set({ position })
            .where(and(eq(projects.id, id), eq(projects.accountId, input.accountId)));
          position += 1;
        }
      });
      await publishProjectListChanged(ctx.db, input.accountId);
      return { ok: true as const };
    }),

  /** Projects in a specific org — used by /orgs/[slug] Projects tab. Membership required; gitToken excluded. */
  listForAccount: protectedProcedure
    .input(z.object({ accountId: z.string().min(1) }))
    .query(({ ctx, input }) =>
      ctx.db.transaction(
        async (tx) => {
          await assertMemberOfAccount(tx, ctx.session.user.id, input.accountId);
          const rows = await tx
            .select({
              source: connectionColumns(),
              id: projects.id,
              slug: projects.slug,
              createdAt: projects.createdAt,
            })
            .from(projects)
            .where(
              and(
                eq(projects.accountId, input.accountId),
                or(
                  projectAccessSql(projects.id),
                  inArray(
                    projects.id,
                    tx.select({ id: hardDeletionRequests.id }).from(hardDeletionRequests),
                  ),
                ),
              ),
            );
          const deletions = await loadHardDeletionStates(
            tx,
            rows.map((row) => row.id),
          );
          return (await withConnections(tx, rows)).map(({ row, summary, connection }) => ({
            ...row,
            ...summary,
            connection,
            deletion: deletions.get(row.id) ?? null,
          }));
        },
        { isolationLevel: "repeatable read" },
      ),
    ),

  /** Deleted projects of an organization whose teardown left repository hooks behind. */
  listDeletionOutcomes: protectedProcedure
    .input(z.object({ accountId: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      await assertMemberOfAccount(ctx.db, ctx.session.user.id, input.accountId);
      return loadProjectDeletionOutcomes(ctx.db, input.accountId);
    }),

  /**
   * Direct read grants from one project to other projects in its organization.
   * Listing is membership-fenced by the source project; `canManage` is UI
   * decoration only — both mutations independently require an owner or admin.
   */
  listLinks: protectedProcedure
    .input(z.object({ projectId: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      const source = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const { role } = await assertMemberOfAccount(ctx.db, ctx.session.user.id, source.accountId);
      const [linkedTargets, accountProjects] = await Promise.all([
        ctx.db
          .select({
            id: projects.id,
            slug: projects.slug,
            description: projects.description,
            createdAt: projectLinks.createdAt,
          })
          .from(projectLinks)
          .innerJoin(
            projects,
            and(
              eq(projects.id, projectLinks.targetProjectId),
              eq(projects.accountId, projectLinks.accountId),
            ),
          )
          .where(
            and(
              eq(projectLinks.accountId, source.accountId),
              eq(projectLinks.sourceProjectId, source.id),
            ),
          )
          .orderBy(asc(projects.slug)),
        ctx.db
          .select({
            id: projects.id,
            slug: projects.slug,
            description: projects.description,
          })
          .from(projects)
          .where(eq(projects.accountId, source.accountId))
          .orderBy(asc(projects.slug)),
      ]);
      const linkedIds = new Set(linkedTargets.map((project) => project.id));
      return {
        source: { id: source.id, slug: source.slug },
        links: linkedTargets,
        availableTargets: accountProjects.filter(
          (project) => project.id !== source.id && !linkedIds.has(project.id),
        ),
        canManage: role === "owner" || role === "admin",
      };
    }),

  /**
   * Grant the source project's agents direct read access to a same-account
   * target. Repeated/concurrent grants are idempotent at the existing unique
   * index; callers never see a raw unique-violation error.
   */
  addLink: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        targetProjectId: z.string().min(1),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const source = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      // This check is the authorization boundary. The UI role check merely
      // hides controls; a direct mutation call must still be refused.
      await assertAdminOfAccount(ctx.db, ctx.session.user.id, source.accountId);
      if (input.targetProjectId === source.id) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "A project cannot grant access to itself",
        });
      }
      const target = await getProjectForAccount(ctx.db, input.targetProjectId, source.accountId);
      await ctx.db
        .insert(projectLinks)
        .values({
          id: crypto.randomUUID(),
          accountId: source.accountId,
          sourceProjectId: source.id,
          targetProjectId: target.id,
        })
        .onConflictDoNothing({
          target: [projectLinks.sourceProjectId, projectLinks.targetProjectId],
        });
      // Open task views of the source list its links (collab Subtasks groups).
      await publishProjectChanged(ctx.db, source.id);
      return { ok: true as const, targetProjectId: target.id };
    }),

  /** Revoke only the exact directed source→target grant. */
  removeLink: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        targetProjectId: z.string().min(1),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const source = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      await assertAdminOfAccount(ctx.db, ctx.session.user.id, source.accountId);
      const boundary = productionTaskEntityMutationBoundary(ctx.db);
      const committed = await ctx.db.transaction(async (tx) => {
        const [edge] = await tx
          .select({ id: projectLinks.id })
          .from(projectLinks)
          .where(
            and(
              eq(projectLinks.accountId, source.accountId),
              eq(projectLinks.sourceProjectId, source.id),
              eq(projectLinks.targetProjectId, input.targetProjectId),
            ),
          )
          .limit(1)
          .for("update");
        if (!edge)
          throw new TRPCError({ code: "NOT_FOUND", message: "Project access grant not found" });
        const handoffs = await tx
          .select({
            sourceTaskId: taskHandoffs.sourceTaskId,
            targetTaskId: taskHandoffs.targetTaskId,
          })
          .from(taskHandoffs)
          .where(
            and(
              eq(taskHandoffs.sourceProjectId, source.id),
              eq(taskHandoffs.targetProjectId, input.targetProjectId),
            ),
          );
        const taskIds = [
          ...new Set(
            handoffs.flatMap((row) =>
              [row.sourceTaskId, row.targetTaskId].filter((id): id is string => id !== null),
            ),
          ),
        ].sort();
        if (taskIds.length === 0) {
          await tx.delete(projectLinks).where(eq(projectLinks.id, edge.id));
          return { value: { taskIds }, installs: [] };
        }
        return boundary.mutateBatchInTransaction(tx, taskIds, async (ownerTx) => {
          await ownerTx.delete(projectLinks).where(eq(projectLinks.id, edge.id));

          await settleOwnedHandoffReturns(
            ownerTx,
            handoffs.flatMap((row) => (row.sourceTaskId ? [row.sourceTaskId] : [])),
            "project_link_removed",
            { targetProjectId: input.targetProjectId },
          );
          await ownerTx
            .update(taskHandoffs)
            .set(handoffRevocationDemand())
            .where(
              and(
                eq(taskHandoffs.sourceProjectIdentity, source.id),
                eq(taskHandoffs.targetProjectIdentity, input.targetProjectId),
              ),
            );
          return {
            value: { taskIds },
            targets: taskIds.map((taskId) => ({
              taskId,
              sources: ["artifacts" as const, "todos" as const, "result_items" as const],
              committed: true,
            })),
          };
        });
      });
      const settlement = await boundary.settleForPublication(
        Promise.resolve(committed),
        committed.value.taskIds,
      );
      const affectedTasks = await ctx.db
        .select({ id: tasks.id, projectId: tasks.projectId })
        .from(tasks)
        .where(inArray(tasks.id, settlement.value.taskIds));
      for (const task of affectedTasks) {
        await publishCommittedTaskMutation(ctx.db, {
          taskId: task.id,
          projectId: task.projectId,
          signals: [{ tag: "taskChanged" }],
          slices: ["artifacts", "todos", "results"],
          settlement,
        });
      }
      await invalidateAgentExecutionTargets(ctx.db, {
        hostProjectId: source.id,
        executionProjectId: input.targetProjectId,
      });
      await publishProjectChanged(ctx.db, source.id);
      return { ok: true as const };
    }),

  get: protectedProcedure
    .input(z.object({ id: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      return withProjectReadSnapshot(ctx.db, ctx.session.user.id, input.id, (tx) =>
        loadBrowserProject(tx, input.id),
      );
    }),

  /** The project page's Manager section: onboarding tasks, setup steps, composer default agent. */
  managerHome: protectedProcedure
    .input(z.object({ projectId: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      return loadManagerHome(ctx.db, { projectId: input.projectId, userId: ctx.session.user.id });
    }),

  /**
   * One canonical entity ref → the ids the drawer that opens it needs.
   *
   * A ref is project-addressed, so one procedure serves all fifteen kinds and
   * `UncRefDrawer` needs no per-kind client resolver. `null` means the row is
   * absent, which the drawer renders as its not-found body; a ref naming a
   * different project than the one passed is refused, because membership was
   * checked against THIS project.
   *
   * No transaction. Every field it returns is an id the drawer's own query
   * re-reads, so a row changing under it costs a not-found body rather than a
   * view mixing two states — unlike `getResultView` below.
   */
  resolveUncRef: protectedProcedure
    .input(z.object({ projectId: z.string().min(1), ref: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const ref = parseUncRef(input.ref);
      if (!ref || ref.projectSlug !== project.slug) return null;
      return resolveUncRefTarget(ctx.db, {
        projectId: project.id,
        projectSlug: project.slug,
        ref,
      });
    }),

  artifactViewer: protectedProcedure
    .input(z.object({ artifactId: z.string().min(1) }))
    .query(async ({ ctx, input }) =>
      ctx.db.transaction(
        async (tx) => {
          const [row] = await tx
            .select({
              type: artifacts.type,
              refData: artifacts.refData,
              seq: artifacts.seq,
              projectId: projects.id,
              projectSlug: projects.slug,
              taskId: tasks.id,
              task: taskPinColumns,
              visible: taskVisibleToUserSql(ctx.session.user.id),
            })
            .from(artifacts)
            .innerJoin(tasks, eq(tasks.id, artifacts.taskId))
            .innerJoin(projects, eq(projects.id, tasks.projectId))
            .innerJoin(
              members,
              and(
                eq(members.organizationId, projects.accountId),
                eq(members.userId, ctx.session.user.id),
              ),
            )
            .where(and(eq(artifacts.id, input.artifactId), projectAccessSql(projects.id)))
            .limit(1);
          if (!row) return null;
          const repo = row.visible ? await taskLinkMetadata(tx, row.task) : null;
          const filename = typeof row.refData.filename === "string" ? row.refData.filename : null;
          return {
            type: row.type,
            previewTtlSeconds: serverEnv().S3_PREVIEW_URL_TTL_SECONDS,
            filename,
            projectId: row.projectId,
            projectSlug: row.projectSlug,
            seq: row.seq,
            taskId: row.taskId,
            repoUrl: repo?.repoUrl ?? null,
            defaultBranch: repo?.defaultBranch ?? null,
          };
        },
        { isolationLevel: "repeatable read" },
      ),
    ),

  /**
   * One Result by id, for a `result` ref.
   *
   * `task.resultSlice` carries the newest open Result and the winning accepted
   * one, so a ref naming a cancelled Result or an accepted one that lost has
   * nothing to read there. Only the ref path pays for this extra load; the
   * slice's payload is unchanged.
   *
   * Wrapped in the same repeatable-read transaction `resultSlice` uses, for the
   * same reason: `loadOne` fans out into attempts, items, validation links,
   * reviews, receipts, events, publications and callbacks, and an acceptance or
   * publication landing mid-fan-out would combine an old Result state with new
   * review rows. The panel's read-only decision is derived from exactly that
   * pair.
   */
  getResultView: protectedProcedure
    .input(z.object({ projectId: z.string().min(1), resultId: z.string().min(1) }))
    .query(async ({ ctx, input }) =>
      ctx.db.transaction(
        async (tx) => {
          const readDb = tx as typeof ctx.db & typeof tx;
          const project = await getProjectForUser(readDb, ctx.session.user.id, input.projectId);
          return loadResultTaskViewById(readDb, {
            projectId: project.id,
            resultId: input.resultId,
            viewerUserId: ctx.session.user.id,
          });
        },
        { isolationLevel: "repeatable read" },
      ),
    ),

  listRepoFiles: protectedProcedure
    .input(
      z.strictObject({
        scope: repositoryScope.optional(),
        projectId: z.string().min(1),
        ref: z.string().min(1).optional(),
      }),
    )
    .query(async ({ ctx, input }) => {
      const target = await editorRepository(
        ctx.db,
        ctx.session.user.id,
        input.projectId,
        input.scope,
        input.ref,
      );
      if (target.kind === "empty") return { files: [] };
      if (target.kind === "remote") {
        try {
          const provider = await createRemoteProvider(ctx.db, target.owner);
          const result = await withRuntimeMutationRetry(() =>
            provider.listFiles({ ref: target.identity.baseBranch }),
          );
          return { ...result, ...target.identity };
        } catch (e) {
          rethrowListFilesError(e as Error, target.repoUrl);
        }
      }
      const { project } = target;
      // MUST NOT throw: this query runs on every composer/@-mention mount
      // (`mention-popover.tsx`), so an error here
      // is an error on every mention surface in a repo-less project. A project
      // with no repository genuinely has no files — an empty listing is the
      // truthful answer, not a degraded one.
      if (!hasRepo(project)) return { files: [] };
      const ref = target.baseBranch ?? input.ref ?? project.defaultBranch ?? "";
      const key = `${input.projectId}::${ref}`;
      const now = Date.now();
      const hit = listFilesCache.get(key);
      if (hit && now - hit.at < LIST_FILES_TTL_MS) return hit.result;
      try {
        const result = await withRuntimeMutationRetry(async () =>
          (
            await createGitProviderForProject(ctx.db, {
              projectId: project.id,
              actor: { userId: ctx.session.user.id },
            })
          ).listFiles({ ref }),
        );
        listFilesCache.set(key, { at: now, result });
        return result;
      } catch (e) {
        rethrowListFilesError(e as Error, project.repoUrl);
      }
    }),

  /**
   * Check whether an arbitrary branch exists on origin — used to validate a
   * user-typed custom base branch before a task starts. Auth/network
   * failures surface as a tRPC error (mirrors `listRepoFiles`); a
   * valid-but-missing branch is a normal `{exists:false}` result, not an
   * error.
   */
  checkBranchExists: protectedProcedure
    .input(
      z.strictObject({
        scope: repositoryScope.optional(),
        projectId: z.string().min(1),
        branch: z.string().min(1).max(256),
        /**
         * For a saved pair's scoped check: `missing` also reads the policy a
         * missing branch would get; `recheck` settles the exact branch's
         * rule afresh, past any retained one.
         */
        policyEvidence: z.enum(["missing", "recheck"]).optional(),
      }),
    )
    .query(async ({ ctx, input }) => {
      const target = await editorRepository(
        ctx.db,
        ctx.session.user.id,
        input.projectId,
        input.scope,
        input.branch,
      );
      if (target.kind === "empty") throw new TaskRepositoryUnavailable();
      if (target.kind === "remote" && input.scope) {
        const { baseBranch } = target.identity;
        const signing = () => new GitProviderError(signedCommitsBaseMessage(baseBranch));
        const kind = input.scope.draft ? undefined : input.policyEvidence;
        try {
          const provider = await createRemoteProvider(ctx.db, target.owner);
          if (kind === "recheck") {
            // Existence first: a lost binding settles nothing.
            const result = await withRuntimeMutationRetry(() => provider.checkBranch(baseBranch));
            const rule = await recheckEditorBranchSigningRule(ctx.db, target.owner, baseBranch);
            if (rule.requiresSignedCommits) throw signing();
            return { ...result, ...target.identity, ...rule };
          }
          const rule = await readEditorBranchSigningRule(
            ctx.db,
            target.owner,
            {
              branchRules: (branch) => withRuntimeMutationRetry(() => provider.branchRules(branch)),
            },
            target.forgeRepoId,
            baseBranch,
          );
          const { top, retained } = rule;
          if (top === true || (top === null && retained === true)) throw signing();
          const result = await withRuntimeMutationRetry(() => provider.checkBranch(baseBranch));
          const branchPolicy =
            kind === "missing" && top === null && !result.exists
              ? await readBranchPolicyEvidence(provider, baseBranch)
              : null;
          const verdict = combineEditorBranchRule(rule, branchPolicy);
          if (verdict.requiresSignedCommits) throw signing();
          return { ...result, ...target.identity, ...verdict };
        } catch (e) {
          rethrowListFilesError(e as Error, target.repoUrl, `checking branch ${baseBranch}`);
        }
      }
      if (target.kind === "remote") {
        const { baseBranch } = target.identity;
        try {
          const provider = await createRemoteProvider(ctx.db, target.owner);
          // Rule visibility can require more permission than reading the branch.
          const rules = await withRuntimeMutationRetry(() =>
            provider.branchRules(baseBranch),
          ).catch(() => null);
          if (rules?.requiresSignedCommits)
            throw new GitProviderError(signedCommitsBaseMessage(baseBranch));
          const result = await withRuntimeMutationRetry(() => provider.checkBranch(baseBranch));
          return {
            ...result,
            ...target.identity,
            requiresSignedCommits: rules?.requiresSignedCommits ?? null,
          };
        } catch (e) {
          rethrowListFilesError(e as Error, target.repoUrl, `checking branch ${baseBranch}`);
        }
      }
      const { project } = target;
      try {
        // Repo-required: there is no origin to check a branch against. The
        // clients that call this gate on the project having a repo, so this is
        // the belt to their braces.
        requireRepo(project);
        return await withRuntimeMutationRetry(() =>
          checkBranchExists(
            {
              projectId: project.id,
              actor: { userId: ctx.session.user.id },
              branch: input.branch,
            },
            ctx.db,
          ),
        );
      } catch (e) {
        if (e instanceof RepoRequiredError) rethrowRepoRequired(e);
        rethrowListFilesError(e as Error, project.repoUrl, `checking branch ${input.branch}`);
      }
    }),

  refreshBranchRules: protectedProcedure
    .input(z.object({ projectId: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      requireRepo(project);
      await refreshProjectBranchRules(ctx.db, project.id, { userId: ctx.session.user.id });
      await publishProjectListChanged(ctx.db, project.accountId);
      await publishProjectChanged(ctx.db, project.id);
    }),

  probeRepository: protectedProcedure
    .input(
      z.object({
        accountId: z.string().min(1),
        repoUrl: repoUrlInputSchema,
        gitToken: sealedSecretInputSchema.optional(),
        connection: connectionInputSchema.optional(),
        /** The project being attached; its grants and stored PAT count. */
        projectId: z.string().min(1).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await assertMemberOfAccount(ctx.db, ctx.session.user.id, input.accountId);
      const project = await projectInAccount(
        ctx.db,
        ctx.session.user.id,
        input.accountId,
        input.projectId,
      );
      if (input.gitToken)
        requireSecretBinding(input.gitToken.envelope, gitTransportTokenBinding(input.repoUrl));
      const actor = { userId: ctx.session.user.id };
      const gitProvider = repositoryUrlProvider(input.repoUrl);
      try {
        const selection = await selectValidationCredential(
          ctx.db,
          {
            accountId: input.accountId,
            projectId: project?.id ?? null,
            repoUrl: input.repoUrl,
            gitProvider,
          },
          {
            connection: input.connection,
            newPat: input.gitToken?.envelope ?? null,
            storedPat: await storedPatFor(ctx.db, project, input.repoUrl),
            actor,
            operation: "probe",
          },
          (credential) =>
            probeProjectRepository(
              input.accountId,
              input.repoUrl,
              credential.gitToken ?? null,
              ctx.db,
              actor,
              credential.credential,
            ),
        );
        return {
          ...selection.result,
          connection: toConnectionView(selection.connection),
          forgeRepoId: selection.forgeRepoId,
        };
      } catch (e) {
        rethrowGitValidation(e as Error);
      }
    }),

  /**
   * The App or bot that would cover `repoUrl` for this account (and project,
   * when given), or null. Drives the "Optional" hint on the Git token field.
   */
  repositoryCoverage: protectedProcedure
    .input(
      z.object({
        accountId: z.string().min(1),
        repoUrl: repoUrlInputSchema,
        projectId: z.string().min(1).optional(),
      }),
    )
    .query(async ({ ctx, input }) => {
      await assertMemberOfAccount(ctx.db, ctx.session.user.id, input.accountId);
      const project = await projectInAccount(
        ctx.db,
        ctx.session.user.id,
        input.accountId,
        input.projectId,
      );
      let provider: "github" | "gitlab";
      try {
        provider = inferGitProvider(input.repoUrl);
      } catch {
        return null;
      }
      const { connection } = await resolveTargetConnection(
        ctx.db,
        {
          projectId: project?.id ?? null,
          accountId: input.accountId,
          provider,
          repoUrl: input.repoUrl,
          forgeRepoId: null,
        },
        { hasPat: false },
      );
      if (!connection.candidate || !connection.kind || connection.kind === "pat") return null;
      return {
        kind: connection.kind,
        label: connection.label,
        integrationId: connection.integrationId,
      };
    }),

  /** Create a project in a specific org — used by /orgs/[slug] Projects tab. Membership required. */
  createForAccount: protectedProcedure
    .input(
      z
        .object({
          accountId: z.string().min(1),
          onboarding: onboardingIntentSchema.optional(),
          slug: projectSlugFieldSchema(),
          description: z.string().max(PROJECT_DESCRIPTION_MAX).optional(),
          // The repository trio together, or none of it: omitting it creates a
          // REPO-LESS superproject (see `CreateProjectInAccountInput`). A
          // partial set is rejected rather than silently half-configuring a
          // project that would then fail deep inside a spawn. The token is
          // optional with the trio (an App or bot may cover the repository)
          // and forbidden without it.
          repoUrl: repoUrlInputSchema.optional(),
          defaultBranch: z.string().min(1).max(256).optional(),
          gitProvider: gitProviderSchema.optional(),
          gitToken: sealedSecretInputSchema.optional(),
          connection: connectionInputSchema.optional(),
          memoryEnabled: z.boolean().optional(),
          playbookIds: z.array(z.string().min(1).max(64)).max(20).optional(),
          defaultKinds: z.boolean().optional(),
        })
        .superRefine((val, ctx) => {
          const given = [val.repoUrl, val.defaultBranch, val.gitProvider].filter(
            (v) => v !== undefined,
          ).length;
          if (given !== 0 && given !== 3) {
            ctx.addIssue({
              code: "custom",
              message:
                "repoUrl, defaultBranch and gitProvider must be supplied together (or all omitted for a repo-less project)",
            });
          }
          if (given === 0 && (val.gitToken !== undefined || val.connection !== undefined)) {
            ctx.addIssue({
              code: "custom",
              message: "gitToken and connection need repoUrl, defaultBranch and gitProvider",
            });
          }
        }),
    )
    .mutation(async ({ ctx, input }) => {
      await assertMemberOfAccount(ctx.db, ctx.session.user.id, input.accountId);
      return createProjectInAccount(
        ctx.db,
        input.accountId,
        { ...input, createdBy: ctx.session.user.id },
        { userId: ctx.session.user.id },
      );
    }),

  update: protectedProcedure
    .input(
      z.object({
        id: z.string().min(1),
        slug: projectSlugFieldSchema().optional(),
        description: z.string().max(PROJECT_DESCRIPTION_MAX).optional(),
        repoUrl: repoUrlInputSchema.optional(),
        defaultBranch: z.string().min(1).max(256).optional(),
        branchNameTemplate: z
          .string()
          .trim()
          .max(BRANCH_NAME_TEMPLATE_MAX_LENGTH)
          .nullable()
          .transform((value) =>
            value === "" || value === DEFAULT_BRANCH_NAME_TEMPLATE ? null : value,
          )
          .superRefine((value, ctx) => {
            if (value === null) return;
            const message = validateBranchNameTemplate(value);
            if (message) ctx.addIssue({ code: "custom", message });
          })
          .optional(),
        // No `gitProvider`: it is derived from `repoUrl` below, exactly as
        // `probeProjectRepository` derives it at creation. Accepting one from
        // the client only allows it to contradict the URL.
        gitToken: sealedSecretInputSchema.optional(),
        // Which credential validates the repository; never stored.
        connection: connectionInputSchema.optional(),
        nudgeOnMergeConflict: z.boolean().optional(),
        autoResumeOnQuota: z.boolean().optional(),
        // Master switch for the project's memory system. OFF hides memory
        // MCP tools from every agent, drops memory-related prompt content,
        // and skips dreaming.
        memoryEnabled: z.boolean().optional(),
        // This input only writes the legacy column; search branching uses
        // `memory_settings.search_mode`.
        memoryEmbeddingSearch: z.boolean().optional(),
        // Shell command run in a retained worktree once its agent is done with
        // it. Blank normalises to null below — a cleared input means "off", not
        // "run an empty command".
        cleanupCommand: z.string().max(PROJECT_CLEANUP_COMMAND_MAX).nullable().optional(),
        // Max concurrent validation todos the validator agent may hold (validation refactor).
        validatorMaxTodos: validatorMaxTodosSchema.optional(),
        harnessSettings: harnessSettingsSchema.nullable().optional(),
        // Days to retain archived task data; explicit `null` disables retention cleanup.
        taskDataRetentionDays: z.number().int().min(1).max(3650).nullable().optional(),
        prePushHookTimeoutSeconds: z
          .number()
          .int()
          .min(PRE_PUSH_HOOK_TIMEOUT_MIN_SECONDS)
          .max(PRE_PUSH_HOOK_TIMEOUT_MAX_SECONDS)
          .optional(),
        // NULL uses DEFAULT_CONVERSATION_RETENTION_DAYS; behavior/UI land separately.
        conversationRetentionOverrideDays: z.number().int().min(1).max(3650).nullable().optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const existing = await getProjectForUser(ctx.db, ctx.session.user.id, input.id);
      const accountId = existing.accountId;
      const gitTouched =
        input.repoUrl !== undefined ||
        input.defaultBranch !== undefined ||
        input.gitToken !== undefined ||
        input.connection !== undefined;

      // A new repo URL can move the project between providers (github.com ↔ a
      // GitLab host), so re-derive rather than carrying the stored value over.
      let gitProvider = existing.gitProvider;
      if (input.repoUrl !== undefined) {
        try {
          gitProvider = inferGitProvider(input.repoUrl);
        } catch (e) {
          rethrowGitValidation(e as Error);
        }
      }
      // Null while a PAT was not re-validated, which is what keeps an unrelated
      // update (a rename, a flag) from clearing a good stored owner.
      let revalidatedOwner: GitTokenOwner | null = null;
      let coverageFence: CoverageFence | null = null;
      let forgeRepoId: string | null = null;
      let validatedRepoUrl: string | null = null;
      if (gitTouched) {
        // The repo columns are all-or-nothing. A repo-less project CAN be given
        // a repository through this mutation, but only by supplying every field
        // in one call: validating a half-set would either hit the provider with
        // a null URL or silently write an unusable half-configured project.
        // (The settings rows save one field each and stay disabled while a
        // project is repo-less; the surface that DOES attach is the grouped
        // form above them, `RepoAttachPanel` in
        // `components/project-settings-repository.tsx`, which sends the trio
        // in one call and confirms first because a repo change fences every
        // agent session on the project.)
        const repoUrl = input.repoUrl ?? existing.repoUrl;
        const defaultBranch = input.defaultBranch ?? existing.defaultBranch;
        if (!gitProvider || !repoUrl || !defaultBranch) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message:
              "This project has no repository configured — set repoUrl and defaultBranch together to attach one.",
          });
        }
        validatedRepoUrl = repoUrl;
        const crossOrigin =
          existing.repoUrl !== null && !sameGitTransportTokenOrigin(existing.repoUrl, repoUrl);
        if (input.gitToken)
          requireSecretBinding(input.gitToken.envelope, gitTransportTokenBinding(repoUrl));
        const actor = { userId: ctx.session.user.id };
        try {
          const selection = await selectValidationCredential(
            ctx.db,
            {
              accountId,
              projectId: existing.id,
              repoUrl,
              gitProvider,
              forgeRepoId: repoUrl === existing.repoUrl ? existing.forgeRepoId : null,
            },
            {
              connection: input.connection,
              newPat: input.gitToken?.envelope ?? null,
              storedPat: await storedPatFor(ctx.db, existing, repoUrl),
              actor,
            },
            (credential) =>
              validateProjectGitCredentials(
                { accountId, gitProvider, repoUrl, defaultBranch, actor, ...credential },
                ctx.db,
              ),
          );
          revalidatedOwner = selection.patResult;
          coverageFence = selection.automation.fence;
          forgeRepoId = selection.forgeRepoId;
        } catch (e) {
          if (
            e instanceof GitProviderError &&
            e.message === UNCOVERED_REPOSITORY_MESSAGE &&
            crossOrigin &&
            (await projectHasGitToken(ctx.db, existing.id))
          ) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: "Re-enter the repository token when changing its origin",
            });
          }
          rethrowGitValidation(e as Error);
        }
      }
      const patch: Partial<typeof projects.$inferInsert> = {};
      if (input.slug !== undefined) {
        patch.slug = input.slug;
      }
      if (input.description !== undefined) {
        patch.description = input.description.trim() || null;
      }
      if (input.repoUrl !== undefined) {
        patch.repoUrl = input.repoUrl;
        patch.gitProvider = gitProvider;
      }
      if (input.defaultBranch !== undefined) {
        patch.defaultBranch = input.defaultBranch;
      }
      if (input.branchNameTemplate !== undefined) {
        patch.branchNameTemplate = input.branchNameTemplate;
      }
      if (gitTouched) {
        patch.forgeRepoId = forgeRepoId;
        patch.forgeAutomationEpoch = crypto.randomUUID();
      }
      // Written whenever the credentials were re-validated above — which covers a
      // rotated token AND a repo/branch change, since either can mean the stored
      // owner is now for a different repository. Null overwrites a stale value
      // rather than leaving one that no longer describes the token.
      if (revalidatedOwner !== null) {
        patch.gitTokenLogin = revalidatedOwner.login;
        patch.gitTokenEmail = revalidatedOwner.email?.toLowerCase() ?? null;
      }
      if (input.nudgeOnMergeConflict !== undefined) {
        patch.nudgeOnMergeConflict = input.nudgeOnMergeConflict;
      }
      if (input.autoResumeOnQuota !== undefined) {
        patch.autoResumeOnQuota = input.autoResumeOnQuota;
      }
      if (input.memoryEnabled !== undefined) {
        patch.memoryEnabled = input.memoryEnabled;
      }
      if (input.memoryEmbeddingSearch !== undefined) {
        patch.memoryEmbeddingSearch = input.memoryEmbeddingSearch;
      }
      if (input.cleanupCommand !== undefined) {
        const trimmed = input.cleanupCommand?.trim() ?? "";
        patch.cleanupCommand = trimmed === "" ? null : trimmed;
      }
      if (input.validatorMaxTodos !== undefined) {
        patch.validatorMaxTodos = input.validatorMaxTodos;
      }
      if (input.harnessSettings !== undefined) {
        patch.harnessSettings = input.harnessSettings;
      }
      if (input.prePushHookTimeoutSeconds !== undefined) {
        patch.prePushHookTimeoutSeconds = input.prePushHookTimeoutSeconds;
      }
      if (input.taskDataRetentionDays !== undefined) {
        patch.taskDataRetentionDays = input.taskDataRetentionDays;
      }
      if (input.conversationRetentionOverrideDays !== undefined) {
        patch.conversationRetentionOverrideDays = input.conversationRetentionOverrideDays;
      }
      // Re-pointing at a DIFFERENT repository orphans the hook registered on
      // the old one: `webhookId` would keep naming a hook that lives elsewhere
      // and `webhookSecret` would keep accepting its deliveries. Clear both in
      // the same statement as the repo change, then unregister against the old
      // repo's client. A token-only rotation keeps any reconciled hook.
      const repointing = input.repoUrl !== undefined && input.repoUrl !== existing.repoUrl;
      // Fencing must follow the row write immediately and precede any network
      // round-trip: between the commit and the fence, `pushCoordinator` reads
      // the NEW repo URL/token while an un-fenced coordinator still holds a
      // worktree cloned from the OLD repo, which is how old-repo contents get
      // pushed into the new repository. A hanging `deleteWebhook` must not
      // widen that window, so the unregister happens after this runs.
      //
      // Only a change of repository identity fences: a different URL, or the
      // same URL now resolving to a different forge repository. The default
      // branch is live configuration every reader takes from the project row,
      // so a branch edit, an unchanged URL and a token rotation leave running
      // agents, their generations and their armed effects alone.
      const forgeRepoChanged =
        gitTouched &&
        existing.forgeRepoId !== null &&
        forgeRepoId !== null &&
        forgeRepoId !== existing.forgeRepoId;
      const fenceAgents = async () => {
        if (repointing || forgeRepoChanged) {
          await invalidateAgentExecutionTargets(ctx.db, { executionProjectId: input.id });
        }
      };
      if (repointing) {
        let outcome: Awaited<ReturnType<typeof repointProjectRepository>>;
        try {
          outcome = await repointProjectRepository(
            ctx.db,
            { ...existing, hasGitToken: await projectHasGitToken(ctx.db, existing.id) },
            patch,
            fenceAgents,
            input.gitToken,
            { userId: ctx.session.user.id },
            coverageFence,
          );
        } catch (e) {
          rethrowGitValidation(e as Error);
        }
        if (outcome === "gone") {
          throw new TRPCError({ code: "NOT_FOUND", message: "Project not found" });
        }
        if (outcome === "conflict") {
          throw new TRPCError({
            code: "CONFLICT",
            message:
              "The project's webhook changed while the repository was being updated — try again.",
          });
        }
      } else {
        await withHandoffHistoryRetry(() =>
          mutateProjectQuotaPolicy(
            ctx.db,
            input.id,
            input.autoResumeOnQuota,
            async (tx) => {
              if (gitTouched) {
                const [owner] = await tx
                  .select({ id: projects.id, repoUrl: projects.repoUrl })
                  .from(projects)
                  .where(and(eq(projects.id, input.id), eq(projects.accountId, accountId)))
                  // NO KEY UPDATE: a policy change already holds this mode and then
                  // a page of task rows, and FOR UPDATE would also wait on the
                  // KEY SHARE that task inserts and FK rechecks take.
                  .for("no key update")
                  .limit(1);
                if (!owner)
                  throw new TRPCError({ code: "NOT_FOUND", message: "Project not found" });
                // The credentials and forgeRepoId above belong to the repository
                // this save validated. A repoint that committed meanwhile owns
                // the row's identity, so this save must not write over it.
                if (owner.repoUrl !== validatedRepoUrl) {
                  throw new TRPCError({
                    code: "CONFLICT",
                    message:
                      "The project's repository changed while this save was checking it. Reload and try again.",
                  });
                }
                if (input.gitToken)
                  requireSecretBinding(
                    input.gitToken.envelope,
                    gitTransportTokenBinding(owner.repoUrl ?? ""),
                  );
              }
              if (Object.keys(patch).length > 0)
                await withHandoffProjectLabelWrite(
                  tx,
                  input.id,
                  patch.slug,
                  () =>
                    tx
                      .update(projects)
                      .set(patch)
                      .where(eq(projects.id, input.id))
                      .returning({ id: projects.id }),
                  (rows) => rows.length > 0,
                );
              if (input.gitToken)
                await putSealedSecret(tx, {
                  accountId,
                  scope: "project",
                  scopeId: input.id,
                  name: SECRET_NAMES.gitToken,
                  ...input.gitToken,
                });
              if (gitTouched) {
                await clearExternalFailureCauses(
                  tx,
                  { accountId, projectId: input.id },
                  "repository_saved",
                );
                await armProjectHookReconcile(tx, [input.id]);
                if (input.gitToken && !forgeRepoChanged)
                  await armProjectWebhookReconciles(tx, [input.id]);
              }
              await armProjectRetentionPolicyChange(tx, input.id, {
                taskData: input.taskDataRetentionDays !== undefined,
                conversation: input.conversationRetentionOverrideDays !== undefined,
              });
            },
            { beforeProjectLock: (tx) => assertCoverageFence(tx, coverageFence) },
          ),
        ).catch((e: Error) => rethrowGitValidation(e));
        await fenceAgents();
      }
      if (gitTouched)
        await refreshProjectBranchRules(ctx.db, input.id, { userId: ctx.session.user.id });
      await publishProjectListChanged(ctx.db, accountId);
      await publishProjectChanged(ctx.db, input.id);
      if (!repointing && (patch.slug !== undefined || patch.gitTokenEmail !== undefined))
        await publishNoticesToConnectedMembers(ctx.db, accountId);
      const rows = await ctx.db.select().from(projects).where(eq(projects.id, input.id)).limit(1);
      return rows[0] ? await mutationProjectView(ctx.db, input.id) : undefined;
    }),

  /** Delete a project in a specific org — used by /orgs/[slug] Projects tab. Admin or owner required. */
  deleteForAccount: projectDeletionProcedure(deleteOrAcceptHardDeletion),

  /** Preview the project's Slack binding teardown, including deletion continuations. */
  previewSlackTeardown: protectedProcedure
    .input(z.object({ accountId: z.string().min(1), id: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      const project = await getProjectForAccountDeletion(
        ctx.db,
        ctx.session.user.id,
        input.id,
        input.accountId,
      );
      return previewSlackProjectTeardown(ctx.db, project.id);
    }),

  getWebhookStatus: protectedProcedure
    .input(z.object({ id: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.id);
      const app = (await loadProjectHookMode(ctx.db, project.id))?.mode === "app";
      return {
        isSet: app || project.webhookSecret !== null,
        ...(project.gitProvider === "gitlab" && project.webhookSecret !== null
          ? {
              authentication: decryptAppSecret(
                { table: "projects", column: "webhook_secret_ciphertext", rowId: project.id },
                project.webhookSecret,
              ).startsWith("whsec_")
                ? ("signed" as const)
                : ("secret_token" as const),
            }
          : {}),
        source: app
          ? ("github_app" as const)
          : project.webhookSecret !== null
            ? ("project" as const)
            : null,
      };
    }),

  setupWebhook: protectedProcedure
    .input(z.object({ id: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.id);
      if ((await loadProjectHookMode(ctx.db, project.id))?.mode === "app")
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "The GitHub App delivers this project's events",
        });
      let outcome: WebhookSetupOutcome = "no_public_origin";
      try {
        const snapshot = { ...project, hasGitToken: await projectHasGitToken(ctx.db, project.id) };
        outcome = await withWebhookSetupFailure(ctx.db, snapshot, (options) =>
          setupProjectWebhook(ctx.db, snapshot, { userId: ctx.session.user.id }, options),
        );
      } catch (e) {
        // The repository was re-pointed while we were registering: the hook we
        // created on the old repo has already been deleted again, so there is
        // nothing to clean up — the user just has to retry against the repo
        // the project now tracks.
        if (e instanceof WebhookTargetChangedError) {
          throw new TRPCError({ code: "CONFLICT", message: e.message });
        }
        rethrowRepoRequired(e as Error);
      }
      if (outcome === "no_public_origin") {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "Public origin not configured (set UNC_PUBLIC_URL)",
        });
      }
      if (outcome === "bot_denied")
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: GITLAB_BOT_WEBHOOK_DENIED_MESSAGE,
        });
      return { status: "ok" as const };
    }),
});
