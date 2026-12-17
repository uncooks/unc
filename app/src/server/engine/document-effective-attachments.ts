import {
  activeDocumentTaskAttachmentSql,
  type DocumentTaskAttachmentRow,
  asDocumentTaskAttachment,
} from "@/server/db/task-attachment-rows";
import { and, asc, eq, inArray } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import {
  documents,
  projects,
  taskAttachments,
  tasks,
  type TaskDocumentAgentAccess,
} from "@/server/db/schema";
import {
  revalidateDocumentGoalContext,
  resolveDocumentGoalContext,
} from "@/server/engine/goal-document-staging";

type Tx = Parameters<Parameters<AppDb["transaction"]>[0]>[0];
export type DocumentAttachmentGrant = DocumentTaskAttachmentRow;
export interface EffectiveDocumentAttachment {
  documentId: string;
  own: DocumentAttachmentGrant | null;
  goal: DocumentAttachmentGrant | null;
  grants: DocumentAttachmentGrant[];
  agentAccess: TaskDocumentAgentAccess;
}

/** No synthetic grants: consumption always belongs to the contributing row. */
export async function resolveEffectiveDocumentAttachments(
  db: AppDb | Tx,
  input: { taskId: string; documentIds?: readonly string[]; lock?: boolean },
): Promise<EffectiveDocumentAttachment[]> {
  if (input.documentIds?.length === 0) return [];
  const [host] = await db
    .select({ task: tasks, accountId: projects.accountId })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(eq(tasks.id, input.taskId))
    .limit(1);
  if (!host) return [];
  const context = await resolveDocumentGoalContext(db, input.taskId);
  const owners =
    context && context.goalTaskId !== input.taskId
      ? [context.goalTaskId, input.taskId]
      : [input.taskId];
  const query = db
    .select({ grant: taskAttachments })
    .from(taskAttachments)
    .innerJoin(
      documents,
      and(
        eq(documents.id, taskAttachments.documentId),
        eq(documents.projectId, taskAttachments.sourceProjectId),
      ),
    )
    .innerJoin(
      projects,
      and(eq(projects.id, documents.projectId), eq(projects.accountId, host.accountId)),
    )
    .where(
      and(
        eq(taskAttachments.accountId, host.accountId),
        eq(taskAttachments.taskProjectId, host.task.projectId),
        inArray(taskAttachments.taskId, owners),
        input.documentIds ? inArray(taskAttachments.documentId, [...input.documentIds]) : undefined,
        activeDocumentTaskAttachmentSql(taskAttachments),
      ),
    )
    .orderBy(asc(taskAttachments.id));
  const rows = input.lock ? await query.for("share", { of: taskAttachments }) : await query;
  if (input.lock) await revalidateDocumentGoalContext(db, input.taskId, context);
  const result = new Map<string, EffectiveDocumentAttachment>();
  for (const row of rows) {
    const grant = asDocumentTaskAttachment(row.grant);
    let entry = result.get(grant.documentId);
    if (!entry) {
      entry = {
        documentId: grant.documentId,
        own: null,
        goal: null,
        grants: [],
        agentAccess: "read",
      };
      result.set(grant.documentId, entry);
    }
    entry.grants.push(grant);
    if (grant.taskId === input.taskId) entry.own = grant;
    else entry.goal = grant;
    if (grant.agentAccess === "edit") entry.agentAccess = "edit";
  }
  return [...result.values()];
}

export async function resolveEffectiveDocumentAttachment(
  db: AppDb | Tx,
  input: { taskId: string; documentId: string; lock?: boolean },
): Promise<EffectiveDocumentAttachment | null> {
  return (
    (
      await resolveEffectiveDocumentAttachments(db, { ...input, documentIds: [input.documentId] })
    )[0] ?? null
  );
}
