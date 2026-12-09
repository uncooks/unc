import { hasManagerAuthority } from "@/lib/manager-authority";
import { and, eq, inArray, ne, sql } from "drizzle-orm";
import { memoryStages, taskEffects, tasks, taskStates, validations } from "@/server/db/schema";
import type { AppDb } from "@/server/db/client";
import type { Tx } from "@/server/task-state/tx";
import type { ResolvedMcpSession } from "@/server/mcp/session";
import { findOwningGoalTaskId } from "@/server/engine/task-tree";
import { isGoalOwnedDescendant } from "@/server/engine/goal-ownership";
import { McpToolError } from "@/server/engine/mcp-tool-error";
import { memoryVisibilityMask } from "@/server/engine/memory/search";
import { isSoloTask } from "@/server/engine/solo-task";

export interface MemoryWriteDestination {
  kind: "shared" | "stage";
  ownerTaskId: string | null;
  goalTaskId: string | null;
  cycle: number;
  visibleOwnerTaskIds: string[];
}

export function isStagingSession(session: ResolvedMcpSession): boolean {
  return session.source === "runtime" && !hasManagerAuthority(session);
}

export async function hasActiveTaskApplication(
  db: AppDb | Tx,
  taskId: string,
  exceptEffectId?: string,
): Promise<boolean> {
  const [row] = await db
    .select({ id: taskEffects.id })
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.taskId, taskId),
        eq(taskEffects.effectKind, "result_document_apply"),
        ...(exceptEffectId ? [ne(taskEffects.id, exceptEffectId)] : []),
        inArray(taskEffects.state, ["pending", "leased", "ambiguous"]),
      ),
    )
    .limit(1);
  return row !== undefined;
}

/** Ownership is confirmed by the same traversal used for goal completion/cascade. */
export async function memoryVisibleOwnerTaskIds(
  db: AppDb,
  projectId: string,
  taskId: string,
): Promise<string[]> {
  const goalId = await findOwningGoalTaskId(db, projectId, taskId);
  if (
    goalId !== null &&
    goalId !== taskId &&
    (await isGoalOwnedDescendant(db, projectId, goalId, taskId))
  ) {
    return [taskId, goalId];
  }
  return [taskId];
}

export interface ValidatorMemoryScope {
  /** Stage owners its reads overlay, nearest first. */
  ownerTaskIds: string[];
  visibilityMask: number;
}

/**
 * Memory a validator agent reads: the audience of the task it reviews. A
 * goal-owned validator with a live pass on a child reviews that child, so it
 * also sees the child's staged heads and takes the child's audience.
 */
export async function validatorMemoryScope(
  db: AppDb,
  input: { projectId: string; agentId: number; taskId: string },
): Promise<ValidatorMemoryScope> {
  const [livePass] = await db
    .select({ taskId: validations.taskId })
    .from(validations)
    .where(
      and(
        eq(validations.validatorAgentId, input.agentId),
        inArray(validations.status, ["queued", "running"]),
        ne(validations.taskId, input.taskId),
      ),
    )
    .limit(1);
  const reviewedTaskId = livePass?.taskId ?? input.taskId;
  const own = await memoryVisibleOwnerTaskIds(db, input.projectId, input.taskId);
  return {
    ownerTaskIds: livePass ? [...new Set([livePass.taskId, ...own])] : own,
    visibilityMask: memoryVisibilityMask("validator", await isSoloTask(db, reviewedTaskId)),
  };
}

export async function resolveMemoryWriteDestination(
  db: AppDb,
  session: ResolvedMcpSession,
): Promise<MemoryWriteDestination> {
  if (!isStagingSession(session))
    return {
      kind: "shared",
      ownerTaskId: null,
      goalTaskId: null,
      cycle: 1,
      visibleOwnerTaskIds: [],
    };
  return resolveTaskMemoryWriteDestination(db, session.projectId, session.taskId);
}

