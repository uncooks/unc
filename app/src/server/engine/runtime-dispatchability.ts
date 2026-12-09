import { eq, inArray, and } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import {
  members,
  roles,
  runtimes,
  workflows,
  workflowRoles,
  type RuntimeStatus,
} from "@/server/db/schema";
import type {
  AgentConfig,
  RuntimeAdapterEntry,
  WorkerAgentOverrides,
  WorkflowAgentOverrides,
} from "@/server/db/json-types";
import {
  buildAvailableAdapterMap,
  isAgentConfigAvailable,
} from "@/server/runtime/signals/handshake";
import { isRuntimeActorEligible } from "@/server/trpc/access";
import { lockRuntimeReachabilityForProject, runtimeMatchesTaskOwner } from "./runtime-pinning";

type DispatchabilityDb = AppDbOrTx;

/** One workflow role's resolved (override-applied) agent config, by display name. */
export interface RoleDispatchConfig {
  name: string;
  config: AgentConfig;
}

/**
 * Resolve every role of `workflow` (coordinator + members) to its
 * override-applied `AgentConfig`, in the same precedence order
 * used by scheduled dispatch: the coordinator override or worker role override,
 * then the workflow-level override, then the role's own default.
 */
export async function resolveWorkflowRoleConfigs(
  db: DispatchabilityDb,
  workflow: {
    id: string;
    coordinatorRoleId: string;
    agentOverrides: WorkflowAgentOverrides | null;
  },
  workerAgentOverrides?: WorkerAgentOverrides | null,
  coordinatorAgentOverride?: AgentConfig | null,
): Promise<readonly RoleDispatchConfig[]> {
  return applyWorkflowRoleOverrides(
    await loadWorkflowRoles(db, workflow),
    workflow,
    workerAgentOverrides,
    coordinatorAgentOverride,
  );
}

/** A workflow role's own default agent, before overrides. */
export interface WorkflowRoleRow {
  id: string;
  name: string;
  agent: AgentConfig;
}

/** The coordinator and member roles of `workflow`, unresolved. */
export async function loadWorkflowRoles(
  db: DispatchabilityDb,
  workflow: { id: string; coordinatorRoleId: string },
  options: { lock?: boolean } = {},
): Promise<readonly WorkflowRoleRow[]> {
  const memberQuery = db
    .select({ roleId: workflowRoles.roleId })
    .from(workflowRoles)
    .where(eq(workflowRoles.workflowId, workflow.id));
  const memberRoleRows = options.lock ? await memberQuery.for("share") : await memberQuery;
  const roleIds = [workflow.coordinatorRoleId, ...memberRoleRows.map((r) => r.roleId)];
  const roleQuery = db
    .select({ id: roles.id, name: roles.name, agent: roles.agent })
    .from(roles)
    .where(inArray(roles.id, roleIds))
    .orderBy(roles.id);
  return options.lock ? roleQuery.for("share") : roleQuery;
}

/** Apply the precedence of {@link resolveWorkflowRoleConfigs} to loaded role rows. */
export function applyWorkflowRoleOverrides(
  roleRows: readonly WorkflowRoleRow[],
  workflow: { coordinatorRoleId: string; agentOverrides: WorkflowAgentOverrides | null },
  workerAgentOverrides?: WorkerAgentOverrides | null,
  coordinatorAgentOverride?: AgentConfig | null,
): readonly RoleDispatchConfig[] {
  return roleRows.map((r) => ({
    name: r.name,
    config:
      (r.id === workflow.coordinatorRoleId
        ? coordinatorAgentOverride
        : workerAgentOverrides?.[r.id]) ??
      workflow.agentOverrides?.[r.id] ??
      r.agent,
  }));
}

export interface AssessRuntimeDispatchabilityInput {
  runtime: { status: RuntimeStatus; availableAdapters: readonly RuntimeAdapterEntry[] } | null;
  roleConfigs: readonly RoleDispatchConfig[];
}

export type RuntimeDispatchability =
  | { kind: "ready" }
  | { kind: "degraded"; reason: "runtime_disconnected" }
  | { kind: "blocked"; reason: "no_runtime_bound" | "models_unavailable"; detail?: string };

