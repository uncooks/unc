import { maxRecordKeys } from "@/lib/record-key-count";
import { isDeepStrictEqual } from "node:util";
import { MAX_AGENT_OVERRIDES, MAX_INPUT_IDS } from "@/server/trpc/input-bounds";
import { assertGeneralWorkflow } from "@/server/engine/workflow-kind";
import { TRPCError } from "@trpc/server";
import { and, asc, eq, inArray, isNull, max } from "drizzle-orm";
import { z } from "zod";
import type { AppDb } from "@/server/db/client";
import { roles, workflowDelegationStyleEnum, workflowRoles, workflows } from "@/server/db/schema";
import { nameFieldSchema } from "@/lib/name-regex";
import {
  findExistingWorkflowValidatorViolation,
  findWorkflowValidatorViolation,
  lockProjectValidatorRoles,
  repairExistingWorkflowDefaultValidator,
  resolveDefaultValidatorRoleId,
} from "@/server/engine/validator-constraints";
import { getProjectForUser } from "@/server/trpc/access";
import { resolveChildWorkflowConfigs } from "@/server/engine/task-views";
import { protectedProcedure, router } from "@/server/trpc/init";
import { agentConfigSchema } from "@/server/runtime/protocol";
import type { AgentConfig, WorkflowAgentOverrides } from "@/server/db/json-types";
import {
  assertWorkflowKindFlags,
  hasWorkflowKindChangeBlockers,
  lockWorkflowForKind,
  WORKFLOW_KIND_CONFLICT_MESSAGE,
  workflowKindChangeBlockedMessage,
  workflowKindChangeBlockers,
  workflowDeleteBlockers,
  workflowDeleteBlockedMessage,
} from "@/server/engine/workflow-kind";
import { publishWorkflowChanged } from "@/server/engine/user-signals";

type Tx = Parameters<Parameters<AppDb["transaction"]>[0]>[0];
type WorkflowDb = AppDb | Tx;

function isActiveRole(
  r: { projectId: string; deletedAt: Date | null } | undefined,
  projectId: string,
): r is typeof r & { projectId: string; deletedAt: null } {
  return r?.projectId === projectId && r.deletedAt == null;
}

/** Why a role cannot join a workflow: it is outside the project or archived. */
function inactiveRoleMessage(
  label: "Coordinator role" | "Workflow role",
  roleId: string,
  role: { name: string; deletedAt: Date | null } | undefined,
): string {
  if (!role) return `${label} ${roleId} is not in this project`;
  return `${label} ${role.name} is archived`;
}

function activeWorkflowConditions(projectId: string) {
  return and(
    eq(workflows.projectId, projectId),
    eq(workflows.isManagerWorkflow, false),
    isNull(workflows.deletedAt),
  );
}

function sameAgentConfig(a: AgentConfig, b: AgentConfig): boolean {
  return a.type === b.type && a.model === b.model && a.effort === b.effort;
}

/**
 * Keep workflow overrides scoped to its effective membership and store only
 * genuine differences from the role defaults. This also prunes stale entries
 * when a participant is removed or the coordinator changes.
 */
async function normalizeAgentOverrides(
  db: WorkflowDb,
  projectId: string,
  coordinatorRoleId: string,
  roleIds: string[],
  overrides: WorkflowAgentOverrides | null | undefined,
): Promise<WorkflowAgentOverrides | null> {
  if (!overrides) return null;
  const allowedIds = [...new Set([coordinatorRoleId, ...roleIds])];
  const roleRows = await db
    .select({
      id: roles.id,
      projectId: roles.projectId,
      deletedAt: roles.deletedAt,
      agent: roles.agent,
    })
    .from(roles)
    .where(inArray(roles.id, allowedIds));
  const roleById = new Map(roleRows.map((role) => [role.id, role]));
  const normalized: Record<string, AgentConfig> = {};
  for (const [roleId, config] of Object.entries(overrides)) {
    const role = roleById.get(roleId);
    if (!role || !isActiveRole(role, projectId) || !allowedIds.includes(roleId)) {
      continue;
    }
    if (!sameAgentConfig(config, role.agent)) normalized[roleId] = config;
  }
  return Object.keys(normalized).length > 0 ? normalized : null;
}

