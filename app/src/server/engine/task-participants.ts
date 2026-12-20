import { OwnerContext } from "@/server/task-state/owner-context";
import { stripMarkdownForDisplay } from "@/lib/strip-markdown";
import { projectAccessSql } from "@/server/db/normal-work-authority";
import { buildTaskPath } from "@/server/routing/task-url";
import { extractUserMentions } from "./user-mentions";
import { and, eq, inArray, sql } from "drizzle-orm";
import { members, projects, tasks, users } from "@/server/db/schema";
import {
  collectPostcommitPublication,
  hasDispatchCollection,
} from "@/server/scheduler/dispatch-collection";
import { declareTaskEntitySources } from "@/server/task-state/entity-source-declarations";
import type { Tx } from "@/server/task-state/tx";
import { publishUserSignal } from "@/server/ui/user-hub";

export interface HumanTaskAction {
  taskId: string;
  /** The admitted human principal, never a bot's sponsor or a runAs fallback. */
  userId: string;
  /**
   * Already-read task identity. `createdBy` is the owner: seeded with an owner
   * membership at creation, reassigned only during setup (`task.setOwner`, which
   * moves the owner membership with it), and fixed once the task leaves setup.
   */
  task?: Pick<typeof tasks.$inferSelect, "id" | "createdBy">;
  /** Only supplied by the first acceptance of a human-authored message/comment. */
  mentionSource?: { markdown: readonly string[] };
}

/**
 * Call under the task lock in a collecting root transaction. Source declarations
 * join its entity mutation; otherwise the root publishes them after commit.
 * Standalone action seams open the standard entity mutation boundary in a
 * collecting transaction, preserving parent-first owner lock order and allocating
 * the durable cursor in the action commit.
 */
export async function recordHumanTaskAction(tx: Tx, input: HumanTaskAction): Promise<void> {
  if (!input.userId || input.userId === "unknown") return;
  if (!hasDispatchCollection(tx)) {
    throw new Error("Human task actions require a collecting owner transaction");
  }
  const heldTask = OwnerContext.bound(tx)?.held(tx, "task", input.taskId, {
    lock: "no_key_update",
    fields: ["createdBy"],
  });
  const creatorId = input.task?.id === input.taskId ? input.task.createdBy : heldTask?.createdBy;
  // The owner (`createdBy`) already holds the owner row: creation seeds it and
  // `task.setOwner` moves it.
  // Other humans still claim participation with the exact unique-key write.
  if (creatorId !== input.userId) {
    const inserted = await tx.execute<{ projectId: string; accountId: string }>(sql`
      WITH enrolled AS (
        INSERT INTO task_participants (task_id, user_id, role)
        VALUES (${input.taskId}, ${input.userId}, 'participant')
        ON CONFLICT DO NOTHING
        RETURNING task_id
      )
      SELECT ${tasks.projectId} AS "projectId", ${projects.accountId} AS "accountId"
      FROM enrolled
      JOIN ${tasks} ON ${tasks.id} = enrolled.task_id
      JOIN ${projects} ON ${projects.id} = ${tasks.projectId}
    `);
    const owner = inserted.rows[0];
    if (owner) {
      await declareTaskEntitySources(tx, input.taskId, ["task_participants"]);
      collectPostcommitPublication(tx, `task-entity:${input.taskId}:zzzz-participant-list`, (db) =>
        publishUserSignal(db, owner.accountId, {
          type: "taskListChanged",
          projectId: owner.projectId,
        }),
      );
    }
  }
  const markdown = input.mentionSource?.markdown ?? [];
  const mentioned = extractUserMentions(markdown).filter((id) => id !== input.userId);
  if (mentioned.length === 0) return;
  const recipients = await tx
    .select({ userId: members.userId })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .innerJoin(members, eq(members.organizationId, projects.accountId))
    .where(
      and(
        eq(tasks.id, input.taskId),
        projectAccessSql(projects.id),
        inArray(members.userId, mentioned),
      ),
    );
  if (recipients.length === 0) return;
  // Result decision producers call this helper; load their notification graph
  // only for a mention, outside eager module initialization.
  const {
    collectNotificationPublicationKeys,
    notificationPublicationKeys,
    publishNotificationSnapshots,
    raiseNotification,
  } = await import("@/server/notifications/notifications");
  const [author] = await tx
    .select({ name: users.name })
    .from(users)
    .where(eq(users.id, input.userId));
  const url = await buildTaskPath(tx, input.taskId);
  if (!url) throw new Error("Mention task URL is missing");
  const body = stripMarkdownForDisplay(markdown.join("\n\n"), 140);
  for (const recipient of recipients) {
    collectNotificationPublicationKeys(
      tx,
      await raiseNotification(tx, {
        userId: recipient.userId,
        taskId: input.taskId,
        category: "mentioned",
        subjectRef: `mention:${input.taskId}`,
        title: `${author?.name ?? "Someone"} mentioned you`,
        body,
        url,
      }),
    );
  }
  // A repeat participant can raise a card without moving the entity. Read the
  // root accumulator at publication time so all admitted acts share one flush.
  collectPostcommitPublication(tx, "zzzz-human-task-notifications", (db) =>
    publishNotificationSnapshots(db, notificationPublicationKeys(tx)),
  );
}
