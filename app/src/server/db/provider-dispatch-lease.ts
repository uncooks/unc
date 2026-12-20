import { authorizeOutboundNoticeHistoricalOutcome } from "@/server/integrations/outbound/notice-kinds";
import { readDisclosureProvenance } from "@/server/integrations/outbound/disclosure-grants";
import {
  PROVIDER_DISPATCH_MARGIN_MS,
  SLACK_PROVIDER_CALL_MAX_MS,
  ProviderDispatchLeaseExpired,
  type ProviderDispatchLease,
  type ProviderDispatchOwner,
} from "./provider-dispatch-contract";
export {
  PROVIDER_DISPATCH_MARGIN_MS,
  SLACK_PROVIDER_CALL_MAX_MS,
  ProviderDispatchLeaseExpired,
  type ProviderDispatchOwner,
  type ProviderDispatchLease,
} from "./provider-dispatch-contract";
import { and, eq, getColumns, isNull, sql } from "drizzle-orm";
import type { AppDb } from "./client";
import type { Tx } from "@/server/task-state/tx";
import {
  assertAccountDeletionAuthorityHeld,
  assertAccountNotDeleting,
  lockAccountDeletionAuthority,
} from "./account-deletion-authority";
import {
  assertHeldNormalDispatchAuthority,
  assertNormalWorkProjectAuthorityHeld,
  lockNormalWorkProjects,
} from "./normal-work-authority";
import {
  accountIntegrations,
  integrationActionReceipts,
  integrationActionReceiptSteps,
  integrationOutbox,
  documentBindings,
  documentBindingWork,
  canvasImportRequests,
  projectHookCleanups,
  projects,
  projectWebhookRegistrations,
  resultMemberMergeCommands,
  taskEffects,
  tasks,
} from "@/server/db/schema";

