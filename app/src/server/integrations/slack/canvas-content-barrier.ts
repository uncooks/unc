import { lockNormalWorkProjects } from "@/server/db/normal-work-authority";
import {
  assertProviderDispatchLease,
  type ProviderDispatchLease,
} from "@/server/db/provider-dispatch-lease";
import { McpToolError } from "@/server/engine/mcp-tool-error";
import { inArray } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { documentBindings } from "@/server/db/schema";
import {
  joinSystemOp,
  supersedeSystemOp,
  wakeBindingWork,
  type SystemOp,
} from "@/server/integrations/provider-sync-storage";
import type { Tx } from "@/server/task-state/tx";
import {
  withCanvasAccessState,
  type CanvasAccessLockOptions,
  type CanvasEntitlementBinding,
  type readCanvasAccessState,
} from "./canvas-access-entitlements";
import { appendCanvasAccessDemand } from "./canvas-lifecycle";

type CanvasAccessState = Awaited<ReturnType<typeof readCanvasAccessState>>;
interface CleanupOwner {
  projectId: string;
  bindingId: string;
}

interface CanvasContentDispatchOptions extends Omit<CanvasAccessLockOptions, "transaction"> {
  /** Revalidated against the journal under the canonical locks, never a caller skip flag. */
  providerDispatchLease?: ProviderDispatchLease;
}

const CLEANUP_PENDING_BRAND = Symbol.for("unc.CanvasAccessCleanupPending");

/** The original command remains retryable; no new content receipt is dispatched. */
export class CanvasAccessCleanupPending extends McpToolError {
  readonly [CLEANUP_PENDING_BRAND] = true;
  readonly code = "canvas_access_cleanup_pending";
  readonly retryable = true;

  constructor() {
    super("Canvas access cleanup is pending; retry the same command after cleanup settles.");
    this.name = "CanvasAccessCleanupPending";
  }
}

/** Preserve the typed retry across separately bundled provider entry points. */
// eslint-disable-next-line @typescript-eslint/no-restricted-types -- caught provider errors are untrusted until this branded guard narrows them.
export function isCanvasAccessCleanupPending(error: unknown): error is CanvasAccessCleanupPending {
  return (
    error instanceof CanvasAccessCleanupPending ||
    (error instanceof Error &&
      (error as Error & { [CLEANUP_PENDING_BRAND]?: boolean })[CLEANUP_PENDING_BRAND] === true)
  );
}

