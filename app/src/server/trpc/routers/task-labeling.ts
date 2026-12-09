import { taskVisibleToUserSql } from "@/server/db/task-visibility";
import { and, eq, sql } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { taskLabels, tasks, userTaskUpNext } from "@/server/db/schema";
import { commitOptionalTaskCardMutation } from "@/server/task-state/card-publication";
import { TASK_BRIEF_EXCERPT_MAX_LENGTH } from "@/server/task-state/entity-recompute";
import { getProjectForUser } from "@/server/trpc/access";
import { router } from "@/server/trpc/init";
import { taskProtectedProcedure as protectedProcedure } from "@/server/trpc/task-procedure";

/** Deepest ancestor `task.relatedChain` walks to. A longer chain is cut there. */
export const RELATED_CHAIN_MAX_DEPTH = 64;

export interface RelatedChainLink {
  id: string;
  projectId: string;
  number: number;
  title: string;
  briefExcerpt: string | null;
}

class LabelGoneError extends Error {}

/**
 * Task procedures for the Tasks pane's backlog groups and related chain,
 * spread into `taskRouter`.
 */
export const taskLabelingRouter = router({
  /**
   * Set or clear a regular or goal task's backlog label.
   *
   * Lock order is label (`FOR SHARE`), then task, then the card counter, the
   * order `taskLabel.delete` takes, so the two never deadlock. With
   * `leaveUpNext` the caller's manual up-next row for the task goes in the same
   * transaction: a drag from Up next into a backlog group is one write, and a
   * refused label write keeps the task in Up next.
   */
  setLabel: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        taskId: z.string().min(1),
        labelId: z.string().min(1).nullable(),
        leaveUpNext: z.boolean().optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const [task] = await ctx.db
        .select({ kind: tasks.kind })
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
      if (task.kind !== "regular" && task.kind !== "goal") {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `${task.kind} tasks cannot take a label; only regular and goal tasks can`,
        });
      }
      const labelId = input.labelId;
      try {
        const result = await commitOptionalTaskCardMutation(
          ctx.db,
          {
            taskId: input.taskId,
            projectId: input.projectId,
            writerKind: "task",
            entitySources: ["tasks.label"],
            signals: [{ tag: "taskChanged" }],
            beforeTaskLock: async (tx) => {
              if (labelId === null) return;
              const [label] = await tx
                .select({ id: taskLabels.id })
                .from(taskLabels)
                .where(and(eq(taskLabels.id, labelId), eq(taskLabels.projectId, input.projectId)))
                .limit(1)
                .for("share");
              if (!label) throw new LabelGoneError();
            },
          },
          async (tx) => {
            if (input.leaveUpNext) {
              await tx
                .delete(userTaskUpNext)
                .where(
                  and(
                    eq(userTaskUpNext.userId, ctx.session.user.id),
                    eq(userTaskUpNext.projectId, input.projectId),
                    eq(userTaskUpNext.taskId, input.taskId),
                  ),
                );
            }
            const updated = await tx
              .update(tasks)
              .set({ labelId })
              .where(
                and(
                  eq(tasks.id, input.taskId),
                  eq(tasks.projectId, input.projectId),
                  labelId === null
                    ? sql`${tasks.labelId} IS NOT NULL`
                    : sql`${tasks.labelId} IS DISTINCT FROM ${labelId}`,
                ),
              )
              .returning({ id: tasks.id });
            return { changed: updated.length > 0, value: undefined };
          },
        );
        return { changed: result.changed };
      } catch (error) {
        if (error instanceof LabelGoneError) {
          throw new TRPCError({ code: "NOT_FOUND", message: "Label not found" });
        }
        throw error;
      }
    }),

  /**
   * The task's related ancestors, nearest first, for the row tooltip, the task
   * setup view and the task drawer. The walk follows `related_task_id`, stops
   * at a missing link, a cycle, the first ancestor outside the task's account,
   * or `RELATED_CHAIN_MAX_DEPTH`. Archived ancestors are included.
   */
  relatedChain: protectedProcedure
    .input(z.object({ projectId: z.string().min(1), taskId: z.string().min(1) }))
    .query(async ({ ctx, input }): Promise<RelatedChainLink[]> => {
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const result = await ctx.db.execute<{
        id: string;
        project_id: string;
        number: number;
        title: string;
        brief_excerpt: string | null;
      }>(sql`
        WITH RECURSIVE chain(id, project_id, number, title, brief, related_task_id, depth, path) AS (
          SELECT parent.id, parent.project_id, parent.number, parent.title, parent.brief,
                 parent.related_task_id, 1, ARRAY[start.id, parent.id]
          FROM tasks start
          JOIN tasks parent ON parent.id = start.related_task_id
          JOIN projects parent_project ON parent_project.id = parent.project_id
          WHERE start.id = ${input.taskId}
            AND start.project_id = ${input.projectId}
            AND parent_project.account_id = ${project.accountId}
            AND ${taskVisibleToUserSql(ctx.session.user.id, { kind: sql`parent.kind`, workflowId: sql`parent.workflow_id`, createdBy: sql`parent.created_by` })}
          UNION ALL
          SELECT parent.id, parent.project_id, parent.number, parent.title, parent.brief,
                 parent.related_task_id, chain.depth + 1, chain.path || parent.id
          FROM chain
          JOIN tasks parent ON parent.id = chain.related_task_id
          JOIN projects parent_project ON parent_project.id = parent.project_id
          WHERE chain.depth < ${RELATED_CHAIN_MAX_DEPTH}
            AND parent_project.account_id = ${project.accountId}
            AND ${taskVisibleToUserSql(ctx.session.user.id, { kind: sql`parent.kind`, workflowId: sql`parent.workflow_id`, createdBy: sql`parent.created_by` })}
            AND NOT (parent.id = ANY(chain.path))
        )
        SELECT id, project_id, number, title,
               NULLIF(left(btrim(brief), ${TASK_BRIEF_EXCERPT_MAX_LENGTH}), '') AS brief_excerpt
        FROM chain
        ORDER BY depth
      `);
      return result.rows.map((row) => ({
        id: row.id,
        projectId: row.project_id,
        number: row.number,
        title: row.title,
        briefExcerpt: row.brief_excerpt,
      }));
    }),
});