/** Owner identities come from the existing journal, never from caller-supplied account/project flags. */
async function readOwner(tx: Tx, owner: ProviderDispatchOwner) {
  switch (owner.kind) {
    case "action_step": {
      const [row] = await tx
        .select({
          accountId: integrationActionReceipts.accountId,
          projectId: integrationActionReceipts.projectId,
          until: sql<
            string | null
          >`${integrationActionReceiptSteps.providerDispatchLeaseUntil}::text`,
          currentStartedAt: sql<
            string | null
          >`${integrationActionReceiptSteps.providerDispatchStartedAt}::text`,
          token: integrationActionReceiptSteps.dispatchToken,
          state: integrationActionReceiptSteps.state,
          claimCurrent: sql<boolean>`${integrationActionReceiptSteps.dispatchClaimExpiresAt} > clock_timestamp()`,
          dispatchedAt: sql<string | null>`${integrationActionReceiptSteps.dispatchedAt}::text`,
          actor: integrationActionReceipts.actorKind,
          operation: integrationActionReceipts.operation,
          accessIntent: integrationActionReceipts.accessIntent,
          providerOperation: integrationActionReceipts.providerOperation,
          bindingId: integrationActionReceipts.documentBindingId,
          credentialId: integrationActionReceipts.accountIntegrationId,
          scopeId: integrationActionReceipts.providerScopeId,
        })
        .from(integrationActionReceiptSteps)
        .innerJoin(
          integrationActionReceipts,
          eq(integrationActionReceipts.id, integrationActionReceiptSteps.receiptId),
        )
        .where(
          and(
            eq(integrationActionReceiptSteps.id, owner.id),
            eq(integrationActionReceiptSteps.receiptId, owner.receiptId),
          ),
        )
        .for("update", { of: integrationActionReceiptSteps, noWait: true });
      if (
        !row ||
        row.token !== owner.dispatchToken ||
        (row.state !== "ready" && row.state !== "dispatch_unknown" && row.state !== "confirmed")
      )
        throw new ProviderDispatchLeaseExpired();
      if (!row.claimCurrent) throw new ProviderDispatchLeaseExpired();
      // Restrictive system operations freeze their exact cleanup identity in the receipt.
      const cleanup =
        row.actor === "system" &&
        row.bindingId !== null &&
        row.scopeId !== null &&
        ((row.accessIntent === "revoke" && row.providerOperation === "canvases.access.delete") ||
          (row.operation === "delete" && row.providerOperation === "canvases.delete"));
      return {
        ...row,
        cleanup,
        original: row.state === "dispatch_unknown" || row.state === "confirmed" || cleanup,
      };
    }
    case "canvas_import": {
      const [row] = await tx
        .select({
          accountId: canvasImportRequests.accountId,
          projectId: canvasImportRequests.projectId,
          until: sql<string | null>`${canvasImportRequests.providerDispatchLeaseUntil}::text`,
          token: canvasImportRequests.leaseToken,
          claimCurrent: sql<boolean>`${canvasImportRequests.leaseExpiresAt} > clock_timestamp()`,
          credentialId: canvasImportRequests.accountIntegrationId,
        })
        .from(canvasImportRequests)
        .where(eq(canvasImportRequests.id, owner.id))
        .for("update", { noWait: true });
      if (!row || row.token !== owner.leaseToken || !row.claimCurrent)
        throw new ProviderDispatchLeaseExpired();
      return { ...row, original: false };
    }
    case "canvas_pull": {
      const [row] = await tx
        .select({
          accountId: documentBindings.accountId,
          projectId: documentBindings.projectId,
          until: sql<string | null>`${documentBindings.providerDispatchLeaseUntil}::text`,
          token: documentBindings.pullLeaseToken,
          claimCurrent: sql<boolean>`${documentBindings.pullLeaseExpiresAt} > clock_timestamp()`,
          credentialId: documentBindings.accountIntegrationId,
        })
        .from(documentBindings)
        .where(eq(documentBindings.id, owner.id))
        .for("update", { noWait: true });
      if (!row || row.token !== owner.leaseToken || !row.claimCurrent)
        throw new ProviderDispatchLeaseExpired();
      return { ...row, original: false };
    }
    case "canvas_work": {
      const [row] = await tx
        .select({
          accountId: documentBindings.accountId,
          projectId: documentBindings.projectId,
          until: sql<string | null>`${documentBindingWork.providerDispatchLeaseUntil}::text`,
          token: documentBindingWork.leaseToken,
          claimCurrent: sql<boolean>`${documentBindingWork.leaseExpiresAt} > clock_timestamp()`,
          credentialId: documentBindings.accountIntegrationId,
        })
        .from(documentBindingWork)
        .innerJoin(documentBindings, eq(documentBindings.id, documentBindingWork.bindingId))
        .where(
          and(
            eq(documentBindingWork.id, owner.id),
            eq(documentBindingWork.bindingId, owner.bindingId),
          ),
        )
        .for("update", { of: documentBindingWork, noWait: true });
      if (!row || row.token !== owner.leaseToken || !row.claimCurrent)
        throw new ProviderDispatchLeaseExpired();
      return { ...row, original: false };
    }
    case "member_merge": {
      const [row] = await tx
        .select({
          accountId: projects.accountId,
          projectId: resultMemberMergeCommands.projectId,
          until: sql<string | null>`${resultMemberMergeCommands.providerDispatchLeaseUntil}::text`,
          token: resultMemberMergeCommands.claimToken,
          mutation: resultMemberMergeCommands.providerMutationState,
          dispatchedAt: sql<
            string | null
          >`${resultMemberMergeCommands.providerMutationDispatchedAt}::text`,
          claimCurrent: sql<boolean>`${resultMemberMergeCommands.claimExpiresAt} > clock_timestamp()`,
        })
        .from(resultMemberMergeCommands)
        .innerJoin(projects, eq(projects.id, resultMemberMergeCommands.projectId))
        .where(eq(resultMemberMergeCommands.id, owner.id))
        .for("update", { of: resultMemberMergeCommands, noWait: true });
      if (!row) throw new ProviderDispatchLeaseExpired();
      const original =
        (row.mutation === "dispatched" || row.mutation === "ambiguous") &&
        row.dispatchedAt !== null;
      if (
        owner.claimToken === undefined
          ? !original
          : row.token !== owner.claimToken || !row.claimCurrent
      )
        throw new ProviderDispatchLeaseExpired();
      return { ...row, original };
    }
    case "effect": {
      const [row] = await tx
        .select({
          accountId: projects.accountId,
          projectId: tasks.projectId,
          until: sql<string | null>`${taskEffects.providerDispatchLeaseUntil}::text`,
          token: taskEffects.leaseToken,
          state: taskEffects.state,
        })
        .from(taskEffects)
        .innerJoin(tasks, eq(tasks.id, taskEffects.taskId))
        .innerJoin(projects, eq(projects.id, tasks.projectId))
        .where(eq(taskEffects.id, owner.id))
        .for("update", { of: taskEffects, noWait: true });
      if (!row || row.token !== owner.leaseToken || row.state !== "leased")
        throw new ProviderDispatchLeaseExpired();
      // An effect lease alone is not proof of an original provider operation.
      return { ...row, original: false };
    }
    case "outbox": {
      const [stored] = await tx
        .select({
          ...getColumns(integrationOutbox),
          dispatchUntil: sql<string | null>`${integrationOutbox.providerDispatchLeaseUntil}::text`,
          sendClaimCurrent: sql<boolean>`${integrationOutbox.claimExpiresAt} > clock_timestamp()`,
          reconcileClaimCurrent: sql<boolean>`${integrationOutbox.reconcileClaimExpiresAt} > clock_timestamp()`,
        })
        .from(integrationOutbox)
        .where(eq(integrationOutbox.id, owner.id))
        .for("update", { noWait: true });
      if (!stored) throw new ProviderDispatchLeaseExpired();
      const sending = stored.claimToken === owner.claimToken && stored.sendClaimCurrent;
      const reconciling =
        stored.status === "unconfirmed" &&
        stored.reconcileClaimToken === owner.claimToken &&
        stored.reconcileClaimCurrent;
      if (!sending && !reconciling) throw new ProviderDispatchLeaseExpired();
      const cleanup =
        stored.op === "delete" &&
        ((await authorizeOutboundNoticeHistoricalOutcome(tx, stored, "delete")) ||
          (await readDisclosureProvenance(tx, stored)) !== null);
      return {
        accountId: stored.accountId,
        projectId: stored.projectId,
        until: stored.dispatchUntil,
        original: cleanup || reconciling,
      };
    }
    case "webhook_registration": {
      const [row] = await tx
        .select({
          accountId: projects.accountId,
          projectId: projectWebhookRegistrations.projectId,
          until: sql<
            string | null
          >`${projectWebhookRegistrations.providerDispatchLeaseUntil}::text`,
          state: projectWebhookRegistrations.state,
        })
        .from(projectWebhookRegistrations)
        .innerJoin(projects, eq(projects.id, projectWebhookRegistrations.projectId))
        .where(
          and(
            eq(projectWebhookRegistrations.id, owner.id),
            isNull(projectWebhookRegistrations.remoteId),
          ),
        )
        .for("update", { of: projectWebhookRegistrations });
      // A retired attempt keeps its lease evidence but admits no further provider call.
      if (!row || row.state === "retired") throw new ProviderDispatchLeaseExpired();
      return {
        accountId: row.accountId,
        projectId: row.projectId,
        until: row.until,
        original: false,
      };
    }
    case "hook_cleanup": {
      const [row] = await tx
        .select({
          accountId: projectHookCleanups.accountId,
          projectId: projectHookCleanups.projectId,
          until: sql<string | null>`${projectHookCleanups.providerDispatchLeaseUntil}::text`,
          token: projectHookCleanups.claimToken,
          claimCurrent: sql<boolean>`coalesce(${projectHookCleanups.claimUntil} > clock_timestamp(), false)`,
        })
        .from(projectHookCleanups)
        .where(and(eq(projectHookCleanups.id, owner.id), isNull(projectHookCleanups.remoteId)))
        .for("update");
      if (!row || row.token !== owner.claimToken || !row.claimCurrent)
        throw new ProviderDispatchLeaseExpired();
      return {
        accountId: row.accountId,
        projectId: row.projectId,
        until: row.until,
        original: false,
      };
    }
  }
}

