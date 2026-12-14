import { and, eq, max, sql } from "drizzle-orm";
import { OwnerContext } from "@/server/task-state/owner-context";
import { plans, taskPlanCycleClaims } from "@/server/db/schema";
import { allocateTaskOwnedProjectSerial } from "@/server/engine/serials";
import type { AppDb } from "@/server/db/client";
import type { Tx } from "@/server/task-state/tx";

type Db = AppDb | Tx;

/** Create a cycle claim after the caller has locked its task owner row. */
export async function ensureTaskPlanCycleClaimTx(
  tx: Db,
  taskId: string,
  cycle: number,
  createdAt = new Date(),
): Promise<boolean> {
  const owner = OwnerContext.bound(tx)?.held(tx, "task", taskId, {
    lock: "share",
    fields: ["projectId"],
  });
  if (owner) {
    // The exact task owner serializes the existence check with claim creation;
    // the project counter follows that owner and is untouched on replay.
    const result = await tx.execute<{ number: number }>(sql`
      WITH allocated AS (
        INSERT INTO project_serials (project_id, kind, value)
        SELECT ${owner.projectId}, 'plan', 1
        WHERE NOT EXISTS (SELECT 1 FROM task_plan_cycle_claims
          WHERE task_id = ${taskId} AND cycle = ${cycle})
        ON CONFLICT (project_id, kind) DO UPDATE SET value = project_serials.value + 1
        RETURNING value
      )
      INSERT INTO task_plan_cycle_claims (project_id, number, task_id, cycle, created_at)
      SELECT ${owner.projectId}, value, ${taskId}, ${cycle}, ${createdAt} FROM allocated
      ON CONFLICT DO NOTHING RETURNING number
    `);
    return result.rows.length > 0;
  }
  const [claim] = await tx
    .select({ cycle: taskPlanCycleClaims.cycle })
    .from(taskPlanCycleClaims)
    .where(and(eq(taskPlanCycleClaims.taskId, taskId), eq(taskPlanCycleClaims.cycle, cycle)))
    .limit(1);
  if (claim) return false;
  const serial = await allocateTaskOwnedProjectSerial(tx, taskId, "plan");
  const [inserted] = await tx
    .insert(taskPlanCycleClaims)
    .values({
      projectId: serial.projectId,
      number: serial.number,
      taskId,
      cycle,
      createdAt,
    })
    .onConflictDoNothing()
    .returning();
  return inserted !== undefined;
}

/** Allocate the next revision after the caller has locked its task owner row. */
export async function nextTaskPlanRevisionTx(
  tx: Db,
  taskId: string,
  cycle: number,
): Promise<number> {
  const [latest] = await tx
    .select({ revision: max(plans.revision) })
    .from(plans)
    .where(and(eq(plans.taskId, taskId), eq(plans.cycle, cycle)));
  return (latest?.revision ?? 0) + 1;
}
