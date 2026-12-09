import { lockTaskBatch } from "@/server/task-state/task-batch-locks";
import { and, asc, eq, gt } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { projects, projectQuotaPolicyWork, tasks } from "@/server/db/schema";
import { dbNow } from "@/server/db/sql-clock";
import { requestTaskDispatch } from "@/server/engine/scheduler-dispatch";
import { productionTaskEntityMutationBoundary } from "@/server/engine/user-signals";
import { completeDueRow } from "@/server/scheduler/due-work";
import type { Tx } from "@/server/task-state/tx";

export const QUOTA_POLICY_PUBLICATION_BATCH = 100;
export const quotaPolicyWorkColumns = {
  table: projectQuotaPolicyWork,
  idColumn: projectQuotaPolicyWork.projectId,
  dueColumn: projectQuotaPolicyWork.availableAt,
  claimTokenColumn: projectQuotaPolicyWork.claimToken,
  rowLock: "update" as const,
  claimUntilColumn: projectQuotaPolicyWork.claimUntil,
  retryAttemptsColumn: projectQuotaPolicyWork.retryAttempts,
  retryNotBeforeColumn: projectQuotaPolicyWork.retryNotBefore,
  retryLastErrorColumn: projectQuotaPolicyWork.retryLastError,
  retryFirstFailedAtColumn: projectQuotaPolicyWork.retryFirstFailedAt,
  retryGaveUpAtColumn: projectQuotaPolicyWork.retryGaveUpAt,
};

async function publicationPage(tx: Tx, projectId: string, after: string | null) {
  const candidates = await tx
    .select({ id: tasks.id })
    .from(tasks)
    .where(and(eq(tasks.projectId, projectId), after === null ? undefined : gt(tasks.id, after)))
    .orderBy(asc(tasks.id))
    .limit(QUOTA_POLICY_PUBLICATION_BATCH + 1);
  const locked = await lockTaskBatch(
    tx,
    candidates.map((task) => task.id),
  );
  const existing = new Set(locked.map((task) => task.id));
  const page = candidates.slice(0, QUOTA_POLICY_PUBLICATION_BATCH);
  const more = candidates.length > QUOTA_POLICY_PUBLICATION_BATCH;
  // Pagination follows discovery order, not lock order or concurrent deletions.
  return {
    taskIds: page.filter((task) => existing.has(task.id)).map((task) => task.id),
    more,
    afterTaskId: more ? (page.at(-1)?.id ?? null) : null,
  };
}

/**
 * Publish a bounded first page with the policy write and retain the rest durably.
 *
 * Lock order: `beforeProjectLock`'s rows, the project `FOR NO KEY UPDATE`, then a page of its tasks
 * `FOR NO KEY UPDATE` (parent-first). Any transaction that locks both takes the project first
 * (`lockProjectRow`). Exceptions that cannot close a cycle with this order:
 * - `FOR KEY SHARE` on the project (`lockProjectInsertFence`, FK rechecks)
 *   does not conflict with `NO KEY UPDATE`;
 * - project deletion locks its tasks `NOWAIT` and retries on 55P03;
 * - the Result card claim loops lock with `SKIP LOCKED` and never wait;
 * - re-locking a project the transaction already holds never waits.
 */