/** The Canvas root retains this installation SHARE before its journal owner; never acquire it late. */
async function assertCanvasCredentialNotDisabled(
  tx: Tx,
  row: { accountId: string; credentialId?: string | null },
) {
  if (row.credentialId === undefined) return;
  const [installation] =
    row.credentialId === null
      ? []
      : await tx
          .select({
            accountId: accountIntegrations.accountId,
            disabledAt: accountIntegrations.disabledAt,
          })
          .from(accountIntegrations)
          .where(eq(accountIntegrations.id, row.credentialId));
  if (!installation || installation.accountId !== row.accountId || installation.disabledAt !== null)
    throw new ProviderDispatchLeaseExpired();
}

/** Commit this journal transaction BEFORE provider I/O. No outcome/retry/claim release shortens the high-water. */
export async function beginProviderDispatchLease(
  tx: Tx,
  owner: ProviderDispatchOwner,
  maxCallMs: number,
): Promise<ProviderDispatchLease & { monotonicDeadlineAt: number }> {
  if (!Number.isSafeInteger(maxCallMs) || maxCallMs <= 0 || maxCallMs > SLACK_PROVIDER_CALL_MAX_MS)
    throw new Error("Invalid provider call duration");
  const row = await readOwner(tx, owner);
  if (
    !(
      owner.kind === "member_merge" &&
      !row.original &&
      row.projectId !== null &&
      (await assertHeldNormalDispatchAuthority(tx, row.accountId, row.projectId))
    )
  ) {
    const account = await assertAccountDeletionAuthorityHeld(tx, row.accountId);
    await assertCanvasCredentialNotDisabled(tx, row);
    if (!row.original) {
      assertAccountNotDeleting(account);
      if (row.projectId !== null) await assertNormalWorkProjectAuthorityHeld(tx, row.projectId);
    }
  }
  // Keep PostgreSQL microseconds through storage and the serialized descriptor.
  const budget = await tx.execute<{
    startedAt: string;
    deadlineAt: string;
    untilAt: string;
    remainingMs: number;
  }>(sql`
    WITH dispatch_clock AS MATERIALIZED (SELECT clock_timestamp() AS at),
    dispatch_budget AS (
      SELECT at, at + (${maxCallMs} * INTERVAL '1 millisecond') AS deadline
      FROM dispatch_clock
    )
    SELECT
      (EXTRACT(EPOCH FROM (deadline - clock_timestamp())) * 1000)::double precision AS "remainingMs",
      to_char(at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "startedAt",
      to_char(deadline AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "deadlineAt",
      to_char((deadline + (${PROVIDER_DISPATCH_MARGIN_MS} * INTERVAL '1 millisecond'))
        AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "untilAt"
    FROM dispatch_budget
  `);
  const sampledAt = performance.now();
  const timing = budget.rows[0];
  if (!timing) throw new Error("Provider dispatch clock unavailable");
  const dispatchValues = {
    providerDispatchStartedAt: sql`${timing.startedAt}::timestamptz`,
    providerDispatchLeaseUntil: sql`GREATEST(provider_dispatch_lease_until, ${timing.untilAt}::timestamptz)`,
  };
  switch (owner.kind) {
    case "action_step":
      await tx
        .update(integrationActionReceiptSteps)
        .set(dispatchValues)
        .where(eq(integrationActionReceiptSteps.id, owner.id));
      break;
    case "canvas_import":
      await tx
        .update(canvasImportRequests)
        .set(dispatchValues)
        .where(eq(canvasImportRequests.id, owner.id));
      break;
    case "canvas_pull":
      await tx
        .update(documentBindings)
        .set(dispatchValues)
        .where(eq(documentBindings.id, owner.id));
      break;
    case "canvas_work":
      await tx
        .update(documentBindingWork)
        .set(dispatchValues)
        .where(eq(documentBindingWork.id, owner.id));
      break;
    case "member_merge":
      await tx
        .update(resultMemberMergeCommands)
        .set({
          providerDispatchStartedAt: sql`${timing.startedAt}::timestamptz`,
          providerDispatchLeaseUntil: sql`GREATEST(provider_dispatch_lease_until, ${timing.untilAt}::timestamptz)`,
        })
        .where(eq(resultMemberMergeCommands.id, owner.id));
      break;
    case "effect":
      await tx
        .update(taskEffects)
        .set({
          providerDispatchStartedAt: sql`${timing.startedAt}::timestamptz`,
          providerDispatchLeaseUntil: sql`GREATEST(provider_dispatch_lease_until, ${timing.untilAt}::timestamptz)`,
        })
        .where(eq(taskEffects.id, owner.id));
      break;
    case "outbox":
      await tx
        .update(integrationOutbox)
        .set(dispatchValues)
        .where(eq(integrationOutbox.id, owner.id));
      break;
    case "webhook_registration":
      await tx
        .update(projectWebhookRegistrations)
        .set(dispatchValues)
        .where(eq(projectWebhookRegistrations.id, owner.id));
      break;
    case "hook_cleanup":
      await tx
        .update(projectHookCleanups)
        .set(dispatchValues)
        .where(eq(projectHookCleanups.id, owner.id));
      break;
  }
  return {
    owner,
    accountId: row.accountId,
    projectId: row.projectId,
    startedAt: timing.startedAt,
    deadlineAt: timing.deadlineAt,
    monotonicDeadlineAt: sampledAt + Math.ceil(timing.remainingMs),
  };
}

