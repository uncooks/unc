import { and, eq } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { documents } from "@/server/db/schema";
import { lockCanvasTasksInTransaction } from "./canvas-lock";

type Tx = Parameters<Parameters<AppDb["transaction"]>[0]>[0];

export class CanvasDocumentOwnerChangedError extends Error {
  constructor() {
    super("canvas document owner changed; retry transaction");
  }
}

/**
 * Discover the owner without row locks, then take the complete Canvas prefix.
 * The callback rechecks ownership after its binding/document locks and throws
 * CanvasDocumentOwnerChangedError to restart without taking a late Canvas lock.
 */
export async function withCanvasDocumentLocks<T>(
  db: AppDb,
  document: { id: string; projectId: string },
  additionalTaskIds: readonly string[],
  run: (tx: Tx, ownerTaskId: string | null) => Promise<T>,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await db.transaction(async (tx) => {
        const [owner] = await tx
          .select({ taskId: documents.taskId })
          .from(documents)
          .where(and(eq(documents.id, document.id), eq(documents.projectId, document.projectId)))
          .limit(1);
        const taskId = owner?.taskId ?? null;
        await lockCanvasTasksInTransaction(tx, [
          ...additionalTaskIds,
          ...(taskId === null ? [] : [taskId]),
        ]);
        return run(tx, taskId);
      });
    } catch (error) {
      if (!(error instanceof CanvasDocumentOwnerChangedError) || attempt >= 2) throw error;
    }
  }
}
