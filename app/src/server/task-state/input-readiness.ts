import { sql, type SQL } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { taskExecutionUnpausedSql, type TaskPauseApplicability } from "./pause-policy";
import type { Tx } from "./tx";

/** A resumed task may still owe exact predecessor stop and successor spawn evidence. */
export function taskInputExecutionReadySql(
  input: TaskPauseApplicability & { agentId: SQL },
): SQL<boolean> {
  return sql<boolean>`(${taskExecutionUnpausedSql(input)}) AND NOT EXISTS (
    SELECT 1 FROM task_agent_resume_owners input_resume_owner
    WHERE input_resume_owner.agent_id=${input.agentId}
      AND input_resume_owner.state IN ('admitted','launching')
  )`;
}

/** Final callers re-read after holding the exact agent lock shared by resume settlement. */
export async function readTaskInputExecutionBlocked(
  db: AppDb | Tx,
  input: { taskId: string; agentId: number; sourceTaskId?: string },
): Promise<boolean> {
  const [row] = (
    await db.execute<{ ready: boolean }>(
      sql`SELECT ${taskInputExecutionReadySql({
        taskId: sql`${input.taskId}`,
        agentId: sql`${input.agentId}`,
        ...(input.sourceTaskId === undefined ? {} : { sourceTaskId: sql`${input.sourceTaskId}` }),
      })} AS ready`,
    )
  ).rows;
  return row?.ready !== true;
}
