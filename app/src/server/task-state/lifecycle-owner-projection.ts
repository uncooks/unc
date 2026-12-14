import { and, eq, inArray } from "drizzle-orm";
import { agents, taskStates } from "@/server/db/schema";
import type { LockedTaskRow } from "@/server/task-state/owners";
import type { TaskOwnerMutation } from "@/server/task-state/owner-mutations";
import { taskStateFromRow, type TaskStateProjection } from "@/server/task-state/row";
import type { Tx } from "@/server/task-state/tx";

export interface LockedLifecycleOwnerProjection {
  task: LockedTaskRow;
  state: TaskStateProjection;
  agentIds: readonly number[];
}

function uniqueAgentIds(values: readonly number[]): number[] {
  return [...new Set(values)].sort((left, right) => left - right);
}

/** Lock only agent owners named by this lifecycle fact. */
export async function lockLifecycleOwnerProjection(
  tx: Tx,
  task: LockedTaskRow,
  stateRow: typeof taskStates.$inferSelect,
  ownerMutations: readonly TaskOwnerMutation[],
  exactAgentIds: readonly number[] = [],
  agentsAlreadyLocked = false,
): Promise<LockedLifecycleOwnerProjection> {
  const state = taskStateFromRow(stateRow);
  const agentIds = uniqueAgentIds([
    ...exactAgentIds,
    ...ownerMutations.flatMap((mutation) =>
      mutation.ownerKind === "agent" ? [mutation.ownerId] : [],
    ),
  ]);
  if (agentIds.length > 0 && !agentsAlreadyLocked) {
    await tx
      .select({ id: agents.id })
      .from(agents)
      .where(and(eq(agents.taskId, task.id), inArray(agents.id, agentIds)))
      .orderBy(agents.id)
      .for("update");
  }
  return { task, state, agentIds };
}
