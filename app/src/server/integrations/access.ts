import { visibleIntegrationProvider } from "@/server/integrations/visible-provider";
import {
  prelockCollabParentAcceptance,
  authorizeCollabParentPublication,
} from "@/server/engine/results/collab-parent-authority";
import type { CollabParentAcceptance } from "@/server/engine/results/parent-acceptance-schema";
import { lockGoalDocumentPublicationEffect } from "@/server/engine/results/goal-document-publication";
import {
  readNormalWorkProjectOwner,
  recordNormalWorkProviderParticipant,
  withNormalWorkProviderPrefix,
} from "@/server/db/normal-work-authority";
import { and, eq, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { lockProjectRow } from "@/server/engine/project-row-lock";
import {
  accountIntegrationProjects,
  accountIntegrations,
  agents,
  members,
  projectIntegrations,
  projects,
  taskStates,
  tasks,
  type IntegrationProvider,
} from "@/server/db/schema";
import {
  lockCheckedSlackBindingSettingsProjection,
  lockVerifiedSlackStorageProjection,
  selectProviderIntegrationStorage,
  verifiedProviderHealthPredicate,
} from "@/server/integrations/slack/storage-projection";
import {
  lockRepositorySatisfiedResultDocumentEffect,
  type ResultDocumentEffectAuthorityRef,
} from "@/server/engine/results/repository-merge-satisfaction";

type BindingRow = typeof projectIntegrations.$inferSelect;
type IntegrationRow = typeof accountIntegrations.$inferSelect;
type ProjectRow = typeof projects.$inferSelect;
type SlackBindingSettingsProjection = NonNullable<
  Awaited<ReturnType<typeof lockCheckedSlackBindingSettingsProjection>>
>;
type Tx = Parameters<Parameters<AppDb["transaction"]>[0]>[0];
export type IntegrationTx = Tx;

export type ProviderIntegrationContext = Pick<
  IntegrationRow,
  | "id"
  | "accountId"
  | "provider"
  | "accessMode"
  | "displayName"
  | "disabledAt"
  | "disabledReason"
  | "lifecycleRevision"
  | "accessRevision"
  | "teardownPendingAt"
  | "teardownNextAttemptAt"
  | "teardownLastAttemptAt"
  | "healthCheckedAt"
  | "healthError"
  | "createdBy"
  | "alias"
  | "url"
  | "mcpTransport"
  | "mcpStdioCommand"
  | "mcpStdioPackage"
  | "mcpStdioArgs"
  | "authType"
  | "createdAt"
  | "updatedAt"
> & {
  externalWorkspaceId: string | null;
  externalWorkspaceName: string | null;
  botUserId: string | null;
  appId: string | null;
  selfServeClaimEnabled: boolean | null;
  defaultProjectId: string | null;
  rateLimitedAt: Date | null;
  rateLimitedMinute: number | null;
  lastInboundEventAt: Date | null;
  lastInboundEventType: string | null;
  lastInboundEventChannelId: string | null;
};

export interface ProviderBindingContext {
  integration: ProviderIntegrationContext;
  binding: BindingRow & {
    taskNotificationsEnabled: boolean | null;
    rosterScanState: SlackBindingSettingsProjection["rosterScanState"] | null;
    rosterScanStartedAt: Date | null;
    rosterScanCompletedAt: Date | null;
    rosterScanError: string | null;
    rosterScanTruncated: boolean | null;
    rosterWarningsOverflow: number | null;
    rosterWarnings: SlackBindingSettingsProjection["rosterWarnings"] | null;
  };
  project: ProjectRow;
  actorUserId?: string;
  actorAgentId?: number;
  actorTaskId?: string;
  actorTaskCycle?: number;
  actorExecutionGeneration?: number;
}

export interface LockedProviderBindingTarget {
  accountIntegrationId: string;
  bindingId: string;
  projectId: string;
  provider: IntegrationProvider;
  lifecycleRevision: number;
  accessRevision: number;
  bindingRevision: number;
  actorUserId: string;
}

export type LockedProviderSystemBindingTarget = Omit<LockedProviderBindingTarget, "actorUserId">;

export interface LockedProviderAgentBindingTarget extends LockedProviderSystemBindingTarget {
  actorAgentId: number;
  taskId: string;
  taskProjectId?: string;
  taskCycle: number;
  executionGeneration: number;
}

export type ProviderBindingAuthorityActor =
  | { kind: "system" }
  | { kind: "user"; userId: string }
  | {
      kind: "agent";
      agentId: number;
      taskId: string;
      taskProjectId?: string;
      taskCycle: number;
      executionGeneration: number;
      resultDocumentEffect?: ResultDocumentEffectAuthorityRef;
      parentAcceptance?: CollabParentAcceptance;
    };

/** Lock installation, binding, project, and grant fences for provider work. */
export async function lockProviderSystemBindingContext(
  tx: Tx,
  args: LockedProviderSystemBindingTarget,
  options: Readonly<{ skipLocked?: boolean; aggregateLock?: "update" | "no key update" }> = {},
): Promise<ProviderBindingContext | null> {
  return withNormalWorkProviderPrefix(tx, () =>
    lockProviderSystemBindingContextPrefix(tx, args, options),
  );
}

async function lockProviderSystemBindingContextPrefix(
  tx: Tx,
  args: LockedProviderSystemBindingTarget,
  options: Readonly<{ skipLocked?: boolean; aggregateLock?: "update" | "no key update" }>,
): Promise<ProviderBindingContext | null> {
  recordNormalWorkProviderParticipant(
    tx,
    JSON.stringify(["provider_binding", args.provider, args.accountIntegrationId, args.bindingId]),
  );
  const [selectedIntegration] = await selectProviderIntegrationStorage(tx)
    .where(
      and(
        eq(accountIntegrations.id, args.accountIntegrationId),
        eq(accountIntegrations.provider, args.provider),
        eq(accountIntegrations.lifecycleRevision, args.lifecycleRevision),
        eq(accountIntegrations.accessRevision, args.accessRevision),
        isNull(accountIntegrations.disabledAt),
        visibleIntegrationProvider(),
        ne(accountIntegrations.provider, "gitlab_instance"),
        verifiedProviderHealthPredicate(),
      ),
    )
    .limit(1)
    .for(
      options.aggregateLock ?? "update",
      options.skipLocked
        ? { of: accountIntegrations, skipLocked: true }
        : { of: accountIntegrations },
    );
  if (!selectedIntegration) return null;
  let integration = selectedIntegration;
  if (integration.provider === "slack") {
    const storage = await lockVerifiedSlackStorageProjection(
      tx,
      integration.id,
      options.skipLocked ?? false,
    );
    if (!storage) return null;
    integration = { ...integration, ...storage };
  }

  const [binding] = await tx
    .select()
    .from(projectIntegrations)
    .where(
      and(
        eq(projectIntegrations.id, args.bindingId),
        eq(projectIntegrations.accountId, integration.accountId),
        eq(projectIntegrations.accountIntegrationId, integration.id),
        eq(projectIntegrations.projectId, args.projectId),
        eq(projectIntegrations.bindingRevision, args.bindingRevision),
        isNull(projectIntegrations.disabledAt),
      ),
    )
    .limit(1)
    .for(options.aggregateLock ?? "update", options.skipLocked ? { skipLocked: true } : undefined);
  if (!binding) return null;
  let bindingStorage: ProviderBindingContext["binding"] = {
    ...binding,
    taskNotificationsEnabled: null,
    rosterScanState: null,
    rosterScanStartedAt: null,
    rosterScanCompletedAt: null,
    rosterScanError: null,
    rosterScanTruncated: null,
    rosterWarningsOverflow: null,
    rosterWarnings: null,
  };
  if (integration.provider === "slack") {
    const settings = await lockCheckedSlackBindingSettingsProjection(tx, {
      bindingId: binding.id,
      projectId: binding.projectId,
      skipLocked: options.skipLocked ?? false,
    });
    if (!settings) return null;
    bindingStorage = { ...binding, ...settings };
  }

  const [project] = await readNormalWorkProjectOwner(tx, binding.projectId, async (lock) => {
    const query = tx
      .select()
      .from(projects)
      .where(and(eq(projects.id, binding.projectId), eq(projects.accountId, integration.accountId)))
      .limit(1);
    return lock ? query.for("share", options.skipLocked ? { skipLocked: true } : undefined) : query;
  });
  if (!project) return null;

  if (integration.accessMode === "selected_projects") {
    const [grant] = await tx
      .select({ projectId: accountIntegrationProjects.projectId })
      .from(accountIntegrationProjects)
      .where(
        and(
          eq(accountIntegrationProjects.accountId, integration.accountId),
          eq(accountIntegrationProjects.accountIntegrationId, integration.id),
          eq(accountIntegrationProjects.projectId, project.id),
        ),
      )
      .limit(1);
    if (!grant) return null;
  }

  return { integration, binding: bindingStorage, project };
}

/** Add current account-member authority to the system binding fence. */
export async function lockProviderBindingContext(
  tx: Tx,
  args: LockedProviderBindingTarget,
  options: Readonly<{ skipLocked?: boolean }> = {},
): Promise<ProviderBindingContext | null> {
  const context = await lockProviderSystemBindingContext(tx, args, options);
  if (!context) return null;
  const [member] = await tx
    .select({ userId: members.userId })
    .from(members)
    .where(
      and(
        eq(members.organizationId, context.integration.accountId),
        eq(members.userId, args.actorUserId),
      ),
    )
    .limit(1);
  return member ? { ...context, actorUserId: args.actorUserId } : null;
}

/**
 * Lock the actor task's project when it is not the binding project, before
 * the task row. Quota policy holds a project and then waits on its task rows.
 */
async function lockActorTaskProject(
  tx: Tx,
  args: LockedProviderAgentBindingTarget,
  context: ProviderBindingContext,
  options: Readonly<{ skipLocked?: boolean }>,
): Promise<boolean> {
  const projectId = args.taskProjectId ?? context.project.id;
  if (projectId === context.project.id) return true;
  const project = await lockProjectRow(tx, projectId, "share", options);
  return project?.accountId === context.project.accountId;
}

/**
 * SHARE the actor's task row on its own, before the agent/state join. One
 * `FOR SHARE OF agents, tasks, task_states` statement locks the agent row first,
 * so a writer that holds the task and then updates the agent deadlocks with it.
 */
async function lockActorTaskRow(
  tx: Tx,
  taskId: string,
  options: Readonly<{ skipLocked?: boolean }>,
): Promise<boolean> {
  const [task] = await tx
    .select({ id: tasks.id })
    .from(tasks)
    .where(eq(tasks.id, taskId))
    .limit(1)
    .for("share", options.skipLocked ? { skipLocked: true } : undefined);
  return task !== undefined;
}

/** Add exact live task, cycle, owner, and execution-generation authority. */
export async function lockProviderAgentBindingContext(
  tx: Tx,
  args: LockedProviderAgentBindingTarget,
  options: Readonly<{ skipLocked?: boolean; beforeActorTaskLock?: (tx: Tx) => Promise<void> }> = {},
): Promise<ProviderBindingContext | null> {
  const context = await lockProviderSystemBindingContext(tx, args, options);
  if (!context) return null;
  if (!(await lockActorTaskProject(tx, args, context, options))) return null;
  await options.beforeActorTaskLock?.(tx);
  if (!(await lockActorTaskRow(tx, args.taskId, options))) return null;
  const [owner] = await tx
    .select({ id: agents.id, projectId: tasks.projectId, accountId: projects.accountId })
    .from(agents)
    .innerJoin(tasks, eq(tasks.id, agents.taskId))
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .innerJoin(taskStates, eq(taskStates.taskId, tasks.id))
    .where(
      and(
        eq(agents.id, args.actorAgentId),
        eq(agents.taskId, args.taskId),
        eq(agents.executionGeneration, args.executionGeneration),
        eq(tasks.projectId, args.taskProjectId ?? context.project.id),
        eq(taskStates.cycle, args.taskCycle),
        isNull(taskStates.finishedAt),
      ),
    )
    .limit(1)
    // The task's project is held already: the binding project, or the
    // separate lock above. Joined here it would lock after the task.
    .for(
      "share",
      options.skipLocked
        ? { of: [agents, tasks, taskStates], skipLocked: true }
        : { of: [agents, tasks, taskStates] },
    );
  return owner && owner.accountId === context.project.accountId
    ? {
        ...context,
        actorAgentId: args.actorAgentId,
        actorTaskId: args.taskId,
        actorTaskCycle: args.taskCycle,
        actorExecutionGeneration: args.executionGeneration,
      }
    : null;
}

/**
 * Keep the normal agent fence for live tasks. A terminal task needs the exact
 * leased Result document effect and merge witness frozen into that effect.
 */
async function lockProviderAgentBindingContextForResultDocumentEffect(
  tx: Tx,
  args: LockedProviderAgentBindingTarget,
  effect: ResultDocumentEffectAuthorityRef,
  options: Readonly<{ skipLocked?: boolean; beforeActorTaskLock?: (tx: Tx) => Promise<void> }> = {},
): Promise<ProviderBindingContext | null> {
  const context = await lockProviderSystemBindingContext(tx, args, options);
  if (!context) return null;
  if (!(await lockActorTaskProject(tx, args, context, options))) return null;
  await options.beforeActorTaskLock?.(tx);
  if (!(await lockActorTaskRow(tx, args.taskId, options))) return null;
  const [owner] = await tx
    .select({ id: agents.id, projectId: tasks.projectId, accountId: projects.accountId })
    .from(agents)
    .innerJoin(tasks, eq(tasks.id, agents.taskId))
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .innerJoin(taskStates, eq(taskStates.taskId, tasks.id))
    .where(
      and(
        eq(agents.id, args.actorAgentId),
        eq(agents.taskId, args.taskId),
        eq(agents.executionGeneration, args.executionGeneration),
        eq(tasks.projectId, args.taskProjectId ?? context.project.id),
        eq(taskStates.cycle, args.taskCycle),
        effect.goalDocumentHeadId ? undefined : isNotNull(taskStates.finishedAt),
      ),
    )
    .limit(1)
    // The task's project is held already: the binding project, or the
    // separate lock above. Joined here it would lock after the task.
    .for(
      "share",
      options.skipLocked
        ? { of: [agents, tasks, taskStates], skipLocked: true }
        : { of: [agents, tasks, taskStates] },
    );
  // Goal publication reaches Slack routing; resolve it only when executing the effect.
  if (
    !owner ||
    owner.accountId !== context.project.accountId ||
    effect.projectId !== (args.taskProjectId ?? context.project.id) ||
    effect.taskId !== args.taskId ||
    !(effect.goalDocumentHeadId
      ? await lockGoalDocumentPublicationEffect(tx, effect, args.taskCycle, args.actorAgentId)
      : await lockRepositorySatisfiedResultDocumentEffect(
          tx,
          effect,
          args.taskCycle,
          args.actorAgentId,
        ))
  ) {
    return null;
  }
  return {
    ...context,
    actorAgentId: args.actorAgentId,
    actorTaskId: args.taskId,
    actorTaskCycle: args.taskCycle,
    actorExecutionGeneration: args.executionGeneration,
  };
}

/**
 * Apply exact actor authority after the provider prefix. Multi-task writers can
 * acquire their complete task union before the actor's task/state/agent SHARE,
 * avoiding a late task-lock upgrade or a foreign-task lock after the agent.
 */
export async function lockProviderActorBindingContext(
  tx: Tx,
  target: LockedProviderSystemBindingTarget,
  actor: ProviderBindingAuthorityActor,
  options: Readonly<{ skipLocked?: boolean; beforeActorTaskLock?: (tx: Tx) => Promise<void> }> = {},
): Promise<ProviderBindingContext | null> {
  if (actor.kind === "system") {
    const context = await lockProviderSystemBindingContext(tx, target, options);
    if (context) await options.beforeActorTaskLock?.(tx);
    return context;
  }
  if (actor.kind === "user") {
    const context = await lockProviderBindingContext(
      tx,
      { ...target, actorUserId: actor.userId },
      options,
    );
    if (context) await options.beforeActorTaskLock?.(tx);
    return context;
  }
  if (actor.parentAcceptance) {
    await prelockCollabParentAcceptance(tx, actor.taskId, actor.parentAcceptance);
    const beforeActorTaskLock = options.beforeActorTaskLock;
    const authority = actor.parentAcceptance;
    options = {
      ...options,
      beforeActorTaskLock: async (ownerTx) => {
        await authorizeCollabParentPublication(ownerTx, actor.taskId, authority);
        await beforeActorTaskLock?.(ownerTx);
      },
    };
  }
  const agentTarget = {
    ...target,
    actorAgentId: actor.agentId,
    taskId: actor.taskId,
    ...(actor.taskProjectId === undefined ? {} : { taskProjectId: actor.taskProjectId }),
    taskCycle: actor.taskCycle,
    executionGeneration: actor.executionGeneration,
  };
  return actor.resultDocumentEffect
    ? lockProviderAgentBindingContextForResultDocumentEffect(
        tx,
        agentTarget,
        actor.resultDocumentEffect,
        options,
      )
    : lockProviderAgentBindingContext(tx, agentTarget, options);
}

interface AccessibleIntegrationTarget {
  accountIntegrationId: string;
  projectId: string;
  provider: IntegrationProvider;
}

interface AccessibleIntegrationListTarget {
  projectId: string;
  provider?: IntegrationProvider;
}

function accessPredicate() {
  return or(
    eq(accountIntegrations.accessMode, "all_projects"),
    and(
      eq(accountIntegrations.accessMode, "selected_projects"),
      isNotNull(accountIntegrationProjects.projectId),
    ),
  );
}

/** Resolve one enabled integration through its project, account, provider and access fences. */
export async function resolveAccessibleIntegration(
  db: AppDb | Tx,
  args: AccessibleIntegrationTarget,
): Promise<ProviderIntegrationContext | null> {
  const [row] = await selectProviderIntegrationStorage(db)
    .innerJoin(projects, eq(projects.id, args.projectId))
    .leftJoin(
      accountIntegrationProjects,
      and(
        eq(accountIntegrationProjects.accountId, accountIntegrations.accountId),
        eq(accountIntegrationProjects.accountIntegrationId, accountIntegrations.id),
        eq(accountIntegrationProjects.projectId, projects.id),
      ),
    )
    .where(
      and(
        eq(accountIntegrations.id, args.accountIntegrationId),
        eq(accountIntegrations.accountId, projects.accountId),
        eq(accountIntegrations.provider, args.provider),
        isNull(accountIntegrations.disabledAt),
        visibleIntegrationProvider(),
        ne(accountIntegrations.provider, "gitlab_instance"),
        verifiedProviderHealthPredicate(),
        accessPredicate(),
        sql`NOT EXISTS (SELECT 1 FROM integration_oauth_tokens oauth
          WHERE oauth.account_integration_id = "account_integrations"."id"
            AND oauth.needs_reauth_at IS NOT NULL
            AND "account_integrations"."auth_type" = 'oauth')`,
      ),
    )
    .limit(1);
  return row ?? null;
}

/** List enabled integrations visible to one project under the same tenant fence. */
export async function listAccessibleIntegrations(
  db: AppDb,
  args: AccessibleIntegrationListTarget,
): Promise<ProviderIntegrationContext[]> {
  const providerPredicate = args.provider
    ? eq(accountIntegrations.provider, args.provider)
    : undefined;
  const rows = await selectProviderIntegrationStorage(db)
    .innerJoin(projects, eq(projects.id, args.projectId))
    .leftJoin(
      accountIntegrationProjects,
      and(
        eq(accountIntegrationProjects.accountId, accountIntegrations.accountId),
        eq(accountIntegrationProjects.accountIntegrationId, accountIntegrations.id),
        eq(accountIntegrationProjects.projectId, projects.id),
      ),
    )
    .where(
      and(
        eq(accountIntegrations.accountId, projects.accountId),
        isNull(accountIntegrations.disabledAt),
        visibleIntegrationProvider(),
        ne(accountIntegrations.provider, "gitlab_instance"),
        verifiedProviderHealthPredicate(),
        providerPredicate,
        accessPredicate(),
        sql`NOT EXISTS (SELECT 1 FROM integration_oauth_tokens oauth
          WHERE oauth.account_integration_id = "account_integrations"."id"
            AND oauth.needs_reauth_at IS NOT NULL
            AND "account_integrations"."auth_type" = 'oauth')`,
      ),
    );
  return rows;
}
