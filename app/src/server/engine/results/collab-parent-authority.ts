import type { CollabParentAcceptance } from "./parent-acceptance-schema";
import { and, eq } from "drizzle-orm";
import type { Tx } from "@/server/task-state/tx";
import { projects, tasks, workflows } from "@/server/db/schema";
import { projectAccessSql } from "@/server/db/normal-work-authority";
import { loadChildAdmission } from "../child-admissions";
import {
  authorizeLinkedChild,
  HandoffRefusal,
  readLinkedChildStructure,
} from "../handoff-authority";
import { lockTaskParentRows } from "../goal-child-locks";
import { McpToolError } from "../mcp-tool-error";

/** Discover the exact linked admission before the session or task owners. */
export async function prelockCollabParentAcceptance(
  tx: Tx,
  childId: string,
  authority: CollabParentAcceptance,
) {
  if (authority.admissionId === null) return;
  const admission = await loadChildAdmission(tx, childId);
  if (
    admission?.id !== authority.admissionId ||
    admission.parentTaskIdentity !== authority.parentTaskId
  )
    throw new HandoffRefusal("source_unavailable");
  await readLinkedChildStructure(tx, admission);
}

/** Publication guards hold parent authority without minting a mutation entry. */
export async function authorizeCollabParentPublication(
  tx: Tx,
  childId: string,
  authority: CollabParentAcceptance,
) {
  const locked = await lockTaskParentRows(tx, {
    parentTaskId: authority.parentTaskId,
    coordinatorAgentId: authority.actorAgentId,
  });
  if (!locked.goal || !locked.goalState || locked.goalState.phase === "closed")
    throw new HandoffRefusal("source_unavailable");
  const [available] = await tx
    .select({ id: projects.id })
    .from(projects)
    .where(and(eq(projects.id, locked.goal.projectId), projectAccessSql(projects.id)))
    .limit(1);
  if (!available) throw new HandoffRefusal("source_unavailable");
  await assertCollabParentCommand(tx, childId, authority, locked);
}

/** Returns the child row it checked. */
export async function assertCollabParentCommand(
  tx: Tx,
  childId: string,
  authority: CollabParentAcceptance,
  locked: Awaited<ReturnType<typeof lockTaskParentRows>> | undefined,
) {
  if (!locked) throw new McpToolError("collab parent authority is stale");
  const parent = locked.goal;
  const coordinator = locked.goalie;
  const [child] = await tx.select().from(tasks).where(eq(tasks.id, childId)).limit(1);
  const [workflow] = parent?.workflowId
    ? await tx
        .select({ coordinatorRoleId: workflows.coordinatorRoleId })
        .from(workflows)
        .where(eq(workflows.id, parent.workflowId))
    : [];
  if (
    parent?.kind !== "collab" ||
    !locked.goalState ||
    locked.goalState.phase === "closed" ||
    coordinator?.taskId !== parent.id ||
    coordinator.roleId !== workflow?.coordinatorRoleId ||
    !child ||
    child.parentTaskId !== parent.id
  )
    throw new McpToolError("collab parent authority is stale");
  // `insertChildAdmission` refuses same-project admissions.
  if (child.projectId === parent.projectId) {
    if (authority.admissionId !== null) throw new HandoffRefusal("source_unavailable");
    return child;
  }
  const admission = await loadChildAdmission(tx, childId);
  if (
    !admission ||
    admission.id !== authority.admissionId ||
    admission.parentTaskIdentity !== parent.id ||
    admission.sourceProjectIdentity !== parent.projectId ||
    admission.targetProjectIdentity !== child.projectId
  )
    throw new HandoffRefusal("source_unavailable");
  await authorizeLinkedChild(tx, admission);
  return child;
}
