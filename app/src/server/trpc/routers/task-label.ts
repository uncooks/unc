import { z } from "zod";
import { MAX_INPUT_IDS } from "@/server/trpc/input-bounds";
import {
  labelDescriptionSchema,
  labelNameSchema,
  createTaskLabel,
  deleteTaskLabel,
  listTaskLabels,
  reorderTaskLabels,
  updateTaskLabel,
} from "@/server/engine/task-labels";
import { publishTaskLabelChanged } from "@/server/engine/user-signals";
import { getProjectForUser } from "@/server/trpc/access";
import { protectedProcedure, router } from "@/server/trpc/init";
import { withProjectConfigErrors } from "@/server/trpc/project-config-errors";

const projectInput = z.object({ projectId: z.string().min(1) });
const labelInput = z.object({ projectId: z.string().min(1), id: z.string().min(1) });

/**
 * Project vocabulary that groups backlog drafts in the left sidebar's Tasks
 * pane. Persistence lives in `engine/task-labels.ts`, shared with the manager
 * MCP tools. Collapse state is per user, in `user_sidebar_folds` under
 * `label:<id>` (`sidebarFold` router).
 */
export const taskLabelRouter = router({
  list: protectedProcedure.input(projectInput).query(async ({ ctx, input }) => {
    await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
    return listTaskLabels(ctx.db, input.projectId);
  }),

  /** Appends at `max(position) + 1`. A duplicate name is a CONFLICT. */
  create: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        name: labelNameSchema,
        description: labelDescriptionSchema,
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const created = await withProjectConfigErrors(() =>
        createTaskLabel(ctx.db, input.projectId, input),
      );
      await publishTaskLabelChanged(ctx.db, input.projectId);
      return created;
    }),

  /** Rename and redescribe. Tasks hold the id, so a rename moves nothing. */
  update: protectedProcedure
    .input(
      labelInput.extend({
        name: labelNameSchema,
        description: labelDescriptionSchema,
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const row = await withProjectConfigErrors(() =>
        updateTaskLabel(ctx.db, input.projectId, input.id, input),
      );
      await publishTaskLabelChanged(ctx.db, input.projectId);
      return row;
    }),

  /** Delete a label and unlabel its tasks; see `deleteTaskLabel` for lock order. */
  delete: protectedProcedure.input(labelInput).mutation(async ({ ctx, input }) => {
    await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
    const { unlabeledTaskIds } = await withProjectConfigErrors(() =>
      deleteTaskLabel(ctx.db, input.projectId, input.id),
    );
    await publishTaskLabelChanged(ctx.db, input.projectId);
    return { ok: true as const, unlabeledTaskIds };
  }),

  /**
   * Persist a new label order. Each id's position becomes its index among the
   * project's ids; ids outside the project are ignored.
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
      await reorderTaskLabels(ctx.db, input.projectId, input.orderedIds);
      await publishTaskLabelChanged(ctx.db, input.projectId);
      return { ok: true as const };
    }),
});
