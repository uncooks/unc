import { and, eq, inArray, or, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { projectAccessSql } from "@/server/db/normal-work-authority";
import { taskAttachments } from "@/server/db/schema";
import {
  activeTaskAttachmentSql,
  taskAttachmentConflictWhereSql,
} from "@/server/db/task-attachment-rows";
import {
  resolveDocumentGoalContext,
  revalidateDocumentGoalContext,
} from "@/server/engine/goal-document-staging";
import type { Tx } from "@/server/task-state/tx";

/** Only owning-project participation is eligible for editing or commenting. */
export function wireframeParticipationSql() {
  return and(
    activeTaskAttachmentSql(taskAttachments),
    eq(taskAttachments.kind, "wireframe"),
    eq(taskAttachments.wireframeRole, "participation"),
  );
}

/** Both foreign citations and local participants retain the identity. */
export function wireframeAttachmentPinSql() {
  return and(
    activeTaskAttachmentSql(taskAttachments),
    inArray(taskAttachments.kind, ["wireframe", "wireframeRevision"]),
  );
}

/** Caller holds the destination task and wireframe identity in that order. */
export async function upsertWireframeParticipation(
  tx: Tx,
  input: {
    accountId: string;
    projectId: string;
    taskId: string;
    wireframeId: string;
    origin: "setup" | "independent";
    userId?: string;
  },
): Promise<void> {
  const contribution = input.origin === "setup" ? { setup: true } : { independent: true };
  const existing = input.origin === "setup" ? taskAttachments.setup : taskAttachments.independent;
  await tx
    .insert(taskAttachments)
    .values({
      id: ulid(),
      accountId: input.accountId,
      taskProjectId: input.projectId,
      taskId: input.taskId,
      sourceProjectId: input.projectId,
      kind: "wireframe",
      wireframeId: input.wireframeId,
      wireframeRole: "participation",
      citationUserId: input.userId,
      ...contribution,
    })
    .onConflictDoUpdate({
      target: [taskAttachments.taskId, taskAttachments.wireframeId, taskAttachments.wireframeRole],
      targetWhere: taskAttachmentConflictWhereSql(taskAttachments, "wireframe"),
      set: { ...contribution, updatedAt: new Date() },
      setWhere: and(activeTaskAttachmentSql(taskAttachments), sql`NOT ${existing}`),
    });
}

/** Caller holds the task and affected identities. Release setup independently of other origins. */
export async function releaseWireframeSetupParticipation(
  tx: Tx,
  input: { taskId: string; projectId: string; wireframeIds: string[] },
): Promise<boolean> {
  if (input.wireframeIds.length === 0) return false;
  const scope = and(
    wireframeParticipationSql(),
    eq(taskAttachments.taskId, input.taskId),
    eq(taskAttachments.taskProjectId, input.projectId),
    inArray(taskAttachments.wireframeId, input.wireframeIds),
    eq(taskAttachments.setup, true),
  );
  const deleted = await tx
    .delete(taskAttachments)
    .where(and(scope, eq(taskAttachments.independent, false)))
    .returning();
  const retained = await tx
    .update(taskAttachments)
    .set({ setup: false, updatedAt: new Date() })
    .where(and(scope, eq(taskAttachments.independent, true)))
    .returning({ id: taskAttachments.id });
  return deleted.length + retained.length > 0;
}

/**
 * Check an already-held own or goal-inherited read-only citation. An exact citation
 * covers only the requested revision, never the bare identity. The caller must
 * resolve and authorize the requested target and actor before using this proof.
 */
export async function findWireframeCitationInTransaction(
  tx: Tx,
  input: {
    accountId: string;
    taskId: string;
    taskProjectId: string;
    sourceProjectId: string;
    wireframeId: string;
    /** Null denotes a bare ref, even when it resolves to an exact current revision. */
    requestedRevisionId: string | null;
  },
): Promise<{ id: string; taskId: string } | null> {
  const goal = await resolveDocumentGoalContext(tx, input.taskId);
  const owners = goal ? [input.taskId, goal.goalTaskId] : [input.taskId];
  const [grant] = await tx
    .select({ id: taskAttachments.id, taskId: taskAttachments.taskId })
    .from(taskAttachments)
    .where(
      and(
        activeTaskAttachmentSql(taskAttachments),
        eq(taskAttachments.accountId, input.accountId),
        eq(taskAttachments.taskProjectId, input.taskProjectId),
        eq(taskAttachments.sourceProjectId, input.sourceProjectId),
        eq(taskAttachments.wireframeId, input.wireframeId),
        eq(taskAttachments.wireframeRole, "citation"),
        inArray(taskAttachments.taskId, owners),
        projectAccessSql(input.taskProjectId),
        projectAccessSql(input.sourceProjectId),
        or(
          eq(taskAttachments.kind, "wireframe"),
          input.requestedRevisionId === null
            ? undefined
            : and(
                eq(taskAttachments.kind, "wireframeRevision"),
                eq(taskAttachments.wireframeRevisionId, input.requestedRevisionId),
              ),
        ),
      ),
    )
    .orderBy(taskAttachments.id)
    .for("share", { of: taskAttachments })
    .limit(1);
  await revalidateDocumentGoalContext(tx, input.taskId, goal);
  return grant ?? null;
}
