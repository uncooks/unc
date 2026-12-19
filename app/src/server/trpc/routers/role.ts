import { TRPCError } from "@trpc/server";
import { assertTrpcMarkdownDiagrams } from "@/server/trpc/markdown-diagrams";
import { and, asc, eq, getColumns, isNull, ne, sql } from "drizzle-orm";
import { z } from "zod";
import { roles, workflows } from "@/server/db/schema";
import { isUniqueViolation } from "@/server/db/errors";
import { nameFieldSchema } from "@/lib/name-regex";
import { normalizeMarkdown } from "@/lib/normalize-markdown";
import { ROLE_AVATAR_VARIANT_COUNT } from "@/lib/role-avatar";
import { rearmRosterScansForProject } from "@/server/integrations/slack/roster";
import { agentConfigSchema } from "@/server/runtime/protocol";
import {
  applyWorkflowDefaultValidatorRepairs,
  lockAndValidateRoleValidatorMutation,
} from "@/server/engine/validator-constraints";
import { InvalidRoleScopeError, validateRoleScope } from "@/server/engine/role-scope";
import { getProjectForUser } from "@/server/trpc/access";
import { protectedProcedure, router } from "@/server/trpc/init";
import { publishRoleChanged } from "@/server/engine/user-signals";

/** Bounded by the variant ring the picker steps around, so the two agree. */
const avatarVariantSchema = z
  .number()
  .int()
  .min(0)
  .max(ROLE_AVATAR_VARIANT_COUNT - 1);

