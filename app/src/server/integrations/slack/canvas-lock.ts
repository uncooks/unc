import { sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";

type Tx = Parameters<Parameters<AppDb["transaction"]>[0]>[0];

const CANVAS_LOCK_NAMESPACE = 0x43414e56;

export async function lockCanvasTaskInTransaction(tx: Tx, taskId: string): Promise<void> {
  // Global ordering rule: acquire this advisory lock before any FOR UPDATE or
  // write on tasks/documents in the same transaction.
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${taskId}::text, ${CANVAS_LOCK_NAMESPACE}::bigint))`,
  );
}

/** Acquire task-scoped canvas locks in one stable order inside the caller's transaction. */
export async function lockCanvasTasksInTransaction(
  tx: Tx,
  taskIds: readonly string[],
): Promise<void> {
  for (const taskId of [...new Set(taskIds)].sort()) {
    await lockCanvasTaskInTransaction(tx, taskId);
  }
}

export async function tryLockCanvasTasksInTransaction(tx: Tx, taskIds: readonly string[]) {
  for (const id of [...new Set(taskIds)].sort()) {
    const result = await tx.execute<{ held: boolean }>(
      sql`select pg_try_advisory_xact_lock(hashtextextended(${id}::text, ${CANVAS_LOCK_NAMESPACE}::bigint)) held`,
    );
    if (!result.rows[0]?.held) return false;
  }
  return true;
}

/** Acquire a deterministic set of locks for bulk channel/binding transitions. */
export async function withCanvasTaskLocks<T>(
  db: AppDb,
  taskIds: readonly string[],
  run: (tx: Tx) => Promise<T>,
): Promise<T> {
  return db.transaction(async (tx) => {
    await lockCanvasTasksInTransaction(tx, taskIds);
    return run(tx);
  });
}
