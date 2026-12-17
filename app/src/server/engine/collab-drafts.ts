import { and, eq, sql } from "drizzle-orm";
import { parseUncRef } from "@/lib/unc-ref";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import type { AppDb } from "@/server/db/client";
import { projects, tasks, taskStates } from "@/server/db/schema";
import { projectAccessSql } from "@/server/db/normal-work-authority";
import { resolveAdmissionAncestry } from "./child-admissions";
import type { ResolvedMcpSession } from "@/server/mcp/session";
import type { Tx } from "@/server/task-state/tx";
import { resolveCanonicalRefTaskOwner } from "./canonical-ref-owner";
import { draftProvenanceSql, isGoalOwnedDescendant } from "./goal-ownership";
import { readTaskLifecycleState } from "./task-lifecycle-state";
import { McpToolError } from "./mcp-tool-error";
import { cancelCreatedTask } from "./task-cancel";
import { hasExactTerminalCommandReplay } from "@/server/task-state/terminal-writers";

type TaskRow = typeof tasks.$inferSelect;

/** Resolve a canonical task ref anywhere in the session's account. */
export async function resolveAccountTaskRef(
  db: AppDb | Tx,
  session: ResolvedMcpSession,
  value: string,
): Promise<TaskRow | null> {
  const ref = parseUncRef(value);
  if (ref?.kind !== "task") return null;
  const owner = await resolveCanonicalRefTaskOwner(db, ref, session.accountId);
  if (!owner?.taskId) return null;
  const [task] = await db.select().from(tasks).where(eq(tasks.id, owner.taskId)).limit(1);
  return task ?? null;
}

/**
 * A `create_task` draft this collab still owns: parentless, created by an
 * agent from the task it is related to, and held by the collab's ownership
 * walk. Promoted drafts left the walk and no longer qualify.
 */
export async function isCollabOwnedDraft(
  db: AppDb | Tx,
  session: ResolvedMcpSession,
  taskId: string,
): Promise<boolean> {
  const provenance = await db.execute<{ ok: boolean }>(sql`
    SELECT ${draftProvenanceSql(sql`t`)} AS ok FROM tasks t WHERE t.id = ${taskId}
  `);
  if (provenance.rows[0]?.ok !== true) return false;
  return isGoalOwnedDescendant(db, session.projectId, session.taskId, taskId);
}

export function requireCollabParent(session: ResolvedMcpSession): void {
  if (session.childParent !== "collab")
    throw new McpToolError("collab draft tools are only available to a collab coordinator");
}

async function collabCanCancel(
  db: AppDb | Tx,
  session: ResolvedMcpSession,
  task: TaskRow,
): Promise<boolean> {
  if (task.kind !== "regular" && task.kind !== "collab") return false;
  // The collab's own follow-ups, plus every untriaged draft its work spun off.
  if (
    task.projectId === session.projectId &&
    task.relatedTaskId === session.taskId &&
    task.parentTaskId === null
  )
    return true;
  return isCollabOwnedDraft(db, session, task.id);
}

/**
 * A collab coordinator's `cancel_task`: its own follow-ups or any setup draft
 * its ownership walk holds, in any project of the account. The registered
 * tool's Canvas prelock covers the exact target before the session task.
 */
export async function mcpCancelCollabDraft(
  db: AppDb,
  session: ResolvedMcpSession,
  input: { task_id: string },
  identity: { commandId: string },
): Promise<{ taskDbId: string; projectId: string }> {
  requireCollabParent(session);
  const task = await resolveAccountTaskRef(db, session, input.task_id);
  if (!task || !(await collabCanCancel(db, session, task)))
    throw new McpToolError("task not found");
  if (
    await hasExactTerminalCommandReplay(db, {
      taskId: task.id,
      commandId: identity.commandId,
      ingress: "mcp_agent",
      actionOwner: { ownerKind: "task", ownerId: null },
      proposal: {
        type: "close",
        fromPhase: "setup",
        closure: { outcome: "abandoned", cause: "agent" },
      },
    })
  )
    return { taskDbId: task.id, projectId: task.projectId };
  // Recheck reach and phase under the draft's own lock: promotion and
  // ownership changes take the same row.
  const [locked] = await db
    .select()
    .from(tasks)
    .where(eq(tasks.id, task.id))
    .for(TASK_ROW_LOCK)
    .limit(1);
  if (!locked || !(await collabCanCancel(db, session, locked)))
    throw new McpToolError("task not found");
  const state = await readTaskLifecycleState(db, locked.id);
  if (state?.phase !== "setup")
    throw new McpToolError(
      `Task ${input.task_id} cannot be cancelled (phase: ${state?.phase ?? "missing"}, required: setup)`,
    );
  await cancelCreatedTask(db, {
    task: locked,
    projectId: locked.projectId,
    agentId: session.agentId,
    identity: { commandId: identity.commandId, ingress: "mcp_agent" },
  });
  return { taskDbId: locked.id, projectId: locked.projectId };
}

/**
 * `read` grant for a linked-project draft the collab must triage: a setup
 * draft its walk owns whose admission ancestry resolves to a live admission
 * of this collab. Returns the draft's project, or null.
 */
export async function collabDraftReadProject(
  db: AppDb | Tx,
  session: ResolvedMcpSession,
  taskId: string,
): Promise<{ id: string; slug: string } | null> {
  if (session.childParent !== "collab") return null;
  const [row] = await db
    .select({ id: projects.id, slug: projects.slug, phase: taskStates.phase })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .innerJoin(taskStates, eq(taskStates.taskId, tasks.id))
    .where(
      and(
        eq(tasks.id, taskId),
        eq(projects.accountId, session.accountId),
        projectAccessSql(session.projectId),
        projectAccessSql(projects.id),
      ),
    )
    .limit(1);
  if (row?.phase !== "setup") return null;
  if (!(await isCollabOwnedDraft(db, session, taskId))) return null;
  const admission = await resolveAdmissionAncestry(db, taskId);
  if (
    admission?.tombstoneState !== null ||
    admission.parentTaskIdentity !== session.taskId ||
    admission.sourceProjectIdentity !== session.projectId ||
    admission.targetProjectIdentity !== row.id
  )
    return null;
  return { id: row.id, slug: row.slug };
}
