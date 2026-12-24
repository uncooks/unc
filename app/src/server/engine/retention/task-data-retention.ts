import { beforeTagOwnerChange } from "@/server/integrations/forge/tag-owner";
import { isManagerKind } from "@/lib/manager-task";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import { HardDeletePreparationChanged, prepareHardDelete } from "@/server/engine/hard-delete";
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
import {
  and,
  eq,
  inArray,
  isNull,
  lte,
  notExists,
  notInArray,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import type { AnyPgColumn, PgTable } from "drizzle-orm/pg-core";
import { isDeepStrictEqual } from "node:util";
import { Pool } from "pg";
import type { AppDb } from "@/server/db/client";
import {
  tasks,
  accounts,
  agents,
  artifacts,
  taskStates,
  projects,
  taskAttachments,
  memoryStages,
  integrationActionReceipts,
  forgeSelfOperations,
  gitPushRequests,
  taskInputMailbox,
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
  applyTaskAttachmentRelease,
  captureTaskAttachmentRelease,
  wave1TaskRetentionUnpinnedSql,
  prepareTaskDocumentsForRetention,
  preDeleteTaskRetentionResults,
} from "@/server/db/wave1-deletion";
import { deleteTaskUploads } from "@/server/engine/upload-detach";
import { queueDeletedAgentData } from "@/server/engine/deletion-agent-data";
import { archiveTaskAnalytics } from "@/server/db/analytics-archive";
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
  lockTaskRetentionGroup,
  lockTaskRetentionResultLinks,
  RetentionGroupChanged,
} from "@/server/db/task-retention-group";
import {
  discoverTaskRetentionComponent,
  proveTaskRetentionComponent,
  type TaskRetentionComponentDiscovery,
} from "@/server/db/task-retention-components";
import {
  mergeBlocksSql,
  outboxBlocksSql,
  receiptBlocksSql,
  reconcileBlocksSql,
  pendingTaskRequestSql,
  timestampAt,
  type RetentionBlocker,
} from "@/server/engine/retention/task-retention-gate";

const DAY_MS = 86_400_000;
const LEASE_MS = 10 * 60_000;
const ATTACHMENT_RECHECK_MS = 15 * 60_000;
const RETRY_OPTIONS = {
  extraRetryableCodes: new Set(["55P03"]),
  ...LONG_LOCK_TIMEOUT_CONTENTION_RETRY,
};
type Candidate = Extract<TaskRetentionComponentDiscovery, { kind: "candidate" }>;
type RetentionLeaseRow = Pick<
  typeof tasks.$inferSelect,
  "id" | "projectId" | "taskDataRetentionClaimToken"
>;
class RetentionAttachmentPinned extends Error {}

/** Name the first provider blocker found under the component's row fences. */
async function providerWorkBlocker(
  tx: Tx,
  taskIds: string[],
  now: Date,
): Promise<RetentionBlocker | null> {
  const receiptWork = "provider_receipt_work_pending";
  const [receipt] = await tx
    .select({ id: providerEventReceipts.id })
    .from(providerEventReceipts)
    .where(and(inArray(providerEventReceipts.taskId, taskIds), receiptBlocksSql(timestampAt(now))))
    .limit(1);
  if (receipt) return receiptWork;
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
  return outbox ? "integration_outbox_work_pending" : null;
}

/** Lock the FK parents before taking fresh snapshots of their dependents. */
async function lockRetentionInspection(
  tx: Tx,
  discovery: Candidate,
  authorityProjectIds: readonly string[],
  authorityTaskIds: readonly string[],
) {
  const { taskIds } = discovery;
  const scope = await tx
    .select({ id: tasks.id, projectId: tasks.projectId })
    .from(tasks)
    .where(inArray(tasks.id, taskIds));
  const projectIds = [
    ...new Set([...scope.map((task) => task.projectId), ...authorityProjectIds]),
  ].sort();
  if (scope.length !== taskIds.length) throw new RetentionGroupChanged();
  const heldProjects = await tx
    .select({ id: projects.id })
    .from(projects)
    .where(inArray(projects.id, projectIds))
    .orderBy(projects.id)
    .for("key share");
  if (heldProjects.length !== projectIds.length) throw new RetentionGroupChanged();
  await lockCanvasTasksInTransaction(tx, taskIds);
  const members = await lockTaskRetentionGroup(tx, taskIds, authorityTaskIds);
  const expectedProjects = new Map(scope.map((task) => [task.id, task.projectId]));
  if (members.some((task) => expectedProjects.get(task.id) !== task.projectId))
    throw new RetentionGroupChanged();
  await lockRetentionDependents(tx, taskIds);
  return { members, projectIds };
}

