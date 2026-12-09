import { and, eq } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { agents, projects, tasks, taskStates } from "@/server/db/schema";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import type { Tx } from "@/server/task-state/tx";
import {
  lifecycleTaskPrefixFromLockedRows,
  type LockedLifecycleTaskPrefix,
} from "@/server/lifecycle/owner-locks";
import { taskStateFromRow } from "@/server/task-state/row";
import { LIVE_AGENT_STATES } from "@/server/task-state/runtime-capacity";
import type { ResolvedMcpSession } from "@/server/mcp/session";
import { parseUncRef } from "@/lib/unc-ref";
import { McpToolError } from "./delivery";
import { acquireGoalChildEntry } from "./goal-child-entry";
import { loadChildAdmission } from "./child-admissions";
import { HandoffRefusal, readLinkedChildStructure } from "./handoff-authority";

export async function lockParentCommandAuthority(
  tx: Tx,
  session: ResolvedMcpSession,
  goalTaskId: string = session.taskId,
  childTaskId?: string,
): Promise<{
  goal: typeof tasks.$inferSelect;
  prefix: LockedLifecycleTaskPrefix;
  state: ReturnType<typeof taskStateFromRow>;
  lastLifecycleEventId: string;
  goalie: Pick<
    typeof agents.$inferSelect,
    "taskId" | "state" | "executionGeneration" | "branchName" | "runtimeId"
  >;
}> {
  const expectedKind = session.isGoalie
    ? "goal"
    : session.childParent === "collab"
      ? "collab"
      : null;
  if (
    expectedKind === null ||
    session.role !== "coordinator" ||
    session.source !== "runtime" ||
    goalTaskId !== session.taskId
  )
    throw new McpToolError("parent tools are only available to an orchestration coordinator");
  const [childParent] = childTaskId
    ? await tx
        .select({ parentTaskId: tasks.parentTaskId })
        .from(tasks)
        .where(eq(tasks.id, childTaskId))
    : [];
  if (childTaskId && childParent?.parentTaskId !== goalTaskId)
    throw new McpToolError("child parent relation changed");
  const entry = childTaskId
    ? await acquireGoalChildEntry(
        tx,
        childTaskId,
        childParent?.parentTaskId ?? null,
        session.agentId,
      )
    : undefined;
  const {
    goal,
    goalState: stateRow,
    goalie,
  } = entry?.locked ??
  (await (async () => {
    const [goal] = await tx
      .select()
      .from(tasks)
      .where(and(eq(tasks.id, goalTaskId), eq(tasks.projectId, session.projectId)))
      .for(TASK_ROW_LOCK)
      .limit(1);
    const [stateRow] = await tx
      .select()
      .from(taskStates)
      .where(eq(taskStates.taskId, goalTaskId))
      .for("update")
      .limit(1);
    const [goalie] = await tx
      .select({
        taskId: agents.taskId,
        state: agents.state,
        executionGeneration: agents.executionGeneration,
        branchName: agents.branchName,
        runtimeId: agents.runtimeId,
      })
      .from(agents)
      .where(eq(agents.id, session.agentId))
      .for("update")
      .limit(1);
    return { goal, goalState: stateRow, goalie };
  })());
  if (goal?.kind !== expectedKind || goal.projectId !== session.projectId || !stateRow)
    throw new McpToolError("goal task not found");
  if (
    goalie?.taskId !== goalTaskId ||
    goalie.executionGeneration !== session.executionGeneration ||
    !LIVE_AGENT_STATES.includes(goalie.state as never)
  ) {
    throw new McpToolError("goalie session is no longer authoritative");
  }
  return {
    goal,
    prefix: lifecycleTaskPrefixFromLockedRows(tx, goal, stateRow),
    state: taskStateFromRow(stateRow),
    lastLifecycleEventId: stateRow.lastLifecycleEventId,
    goalie,
  };
}

/** Discovery also runs before task locking; callers re-resolve under the command's owners. */
export async function resolveDirectChild(
  db: AppDb | Tx,
  session: ResolvedMcpSession,
  value: string,
  options: { authorityOnly?: boolean; discoveryOnly?: boolean } = {},
): Promise<typeof tasks.$inferSelect> {
  const ref = parseUncRef(value);
  const kind = session.isGoalie ? "goal" : session.childParent === "collab" ? "collab" : null;
  if (kind === null || session.role !== "coordinator" || session.source !== "runtime")
    throw new McpToolError("parent tools are only available to an orchestration coordinator");
  if (ref?.kind !== "task" || (kind === "goal" && ref.projectSlug !== session.projectSlug))
    throw new McpToolError("invalid task_id");
  const [row] = await db
    .select({ task: tasks })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(
      and(
        eq(projects.accountId, session.accountId),
        eq(projects.slug, ref.projectSlug),
        eq(tasks.number, ref.taskNumber),
      ),
    )
    .limit(1);
  const child = row?.task;
  if (
    !child ||
    child.parentTaskId !== session.taskId ||
    (kind === "goal" && child.goalTaskId !== session.taskId)
  )
    throw new McpToolError("child task not found");
  // Same-project children do not have linked admissions.
  if (child.projectId === session.projectId) return child;
  if ("$client" in db) {
    await db.transaction((tx) => authorizeAdmittedChild(tx, session, child, options));
    return child;
  }
  await authorizeAdmittedChild(db, session, child, options);
  return child;
}

async function authorizeAdmittedChild(
  db: Tx,
  session: ResolvedMcpSession,
  child: typeof tasks.$inferSelect,
  options: { discoveryOnly?: boolean },
): Promise<void> {
  const admission = await loadChildAdmission(db, child.id);
  if (
    !admission ||
    admission.accountId !== session.accountId ||
    admission.parentTaskIdentity !== session.taskId ||
    admission.sourceProjectIdentity !== session.projectId ||
    admission.targetProjectIdentity !== child.projectId
  )
    throw new McpToolError("linked child: admission unavailable");
  if (options.discoveryOnly) return;
  try {
    await readLinkedChildStructure(db, admission);
  } catch (error) {
    if (!(error instanceof HandoffRefusal)) throw error;
    throw new McpToolError("linked child unavailable");
  }
}
