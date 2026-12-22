import { providerRegistry as providerRegistryProviderRegistry } from "@/server/integrations/provider-registry";

import type { AppDb } from "@/server/db/client";
import { runProjectDeletionTransaction } from "@/server/artifacts/project-serial";
import { lockAccountDeletionAuthority } from "@/server/db/account-deletion-authority";
import type { Tx } from "@/server/task-state/tx";
import { and, asc, eq, inArray, isNull, not, or, sql, type SQLWrapper } from "drizzle-orm";
import {
  integrationActionReceipts,
  integrationActionReceiptSteps,
  integrationOutbox,
  projects,
  taskHandoffs,
  taskChildAdmissions,
  tasks,
  accounts,
  resultMemberMergeCommands,
  taskEffects,
  providerEventReceipts,
  documentBindings,
  documentBindingWork,
  canvasImportRequests,
  documents,
  taskAttachments,
  projectHookCleanups,
  projectWebhookRegistrations,
} from "@/server/db/schema";

export interface HardDeleteScope {
  afterCanvasLocks?: (tx: Tx) => Promise<void>;
  taskIds: readonly string[];
  projectIds: readonly string[];
  /** Preparation-only owners from the authorized root; never part of deletion scope. */
  authorityTaskIds?: readonly string[];
  /** Surviving project owners of resources affected by this deletion. */
  authorityProjectIds?: readonly string[];
  /** Internal account deletion also owns credential-dependent work without a project/task. */
  accountIds?: readonly string[];
}

export type HardDeleteSettlement =
  | { status: "ready" }
  | { status: "deferred"; reason: "cleanup_unavailable" };

/** Providers retain their existing receipts and queues; this boundary owns no remote ledger. */
export interface HardDeleteGuard {
  prepare(tx: Tx, scope: HardDeleteScope): Promise<void>;
  settle(tx: Tx, scope: HardDeleteScope): Promise<HardDeleteSettlement>;
}

/** Retry only a fresh root transaction, before any inverse authority acquisition. */
export class HardDeletePreparationChanged extends Error {
  readonly code = "55P03";
  constructor() {
    super("Hard deletion authority changed; retry preparation");
    this.name = "HardDeletePreparationChanged";
  }
}

export class HardDeleteCleanupPending extends Error {
  readonly code = "cleanup_unavailable";
  constructor() {
    super("Provider cleanup is still pending; retry deletion");
    this.name = "HardDeleteCleanupPending";
  }
}

/** Actual project tasks and retained historical targets share one physical deletion scope. */
async function completeScope(tx: Tx, scope: HardDeleteScope): Promise<HardDeleteScope> {
  const accountIds = [...new Set(scope.accountIds ?? [])].sort();
  const accountProjects = accountIds.length
    ? await tx
        .select({ id: projects.id })
        .from(projects)
        .where(inArray(projects.accountId, accountIds))
    : [];
  const projectIds = [
    ...new Set([...scope.projectIds, ...accountProjects.map((row) => row.id)]),
  ].sort();
  if (!projectIds.length)
    return {
      taskIds: [...new Set(scope.taskIds)].sort(),
      projectIds,
      accountIds,
      authorityTaskIds: scope.authorityTaskIds,
      afterCanvasLocks: scope.afterCanvasLocks,
      authorityProjectIds: scope.authorityProjectIds,
    };
  const actual = await tx
    .select({ id: tasks.id })
    .from(tasks)
    .where(inArray(tasks.projectId, projectIds));
  const historical = await tx
    .select({ id: taskHandoffs.targetTaskIdentity })
    .from(taskHandoffs)
    .where(inArray(taskHandoffs.targetProjectIdentity, projectIds));
  const childAdmissions = await tx
    .select({ id: taskChildAdmissions.childTaskIdentity })
    .from(taskChildAdmissions)
    .where(inArray(taskChildAdmissions.targetProjectIdentity, projectIds));
  return {
    taskIds: [
      ...new Set([
        ...childAdmissions.map((row) => row.id),
        ...scope.taskIds,
        ...actual.map((row) => row.id),
        ...historical.map((row) => row.id),
      ]),
    ].sort(),
    projectIds,
    accountIds,
    authorityTaskIds: scope.authorityTaskIds,
    afterCanvasLocks: scope.afterCanvasLocks,
    authorityProjectIds: scope.authorityProjectIds,
  };
}

