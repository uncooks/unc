import { getCoordinatorAgentForTask } from "@/server/engine/coordinator";
import { lockGoalChildParentRows } from "@/server/engine/goal-child-locks";
import { and, eq, inArray, or } from "drizzle-orm";
import { taskStates, tasks } from "@/server/db/schema";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { parentFirstTaskOrder, rootCollabTaskSql } from "@/server/task-state/task-batch-locks";
import {
  readTaskExecutionPaused,
  readTaskPauseApplicabilityTaskIds,
} from "@/server/task-state/pause-policy";
import { McpToolError } from "@/server/engine/mcp-tool-error";
import type { ResolvedMcpSession } from "./session";
import { mcpToolBlockedByPause, taskPausedToolError } from "./pause-gate";

export interface McpPauseOwner {
  taskId: string;
  agentId: number;
}

/** Task-only background completion has no agent-generation authority to acquire. */
type PauseTaskOwner = Pick<McpPauseOwner, "taskId"> & Partial<Pick<McpPauseOwner, "agentId">>;

/** A grown owner set must be rediscovered in a fresh outer transaction. */
export class McpPauseScopeChangedError extends McpToolError {
  constructor() {
    super("Task pause applicability changed; retry the operation.");
  }
}

/** Acquire policy task/goalie prefixes after the caller's runtime authority/capacity prefix. */
export async function lockMcpPauseTaskOwners(
  tx: AppDbOrTx,
  owner: PauseTaskOwner,
  extraTaskIds: readonly string[] = [],
  options: { recheck?: boolean; deferSingleTaskLocks?: boolean } = {},
): Promise<readonly string[]> {
  const taskIds = await readTaskPauseApplicabilityTaskIds(tx, owner);
  const ids = [...new Set([...taskIds, ...extraTaskIds])];
  // The generic fence immediately acquires this task/state itself. Treat the
  // advisory single-task set only as a hypothesis; its post-agent recheck
  // retries on any newly discovered parent instead of acquiring it late.
  if (options.deferSingleTaskLocks && ids.length === 1 && ids[0] === owner.taskId) return ids;
  if (ids.length > 0) {
    // A single task has no parent/child ordering edge. Cross-task scopes
    // lock root collabs, then every goal's state/goalie prefix, before any child task.
    if (ids.length > 1) {
      const ordered = await tx
        .select({ id: tasks.id, kind: tasks.kind })
        .from(tasks)
        .where(and(inArray(tasks.id, ids), or(rootCollabTaskSql(), eq(tasks.kind, "goal"))))
        .orderBy(...parentFirstTaskOrder);
      const collabIds = ordered.filter((task) => task.kind === "collab").map((task) => task.id);
      if (collabIds.length > 0)
        await tx
          .select({ id: tasks.id })
          .from(tasks)
          .where(and(inArray(tasks.id, collabIds), rootCollabTaskSql()))
          .orderBy(...parentFirstTaskOrder)
          .for(TASK_ROW_LOCK);
      for (const task of ordered) {
        if (task.kind !== "goal") continue;
        const goalie = await getCoordinatorAgentForTask(tx, task.id);
        await lockGoalChildParentRows(tx, {
          goalTaskId: task.id,
          goalieAgentId: goalie?.id ?? null,
        });
      }
    }
    // Do not mint child-entry receipts: each domain writer supplies its own
    // authority prefix before entering this shared fence.
    const held = await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(inArray(tasks.id, ids))
      .orderBy(...parentFirstTaskOrder)
      .for(TASK_ROW_LOCK);
    for (const row of held) {
      await tx
        .select({ taskId: taskStates.taskId })
        .from(taskStates)
        .where(eq(taskStates.taskId, row.id))
        .for("update");
    }
  }
  if (options.recheck !== false) await assertMcpPauseOwnerSetHeld(tx, owner, ids);
  return ids;
}

export async function assertMcpPauseOwnerSetHeld(
  db: AppDbOrTx,
  owner: PauseTaskOwner,
  heldTaskIds: readonly string[],
): Promise<void> {
  const held = new Set(heldTaskIds);
  const current = await readTaskPauseApplicabilityTaskIds(db, owner);
  if (current.some((id) => !held.has(id))) throw new McpPauseScopeChangedError();
}

export async function assertMcpExecutionUnpaused(
  db: AppDbOrTx,
  session: Pick<ResolvedMcpSession, "taskId" | "agentId" | "role" | "isGoalie">,
  toolName: string,
): Promise<void> {
  if (mcpToolBlockedByPause(toolName) && (await readTaskExecutionPaused(db, session)))
    throw new McpToolError(taskPausedToolError(session));
}

/** Retry only after the caller has rolled the complete owner transaction back. */
export async function withMcpPauseScopeRetry<T>(run: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await run();
    } catch (error) {
      if (!(error instanceof McpPauseScopeChangedError) || attempt >= 2) throw error;
    }
  }
}
