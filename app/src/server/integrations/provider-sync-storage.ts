import { observationAttachmentPinsBindingSql } from "@/server/db/task-attachment-rows";
import { idleClaimProbe } from "@/server/scheduler/idle-claim-probe";
import {
  canvasPhysicalReceiptSql,
  canvasPhysicalTargetOf,
  confirmCanvasAccessProjection,
  recordCanvasAccessDispatch,
  restoreCanvasAccessDispatch,
} from "./slack/canvas-access-projection";
import { effectiveCanvasPhysicalAccess } from "./slack/canvas-access-effects";
import { externalBlockedWorkSql } from "@/server/external-failure/cause";
import { RETRY_GIVE_UP_MS } from "@/server/retry-policy";
import type { ProviderDispatchLease } from "@/server/db/provider-dispatch-lease";
import { assertAccountNotDeletingAuthorityHeld } from "@/server/db/account-deletion-authority";
import { and, asc, eq, inArray, isNull, max, notInArray, or, sql, type SQL } from "drizzle-orm";
import { ulid } from "ulid";
import type { JsonValue } from "@/lib/json-value";
import type { AppDb } from "@/server/db/client";
import {
  accountIntegrations,
  documentBindings,
  documentBindingWork,
  externalFailureCauses,
  documents,
  integrationActionReceipts,
  slackCanvasBindingState,
  integrationActionReceiptSteps,
  integrationEntities,
  projectIntegrations,
  projects,
  type DocumentBindingState,
  type DocumentBindingWorkKind,
  type IntegrationAccessIntent,
  type IntegrationAccessPrincipalKind,
  type IntegrationActionReceiptOperation,
  type IntegrationActionReceiptTargetKind,
} from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import { CanvasDocumentOwnerChangedError } from "@/server/integrations/slack/canvas-document-lock";
import { lockCanvasTasksInTransaction } from "@/server/integrations/slack/canvas-lock";
import { canonicalSha256 } from "@/server/task-state/effective-launch";
import {
  confirmProviderActionStep,
  createProviderActionStep,
  dispatchProviderActionStep,
  leaseProviderActionStepRecovery,
  ProviderEntityError,
  providerScopeIdentity,
  resolveProviderScopeId,
  supersedeProviderActionStep,
  restoreUnsentProviderActionStep,
} from "./provider-entities";
import {
  bindingWorkId,
  detachDocumentBindings,
  documentBindingPinsDocument,
  markBindingWork,
  syncDesiredDocumentRevision,
} from "./provider-binding-detach";

/**
 * Generic provider sync storage: bindings, leased binding work, and system
 * receipts for provider calls made by background work. Provider extension
 * state (Slack Canvas) lives in its own module on top of this one.
 */

export { providerScopeIdentity, resolveProviderScopeId };
export {
  bindingWorkId,
  detachDocumentBindings,
  documentBindingPinsDocument,
  markBindingWork,
  syncDesiredDocumentRevision,
};

export type SyncDb = AppDb | Tx;
export type DocumentBindingRow = typeof documentBindings.$inferSelect;
export type BindingWorkRow = typeof documentBindingWork.$inferSelect;
export type ReceiptRow = typeof integrationActionReceipts.$inferSelect;
export type ReceiptStepRow = typeof integrationActionReceiptSteps.$inferSelect;

/** Provider authority precedes binding ownership, at confirmation's final lock mode. */
export async function lockDocumentBindingAuthorities(
  tx: SyncDb,
  bindingIds: readonly string[],
  options: {
    sharedInstallationIds?: readonly string[];
    updateInstallationIds?: readonly string[];
  } = {},
): Promise<void> {
  const owners = bindingIds.length
    ? await tx
        .select({
          installationId: documentBindings.accountIntegrationId,
          projectBindingId: documentBindings.projectIntegrationId,
        })
        .from(documentBindings)
        .where(inArray(documentBindings.id, [...bindingIds]))
    : [];
  const installationIds = [
    ...new Set([
      ...owners.flatMap((row) => (row.installationId === null ? [] : [row.installationId])),
      ...(options.updateInstallationIds ?? []),
    ]),
  ].sort();
  const projectBindingIds = [
    ...new Set(
      owners.flatMap((row) => (row.projectBindingId === null ? [] : [row.projectBindingId])),
    ),
  ].sort();
  if (options.sharedInstallationIds?.length) {
    const bindingInstallations = new Set(installationIds);
    for (const id of [...new Set([...installationIds, ...options.sharedInstallationIds])].sort())
      await tx
        .select({ id: accountIntegrations.id })
        .from(accountIntegrations)
        .where(eq(accountIntegrations.id, id))
        .for(bindingInstallations.has(id) ? "update" : "share");
  } else if (installationIds.length > 0)
    await tx
      .select({ id: accountIntegrations.id })
      .from(accountIntegrations)
      .where(inArray(accountIntegrations.id, installationIds))
      .orderBy(asc(accountIntegrations.id))
      .for("update");
  if (projectBindingIds.length > 0)
    await tx
      .select({ id: projectIntegrations.id })
      .from(projectIntegrations)
      .where(inArray(projectIntegrations.id, projectBindingIds))
      .orderBy(asc(projectIntegrations.id))
      .for("update");
}

/** Work lease length. Claims and expiry use the database clock. */
export const BINDING_WORK_LEASE_MS = 10 * 60 * 1_000;
/**
 * @alias Separate dispatch-claim policy from the binding work lease.
 * Dispatch claim of a system step. It is at least the work lease, so a slow
 * provider call that succeeds inside its lease can still confirm.
 */
export const SYSTEM_STEP_DISPATCH_CLAIM_TTL_MS = BINDING_WORK_LEASE_MS;
export const BINDING_WORK_MAX_BACKOFF_MS = 60 * 60 * 1_000;
export const BINDING_CAPABILITY_REPROBE_MS = 24 * 60 * 60 * 1_000;
const DEFAULT_RELEASE_DELAY_MS = 1_000;

export class BindingWorkLeaseLostError extends Error {
  constructor() {
    super("binding work lease lost");
    this.name = "BindingWorkLeaseLostError";
  }
}

// ---------------------------------------------------------------------------
// Bindings

export function ownedBindingId(documentId: string, generation: number): string {
  return `canvas_binding_${documentId}_${String(generation)}`;
}

export interface OwnedBindingInput {
  id: string;
  accountId: string;
  projectId: string;
  documentId: string;
  accountIntegrationId: string;
  providerScopeId: string;
  projectIntegrationId: string;
  creationProvenance: string;
  lifecycleRevision: number;
  projectBindingRevision: number;
  createdByUserId: string | null;
  /** The document's current revision, which the binding starts out desiring. */
  desiredDocumentRevisionId: string | null;
}

/**
 * Insert an owned `provisioning` binding without an entity. A concurrent
 * insert of the same id, or of another open owned binding for the document,
 * leaves the existing row, which is returned instead. NULL when neither the
 * id nor an open owned binding of the document exists after the insert.
 */
export async function createOwnedBinding(
  db: SyncDb,
  input: Readonly<OwnedBindingInput>,
): Promise<DocumentBindingRow | null> {
  await assertAccountNotDeletingAuthorityHeld(db, input.accountId);
  const [inserted] = await db
    .insert(documentBindings)
    .values({
      id: input.id,
      accountId: input.accountId,
      projectId: input.projectId,
      documentId: input.documentId,
      accountIntegrationId: input.accountIntegrationId,
      providerScopeId: input.providerScopeId,
      integrationEntityId: null,
      projectIntegrationId: input.projectIntegrationId,
      desiredDocumentRevisionId: input.desiredDocumentRevisionId,
      state: "provisioning",
      origin: "owned",
      creationProvenance: input.creationProvenance,
      lifecycleRevision: input.lifecycleRevision,
      bindingRevision: input.projectBindingRevision,
      projectBindingRevision: input.projectBindingRevision,
      documentBindingRevision: 0,
      createdByUserId: input.createdByUserId,
    })
    .onConflictDoNothing()
    .returning();
  if (inserted) return inserted;
  const [byId] = await db
    .select()
    .from(documentBindings)
    .where(
      and(
        eq(documentBindings.id, input.id),
        eq(documentBindings.projectId, input.projectId),
        eq(documentBindings.documentId, input.documentId),
      ),
    )
    .limit(1);
  if (byId) return byId;
  const [open] = await db
    .select()
    .from(documentBindings)
    .where(
      and(
        eq(documentBindings.projectId, input.projectId),
        eq(documentBindings.documentId, input.documentId),
        eq(documentBindings.origin, "owned"),
        inArray(documentBindings.state, ["provisioning", "live"]),
      ),
    )
    .limit(1);
  return open ?? null;
}

