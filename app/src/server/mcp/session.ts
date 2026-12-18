import { contentParentTaskIdOf } from "@/server/engine/content-parent";
import { descendantContentRoutesToParent } from "@/server/engine/child-routing";
import { hasManagerAuthority } from "@/lib/manager-authority";
import type { McpPresentationMode } from "./render/types";
import { projectAccessSql } from "@/server/db/normal-work-authority";
import {
  memoryVisibleOwnerTaskIds,
  validatorMemoryScope,
} from "@/server/engine/memory/stage-context";
import { runInBackground } from "@/server/engine/background";
import { and, eq, isNull } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import {
  agents,
  members,
  projects,
  roles,
  tasks,
  userApiTokens,
  type AgentState,
  type TaskDeliveryCode,
  type TaskKind,
  type TaskOrigin,
  type ValidationEffort,
} from "@/server/db/schema";
import { toMcpTaskState, type McpTaskState } from "@/lib/task-state/external";
import { agentScopeProjectId } from "@/server/engine/agent-scope";
import { resolveTaskState } from "@/server/task-state/resolve";
import {
  listMemoryEnabledLinkedProjects,
  resolveMemoryReadProject,
} from "@/server/engine/memory/read-scope";
import { formatProjectWire, parseAgentWire, resolveAgentByWire } from "@/server/ids/wire";
import { formatTaskRef } from "@/lib/unc-ref";
import { formatTaskSessionClaim, parseTaskSessionClaim } from "@/server/mcp/session-claim";
import { hashPat } from "@/server/mcp/pat";
import { soloTaskSql } from "@/server/engine/solo-task";
import type { McpInvocationScope } from "@/server/mcp/command-id";
import type { McpJwtPayload, McpJwtRole } from "@/server/mcp/auth";
import { isSlackTask } from "@/server/integrations/slack/task-identity";
import { isTerminalMemoryRepairOnly } from "@/server/engine/memory/terminal-repair-owner";
import { resolveTaskUncoverMode, type UncoverMode } from "@/server/uncover/mode";