/** Called only under the canonical access prefix; performs no provider I/O. */
async function checkContentDispatch(
  tx: Tx,
  binding: CanvasEntitlementBinding,
  canvasId: string | null,
  state: CanvasAccessState,
  options: CanvasContentDispatchOptions,
): Promise<{ blocked: boolean; owners: CleanupOwner[] }> {
  const desired = new Set(
    state.entitlements.desired.map((principal) => JSON.stringify([principal.kind, principal.id])),
  );
  const undesired = (op: SystemOp) =>
    canvasId === null ||
    !desired.has(JSON.stringify([op.receipt.principalKind, op.receipt.principalId]));
  const outstanding = state.inventory.outstanding.filter(
    (principal) =>
      canvasId === null || !desired.has(JSON.stringify([principal.kind, principal.id])),
  );
  const ready = state.inventory.readyGrants.filter(undesired);
  const pending: SystemOp[] = [];
  for (const op of ready) {
    // Never claim a sibling binding's receipt using this worker's lease.
    if (options.workFence && op.receipt.documentBindingId === binding.id) {
      const current = await joinSystemOp(tx, options.workFence, op);
      if (
        current.status === "superseded" ||
        (current.status === "confirmed" && current.receipt.accessIntent === "revoke")
      )
        continue;
      if (current.status === "ready" && (await supersedeSystemOp(tx, options.workFence, current)))
        continue;
      pending.push(current);
    } else pending.push(op);
  }
  let freshCreate: SystemOp | undefined;
  const lease = options.providerDispatchLease;
  if (canvasId === null && lease?.owner.kind === "action_step") {
    const admission = await assertProviderDispatchLease(tx, lease, {
      accountId: binding.accountId,
      projectId: binding.projectId,
    });
    const owner = lease.owner;
    if (admission.freshActionStep)
      freshCreate = state.inventory.contentOperations.find(
        (op) =>
          op.status === "dispatch_unknown" &&
          op.receipt.id === owner.receiptId &&
          op.step?.id === owner.id &&
          op.step.dispatchToken === owner.dispatchToken &&
          op.step.providerTargetId === null &&
          op.receipt.operation === "create" &&
          op.receipt.providerOperation === "canvases.create" &&
          op.receipt.documentBindingId === binding.id &&
          op.receipt.accountId === binding.accountId &&
          op.receipt.projectId === binding.projectId &&
          op.receipt.accountIntegrationId === binding.accountIntegrationId &&
          op.receipt.projectIntegrationId === binding.projectIntegrationId &&
          op.receipt.providerScopeId === binding.providerScopeId &&
          op.receipt.targetKind === "binding" &&
          op.receipt.target === binding.id &&
          op.receipt.integrationEntityId === null &&
          op.receipt.confirmedProviderIdentity === null,
      );
  }
  // Only this currently owned READY admission can cross its own uncertainty fence.
  const ambiguousCreates =
    canvasId === null
      ? state.inventory.contentOperations.filter(
          (op) =>
            op.receipt.operation === "create" &&
            op.status === "dispatch_unknown" &&
            op !== freshCreate,
        )
      : [];
  pending.push(...ambiguousCreates);
  const targets = canvasId === null ? state.inventory.physicalTargets : [];
  const blocked = outstanding.length > 0 || pending.length > 0 || targets.length > 0;
  if (!blocked) return { blocked: false, owners: [] };

  const owners = [
    ...new Map(
      [
        { projectId: binding.projectId, bindingId: binding.id },
        ...pending.flatMap((op) =>
          op.receipt.documentBindingId
            ? [{ projectId: op.receipt.projectId, bindingId: op.receipt.documentBindingId }]
            : [],
        ),
        ...outstanding.map(({ projectId, bindingId }) => ({ projectId, bindingId })),
        ...targets.map((target) => ({ projectId: target.projectId, bindingId: target.bindingId })),
      ].map((owner) => [JSON.stringify([owner.projectId, owner.bindingId]), owner]),
    ).values(),
  ];
  const rows = await tx
    .select({ documentId: documentBindings.documentId, projectId: documentBindings.projectId })
    .from(documentBindings)
    .where(
      inArray(
        documentBindings.id,
        owners.map((owner) => owner.bindingId),
      ),
    );
  await appendCanvasAccessDemand(tx, [
    ...(binding.documentId
      ? [{ documentId: binding.documentId, projectId: binding.projectId }]
      : []),
    ...rows.flatMap((row) =>
      row.documentId ? [{ documentId: row.documentId, projectId: row.projectId }] : [],
    ),
  ]);
  return { blocked: true, owners };
}

/**
 * Commit restrictive demand before reporting a retry. The callback only transitions
 * the existing content receipt; the caller performs remote I/O after this returns.
 */
export async function withCanvasContentDispatch<T>(
  db: AppDb,
  binding: CanvasEntitlementBinding,
  canvasId: string | null,
  dispatch: (tx: Tx, state: CanvasAccessState) => Promise<T>,
  options: CanvasContentDispatchOptions = {},
): Promise<T> {
  const result = await withCanvasAccessState(
    db,
    binding,
    canvasId,
    async (tx, state) => {
      await lockNormalWorkProjects(tx, [
        binding.projectId,
        ...state.entitlements.authorities.map((authority) => authority.installation.projectId),
      ]);
      const barrier = await checkContentDispatch(tx, binding, canvasId, state, options);
      if (barrier.blocked) return { blocked: true as const, owners: barrier.owners };
      return { blocked: false as const, value: await dispatch(tx, state) };
    },
    options,
  );
  if (!result.blocked) return result.value;

  // Work metadata is touched after the authority transaction commits: no late
  // sibling work-row lock can invert its original worker's authority prefix.
  for (const owner of result.owners) {
    try {
      await wakeBindingWork(db, {
        projectId: owner.projectId,
        bindingIds: [owner.bindingId],
        workKind: "cleanup",
      });
      await wakeBindingWork(db, {
        projectId: owner.projectId,
        bindingIds: [owner.bindingId],
        workKind: "reconcile",
      });
    } catch {
      // Exact demand is committed; metadata wake failure must not retire the content receipt.
      console.warn("[slack-canvas] cleanup demand committed; work wake pending", owner);
    }
  }
  throw new CanvasAccessCleanupPending();
}