/** Point a `provisioning` binding without an entity at its new provider object. */
export async function attachBindingEntity(
  tx: Tx,
  input: Readonly<{
    projectId: string;
    bindingId: string;
    providerScopeId: string;
    integrationEntityId: string;
  }>,
): Promise<boolean> {
  const rows = await tx
    .update(documentBindings)
    .set({ integrationEntityId: input.integrationEntityId, updatedAt: new Date() })
    .where(
      and(
        eq(documentBindings.id, input.bindingId),
        eq(documentBindings.projectId, input.projectId),
        eq(documentBindings.providerScopeId, input.providerScopeId),
        eq(documentBindings.state, "provisioning"),
        isNull(documentBindings.integrationEntityId),
      ),
    )
    .returning({ id: documentBindings.id });
  return rows.length === 1;
}

async function setBindingState(
  db: SyncDb,
  input: Readonly<{
    projectId: string;
    bindingId: string;
    from: readonly DocumentBindingState[];
    to: DocumentBindingState;
    failureCode?: string | null;
  }>,
): Promise<boolean> {
  const now = new Date();
  const rows = await db
    .update(documentBindings)
    .set({
      state: input.to,
      ...(input.failureCode === undefined ? {} : { failureCode: input.failureCode }),
      ...(input.to === "removed" ? { removedAt: now } : {}),
      ...(input.to === "live" || input.to === "provisioning"
        ? {}
        : { nextPullAt: null, pullLeaseToken: null, pullLeaseExpiresAt: null }),
      updatedAt: now,
    })
    .where(
      and(
        eq(documentBindings.id, input.bindingId),
        eq(documentBindings.projectId, input.projectId),
        inArray(documentBindings.state, [...input.from]),
      ),
    )
    .returning({ id: documentBindings.id });
  return rows.length === 1;
}

/** Stop using a binding. Its cleanup work revokes and deletes the provider object. */
export function retireBinding(
  db: SyncDb,
  input: Readonly<{ projectId: string; bindingId: string; failureCode?: string | null }>,
): Promise<boolean> {
  return setBindingState(db, {
    ...input,
    from: ["provisioning", "live", "cleanup_unavailable"],
    to: "retiring",
  });
}

export async function setBindingFailureCode(
  db: SyncDb,
  input: Readonly<{ projectId: string; bindingId: string; failureCode: string | null }>,
): Promise<boolean> {
  const rows = await db
    .update(documentBindings)
    .set({ failureCode: input.failureCode, updatedAt: new Date() })
    .where(
      and(
        eq(documentBindings.id, input.bindingId),
        eq(documentBindings.projectId, input.projectId),
      ),
    )
    .returning({ id: documentBindings.id });
  return rows.length === 1;
}

/** The provider object became editable. The caller's forced pull is its first read. */
export async function promoteBindingLive(
  db: SyncDb,
  input: Readonly<{ projectId: string; bindingId: string }>,
): Promise<boolean> {
  const rows = await db
    .update(documentBindings)
    .set({ state: "live", updatedAt: new Date() })
    .where(
      and(
        eq(documentBindings.id, input.bindingId),
        eq(documentBindings.projectId, input.projectId),
        eq(documentBindings.state, "provisioning"),
        sql`${documentBindings.documentId} IS NOT NULL`,
        sql`${documentBindings.integrationEntityId} IS NOT NULL`,
      ),
    )
    .returning({ id: documentBindings.id });
  return rows.length === 1;
}

/** The managed-by credential or project integration is not live. */
export function markBindingCleanupUnavailable(
  db: SyncDb,
  input: Readonly<{ projectId: string; bindingId: string; failureCode: string }>,
): Promise<boolean> {
  return setBindingState(db, { ...input, from: ["retiring"], to: "cleanup_unavailable" });
}

/** The provider object is gone or never existed. The binding keeps its audit trail. */
export function removeBinding(
  db: SyncDb,
  input: Readonly<{
    projectId: string;
    bindingId: string;
    failureCode?: string | null;
    from?: readonly DocumentBindingState[];
  }>,
): Promise<boolean> {
  return setBindingState(db, {
    projectId: input.projectId,
    bindingId: input.bindingId,
    failureCode: input.failureCode,
    from: input.from ?? ["provisioning", "live", "retiring", "cleanup_unavailable"],
    to: "removed",
  });
}

/**
 * The provider object was deleted: the binding and its entity become
 * `removed` in one transaction. Returns false when the binding no longer
 * points at `externalId` or is already removed.
 */
export async function terminalizeBinding(
  tx: Tx,
  input: Readonly<{ projectId: string; bindingId: string; externalId: string }>,
): Promise<boolean> {
  const [current] = await tx
    .select({ entityId: integrationEntities.id, externalId: integrationEntities.externalId })
    .from(documentBindings)
    .innerJoin(
      integrationEntities,
      and(
        eq(integrationEntities.id, documentBindings.integrationEntityId),
        eq(integrationEntities.providerScopeId, documentBindings.providerScopeId),
      ),
    )
    .where(
      and(
        eq(documentBindings.id, input.bindingId),
        eq(documentBindings.projectId, input.projectId),
        sql`${documentBindings.state} <> 'removed'`,
      ),
    )
    .limit(1)
    .for("update", { of: [documentBindings, integrationEntities] });
  if (current?.externalId !== input.externalId) return false;
  const now = new Date();
  await removeBinding(tx, { projectId: input.projectId, bindingId: input.bindingId });
  await tx
    .update(integrationEntities)
    .set({ availability: "removed", removedAt: now, updatedAt: now })
    .where(eq(integrationEntities.id, current.entityId));
  return true;
}

/**
 * Hard-delete a `provisioning` binding that never got a provider object. Its
 * Slack state and work rows cascade. Receipts keep it when a create was
 * attempted, and then it stays.
 */
export async function deleteUnstartedBinding(
  tx: Tx,
  input: Readonly<{ projectId: string; bindingId: string }>,
): Promise<boolean> {
  // Admission locks the binding before the observation. Probe again after acquiring it.
  const [binding] = await tx
    .select({ id: documentBindings.id })
    .from(documentBindings)
    .where(
      and(
        eq(documentBindings.id, input.bindingId),
        eq(documentBindings.projectId, input.projectId),
      ),
    )
    .for("update");
  if (!binding) return false;
  const [receipt] = await tx
    .select({ id: integrationActionReceipts.id })
    .from(integrationActionReceipts)
    .where(
      and(
        eq(integrationActionReceipts.projectId, input.projectId),
        eq(integrationActionReceipts.documentBindingId, input.bindingId),
      ),
    )
    .limit(1);
  if (receipt) return false;
  const rows = await tx
    .delete(documentBindings)
    .where(
      and(
        eq(documentBindings.id, input.bindingId),
        eq(documentBindings.projectId, input.projectId),
        eq(documentBindings.state, "provisioning"),
        isNull(documentBindings.integrationEntityId),
        isNull(documentBindings.currentObservationId),
        sql`NOT ${observationAttachmentPinsBindingSql(input.bindingId)}`,
      ),
    )
    .returning();
  return rows.length === 1;
}

