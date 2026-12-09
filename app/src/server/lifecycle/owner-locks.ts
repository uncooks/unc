import { eq } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { agents, type tasks, type taskStates } from "@/server/db/schema";
import {
  heldTaskStateOwner,
  lockTaskOwner,
  lockTaskStateOwner,
  type OwnerContext,
  type TaskStateOwner,
} from "@/server/task-state/owner-context";
import type { Tx } from "@/server/task-state/tx";

declare const lifecycleTaskPrefixBrand: unique symbol;

export interface LockedLifecycleTaskPrefix {
  readonly taskId: string;
  readonly taskCycle?: number;
  readonly transaction: Tx;
  readonly [lifecycleTaskPrefixBrand]: true;
}

/** Caller holds these exact task and task-state rows in this transaction. */
export function lifecycleTaskPrefixFromLockedRows(
  tx: Tx,
  task: Pick<typeof tasks.$inferSelect, "id">,
  state: Pick<typeof taskStates.$inferSelect, "taskId"> &
    Partial<Pick<typeof taskStates.$inferSelect, "cycle">>,
): LockedLifecycleTaskPrefix {
  if (task.id !== state.taskId) throw new Error("Lifecycle task prefix rows do not match");
  return {
    taskId: task.id,
    transaction: tx,
    ...(state.cycle === undefined ? {} : { taskCycle: state.cycle }),
  } as LockedLifecycleTaskPrefix;
}

/**
 * Lifecycle producers share task → task-state → agent ownership with terminal
 * and wake writers. Returns the task-state row held FOR UPDATE (null when agent
 * creation precedes the initial projection), or undefined when the task is gone.
 * With a context, rows it already holds at these modes are not re-locked.
 */
export async function lockLifecycleTaskPrefixState(
  tx: Tx,
  taskId: string,
  owners?: OwnerContext,
): Promise<{ state: TaskStateOwner | null } | undefined> {
  if (
    !owners?.held(tx, "task", taskId, { lock: "no_key_update", fields: ["id"] }) &&
    !(await lockTaskOwner(tx, owners, taskId, "no_key_update"))
  )
    return undefined;
  const state =
    heldTaskStateOwner(tx, owners, taskId, "update") ??
    (await lockTaskStateOwner(tx, owners, taskId, "update"));
  return { state };
}

export async function lockLifecycleTaskPrefix(
  tx: Tx,
  taskId: string,
  owners?: OwnerContext,
): Promise<boolean> {
  return (await lockLifecycleTaskPrefixState(tx, taskId, owners)) !== undefined;
}

class AgentTaskMappingMovedError extends Error {}

/** Discover without locks, then reverify under the complete prefix; retry a moved mapping once. */
export async function withAgentLifecycleOwner<T>(
  db: AppDb,
  agentId: number,
  work: (tx: Tx, agent: typeof agents.$inferSelect) => Promise<T>,
): Promise<T | null> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const [identity] = await db
      .select({ taskId: agents.taskId })
      .from(agents)
      .where(eq(agents.id, agentId))
      .limit(1);
    if (!identity) return null;
    try {
      return await db.transaction(async (tx) => {
        if (!(await lockLifecycleTaskPrefix(tx, identity.taskId))) return null;
        const [agent] = await tx
          .select()
          .from(agents)
          .where(eq(agents.id, agentId))
          .for("update")
          .limit(1);
        if (!agent) return null;
        if (agent.taskId !== identity.taskId) throw new AgentTaskMappingMovedError();
        return work(tx, agent);
      });
    } catch (error) {
      if (!(error instanceof AgentTaskMappingMovedError)) throw error;
    }
  }
  return null;
}
