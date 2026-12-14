import { and as drizzleOrmAnd, inArray, eq, sql } from "drizzle-orm";

import { events as schemaEvents, tasks, projects, memoryStages } from "@/server/db/schema";

import { createHash } from "node:crypto";
import { insertTaskEventRow } from "../events";

import type { AppDbOrTx } from "@/server/runtime/session-authority";

/** A proposal never grants access to a more restricted destination or conflict snapshot. */
export function stageDisclosureVisibility(alias = "memory_stages") {
  const column = (name: string) => sql`${sql.identifier(alias)}.${sql.identifier(name)}`;
  return sql<number>`(${column("visibility")} & coalesce((${column("conflict")}->'current'->>'visibility')::integer, ${column("visibility")})
    & coalesce((SELECT restricted.visibility FROM public.memories restricted
      WHERE restricted.id = ${column("memory_id")}), ${column("visibility")}))`;
}

export async function canDiscloseMemoryStage(db: AppDbOrTx, stageId: string, bit: number) {
  const [row] = await db
    .select({ visibility: stageDisclosureVisibility() })
    .from(memoryStages)
    .where(eq(memoryStages.id, stageId));
  return row !== undefined && (row.visibility & bit) !== 0;
}

export const MANAGER_MEMORY_REPAIR_REQUIRED = "Manager repair required";

/** Caller holds the owner task lock; only refs and a manager instruction enter the transcript. */
export async function handOffRestrictedMemoryRepair(
  db: import("@/server/task-state/tx").Tx,
  taskId: string,
): Promise<boolean> {
  const heads = await db
    .select({
      id: memoryStages.id,
      revision: memoryStages.revision,
      visibility: stageDisclosureVisibility(),
    })
    .from(memoryStages)
    .where(
      drizzleOrmAnd(
        eq(memoryStages.ownerTaskId, taskId),
        inArray(memoryStages.status, ["conflict"]),
      ),
    );
  const restricted = heads.filter((head) => (head.visibility & 2) === 0);
  if (!restricted.length) return false;
  const [task] = await db
    .select({ number: tasks.number, slug: projects.slug })
    .from(tasks)
    .innerJoin(projects, eq(tasks.projectId, projects.id))
    .where(eq(tasks.id, taskId));
  if (!task) return true;

  const commandId = `manager-memory-repair:${createHash("sha256")
    .update(JSON.stringify(restricted.map(({ id, revision }) => [id, revision]).sort()))
    .digest("hex")}`;
  const [prior] = await db
    .select({ id: schemaEvents.id })
    .from(schemaEvents)
    .where(
      drizzleOrmAnd(
        eq(schemaEvents.taskId, taskId),
        sql`${schemaEvents.payload}->>'commandId' = ${commandId}`,
      ),
    )
    .limit(1);
  if (!prior) {
    await insertTaskEventRow(db, {
      taskId,
      agentId: null,
      eventType: "SystemInput",
      source: "system",
      payload: {
        type: "SystemInput",
        kind: "memory_repair_notice",
        commandId,
        text: `${MANAGER_MEMORY_REPAIR_REQUIRED}. Open the project manager chat and ask it to run repair_memory_conflict for unc://${task.slug}/task/${String(task.number)} (list, get, then resolve with the exact versions). The task retains the repair; no restricted content is sent to its coordinator.`,
      },
    });
  }
  return true;
}
