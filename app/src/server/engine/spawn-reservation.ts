import { and, eq, isNull, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { agents, tasks, taskStates } from "@/server/db/schema";
import type { SessionAuthority } from "@/server/runtime/session-authority";

/** Install accepted-ACK evidence without settling the durable spawn owner. */
export async function recordAcceptedSpawnReservation(
  db: AppDb,
  authority: SessionAuthority,
  owner: {
    taskId: string;
    agentId: number;
    runtimeId: string;
    executionGeneration: number;
    spawnIncarnationId: string;
  },
): Promise<boolean> {
  if (authority.runtimeId !== owner.runtimeId) return false;
  const installed = await authority.runFenced(db, async (tx) => {
    await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(eq(tasks.id, owner.taskId))
      .for(TASK_ROW_LOCK);
    await tx
      .select({ id: taskStates.taskId })
      .from(taskStates)
      .where(eq(taskStates.taskId, owner.taskId))
      .for("update");
    // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Session-fenced transport evidence has no task-entity dependency sources.
    const updated = await tx
      .update(agents)
      .set({
        runtimeSpawnAcceptedIncarnationId: owner.spawnIncarnationId,
        runtimeSpawnAcceptedConnectionSeq: authority.activeConnectionSeq,
      })
      .where(
        and(
          eq(agents.taskId, owner.taskId),
          eq(agents.id, owner.agentId),
          eq(agents.runtimeId, owner.runtimeId),
          eq(agents.executionGeneration, owner.executionGeneration),
          eq(agents.turnIncarnationId, owner.spawnIncarnationId),
          isNull(agents.pid),
          sql`${agents.runtimeSpawnTerminalIncarnationId} IS DISTINCT FROM ${owner.spawnIncarnationId}`,
        ),
      )
      .returning({ id: agents.id });
    return updated.length === 1;
  });
  return installed === true;
}

export const clearedSpawnReservationValues = {
  runtimeSpawnAcceptedIncarnationId: null,
  runtimeSpawnAcceptedConnectionSeq: null,
} as const;

/** Evaluate against the row being reset, before its incarnation/generation changes. */
export function endedSpawnReservationValues(endedIncarnation?: string | null) {
  return {
    ...clearedSpawnReservationValues,
    runtimeSpawnTerminalIncarnationId:
      endedIncarnation === undefined ? sql`${agents.turnIncarnationId}` : endedIncarnation,
  };
}