export interface ResolvedMcpSession {
  /** Per-request output mode; omitted in direct engine fixtures means agent text. */
  presentation?: McpPresentationMode;
  /** Effective stage owners, own task first; absent on direct/fixture sessions. */
  memoryStageOwnerTaskIds?: string[];
  /** Validator memory audience (see `validatorMemoryScope`); absent for other roles and fixtures. */
  memoryVisibilityMask?: number;
  agentId: number;
  roleId: string;
  managerRoleId?: string | null;
  agentWire: string;
  taskId: string;
  taskNumber: number;
  taskWire: string;
  projectId: string;
  projectSlug: string;
  projectWire: string;
  /** Account (organisation) that owns the project. Used for runtime lookups. */
  accountId: string;
  /** PAT user or runtime task creator; project membership and links authorize task reads. */
  userId?: string;
  /** Uncover authorization mode for the authenticated runtime request. */
  uncoverMode?: UncoverMode;
  role: McpJwtRole;
  /** True when this agent's role has `isValidator` set — used to route memory
   *  visibility/search to the dedicated validator audience. */
  isValidator: boolean;
  agentState: AgentState;
  /** Runtime selected when this bearer generation was authenticated. */
  agentRuntimeId: string | null;
  /** Exact runtime incarnation authorized by this bearer. */
  executionGeneration: number;
  taskKind: TaskKind;
  taskOrigin: TaskOrigin;
  /**
   * Whether repository delivery is required. This gates repository and
   * document tools independently of the task's consumer kind.
   */
  taskDeliveryCode: TaskDeliveryCode;
  taskState: McpTaskState;
  requirePlanApproval: boolean;
  /**
   * Validation effort dial (`tasks.validationEffort`) — the replacement for the
   * legacy auto-validate boolean. Any value other than `'off'` means validation
   * is enabled: it forces plan/result validation and holds the task in
   * `planning` (so execution tools are plan-gated) even when
   * `requirePlanApproval` is false.
   */
  validationEffort: ValidationEffort;
  workflowId: string | null;
  /**
   * True when the task has no non-validator colleague in any state.
   * Memory audience metadata only; delegation tools are always registered.
   */
  solo: boolean;
  /** Whether this session was created via the runtime JWT path or a client-MCP PAT. */
  source: "runtime" | "client_mcp";
  /**
   * True when this session is the goalie — the coordinator of a `kind='goal'`
   * task. Derived from the already-loaded task row + role, never from a JWT
   * claim (there is no separate `goalie` role). Consumed by goal-specific
   * prompt selection and (B2+) goal-scoped tool gating.
   */
  isGoalie: boolean;
  /** Parent tool capability; direct fixtures may omit it (goalie retains its goal capability). */
  childParent?: "goal" | "collab" | null;
  /**
   * Host goal-tool context. Set to a goal/collab task's own id, inherited from
   * `task.goalTaskId` for goal children, and null for regular/manager/PAT
   * sessions. Memory visibility resolves task heads independently.
   */
  scopeTaskId: string | null;
  /** Validated read-only memory/context project. Writes always use projectId. */
  scopeProjectId: string | null;
  /** Owning goal used only for child-to-goalie question routing. */
  goalEscalationTaskId: string | null;
  /** Direct content parent; goal integration remains a separate capability. */
  contentParentTaskId?: string | null;
  /** Slack channel provenance selects the hybrid document tool set. */
  isSlackTask?: boolean;
  /**
   * A coordinator whose task only awaits its terminal memory repair. Hides
   * `submit_result`; absent on direct fixtures, where it means false.
   */
  terminalMemoryRepairOnly?: boolean;
  /**
   * The host project's own `memoryEnabled` toggle. Gates memory writes
   * directly (every write handler denies when this is false, regardless of
   * tool visibility) and the dreaming flows. Tool registration visibility in
   * `register-tools.ts` uses `memoryEnabled || memoryLinkedProjectAvailable`,
   * not this alone.
   */
  memoryEnabled: boolean;
  /**
   * True when the host project has ≥1 directed `project_links` edge to a
   * target whose own `memoryEnabled` is true — i.e. memory tools remain
   * useful (read-only, for that target) even with the host's own toggle off.
   * See `read-scope.ts`'s `listMemoryEnabledLinkedProjects`. Only computed
   * when `memoryEnabled` is false — its sole consumer ORs the two together,
   * so when `memoryEnabled` is already true this is forced `false` rather
   * than queried, skipping the join on the common on-state hot path.
   */
  memoryLinkedProjectAvailable: boolean;
  /**
   * What makes this request's MCP tool invocations distinguishable from another
   * connection's or another spawn's. `resolveMcpSession`/`resolvePatSession`
   * fill the credential half; `authenticateMcpSession` fills the session-id half
   * from the request header. See `command-id.ts` for why neither half is read
   * from the agent row.
   */
  invocationScope: McpInvocationScope;
}

const sessionProject = {
  id: projects.id,
  accountId: projects.accountId,
  slug: projects.slug,
  managerRoleId: projects.managerRoleId,
  memoryEnabled: projects.memoryEnabled,
};

export async function resolveMcpSession(
  db: AppDb,
  claims: McpJwtPayload,
): Promise<ResolvedMcpSession> {
  return db.transaction((tx) =>
    // eslint-disable-next-line @typescript-eslint/no-restricted-types -- DB-only session hydration accepts the transaction query surface.
    resolveMcpSessionSnapshot(tx as unknown as AppDb, claims),
  );
}

async function resolveMcpSessionSnapshot(
  db: AppDb,
  claims: McpJwtPayload,
): Promise<ResolvedMcpSession> {
  const wireName = parseAgentWire(claims.sub);
  if (wireName === null) {
    throw new McpSessionError("invalid_agent_claim");
  }

  // task.number is per-project, so we must scope the lookup by projectId.
  const taskNumber = parseTaskSessionClaim(claims.task);
  if (taskNumber === null) {
    throw new McpSessionError("invalid_task_claim");
  }

  const taskRows = await db
    .select({
      task: tasks,
      project: sessionProject,
      solo: soloTaskSql(tasks.id),
    })
    .from(tasks)
    .innerJoin(projects, eq(tasks.projectId, projects.id))
    .where(
      and(
        eq(tasks.number, taskNumber),
        eq(tasks.projectId, claims.projectId),
        projectAccessSql(tasks.projectId),
      ),
    )
    .limit(1);
  const row = taskRows[0];
  if (!row) {
    throw new McpSessionError("task_not_found");
  }
  const { task } = row;

  const agentId = await resolveAgentByWire(db, task.id, wireName);
  if (agentId === null) {
    throw new McpSessionError("agent_not_found");
  }

  const agentRows = await db.select().from(agents).where(eq(agents.id, agentId)).limit(1);
  const agent = agentRows[0];
  if (!agent) {
    throw new McpSessionError("agent_not_found");
  }

  const expectedTaskClaim = formatTaskSessionClaim(task.number);

  if (claims.task !== expectedTaskClaim) {
    throw new McpSessionError("task_mismatch");
  }
  if (agent.wireName !== claims.sub) {
    throw new McpSessionError("agent_mismatch");
  }

  return hydrateRuntimeMcpSession(db, row, agent, claims);
}