/** Root prelude before ANY provider/member/project owners, including the runtime socket authority. */
export async function prepareProviderDispatchAccount(tx: Tx, accountId: string): Promise<void> {
  await lockAccountDeletionAuthority(tx, accountId);
}

/** Exact existing-journal provenance, not a caller-purpose flag. Reads never acquire an earlier account lock. */
export async function assertProviderDispatchLease(
  tx: Tx,
  lease: ProviderDispatchLease,
  scope: { accountId: string; projectId?: string },
): Promise<{ remainingMs: number; original: boolean; freshActionStep: boolean }> {
  const row = await readOwner(tx, lease.owner);
  await assertAccountDeletionAuthorityHeld(tx, scope.accountId);
  await assertCanvasCredentialNotDisabled(tx, row);
  const started = sql`${lease.startedAt}::timestamptz`;
  const deadline = sql`${lease.deadlineAt}::timestamptz`;
  // READY admission precedes the immutable uncertainty transition. Recovery starts after it.
  const original =
    lease.owner.kind === "action_step" && "cleanup" in row
      ? sql`${row.cleanup} OR (${row.dispatchedAt}::timestamptz IS NOT NULL
          AND ${started} > ${row.dispatchedAt}::timestamptz)`
      : lease.owner.kind === "member_merge" && "mutation" in row
        ? sql`${row.original} AND ${row.dispatchedAt}::timestamptz IS NOT NULL
            AND ${started} > ${row.dispatchedAt}::timestamptz`
        : sql`${row.original}`;
  const freshActionStep =
    lease.owner.kind === "action_step" && "cleanup" in row
      ? sql`${row.state} = 'dispatch_unknown' AND NOT ${row.cleanup}
          AND ${row.currentStartedAt}::timestamptz = ${started}
          AND ${started} <= ${row.dispatchedAt}::timestamptz`
      : sql`false`;
  const result = await tx.execute<{
    durationMs: number;
    remainingMs: number;
    covered: boolean;
    original: boolean;
    freshActionStep: boolean;
  }>(sql`
    SELECT
      (EXTRACT(EPOCH FROM (${deadline} - ${started})) * 1000)::double precision AS "durationMs",
      (EXTRACT(EPOCH FROM (${deadline} - clock_timestamp())) * 1000)::double precision AS "remainingMs",
      COALESCE(${row.until}::timestamptz >= ${deadline}
        + (${PROVIDER_DISPATCH_MARGIN_MS} * INTERVAL '1 millisecond'), false) AS covered,
      (${original})::boolean AS original,
      COALESCE((${freshActionStep}), false) AS "freshActionStep"
  `);
  const timing = result.rows[0];
  if (
    row.accountId !== scope.accountId ||
    lease.accountId !== row.accountId ||
    row.projectId !== lease.projectId ||
    (scope.projectId !== undefined && row.projectId !== scope.projectId) ||
    !timing ||
    timing.durationMs <= 0 ||
    timing.durationMs > SLACK_PROVIDER_CALL_MAX_MS ||
    timing.remainingMs <= 0 ||
    !timing.covered
  )
    throw new ProviderDispatchLeaseExpired();
  return {
    remainingMs: timing.remainingMs,
    original: timing.original,
    freshActionStep: timing.freshActionStep,
  };
}