/** Record the revision the provider copy should show and the one it shows. */
export async function setBindingRevisions(
  db: SyncDb,
  input: Readonly<{
    projectId: string;
    bindingId: string;
    desiredDocumentRevisionId?: string | null;
    appliedDocumentRevisionId?: string | null;
  }>,
): Promise<boolean> {
  const rows = await db
    .update(documentBindings)
    .set({
      ...(input.desiredDocumentRevisionId === undefined
        ? {}
        : { desiredDocumentRevisionId: input.desiredDocumentRevisionId }),
      ...(input.appliedDocumentRevisionId === undefined
        ? {}
        : { appliedDocumentRevisionId: input.appliedDocumentRevisionId }),
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(documentBindings.id, input.bindingId),
        eq(documentBindings.projectId, input.projectId),
        sql`${documentBindings.documentId} IS NOT NULL`,
      ),
    )
    .returning({ id: documentBindings.id });
  return rows.length === 1;
}

// ---------------------------------------------------------------------------
// Work

function leaseFree(): SQL {
  return sql`(${documentBindingWork.leaseToken} IS NULL OR ${documentBindingWork.leaseExpiresAt} <= CURRENT_TIMESTAMP)`;
}

export type BindingWorkClaimInput = Readonly<{
  token: string;
  workKinds: readonly DocumentBindingWorkKind[];
  now: Date;
  debounceMs: number;
  maxWaitMs: number;
  leaseMs?: number;
  /** Work rows already handled by this sweep. */
  excludeWorkIds?: readonly string[];
  /** Documents already handled by this sweep, whatever binding holds their work. */
  excludeDocumentIds?: readonly string[];
}>;

export function bindingWorkCandidatesQuery(db: SyncDb, input: BindingWorkClaimInput, lock = true) {
  const debounceCutoff = new Date(input.now.getTime() - input.debounceMs);
  const maxWaitCutoff = new Date(input.now.getTime() - input.maxWaitMs);
  const query = db
    .select({ id: documentBindingWork.id })
    .from(documentBindingWork)
    .where(
      and(
        inArray(documentBindingWork.workKind, [...input.workKinds]),
        leaseFree(),
        sql`(SELECT ${externalBlockedWorkSql("document_binding_work", sql`${documentBindingWork.id}`)}) IS FALSE`,
        sql`coalesce(${documentBindingWork.lastErrorCode}, '') NOT IN ('external_cause_blocked', 'external_unit_failed')`,
        input.excludeWorkIds?.length
          ? notInArray(documentBindingWork.id, [...input.excludeWorkIds])
          : undefined,
        input.excludeDocumentIds?.length
          ? sql`(SELECT true FROM ${documentBindings}
                  WHERE ${documentBindings.id} = ${documentBindingWork.bindingId}
                    AND ${inArray(documentBindings.documentId, [...input.excludeDocumentIds])}
                    LIMIT 1) IS NULL`
          : undefined,
        sql`coalesce(${documentBindingWork.nextAttemptAt}, '-infinity'::timestamptz) <= ${input.now}::timestamptz`,
        or(
          sql`coalesce(${documentBindingWork.writtenAt}, '-infinity'::timestamptz) <= ${debounceCutoff}::timestamptz`,
          sql`coalesce(${documentBindingWork.dirtySince}, '-infinity'::timestamptz) <= ${maxWaitCutoff}::timestamptz`,
        ),
      ),
    )
    .orderBy(
      sql`coalesce(${documentBindingWork.nextAttemptAt}, '-infinity'::timestamptz)`,
      asc(documentBindingWork.id),
    )
    .limit(1);
  return lock ? query.for("update", { skipLocked: true }) : query;
}

/**
 * Claim one due work row with a fresh lease. Due means no live lease,
 * `next_attempt_at` reached, and the debounce or max-wait window elapsed, all
 * judged at the caller's `now`. The lease expiry comes from the database
 * clock. `SKIP LOCKED` lets concurrent sweepers take different rows.
 */
export function leaseBindingWorkCandidateQuery(
  db: SyncDb,
  input: BindingWorkClaimInput,
  id: string,
) {
  return db
    .update(documentBindingWork)
    .set({
      leaseToken: input.token,
      leaseExpiresAt: sql`CURRENT_TIMESTAMP + (${input.leaseMs ?? BINDING_WORK_LEASE_MS} * INTERVAL '1 millisecond')`,
      updatedAt: sql`CURRENT_TIMESTAMP`,
    })
    .where(and(eq(documentBindingWork.id, id), leaseFree()))
    .returning();
}

export async function claimDueBindingWork(
  db: AppDb,
  input: BindingWorkClaimInput,
): Promise<BindingWorkRow | null> {
  return claimDueBindingWorkWith(db, input, (_tx, work) => work);
}

export async function claimDueBindingWorkWithDocument(
  db: AppDb,
  input: BindingWorkClaimInput,
  signal?: AbortSignal,
): Promise<{ work: BindingWorkRow; documentId: string | undefined } | null> {
  return claimDueBindingWorkWith(
    db,
    input,
    async (tx, work) => {
      // The owner read and lease commit together. This advisory exclusion needs no owner lock.
      const [owner] = await tx
        .select({ documentId: documentBindings.documentId })
        .from(documentBindings)
        .where(eq(documentBindings.id, work.bindingId))
        .limit(1);
      return { work, documentId: owner?.documentId ?? undefined };
    },
    signal,
  );
}

async function claimDueBindingWorkWith<T>(
  db: AppDb,
  input: BindingWorkClaimInput,
  read: (tx: Tx, work: BindingWorkRow) => T | Promise<T>,
  signal?: AbortSignal,
): Promise<T | null> {
  // Keep LIMIT selection separate from UPDATE: a rescanned IN subquery can lease
  // multiple rows while this single-row API returns only the first.
  if (idleClaimProbe(db) && !(await bindingWorkCandidatesQuery(db, input, false)).length)
    return null;
  signal?.throwIfAborted();
  return db.transaction(async (tx) => {
    const [candidate] = await bindingWorkCandidatesQuery(tx, input);
    if (!candidate) return null;
    signal?.throwIfAborted();
    const [claimed] = await leaseBindingWorkCandidateQuery(tx, input, candidate.id);
    return claimed ? read(tx, claimed) : null;
  });
}

/** Claim one named work row regardless of debounce, for direct callers. */
export async function claimBindingWork(
  db: SyncDb,
  input: Readonly<{ token: string; bindingId: string; workKind: DocumentBindingWorkKind }>,
): Promise<BindingWorkRow | null> {
  const [claimed] = await db
    .update(documentBindingWork)
    .set({
      leaseToken: input.token,
      leaseExpiresAt: sql`CURRENT_TIMESTAMP + (${BINDING_WORK_LEASE_MS} * INTERVAL '1 millisecond')`,
      updatedAt: sql`CURRENT_TIMESTAMP`,
    })
    .where(
      and(
        eq(documentBindingWork.bindingId, input.bindingId),
        eq(documentBindingWork.workKind, input.workKind),
        leaseFree(),
        sql`NOT ${externalBlockedWorkSql("document_binding_work", sql`${documentBindingWork.id}`)}`,
      ),
    )
    .returning();
  return claimed ?? null;
}

export interface BindingWorkFence {
  workId: string;
  token: string;
}

function leaseHeld(fence: BindingWorkFence): SQL | undefined {
  return and(
    eq(documentBindingWork.id, fence.workId),
    eq(documentBindingWork.leaseToken, fence.token),
    sql`${documentBindingWork.leaseExpiresAt} > CURRENT_TIMESTAMP`,
  );
}

