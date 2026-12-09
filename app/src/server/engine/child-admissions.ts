import { and, asc, eq, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { projects, taskChildAdmissions, tasks, type TaskKind } from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import { draftProvenanceSql } from "./goal-ownership";
import { lockProjectInsertFence } from "./serials";
import { initialHandoffTargetLabel } from "./handoff-reference-history";
import { HandoffRefusal, lockHandoffAuthority } from "./handoff-authority";

export type ChildAdmission = typeof taskChildAdmissions.$inferSelect;
export type ChildAdmissionInsert = Omit<
  typeof taskChildAdmissions.$inferInsert,
  "targetLabelHistory" | "createdAt"
>;

/** Caller prelocks link/member authority before entering the task creation owner. */
/** Linked admissions are created only under a collab coordinator; an unknown kind may parent one. */
export function mayParentLinkedChild(kind: TaskKind | undefined): boolean {
  return kind === undefined || kind === "collab";
}

/** The task fields that decide whether a task may hold a linked-child input. */
export interface LinkedInputRecipient {
  kind: TaskKind;
  parentTaskId: string | null;
  goalTaskId: string | null;
}

/**
 * A linked-child input sits on a collab parent (upward) or on a collab's child
 * (downward). A goal child's parent is its goal and never a collab; a parent
 * only ever clears, so a cached recipient errs toward scanning. Unknown scans.
 */
export function mayHoldLinkedChildInput(task: LinkedInputRecipient | undefined): boolean {
  return (
    task === undefined ||
    mayParentLinkedChild(task.kind) ||
    (task.parentTaskId !== null && task.parentTaskId !== task.goalTaskId)
  );
}

export async function insertChildAdmission(
  tx: Tx,
  input: ChildAdmissionInsert,
): Promise<ChildAdmission> {
  if (
    input.parentTaskId !== input.parentTaskIdentity ||
    input.childTaskId !== input.childTaskIdentity ||
    input.sourceProjectId !== input.sourceProjectIdentity ||
    input.targetProjectId !== input.targetProjectIdentity ||
    input.sourceProjectIdentity === input.targetProjectIdentity ||
    input.admissionSource.parentTaskId !== input.parentTaskIdentity ||
    input.admissionSource.principalSource.sourceTaskId !== input.parentTaskIdentity
  )
    throw new HandoffRefusal("source_unavailable");
  const { source } = await lockHandoffAuthority(tx, {
    accountId: input.accountId,
    sourceTaskId: input.parentTaskIdentity,
    sourceProjectId: input.sourceProjectIdentity,
    targetProjectId: input.targetProjectIdentity,
    principalUserId: input.principalUserId,
  });
  if (
    source.kind !== "collab" ||
    source.loopRevisionId !== input.admissionSource.principalSource.loopRevisionId
  )
    throw new HandoffRefusal("principal_ineligible");
  await lockProjectInsertFence(tx, input.targetProjectIdentity);
  const [target] = await tx
    .select({ slug: projects.slug })
    .from(projects)
    .where(
      and(eq(projects.id, input.targetProjectIdentity), eq(projects.accountId, input.accountId)),
    )
    .for("share")
    .limit(1);
  const [child] = await tx
    .select()
    .from(tasks)
    .where(
      and(
        eq(tasks.id, input.childTaskIdentity),
        eq(tasks.projectId, input.targetProjectIdentity),
        eq(tasks.parentTaskId, input.parentTaskIdentity),
        eq(tasks.number, input.childNumber),
      ),
    )
    .limit(1);
  if (!target || !child) throw new HandoffRefusal("target_deleted");
  if (child.createdBy !== input.principalUserId) throw new HandoffRefusal("principal_ineligible");
  const [row] = await tx
    .insert(taskChildAdmissions)
    .values({
      ...input,
      ...(await initialHandoffTargetLabel(tx, input.targetProjectIdentity, target.slug)),
    })
    .returning();
  if (!row) throw new Error("child admission insert failed");
  return row;
}

/** Immutable child identity also resolves retained provenance after deletion. */
export async function loadChildAdmission(
  db: AppDb | Tx,
  childId: string,
): Promise<ChildAdmission | null> {
  const [row] = await db
    .select()
    .from(taskChildAdmissions)
    .where(eq(taskChildAdmissions.childTaskIdentity, childId))
    .limit(1);
  return row ?? null;
}

export async function loadChildAdmissionsForParent(
  db: AppDb | Tx,
  parentTaskId: string,
): Promise<ChildAdmission[]> {
  return db
    .select()
    .from(taskChildAdmissions)
    .where(eq(taskChildAdmissions.parentTaskIdentity, parentTaskId))
    .orderBy(asc(taskChildAdmissions.id));
}

/**
 * Authority ancestry follows parent edges (across nested goals) and, from a
 * parentless `create_task` draft (`draftProvenanceSql`), its `related_task_id`
 * edge to the creator. No other related-task provenance is followed.
 */
export async function resolveAdmissionAncestry(
  db: AppDb | Tx,
  taskId: string,
): Promise<ChildAdmission | null> {
  // The walk stops at the nearest admitted id, a deleted task, a parentless
  // task that is not a proven draft, or a repeated id; the admission lookup
  // alone resolves a deleted child. A linked child's draft is thus governed by
  // the creator's admission.
  const next = sql`COALESCE(t.parent_task_id, CASE WHEN ${draftProvenanceSql(sql`t`)} THEN t.related_task_id END)`;
  const terminal = sql`(
    WITH RECURSIVE chain(id, depth, seen, cycle) AS (
      SELECT ${taskId}::text, 1, ARRAY[${taskId}::text], false
      UNION ALL
      SELECT n.id, c.depth + 1, c.seen || n.id, n.id = ANY(c.seen)
      FROM chain c JOIN tasks t ON t.id = c.id
      -- OFFSET 0 keeps the planner from inlining n.id into each reference, so
      -- the draft-provenance subplan is planned and evaluated once per step.
      CROSS JOIN LATERAL (SELECT ${next} AS id OFFSET 0) n
      WHERE NOT c.cycle AND n.id IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM task_child_admissions a WHERE a.child_task_identity = c.id
        )
    )
    SELECT id, cycle FROM chain ORDER BY depth DESC LIMIT 1
  ) AS admission_terminal`;
  const [row] = await db
    .select({ cycle: sql<boolean>`admission_terminal.cycle`, admission: taskChildAdmissions })
    .from(terminal)
    .leftJoin(
      taskChildAdmissions,
      sql`${taskChildAdmissions.childTaskIdentity} = admission_terminal.id AND NOT admission_terminal.cycle`,
    );
  if (row?.cycle) throw new HandoffRefusal("source_unavailable");
  return row?.admission ?? null;
}