/** Root callers invoke this before link/provider/project/task/document owners. No provider I/O. */
export async function prepareHardDelete(tx: Tx, scope: HardDeleteScope): Promise<void> {
  const complete = await completeScope(tx, scope);
  for (const guard of providerRegistryProviderRegistry.hardDeleteGuards())
    await guard.prepare(tx, complete);
}

/** A deferred result MUST commit its cleanup intents, without counters, tombstones or cascades. */
export async function settleHardDelete(
  tx: Tx,
  scope: HardDeleteScope,
): Promise<HardDeleteSettlement> {
  scope = await completeScope(tx, scope);
  let deferred = false;
  const owned = (table: typeof integrationOutbox | typeof integrationActionReceipts) =>
    or(
      scope.taskIds.length ? inArray(table.taskId, [...scope.taskIds]) : sql`false`,
      scope.projectIds.length ? inArray(table.projectId, [...scope.projectIds]) : sql`false`,
      scope.accountIds?.length ? inArray(table.accountId, [...scope.accountIds]) : sql`false`,
    );
  const taskScope = (column: Parameters<typeof inArray>[0]) =>
    scope.taskIds.length ? inArray(column, [...scope.taskIds]) : sql`false`;
  const projectScope = (column: Parameters<typeof inArray>[0]) =>
    scope.projectIds.length ? inArray(column, [...scope.projectIds]) : sql`false`;
  const accountScope = (column: Parameters<typeof inArray>[0]) =>
    scope.accountIds?.length ? inArray(column, [...scope.accountIds]) : sql`false`;
  const liveLease = (column: SQLWrapper) =>
    sql<boolean>`coalesce(${column} > clock_timestamp(), false)`;
  // Lease high-waters are independent of all status, claim and dispatch-marker bookkeeping.
  const outboxLeases = await tx
    .select({
      id: integrationOutbox.id,
      active: liveLease(integrationOutbox.providerDispatchLeaseUntil),
    })
    .from(integrationOutbox)
    .where(owned(integrationOutbox))
    .orderBy(asc(integrationOutbox.id))
    .for("update", { noWait: true });
  const actionLeases = await tx
    .select({
      id: integrationActionReceiptSteps.id,
      active: liveLease(integrationActionReceiptSteps.providerDispatchLeaseUntil),
    })
    .from(integrationActionReceiptSteps)
    .innerJoin(
      integrationActionReceipts,
      eq(integrationActionReceipts.id, integrationActionReceiptSteps.receiptId),
    )
    .where(owned(integrationActionReceipts))
    .orderBy(asc(integrationActionReceiptSteps.id))
    .for("update", { of: integrationActionReceiptSteps, noWait: true });
  const mergeLeases = await tx
    .select({
      id: resultMemberMergeCommands.id,
      active: liveLease(resultMemberMergeCommands.providerDispatchLeaseUntil),
    })
    .from(resultMemberMergeCommands)
    .where(
      or(
        taskScope(resultMemberMergeCommands.taskId),
        projectScope(resultMemberMergeCommands.projectId),
      ),
    )
    .orderBy(asc(resultMemberMergeCommands.id))
    .for("update", { noWait: true });
  const effectLeases = await tx
    .select({ id: taskEffects.id, active: liveLease(taskEffects.providerDispatchLeaseUntil) })
    .from(taskEffects)
    .where(taskScope(taskEffects.taskId))
    .orderBy(asc(taskEffects.id))
    .for("update", { noWait: true });
  const attachedDocuments = tx
    .select({ id: taskAttachments.documentId })
    .from(taskAttachments)
    .where(
      and(
        taskScope(taskAttachments.taskId),
        eq(taskAttachments.kind, "document"),
        not(taskAttachments.originPending),
      ),
    );
  const taskDocuments = tx
    .select({ id: documents.id })
    .from(documents)
    .where(
      or(
        taskScope(documents.taskId),
        taskScope(documents.sourceTaskId),
        inArray(documents.id, attachedDocuments),
      ),
    );
  const bindingScope = or(
    projectScope(documentBindings.projectId),
    accountScope(documentBindings.accountId),
    inArray(documentBindings.documentId, taskDocuments),
  );
  const pullLeases = await tx
    .select({
      id: documentBindings.id,
      active: liveLease(documentBindings.providerDispatchLeaseUntil),
    })
    .from(documentBindings)
    .where(bindingScope)
    .orderBy(asc(documentBindings.id))
    .for("update", { noWait: true });
  const workLeases = await tx
    .select({
      id: documentBindingWork.id,
      active: liveLease(documentBindingWork.providerDispatchLeaseUntil),
    })
    .from(documentBindingWork)
    .innerJoin(documentBindings, eq(documentBindings.id, documentBindingWork.bindingId))
    .where(bindingScope)
    .orderBy(asc(documentBindingWork.id))
    .for("update", { of: documentBindingWork, noWait: true });
  const importLeases = await tx
    .select({
      id: canvasImportRequests.id,
      active: liveLease(canvasImportRequests.providerDispatchLeaseUntil),
    })
    .from(canvasImportRequests)
    .where(
      or(
        projectScope(canvasImportRequests.projectId),
        accountScope(canvasImportRequests.accountId),
        taskScope(canvasImportRequests.hostTaskId),
      ),
    )
    .orderBy(asc(canvasImportRequests.id))
    .for("update", { noWait: true });
  const registrationLeases = await tx
    .select({
      id: projectWebhookRegistrations.id,
      active: liveLease(projectWebhookRegistrations.providerDispatchLeaseUntil),
    })
    .from(projectWebhookRegistrations)
    .where(projectScope(projectWebhookRegistrations.projectId))
    .orderBy(asc(projectWebhookRegistrations.id))
    .for("update", { noWait: true });
  const hookCleanupLeases = await tx
    .select({
      id: projectHookCleanups.id,
      active: liveLease(projectHookCleanups.providerDispatchLeaseUntil),
    })
    .from(projectHookCleanups)
    .where(
      or(projectScope(projectHookCleanups.projectId), accountScope(projectHookCleanups.accountId)),
    )
    .orderBy(asc(projectHookCleanups.id))
    .for("update", { noWait: true });
  // Retain even inactive owners: a concurrent historical begin cannot publish a lease
  // after this ready observation and before the protected credential/cascade boundary.
  if (
    [
      ...outboxLeases,
      ...actionLeases,
      ...mergeLeases,
      ...effectLeases,
      ...pullLeases,
      ...workLeases,
      ...importLeases,
      ...registrationLeases,
      ...hookCleanupLeases,
    ].some((row) => row.active)
  )
    deferred = true;

  // Restrictive unknown action cleanup is not discharged by any finite I/O lease.
  const unknown = await tx
    .select({ id: integrationActionReceiptSteps.id })
    .from(integrationActionReceiptSteps)
    .innerJoin(
      integrationActionReceipts,
      eq(integrationActionReceipts.id, integrationActionReceiptSteps.receiptId),
    )
    .where(
      and(
        owned(integrationActionReceipts),
        eq(integrationActionReceiptSteps.state, "dispatch_unknown"),
      ),
    )
    .orderBy(asc(integrationActionReceiptSteps.id))
    .for("update", { of: integrationActionReceiptSteps, noWait: true });
  if (unknown.length) deferred = true;

  // Task-only retention has no account/project clock that closes new legacy starts.
  // Its existing active provider owners must settle rather than borrow a tenant clock.
  if (!scope.projectIds.length && !scope.accountIds?.length) {
    const legacyMerges = await tx
      .select({ id: resultMemberMergeCommands.id })
      .from(resultMemberMergeCommands)
      .where(
        and(
          taskScope(resultMemberMergeCommands.taskId),
          isNull(resultMemberMergeCommands.providerDispatchLeaseUntil),
          inArray(resultMemberMergeCommands.state, ["pending", "reconciling"]),
          inArray(resultMemberMergeCommands.providerMutationState, ["dispatched", "ambiguous"]),
        ),
      )
      .orderBy(asc(resultMemberMergeCommands.id))
      .for("update", { noWait: true });
    const legacyEffects = await tx
      .select({ id: taskEffects.id })
      .from(taskEffects)
      .where(
        and(
          taskScope(taskEffects.taskId),
          isNull(taskEffects.providerDispatchLeaseUntil),
          inArray(taskEffects.state, ["pending", "leased", "ambiguous"]),
          inArray(taskEffects.effectKind, ["result_publish", "git_push", "goal_reached_publish"]),
          or(
            eq(taskEffects.state, "leased"),
            sql`coalesce(${taskEffects.resultPublishCallAttempts}, 0) > 0`,
          ),
        ),
      )
      .orderBy(asc(taskEffects.id))
      .for("update", { noWait: true });
    const repairs = await tx
      .select({ id: providerEventReceipts.id })
      .from(providerEventReceipts)
      .where(
        and(
          taskScope(providerEventReceipts.taskId),
          sql`${providerEventReceipts.repairClaimToken} IS NOT NULL`,
        ),
      )
      .orderBy(asc(providerEventReceipts.id))
      .for("update", { noWait: true });
    if (legacyMerges.length || legacyEffects.length || repairs.length) deferred = true;
  }
  for (const guard of providerRegistryProviderRegistry.hardDeleteGuards())
    if ((await guard.settle(tx, scope)).status === "deferred") deferred = true;
  return deferred ? { status: "deferred", reason: "cleanup_unavailable" } : { status: "ready" };
}