/**
 * Lock the work row while the fence still holds its lease, after the owning
 * document's Canvas lock and the binding row. Detach and retention take the
 * Canvas lock, the binding and then its work row, and a lease holder writes
 * the binding, so it takes them in that order too. The owner comes from a
 * read without a row lock. A detached binding has no owner and takes no
 * Canvas lock. An owner that changes meanwhile leaves this transaction under
 * the old owner's lock, which is safe because the binding still precedes its
 * work row and the document. Call it before any task or document row lock.
 *
 * With `deletionFence`, the project deletion fence of a receipt allocation
 * comes between the Canvas lock and the binding: the binding's
 * `account_integrations` row, then its `project_integrations` row, then its
 * `projects` row, each FOR SHARE, the order `lockProjectDeletionGraph` takes
 * them FOR UPDATE. A missing project row or a set `canvas_deletion_started_at`
 * throws `ProjectDeletionFenceLostError`. The receipt and step inserts that
 * follow take FK KEY SHARE on those rows, so without the fence an allocation
 * that read the deletion fence unset would wait on the final deletion
 * transaction while holding the binding that transaction locks next. The
 * Canvas lock stays first because the editable pull commit takes it before
 * locking the same integration rows FOR UPDATE.
 */
export async function lockBindingWorkLease(
  tx: Tx,
  fence: BindingWorkFence,
  opts: Readonly<{ deletionFence?: boolean; canvasTaskIds?: readonly string[] }> = {},
): Promise<BindingWorkRow | null> {
  const [owner] = await tx
    .select({
      bindingId: documentBindingWork.bindingId,
      taskId: documents.taskId,
      projectId: documentBindings.projectId,
      accountIntegrationId: documentBindings.accountIntegrationId,
      projectIntegrationId: documentBindings.projectIntegrationId,
    })
    .from(documentBindingWork)
    .innerJoin(documentBindings, eq(documentBindings.id, documentBindingWork.bindingId))
    .leftJoin(
      documents,
      and(
        eq(documents.id, documentBindings.documentId),
        eq(documents.projectId, documentBindings.projectId),
      ),
    )
    .where(leaseHeld(fence))
    .limit(1);
  if (!owner) return null;
  if (opts.canvasTaskIds !== undefined) {
    if (owner.taskId !== null && !opts.canvasTaskIds.includes(owner.taskId)) {
      throw new CanvasDocumentOwnerChangedError();
    }
  } else {
    await lockCanvasTasksInTransaction(tx, owner.taskId === null ? [] : [owner.taskId]);
  }
  await lockDocumentBindingAuthorities(tx, [owner.bindingId]);
  if (opts.deletionFence) await lockBindingAllocationDeletionFence(tx, owner);
  await tx
    .select({ id: documentBindings.id })
    .from(documentBindings)
    .where(eq(documentBindings.id, owner.bindingId))
    .limit(1)
    .for("update");
  const [row] = await tx
    .select()
    .from(documentBindingWork)
    .where(leaseHeld(fence))
    .limit(1)
    .for("update");
  return row ?? null;
}

export async function lockBindingAllocationDeletionFence(
  tx: Tx,
  owner: Readonly<{
    projectId: string;
    accountIntegrationId: string | null;
    projectIntegrationId: string | null;
  }>,
): Promise<void> {
  if (owner.accountIntegrationId !== null)
    await tx
      .select({ id: accountIntegrations.id })
      .from(accountIntegrations)
      .where(eq(accountIntegrations.id, owner.accountIntegrationId))
      .limit(1)
      .for("share");
  if (owner.projectIntegrationId !== null)
    await tx
      .select({ id: projectIntegrations.id })
      .from(projectIntegrations)
      .where(eq(projectIntegrations.id, owner.projectIntegrationId))
      .limit(1)
      .for("share");
  const [project] = await tx
    .select({ startedAt: projects.canvasDeletionStartedAt })
    .from(projects)
    .where(eq(projects.id, owner.projectId))
    .limit(1)
    .for("share");
  if (project?.startedAt !== null) throw new ProjectDeletionFenceLostError();
}

async function requireBindingWorkLease(
  tx: Tx,
  fence: BindingWorkFence,
  opts: Readonly<{ deletionFence?: boolean }> = {},
): Promise<BindingWorkRow> {
  const row = await lockBindingWorkLease(tx, fence, opts);
  if (!row) throw new BindingWorkLeaseLostError();
  return row;
}

/**
 * Authority of project or account deletion over its Canvas cleanup ops. It
 * holds without a work lease while `projects.canvas_deletion_started_at`
 * still equals `startedAt`: clearing or re-arming the deletion fence ends it.
 * `token` is the dispatch claim on the steps it takes.
 */
export interface ProjectDeletionFence {
  kind: "project_deletion";
  projectId: string;
  startedAt: Date;
  token: string;
}

/** The authority a system op call runs under. */
export type SystemOpFence = BindingWorkFence | ProjectDeletionFence;

export class ProjectDeletionFenceLostError extends Error {
  constructor() {
    super("project deletion fence lost");
    this.name = "ProjectDeletionFenceLostError";
  }
}

/**
 * Hold the fence for the rest of the transaction: the work row under its
 * lease, or the project row, shared, while its deletion fence is unchanged.
 */
async function requireSystemOpFence(
  tx: Tx,
  fence: SystemOpFence,
  opts: Readonly<{ deletionFence?: boolean }> = {},
): Promise<void> {
  if (!("kind" in fence)) {
    await requireBindingWorkLease(tx, fence, opts);
    return;
  }
  const [project] = await tx
    .select({ startedAt: projects.canvasDeletionStartedAt })
    .from(projects)
    .where(eq(projects.id, fence.projectId))
    .limit(1)
    .for("share");
  if (project?.startedAt?.getTime() !== fence.startedAt.getTime()) {
    throw new ProjectDeletionFenceLostError();
  }
}

/** Extend a live lease and the dispatch claims of the steps it holds. */
export async function renewBindingWorkLease(db: SyncDb, fence: BindingWorkFence): Promise<boolean> {
  const rows = await db
    .update(documentBindingWork)
    .set({
      leaseExpiresAt: sql`CURRENT_TIMESTAMP + (${BINDING_WORK_LEASE_MS} * INTERVAL '1 millisecond')`,
      updatedAt: sql`CURRENT_TIMESTAMP`,
    })
    .where(leaseHeld(fence))
    .returning({ projectId: documentBindingWork.projectId });
  const renewed = rows[0];
  if (!renewed) return false;
  await db
    .update(integrationActionReceiptSteps)
    .set({
      dispatchClaimExpiresAt: sql`CURRENT_TIMESTAMP + (${SYSTEM_STEP_DISPATCH_CLAIM_TTL_MS} * INTERVAL '1 millisecond')`,
    })
    .where(
      and(
        eq(integrationActionReceiptSteps.projectId, renewed.projectId),
        eq(integrationActionReceiptSteps.dispatchToken, fence.token),
        inArray(integrationActionReceiptSteps.state, ["ready", "dispatch_unknown"]),
      ),
    );
  return true;
}

/** Release-time observation includes blocks arriving after pre-I/O admission. */
function bindingWorkExternalBlockSql(): SQL<boolean> {
  return sql<boolean>`(${externalBlockedWorkSql("document_binding_work", sql`${documentBindingWork.id}`)}
    OR EXISTS (SELECT 1 FROM ${externalFailureCauses} c JOIN ${documentBindings} b
      ON c.account_id = b.account_id AND c.scope_key = 'integration:' || b.account_integration_id
      WHERE b.id = ${documentBindingWork.bindingId} AND c.system = 'slack'
        AND c.work_kind LIKE 'slack_canvas_sync:%'
        AND (c.blocked_at IS NOT NULL OR c.first_failed_at + interval '24 hours' <= statement_timestamp())))`;
}
export interface BindingWorkReleaseResult<T> {
  result: T;
  externalBlocked: boolean;
}
interface BindingWorkReleaseOptions {
  clear?: { writtenAt: Date | null; version: number };
  nextAttemptAt?: Date;
  /** Local supersession releases ownership without charging or resetting failure history. */
  preserveFailure?: boolean;
}
type BindingWorkReleaseStatus = "cleared" | "released" | "lost";

/**
 * Release a lease. With `clear`, the row is deleted when no mark landed since
 * the claim (`written_at` unchanged) and `target_version <= version`.
 * Otherwise the lease is dropped, `next_attempt_at` is set (default one
 * second from now), and `failure_count` and `last_error_code` reset. A lost
 * lease is a no-op. `preserveFailure` retains retry history for local supersession.
 */