async function lockRetentionDependents(tx: Tx, taskIds: string[]): Promise<void> {
  const lock = (table: PgTable, id: AnyPgColumn, scope: SQL | undefined) =>
    tx.select({ id }).from(table).where(scope).orderBy(id).for("update", { noWait: true });
  const task = (column: AnyPgColumn) => inArray(column, taskIds);
  await lock(agents, agents.id, task(agents.taskId));
  // An incoming Result item can take KEY SHARE on an artifact before its task.
  await lock(artifacts, artifacts.id, task(artifacts.taskId));
  await lockTaskRetentionResultLinks(tx, taskIds);
  // An existing link or blocker can become active without taking its FK's lock.
  // Fence all matching rows, regardless of state.
  await lock(
    taskAttachments,
    taskAttachments.id,
    or(task(taskAttachments.taskId), task(taskAttachments.retentionSourceTaskId)),
  );
  await lock(
    pendingAgentInputs,
    pendingAgentInputs.id,
    or(pendingInputRecipients(taskIds), task(pendingAgentInputs.sourceChildTaskId)),
  );
  await lock(memoryStages, memoryStages.id, task(memoryStages.ownerTaskId));
  await lock(
    integrationActionReceipts,
    integrationActionReceipts.id,
    task(integrationActionReceipts.taskId),
  );
  await lock(providerEventReceipts, providerEventReceipts.id, task(providerEventReceipts.taskId));
  await lock(
    resultMemberMergeCommands,
    resultMemberMergeCommands.id,
    task(resultMemberMergeCommands.taskId),
  );
  await lock(integrationOutbox, integrationOutbox.id, task(integrationOutbox.taskId));
  await lock(taskEffects, taskEffects.id, task(taskEffects.taskId));
  await lock(gitPushRequests, gitPushRequests.id, task(gitPushRequests.taskId));
  await lock(forgeSelfOperations, forgeSelfOperations.id, task(forgeSelfOperations.taskId));
  await lock(taskInputMailbox, taskInputMailbox.id, task(taskInputMailbox.taskId));
  await lock(taskStates, taskStates.taskId, task(taskStates.taskId));
}