/** Resolve a verified runtime capability's stable IDs without constructing a session claim. */
export async function resolveMcpSessionForRuntimeExecution(
  db: AppDb,
  identity: {
    taskId: string;
    projectId: string;
    agentId: number;
    runtimeId: string;
    executionGeneration: number;
    spawnIncarnationId: string;
  },
): Promise<ResolvedMcpSession> {
  return db.transaction(async (tx) => {
    const [row] = await tx
      .select({ task: tasks, project: sessionProject, agent: agents, solo: soloTaskSql(tasks.id) })
      .from(tasks)
      .innerJoin(projects, eq(tasks.projectId, projects.id))
      .innerJoin(agents, eq(agents.taskId, tasks.id))
      .where(
        and(
          eq(tasks.id, identity.taskId),
          eq(tasks.projectId, identity.projectId),
          projectAccessSql(tasks.projectId),
          eq(agents.id, identity.agentId),
          eq(agents.runtimeId, identity.runtimeId),
          eq(agents.executionGeneration, identity.executionGeneration),
          eq(agents.turnIncarnationId, identity.spawnIncarnationId),
        ),
      )
      .limit(1);
    if (!row) throw new McpSessionError("stale_execution_generation");
    // Capability authorization does not confer any privileged MCP role.
    return hydrateRuntimeMcpSession(
      // eslint-disable-next-line @typescript-eslint/no-restricted-types -- DB-only session hydration accepts the transaction query surface.
      tx as unknown as AppDb,
      row,
      row.agent,
      { role: "worker", executionGeneration: identity.executionGeneration },
    );
  });
}