export function releaseBindingWork(
  db: SyncDb,
  fence: BindingWorkFence,
  opts: Readonly<BindingWorkReleaseOptions & { observeExternalBlock: true }>,
): Promise<BindingWorkReleaseResult<BindingWorkReleaseStatus>>;
export function releaseBindingWork(
  db: SyncDb,
  fence: BindingWorkFence,
  opts?: Readonly<BindingWorkReleaseOptions>,
): Promise<BindingWorkReleaseStatus>;
export async function releaseBindingWork(
  db: SyncDb,
  fence: BindingWorkFence,
  opts: Readonly<BindingWorkReleaseOptions & { observeExternalBlock?: boolean }> = {},
): Promise<BindingWorkReleaseStatus | BindingWorkReleaseResult<BindingWorkReleaseStatus>> {
  const result = (status: BindingWorkReleaseStatus, externalBlocked = false) =>
    opts.observeExternalBlock ? { result: status, externalBlocked } : status;
  const observation = opts.observeExternalBlock
    ? bindingWorkExternalBlockSql()
    : sql<boolean>`false`;
  if (opts.clear) {
    const deletion = db
      .delete(documentBindingWork)
      .where(
        and(
          eq(documentBindingWork.id, fence.workId),
          eq(documentBindingWork.leaseToken, fence.token),
          opts.clear.writtenAt === null
            ? isNull(documentBindingWork.writtenAt)
            : eq(documentBindingWork.writtenAt, opts.clear.writtenAt),
          sql`COALESCE(${documentBindingWork.targetVersion}, 0) <= ${opts.clear.version}`,
        ),
      )
      .returning();
    const cleared = opts.observeExternalBlock
      ? (
          await db.execute<{
            id: string;
            externalBlocked: boolean;
          }>(sql`WITH released AS (${deletion.getSQL()})
          SELECT ${documentBindingWork.id}, ${observation} AS "externalBlocked"
          FROM released AS ${documentBindingWork}`)
        ).rows
      : (await deletion).map((row) => ({ id: row.id, externalBlocked: false }));
    if (cleared.length > 0) return result("cleared", cleared[0]?.externalBlocked);
  }
  const next = opts.nextAttemptAt ?? new Date(Date.now() + DEFAULT_RELEASE_DELAY_MS);
  const released = await db
    .update(documentBindingWork)
    .set({
      leaseToken: null,
      leaseExpiresAt: null,
      nextAttemptAt: next,
      ...(opts.preserveFailure
        ? {}
        : {
            failureCount: 0,
            firstFailedAt: null,
            lastErrorCode: null,
          }),
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(documentBindingWork.id, fence.workId),
        eq(documentBindingWork.leaseToken, fence.token),
      ),
    )
    .returning({ id: documentBindingWork.id, externalBlocked: observation });
  return result(released.length > 0 ? "released" : "lost", released[0]?.externalBlocked);
}

/**
 * Token-fenced capped exponential release after an unclassified failed pass.
 * A mark that landed during the lease (`written_at` differs from
 * `claimedWrittenAt`, the claimed row's value) asks for work the failed pass
 * may not have seen, such as a wake for an access change, so the row is due
 * now instead. `failure_count` grows either way.
 */
interface FailedBindingWorkInput {
  failureCount: number;
  firstFailedAt?: Date | null;
  terminal?: boolean;
  terminalCode?: string;
  claimedWrittenAt: Date | null;
  now: Date;
  errorCode?: string | null;
}
export function releaseFailedBindingWork(
  db: SyncDb,
  fence: BindingWorkFence,
  input: Readonly<FailedBindingWorkInput>,
  opts: { observeExternalBlock: true },
): Promise<BindingWorkReleaseResult<boolean>>;
export function releaseFailedBindingWork(
  db: SyncDb,
  fence: BindingWorkFence,
  input: Readonly<FailedBindingWorkInput>,
): Promise<boolean>;
export async function releaseFailedBindingWork(
  db: SyncDb,
  fence: BindingWorkFence,
  input: Readonly<FailedBindingWorkInput>,
  opts: { observeExternalBlock?: boolean } = {},
): Promise<boolean | BindingWorkReleaseResult<boolean>> {
  const first = input.firstFailedAt ?? input.now;
  const terminal =
    input.terminal === true || input.now.getTime() >= first.getTime() + RETRY_GIVE_UP_MS;
  const nextCount = Math.max(0, input.failureCount) + 1;
  const delay = Math.min(BINDING_WORK_MAX_BACKOFF_MS, 1_000 * 2 ** Math.min(12, nextCount - 1));
  const backoff = new Date(
    Math.min(input.now.getTime() + delay, first.getTime() + RETRY_GIVE_UP_MS),
  ).toISOString();
  const unmarked =
    input.claimedWrittenAt === null
      ? isNull(documentBindingWork.writtenAt)
      : eq(documentBindingWork.writtenAt, input.claimedWrittenAt);
  const rows = await db
    .update(documentBindingWork)
    .set({
      leaseToken: null,
      leaseExpiresAt: null,
      nextAttemptAt: terminal
        ? null
        : sql`CASE WHEN ${unmarked} THEN ${backoff}::timestamptz ELSE NULL END`,
      firstFailedAt: first,
      ...(terminal ? { dirtySince: null, writtenAt: null } : {}),
      failureCount: nextCount,
      lastErrorCode: terminal
        ? (input.terminalCode ?? "external_cause_blocked")
        : (input.errorCode ?? null),
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(documentBindingWork.id, fence.workId),
        eq(documentBindingWork.leaseToken, fence.token),
      ),
    )
    .returning({
      id: documentBindingWork.id,
      externalBlocked: opts.observeExternalBlock
        ? bindingWorkExternalBlockSql()
        : sql<boolean>`false`,
    });
  return opts.observeExternalBlock
    ? { result: rows.length > 0, externalBlocked: rows[0]?.externalBlocked ?? false }
    : rows.length > 0;
}

/** Release until the capability reprobe, 24 hours after `now`. */
export async function releaseBindingWorkForReprobe(
  db: SyncDb,
  fence: BindingWorkFence,
  now: Date,
): Promise<Date | null> {
  const next = new Date(now.getTime() + BINDING_CAPABILITY_REPROBE_MS);
  return (await releaseBindingWork(db, fence, { nextAttemptAt: next })) === "lost" ? null : next;
}

/** Delete the fence holder's work row, whatever marks landed since the claim. */
export function deleteBindingWork(
  db: SyncDb,
  fence: BindingWorkFence,
  opts: { observeExternalBlock: true },
): Promise<BindingWorkReleaseResult<boolean>>;
export function deleteBindingWork(db: SyncDb, fence: BindingWorkFence): Promise<boolean>;
export async function deleteBindingWork(
  db: SyncDb,
  fence: BindingWorkFence,
  opts: { observeExternalBlock?: boolean } = {},
): Promise<boolean | BindingWorkReleaseResult<boolean>> {
  const deletion = db
    .delete(documentBindingWork)
    .where(
      and(
        eq(documentBindingWork.id, fence.workId),
        eq(documentBindingWork.leaseToken, fence.token),
      ),
    )
    .returning();
  const rows = opts.observeExternalBlock
    ? (
        await db.execute<{
          id: string;
          externalBlocked: boolean;
        }>(sql`WITH released AS (${deletion.getSQL()})
        SELECT ${documentBindingWork.id}, ${bindingWorkExternalBlockSql()} AS "externalBlocked"
        FROM released AS ${documentBindingWork}`)
      ).rows
    : (await deletion).map((row) => ({ id: row.id, externalBlocked: false }));
  return opts.observeExternalBlock
    ? { result: rows.length > 0, externalBlocked: rows[0]?.externalBlocked ?? false }
    : rows.length > 0;
}