/** Structural model defects take precedence over transient disconnection. */
export function assessRuntimeDispatchability(
  input: AssessRuntimeDispatchabilityInput,
): RuntimeDispatchability {
  if (!input.runtime) return { kind: "blocked", reason: "no_runtime_bound" };
  const available = buildAvailableAdapterMap([input.runtime.availableAdapters]);
  const incompatible = input.roleConfigs.filter(
    (role) => !isAgentConfigAvailable(role.config, available),
  );
  if (incompatible.length)
    return {
      kind: "blocked",
      reason: "models_unavailable",
      detail: incompatible
        .map((role) => `${role.name} (${role.config.type}/${role.config.model})`)
        .join(", "),
    };
  return input.runtime.status === "disconnected"
    ? { kind: "degraded", reason: "runtime_disconnected" }
    : { kind: "ready" };
}

/** Caller validates workflow existence/kind; this loader checks its override-aware model requirements. */
export async function assessRuntimeDispatchabilityFor(
  db: AppDbOrTx,
  input: {
    projectId: string;
    runtimeId: string | null;
    workflowId: string;
    workerAgentOverrides?: WorkerAgentOverrides | null;
    coordinatorAgentOverride?: AgentConfig | null;
  },
): Promise<RuntimeDispatchability> {
  const [workflow] = await db
    .select()
    .from(workflows)
    .where(and(eq(workflows.id, input.workflowId), eq(workflows.projectId, input.projectId)))
    .limit(1);
  if (!workflow) throw new TRPCError({ code: "BAD_REQUEST", message: "workflow_not_in_project" });
  const roleConfigs = await resolveWorkflowRoleConfigs(
    db,
    workflow,
    input.workerAgentOverrides,
    input.coordinatorAgentOverride,
  );
  const [runtime] = input.runtimeId
    ? await db.select().from(runtimes).where(eq(runtimes.id, input.runtimeId)).limit(1)
    : [];
  return assessRuntimeDispatchability({ runtime: runtime ?? null, roleConfigs });
}

export type LockedRoutingRuntime =
  | { kind: "ready"; runtime: typeof runtimes.$inferSelect }
  | { kind: "blocked"; reason: "no_runtime_bound" | "runtime_ineligible" };

/** Hold the runtime and actor membership stable through a routing write. */
export async function lockRuntimeForRouting(
  tx: AppDbOrTx,
  input: {
    runtimeId: string | null;
    projectId: string;
    accountId: string;
    actorUserId: string | null;
    creatorUserId: string | null;
    /** Runtime row already SHARE-locked by this transaction, including a missing pin. */
    lockedRuntime?: typeof runtimes.$inferSelect | null;
  },
): Promise<LockedRoutingRuntime> {
  if (!input.runtimeId) return { kind: "blocked", reason: "no_runtime_bound" };
  const runtime =
    input.lockedRuntime !== undefined
      ? input.lockedRuntime
      : (
          await tx
            .select()
            .from(runtimes)
            .where(eq(runtimes.id, input.runtimeId))
            .limit(1)
            .for("share")
        )[0];
  if (!runtime) return { kind: "blocked", reason: "no_runtime_bound" };
  if (input.actorUserId !== null) {
    const [membership] = await tx
      .select({ id: members.id })
      .from(members)
      .where(
        and(eq(members.organizationId, input.accountId), eq(members.userId, input.actorUserId)),
      )
      .for("share")
      .limit(1);
    if (
      !membership ||
      !(await isRuntimeActorEligible(tx, runtime.id, input.accountId, input.actorUserId))
    )
      return { kind: "blocked", reason: "runtime_ineligible" };
  }
  if (
    !runtimeMatchesTaskOwner(runtime, input.creatorUserId) ||
    !(await lockRuntimeReachabilityForProject(tx, runtime.id, input.projectId, {
      accountId: input.accountId,
      lockedRuntime: runtime,
    }))
  )
    return { kind: "blocked", reason: "runtime_ineligible" };
  return { kind: "ready", runtime };
}
