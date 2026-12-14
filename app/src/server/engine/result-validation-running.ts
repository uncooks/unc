import { and, eq } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { validationRounds } from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";

/**
 * The task's Result validation round that is still running, if any. It is the
 * same fact as the task state's `activeResultValidationRoundId`. `openRound`
 * inserts the row under the task and task-state locks, so a reader holding those
 * locks sees every admitted round.
 */
export async function runningResultValidationRoundId(
  db: AppDb | Tx,
  taskId: string,
): Promise<string | null> {
  const [round] = await db
    .select({ id: validationRounds.id })
    .from(validationRounds)
    .where(
      and(
        eq(validationRounds.taskId, taskId),
        eq(validationRounds.targetKind, "result"),
        eq(validationRounds.status, "running"),
      ),
    )
    .limit(1);
  return round?.id ?? null;
}
