import { createHash } from "node:crypto";
import { isJsonObject } from "@/lib/json-value";
import type { SlackCanvasAccessGrant } from "@/server/db/schema";
import type {
  AccessEffectWitness,
  AccessPrincipal,
  SystemOp,
} from "@/server/integrations/provider-sync-storage";

export interface CanvasAccessOwner {
  bindingId: string;
  projectId: string;
}

export type CanvasProjectedGrant = SlackCanvasAccessGrant & CanvasAccessOwner;

type CanvasPhysicalIdentity = Pick<
  SlackCanvasAccessGrant,
  "accountId" | "accountIntegrationId" | "providerScopeId" | "target" | "kind" | "id"
>;

export const canvasPhysicalKey = (identity: CanvasPhysicalIdentity) =>
  JSON.stringify([
    identity.accountId,
    identity.accountIntegrationId,
    identity.providerScopeId,
    identity.target,
    identity.kind,
    identity.id,
  ]);

export function accessOperationIdentity(op: SystemOp): CanvasPhysicalIdentity | null {
  const r = op.receipt;
  if (!r.accessKey || !r.principalKind || !r.principalId) return null;
  return {
    accountId: r.accountId,
    accountIntegrationId: r.accountIntegrationId,
    providerScopeId: r.providerScopeId,
    target: canvasOperationPhysicalTarget(op),
    kind: r.principalKind,
    id: r.principalId,
  };
}

export function accessOperationGrant(
  op: SystemOp,
  state: SlackCanvasAccessGrant["state"],
): CanvasProjectedGrant | null {
  const identity = accessOperationIdentity(op);
  const r = op.receipt;
  if (!identity || !r.documentBindingId || r.accessGeneration === null) return null;
  return {
    ...identity,
    state,
    bindingId: r.documentBindingId,
    projectId: r.projectId,
    generation: r.accessGeneration,
  };
}

export interface CanvasPhysicalAccess {
  accountId: string;
  accountIntegrationId: string | null;
  providerScopeId: string | null;
  target: string;
  principal: AccessPrincipal;
  confirmed: boolean;
  revoked: boolean;
  unresolved: boolean;
  outstanding: boolean;
  settledRevokeReceiptIds: string[];
  operations: SystemOp[];
  grants: CanvasProjectedGrant[];
}

/** Fixed-size immutable coverage; wall clocks and cross-owner ordinals prove nothing. */
interface PhysicalAccessOperation {
  receipt: Pick<
    SystemOp["receipt"],
    | "accountId"
    | "accountIntegrationId"
    | "providerScopeId"
    | "target"
    | "principalKind"
    | "principalId"
    | "accessIntent"
  > &
    Partial<Pick<SystemOp["receipt"], "targetKind" | "preparedPayload">>;
}

/** A detached/orphan receipt can freeze its physical Canvas in the provider payload. */
export function canvasOperationPhysicalTarget(
  op: Pick<PhysicalAccessOperation, "receipt">,
): string {
  const r = op.receipt;
  const payload = r.preparedPayload;
  return r.targetKind === "binding" &&
    payload &&
    isJsonObject(payload) &&
    typeof payload.canvas_id === "string" &&
    payload.canvas_id.length > 0
    ? payload.canvas_id
    : r.target;
}

export function canvasAccessOppositeWitness(
  op: PhysicalAccessOperation,
  operations: readonly SystemOp[],
): AccessEffectWitness {
  const intent = op.receipt.accessIntent === "grant" ? "revoke" : "grant";
  const receiptIds = operations
    .filter(
      (other) =>
        sameCanvasPhysicalPrincipal(op, other) &&
        other.status === "confirmed" &&
        other.receipt.accessIntent === intent,
    )
    .map((other) => other.receipt.id)
    .sort();
  return {
    version: 1,
    intent,
    digest: createHash("sha256")
      .update(JSON.stringify({ version: 1, intent, receiptIds }))
      .digest("hex"),
  };
}

export function canvasAccessWitnessMatches(op: SystemOp, operations: readonly SystemOp[]): boolean {
  const intent = op.step?.logicalIntent;
  if (!intent || !isJsonObject(intent) || intent.action !== op.receipt.accessIntent) return false;
  const witness = intent.settledOppositeEffect;
  if (!witness || !isJsonObject(witness)) return false;
  const expected = canvasAccessOppositeWitness(op, operations);
  return (
    witness.version === expected.version &&
    witness.intent === expected.intent &&
    witness.digest === expected.digest
  );
}