/** Sets the logical project fence inside the caller's root transaction. */
export async function markProjectHardDeletionStarted(
  tx: Tx,
  projectIds: readonly string[],
): Promise<void> {
  const ids = [...new Set(projectIds)].sort();
  if (!ids.length) return;
  await tx
    .select({ id: projects.id })
    .from(projects)
    .where(inArray(projects.id, ids))
    .orderBy(asc(projects.id))
    .for("update");
  await tx
    .update(projects)
    .set({
      canvasDeletionStartedAt: sql`COALESCE(${projects.canvasDeletionStartedAt}, date_trunc('milliseconds', now()))`,
    })
    .where(inArray(projects.id, ids));
}

/** The logical project fence commits independently of cleanup and survives failed deletion. */
export async function startProjectHardDeletion(
  db: AppDb,
  projectIds: readonly string[],
): Promise<void> {
  if (!projectIds.length) return;
  await db.transaction((tx) => markProjectHardDeletionStarted(tx, projectIds));
}

/** Same registered boundary for preflight and final roots; deferred cleanup commits before refusal. */
export async function preflightHardDelete(db: AppDb, scope: HardDeleteScope): Promise<void> {
  const settled = await runProjectDeletionTransaction(() =>
    db.transaction(async (tx) => {
      await prepareHardDelete(tx, scope);
      return settleHardDelete(tx, scope);
    }),
  );
  if (settled.status === "deferred") throw new HardDeleteCleanupPending();
}

/** Sets the account clock inside a root transaction that waits on no Canvas/provider/project owner. */
export async function markAccountHardDeletionStarted(tx: Tx, accountId: string): Promise<void> {
  await lockAccountDeletionAuthority(tx, accountId, "update");
  await tx
    .update(accounts)
    .set({
      deletionStartedAt: sql`COALESCE(${accounts.deletionStartedAt}, date_trunc('milliseconds', now()))`,
    })
    .where(eq(accounts.id, accountId));
}

/** Standalone logical starter: no Canvas/provider/project wait while holding the exclusive account. */
export async function startAccountHardDeletion(db: AppDb, accountId: string): Promise<void> {
  await db.transaction((tx) => markAccountHardDeletionStarted(tx, accountId));
}
