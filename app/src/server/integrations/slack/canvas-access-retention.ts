import { asc, eq, inArray, sql } from "drizzle-orm";
import {
  integrationActionReceipts,
  integrationActionReceiptSteps,
  integrationEntities,
} from "@/server/db/schema";
import {
  readCanvasAccessOpsByReceiptIds,
  readPhysicalCanvasAccessOps,
} from "@/server/integrations/provider-sync-storage";
import type { Tx } from "@/server/task-state/tx";
import {
  accessOperationGrant,
  accessOperationIdentity,
  canvasPhysicalKey,
  effectiveCanvasPhysicalAccess,
} from "./canvas-access-effects";
import {
  canvasPhysicalTargetOf,
  lockProjectedCanvasBindings,
  readCanvasPhysicalOwners,
  readProjectedCanvasGrants,
  replaceCanvasPhysicalGrants,
} from "./canvas-access-projection";

/** Expiry takes the physical prefix before locking any receipt or step. */
export async function lockCanvasAccessRetentionOwners(tx: Tx, receiptId: string): Promise<boolean> {
  const [receipt] = await tx
    .select()
    .from(integrationActionReceipts)
    .where(eq(integrationActionReceipts.id, receiptId));
  if (!receipt?.accessKey || !receipt.documentBindingId) return false;
  const target = canvasPhysicalTargetOf(receipt);
  const owners = await readCanvasPhysicalOwners(tx, target);
  if (owners.entityIds.length) {
    const held = await tx
      .select({ id: integrationEntities.id })
      .from(integrationEntities)
      .where(inArray(integrationEntities.id, owners.entityIds))
      .orderBy(asc(integrationEntities.id))
      .for("update", { skipLocked: true });
    if (held.length !== owners.entityIds.length) return false;
  }
  if (!(await lockProjectedCanvasBindings(tx, owners.bindingIds))) return false;
  const current = await readCanvasPhysicalOwners(tx, target);
  return (
    current.bindingIds.includes(receipt.documentBindingId) &&
    current.bindingIds.every((id) => owners.bindingIds.includes(id)) &&
    current.entityIds.every((id) => owners.entityIds.includes(id))
  );
}

/** Preserve current access, not past sends. The caller holds the prefix and the victim steps. */
export async function foldExpiringCanvasGrantReceipts(
  tx: Tx,
  receiptIds: readonly string[],
): Promise<boolean> {
  for (const op of await readCanvasAccessOpsByReceiptIds(tx, receiptIds)) {
    const identity = accessOperationIdentity(op);
    if (!identity) return false;
    const peers = await readPhysicalCanvasAccessOps(tx, op.receipt);
    // A live physical send can still depend on the immutable opposite receipt
    // digest. Check the DB clock, including provider high-water after the worker
    // claim expires. Unsent READY operations can revalidate/reallocate.
    const activeIds = peers.flatMap((peer) =>
      peer.step && (peer.status === "dispatch_unknown" || peer.receipt.id === op.receipt.id)
        ? [peer.step.id]
        : [],
    );
    if (activeIds.length) {
      const held = await tx
        .select({ id: integrationActionReceiptSteps.id })
        .from(integrationActionReceiptSteps)
        .where(inArray(integrationActionReceiptSteps.id, activeIds))
        .orderBy(asc(integrationActionReceiptSteps.id))
        .for("update", { skipLocked: true });
      if (held.length !== activeIds.length) return false;
      const [active] = await tx
        .select({ id: integrationActionReceiptSteps.id })
        .from(integrationActionReceiptSteps)
        .where(sql`
          ${inArray(integrationActionReceiptSteps.id, activeIds)}
          AND (${integrationActionReceiptSteps.dispatchClaimExpiresAt} > clock_timestamp()
          OR ${integrationActionReceiptSteps.providerDispatchLeaseUntil} > clock_timestamp())
        `)
        .limit(1);
      if (active) return false;
    }
    if (
      op.status === "ready" ||
      op.status === "superseded" ||
      (op.status === "confirmed" && op.receipt.accessProjected)
    )
      continue;

    const { bindingIds } = await readCanvasPhysicalOwners(tx, canvasPhysicalTargetOf(op.receipt));
    const key = canvasPhysicalKey(identity);
    const projected = (await readProjectedCanvasGrants(tx, bindingIds)).flatMap((row) =>
      (row.accessGrants ?? [])
        .filter((grant) => canvasPhysicalKey(grant) === key)
        .map((grant) => ({ ...grant, bindingId: row.bindingId, projectId: row.projectId })),
    );
    const confirmed = peers.filter((peer) => peer.status === "confirmed");
    // An expiring predecessor can still be the confirmed fallback of a later
    // definitely-unsent dispatch. Never fold that dispatch's speculative entry
    // over the predecessor; the live receipt already masks disclosure.
    const settled = effectiveCanvasPhysicalAccess(
      confirmed,
      projected.filter((grant) => !grant.pendingReceiptId),
    )[0];
    const replacement = (settled?.grants ?? []).map((grant) =>
      settled?.unresolved ? { ...grant, state: "unknown" as const } : grant,
    );
    if (op.status === "dispatch_unknown") {
      const unknown = accessOperationGrant(op, "unknown");
      if (!unknown) return false;
      // An uncertain revoke can invalidate a previously confirmed grant too.
      // Keep one exact owner for each affected grant, but authorize none.
      for (const grant of replacement) grant.state = "unknown";
      const sameOwner = replacement.findIndex(
        (grant) => grant.bindingId === unknown.bindingId && grant.generation === unknown.generation,
      );
      if (sameOwner < 0) replacement.push(unknown);
      else replacement[sameOwner] = unknown;
    }
    for (const tentative of projected) {
      if (
        tentative.pendingReceiptId &&
        tentative.pendingReceiptId !== op.receipt.id &&
        !replacement.some(
          (grant) =>
            grant.bindingId === tentative.bindingId && grant.generation === tentative.generation,
        )
      )
        replacement.push(tentative);
    }
    if (
      !(await replaceCanvasPhysicalGrants(
        tx,
        identity,
        bindingIds,
        replacement,
        confirmed.filter((peer) => !peer.receipt.accessProjected).map((peer) => peer.receipt.id),
      ))
    )
      return false;
  }
  return true;
}
