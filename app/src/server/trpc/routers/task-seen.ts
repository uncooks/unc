import { taskVisibleToUserSql } from "@/server/db/task-visibility";
import { and, eq, isNull, or, sql } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import type { Tx } from "@/server/task-state/tx";
import type { AppDb } from "@/server/db/client";
import { taskStates, tasks, userTaskSeen } from "@/server/db/schema";
import { getProjectForUser } from "@/server/trpc/access";
import { router } from "@/server/trpc/init";
import { taskProtectedProcedure as protectedProcedure } from "@/server/trpc/task-procedure";

/**
 * Record that `userId` has seen `taskId` at `tasks.text_seq` value `seq`.
 * The stored value only moves forward, and never past the task's current
 * `text_seq`, so a client holding a stale or forged number cannot mark text it
 * has not been shown.
 */
export async function markTaskSeen(
  db: AppDb | Tx,
  input: { userId: string; taskId: string; seq: number; textSeq: number },
): Promise<void> {
  const seenSeq = Math.min(input.seq, input.textSeq);
  await db
    .insert(userTaskSeen)
    .values({ userId: input.userId, taskId: input.taskId, seenSeq, updatedAt: new Date() })
    .onConflictDoUpdate({
      target: [userTaskSeen.userId, userTaskSeen.taskId],
      set: {
        seenSeq: sql`GREATEST(${userTaskSeen.seenSeq}, excluded.seen_seq)`,
        updatedAt: new Date(),
      },
    });
}

/**
 * Per-user seen state for backlog drafts (`user_task_seen`). A `setup` task
 * reads as unseen in the Tasks pane when the caller has no row for it, or when
 * its `text_seq` moved past the stored `seen_seq` (see `lib/task-unseen.ts`).
 * Opening the task page marks it; tooltips and drawers do not.
 */
export const taskSeenRouter = router({
  /** The caller's seen rows for this project's `setup` tasks. */
  list: protectedProcedure
    .input(z.object({ projectId: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      return ctx.db
        .select({ taskId: userTaskSeen.taskId, seenSeq: userTaskSeen.seenSeq })
        .from(userTaskSeen)
        .innerJoin(tasks, eq(tasks.id, userTaskSeen.taskId))
        .leftJoin(taskStates, eq(taskStates.taskId, tasks.id))
        .where(
          and(
            eq(userTaskSeen.userId, ctx.session.user.id),
            taskVisibleToUserSql(ctx.session.user.id),
            eq(tasks.projectId, input.projectId),
            or(isNull(taskStates.taskId), eq(taskStates.phase, "setup")),
          ),
        );
    }),

  mark: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        taskId: z.string().min(1),
        seq: z.number().int().nonnegative(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const [task] = await ctx.db
        .select({ textSeq: tasks.textSeq })
        .from(tasks)
        .where(
          and(
            taskVisibleToUserSql(ctx.session.user.id),
            eq(tasks.id, input.taskId),
            eq(tasks.projectId, input.projectId),
          ),
        )
        .limit(1);
      if (!task) throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
      await markTaskSeen(ctx.db, {
        userId: ctx.session.user.id,
        taskId: input.taskId,
        seq: input.seq,
        textSeq: task.textSeq,
      });
      return { ok: true as const };
    }),
});
