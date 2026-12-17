import { beforeTagOwnerChange } from "@/server/integrations/forge/tag-owner";
import { isManagerKind } from "@/lib/manager-task";
import { isRetryableDbError } from "@/server/db/error";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import { prepareHardDelete } from "@/server/engine/hard-delete";
import { settleExactTaskDeletion } from "@/server/engine/hard-deletion";
import { prelockTaskHandoffDeletion } from "@/server/engine/handoff-return";
import { LONG_LOCK_TIMEOUT_CONTENTION_RETRY, withDbRetry } from "@/server/db/retry";
import { publicErrorMessage } from "@/server/public-error";
import type { DueWorkOutcome } from "@/server/scheduler/due-work";
import {
  assertRetentionLease,
  RetentionLeaseExpiredError,
} from "@/server/scheduler/retention-lease";
/* oxlint-disable unc/no-owner-write-outside-task-boundary */
import { and, eq, inArray, isNull, lte, notExists, or, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import {
  tasks,
  agents,
  taskStates,
  projects,
  taskRetentionClaims,
  pendingAgentInputs,
  providerEventReceipts,
  integrationOutbox,
  resultMemberMergeCommands,
  taskEffects,
  canvasImportRequests,
} from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import {
  withNotificationPublicationTransaction,
  collectDeletedTaskNotificationKeys,
} from "@/server/notifications/notifications";
import {
  wave1TaskRetentionUnpinnedSql,
  prepareTaskDocumentsForRetention,
  preDeleteTaskRetentionResults,
} from "@/server/db/wave1-deletion";
import {
  cleanupTaskWorktrees,
  CleanupAuthorityLostError,
  WorktreeCleanupPendingError,
} from "@/server/engine/worktree-cleanup";
import { archiveTaskAnalytics } from "@/server/db/analytics-archive";
import { deleteUnretainedWireframesForTask } from "@/server/engine/retention/wireframes";
import { lockCanvasTasksInTransaction } from "@/server/integrations/slack/canvas-lock";
import { markCanvasMirrorsForTasksDirty } from "@/server/integrations/slack/canvas-mirror";
import { registerTaskCardDelete } from "@/server/task-state/card-cursor";
import {
  armProviderMergeRepair,
  armTaskDataRetention,
  renewRetentionLease,
} from "@/server/scheduler/due-work-producers";
import { abandonOrphanedMemberMerge } from "@/server/engine/results/member-merge";
import { settleFencedClosedTaskReceipt } from "@/server/engine/results/provider-merge-binding-repair";
import { closedTaskReceiptFenced } from "@/server/scheduler/due-owner-liveness";
import { taskDataRetentionColumns } from "@/server/scheduler/due-work-jobs";

import {
  discoverTaskRetentionGroup,
  lockTaskRetentionGroup,
  RetentionGroupChanged,
} from "@/server/db/task-retention-group";
import {
  acquireCleanupGateFences,
  mergeBlocksSql,
  outboxBlocksSql,
  receiptBlocksSql,
  reconcileBlocksSql,
  pendingTaskRequestSql,
  renewThroughCleanupGate,
  timestampAt,
  type CapturedGroup,
  type RetentionBlocker,
} from "@/server/engine/retention/task-retention-gate";

const DAY_MS = 86_400_000;
const LEASE_MS = 10 * 60_000;
type TaskRow = typeof tasks.$inferSelect;
/** The claimed owner row: the `taskDataRetentionColumns` fields. */
type RetentionClaimRow = Pick<TaskRow, "id" | "projectId" | "taskDataRetentionClaimToken">;
class RetentionAuthorityChanged extends Error {}
class CleanupGateRefused extends Error {}
const sameDate = (a: Date | null, b: Date | null): boolean => a?.getTime() === b?.getTime();

async function leaseTime(tx: Tx, now?: Date): Promise<Date> {
  if (now) return now;
  const clock = await tx.execute<{ at: string }>(sql`SELECT clock_timestamp() AS at`);
  const current = clock.rows[0];
  if (!current) throw new Error("database clock returned no row");
  return new Date(current.at);
}

/**
 * One statement per blocker kind over the whole group, naming the first kind
 * found. Task ownership fences receipt creation; final deletion also locks the
 * group's receipt, merge and in-flight outbox rows in id order.
 */
async function providerWorkBlocker(
  tx: Tx,
  taskIds: string[],
  now: Date,
  lockReceipts = false,
): Promise<RetentionBlocker | null> {
  const receiptWork = "provider_receipt_work_pending";
  const outboxWork = "integration_outbox_work_pending";
  const at = timestampAt(now);
  if (lockReceipts) {
    const receipts = await tx
      .select({ id: providerEventReceipts.id, blocks: sql<boolean>`${receiptBlocksSql(at)}` })
      .from(providerEventReceipts)
      .where(inArray(providerEventReceipts.taskId, taskIds))
      .orderBy(providerEventReceipts.id)
      .for("update");
    if (receipts.some((receipt) => receipt.blocks)) return receiptWork;
  } else {
    const [receipt] = await tx
      .select({ id: providerEventReceipts.id })
      .from(providerEventReceipts)
      .where(and(inArray(providerEventReceipts.taskId, taskIds), receiptBlocksSql(at)))
      .limit(1);
    if (receipt) return receiptWork;
  }
  const [reconciliation] = await tx
    .select({ id: taskEffects.id })
    .from(taskEffects)
    .where(and(inArray(taskEffects.taskId, taskIds), reconcileBlocksSql()))
    .limit(1);
  if (
    reconciliation ||
    (await tx.execute(sql`select 1 where ${pendingTaskRequestSql(taskIds)}`)).rows.length
  )
    return receiptWork;
  if (lockReceipts) {
    const merges = await tx
      .select({ id: resultMemberMergeCommands.id, blocks: sql<boolean>`${mergeBlocksSql()}` })
      .from(resultMemberMergeCommands)
      .where(inArray(resultMemberMergeCommands.taskId, taskIds))
      .orderBy(resultMemberMergeCommands.id)
      .for("update");
    if (merges.some((merge) => merge.blocks)) return receiptWork;
    const outbox = await tx
      .select({ id: integrationOutbox.id })
      .from(integrationOutbox)
      .where(and(inArray(integrationOutbox.taskId, taskIds), outboxBlocksSql()))
      .orderBy(integrationOutbox.id)
      .for("update");
    return outbox.length > 0 ? outboxWork : null;
  }
  const [merge] = await tx
    .select({ id: resultMemberMergeCommands.id })
    .from(resultMemberMergeCommands)
    .where(and(inArray(resultMemberMergeCommands.taskId, taskIds), mergeBlocksSql()))
    .limit(1);
  if (merge) return receiptWork;
  const [outbox] = await tx
    .select({ id: integrationOutbox.id })
    .from(integrationOutbox)
    .where(and(inArray(integrationOutbox.taskId, taskIds), outboxBlocksSql()))
    .limit(1);
  return outbox ? outboxWork : null;
}

/** Lock and prove the complete component under the initiating due-work lease. */
async function inspect(
  tx: Tx,
  row: RetentionClaimRow,
  now?: Date,
  captured?: CapturedGroup,
  final = false,
) {
  const [project] = await tx
    .select()
    .from(projects)
    .where(eq(projects.id, row.projectId))
    .for("key share");
  if (!project) return null;
  const [owner] = await tx
    .select()
    .from(tasks)
    .where(
      and(
        eq(tasks.id, row.id),
        eq(tasks.taskDataRetentionClaimToken, row.taskDataRetentionClaimToken ?? ""),
      ),
    );
  if (!owner) return null;
  const taskIds = captured
    ? [...captured.keys()]
    : await discoverTaskRetentionGroup(tx, row.projectId, row.id);
  if (final) await lockCanvasTasksInTransaction(tx, taskIds);
  // The revalidating inspections (captured snapshots) precede file cleanup and
  // deletion, so only they fence references to the members.
  const members = await lockTaskRetentionGroup(tx, row.projectId, taskIds, {
    fenceReferences: captured !== undefined,
  });
  const task = members.find((member) => member.id === row.id);
  if (!task || task.taskDataRetentionClaimToken !== row.taskDataRetentionClaimToken) return null;
  await assertRetentionLease(tx, "task-data-retention", task.taskDataRetentionClaimUntil, now);
  const states = await tx
    .select()
    .from(taskStates)
    .where(inArray(taskStates.taskId, taskIds))
    .orderBy(taskStates.taskId)
    .for("update");
  // A policy change locks every closed task of the project, so the held
  // members freeze the policy from here; the earlier project read may be stale.
  const [policy] = await tx
    .select({ taskDataRetentionDays: projects.taskDataRetentionDays })
    .from(projects)
    .where(eq(projects.id, row.projectId));
  const retentionDays = policy?.taskDataRetentionDays ?? null;
  if (retentionDays === null || retentionDays <= 0) return null;
  let deadline = new Date(0);
  const snapshots: CapturedGroup = new Map();
  for (const member of members) {
    const state = states.find((entry) => entry.taskId === member.id);
    if (
      !state?.finishedAt ||
      state.phase !== "closed" ||
      !(
        state.outcome === "success" ||
        state.outcome === "abandoned" ||
        (state.outcome === "error" && member.errorArchivedAt !== null)
      )
    )
      return null;
    const prior = captured?.get(member.id);
    if (
      prior &&
      (state.cycle !== prior.cycle ||
        state.phase !== prior.phase ||
        state.outcome !== prior.outcome ||
        !sameDate(state.finishedAt, prior.finishedAt) ||
        !sameDate(member.errorArchivedAt, prior.archiveAt))
    )
      return null;
    snapshots.set(member.id, {
      cycle: state.cycle,
      phase: state.phase,
      outcome: state.outcome,
      finishedAt: state.finishedAt,
      archiveAt: member.errorArchivedAt,
    });
    deadline = new Date(
      Math.max(
        deadline.getTime(),
        Math.max(
          state.finishedAt.getTime(),
          member.errorArchivedAt?.getTime() ?? state.finishedAt.getTime(),
        ) +
          retentionDays * DAY_MS,
      ),
    );
  }
  const at = await dueWorkTime(tx, now);
  const probe = await tx.execute<{ unpinned: boolean }>(sql`
    SELECT bool_and(${wave1TaskRetentionUnpinnedSql(tasks.id)}) AS unpinned
    FROM ${tasks}
    WHERE ${inArray(tasks.id, taskIds)}
  `);
  const unpinned = probe.rows[0]?.unpinned === true;
  const blocker =
    deadline <= at && unpinned ? await providerWorkBlocker(tx, taskIds, at, final) : null;
  return {
    project,
    members,
    taskIds,
    snapshots,
    deadline,
    at,
    mature: deadline <= at,
    unpinned,
    blocker,
  };
}

const LIVE_EFFECT_STATES = ["pending", "leased", "ambiguous"] as const;

/**
 * Give an orphaned blocker of a closed group an owner, so the retry can
 * delete it: a pending receipt whose reconcile is no longer live gets its one
 * reconcile revival armed, or settles once that revival is spent, and a merge
 * command no live effect owns is abandoned.
 */
async function healOrphanedRetentionWork(db: AppDb, taskIds: string[]): Promise<void> {
  const receipts = await db
    .select({
      id: providerEventReceipts.id,
      resolution: providerEventReceipts.resolution,
      repairRetryLastError: providerEventReceipts.repairRetryLastError,
      repairRetryFirstFailedAt: providerEventReceipts.repairRetryFirstFailedAt,
    })
    .from(providerEventReceipts)
    .where(
      and(
        inArray(providerEventReceipts.taskId, taskIds),
        eq(providerEventReceipts.resolution, "pending"),
        isNull(providerEventReceipts.repairDueAt),
        or(
          isNull(providerEventReceipts.repairClaimUntil),
          lte(providerEventReceipts.repairClaimUntil, sql`clock_timestamp()`),
        ),
        notExists(
          db
            .select({ id: taskEffects.id })
            .from(taskEffects)
            .where(
              and(
                eq(taskEffects.taskId, providerEventReceipts.taskId),
                eq(taskEffects.effectKind, "provider_merge_reconcile"),
                eq(taskEffects.target, providerEventReceipts.id),
                inArray(taskEffects.state, [...LIVE_EFFECT_STATES]),
              ),
            ),
        ),
      ),
    )
    .orderBy(providerEventReceipts.id);
  for (const receipt of receipts) {
    if (closedTaskReceiptFenced(receipt)) {
      await settleFencedClosedTaskReceipt(db, receipt.id);
    } else {
      await armProviderMergeRepair(db, { receiptId: receipt.id });
    }
  }
  const commands = await db
    .select({ id: resultMemberMergeCommands.id })
    .from(resultMemberMergeCommands)
    .where(
      and(
        inArray(resultMemberMergeCommands.taskId, taskIds),
        inArray(resultMemberMergeCommands.state, ["pending", "reconciling"]),
        notExists(
          db
            .select({ id: taskEffects.id })
            .from(taskEffects)
            .where(
              and(
                eq(taskEffects.taskId, resultMemberMergeCommands.taskId),
                eq(taskEffects.effectKind, "result_member_merge"),
                eq(taskEffects.target, resultMemberMergeCommands.id),
                inArray(taskEffects.state, [...LIVE_EFFECT_STATES]),
              ),
            ),
        ),
      ),
    )
    .orderBy(resultMemberMergeCommands.id);
  for (const command of commands) await abandonOrphanedMemberMerge(db, command.id);
}

async function ownsGroupClaims(tx: Tx, taskIds: string[], ownerId: string, token: string) {
  const claims = await tx
    .select()
    .from(taskRetentionClaims)
    .where(inArray(taskRetentionClaims.taskId, taskIds))
    .orderBy(taskRetentionClaims.taskId)
    .for("update");
  return (
    claims.length === taskIds.length &&
    claims.every(
      (claim) => claim.token === token && (claim.leaseOwnerTaskId ?? claim.taskId) === ownerId,
    )
  );
}

/** Reclaim one complete Result- and goal-linked component under the incoming due-work lease. */
export async function runTaskDataRetention(
  db: AppDb,
  row: RetentionClaimRow,
  now?: Date,
): Promise<Date | null | DueWorkOutcome> {
  const token = row.taskDataRetentionClaimToken;
  if (!token) return null;
  let claimed = false;
  const nextEvaluation = async (): Promise<Date | null | DueWorkOutcome> => {
    const checked = await withDbRetry(() => db.transaction((tx) => inspect(tx, row, now)), {
      extraRetryableCodes: new Set(["55P03"]),
      ...LONG_LOCK_TIMEOUT_CONTENTION_RETRY,
    });
    if (!checked) return null;
    if (!checked.mature) return checked.deadline;
    if (!checked.unpinned) return null;
    if (!checked.blocker) return { retryable: "retention_authority_changed" };
    await healOrphanedRetentionWork(db, checked.taskIds);
    return { retryable: checked.blocker };
  };
  try {
    const candidate = await withDbRetry(
      () =>
        db.transaction(async (tx) => {
          const checked = await inspect(tx, row, now);
          if (!checked?.mature || !checked.unpinned || checked.blocker) return checked;
          const active = await tx.execute<{ task_id: string }>(sql`
        SELECT c.task_id FROM task_retention_claims c
        JOIN tasks owner ON owner.id = coalesce(c.lease_owner_task_id, c.task_id)
        WHERE ${inArray(sql`c.task_id`, checked.taskIds)}
          AND c.token = owner.task_data_retention_claim_token
          AND owner.task_data_retention_claim_until > ${await leaseTime(tx, now)}
          AND (owner.id <> ${row.id} OR c.token <> ${token})
      `);
          if (active.rows.length > 0)
            throw new RetentionAuthorityChanged("retention group cleanup is in progress");
          await tx
            .insert(taskRetentionClaims)
            .values(checked.taskIds.map((taskId) => ({ taskId, token, leaseOwnerTaskId: row.id })))
            .onConflictDoUpdate({
              target: taskRetentionClaims.taskId,
              set: { token, leaseOwnerTaskId: row.id },
            });
          return checked;
        }),
      { extraRetryableCodes: new Set(["55P03"]), ...LONG_LOCK_TIMEOUT_CONTENTION_RETRY },
    );
    if (!candidate?.mature || !candidate.unpinned)
      return candidate && !candidate.mature ? candidate.deadline : null;
    if (candidate.blocker) {
      await healOrphanedRetentionWork(db, candidate.taskIds);
      return { retryable: candidate.blocker };
    }
    claimed = true;
    const fullRecheck = async (): Promise<void> => {
      const valid = await withDbRetry(
        () =>
          db.transaction(async (tx) => {
            const checked = await inspect(tx, row, now, candidate.snapshots);
            if (!checked?.mature || !checked.unpinned || checked.blocker) return false;
            if (!(await ownsGroupClaims(tx, checked.taskIds, row.id, token))) return false;
            return renewRetentionLease(tx, taskDataRetentionColumns, {
              id: row.id,
              token,
              leaseMs: LEASE_MS,
              now: await leaseTime(tx, now),
            });
          }),
        { extraRetryableCodes: new Set(["55P03"]), ...LONG_LOCK_TIMEOUT_CONTENTION_RETRY },
      );
      if (!valid) throw new RetentionAuthorityChanged("task retention authority changed");
    };
    // Each cleanup step passes the fenced gate: its locks first, then the checks on a
    // snapshot taken under them. Contention or any change falls back to the full check.
    const gatePasses = (): Promise<boolean> =>
      db
        .transaction(async (tx) => {
          if (!(await acquireCleanupGateFences(tx, candidate))) throw new CleanupGateRefused();
          return renewThroughCleanupGate(
            tx,
            { ownerId: row.id, token, leaseMs: LEASE_MS, now },
            candidate,
          );
        })
        .catch((error: Error) => {
          if (error instanceof CleanupGateRefused || isRetryableDbError(error, new Set(["55P03"])))
            return false;
          throw error;
        });
    const beforeCleanup = async (): Promise<void> => {
      if (!(await gatePasses())) await fullRecheck();
    };
    await fullRecheck();
    let cleanupPending = false;
    for (const member of candidate.members) {
      try {
        await cleanupTaskWorktrees(db, member.id, null, {
          deleteAllUploads: true,
          purgeSessions: true,
          beforeCleanup,
          retentionClaim: { ownerTaskId: row.id, token, clock: now },
        });
      } catch (error) {
        if (
          !(error instanceof WorktreeCleanupPendingError) ||
          error instanceof CleanupAuthorityLostError
        )
          throw error;
        cleanupPending = true;
      }
    }
    if (cleanupPending) return { retryable: "Runtime cleanup is pending" };
    const deleted = await withDbRetry(
      () =>
        withNotificationPublicationTransaction(db, async (tx) => {
          await tx.execute(sql`SELECT set_config('statement_timeout', '300000', true)`);
          await prepareHardDelete(tx, { taskIds: [...candidate.snapshots.keys()], projectIds: [] });
          await prelockTaskHandoffDeletion(tx, [...candidate.snapshots.keys()]);
          const checked = await inspect(tx, row, now, candidate.snapshots, true);
          if (!checked?.mature || !checked.unpinned || checked.blocker) return false;
          if (!(await ownsGroupClaims(tx, checked.taskIds, row.id, token))) return false;
          if ((await settleExactTaskDeletion(tx, checked.taskIds)).status === "deferred")
            return false;
          await beforeTagOwnerChange(tx, checked.taskIds);
          const { validatedTaskIds } = await preDeleteTaskRetentionResults(tx, checked.taskIds);
          for (const member of checked.members) {
            await deleteUnretainedWireframesForTask(tx, {
              projectId: member.projectId,
              taskId: member.id,
              deletingTaskIds: checked.taskIds,
            });
            registerTaskCardDelete(tx, {
              privateDelete: isManagerKind(member),
              projectId: member.projectId,
              taskId: member.id,
            });
            await prepareTaskDocumentsForRetention(tx, {
              projectId: member.projectId,
              taskId: member.id,
              deletingTaskIds: checked.taskIds,
            });
          }
          await markCanvasMirrorsForTasksDirty(tx, checked.taskIds);
          await tx
            .delete(canvasImportRequests)
            .where(inArray(canvasImportRequests.hostTaskId, checked.taskIds));
          const outgoing = await tx
            .select({ sourceChildTaskId: pendingAgentInputs.sourceChildTaskId })
            .from(pendingAgentInputs)
            .where(
              or(
                inArray(pendingAgentInputs.taskId, checked.taskIds),
                inArray(
                  pendingAgentInputs.targetAgentId,
                  tx
                    .select({ id: agents.id })
                    .from(agents)
                    .where(inArray(agents.taskId, checked.taskIds)),
                ),
              ),
            );
          for (const childId of [
            ...new Set(outgoing.map((input) => input.sourceChildTaskId)),
          ].sort())
            if (childId && !checked.taskIds.includes(childId))
              await armTaskDataRetention(tx, childId, { now });
          await collectDeletedTaskNotificationKeys(tx, checked.taskIds);
          const leaseOwner = checked.members.find((member) => member.id === row.id);
          await assertRetentionLease(
            tx,
            "task-data-retention",
            leaseOwner?.taskDataRetentionClaimUntil ?? null,
            now,
          );
          // The cascade below removes agents and events; keep their analytics.
          await archiveTaskAnalytics(tx, checked.taskIds, { validatedTaskIds, now: checked.at });
          await tx.delete(tasks).where(inArray(tasks.id, checked.taskIds));
          return true;
        }),
      { extraRetryableCodes: new Set(["55P03"]), ...LONG_LOCK_TIMEOUT_CONTENTION_RETRY },
    );
    return deleted ? null : await nextEvaluation();
  } catch (error) {
    if (error instanceof RetentionLeaseExpiredError) throw error;
    if (error instanceof RetentionGroupChanged) return { retryable: error.message };
    if (error instanceof RetentionAuthorityChanged) return await nextEvaluation();
    const cause = error instanceof Error ? error : new Error(String(error));
    return { retryable: publicErrorMessage(cause), error: cause };
  } finally {
    if (claimed)
      await db
        .delete(taskRetentionClaims)
        .where(
          and(
            eq(taskRetentionClaims.leaseOwnerTaskId, row.id),
            eq(taskRetentionClaims.token, token),
          ),
        );
  }
}