/** Same physical principal across all receipt owners and generations. */
export function sameCanvasPhysicalPrincipal(
  a: PhysicalAccessOperation,
  b: PhysicalAccessOperation,
): boolean {
  const left = a.receipt;
  const right = b.receipt;
  return (
    left.accountId === right.accountId &&
    left.accountIntegrationId === right.accountIntegrationId &&
    left.providerScopeId === right.providerScopeId &&
    canvasOperationPhysicalTarget(a) === canvasOperationPhysicalTarget(b) &&
    left.principalKind === right.principalKind &&
    left.principalId === right.principalId
  );
}

/**
 * Physical access evidence is independent of binding generation. A grant carries
 * without reassertion until a revoke conflicts; then it must witness every revoke.
 * Unknown effects cannot authorize content disclosure or a link-bearing notice.
 */
export function effectiveCanvasPhysicalAccess(
  operations: readonly SystemOp[],
  projection: readonly CanvasProjectedGrant[] = [],
): CanvasPhysicalAccess[] {
  const groups = new Map<
    string,
    { identity: CanvasPhysicalIdentity; ops: SystemOp[]; projected: CanvasProjectedGrant[] }
  >();
  const groupFor = (identity: CanvasPhysicalIdentity) => {
    const key = canvasPhysicalKey(identity);
    let group = groups.get(key);
    if (!group) {
      group = { identity, ops: [], projected: [] };
      groups.set(key, group);
    }
    return group;
  };
  for (const op of operations) {
    const identity = accessOperationIdentity(op);
    if (identity && op.status !== "superseded") groupFor(identity).ops.push(op);
  }
  for (const grant of projection) {
    const { accountId, accountIntegrationId, providerScopeId, target, kind, id } = grant;
    groupFor({ accountId, accountIntegrationId, providerScopeId, target, kind, id }).projected.push(
      grant,
    );
  }
  return [...groups.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, { identity, ops, projected }]) => {
      const confirmed = ops.filter((op) => op.status === "confirmed");
      const pending = ops.filter(
        (op) =>
          op.status === "dispatch_unknown" ||
          (op.status === "ready" && op.receipt.accessIntent === "revoke"),
      );
      const revokes = confirmed.filter((op) => op.receipt.accessIntent === "revoke");
      const grants = confirmed.filter((op) => op.receipt.accessIntent === "grant");
      // Folded receipts still participate in the immutable dispatch witness, but
      // never establish access by themselves (a newer revoke may have removed it).
      const legacyGrants = grants.filter((op) => !op.receipt.accessProjected);
      const legacyRevokes = revokes.filter((op) => !op.receipt.accessProjected);
      const provenGrant = legacyGrants.some(
        (op) => legacyRevokes.length === 0 || canvasAccessWitnessMatches(op, ops),
      );
      const provenRevoke = legacyRevokes.some(
        (op) =>
          (legacyGrants.length === 0 && projected.length === 0) ||
          (grants.length > 0 && canvasAccessWitnessMatches(op, ops)),
      );
      const conflicting = provenGrant && provenRevoke;
      const revoked = pending.length === 0 && provenRevoke && !conflicting;
      const ambiguous =
        !provenGrant &&
        !provenRevoke &&
        legacyRevokes.length > 0 &&
        (legacyGrants.length > 0 || projected.length > 0);
      const outstanding = new Map<string, CanvasProjectedGrant>();
      const add = (grant: CanvasProjectedGrant | null) => {
        if (!grant) return;
        const key = JSON.stringify([grant.bindingId, grant.generation]);
        const prior = outstanding.get(key);
        if (!prior || grant.state === "unknown") outstanding.set(key, grant);
      };
      if (!revoked) {
        for (const grant of projected) add(grant);
        for (const op of legacyGrants) add(accessOperationGrant(op, "confirmed"));
        for (const op of pending) add(accessOperationGrant(op, "unknown"));
      }
      const unknown = [...outstanding.values()].some((grant) => grant.state === "unknown");
      const unresolved = unknown || ambiguous || conflicting;
      return {
        accountId: identity.accountId,
        accountIntegrationId: identity.accountIntegrationId,
        providerScopeId: identity.providerScopeId,
        target: identity.target,
        principal: { kind: identity.kind, id: identity.id },
        confirmed: !revoked && !unresolved && (provenGrant || projected.length > 0),
        revoked: revoked || (!unresolved && outstanding.size === 0 && revokes.length > 0),
        unresolved,
        outstanding: outstanding.size > 0,
        settledRevokeReceiptIds: revokes.map((op) => op.receipt.id).sort(),
        operations: ops,
        grants: [...outstanding.values()],
      };
    });
}