async function hydrateRuntimeMcpSession(
  db: AppDb,
  row: {
    task: typeof tasks.$inferSelect;
    project: Pick<typeof projects.$inferSelect, keyof typeof sessionProject>;
    solo: boolean;
  },
  agent: typeof agents.$inferSelect,
  claims: Pick<McpJwtPayload, "role" | "executionGeneration" | "nonce">,
): Promise<ResolvedMcpSession> {
  const { task, project } = row;
  const roleRows = await db
    .select({ isValidator: roles.isValidator })
    .from(roles)
    .where(eq(roles.id, agent.roleId))
    .limit(1);
  const isValidator = roleRows[0]?.isValidator ?? false;
  if (agent.executionGeneration !== claims.executionGeneration) {
    throw new McpSessionError("stale_execution_generation");
  }
  if (agent.errorType === "execution_repo_invalidated") {
    throw new McpSessionError("invalid_scope_project");
  }
  // Snapshot-only, shared with the prompt builders and the MCP server set —
  // see `agentScopeProjectId`. A legacy null snapshot resolves to the host, not
  // to the role's current scope.
  const configuredScopeProjectId = agentScopeProjectId(agent.executionRepo);
  if (configuredScopeProjectId) {
    try {
      await resolveMemoryReadProject(db, {
        hostProjectId: project.id,
        accountId: project.accountId,
        projectedProjectId: configuredScopeProjectId,
      });
    } catch {
      throw new McpSessionError("invalid_scope_project");
    }
  }

  // Task-state solo metadata controls memory audiences, not tool registration.
  const solo = row.solo;

  const isGoalie = task.kind === "goal" && claims.role === "coordinator";
  const [authorizedGoal] =
    task.goalTaskId === null
      ? []
      : await db
          .select({ id: tasks.id })
          .from(tasks)
          .where(
            and(
              eq(tasks.id, task.goalTaskId),
              eq(tasks.projectId, task.projectId),
              eq(tasks.kind, "goal"),
            ),
          )
          .limit(1);
  const authorizedGoalTaskId = authorizedGoal?.id ?? null;
  if (task.goalTaskId !== null && authorizedGoalTaskId === null) {
    throw new McpSessionError("invalid_goal_scope");
  }
  const scopeTaskId =
    task.kind === "goal" || task.kind === "collab" ? task.id : authorizedGoalTaskId;
  const goalEscalationTaskId =
    task.kind === "goal"
      ? task.id
      : authorizedGoalTaskId !== null &&
          (await descendantContentRoutesToParent(db, task, authorizedGoalTaskId))
        ? authorizedGoalTaskId
        : null;
  const taskState = await resolveTaskState(db, task.id, { lockRows: false });
  if (taskState === null) throw new McpSessionError("task_not_found");
  if (taskState.phase === "assess" && taskState.assessMode === "dormant") {
    throw new McpSessionError("stale_execution_generation");
  }

  const managerAuthority = hasManagerAuthority({
    source: "runtime",
    role: claims.role,
    isValidator,
    roleId: agent.roleId,
    managerRoleId: project.managerRoleId,
    taskKind: task.kind,
    workflowId: task.workflowId,
  });
  const validatorScope =
    isValidator && !managerAuthority
      ? await validatorMemoryScope(db, {
          projectId: project.id,
          agentId: agent.id,
          taskId: task.id,
        })
      : null;
  return {
    presentation: "text",
    memoryStageOwnerTaskIds: managerAuthority
      ? []
      : (validatorScope?.ownerTaskIds ??
        (await memoryVisibleOwnerTaskIds(db, project.id, task.id))),
    ...(validatorScope ? { memoryVisibilityMask: validatorScope.visibilityMask } : {}),
    agentId: agent.id,
    roleId: agent.roleId,
    managerRoleId: project.managerRoleId,
    agentWire: agent.wireName,
    taskId: task.id,
    taskNumber: task.number,
    taskWire: formatTaskRef(project.slug, task.number),
    projectId: project.id,
    projectSlug: project.slug,
    projectWire: formatProjectWire(project.slug),
    accountId: project.accountId,
    userId: task.createdBy,
    uncoverMode: await resolveTaskUncoverMode(db, task, isValidator),
    role: claims.role,
    isValidator,
    agentState: agent.state,
    agentRuntimeId: agent.runtimeId,
    executionGeneration: claims.executionGeneration,
    taskKind: task.kind,
    taskOrigin: task.origin,
    taskDeliveryCode: task.deliveryCode,
    taskState: toMcpTaskState(taskState),
    requirePlanApproval: task.requirePlanApproval,
    validationEffort: task.validationEffort,
    workflowId: task.workflowId,
    solo,
    source: "runtime",
    isGoalie,
    childParent: isGoalie
      ? "goal"
      : task.kind === "collab" && claims.role === "coordinator"
        ? "collab"
        : null,
    scopeTaskId,
    scopeProjectId: configuredScopeProjectId,
    goalEscalationTaskId,
    contentParentTaskId: task.kind === "goal" ? null : await contentParentTaskIdOf(db, task),
    isSlackTask: await isSlackTask(db, task.id),
    terminalMemoryRepairOnly:
      claims.role === "coordinator" && (await isTerminalMemoryRepairOnly(db, task.id)),
    memoryEnabled: project.memoryEnabled,
    // Short-circuited: the only consumer ORs this with `memoryEnabled` above,
    // so when that's already true the query result is provably discarded —
    // skip the extra indexed join on the common on-state hot path.
    memoryLinkedProjectAvailable: project.memoryEnabled
      ? false
      : (await listMemoryEnabledLinkedProjects(db, project.id)).length > 0,
    // Credential half only. The request half is attached by
    // `authenticateMcpSession`, the one place that holds the HTTP request.
    invocationScope: {
      runtimeCallId: null,
      mcpSessionId: null,
      credentialNonce: claims.nonce ?? null,
    },
  };
}

/**
 * Resolve a raw PAT string to a `ResolvedMcpSession`.
 *
 * Returns `null` when the token is not found or has been revoked — the caller
 * should respond with a 401 identical to the JWT path.
 *
 * Best-effort fire-and-forget update of `lastUsedAt` on success.
 */