/** Read the component and eligibility under the initiating lease and all owner fences. */
async function checkLockedRetentionInspection(
  tx: Tx,
  row: RetentionLeaseRow,
  discovery: Candidate,
  { members, projectIds }: Awaited<ReturnType<typeof lockRetentionInspection>>,
  now?: Date,
) {
  const { taskIds } = discovery;
  const owner = members.find((member) => member.id === row.id);
  if (
    !owner ||
    owner.projectId !== row.projectId ||
    owner.taskDataRetentionClaimToken !== row.taskDataRetentionClaimToken
  )
    return null;
  await assertRetentionLease(tx, "task-data-retention", owner.taskDataRetentionClaimUntil, now);
  const component = await proveTaskRetentionComponent(tx, discovery);
  if (component === "changed") throw new RetentionGroupChanged();
  if (component === "pinned") throw new RetentionAttachmentPinned();
  // Policy writers lock every closed task of the project. Read the policy again
  // after these locks, rather than taking an earlier snapshot of the owner rows.
  const policyRows = await tx
    .select({ id: projects.id, days: projects.taskDataRetentionDays })
    .from(projects)
    .innerJoin(accounts, eq(accounts.id, projects.accountId))
    .where(
      and(
        inArray(projects.id, projectIds),
        isNull(projects.canvasDeletionStartedAt),
        isNull(accounts.deletionStartedAt),
      ),
    );
  const policies = new Map(policyRows.map((policy) => [policy.id, policy.days]));
  const states = await tx.select().from(taskStates).where(inArray(taskStates.taskId, taskIds));
  const statesByTask = new Map(states.map((state) => [state.taskId, state]));
  let deadline = new Date(0);
  for (const member of members) {
    const state = statesByTask.get(member.id);
    const retentionDays = policies.get(member.projectId) ?? null;
    if (retentionDays === null || retentionDays <= 0) return null;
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
  const mature = deadline <= at;
  const blocker = mature && unpinned ? await providerWorkBlocker(tx, taskIds, at) : null;
  return { members, taskIds, deadline, at, mature, unpinned, blocker };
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

/** Inputs can name a member agent even when their recipient task is outside the component. */
function pendingInputRecipients(taskIds: string[]) {
  return or(
    inArray(pendingAgentInputs.taskId, taskIds),
    sql`${pendingAgentInputs.targetAgentId} = ANY(ARRAY(
      SELECT ${agents.id} FROM ${agents} WHERE ${inArray(agents.taskId, taskIds)}
    ))`,
  );
}

/** Capture surviving handoff sources before entering the ordered task owner batch. */
async function capturePendingInputRelease(tx: Tx, taskIds: string[]) {
  const sourceIds = tx
    .selectDistinct({ id: pendingAgentInputs.sourceChildTaskId })
    .from(pendingAgentInputs)
    .where(
      and(
        pendingInputRecipients(taskIds),
        notInArray(pendingAgentInputs.sourceChildTaskId, taskIds),
      ),
    );
  const sources = await tx
    .select({ id: tasks.id, projectId: tasks.projectId })
    .from(tasks)
    .where(sql`${tasks.id} = ANY(ARRAY(${sourceIds}))`)
    .orderBy(tasks.id);
  return sources;
}

/** Reclaim one complete retention component under the incoming due-work lease. */
export async function runTaskDataRetention(
  db: AppDb,
  row: RetentionLeaseRow,
  now?: Date,
): Promise<Date | null | DueWorkOutcome> {
  const token = row.taskDataRetentionClaimToken;
  if (!token) return null;
  const componentChanged = async (): Promise<DueWorkOutcome | null> => {
    const [owner] = await db
      .select({ id: tasks.id })
      .from(tasks)
      .where(and(eq(tasks.id, row.id), eq(tasks.taskDataRetentionClaimToken, token)));
    return owner ? { retryable: "retention_group_changed" } : null;
  };
  const attachmentRecheck = () => new Date((now ?? new Date()).getTime() + ATTACHMENT_RECHECK_MS);
  const discover = () =>
    discoverTaskRetentionComponent(db, {
      projectId: row.projectId,
      taskId: row.id,
      now,
      // Cold traversal holds a dedicated PostgreSQL connection. PGlite and
      // session-bound test connections cannot renew on a separate connection.
      renewLease:
        db.$client instanceof Pool
          ? async () => {
              if (
                !(await renewRetentionLease(db, taskDataRetentionColumns, {
                  id: row.id,
                  token,
                  leaseMs: LEASE_MS,
                  now,
                }))
              )
                throw new RetentionLeaseExpiredError("task-data-retention");
            }
          : undefined,
    });
  try {
    const discovery = await discover();
    if (discovery.kind !== "candidate")
      return discovery.kind === "missing" ? null : discovery.nextAt;
    const outcome = await withDbRetry(
      () =>
        withNotificationPublicationTransaction(
          db,
          async (tx) => {
            await tx.execute(sql`SELECT set_config('statement_timeout', '300000', true)`);
            const scope = { taskIds: discovery.taskIds };
            const release = await captureTaskAttachmentRelease(tx, scope);
            const pending = await capturePendingInputRelease(tx, scope.taskIds);
            const authorityProjectIds = [
              ...release.projectIds,
              ...pending.map((source) => source.projectId),
            ];
            const authorityTaskIds = [
              ...release.rearmTaskIds,
              ...pending.map((source) => source.id),
            ];
            await prepareHardDelete(tx, {
              ...scope,
              projectIds: [],
              authorityProjectIds,
              authorityTaskIds,
            });
            await prelockTaskHandoffDeletion(tx, scope.taskIds);
            const locked = await lockRetentionInspection(
              tx,
              discovery,
              authorityProjectIds,
              authorityTaskIds,
            );
            const checked = await checkLockedRetentionInspection(tx, row, discovery, locked, now);
            if (!checked?.mature || !checked.unpinned)
              return {
                next:
                  checked && !checked.mature
                    ? checked.deadline
                    : discovery.retainedByAttachments
                      ? attachmentRecheck()
                      : null,
              };
            if (checked.blocker) return { blocker: checked.blocker };
            if (
              !isDeepStrictEqual(await captureTaskAttachmentRelease(tx, scope), release) ||
              !isDeepStrictEqual(await capturePendingInputRelease(tx, scope.taskIds), pending)
            )
              throw new HardDeletePreparationChanged();
            if ((await settleExactTaskDeletion(tx, checked.taskIds)).status === "deferred")
              return { retryable: "retention_authority_changed" };
            await deleteTaskUploads(tx, checked.taskIds);
            await markCanvasMirrorsForTasksDirty(tx, checked.taskIds);
            await applyTaskAttachmentRelease(tx, scope, release, checked.at);
            await beforeTagOwnerChange(tx, checked.taskIds);
            const { validatedTaskIds } = await preDeleteTaskRetentionResults(tx, checked.taskIds);
            for (const member of checked.members) {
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
            await tx
              .delete(canvasImportRequests)
              .where(inArray(canvasImportRequests.hostTaskId, checked.taskIds));
            for (const { id } of pending)
              await armTaskDataRetention(tx, id, { taskAlreadyLocked: true, now: checked.at });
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
            await queueDeletedAgentData(tx, { taskIds: checked.taskIds });
            await tx.delete(tasks).where(inArray(tasks.id, checked.taskIds));
            return { next: null };
          },
          { isolationLevel: "read committed" },
        ),
      RETRY_OPTIONS,
    );
    if (outcome.blocker) {
      await healOrphanedRetentionWork(db, discovery.taskIds);
      return { retryable: outcome.blocker };
    }
    return outcome.retryable ? { retryable: outcome.retryable } : (outcome.next ?? null);
  } catch (error) {
    if (error instanceof RetentionLeaseExpiredError) throw error;
    if (error instanceof RetentionAttachmentPinned) return attachmentRecheck();
    if (error instanceof RetentionGroupChanged) return await componentChanged();
    const cause = error instanceof Error ? error : new Error(String(error));
    return { retryable: publicErrorMessage(cause), error: cause };
  }
}
