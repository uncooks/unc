import type { PgColumn } from "drizzle-orm/pg-core";
import { and, eq, inArray, sql, getTableName, getColumnTable, type Table } from "drizzle-orm";
import { taskEffects, taskStates } from "@/server/db/schema";
import type { AppDbOrTx } from "@/server/runtime/session-authority";

/** Task locks serialize this read with acceptance arming and replacement claims. */
export async function activeConversationBranchRollover(db: AppDbOrTx, taskId: string) {
  const [effect] = await db
    .select({ effect: taskEffects })
    .from(taskEffects)
    .innerJoin(
      taskStates,
      and(
        eq(taskStates.taskId, taskEffects.taskId),
        eq(taskStates.cycle, taskEffects.originCycle),
        inArray(taskStates.phase, ["execute", "assess"]),
      ),
    )
    .where(
      and(
        eq(taskEffects.taskId, taskId),
        eq(taskEffects.effectKind, "conversation_branch_rollover"),
        inArray(taskEffects.state, ["pending", "leased", "ambiguous", "dead"]),
      ),
    )
    .limit(1);
  return effect?.effect ?? null;
}

/** Task locks must precede the owner read used as a dispatch fence. */
export function activeConversationBranchRolloverIdSql(taskId: PgColumn) {
  return sql<string | null>`(
    SELECT rollover_effect.id FROM task_effects rollover_effect
    INNER JOIN task_states rollover_state
      ON rollover_state.task_id = rollover_effect.task_id
      AND rollover_state.cycle = rollover_effect.origin_cycle
      AND rollover_state.phase IN ('execute', 'assess')
    WHERE rollover_effect.task_id = ${sql.identifier(getTableName(getColumnTable<Table>(taskId)))}.${sql.identifier(taskId.name)}
      AND rollover_effect.effect_kind = 'conversation_branch_rollover'
      AND rollover_effect.state IN ('pending', 'leased', 'ambiguous', 'dead')
    LIMIT 1
  )`;
}

/** Snapshot hint; locked dispatch fences revalidate before any send. */
export function activeConversationBranchRolloverSql(taskId: PgColumn) {
  return sql<boolean>`${activeConversationBranchRolloverIdSql(taskId)} IS NOT NULL`;
}

export const ROLLOVER_REPOSITORY_ERROR =
  "Branch rollover paused. Restore the original repository and saved base branch.";