export async function resolvePatSession(
  db: AppDb,
  rawToken: string,
): Promise<ResolvedMcpSession | null> {
  const hash = hashPat(rawToken);

  const tokenRows = await db
    .select()
    .from(userApiTokens)
    .where(and(eq(userApiTokens.tokenHash, hash), isNull(userApiTokens.revokedAt)))
    .limit(1);
  const token = tokenRows[0];
  if (!token) return null;

  const agentRows = await db.select().from(agents).where(eq(agents.id, token.agentId)).limit(1);
  const agent = agentRows[0];
  if (!agent) return null;

  const taskRows = await db.select().from(tasks).where(eq(tasks.id, agent.taskId)).limit(1);
  const task = taskRows[0];
  if (!task) return null;
  const taskState = await resolveTaskState(db, task.id);
  if (taskState === null) return null;

  const projectRows = await db
    .select(sessionProject)
    .from(projects)
    .where(and(eq(projects.id, task.projectId), projectAccessSql(projects.id)))
    .limit(1);
  const project = projectRows[0];
  if (
    !project ||
    project.id !== token.projectId ||
    project.accountId !== token.accountId ||
    task.kind !== "manager" ||
    task.workflowId !== null ||
    task.createdBy !== token.userId ||
    agent.source !== "client_mcp"
  )
    return null;
  const [membership] = await db
    .select({ id: members.id })
    .from(members)
    .where(and(eq(members.organizationId, token.accountId), eq(members.userId, token.userId)))
    .limit(1);
  if (!membership) return null;

  // Fire-and-forget: update lastUsedAt. Never let this break the request.
  runInBackground("PAT lastUsedAt", async () => {
    try {
      await db
        .update(userApiTokens)
        .set({ lastUsedAt: new Date() })
        .where(eq(userApiTokens.id, token.id));
    } catch {
      // Usage timestamps are best effort; authentication still succeeds.
    }
  });

  return {
    presentation: "text",
    agentId: agent.id,
    roleId: agent.roleId,
    agentWire: agent.wireName,
    taskId: task.id,
    taskNumber: task.number,
    taskWire: formatTaskRef(project.slug, task.number),
    projectId: project.id,
    projectSlug: project.slug,
    projectWire: formatProjectWire(project.slug),
    accountId: project.accountId,
    userId: token.userId,
    role: "manager",
    isValidator: false,
    agentState: agent.state,
    agentRuntimeId: agent.runtimeId,
    executionGeneration: agent.executionGeneration,
    taskKind: "manager",
    // Read from the row rather than hardcoded: a PAT session's host task is a
    // manager task, but `origin` is the task's own property either way.
    taskOrigin: task.origin,
    // Same treatment as `taskOrigin`: read from the row, never hardcoded.
    taskDeliveryCode: task.deliveryCode,
    taskState: toMcpTaskState(taskState),
    requirePlanApproval: task.requirePlanApproval,
    // PAT sessions are always the manager role (like `isValidator: false`
    // above): a manager task is never plan-gated on validation, so the effort
    // dial is pinned 'off' here rather than read from the row.
    validationEffort: "off",
    workflowId: task.workflowId,
    solo: false,
    source: "client_mcp",
    // PAT sessions are always the manager role — never a goalie, and never
    // scoped to a goal (explicit, not derived — see `ResolvedMcpSession.scopeTaskId`).
    isGoalie: false,
    childParent: null,
    scopeTaskId: null,
    scopeProjectId: null,
    goalEscalationTaskId: null,
    contentParentTaskId: null,
    // A PAT has no task-owned Slack channel surface.
    isSlackTask: false,
    terminalMemoryRepairOnly: false,
    memoryEnabled: project.memoryEnabled,
    memoryLinkedProjectAvailable: project.memoryEnabled
      ? false
      : (await listMemoryEnabledLinkedProjects(db, project.id)).length > 0,
    // A PAT is a long-lived credential shared by every connection made with it,
    // so it carries no nonce: PAT connections are separated by their MCP
    // session id alone.
    invocationScope: { runtimeCallId: null, mcpSessionId: null, credentialNonce: null },
  };
}

export class McpSessionError extends Error {
  constructor(
    readonly code: string,
    message?: string,
  ) {
    super(message ?? code);
    this.name = "McpSessionError";
  }
}

export async function loadAgentRoleName(db: AppDb, roleId: string): Promise<string> {
  const rows = await db
    .select({ name: roles.name, deletedAt: roles.deletedAt })
    .from(roles)
    .where(eq(roles.id, roleId))
    .limit(1);
  const r = rows[0];
  if (!r) {
    return "role";
  }
  return r.deletedAt != null ? `${r.name} (archived)` : r.name;
}