export const roleRouter = router({
  list: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        includeDeleted: z.boolean().optional(),
        /** Include the project's Manager role, which pickers never offer. */
        includeManager: z.boolean().optional(),
      }),
    )
    .query(async ({ ctx, input }) => {
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const conditions = [eq(roles.projectId, input.projectId)];
      if (project.managerRoleId && !input.includeManager) {
        conditions.push(ne(roles.id, project.managerRoleId));
      }
      if (!input.includeDeleted) {
        conditions.push(isNull(roles.deletedAt));
      }
      // Ordered, or the list is heap order: an UPDATE rewrites the row to the
      // end of the heap, so editing a role moved it in every table and picker.
      return ctx.db
        .select({
          ...getColumns(roles),
          // A workflow's coordinator role is addressed as `@coordinator`.
          coordinatesWorkflow: sql<boolean>`exists (${ctx.db
            .select({ id: workflows.id })
            .from(workflows)
            .where(and(eq(workflows.coordinatorRoleId, roles.id), isNull(workflows.deletedAt)))})`,
        })
        .from(roles)
        .where(and(...conditions))
        .orderBy(asc(roles.name));
    }),

  get: protectedProcedure
    .input(z.object({ projectId: z.string().min(1), id: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const rows = await ctx.db.select().from(roles).where(eq(roles.id, input.id)).limit(1);
      const role = rows[0];
      if (role?.projectId !== input.projectId) {
        return null;
      }
      return role;
    }),

  create: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        // The client mints the id so the avatar picker can preview the real
        // seed before the row exists; the PK still enforces uniqueness.
        id: z.uuid().optional(),
        name: nameFieldSchema(256),
        description: z.string().min(1).max(80),
        systemPrompt: z.string().min(1).max(65535),
        agent: agentConfigSchema,
        isValidator: z.boolean().optional(),
        scopeProjectId: z.string().min(1).nullable().optional(),
        avatarVariant: avatarVariantSchema.optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      await assertTrpcMarkdownDiagrams([
        { field: "systemPrompt", markdown: normalizeMarkdown(input.systemPrompt) },
      ]);
      const id = input.id ?? crypto.randomUUID();
      try {
        await validateRoleScope(
          ctx.db,
          input.projectId,
          input.scopeProjectId ?? null,
          input.isValidator ?? false,
        );
        await ctx.db.transaction(async (tx) => {
          await tx.insert(roles).values({
            id,
            projectId: input.projectId,
            name: input.name,
            description: input.description.trim(),
            systemPrompt: normalizeMarkdown(input.systemPrompt),
            agent: input.agent,
            isValidator: input.isValidator ?? false,
            scopeProjectId: input.scopeProjectId ?? null,
            avatarVariant: input.avatarVariant ?? 0,
          });
          await rearmRosterScansForProject(tx, input.projectId);
        });
      } catch (err) {
        // A client-supplied id makes a double-submit reach the PK, and the
        // active-name index is reachable either way. Both are the caller's
        // conflict to resolve, not a server fault.
        if (err instanceof InvalidRoleScopeError) {
          throw new TRPCError({ code: "BAD_REQUEST", message: err.message });
        }
        if (err instanceof Error && isUniqueViolation(err)) {
          const constraint =
            (err as Error & { constraint?: string }).constraint ??
            (err.cause as { constraint?: string } | undefined)?.constraint;
          throw new TRPCError({
            code: "CONFLICT",
            message:
              input.id !== undefined && constraint !== "roles_project_name_active_uidx"
                ? `Role ${input.id} already exists`
                : `A role named ${input.name} already exists in this project`,
          });
        }
        throw err;
      }
      // A new role name may be shadowed by a workspace user or user group, and
      // the collision check that would say so ran against the OLD role set.
      const rows = await ctx.db.select().from(roles).where(eq(roles.id, id)).limit(1);
      await publishRoleChanged(ctx.db, input.projectId);
      return rows[0];
    }),

  update: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        id: z.string().min(1),
        name: nameFieldSchema(256).optional(),
        description: z.string().min(1).max(80).optional(),
        // Empty only for the Manager role, whose prompt holds optional additions.
        systemPrompt: z.string().max(65535).optional(),
        agent: agentConfigSchema.optional(),
        isValidator: z.boolean().optional(),
        scopeProjectId: z.string().min(1).nullable().optional(),
        avatarVariant: avatarVariantSchema.optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      await assertTrpcMarkdownDiagrams([
        {
          field: "systemPrompt",
          markdown:
            input.systemPrompt === undefined ? undefined : normalizeMarkdown(input.systemPrompt),
        },
      ]);
      if (input.id === project.managerRoleId) {
        if (
          input.name !== undefined ||
          input.description !== undefined ||
          input.isValidator !== undefined ||
          input.scopeProjectId !== undefined ||
          input.avatarVariant !== undefined
        ) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Only the Manager role's agent and prompt additions can change",
          });
        }
      } else if (input.systemPrompt === "") {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Role prompt is required" });
      }
      const { result } = await ctx.db.transaction(async (tx) => {
        const [unlocked] = await tx
          .select()
          .from(roles)
          .where(eq(roles.id, input.id))
          .for("update")
          .limit(1);
        const locked =
          input.isValidator !== undefined
            ? await lockAndValidateRoleValidatorMutation(tx, {
                projectId: input.projectId,
                roleId: input.id,
                action: input.isValidator ? "mark_validator" : "unmark_validator",
              })
            : null;
        const existing = locked?.role ?? unlocked;
        if (existing?.projectId !== input.projectId) {
          throw new TRPCError({ code: "NOT_FOUND", message: "Role not found" });
        }
        if (existing.deletedAt != null) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "Cannot update archived role" });
        }
        if (locked?.violation) {
          throw new TRPCError({ code: "BAD_REQUEST", message: locked.violation.message });
        }
        const patch: Partial<typeof roles.$inferInsert> = {};
        const nextScope =
          input.scopeProjectId === undefined ? existing.scopeProjectId : input.scopeProjectId;
        const nextValidator = input.isValidator ?? existing.isValidator;
        try {
          await validateRoleScope(tx as never, input.projectId, nextScope, nextValidator);
        } catch (err) {
          if (err instanceof InvalidRoleScopeError) {
            throw new TRPCError({ code: "BAD_REQUEST", message: err.message });
          }
          throw err;
        }
        if (input.name !== undefined) patch.name = input.name;
        if (input.description !== undefined) patch.description = input.description.trim();
        if (input.systemPrompt !== undefined) {
          patch.systemPrompt = normalizeMarkdown(input.systemPrompt);
        }
        if (input.agent !== undefined) patch.agent = input.agent;
        if (input.isValidator !== undefined) patch.isValidator = input.isValidator;
        if (input.scopeProjectId !== undefined) patch.scopeProjectId = input.scopeProjectId;
        if (input.avatarVariant !== undefined) patch.avatarVariant = input.avatarVariant;
        await tx.update(roles).set(patch).where(eq(roles.id, input.id));
        if (locked) await applyWorkflowDefaultValidatorRepairs(tx, locked.defaultRepairs);
        const [result] = await tx.select().from(roles).where(eq(roles.id, input.id)).limit(1);
        if (input.name !== undefined && input.name !== existing.name)
          await rearmRosterScansForProject(tx, input.projectId);
        return { result };
      });
      await publishRoleChanged(ctx.db, input.projectId);
      return result;
    }),

  delete: protectedProcedure
    .input(z.object({ projectId: z.string().min(1), id: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      if (input.id === project.managerRoleId) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Cannot delete the manager role" });
      }
      const result = await ctx.db.transaction(async (tx) => {
        const locked = await lockAndValidateRoleValidatorMutation(tx, {
          projectId: input.projectId,
          roleId: input.id,
          action: "archive",
        });
        if (locked.role === null) {
          throw new TRPCError({ code: "NOT_FOUND", message: "Role not found" });
        }
        if (locked.role.deletedAt != null) return { ok: true as const };
        if (locked.violation) {
          throw new TRPCError({ code: "BAD_REQUEST", message: locked.violation.message });
        }
        await tx.update(roles).set({ deletedAt: new Date() }).where(eq(roles.id, input.id));
        await applyWorkflowDefaultValidatorRepairs(tx, locked.defaultRepairs);
        return { ok: true as const };
      });
      await publishRoleChanged(ctx.db, input.projectId);
      return result;
    }),

  restore: protectedProcedure
    .input(z.object({ projectId: z.string().min(1), id: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      await ctx.db.transaction(async (tx) => {
        const locked = await lockAndValidateRoleValidatorMutation(tx, {
          projectId: input.projectId,
          roleId: input.id,
          action: "restore",
        });
        if (locked.role === null) {
          throw new TRPCError({ code: "NOT_FOUND", message: "Role not found" });
        }
        if (locked.violation) {
          throw new TRPCError({ code: "BAD_REQUEST", message: locked.violation.message });
        }
        await tx.update(roles).set({ deletedAt: null }).where(eq(roles.id, input.id));
        await applyWorkflowDefaultValidatorRepairs(tx, locked.defaultRepairs);
      });
      const out = await ctx.db.select().from(roles).where(eq(roles.id, input.id)).limit(1);
      await publishRoleChanged(ctx.db, input.projectId);
      return out[0];
    }),
});