/** Make existing work of the given bindings due now. Leases are left alone. */
export async function wakeBindingWork(
  db: SyncDb,
  input: Readonly<{
    projectId: string;
    bindingIds: readonly string[];
    workKind: DocumentBindingWorkKind;
  }>,
): Promise<void> {
  if (input.bindingIds.length === 0) return;
  await db
    .update(documentBindingWork)
    .set({ nextAttemptAt: null, updatedAt: new Date() })
    .where(
      and(
        eq(documentBindingWork.projectId, input.projectId),
        inArray(documentBindingWork.bindingId, [...input.bindingIds]),
        eq(documentBindingWork.workKind, input.workKind),
      ),
    );
}

// ---------------------------------------------------------------------------
// System receipts

export type SystemOpStatus = "ready" | "dispatch_unknown" | "confirmed" | "superseded";

export interface SystemOp {
  receipt: ReceiptRow;
  step: ReceiptStepRow | null;
  status: SystemOpStatus;
  /** Ephemeral committed attempt, never part of the immutable receipt payload. */
  dispatchLease?: ProviderDispatchLease;
}

export type AccessPrincipal = Readonly<{ kind: IntegrationAccessPrincipalKind; id: string }>;

/** Frozen call target of a system receipt. */
export interface SystemOpTarget {
  accountId: string;
  projectId: string;
  bindingId: string;
  generation: number;
  accountIntegrationId: string;
  projectIntegrationId: string;
  providerScopeId: string;
  integrationEntityId: string | null;
  /** Provider object id, or the binding id before the object exists. */
  target: string;
  targetKind: IntegrationActionReceiptTargetKind;
  lifecycleRevision?: number | null;
  accessRevision?: number | null;
  projectBindingRevision?: number | null;
  documentBindingRevision?: number | null;
}

export function canvasOpKey(
  bindingId: string,
  generation: number,
  operation: IntegrationActionReceiptOperation,
  ordinal: number,
): string {
  return `canvas-op:${bindingId}:${String(generation)}:${operation}:${String(ordinal)}`;
}

export function canvasAccessKey(
  bindingId: string,
  generation: number,
  principal: AccessPrincipal,
  ordinal: number,
): string {
  return `canvas-access:${bindingId}:${String(generation)}:${principal.kind}:${principal.id}:${String(ordinal)}`;
}

function opStatus(receipt: ReceiptRow, step: ReceiptStepRow | null): SystemOpStatus {
  if (receipt.state === "confirmed") return "confirmed";
  if (!step) return "ready";
  return step.state;
}

async function loadSystemOps(
  db: SyncDb,
  where: SQL | undefined,
  lock: boolean,
): Promise<SystemOp[]> {
  const query = db
    .select({ receipt: integrationActionReceipts, step: integrationActionReceiptSteps })
    .from(integrationActionReceipts)
    .leftJoin(
      integrationActionReceiptSteps,
      and(
        eq(integrationActionReceiptSteps.projectId, integrationActionReceipts.projectId),
        eq(integrationActionReceiptSteps.receiptId, integrationActionReceipts.id),
        eq(integrationActionReceiptSteps.sequence, 1),
      ),
    )
    .where(and(eq(integrationActionReceipts.actorKind, "system"), where))
    .orderBy(asc(integrationActionReceipts.createdAt), asc(integrationActionReceipts.id));
  const rows = lock ? await query.for("update", { of: integrationActionReceipts }) : await query;
  return rows.map((row) => ({
    receipt: row.receipt,
    step: row.step,
    status: opStatus(row.receipt, row.step),
  }));
}

export async function readCanvasAccessOpsByReceiptIds(db: SyncDb, receiptIds: readonly string[]) {
  return receiptIds.length
    ? loadSystemOps(
        db,
        and(
          inArray(integrationActionReceipts.id, receiptIds),
          sql`${integrationActionReceipts.accessKey} IS NOT NULL`,
        ),
        false,
      )
    : [];
}

export async function readPhysicalCanvasAccessOps(db: SyncDb, receipt: ReceiptRow) {
  if (!receipt.principalKind || !receipt.principalId) return [];
  return loadSystemOps(
    db,
    and(
      canvasPhysicalReceiptSql(canvasPhysicalTargetOf(receipt)),
      eq(integrationActionReceipts.principalKind, receipt.principalKind),
      eq(integrationActionReceipts.principalId, receipt.principalId),
    ),
    false,
  );
}

const isOpen = (op: SystemOp) => op.status === "ready" || op.status === "dispatch_unknown";

/** Non-access system ops of a binding, oldest first. */
export function readSystemOps(
  db: SyncDb,
  input: Readonly<{ projectId: string; bindingId: string; generation?: number }>,
): Promise<SystemOp[]> {
  return loadSystemOps(
    db,
    and(
      eq(integrationActionReceipts.projectId, input.projectId),
      eq(integrationActionReceipts.documentBindingId, input.bindingId),
      sql`${integrationActionReceipts.opKey} IS NOT NULL`,
      input.generation === undefined
        ? undefined
        : eq(integrationActionReceipts.operationGeneration, input.generation),
    ),
    false,
  );
}

/** Access ops of a binding, oldest first. */
export function readAccessOps(
  db: SyncDb,
  input: Readonly<{ projectId: string; bindingId: string; generation?: number }>,
): Promise<SystemOp[]> {
  return loadSystemOps(
    db,
    and(
      eq(integrationActionReceipts.projectId, input.projectId),
      eq(integrationActionReceipts.documentBindingId, input.bindingId),
      sql`${integrationActionReceipts.accessKey} IS NOT NULL`,
      input.generation === undefined
        ? undefined
        : eq(integrationActionReceipts.accessGeneration, input.generation),
    ),
    false,
  );
}

/** System ops of many bindings, grouped by binding id, oldest first. */
export async function readSystemOpsForBindings(
  db: SyncDb,
  bindingIds: readonly string[],
  kind: "access" | "operation",
): Promise<Map<string, SystemOp[]>> {
  const grouped = new Map<string, SystemOp[]>();
  if (bindingIds.length === 0) return grouped;
  const ops = await loadSystemOps(
    db,
    and(
      inArray(integrationActionReceipts.documentBindingId, [...new Set(bindingIds)]),
      kind === "access"
        ? sql`${integrationActionReceipts.accessKey} IS NOT NULL`
        : sql`${integrationActionReceipts.opKey} IS NOT NULL`,
    ),
    false,
  );
  for (const op of ops) {
    const bindingId = op.receipt.documentBindingId;
    if (bindingId === null) continue;
    const list = grouped.get(bindingId) ?? [];
    list.push(op);
    grouped.set(bindingId, list);
  }
  return grouped;
}

/** Read the projection and its remaining receipt evidence from one MVCC snapshot. */
export async function readCanvasAccessEvidenceForBindings(db: SyncDb, ids: readonly string[]) {
  const operations = new Map<string, SystemOp[]>();
  const states = new Map<string, typeof slackCanvasBindingState.$inferSelect>();
  if (!ids.length) return { operations, states };
  const rows = await db
    .select({
      bindingId: documentBindings.id,
      receipt: integrationActionReceipts,
      step: integrationActionReceiptSteps,
      state: slackCanvasBindingState,
    })
    .from(documentBindings)
    .leftJoin(slackCanvasBindingState, eq(slackCanvasBindingState.bindingId, documentBindings.id))
    .leftJoin(
      integrationActionReceipts,
      and(
        eq(integrationActionReceipts.documentBindingId, documentBindings.id),
        eq(integrationActionReceipts.actorKind, "system"),
        sql`${integrationActionReceipts.accessKey} IS NOT NULL`,
      ),
    )
    .leftJoin(
      integrationActionReceiptSteps,
      and(
        eq(integrationActionReceiptSteps.projectId, integrationActionReceipts.projectId),
        eq(integrationActionReceiptSteps.receiptId, integrationActionReceipts.id),
        eq(integrationActionReceiptSteps.sequence, 1),
      ),
    )
    .where(inArray(documentBindings.id, ids))
    .orderBy(asc(integrationActionReceipts.createdAt), asc(integrationActionReceipts.id));
  for (const { bindingId, receipt, state, step } of rows) {
    if (state) states.set(bindingId, state);
    if (!receipt) continue;
    const group = operations.get(bindingId) ?? [];
    group.push({ receipt, step, status: opStatus(receipt, step) });
    operations.set(bindingId, group);
  }
  return { operations, states };
}