/** Normal starts retain account/project admission through the actual synchronous send. */
export async function assertNormalProviderDispatch(
  tx: Tx,
  accountId: string,
  projectId?: string,
): Promise<void> {
  assertAccountNotDeleting(await assertAccountDeletionAuthorityHeld(tx, accountId));
  if (projectId !== undefined) await lockNormalWorkProjects(tx, [projectId]);
}

/** Full remaining attempt budget, including provider retry sleeps and response consumption. */
export async function providerDispatchSignal(
  db: AppDb | Tx,
  lease: ProviderDispatchLease,
): Promise<AbortSignal> {
  const result = await db.execute<{ remainingMs: number }>(sql`
    SELECT (EXTRACT(EPOCH FROM (${lease.deadlineAt}::timestamptz - clock_timestamp()))
      * 1000)::double precision AS "remainingMs"
  `);
  const remainingMs = result.rows[0]?.remainingMs;
  if (remainingMs === undefined || remainingMs <= 0) throw new ProviderDispatchLeaseExpired();
  return AbortSignal.timeout(Math.max(1, Math.floor(remainingMs)));
}

type RemoteHookLeaseOwner = Extract<
  ProviderDispatchOwner,
  { kind: "hook_cleanup" | "webhook_registration" }
>;

function remoteHookLeaseTable(owner: RemoteHookLeaseOwner) {
  return owner.kind === "hook_cleanup" ? projectHookCleanups : projectWebhookRegistrations;
}

