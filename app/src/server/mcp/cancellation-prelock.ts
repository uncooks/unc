import { lockNormalTaskCreation } from "@/server/db/normal-work-authority";
import { and, eq, inArray } from "drizzle-orm";
import { parseUncRef } from "@/lib/unc-ref";
import { projects, tasks } from "@/server/db/schema";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { parentFirstTaskOrder, rootCollabTaskSql } from "@/server/task-state/task-batch-locks";
import type { RuntimeMcpMutationFenceOptions } from "./mutation-authority";
import type { ResolvedMcpSession } from "./session";

type Discover = (db: AppDbOrTx) => Promise<readonly string[]>;

/**
 * A root collab target that `parentFirstTaskOrder` puts before the session
 * task (always before a goal; before a root collab by id) is an owner task the
 * fence locks ahead of the session task, the order quota publication and
 * `create_task`'s owner prelock take. The body relocks it and rechecks its
 * authority; any other target follows the session task.
 */
function rootCollabTargetsBeforeSession(session: ResolvedMcpSession, discover: Discover): Discover {
  return async (db) => {
    const targets = await discover(db);
    if (targets.length === 0) return [];
    const order = await db
      .select({ id: tasks.id, rootCollab: rootCollabTaskSql().mapWith(Boolean) })
      .from(tasks)
      .where(inArray(tasks.id, [...new Set([...targets, session.taskId])]))
      .orderBy(...parentFirstTaskOrder);
    const sessionAt = order.findIndex((row) => row.id === session.taskId);
    return order.flatMap((row, at) =>
      row.rootCollab && at < sessionAt && targets.includes(row.id) ? [row.id] : [],
    );
  };
}

/** Discovery for a same-project task ref. */
function projectTask(session: ResolvedMcpSession, taskRef: string): Discover {
  return async (db) => {
    const ref = parseUncRef(taskRef);
    if (ref?.kind !== "task" || ref.projectSlug !== session.projectSlug) return [];
    const rows = await db
      .select({ id: tasks.id })
      .from(tasks)
      .where(and(eq(tasks.projectId, session.projectId), eq(tasks.number, ref.taskNumber)))
      .limit(1);
    return rows.map(({ id }) => id);
  };
}

/** Discovery for an exact canonical task ref anywhere in the session account. */
function accountTask(session: ResolvedMcpSession, taskRef: string): Discover {
  return async (db) => {
    const ref = parseUncRef(taskRef);
    if (ref?.kind !== "task") return [];
    const rows = await db
      .select({ id: tasks.id })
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
    return rows.map(({ id }) => id);
  };
}

/** Goalie `promote_task_to_backlog`: a same-project draft, discovery only. */
export function goalDraftPromotionPrelock(
  session: ResolvedMcpSession,
  taskRef: string,
): RuntimeMcpMutationFenceOptions {
  return {
    beforeTaskLock: (tx) => lockNormalTaskCreation(tx, session.projectId),
    prelock: { ownerTasks: rootCollabTargetsBeforeSession(session, projectTask(session, taskRef)) },
  };
}

/** Collab `promote_task_to_backlog`: a draft in any linked project, discovery only. */
export function collabDraftPromotionPrelock(
  session: ResolvedMcpSession,
  taskRef: string,
): RuntimeMcpMutationFenceOptions {
  return {
    prelock: { ownerTasks: rootCollabTargetsBeforeSession(session, accountTask(session, taskRef)) },
  };
}

/** Discovery only: cancellation's body retains its authorization and replay gates. */
export function cancellationCanvasPrelock(
  session: ResolvedMcpSession,
  taskRef: string,
): RuntimeMcpMutationFenceOptions {
  const target = projectTask(session, taskRef);
  return {
    prelock: {
      canvasTasks: target,
      ownerTasks: rootCollabTargetsBeforeSession(session, target),
    },
  };
}

/**
 * Discovery only: a collab parent's direct child may live in a linked project.
 * Its Canvas lock precedes the parent authority the cancellation body takes.
 */
export function collabCancellationCanvasPrelock(
  session: ResolvedMcpSession,
  taskRef: string,
): RuntimeMcpMutationFenceOptions {
  return {
    prelock: {
      canvasTasks: async (db) => {
        const ref = parseUncRef(taskRef);
        if (ref?.kind !== "task") return [];
        const rows = await db
          .select({ id: tasks.id })
          .from(tasks)
          .innerJoin(projects, eq(projects.id, tasks.projectId))
          .where(
            and(
              eq(projects.accountId, session.accountId),
              eq(projects.slug, ref.projectSlug),
              eq(tasks.number, ref.taskNumber),
              eq(tasks.parentTaskId, session.taskId),
            ),
          )
          .limit(1);
        return rows.map(({ id }) => id);
      },
    },
  };
}

/**
 * Discovery only: a collab coordinator's `cancel_task` target is any exact
 * canonical task in its account (a draft may live in a linked project). The
 * body enforces reach under the draft lock.
 */
export function collabDraftCancellationCanvasPrelock(
  session: ResolvedMcpSession,
  taskRef: string,
): RuntimeMcpMutationFenceOptions {
  const target = accountTask(session, taskRef);
  return {
    prelock: {
      canvasTasks: target,
      ownerTasks: rootCollabTargetsBeforeSession(session, target),
    },
  };
}