export function isOpenSystemOp(op: SystemOp): boolean {
  return isOpen(op);
}

/** Fixed-size causal coverage of confirmed opposite effects for one physical principal. */
export interface AccessEffectWitness {
  version: 1;
  intent: IntegrationAccessIntent;
  digest: string;
}

/** Binding detail/cleanup inventory; no receipt identity is invented for a projected grant. */
export function grantedPrincipals(
  ops: readonly SystemOp[],
  state?: Pick<
    typeof slackCanvasBindingState.$inferSelect,
    "bindingId" | "projectId" | "accessGrants"
  >,
  generation?: number,
) {
  const projected = state?.accessGrants?.map((grant) => ({
    ...grant,
    bindingId: state.bindingId,
    projectId: state.projectId,
  }));
  return effectiveCanvasPhysicalAccess(ops, projected).flatMap((entry) =>
    entry.grants.filter(
      (grant) =>
        (!state || grant.bindingId === state.bindingId) &&
        (generation === undefined || grant.generation === generation),
    ),
  );
}

export async function readGrantedPrincipals(
  db: SyncDb,
  input: Readonly<{ projectId: string; bindingId: string; generation?: number }>,
) {
  const { operations, states } = await readCanvasAccessEvidenceForBindings(db, [input.bindingId]);
  const state = states.get(input.bindingId);
  if (state && state.projectId !== input.projectId) return [];
  return grantedPrincipals(
    (operations.get(input.bindingId) ?? []).filter(
      (op) => op.receipt.projectId === input.projectId,
    ),
    state,
    input.generation,
  );
}

/**
 * Give the fence holder the dispatch claim of an open step. The work lease is
 * the authority: a holder that took over an expired lease takes the step of
 * the worker that lost it.
 */
async function takeStep(tx: Tx, fence: SystemOpFence, op: SystemOp): Promise<SystemOp> {
  if (!op.step || !isOpen(op)) return op;
  const [step] = await tx
    .update(integrationActionReceiptSteps)
    .set({
      dispatchToken: fence.token,
      dispatchClaimExpiresAt: sql`CURRENT_TIMESTAMP + (${SYSTEM_STEP_DISPATCH_CLAIM_TTL_MS} * INTERVAL '1 millisecond')`,
    })
    .where(
      and(
        eq(integrationActionReceiptSteps.id, op.step.id),
        eq(integrationActionReceiptSteps.state, op.step.state),
        op.receipt.accessKey && op.status === "dispatch_unknown"
          ? or(
              eq(integrationActionReceiptSteps.dispatchToken, fence.token),
              isNull(integrationActionReceiptSteps.dispatchClaimExpiresAt),
              sql`${integrationActionReceiptSteps.dispatchClaimExpiresAt} <= CURRENT_TIMESTAMP`,
            )
          : undefined,
      ),
    )
    .returning();
  if (!step) throw new ProviderEntityError("receipt_conflict");
  return { ...op, step };
}

async function insertSystemReceipt(
  tx: Tx,
  fence: SystemOpFence,
  input: Readonly<{
    target: SystemOpTarget;
    key: string;
    providerOperation: string;
    payload: JsonValue;
    columns: Partial<typeof integrationActionReceipts.$inferInsert>;
    logicalRegionKind: string;
    logicalIntent: JsonValue;
  }>,
): Promise<SystemOp> {
  const t = input.target;
  const [receipt] = await tx
    .insert(integrationActionReceipts)
    .values({
      id: `receipt_${ulid()}`,
      accountId: t.accountId,
      projectId: t.projectId,
      accountIntegrationId: t.accountIntegrationId,
      projectIntegrationId: t.projectIntegrationId,
      providerScopeId: t.providerScopeId,
      idempotencyKey: input.key,
      actorKind: "system",
      providerOperation: input.providerOperation,
      target: t.target,
      targetKind: t.targetKind,
      integrationEntityId: t.integrationEntityId,
      documentBindingId: t.bindingId,
      lifecycleRevision: t.lifecycleRevision ?? null,
      accessRevision: t.accessRevision ?? null,
      bindingRevision: t.projectBindingRevision ?? null,
      projectBindingRevision: t.projectBindingRevision ?? null,
      documentBindingRevision: t.documentBindingRevision ?? null,
      preparedPayload: input.payload,
      preparedPayloadHash: await canonicalSha256(input.payload),
      state: "ambiguous",
      ...input.columns,
    })
    .returning();
  if (!receipt) throw new ProviderEntityError("receipt_conflict");
  const { step } = await createProviderActionStep(tx, {
    projectId: t.projectId,
    receiptId: receipt.id,
    sequence: 1,
    logicalRegionKind: input.logicalRegionKind,
    logicalRegionId: t.bindingId,
    logicalIntent: input.logicalIntent,
    dispatchToken: fence.token,
    dispatchClaimTtlMs: SYSTEM_STEP_DISPATCH_CLAIM_TTL_MS,
  });
  return { receipt, step, status: "ready" };
}

/**
 * Allocate a non-access system op (`create`, `replace`, `rename`, `delete`)
 * under the caller's work lease. Any open op of the binding's generation is
 * returned instead with `joined: true`, whatever its operation, and the
 * caller settles it per the recovery table before allocating again. A new op
 * takes ordinal max+1 over (binding, generation, operation). A work lease
 * allocates under the project deletion fence (`lockBindingWorkLease`).
 */
export async function allocateSystemOp(
  tx: Tx,
  fence: SystemOpFence,
  input: Readonly<{
    target: SystemOpTarget;
    operation: IntegrationActionReceiptOperation;
    providerOperation: string;
    payload: JsonValue;
  }>,
): Promise<{ op: SystemOp; joined: boolean }> {
  await requireSystemOpFence(tx, fence, { deletionFence: true });
  const t = input.target;
  const ops = await loadSystemOps(
    tx,
    and(
      eq(integrationActionReceipts.projectId, t.projectId),
      eq(integrationActionReceipts.documentBindingId, t.bindingId),
      eq(integrationActionReceipts.operationGeneration, t.generation),
    ),
    true,
  );
  const open = ops.find(isOpen);
  if (open) return { op: await takeStep(tx, fence, open), joined: true };
  const [last] = await tx
    .select({ ordinal: max(integrationActionReceipts.operationOrdinal) })
    .from(integrationActionReceipts)
    .where(
      and(
        eq(integrationActionReceipts.projectId, t.projectId),
        eq(integrationActionReceipts.documentBindingId, t.bindingId),
        eq(integrationActionReceipts.operationGeneration, t.generation),
        eq(integrationActionReceipts.operation, input.operation),
      ),
    );
  const ordinal = last?.ordinal == null ? 0 : last.ordinal + 1;
  const key = canvasOpKey(t.bindingId, t.generation, input.operation, ordinal);
  const op = await insertSystemReceipt(tx, fence, {
    target: t,
    key,
    providerOperation: input.providerOperation,
    payload: input.payload,
    columns: {
      operation: input.operation,
      operationGeneration: t.generation,
      operationOrdinal: ordinal,
      opKey: key,
    },
    logicalRegionKind: "canvas",
    logicalIntent: { action: input.operation },
  });
  return { op, joined: false };
}

/**
 * Allocate an access op for one principal under the caller's work lease. An
 * open op for (binding, generation, principal) is returned instead with
 * `joined: true`, whatever its intent. A new op takes ordinal max+1 over that
 * principal's ops. A work lease allocates under the project deletion fence
 * (`lockBindingWorkLease`).
 */