/** The caller holds the exact remote journal and admission locks. Legacy helpers cannot admit these rows. */
export async function beginRemoteHookDispatchLease(
  tx: Tx,
  owner: RemoteHookLeaseOwner,
  scope: { accountId: string; projectId: string | null },
  budgetMs: number,
): Promise<ProviderDispatchLease> {
  const table = remoteHookLeaseTable(owner);
  const result = await tx.execute<{ startedAt: string; deadlineAt: string }>(sql`
    WITH timing AS MATERIALIZED (
      SELECT greatest(clock_timestamp(), provider_dispatch_started_at + interval '1 microsecond') AS start
      FROM ${table} WHERE id=${owner.id} AND remote_id IS NOT NULL
    )
    SELECT to_char(timing.start AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "startedAt",
      to_char((timing.start + (${budgetMs} * interval '1 millisecond'))
        AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "deadlineAt" FROM timing
  `);
  const timing = result.rows[0];
  if (!timing) throw new ProviderDispatchLeaseExpired();
  const started = sql`${timing.startedAt}::timestamptz`;
  const until = sql`greatest(provider_dispatch_lease_until, ${timing.deadlineAt}::timestamptz +
    (${PROVIDER_DISPATCH_MARGIN_MS} * interval '1 millisecond'))`;
  const row = sql`id=${owner.id} AND remote_id IS NOT NULL`;
  if (owner.kind === "hook_cleanup") {
    await tx
      .update(projectHookCleanups)
      .set({ providerDispatchStartedAt: started, providerDispatchLeaseUntil: until })
      .where(row);
  } else {
    await tx
      .update(projectWebhookRegistrations)
      .set({ providerDispatchStartedAt: started, providerDispatchLeaseUntil: until })
      .where(row);
  }
  return { owner, ...scope, ...timing };
}

/**
 * Consume one logical admission in a committed transaction before the physical
 * send. A repeated relay descriptor cannot consume it again, including if
 * the subsequent transaction fails after socket I/O. The high-water is unchanged.
 */
export async function consumeRemoteHookDispatchLease(
  tx: Tx,
  owner: RemoteHookLeaseOwner,
  lease: ProviderDispatchLease,
  callBudgetMs: number,
): Promise<ProviderDispatchLease> {
  const started = sql`greatest(clock_timestamp(), provider_dispatch_started_at + interval '1 microsecond')`;
  const row = sql`id=${owner.id} AND remote_id IS NOT NULL
    AND provider_dispatch_started_at=${lease.startedAt}::timestamptz
    AND ${remoteHookLeaseBudget(lease, callBudgetMs)}`;
  const utc = sql<string>`to_char(provider_dispatch_started_at AT TIME ZONE 'UTC',
      'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
  const [next] =
    owner.kind === "hook_cleanup"
      ? await tx
          .update(projectHookCleanups)
          .set({ providerDispatchStartedAt: started })
          .where(row)
          .returning({ startedAt: utc })
      : await tx
          .update(projectWebhookRegistrations)
          .set({ providerDispatchStartedAt: started })
          .where(row)
          .returning({ startedAt: utc });
  if (!next) throw new ProviderDispatchLeaseExpired();
  return { ...lease, ...next };
}

function remoteHookLeaseBudget(lease: ProviderDispatchLease, callBudgetMs: number) {
  return sql`provider_dispatch_lease_until >= ${lease.deadlineAt}::timestamptz +
    (${PROVIDER_DISPATCH_MARGIN_MS} * interval '1 millisecond')
    AND clock_timestamp() + (${callBudgetMs} * interval '1 millisecond') < ${lease.deadlineAt}::timestamptz`;
}

export async function assertConsumedRemoteHookDispatchLease(
  tx: Tx,
  owner: RemoteHookLeaseOwner,
  lease: ProviderDispatchLease,
  callBudgetMs: number,
): Promise<void> {
  const table = remoteHookLeaseTable(owner);
  const result = await tx.execute(sql`
    SELECT id FROM ${table} WHERE id=${owner.id} AND remote_id IS NOT NULL
      AND provider_dispatch_started_at=${lease.startedAt}::timestamptz
      AND ${remoteHookLeaseBudget(lease, callBudgetMs)}
  `);
  if (!result.rows.length) throw new ProviderDispatchLeaseExpired();
}
