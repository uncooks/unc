import { eq, inArray, sql } from "drizzle-orm";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { tasks } from "@/server/db/schema";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { parentFirstTaskOrder } from "@/server/task-state/task-batch-locks";
import type { Tx } from "@/server/task-state/tx";
import { draftProvenanceSql, isGoalOwnedDescendant } from "./goal-ownership";
import { linkedChildInputIdentity } from "./linked-child-input-authority";

const DRAFT_NOTICE_PREFIX = "goal:descendant-task:";

const DRAFT_NOTICE_OWNER = ":owner:";

/** Exact draft identity for the notice ledger. */
export function draftNoticeRefId(draftTaskId: string): string {
  return `${DRAFT_NOTICE_PREFIX}${draftTaskId}`;
}

/**
 * The notice's notification identity. Pending-input notification ids are
 * globally unique, and a draft under overlapping owners (a goal over a collab)
 * notifies each, so the identity names the recipient owner as well.
 */
export function draftNoticeNotificationId(draftTaskId: string, ownerTaskId: string): string {
  return `${draftNoticeRefId(draftTaskId)}${DRAFT_NOTICE_OWNER}${ownerTaskId}`;
}

function draftIdOf(input: { refId?: string | null; notificationId?: string | null }) {
  const identity = linkedChildInputIdentity(input.notificationId) ?? input.refId ?? null;
  if (!identity?.startsWith(DRAFT_NOTICE_PREFIX)) return null;
  const rest = identity.slice(DRAFT_NOTICE_PREFIX.length);
  const owner = rest.indexOf(DRAFT_NOTICE_OWNER);
  return owner === -1 ? rest : rest.slice(0, owner);
}

/** `ids` in `parentFirstTaskOrder`, read without a lock. */
async function lockOrder(db: AppDbOrTx, ids: readonly string[]): Promise<string[]> {
  const rows = await db
    .select({ id: tasks.id })
    .from(tasks)
    .where(inArray(tasks.id, [...new Set(ids)]))
    .orderBy(...parentFirstTaskOrder);
  return rows.map((row) => row.id);
}

/**
 * Final dispatch prefix for a draft that `parentFirstTaskOrder` puts before
 * its recipient (a root collab before a goal, or before a root collab with a
 * larger id): lock it, after any linked parent that sorts before it, ahead of
 * the fence's linked-parent and recipient locks. `create_task`'s owner
 * prelock and quota publication take these rows in that order. A draft that
 * sorts after its recipient is locked by `draftNoticeIsCurrent` instead.
 * Either way the fence holds the draft through the send, so its first start
 * commits before the currency read (the notice drops) or waits for the send.
 */
export async function lockDraftNoticeSource(
  tx: Tx,
  input: { kind: string; taskId: string; refId?: string | null; notificationId?: string | null },
  linkedParentTaskId: string | null,
): Promise<void> {
  if (input.kind !== "goal_relation_notice") return;
  const draftId = draftIdOf(input);
  if (draftId === null) return;
  const order = await lockOrder(tx, [
    input.taskId,
    draftId,
    ...(linkedParentTaskId ? [linkedParentTaskId] : []),
  ]);
  const draftAt = order.indexOf(draftId);
  const recipientAt = order.indexOf(input.taskId);
  if (draftAt === -1 || recipientAt === -1 || draftAt > recipientAt) return;
  await tx
    .select({ id: tasks.id })
    .from(tasks)
    .where(inArray(tasks.id, order.slice(0, draftAt + 1)))
    .orderBy(...parentFirstTaskOrder)
    .for(TASK_ROW_LOCK);
}

/**
 * A goal/collab coordinator's notice about a `create_task` draft its work spun
 * off is current while the draft is still an untriaged setup draft its
 * recipient's ownership walk holds. A linked draft's notice carries its
 * creator's admission marker, so the shared linked-input authority fences it
 * like any linked child input.
 */
export async function draftNoticeIsCurrent(
  db: AppDbOrTx,
  input: { taskId: string; refId?: string | null; notificationId?: string | null },
  options: { lockChild?: boolean } = {},
): Promise<boolean> {
  const draftId = draftIdOf(input);
  if (draftId === null) return true;
  const [owner] = await db
    .select({ projectId: tasks.projectId, kind: tasks.kind })
    .from(tasks)
    .where(eq(tasks.id, input.taskId))
    .limit(1);
  if (owner?.kind !== "goal" && owner?.kind !== "collab") return false;
  if (options.lockChild) {
    // Lock the draft here only when it follows the held recipient in
    // `parentFirstTaskOrder`. One that precedes it (a root collab draft) is
    // read unlocked by admission, claim and wake; the final dispatch fence
    // holds it from `lockDraftNoticeSource`.
    const order = await lockOrder(db, [input.taskId, draftId]);
    if (order.indexOf(draftId) > order.indexOf(input.taskId))
      await db
        .select({ id: tasks.id })
        .from(tasks)
        .where(eq(tasks.id, draftId))
        .for(TASK_ROW_LOCK)
        .limit(1);
  }
  const rows = await db.execute<{ ok: boolean }>(sql`
    SELECT ${owner.kind === "collab" ? draftProvenanceSql(sql`t`) : sql`t.parent_task_id IS NULL`} AS ok
    FROM tasks t JOIN task_states s ON s.task_id = t.id
    WHERE t.id = ${draftId} AND s.phase = 'setup' AND t.promoted_to_backlog_at IS NULL
  `);
  if (rows.rows[0]?.ok !== true) return false;
  return isGoalOwnedDescendant(db, owner.projectId, input.taskId, draftId);
}
