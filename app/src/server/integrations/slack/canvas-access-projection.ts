import { and, asc, eq, inArray, or, sql } from "drizzle-orm";
import {
  documentBindings,
  integrationActionReceipts,
  integrationEntities,
  slackCanvasBindingState,
  type SlackCanvasAccessGrant,
} from "@/server/db/schema";
import type { SyncDb, SystemOp } from "@/server/integrations/provider-sync-storage";
import type { Tx } from "@/server/task-state/tx";
import {
  accessOperationGrant,
  accessOperationIdentity,
  canvasAccessWitnessMatches,
  canvasOperationPhysicalTarget,
  canvasPhysicalKey,
  type CanvasProjectedGrant,
} from "./canvas-access-effects";

type AccessReceipt = SystemOp["receipt"];
type PhysicalTarget = Pick<
  SlackCanvasAccessGrant,
  "accountId" | "accountIntegrationId" | "providerScopeId" | "target"
>;

/** Also discovers an owner whose current entity no longer points at the original target. */
export function canvasProjectedTargetSql(target: PhysicalTarget) {
  return sql`${slackCanvasBindingState.accessGrants} @> ${JSON.stringify([target])}::jsonb`;
}

export function canvasPhysicalTargetOf(receipt: AccessReceipt): PhysicalTarget {
  return {
    accountId: receipt.accountId,
    accountIntegrationId: receipt.accountIntegrationId,
    providerScopeId: receipt.providerScopeId,
    target: canvasOperationPhysicalTarget({ receipt }),
  };
}

export function canvasPhysicalReceiptSql({
  accountId,
  accountIntegrationId,
  providerScopeId,
  target,
}: PhysicalTarget) {
  return and(
    eq(integrationActionReceipts.accountId, accountId),
    sql`${integrationActionReceipts.accountIntegrationId} IS NOT DISTINCT FROM ${accountIntegrationId}::text`,
    sql`${integrationActionReceipts.providerScopeId} IS NOT DISTINCT FROM ${providerScopeId}::text`,
    sql`${integrationActionReceipts.accessKey} IS NOT NULL`,
    or(
      and(
        eq(integrationActionReceipts.targetKind, "external"),
        eq(integrationActionReceipts.target, target),
      ),
      and(
        eq(integrationActionReceipts.targetKind, "binding"),
        sql`coalesce(nullif(${integrationActionReceipts.preparedPayload}->>'canvas_id', ''), ${integrationActionReceipts.target}) = ${target}`,
      ),
    ),
  );
}

/** Same physical owner discovery as the access gate; includes legacy null-scope orphans. */
export async function readCanvasPhysicalOwners(db: SyncDb, target: PhysicalTarget) {
  const owners = db
    .select({
      id: sql<string | null>`${documentBindings.id}`.as("binding_id"),
      entityId: sql<string | null>`${documentBindings.integrationEntityId}`.as("entity_id"),
    })
    .from(documentBindings)
    .leftJoin(integrationEntities, eq(integrationEntities.id, documentBindings.integrationEntityId))
    .leftJoin(slackCanvasBindingState, eq(slackCanvasBindingState.bindingId, documentBindings.id))
    .where(
      and(
        eq(documentBindings.accountId, target.accountId),
        or(
          canvasProjectedTargetSql(target),
          and(
            sql`${documentBindings.accountIntegrationId} IS NOT DISTINCT FROM ${target.accountIntegrationId}::text`,
            sql`${documentBindings.providerScopeId} IS NOT DISTINCT FROM ${target.providerScopeId}::text`,
            or(
              eq(integrationEntities.externalId, target.target),
              eq(slackCanvasBindingState.orphanCanvasId, target.target),
            ),
          ),
        ),
      ),
    )
    .unionAll(
      db
        .select({
          id: sql<string | null>`${integrationActionReceipts.documentBindingId}`.as("binding_id"),
          entityId: sql<string | null>`${integrationActionReceipts.integrationEntityId}`.as(
            "entity_id",
          ),
        })
        .from(integrationActionReceipts)
        .where(canvasPhysicalReceiptSql(target)),
    );
  if (target.providerScopeId)
    owners.unionAll(
      db
        .select({
          id: sql<string | null>`NULL::text`.as("binding_id"),
          entityId: sql<string | null>`${integrationEntities.id}`.as("entity_id"),
        })
        .from(integrationEntities)
        .where(
          and(
            eq(integrationEntities.accountId, target.accountId),
            eq(integrationEntities.providerScopeId, target.providerScopeId),
            eq(integrationEntities.externalId, target.target),
          ),
        ),
    );
  const rows = await owners;
  return {
    bindingIds: [...new Set(rows.flatMap((row) => (row.id ? [row.id] : [])))].sort(),
    entityIds: [...new Set(rows.flatMap((row) => (row.entityId ? [row.entityId] : [])))].sort(),
  };
}

