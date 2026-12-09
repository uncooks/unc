import { and, eq } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { tasks, userTaskUpNext } from "@/server/db/schema";
import { getProjectForUser } from "@/server/trpc/access";
import { router } from "@/server/trpc/init";
import { taskProtectedProcedure as protectedProcedure } from "@/server/trpc/task-procedure";

const membershipInput = z.object({
  projectId: z.string().min(1),
  taskId: z.string().min(1),
});

/**
 * The caller's manual "up next" membership for one project's left-sidebar Tasks
 * pane (`userTaskUpNext`). Per user, so a teammate's planning never changes
 * yours.
 *
 * Only the MANUAL half lives here. A started, running or errored task is up
 * next automatically and the client derives that from the card it already
 * holds. The group has no stored order: the pane sorts it by task number.
 *
 * `add` and `remove` are idempotent per task, so two quick drags never race
 * each other into a lost write. Leaving up next for a backlog label goes
 * through `task.setLabel({ leaveUpNext: true })`, which removes the row in the
 * same transaction as the label write.
 */
export const upNextRouter = router({
  list: protectedProcedure
    .input(z.object({ projectId: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const rows = await ctx.db
        .select({ taskId: userTaskUpNext.taskId })
        .from(userTaskUpNext)
        .where(
          and(
            eq(userTaskUpNext.userId, ctx.session.user.id),
            eq(userTaskUpNext.projectId, input.projectId),
          ),
        );
      return { taskIds: rows.map((row) => row.taskId) };
    }),

  /** Put a task of this project in the caller's up next. A repeat is a no-op. */
  add: protectedProcedure.input(membershipInput).mutation(async ({ ctx, input }) => {
    await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
    const [task] = await ctx.db
      .select({ id: tasks.id })
      .from(tasks)
      .where(and(eq(tasks.id, input.taskId), eq(tasks.projectId, input.projectId)))
      .limit(1);
    if (!task) throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
    await ctx.db
      .insert(userTaskUpNext)
      .values({
        userId: ctx.session.user.id,
        projectId: input.projectId,
        taskId: input.taskId,
        updatedAt: new Date(),
      })
      .onConflictDoNothing();
    return { ok: true as const };
  }),

  /** Take a task out of the caller's up next. Removing an absent row is a no-op. */
  remove: protectedProcedure.input(membershipInput).mutation(async ({ ctx, input }) => {
    await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
    await ctx.db
      .delete(userTaskUpNext)
      .where(
        and(
          eq(userTaskUpNext.userId, ctx.session.user.id),
          eq(userTaskUpNext.projectId, input.projectId),
          eq(userTaskUpNext.taskId, input.taskId),
        ),
      );
    return { ok: true as const };
  }),
});
