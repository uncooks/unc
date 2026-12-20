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
import { withRuntimeMutationRetry } from "@/server/trpc/runtime-mutation-retry";
import { seedManagerWorkflow } from "@/server/engine/manager-workflow";
import { createOnboardingManagerTasks } from "@/server/engine/manager-task-creation";
import { loadManagerHome } from "@/server/engine/manager-home";
import { settleOwnedHandoffReturns } from "@/server/engine/handoff-return";
import {
  type HardDeletionInput,
  type HardDeletionResult,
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
import { serverEnv } from "@/env/server";
import {
  defaultRepositoryConnections,
  projectRepositoryMetadata,
} from "@/server/git/project-repository-metadata";
import { repoUrlHost } from "@/server/git/gitlab-bot/coverage";

import { type ProjectConnectionView } from "@/lib/connection-label";
import { mutateProjectQuotaPolicy } from "@/server/engine/project-quota-policy";
import { armProjectRetentionPolicyChange } from "@/server/scheduler/due-work-producers";
import { withNotificationPublicationTransaction } from "@/server/notifications/notifications";
import crypto from "node:crypto";
import { inArray, and, asc, eq, max, or } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import type { AppDb } from "@/server/db/client";
import {
  accounts,
  artifacts,
  documentKinds,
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
import { RepoRequiredError } from "@/server/engine/repo";
import { GitProviderError, isTransientNetworkError } from "@/server/git/errors";
import { isTransientProviderError } from "@/server/external-failure/classify";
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

interface CreateProjectInAccountInput {
  slug: string;
  description?: string;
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
  };
}

export async function loadBrowserProject(tx: SetupTx, id: string) {
  const [row] = await tx
    .select({
      project: browserProjectColumns(),
      accountSlug: accounts.slug,
    })
    .from(projects)
    .innerJoin(accounts, eq(accounts.id, projects.accountId))
    .where(eq(projects.id, id));
  if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "Project not found" });
  const [view] = await withConnections(tx, [
    { ...row, id: row.project.id, accountId: row.project.accountId },
  ]);
  if (!view) throw new TRPCError({ code: "NOT_FOUND", message: "Project not found" });
  return {
    ...row.project,
    ...view.summary,
    accountSlug: row.accountSlug,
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
  input: CreateProjectInAccountInput,
  setup: {
    hasRepository: boolean;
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
) {
  const id = await setupAccountProject(db, accountId, input, {
    hasRepository: false,
    lock: async (tx) => {
      await lockAccountNotDeleting(tx, accountId);
    },
    attach: () => Promise.resolve(),
  });
  await publishProjectListChanged(db, accountId);
  await publishNoticesToConnectedMembers(db, accountId);
  return mutationProjectView(db, id);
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

/** Read authorized defaults and their connections in the same snapshot. */
async function withConnections<T extends { id: string; accountId: string }>(
  tx: SetupTx,
  rows: T[],
) {
  const metadata = await projectRepositoryMetadata(
    tx,
    rows.map((row) => row.id),
    { includeDeleting: true },
  );
  const defaults = await defaultRepositoryConnections(tx, metadata);
  return rows.map((row) => {
    const repo = metadata.get(row.id);
    if (!repo || repo.accountId !== row.accountId)
      throw new TRPCError({ code: "NOT_FOUND", message: "Project not found" });
    const view = defaults.get(row.id);
    let connection: ProjectConnectionView | null = null;
    if (view) {
      const { kind, integrationId, label, ready, problems, warnings } = view;
      connection = { kind, integrationId, label, ready, problems, warnings };
    }
    return { row, summary: repo.summary, connection };
  });
}

import { setProjectWakeBots } from "@/server/integrations/wake-bot-settings";

export function projectDeletionProcedure(
  remove: (db: AppDb, input: HardDeletionInput) => Promise<HardDeletionResult>,
) {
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
  list: protectedProcedure.query(({ ctx }) =>
    ctx.db.transaction(
      async (tx) => {
        const userId = ctx.session.user.id;
        const rows = await tx
          .select({
            id: projects.id,
            slug: projects.slug,
            accountId: projects.accountId,
            accountSlug: accounts.slug,
            accountPosition: members.position,
            description: projects.description,
            managerRoleId: projects.managerRoleId,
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
        return (await withConnections(tx, rows)).map(({ row, summary, connection }) => ({
          ...row,
          ...summary,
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
              id: projects.id,
              accountId: projects.accountId,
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
      if (target.kind !== "remote") return { files: [] };
      try {
        const provider = await createRemoteProvider(ctx.db, target.owner);
        const result = await withRuntimeMutationRetry(() =>
          provider.listFiles({ ref: target.identity.baseBranch }),
        );
        return { ...result, ...target.identity };
      } catch (e) {
        rethrowListFilesError(e as Error, target.repoUrl);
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
      if (target.kind !== "remote") throw new TaskRepositoryUnavailable();
      if (input.scope) {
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
      const { baseBranch } = target.identity;
      try {
        const provider = await createRemoteProvider(ctx.db, target.owner);
        const rules = await withRuntimeMutationRetry(() => provider.branchRules(baseBranch)).catch(
          () => null,
        );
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
    }),

  update: protectedProcedure
    .input(
      z.strictObject({
        id: z.string().min(1),
        slug: projectSlugFieldSchema().optional(),
        description: z.string().max(PROJECT_DESCRIPTION_MAX).optional(),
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
      const patch: Partial<typeof projects.$inferInsert> = {};
      if (input.slug !== undefined) {
        patch.slug = input.slug;
      }
      if (input.description !== undefined) {
        patch.description = input.description.trim() || null;
      }
      if (input.branchNameTemplate !== undefined) {
        patch.branchNameTemplate = input.branchNameTemplate;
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
      await withHandoffHistoryRetry(() =>
        mutateProjectQuotaPolicy(ctx.db, input.id, input.autoResumeOnQuota, async (tx) => {
          if (Object.keys(patch).length > 0)
            await withHandoffProjectLabelWrite(
              tx,
              input.id,
              patch.slug,
              () =>
                tx.update(projects).set(patch).where(eq(projects.id, input.id)).returning({
                  id: projects.id,
                }),
              (rows) => rows.length > 0,
            );
          await armProjectRetentionPolicyChange(tx, input.id, {
            taskData: input.taskDataRetentionDays !== undefined,
            conversation: input.conversationRetentionOverrideDays !== undefined,
          });
        }),
      );
      await publishProjectListChanged(ctx.db, accountId);
      await publishProjectChanged(ctx.db, input.id);
      if (patch.slug !== undefined) await publishNoticesToConnectedMembers(ctx.db, accountId);
      return mutationProjectView(ctx.db, input.id);
    }),

  /** Delete a project in a specific org — used by /orgs/[slug] Projects tab. Admin or owner required. */
  deleteForAccount: projectDeletionProcedure(async (db, input): Promise<HardDeletionResult> => {
    const { getRepositoryRoot } = await import("../repository-root");
    return getRepositoryRoot(db).automation.deletion.remove(input);
  }),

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
});