export async function mutateProjectQuotaPolicy<T>(
  db: AppDb,
  projectId: string,
  next: boolean | undefined,
  mutate: (tx: Tx) => Promise<T>,
  options: {
    /**
     * Runs first in the transaction, before any project lock. Locks that order
     * before `projects` (the coverage fence's integration row) go here.
     */
    beforeProjectLock?: (tx: Tx) => Promise<void>;
  } = {},
): Promise<T> {
  if (next === undefined)
    return db.transaction(async (tx) => {
      await options.beforeProjectLock?.(tx);
      return mutate(tx);
    });
  const boundary = productionTaskEntityMutationBoundary(db);
  let taskIds: string[] = [];
  const commit = await db.transaction(async (tx) => {
    await options.beforeProjectLock?.(tx);
    const [before] = await tx
      .select({ autoResumeOnQuota: projects.autoResumeOnQuota })
      .from(projects)
      .where(eq(projects.id, projectId))
      .for("no key update")
      .limit(1);
    if (!before || before.autoResumeOnQuota === next)
      return { value: await mutate(tx), installs: [] };
    const page = await publicationPage(tx, projectId, null);
    taskIds = page.taskIds;
    const apply = async (tx: Tx) => {
      const value = await mutate(tx);
      const [after] = await tx
        .select({ autoResumeOnQuota: projects.autoResumeOnQuota })
        .from(projects)
        .where(eq(projects.id, projectId))
        .limit(1);
      if (!after || after.autoResumeOnQuota === before.autoResumeOnQuota)
        return { value, targets: [] };
      const more = page.more;
      const values = {
        afterTaskId: page.afterTaskId,
        availableAt: more ? dbNow() : null,
        claimToken: null,
        claimUntil: null,
        retryAttempts: 0,
        retryFirstFailedAt: null,
        retryNotBefore: null,
        retryGaveUpAt: null,
        retryLastError: null,
      };
      await tx
        .insert(projectQuotaPolicyWork)
        .values({ projectId, ...values })
        .onConflictDoUpdate({ target: projectQuotaPolicyWork.projectId, set: values });
      if (after.autoResumeOnQuota && taskIds.length > 0) await requestTaskDispatch(tx, taskIds);
      return {
        value,
        targets: taskIds.map((taskId) => ({ taskId, sources: ["projects.quota_policy" as const] })),
      };
    };
    if (taskIds.length === 0) return { value: (await apply(tx)).value, installs: [] };
    return boundary.mutateBatchInTransaction(tx, taskIds, apply);
  });
  return boundary.settle(Promise.resolve(commit), taskIds);
}

/** Each page, cursor advance and lease completion commit with the card versions. */
export async function publishProjectQuotaPolicyPage(
  db: AppDb,
  claimed: typeof projectQuotaPolicyWork.$inferSelect,
): Promise<void> {
  const token = claimed.claimToken;
  if (!token) throw new Error("quota policy publication has no lease");
  const boundary = productionTaskEntityMutationBoundary(db);
  let taskIds: string[] = [];
  const commit = await db.transaction(async (tx) => {
    const [project] = await tx
      .select({ autoResumeOnQuota: projects.autoResumeOnQuota })
      .from(projects)
      .where(eq(projects.id, claimed.projectId))
      .for("no key update")
      .limit(1);
    const [work] = await tx
      .select()
      .from(projectQuotaPolicyWork)
      .where(
        and(
          eq(projectQuotaPolicyWork.projectId, claimed.projectId),
          eq(projectQuotaPolicyWork.claimToken, token),
        ),
      )
      .for("update")
      .limit(1);
    if (!project || !work) return { value: undefined, installs: [] };
    const page = await publicationPage(tx, work.projectId, work.afterTaskId);
    taskIds = page.taskIds;
    const apply = async (tx: Tx) => {
      const more = page.more;
      await tx
        .update(projectQuotaPolicyWork)
        .set({ afterTaskId: page.afterTaskId })
        .where(eq(projectQuotaPolicyWork.projectId, work.projectId));
      await completeDueRow(tx, {
        ...quotaPolicyWorkColumns,
        id: work.projectId,
        token: token,
        outcome: { next: more ? new Date() : null },
      });
      if (project.autoResumeOnQuota && taskIds.length > 0) await requestTaskDispatch(tx, taskIds);
      return {
        value: undefined,
        targets: taskIds.map((taskId) => ({ taskId, sources: ["projects.quota_policy" as const] })),
      };
    };
    if (taskIds.length === 0) return { value: (await apply(tx)).value, installs: [] };
    return boundary.mutateBatchInTransaction(tx, taskIds, apply);
  });
  await boundary.settle(Promise.resolve(commit), taskIds);
}