/**
 * Enforce the validator constraints on a workflow's effective post-update role
 * set (callers merge omitted update fields with the existing rows).
 * Rules + rationale live in `engine/validator-constraints.ts`.
 */
async function assertValidatorConstraints(
  db: WorkflowDb,
  coordinatorRoleId: string,
  roleIds: string[],
  defaultValidatorRoleId: string | null,
): Promise<void> {
  const violation = await findWorkflowValidatorViolation(db, {
    coordinatorRoleId,
    roleIds,
    defaultValidatorRoleId,
  });
  if (violation) {
    throw new TRPCError({ code: "BAD_REQUEST", message: violation });
  }
}

export const workflowRouter = router({
  list: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        includeDeleted: z.boolean().optional(),
      }),
    )
    .query(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      if (input.includeDeleted) {
        return ctx.db
          .select()
          .from(workflows)
          .where(
            and(eq(workflows.projectId, input.projectId), eq(workflows.isManagerWorkflow, false)),
          )
          .orderBy(asc(workflows.position), asc(workflows.createdAt));
      }
      return ctx.db
        .select()
        .from(workflows)
        .where(activeWorkflowConditions(input.projectId))
        .orderBy(asc(workflows.position), asc(workflows.createdAt));
    }),

  /**
   * Role × workflow membership map for the visual matrix. Returns active
   * workflows (ordered by position) with their participant roleIds + the
   * coordinator, plus the project's active roles for the row axis.
   */
  matrix: protectedProcedure
    .input(z.object({ projectId: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const wfRows = await ctx.db
        .select()
        .from(workflows)
        .where(activeWorkflowConditions(input.projectId))
        .orderBy(asc(workflows.position), asc(workflows.createdAt));
      const wfIds = wfRows.map((w) => w.id);
      const memberships = wfIds.length
        ? await ctx.db
            .select({ workflowId: workflowRoles.workflowId, roleId: workflowRoles.roleId })
            .from(workflowRoles)
            .where(inArray(workflowRoles.workflowId, wfIds))
        : [];
      const roleIdsByWorkflow = new Map<string, string[]>();
      for (const m of memberships) {
        const list = roleIdsByWorkflow.get(m.workflowId) ?? [];
        list.push(m.roleId);
        roleIdsByWorkflow.set(m.workflowId, list);
      }
      const roleConditions = [eq(roles.projectId, input.projectId), isNull(roles.deletedAt)];
      const roleRows = await ctx.db
        .select({ id: roles.id, name: roles.name, isValidator: roles.isValidator })
        .from(roles)
        .where(and(...roleConditions))
        .orderBy(asc(roles.createdAt));
      const visibleRoles = project.managerRoleId
        ? roleRows.filter((r) => r.id !== project.managerRoleId)
        : roleRows;
      return {
        workflows: wfRows.map((w) => ({
          id: w.id,
          name: w.name,
          position: w.position,
          coordinatorRoleId: w.coordinatorRoleId,
          defaultValidatorRoleId: w.defaultValidatorRoleId,
          roleIds: roleIdsByWorkflow.get(w.id) ?? [],
          isGoalWorkflow: w.isGoalWorkflow,
          isCollabWorkflow: w.isCollabWorkflow,
          description: w.description,
          delegationStyle: w.delegationStyle,
          agentOverrides: w.agentOverrides ?? {},
        })),
        roles: visibleRoles,
      };
    }),

  get: protectedProcedure
    .input(z.object({ projectId: z.string().min(1), id: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const rows = await ctx.db.select().from(workflows).where(eq(workflows.id, input.id)).limit(1);
      const wf = rows[0];
      if (wf?.projectId !== input.projectId) {
        return null;
      }
      const wr = await ctx.db
        .select({ roleId: workflowRoles.roleId })
        .from(workflowRoles)
        .where(eq(workflowRoles.workflowId, wf.id));
      // `avatarVariant` rides along with the agent config: the setup view's
      // workflow control renders each role's face, and the seed is
      // `${role.id}:${avatarVariant}`.
      const coordRows = await ctx.db
        .select({
          id: roles.id,
          name: roles.name,
          avatarVariant: roles.avatarVariant,
          avatarImage: roles.avatarImage,
          agent: roles.agent,
        })
        .from(roles)
        .where(eq(roles.id, wf.coordinatorRoleId))
        .limit(1);

      // Worker roles: distinct workflow roles minus the coordinator role. Used
      // by the task setup view to render per-role agent config overrides.
      const workerRoleIds = [
        ...new Set(wr.map((r) => r.roleId).filter((id) => id !== wf.coordinatorRoleId)),
      ];
      const workerRoleRows = workerRoleIds.length
        ? await ctx.db
            .select({
              id: roles.id,
              name: roles.name,
              avatarVariant: roles.avatarVariant,
              avatarImage: roles.avatarImage,
              agent: roles.agent,
              isValidator: roles.isValidator,
            })
            .from(roles)
            .where(inArray(roles.id, workerRoleIds))
        : [];
      // Preserve workflow role order (dedup order), not the DB row order.
      const workerRoleById = new Map(workerRoleRows.map((r) => [r.id, r]));
      const workerRoles = workerRoleIds
        .map((id) => workerRoleById.get(id))
        .filter((r): r is (typeof workerRoleRows)[number] => r !== undefined);

      return {
        ...wf,
        roleIds: wr.map((r) => r.roleId),
        coordinatorAgent: wf.agentOverrides?.[wf.coordinatorRoleId] ?? coordRows[0]?.agent ?? null,
        coordinatorRole: coordRows[0] ?? null,
        workerRoles: workerRoles.map((role) => ({
          ...role,
          agent: wf.agentOverrides?.[role.id] ?? role.agent,
        })),
      };
    }),

  /**
   * Active child-eligible workflows with their full agent-config surface (coordinator +
   * worker roles, each with its default AgentConfig) — feeds the goal and
   * collab child-workflows controls. `includeGoal` (collab) adds goal
   * workflows when the project has a repository. Queried lazily, one project
   * per query, so a linked project's workflow events refresh its own group.
   */
  childConfigs: protectedProcedure
    .input(z.object({ projectId: z.string().min(1), includeGoal: z.boolean().optional() }))
    .query(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      return resolveChildWorkflowConfigs(ctx.db, input.projectId, {
        includeGoal: input.includeGoal,
      });
    }),

  create: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        name: nameFieldSchema(256),
        coordinatorRoleId: z.string().min(1),
        roleIds: z.array(z.string().min(1)).max(MAX_INPUT_IDS).default([]),
        defaultValidatorRoleId: z.string().min(1).nullable().optional(),
        isGoalWorkflow: z.boolean().default(false),
        isCollabWorkflow: z.boolean().default(false),
        description: z.string().max(2000).default(""),
        delegationStyle: z.enum(workflowDelegationStyleEnum).default("focused"),
        agentOverrides: z
          .record(z.string().min(1), agentConfigSchema)
          .check(maxRecordKeys(MAX_AGENT_OVERRIDES))
          .optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      try {
        assertWorkflowKindFlags(input);
      } catch {
        throw new TRPCError({ code: "BAD_REQUEST", message: WORKFLOW_KIND_CONFLICT_MESSAGE });
      }
      const created = await ctx.db.transaction(async (tx) => {
        const lockedRoles = await lockProjectValidatorRoles(tx, input.projectId);
        const roleById = new Map(lockedRoles.map((role) => [role.id, role]));
        const coord = roleById.get(input.coordinatorRoleId);
        if (!isActiveRole(coord, input.projectId)) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: inactiveRoleMessage("Coordinator role", input.coordinatorRoleId, coord),
          });
        }
        for (const roleId of input.roleIds) {
          if (!isActiveRole(roleById.get(roleId), input.projectId)) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: inactiveRoleMessage("Workflow role", roleId, roleById.get(roleId)),
            });
          }
        }
        const defaultValidatorRoleId = resolveDefaultValidatorRoleId({
          roleIds: input.roleIds,
          requestedDefaultValidatorRoleId: input.defaultValidatorRoleId,
          roleRows: lockedRoles,
        });
        await assertValidatorConstraints(
          tx,
          input.coordinatorRoleId,
          input.roleIds,
          defaultValidatorRoleId,
        );
        const [maxRow] = await tx
          .select({ value: max(workflows.position) })
          .from(workflows)
          .where(
            and(eq(workflows.projectId, input.projectId), eq(workflows.isManagerWorkflow, false)),
          );
        const id = crypto.randomUUID();
        await tx.insert(workflows).values({
          id,
          projectId: input.projectId,
          name: input.name,
          coordinatorRoleId: input.coordinatorRoleId,
          position: (maxRow?.value ?? -1) + 1,
          isGoalWorkflow: input.isGoalWorkflow,
          isCollabWorkflow: input.isCollabWorkflow,
          description: input.description,
          delegationStyle: input.delegationStyle,
          agentOverrides: await normalizeAgentOverrides(
            tx,
            input.projectId,
            input.coordinatorRoleId,
            input.roleIds,
            input.agentOverrides,
          ),
        });
        if (input.roleIds.length > 0) {
          await tx
            .insert(workflowRoles)
            .values(input.roleIds.map((roleId) => ({ workflowId: id, roleId })));
        }
        if (defaultValidatorRoleId !== null) {
          await tx.update(workflows).set({ defaultValidatorRoleId }).where(eq(workflows.id, id));
        }
        const [created] = await tx.select().from(workflows).where(eq(workflows.id, id)).limit(1);
        return created;
      });
      await publishWorkflowChanged(ctx.db, input.projectId);
      return created;
    }),

  update: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        id: z.string().min(1),
        name: nameFieldSchema(256).optional(),
        coordinatorRoleId: z.string().min(1).optional(),
        roleIds: z.array(z.string().min(1)).max(MAX_INPUT_IDS).optional(),
        defaultValidatorRoleId: z.string().min(1).nullable().optional(),
        isGoalWorkflow: z.boolean().optional(),
        isCollabWorkflow: z.boolean().optional(),
        description: z.string().max(2000).optional(),
        delegationStyle: z.enum(workflowDelegationStyleEnum).optional(),
        agentOverrides: z
          .record(z.string().min(1), agentConfigSchema)
          .check(maxRecordKeys(MAX_AGENT_OVERRIDES))
          .optional(),
        expectedAgentOverrides: z
          .record(z.string().min(1), agentConfigSchema)
          .check(maxRecordKeys(MAX_AGENT_OVERRIDES))
          .optional(),
        expectedRoleIds: z.array(z.string().min(1)).max(MAX_INPUT_IDS).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const updated = await ctx.db.transaction(async (tx) => {
        const lockedRoles = await lockProjectValidatorRoles(tx, input.projectId);
        const roleById = new Map(lockedRoles.map((role) => [role.id, role]));
        const wf = await lockWorkflowForKind(tx, input.id, "update");
        if (wf?.projectId !== input.projectId) {
          throw new TRPCError({ code: "NOT_FOUND", message: "Workflow not found" });
        }
        assertGeneralWorkflow(wf);
        if (wf.deletedAt != null) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "Cannot update archived workflow" });
        }
        if (
          input.expectedAgentOverrides !== undefined &&
          !isDeepStrictEqual(wf.agentOverrides ?? {}, input.expectedAgentOverrides)
        ) {
          throw new TRPCError({
            code: "CONFLICT",
            message: "Overrides changed elsewhere — reapply your edit",
          });
        }
        if (input.expectedRoleIds !== undefined) {
          const membership = await tx
            .select({ id: workflowRoles.roleId })
            .from(workflowRoles)
            .where(eq(workflowRoles.workflowId, input.id));
          if (
            !isDeepStrictEqual(
              membership.map((row) => row.id).sort(),
              [...input.expectedRoleIds].sort(),
            )
          ) {
            throw new TRPCError({
              code: "CONFLICT",
              message: "Workflow members changed elsewhere — reapply your edit",
            });
          }
        }
        if (input.coordinatorRoleId !== undefined) {
          const coord = roleById.get(input.coordinatorRoleId);
          if (!isActiveRole(coord, input.projectId)) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: inactiveRoleMessage("Coordinator role", input.coordinatorRoleId, coord),
            });
          }
        }
        // Validate the effective post-update role set (merge omitted fields with
        // the workflow's current values) for the validator constraints.
        const effectiveCoordinatorRoleId = input.coordinatorRoleId ?? wf.coordinatorRoleId;
        let effectiveRoleIds: string[];
        if (input.roleIds !== undefined) {
          effectiveRoleIds = input.roleIds;
        } else {
          const currentRows = await tx
            .select({ roleId: workflowRoles.roleId })
            .from(workflowRoles)
            .where(eq(workflowRoles.workflowId, input.id));
          effectiveRoleIds = currentRows.map((r) => r.roleId);
        }
        const effectiveIsGoalWorkflow = input.isGoalWorkflow ?? wf.isGoalWorkflow;
        const effectiveIsCollabWorkflow = input.isCollabWorkflow ?? wf.isCollabWorkflow;
        const nextFlags = {
          isGoalWorkflow: effectiveIsGoalWorkflow,
          isCollabWorkflow: effectiveIsCollabWorkflow,
        };
        try {
          assertWorkflowKindFlags(nextFlags);
        } catch {
          throw new TRPCError({ code: "BAD_REQUEST", message: WORKFLOW_KIND_CONFLICT_MESSAGE });
        }
        for (const roleId of effectiveRoleIds) {
          if (!isActiveRole(roleById.get(roleId), input.projectId)) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: inactiveRoleMessage("Workflow role", roleId, roleById.get(roleId)),
            });
          }
        }
        const effectiveDefaultValidatorRoleId = resolveDefaultValidatorRoleId({
          roleIds: effectiveRoleIds,
          requestedDefaultValidatorRoleId: input.defaultValidatorRoleId,
          currentDefaultValidatorRoleId: wf.defaultValidatorRoleId,
          roleRows: lockedRoles,
        });
        await assertValidatorConstraints(
          tx,
          effectiveCoordinatorRoleId,
          effectiveRoleIds,
          effectiveDefaultValidatorRoleId,
        );
        const patch: Partial<typeof workflows.$inferInsert> = {};
        if (input.name !== undefined) {
          patch.name = input.name;
        }
        if (input.coordinatorRoleId !== undefined) {
          patch.coordinatorRoleId = input.coordinatorRoleId;
        }
        const workflowKindChanged =
          effectiveIsGoalWorkflow !== wf.isGoalWorkflow ||
          effectiveIsCollabWorkflow !== wf.isCollabWorkflow;
        if (workflowKindChanged) {
          const blockers = await workflowKindChangeBlockers(tx, input.id, nextFlags);
          if (hasWorkflowKindChangeBlockers(blockers)) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: workflowKindChangeBlockedMessage(blockers, nextFlags),
            });
          }
        }
        if (input.isGoalWorkflow !== undefined) patch.isGoalWorkflow = input.isGoalWorkflow;
        if (input.isCollabWorkflow !== undefined) patch.isCollabWorkflow = input.isCollabWorkflow;
        if (input.description !== undefined) {
          patch.description = input.description;
        }
        if (input.delegationStyle !== undefined) {
          patch.delegationStyle = input.delegationStyle;
        }
        if (input.roleIds === undefined) {
          patch.defaultValidatorRoleId = effectiveDefaultValidatorRoleId;
        }
        if (
          input.agentOverrides !== undefined ||
          input.coordinatorRoleId !== undefined ||
          input.roleIds !== undefined
        ) {
          patch.agentOverrides = await normalizeAgentOverrides(
            tx,
            input.projectId,
            effectiveCoordinatorRoleId,
            effectiveRoleIds,
            input.agentOverrides ?? wf.agentOverrides,
          );
        }
        if (Object.keys(patch).length > 0) {
          await tx.update(workflows).set(patch).where(eq(workflows.id, input.id));
        }
        if (input.roleIds !== undefined) {
          await tx
            .update(workflows)
            .set({ defaultValidatorRoleId: null })
            .where(eq(workflows.id, input.id));
          await tx.delete(workflowRoles).where(eq(workflowRoles.workflowId, input.id));
          for (const roleId of input.roleIds) {
            await tx.insert(workflowRoles).values({ workflowId: input.id, roleId });
          }
          if (effectiveDefaultValidatorRoleId !== null) {
            await tx
              .update(workflows)
              .set({ defaultValidatorRoleId: effectiveDefaultValidatorRoleId })
              .where(eq(workflows.id, input.id));
          }
        }
        const out = await tx.select().from(workflows).where(eq(workflows.id, input.id)).limit(1);
        return out[0];
      });
      await publishWorkflowChanged(ctx.db, input.projectId);
      return updated;
    }),

  delete: protectedProcedure
    .input(z.object({ projectId: z.string().min(1), id: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const deleted = await ctx.db.transaction(async (tx) => {
        const wf = await lockWorkflowForKind(tx, input.id, "update");
        if (wf?.projectId !== input.projectId)
          throw new TRPCError({ code: "NOT_FOUND", message: "Workflow not found" });
        assertGeneralWorkflow(wf);
        if (wf.deletedAt !== null) return false;
        const blocker = workflowDeleteBlockedMessage(await workflowDeleteBlockers(tx, wf.id));
        if (blocker) throw new TRPCError({ code: "BAD_REQUEST", message: blocker });
        await tx.update(workflows).set({ deletedAt: new Date() }).where(eq(workflows.id, input.id));
        return true;
      });
      if (deleted) await publishWorkflowChanged(ctx.db, input.projectId);
      return { ok: true as const };
    }),

  /**
   * Persist a new workflow order. `orderedIds` is the full set of active
   * workflow ids for the project in the desired order; each row's position is
   * set to its index. Ids not belonging to the project are ignored.
   */
  reorder: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        orderedIds: z.array(z.string().min(1)).max(MAX_INPUT_IDS),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const rows = await ctx.db
        .select({ id: workflows.id })
        .from(workflows)
        .where(
          and(eq(workflows.projectId, input.projectId), eq(workflows.isManagerWorkflow, false)),
        );
      const owned = new Set(rows.map((r) => r.id));
      await ctx.db.transaction(async (tx) => {
        let position = 0;
        for (const id of input.orderedIds) {
          if (!owned.has(id)) continue;
          await tx
            .update(workflows)
            .set({ position })
            .where(and(eq(workflows.id, id), eq(workflows.projectId, input.projectId)));
          position += 1;
        }
      });
      await publishWorkflowChanged(ctx.db, input.projectId);
      return { ok: true as const };
    }),

  restore: protectedProcedure
    .input(z.object({ projectId: z.string().min(1), id: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const restored = await ctx.db.transaction(async (tx) => {
        await lockProjectValidatorRoles(tx, input.projectId);
        const wf = await lockWorkflowForKind(tx, input.id, "update");
        if (wf?.projectId !== input.projectId) {
          throw new TRPCError({ code: "NOT_FOUND", message: "Workflow not found" });
        }
        assertGeneralWorkflow(wf);
        await repairExistingWorkflowDefaultValidator(tx, input.id);
        const violation = await findExistingWorkflowValidatorViolation(tx, input.id);
        if (violation) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: `Cannot restore this workflow: ${violation}`,
          });
        }
        await tx.update(workflows).set({ deletedAt: null }).where(eq(workflows.id, input.id));
        const [restored] = await tx
          .select()
          .from(workflows)
          .where(eq(workflows.id, input.id))
          .limit(1);
        return restored;
      });
      await publishWorkflowChanged(ctx.db, input.projectId);
      return restored;
    }),
});
