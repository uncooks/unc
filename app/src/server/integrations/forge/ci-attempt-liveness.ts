import { and, eq, inArray, sql, type SQL } from "drizzle-orm";
import { taskResults, tasks } from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";

interface CiAttemptLink {
  attemptId: string;
  taskId: string;
  projectId: string;
}

/** Current submitted attempt at this head; the caller has checked task/phase. */
export function liveCiAttemptForOpenTaskSql(
  attemptId: SQL,
  taskId: SQL,
  headSha: SQL,
): SQL<boolean> {
  const attempt = sql`ci_attempt.id`;
  return sql<boolean>`EXISTS (
    SELECT 1 FROM result_attempts ci_attempt
    JOIN LATERAL (
      SELECT 1 FROM task_results ci_result
      WHERE ci_result.id = ci_attempt.result_id AND ci_result.task_id = ${taskId}
        AND ci_result.current_attempt_id = ${attempt} AND ci_result.state = 'open'
      OFFSET 0
    ) current_result ON true
    WHERE ${attempt} = ${attemptId} AND ci_attempt.task_id = ${taskId}
      AND ci_attempt.state = 'submitted'
      AND (
        EXISTS (SELECT 1 FROM result_items ci_item
          WHERE ci_item.attempt_id = ${attempt} AND ci_item.role = 'primary'
            AND ci_item.snapshot_head_sha = ${headSha} OFFSET 0)
        OR EXISTS (SELECT 1 FROM result_attempt_publications ci_publication
          WHERE ci_publication.attempt_id = ${attempt} AND ci_publication.task_id = ${taskId}
            AND ci_publication.submitted_head_sha = ${headSha} OFFSET 0)
      )
    OFFSET 0
  )`;
}

/** A live owner is the current submitted attempt of an open Result at this exact head. */
export function liveCiAttemptSql(
  link: Record<keyof CiAttemptLink, SQL>,
  headSha: SQL,
): SQL<boolean> {
  return sql<boolean>`EXISTS (
    SELECT 1 FROM tasks ci_task
    JOIN task_states ci_state ON ci_state.task_id = ci_task.id
    WHERE ci_task.id = ${link.taskId} AND ci_task.project_id = ${link.projectId}
      AND ci_state.phase <> 'closed'
      AND ${liveCiAttemptForOpenTaskSql(link.attemptId, sql`ci_task.id`, headSha)}
  )`;
}

export async function filterLiveCiAttempts(
  tx: Tx,
  links: CiAttemptLink[],
  headSha: string,
): Promise<CiAttemptLink[]> {
  if (!links.length) return [];
  return (
    await tx.execute<{ link: CiAttemptLink }>(sql`
      SELECT pending.link FROM jsonb_array_elements(${JSON.stringify(links)}::jsonb)
        WITH ORDINALITY AS pending(link, idx)
      WHERE ${liveCiAttemptSql(
        {
          attemptId: sql`pending.link->>'attemptId'`,
          taskId: sql`pending.link->>'taskId'`,
          projectId: sql`pending.link->>'projectId'`,
        },
        sql`${headSha}`,
      )}
      ORDER BY pending.idx
    `)
  ).rows.map(({ link }) => link);
}

export async function submittedHeadAttempts(
  tx: Tx,
  headSha: string,
  projectIds: string[],
  taskId?: string,
): Promise<CiAttemptLink[]> {
  if (!projectIds.length) return [];
  const rows = await tx
    .select({
      taskId: taskResults.taskId,
      projectId: tasks.projectId,
      attemptId: taskResults.currentAttemptId,
    })
    .from(taskResults)
    .innerJoin(tasks, eq(tasks.id, taskResults.taskId))
    .where(
      and(
        inArray(tasks.projectId, projectIds),
        taskId ? eq(tasks.id, taskId) : undefined,
        liveCiAttemptSql(
          {
            attemptId: sql`${taskResults.currentAttemptId}`,
            taskId: sql`${taskResults.taskId}`,
            projectId: sql`${tasks.projectId}`,
          },
          sql`${headSha}`,
        ),
      ),
    );
  return rows.flatMap((row) => (row.attemptId ? [{ ...row, attemptId: row.attemptId }] : []));
}
