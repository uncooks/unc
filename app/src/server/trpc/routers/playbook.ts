import {
  mountedMetadataMode,
  projectRepositoryMetadata,
} from "@/server/git/project-repository-metadata";
import { TRPCError } from "@trpc/server";
import { and, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import { accounts, members, projects, workflows } from "@/server/db/schema";
import { aggregateAvailableAdapters } from "@/lib/available-adapters";
import { publishRoleChanged, publishWorkflowChanged } from "@/server/engine/user-signals";
import { listAccountRuntimeCatalogs } from "@/server/runtime/account-catalog";
import { getMetadataProject } from "@/server/trpc/access";
import { protectedProcedure, router } from "@/server/trpc/init";
import {
  assertPlaybookRepository,
  installPlaybooks,
  resolvePlaybooks,
} from "@/server/playbooks/install";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { playbookSource } from "@/server/playbooks/source";

function unavailable(): never {
  throw new TRPCError({ code: "NOT_FOUND", message: "Project not found" });
}

async function repositoryPresent(db: AppDbOrTx, project: { id: string; accountId: string }) {
  const repos = await projectRepositoryMetadata(db, [project.id], mountedMetadataMode, {
    accountId: project.accountId,
  });
  return repos.get(project.id)?.hasRepository ?? unavailable();
}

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
      const project = await getMetadataProject(ctx.db, ctx.session.user.id, input.projectId);
      const hasRepository = await repositoryPresent(ctx.db, project);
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
      const project = await getMetadataProject(ctx.db, ctx.session.user.id, input.projectId);
      const playbooks = await resolvePlaybooks(
        playbookSource(),
        [input.playbookId],
        await repositoryPresent(ctx.db, project),
      );
      const adapters = aggregateAvailableAdapters(
        await listAccountRuntimeCatalogs(ctx.db, project.accountId),
      );
      const result = await ctx.db.transaction(async (tx) => {
        // Hold both access witnesses through role/workflow writes, in account → member → project order.
        const [account] = await tx
          .select({ id: accounts.id })
          .from(accounts)
          .where(and(eq(accounts.id, project.accountId), isNull(accounts.deletionStartedAt)))
          .for("share");
        if (!account) unavailable();
        const [member] = await tx
          .select({ id: members.id })
          .from(members)
          .where(
            and(eq(members.organizationId, account.id), eq(members.userId, ctx.session.user.id)),
          )
          .for("share");
        if (!member) unavailable();
        const [locked] = await tx
          .select({ id: projects.id, accountId: projects.accountId })
          .from(projects)
          .where(and(eq(projects.id, input.projectId), eq(projects.accountId, account.id)))
          .for("no key update");
        if (!locked) unavailable();
        // Fresh statement after a potential wait for last removal.
        const present = await repositoryPresent(tx, locked);
        for (const playbook of playbooks) assertPlaybookRepository(playbook, present);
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