export async function allocateAccessOp(
  tx: Tx,
  fence: SystemOpFence,
  input: Readonly<{
    target: SystemOpTarget;
    principal: AccessPrincipal;
    intent: IntegrationAccessIntent;
    providerOperation: string;
    payload: JsonValue;
    /** Causal evidence captured under the complete physical access prefix. */
    settledOppositeEffect?: AccessEffectWitness;
  }>,
): Promise<{ op: SystemOp; joined: boolean }> {
  await requireSystemOpFence(tx, fence, { deletionFence: true });
  const t = input.target;
  const principalFilter = and(
    eq(integrationActionReceipts.projectId, t.projectId),
    eq(integrationActionReceipts.documentBindingId, t.bindingId),
    eq(integrationActionReceipts.accessGeneration, t.generation),
    eq(integrationActionReceipts.principalKind, input.principal.kind),
    eq(integrationActionReceipts.principalId, input.principal.id),
  );
  const ops = await loadSystemOps(tx, principalFilter, true);
  const open = ops.find(isOpen);
  if (open) return { op: await takeStep(tx, fence, open), joined: true };
  const [last] = await tx
    .select({ ordinal: max(integrationActionReceipts.accessOrdinal) })
    .from(integrationActionReceipts)
    .where(principalFilter);
  const ordinal = last?.ordinal == null ? 0 : last.ordinal + 1;
  const key = canvasAccessKey(t.bindingId, t.generation, input.principal, ordinal);
  const op = await insertSystemReceipt(tx, fence, {
    target: t,
    key,
    providerOperation: input.providerOperation,
    payload: input.payload,
    columns: {
      accessGeneration: t.generation,
      principalKind: input.principal.kind,
      principalId: input.principal.id,
      accessIntent: input.intent,
      accessOrdinal: ordinal,
      accessKey: key,
    },
    logicalRegionKind: "canvas_access",
    logicalIntent: input.settledOppositeEffect
      ? { action: input.intent, settledOppositeEffect: { ...input.settledOppositeEffect } }
      : { action: input.intent },
  });
  return { op, joined: false };
}

/** Take the claim of an open op found by a read, for recovery by the new lease holder. */
export async function joinSystemOp(tx: Tx, fence: SystemOpFence, op: SystemOp): Promise<SystemOp> {
  await requireSystemOpFence(tx, fence);
  const [current] = await loadSystemOps(tx, eq(integrationActionReceipts.id, op.receipt.id), true);
  if (!current) throw new ProviderEntityError("receipt_conflict");
  return takeStep(tx, fence, current);
}

/**
 * Commit `dispatch_unknown` before the provider call. `ownsDispatch` is false
 * when the step already left `ready`, in which case the caller must not call.
 */
export async function dispatchSystemOp(
  tx: Tx,
  fence: SystemOpFence,
  input: Readonly<{
    op: SystemOp;
    providerTargetId: string | null;
    providerPayload: JsonValue;
    maxCallMs?: number;
  }>,
): Promise<{ op: SystemOp; ownsDispatch: boolean }> {
  await requireSystemOpFence(tx, fence);
  const { receipt, step } = input.op;
  if (!step) throw new ProviderEntityError("receipt_conflict");
  const dispatched = await dispatchProviderActionStep(tx, {
    projectId: receipt.projectId,
    receiptId: receipt.id,
    stepId: step.id,
    providerTargetId: input.providerTargetId,
    providerPayload: input.providerPayload,
    dispatchToken: fence.token,
    ...(input.maxCallMs === undefined ? {} : { maxCallMs: input.maxCallMs }),
  });
  const op: SystemOp = {
    receipt,
    step: dispatched.step,
    status: opStatus(receipt, dispatched.step),
    ...(dispatched.dispatchLease ? { dispatchLease: dispatched.dispatchLease } : {}),
  };
  if (dispatched.ownsDispatch) await recordCanvasAccessDispatch(tx, op);
  return { op, ownsDispatch: dispatched.ownsDispatch };
}

/** Claim-only joins do not imply I/O: allocate the replay lease only at its final dispatch fence. */
export async function leaseSystemOpRecovery(
  tx: Tx,
  fence: SystemOpFence,
  op: SystemOp,
  maxCallMs: number,
): Promise<SystemOp> {
  await requireSystemOpFence(tx, fence);
  if (!op.step) throw new ProviderEntityError("receipt_conflict");
  const dispatchLease = await leaseProviderActionStepRecovery(tx, {
    projectId: op.receipt.projectId,
    receiptId: op.receipt.id,
    stepId: op.step.id,
    dispatchToken: fence.token,
    maxCallMs,
  });
  return { ...op, dispatchLease };
}

/** Keep the same receipt resumable after a definite final-gate refusal. */
export async function restoreUnsentSystemOp(
  tx: Tx,
  fence: SystemOpFence,
  op: SystemOp,
): Promise<SystemOp> {
  await requireSystemOpFence(tx, fence);
  if (!op.step) throw new ProviderEntityError("receipt_conflict");
  const step = await restoreUnsentProviderActionStep(tx, {
    projectId: op.receipt.projectId,
    receiptId: op.receipt.id,
    stepId: op.step.id,
    dispatchToken: fence.token,
  });
  await restoreCanvasAccessDispatch(tx, op);
  return { receipt: op.receipt, step, status: "ready" };
}

/** Confirm a `dispatch_unknown` op and its receipt with the provider object id. */
export async function confirmSystemOp(
  tx: Tx,
  fence: SystemOpFence,
  input: Readonly<{
    op: SystemOp;
    confirmedProviderIdentity: string;
    observationId?: string | null;
  }>,
): Promise<SystemOp> {
  await requireSystemOpFence(tx, fence);
  const { receipt, step } = input.op;
  if (!step) throw new ProviderEntityError("receipt_conflict");
  const confirmedStep = await confirmProviderActionStep(tx, {
    projectId: receipt.projectId,
    receiptId: receipt.id,
    stepId: step.id,
    observationId: input.observationId ?? null,
    dispatchToken: fence.token,
  });
  const [confirmed] = await tx
    .update(integrationActionReceipts)
    .set({
      state: "confirmed",
      confirmedProviderIdentity: input.confirmedProviderIdentity,
      confirmedAt: new Date(),
      ...(input.observationId ? { resultingObservationId: input.observationId } : {}),
    })
    .where(
      and(
        eq(integrationActionReceipts.id, receipt.id),
        eq(integrationActionReceipts.projectId, receipt.projectId),
        eq(integrationActionReceipts.state, "ambiguous"),
      ),
    )
    .returning();
  if (!confirmed) throw new ProviderEntityError("receipt_conflict");
  const op = { receipt: confirmed, step: confirmedStep, status: "confirmed" } as const;
  if (confirmed.accessKey)
    await confirmCanvasAccessProjection(tx, op, await readPhysicalCanvasAccessOps(tx, confirmed));
  return op;
}

/** Supersede an open op. Returns null when the step already moved on. */
export async function supersedeSystemOp(
  tx: Tx,
  fence: SystemOpFence,
  op: SystemOp,
): Promise<SystemOp | null> {
  await requireSystemOpFence(tx, fence);
  const { receipt, step } = op;
  if (!step || (step.state !== "ready" && step.state !== "dispatch_unknown")) return null;
  const superseded = await supersedeProviderActionStep(tx, {
    projectId: receipt.projectId,
    receiptId: receipt.id,
    stepId: step.id,
    dispatchToken: fence.token,
    state: step.state,
  });
  if (superseded) await restoreCanvasAccessDispatch(tx, op);
  return superseded ? { receipt, step: superseded, status: "superseded" } : null;
}

/** Open non-superseded create steps of a project, for the deletion refusal. */
export async function readOpenCreateOps(db: SyncDb, projectId: string): Promise<SystemOp[]> {
  return loadSystemOps(
    db,
    and(
      eq(integrationActionReceipts.projectId, projectId),
      eq(integrationActionReceipts.operation, "create"),
      sql`${integrationActionReceipts.state} = 'ambiguous'`,
    ),
    false,
  ).then((ops) => ops.filter(isOpen));
}
