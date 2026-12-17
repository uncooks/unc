import { beforeTagOwnerChange } from "@/server/integrations/forge/tag-owner";
import { isManagerKind } from "@/lib/manager-task";
import { isRetryableDbError } from "@/server/db/error";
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
import { and, eq, inArray, isNull, lte, notExists, notInArray, or, sql } from "drizzle-orm";
import { isDeepStrictEqual } from "node:util";
import { Pool } from "pg";
import type { AppDb } from "@/server/db/client";
import {
  tasks,
  accounts,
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
  applyTaskAttachmentRelease,
  captureTaskAttachmentRelease,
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

import { lockTaskRetentionGroup, RetentionGroupChanged } from "@/server/db/task-retention-group";
import {
  discoverTaskRetentionComponent,
  proveTaskRetentionComponent,
  type TaskRetentionComponentDiscovery,
} from "@/server/db/task-retention-components";
import {
  acquireTaskRetentionEnrollmentGuards,
  insertTaskRetentionCleanupWitness,
  removeTaskRetentionCleanupWitness,
} from "@/server/db/task-retention-witness";
import {
  mergeBlocksSql,
  outboxBlocksSql,
  receiptBlocksSql,
  reconcileBlocksSql,
  pendingTaskRequestSql,
  renewThroughCleanupGate,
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
interface CapturedState {
  cycle: number;
  phase: string;
  outcome: string | null;
  finishedAt: Date | null;
  archiveAt: Date | null;
}
type CapturedGroup = Map<string, CapturedState>;
type Candidate = Extract<TaskRetentionComponentDiscovery, { kind: "candidate" }>;
type TaskRow = typeof tasks.$inferSelect;
/** The claimed owner row: the `taskDataRetentionColumns` fields. */
type RetentionClaimRow = Pick<TaskRow, "id" | "projectId" | "taskDataRetentionClaimToken">;
class RetentionAuthorityChanged extends Error {}
class RetentionAttachmentPinned extends Error {}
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

interface InspectionOptions {
  authorityProjectIds?: readonly string[];
  authorityTaskIds?: readonly string[];
  final?: boolean;
}

/** Acquire all ordinary owners before reading the proof on a fresh snapshot. */
async function lockRetentionInspection(
  tx: Tx,
  discovery: Candidate,
  options: InspectionOptions = {},
) {
  const { taskIds } = discovery;
  const scope = await tx
    .select({ id: tasks.id, projectId: tasks.projectId })
    .from(tasks)
    .where(inArray(tasks.id, taskIds));
  const projectIds = [
    ...new Set([...scope.map((task) => task.projectId), ...(options.authorityProjectIds ?? [])]),
  ].sort();
  if (scope.length !== taskIds.length) throw new RetentionGroupChanged();
  const heldProjects = await tx
    .select({ id: projects.id })
    .from(projects)
    .where(inArray(projects.id, projectIds))
    .orderBy(projects.id)
    .for("key share");
  if (heldProjects.length !== projectIds.length) throw new RetentionGroupChanged();
  if (options.final) await lockCanvasTasksInTransaction(tx, taskIds);
  const members = await lockTaskRetentionGroup(tx, taskIds, {
    authorityTaskIds: options.authorityTaskIds,
    fenceReferences: true,
  });
  const expectedProjects = new Map(scope.map((task) => [task.id, task.projectId]));
  if (members.some((task) => expectedProjects.get(task.id) !== task.projectId))
    throw new RetentionGroupChanged();
  const states = await tx
    .select()
    .from(taskStates)
    .where(inArray(taskStates.taskId, taskIds))
    .orderBy(taskStates.taskId)
    .for("update");
  return { members, states, projectIds };
}

/** Prove the captured component under the initiating lease and ordinary owner fences. */
async function checkLockedRetentionInspection(
  tx: Tx,
  row: RetentionClaimRow,
  discovery: Candidate,
  locked: Awaited<ReturnType<typeof lockRetentionInspection>>,
  now?: Date,
  captured?: CapturedGroup,
  final = false,
) {
  const { taskIds } = discovery;
  const { members, states, projectIds } = locked;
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
    .select({ id: projects.id, days: projects.taskDataRetentionDays, repoUrl: projects.repoUrl })
    .from(projects)
    .innerJoin(accounts, eq(accounts.id, projects.accountId))
    .where(
      and(
        inArray(projects.id, projectIds),
        isNull(projects.canvasDeletionStartedAt),
        isNull(accounts.deletionStartedAt),
      ),
    );
  const policies = new Map(policyRows.map((policy) => [policy.id, policy]));
  const statesByTask = new Map(states.map((state) => [state.taskId, state]));
  let deadline = new Date(0);
  const snapshots: CapturedGroup = new Map();
  for (const member of members) {
    const state = statesByTask.get(member.id);
    const retentionDays = policies.get(member.projectId)?.days ?? null;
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
    policies,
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

async function inspect(
  tx: Tx,
  row: RetentionClaimRow,
  discovery: Candidate,
  now?: Date,
  captured?: CapturedGroup,
  options: InspectionOptions = {},
) {
  const locked = await lockRetentionInspection(tx, discovery, options);
  return checkLockedRetentionInspection(tx, row, discovery, locked, now, captured, options.final);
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

/** Capture surviving handoff sources before entering the ordered task owner batch. */
async function capturePendingInputRelease(tx: Tx, taskIds: string[]) {
  const sources = await tx
    .selectDistinct({ id: tasks.id, projectId: tasks.projectId })
    .from(pendingAgentInputs)
    .innerJoin(tasks, eq(tasks.id, pendingAgentInputs.sourceChildTaskId))
    .where(
      and(
        notInArray(tasks.id, taskIds),
        or(
          inArray(pendingAgentInputs.taskId, taskIds),
          inArray(
            pendingAgentInputs.targetAgentId,
            tx.select({ id: agents.id }).from(agents).where(inArray(agents.taskId, taskIds)),
          ),
        ),
      ),
    )
    .orderBy(tasks.id);
  return sources;
}

/** Reclaim one complete retention component under the incoming due-work lease. */
export async function runTaskDataRetention(
  db: AppDb,
  row: RetentionClaimRow,
  now?: Date,
): Promise<Date | null | DueWorkOutcome> {
  const token = row.taskDataRetentionClaimToken;
  if (!token) return null;
  let claimed = false;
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
  const nextEvaluation = async (): Promise<Date | null | DueWorkOutcome> => {
    try {
      const discovery = await discover();
      if (discovery.kind !== "candidate")
        return discovery.kind === "missing" ? null : discovery.nextAt;
      const checked = await withDbRetry(
        () => db.transaction((tx) => inspect(tx, row, discovery, now)),
        RETRY_OPTIONS,
      );
      if (!checked) return discovery.retainedByAttachments ? attachmentRecheck() : null;
      if (!checked.mature) return checked.deadline;
      if (!checked.unpinned) return discovery.retainedByAttachments ? attachmentRecheck() : null;
      if (!checked.blocker) return { retryable: "retention_authority_changed" };
      await healOrphanedRetentionWork(db, checked.taskIds);
      return { retryable: checked.blocker };
    } catch (error) {
      if (error instanceof RetentionAttachmentPinned) return attachmentRecheck();
      if (error instanceof RetentionGroupChanged) return await componentChanged();
      throw error;
    }
  };
  try {
    const discovery = await discover();
    if (discovery.kind !== "candidate")
      return discovery.kind === "missing" ? null : discovery.nextAt;
    const candidate = await withDbRetry(
      () =>
        db.transaction(
          async (tx) => {
            const locked = await lockRetentionInspection(tx, discovery);
            // A claim replacement locks its claim row before its task guard.
            // Take existing claims in the same tier, before taking any guards.
            await tx
              .select({ taskId: taskRetentionClaims.taskId })
              .from(taskRetentionClaims)
              .where(inArray(taskRetentionClaims.taskId, discovery.taskIds))
              .orderBy(taskRetentionClaims.taskId)
              .for("update");
            if (
              !(await acquireTaskRetentionEnrollmentGuards(tx, {
                taskIds: discovery.taskIds,
                projectIds: locked.projectIds,
              }))
            )
              throw new RetentionAuthorityChanged("task retention enrollment guard missing");
            const checked = await checkLockedRetentionInspection(tx, row, discovery, locked, now);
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
              .values(
                checked.taskIds.map((taskId) => ({ taskId, token, leaseOwnerTaskId: row.id })),
              )
              .onConflictDoUpdate({
                target: taskRetentionClaims.taskId,
                set: { token, leaseOwnerTaskId: row.id },
              });
            const enrolled = await insertTaskRetentionCleanupWitness(tx, {
              ownerId: row.id,
              token,
              expiresAt: new Date((await leaseTime(tx, now)).getTime() + LEASE_MS),
            });
            if (!enrolled)
              throw new RetentionAuthorityChanged("task retention cleanup proof already exists");
            return checked;
          },
          { isolationLevel: "read committed" },
        ),
      RETRY_OPTIONS,
    );
    if (!candidate?.mature || !candidate.unpinned)
      return candidate && !candidate.mature
        ? candidate.deadline
        : discovery.retainedByAttachments
          ? attachmentRecheck()
          : null;
    if (candidate.blocker) {
      await healOrphanedRetentionWork(db, candidate.taskIds);
      return { retryable: candidate.blocker };
    }
    claimed = true;
    const beforeCleanup = async (memberId: string): Promise<void> => {
      const passed = await db
        .transaction(
          (tx) =>
            renewThroughCleanupGate(tx, {
              ownerId: row.id,
              memberId,
              taskIds: candidate.taskIds,
              token,
              leaseMs: LEASE_MS,
              now,
            }),
          { isolationLevel: "read committed" },
        )
        .catch((error: Error) => {
          if (isRetryableDbError(error, RETRY_OPTIONS.extraRetryableCodes)) return false;
          throw error;
        });
      if (!passed) throw new RetentionAuthorityChanged("task retention cleanup proof refused");
    };
    let cleanupPending = false;
    for (const member of candidate.members) {
      try {
        await cleanupTaskWorktrees(db, member.id, null, {
          deleteAllUploads: true,
          purgeSessions: true,
          beforeCleanup: () => beforeCleanup(member.id),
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
          const scope = { taskIds: candidate.taskIds };
          const release = await captureTaskAttachmentRelease(tx, scope);
          const pending = await capturePendingInputRelease(tx, scope.taskIds);
          const authorityProjectIds = [
            ...release.projectIds,
            ...pending.map((source) => source.projectId),
          ];
          const authorityTaskIds = [...release.rearmTaskIds, ...pending.map((source) => source.id)];
          await prepareHardDelete(tx, {
            ...scope,
            projectIds: [],
            authorityProjectIds,
            authorityTaskIds,
          });
          await prelockTaskHandoffDeletion(tx, scope.taskIds);
          const checked = await inspect(tx, row, discovery, now, candidate.snapshots, {
            authorityProjectIds,
            authorityTaskIds,
            final: true,
          });
          if (!checked?.mature || !checked.unpinned || checked.blocker) return false;
          if (!(await ownsGroupClaims(tx, checked.taskIds, row.id, token))) return false;
          if (
            !isDeepStrictEqual(await captureTaskAttachmentRelease(tx, scope), release) ||
            !isDeepStrictEqual(await capturePendingInputRelease(tx, scope.taskIds), pending)
          )
            throw new HardDeletePreparationChanged();
          // Cascades invalidate this proof. Take its lock without waiting:
          // a policy writer can already own it while queueing on our task locks.
          await tx.execute(sql`
            SELECT owner_id FROM task_retention_cleanup_witnesses
            WHERE owner_id = ${row.id} AND token = ${token}
            FOR UPDATE NOWAIT
          `);
          if ((await settleExactTaskDeletion(tx, checked.taskIds)).status === "deferred")
            return false;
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
          await tx.delete(tasks).where(inArray(tasks.id, checked.taskIds));
          await removeTaskRetentionCleanupWitness(tx, { ownerId: row.id, token });
          return true;
        }),
      RETRY_OPTIONS,
    );
    if (deleted) {
      claimed = false;
      return null;
    }
    return await nextEvaluation();
  } catch (error) {
    if (error instanceof RetentionLeaseExpiredError) throw error;
    if (error instanceof RetentionAttachmentPinned) return attachmentRecheck();
    if (error instanceof RetentionGroupChanged) return await componentChanged();
    if (error instanceof RetentionAuthorityChanged) return await nextEvaluation();
    const cause = error instanceof Error ? error : new Error(String(error));
    return { retryable: publicErrorMessage(cause), error: cause };
  } finally {
    if (claimed)
      await withDbRetry(
        () =>
          db.transaction(async (tx) => {
            await tx
              .delete(taskRetentionClaims)
              .where(
                and(
                  eq(taskRetentionClaims.leaseOwnerTaskId, row.id),
                  eq(taskRetentionClaims.token, token),
                ),
              );
            await removeTaskRetentionCleanupWitness(tx, { ownerId: row.id, token });
          }),
        RETRY_OPTIONS,
      );
  }
}
