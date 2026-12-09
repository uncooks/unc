import type { AppDb } from "@/server/db/client";
import { hasDispatchCollection } from "@/server/scheduler/dispatch-collection";
import type { Tx } from "@/server/task-state/tx";
import type { RuntimeSessionAdmission } from "./session-authority";
import type { RuntimeCapacityRow } from "@/server/task-state/runtime-capacity";
import { projects, tasks, type agents, type taskStates } from "@/server/db/schema";

/** The task columns runtime signal handlers read from their locked owner row. */
export const runtimeSignalTaskSelect = {
  id: tasks.id,
  projectId: tasks.projectId,
  goalTaskId: tasks.goalTaskId,
  codeTarget: tasks.codeTarget,
  kind: tasks.kind,
  baseBranch: tasks.baseBranch,
  requirePlanApproval: tasks.requirePlanApproval,
  errorArchivedAt: tasks.errorArchivedAt,
  runtimeId: tasks.runtimeId,
  workflowId: tasks.workflowId,
  cardChangeSeq: tasks.cardChangeSeq,
  redNotifiedAt: tasks.redNotifiedAt,
};
/** The project columns runtime signal handlers read. */
export const runtimeSignalProjectSelect = {
  id: projects.id,
  accountId: projects.accountId,
  defaultBranch: projects.defaultBranch,
};

/** Fresh owner rows held by this receipt attempt, never a socket cache. */
export interface RuntimeSignalLifecycleOwnerRows {
  /** Exact receipt transaction, or its currently executing child savepoint. */
  transaction: Tx;
  usable: boolean;
  /** Held FOR NO KEY UPDATE; receipts never hold their task KEY SHARE. */
  task: Pick<typeof tasks.$inferSelect, keyof typeof runtimeSignalTaskSelect>;
  state: typeof taskStates.$inferSelect;
  agent: typeof agents.$inferSelect;
}

export interface RuntimeSignalOwnerRows extends RuntimeSignalLifecycleOwnerRows {
  runtime?: RuntimeCapacityRow;
  admittedSession?: RuntimeSessionAdmission;
  project: Pick<typeof projects.$inferSelect, keyof typeof runtimeSignalProjectSelect>;
}

export function usableRuntimeSignalOwners(
  tx: Tx,
  rows: RuntimeSignalLifecycleOwnerRows | undefined,
): rows is RuntimeSignalLifecycleOwnerRows {
  return rows?.usable === true && rows.transaction === tx && hasDispatchCollection(tx);
}

/** The caller opens a child of the receipt; only that callback can use its inherited locks. */
export function withRuntimeSignalOwnerSavepoint<T>(
  db: AppDb,
  rows: RuntimeSignalLifecycleOwnerRows | undefined,
  fn: (tx: Tx) => Promise<T>,
): Promise<T> {
  return db.transaction(async (tx) => {
    const parent = rows?.transaction;
    const inherited = Object.is(parent, db) && hasDispatchCollection(db);
    if (rows && inherited) rows.transaction = tx;
    try {
      return await fn(tx);
    } catch (error) {
      if (rows && inherited) rows.usable = false;
      throw error;
    } finally {
      if (rows && inherited && parent) rows.transaction = parent;
    }
  });
}