export async function readProjectedCanvasGrants(db: SyncDb, ids: readonly string[]) {
  if (!ids.length) return [];
  return db
    .select()
    .from(slackCanvasBindingState)
    .where(inArray(slackCanvasBindingState.bindingId, ids));
}

function toStoredGrant({
  bindingId,
  projectId,
  ...grant
}: CanvasProjectedGrant): SlackCanvasAccessGrant {
  // Ownership is already carried by the state row.
  void bindingId;
  void projectId;
  return grant;
}

/** The caller holds the binding lock; keep the prior grant if this send is refused. */
export async function recordCanvasAccessDispatch(tx: Tx, op: SystemOp) {
  const grant = accessOperationGrant(op, "unknown");
  if (!grant) return;
  const { bindingId } = grant;
  const entry = toStoredGrant(grant);
  const [row] = await readProjectedCanvasGrants(tx, [bindingId]);
  if (!row) return;
  const key = canvasPhysicalKey(grant);
  const existing = row.accessGrants ?? [];
  if (existing.some((item) => canvasPhysicalKey(item) === key)) return;
  await tx
    .update(slackCanvasBindingState)
    .set({ accessGrants: [...existing, { ...entry, pendingReceiptId: op.receipt.id }] })
    .where(eq(slackCanvasBindingState.bindingId, bindingId));
}

/** Undo only the speculative entry installed by this particular send. */
export async function restoreCanvasAccessDispatch(tx: Tx, op: SystemOp) {
  const id = op.receipt.documentBindingId;
  if (!op.receipt.accessKey || !id) return;
  const [row] = await readProjectedCanvasGrants(tx, [id]);
  if (!row?.accessGrants?.some((grant) => grant.pendingReceiptId === op.receipt.id)) return;
  await tx
    .update(slackCanvasBindingState)
    .set({
      accessGrants: row.accessGrants.filter((grant) => grant.pendingReceiptId !== op.receipt.id),
    })
    .where(eq(slackCanvasBindingState.bindingId, id));
}

/** All affected binding locks precede receipt/step locks in the access prefix. */
export async function replaceCanvasPhysicalGrants(
  tx: Tx,
  identity: NonNullable<ReturnType<typeof accessOperationIdentity>>,
  bindingIds: readonly string[],
  replacement: readonly CanvasProjectedGrant[],
  foldedReceipts: readonly string[],
): Promise<boolean> {
  const rows = await readProjectedCanvasGrants(tx, bindingIds);
  if (replacement.some((grant) => !rows.some((row) => row.bindingId === grant.bindingId)))
    return false;
  const key = canvasPhysicalKey(identity);
  for (const row of rows) {
    const inserted = replacement
      .filter((grant) => grant.bindingId === row.bindingId)
      .map(toStoredGrant);
    const current = row.accessGrants ?? [];
    const retained = current.filter((grant) => canvasPhysicalKey(grant) !== key);
    if (inserted.length || retained.length !== current.length)
      await tx
        .update(slackCanvasBindingState)
        .set({ accessGrants: [...retained, ...inserted] })
        .where(eq(slackCanvasBindingState.bindingId, row.bindingId));
  }
  if (foldedReceipts.length)
    await tx
      .update(integrationActionReceipts)
      .set({ accessProjected: true })
      .where(inArray(integrationActionReceipts.id, foldedReceipts));
  return true;
}

/** Confirmed sends supersede prior physical effects, including grants under other owners. */
export async function confirmCanvasAccessProjection(
  tx: Tx,
  op: SystemOp,
  peers: readonly SystemOp[],
) {
  const identity = accessOperationIdentity(op);
  if (!identity) return;
  const settled = peers.filter((peer) => peer.status === "confirmed");
  const inconsistent =
    peers.some((peer) => peer.status === "dispatch_unknown") ||
    (settled.some(
      (peer) =>
        !peer.receipt.accessProjected && peer.receipt.accessIntent !== op.receipt.accessIntent,
    ) &&
      !canvasAccessWitnessMatches(op, peers));
  if (inconsistent) {
    // Keep the exact receipt evidence for legacy overlapping sends. Its tentative
    // marker must not permanently obscure a later witnessed settlement.
    await restoreCanvasAccessDispatch(tx, op);
    return;
  }
  const grant = op.receipt.accessIntent === "grant" ? accessOperationGrant(op, "confirmed") : null;
  const { bindingIds } = await readCanvasPhysicalOwners(tx, canvasPhysicalTargetOf(op.receipt));
  await replaceCanvasPhysicalGrants(
    tx,
    identity,
    bindingIds,
    grant ? [grant] : [],
    settled.filter((peer) => !peer.receipt.accessProjected).map((peer) => peer.receipt.id),
  );
}

export async function lockProjectedCanvasBindings(tx: Tx, ids: readonly string[]) {
  if (!ids.length) return true;
  const held = await tx
    .select({ id: documentBindings.id })
    .from(documentBindings)
    .where(inArray(documentBindings.id, ids))
    .orderBy(asc(documentBindings.id))
    .for("update", { skipLocked: true });
  return held.length === ids.length;
}
