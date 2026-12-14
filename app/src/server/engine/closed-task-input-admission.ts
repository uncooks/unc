import { eq, sql } from "drizzle-orm";
import { taskStates } from "@/server/db/schema";
import type { AppDbOrTx } from "@/server/runtime/session-authority";

/**
 * Which pending inputs a closed task still owes.
 *
 * A completed or cancelled close terminally removes the task's queue under the
 * task-row lock, and dispatch never claims input for a closed task. A row
 * written after that close is owed to nobody. Three closed shapes still have a
 * deliverer:
 *
 * - a failed task (`outcome = 'error'`) keeps its queue for the retry reopen;
 * - a successful close delivers the coordinator's review dream (`memory_review`)
 *   and the terminal memory-repair cycle's notices;
 * - a reopen writes its follow-up inputs before `TaskReopened` projects the
 *   new cycle, so its own transaction admits them.
 */
export interface ClosedTaskInputState {
  phase: string;
  outcome: string | null;
}

/** Kinds a successful close still delivers. */
export const CLOSED_SUCCESS_INPUT_KINDS: ReadonlySet<string> = new Set([
  "memory_review",
  "memory_repair_notice",
]);

export function closedTaskAdmitsPendingInput(
  state: ClosedTaskInputState,
  input: { kind: string; memoryRepair?: boolean; reopening?: boolean },
): boolean {
  if (state.phase !== "closed") return true;
  if (state.outcome === "error") return true;
  if (input.reopening === true) return true;
  return (
    state.outcome === "success" &&
    (input.memoryRepair === true || CLOSED_SUCCESS_INPUT_KINDS.has(input.kind))
  );
}

/**
 * Transaction-local marker naming the tasks this transaction reopens. A
 * savepoint rollback restores it with the writes it covered.
 */
const REOPENING_TASKS_SETTING = "unc.reopening_tasks";

/** Admit inputs for `taskId` written before this transaction's `TaskReopened` projects. */
export async function admitClosedTaskInputsForReopen(tx: AppDbOrTx, taskId: string): Promise<void> {
  await tx.execute(sql`SELECT set_config(${REOPENING_TASKS_SETTING},
    concat_ws(',', nullif(current_setting(${REOPENING_TASKS_SETTING}, true), ''), ${taskId}::text),
    true)`);
}

function reopeningSql(taskId: string) {
  return sql<boolean>`${taskId}::text = ANY(string_to_array(coalesce(current_setting(${REOPENING_TASKS_SETTING}, true), ''), ','))`;
}

/**
 * Reads the admission facts in a statement of its own, issued after the caller
 * holds the task-row lock. READ COMMITTED gives the statement a fresh snapshot,
 * so it sees a close that held the lock first. A read joined to the lock
 * statement would keep that statement's pre-wait snapshot of `task_states`.
 */
export async function readClosedTaskInputState(
  tx: AppDbOrTx,
  taskId: string,
): Promise<(ClosedTaskInputState & { reopening: boolean }) | undefined> {
  const [state] = await tx
    .select({
      phase: taskStates.phase,
      outcome: taskStates.outcome,
      reopening: reopeningSql(taskId),
    })
    .from(taskStates)
    .where(eq(taskStates.taskId, taskId))
    .limit(1);
  return state;
}

/** True when this transaction declared it reopens `taskId`. */
export async function transactionReopensTask(tx: AppDbOrTx, taskId: string): Promise<boolean> {
  const result = await tx.execute<{ reopening: boolean }>(
    sql`SELECT ${reopeningSql(taskId)} AS reopening`,
  );
  return result.rows[0]?.reopening === true;
}
