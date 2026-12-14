import { TRPCError } from "@trpc/server";
import { and, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import { projects, workflows } from "@/server/db/schema";
import { aggregateAvailableAdapters } from "@/lib/available-adapters";
import { publishRoleChanged, publishWorkflowChanged } from "@/server/engine/user-signals";
import { listAccountRuntimeCatalogs } from "@/server/runtime/account-catalog";
import { getProjectForUser } from "@/server/trpc/access";
import { protectedProcedure, router } from "@/server/trpc/init";
import { installPlaybooks, resolvePlaybooks } from "@/server/playbooks/install";
import { hasRepo } from "@/server/engine/repo";
import { playbookSource } from "@/server/playbooks/source";

/** Workflow playbooks a project can install, at creation or from Settings. */
export const playbookRouter = router({
  list: protectedProcedure
    .input(z.object({ hasRepository: z.boolean() }))
    .query(async ({ input }) => {
      const playbooks = await playbookSource().list();
      return playbooks.filter((playbook) => input.hasRepository || !playbook.requiresRepository);
    }),

  /** Compatible playbooks for an existing project, marking those whose workflow it already has. */
  listForProject: protectedProcedure
    .input(z.object({ projectId: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const hasRepository = hasRepo(project);
      const rows = await ctx.db
        .select({ name: workflows.name })
        .from(workflows)
        .where(and(eq(workflows.projectId, input.projectId), isNull(workflows.deletedAt)));
      const names = new Set(rows.map((row) => row.name));
      const playbooks = (await playbookSource().list()).filter(
        (playbook) => hasRepository || !playbook.requiresRepository,
      );
      return playbooks.map((playbook) => ({
        ...playbook,
        installed: names.has(playbook.workflow.name),
      }));
    }),

  /**
   * Adds a playbook's workflow, its roles, and any playbooks it requires that
   * the project lacks. A project that already has the workflow is a CONFLICT.
   */
  install: protectedProcedure
    .input(z.object({ projectId: z.string().min(1), playbookId: z.string().min(1).max(64) }))
    .mutation(async ({ ctx, input }) => {
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const playbooks = await resolvePlaybooks(
        playbookSource(),
        [input.playbookId],
        hasRepo(project),
      );
      const adapters = aggregateAvailableAdapters(
        await listAccountRuntimeCatalogs(ctx.db, project.accountId),
      );
      const result = await ctx.db.transaction(async (tx) => {
        await tx
          .select({ id: projects.id })
          .from(projects)
          .where(eq(projects.id, input.projectId))
          .for("no key update");
        const installed = await installPlaybooks(tx, input.projectId, playbooks, adapters);
        if (installed.skipped.includes(input.playbookId))
          throw new TRPCError({
            code: "CONFLICT",
            message: "This project already has that workflow.",
          });
        return installed;
      });
      if (result.rolesCreated) await publishRoleChanged(ctx.db, input.projectId);
      await publishWorkflowChanged(ctx.db, input.projectId);
      return { installed: result.installed };
    }),
});