export type MemoryWriteTaskSnapshot = Pick<
  typeof tasks.$inferSelect,
  "id" | "projectId" | "resultRequirement" | "errorArchivedAt"
> &
  Pick<typeof taskStates.$inferSelect, "phase" | "outcome" | "cycle">;

/** Effective routing is shared by write admission and prompts. Advisory prompt preparation never supplies mutation authority; write admission omits it and rechecks routing. */
export async function resolveTaskMemoryWriteDestination(
  db: AppDb,
  projectId: string,
  taskId: string,
  options: { allowUnavailable?: boolean; preparation?: MemoryWriteTaskSnapshot } = {},
): Promise<MemoryWriteDestination> {
  const task =
    options.preparation ??
    (
      await db
        .select({
          id: tasks.id,
          projectId: tasks.projectId,
          resultRequirement: tasks.resultRequirement,
          errorArchivedAt: tasks.errorArchivedAt,
          phase: taskStates.phase,
          outcome: taskStates.outcome,
          cycle: taskStates.cycle,
        })
        .from(tasks)
        .innerJoin(taskStates, eq(tasks.id, taskStates.taskId))
        .where(eq(tasks.id, taskId))
        .limit(1)
    )[0];
  if (!task || task.id !== taskId || task.projectId !== projectId)
    throw new McpToolError("memory task not found");
  if (
    !options.allowUnavailable &&
    (task.outcome === "abandoned" || (task.outcome === "error" && task.errorArchivedAt !== null))
  ) {
    throw new McpToolError("Memory writes are unavailable for cancelled or archived tasks");
  }
  const visibleOwnerTaskIds = await memoryVisibleOwnerTaskIds(db, projectId, taskId);
  const goalTaskId = visibleOwnerTaskIds[1] ?? null;
  let openGoal = false;
  if (goalTaskId !== null) {
    const [goal] = await db
      .select({ phase: taskStates.phase, cycle: taskStates.cycle })
      .from(taskStates)
      .where(eq(taskStates.taskId, goalTaskId));
    openGoal = goal !== undefined && goal.phase !== "closed";
    if (task.outcome === "success" && openGoal && goal) {
      return {
        kind: "stage",
        ownerTaskId: goalTaskId,
        goalTaskId,
        cycle: goal.cycle,
        visibleOwnerTaskIds: [goalTaskId],
      };
    }
  }
  const overlay = await hasVisibleMemoryStages(db, visibleOwnerTaskIds);
  if (
    !overlay &&
    (task.outcome === "success" || (task.resultRequirement === "optional" && !openGoal))
  ) {
    return {
      kind: "shared",
      ownerTaskId: null,
      goalTaskId,
      cycle: task.cycle,
      visibleOwnerTaskIds,
    };
  }
  return {
    kind: "stage",
    ownerTaskId: taskId,
    goalTaskId,
    cycle: task.cycle,
    visibleOwnerTaskIds,
  };
}

export class MemoryRoutingChangedError extends McpToolError {
  constructor() {
    super("Memory write destination changed; retry");
    this.name = "MemoryRoutingChangedError";
  }
}

export function sameMemoryDestination(
  a: MemoryWriteDestination,
  b: MemoryWriteDestination,
): boolean {
  return (
    a.kind === b.kind &&
    a.ownerTaskId === b.ownerTaskId &&
    a.goalTaskId === b.goalTaskId &&
    a.cycle === b.cycle
  );
}

export async function hasVisibleMemoryStages(
  db: AppDb,
  ownerTaskIds: readonly string[],
): Promise<boolean> {
  if (ownerTaskIds.length === 0) return false;
  const result = await db.execute<{ present: boolean }>(sql`SELECT EXISTS (
    SELECT 1 FROM ${memoryStages} WHERE ${memoryStages.ownerTaskId} IN ${ownerTaskIds}
      AND ${memoryStages.status} IN ('pending', 'conflict')
  ) AS present`);
  return result.rows[0]?.present === true;
}
