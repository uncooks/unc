import { and, eq, inArray, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import {
  assertNormalProviderDispatch,
  assertProviderDispatchLease,
  beginProviderDispatchLease,
  providerDispatchSignal,
  ProviderDispatchLeaseExpired,
  SLACK_PROVIDER_CALL_MAX_MS,
  type ProviderDispatchLease,
  type ProviderDispatchOwner,
} from "@/server/db/provider-dispatch-lease";
import { leaseProviderActionStepRecovery } from "../provider-entities";
import type { BindingWorkFence } from "../provider-sync-storage";
import {
  accountIntegrations,
  accountIntegrationProjects,
  documentBindings,
  integrationActionReceipts,
  integrationActionReceiptSteps,
  projectIntegrations,
} from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import {
  canvasOperationPhysicalTarget,
  canvasAccessWitnessMatches,
  sameCanvasPhysicalPrincipal,
  withCanvasAccessState,
  type CanvasEntitlementBinding,
  type readCanvasAccessState,
} from "./canvas-access-entitlements";
import { withCanvasContentDispatch } from "./canvas-content-barrier";
import type { SlackAttemptOptions } from "./client";
import { loadSlackAccountIntegration } from "./provider-storage";
import { SLACK_AUTHORITY } from "./routing-types";

/** Neutral original-credential prefix: exact cleanup may outlive normal admission. */
export function canvasDispatchCredentialFence(binding: CanvasEntitlementBinding) {
  return {
    identity: {
      authorityKind: SLACK_AUTHORITY,
      lockOwner: binding.accountIntegrationId ?? "",
      projectId: binding.projectId,
    },
    async acquire(tx: Tx) {
      if (binding.accountIntegrationId)
        await tx
          .select({ id: accountIntegrations.id })
          .from(accountIntegrations)
          .where(eq(accountIntegrations.id, binding.accountIntegrationId))
          .for("share");
      if (binding.projectIntegrationId)
        await tx
          .select({ id: projectIntegrations.id })
          .from(projectIntegrations)
          .where(eq(projectIntegrations.id, binding.projectIntegrationId))
          .for("share");
    },
  };
}

async function assertCanvasOwner(
  tx: Tx,
  binding: CanvasEntitlementBinding,
  canvasId: string | null,
  owner: ProviderDispatchOwner,
) {
  if (owner.kind === "canvas_pull" && owner.id === binding.id) return null;
  if (owner.kind === "canvas_work" && owner.bindingId === binding.id) return null;
  if (owner.kind !== "action_step") throw new ProviderDispatchLeaseExpired();
  const [receipt] = await tx
    .select()
    .from(integrationActionReceipts)
    .where(
      and(
        eq(integrationActionReceipts.id, owner.receiptId),
        eq(integrationActionReceipts.documentBindingId, binding.id),
        eq(integrationActionReceipts.accountId, binding.accountId),
        eq(integrationActionReceipts.projectId, binding.projectId),
      ),
    );
  if (
    !receipt ||
    receipt.accountIntegrationId !== binding.accountIntegrationId ||
    receipt.providerScopeId !== binding.providerScopeId ||
    (canvasId !== null && canvasOperationPhysicalTarget({ receipt }) !== canvasId)
  )
    throw new ProviderDispatchLeaseExpired();
  return receipt;
}

/** Exact non-secret credential selected for one read client. */
export interface CanvasReadCredential {
  readonly accountIntegrationId: string;
  readonly projectIntegrationId: string;
  readonly lifecycleRevision: number;
  readonly accessRevision: number;
  readonly bindingRevision: number;
}
type CanvasDispatchLease = ProviderDispatchLease & {
  readonly canvasReadCredential?: CanvasReadCredential;
};

/** Read under the retained credential/project prefix; no earlier lock is acquired here. */
async function assertNormalCanvasCredential(
  tx: Tx,
  binding: CanvasEntitlementBinding,
  receipt: typeof integrationActionReceipts.$inferSelect | null,
  readCredential?: CanvasReadCredential,
) {
  const integration = binding.accountIntegrationId
    ? await loadSlackAccountIntegration(tx, binding.accountIntegrationId)
    : null;
  const [projectBinding] = binding.projectIntegrationId
    ? await tx
        .select()
        .from(projectIntegrations)
        .where(eq(projectIntegrations.id, binding.projectIntegrationId))
    : [];
  const [current] = await tx
    .select()
    .from(documentBindings)
    .where(eq(documentBindings.id, binding.id));
  if (
    (!receipt &&
      (!readCredential ||
        readCredential.accountIntegrationId !== binding.accountIntegrationId ||
        readCredential.projectIntegrationId !== binding.projectIntegrationId)) ||
    integration?.accountId !== binding.accountId ||
    integration.disabledAt !== null ||
    integration.healthCheckedAt === null ||
    integration.healthError !== null ||
    projectBinding?.disabledAt !== null ||
    projectBinding.accountId !== binding.accountId ||
    projectBinding.accountIntegrationId !== integration.id ||
    projectBinding.projectId !== binding.projectId ||
    current?.accountIntegrationId !== binding.accountIntegrationId ||
    current.projectIntegrationId !== binding.projectIntegrationId ||
    integration.lifecycleRevision !==
      (receipt?.lifecycleRevision ??
        readCredential?.lifecycleRevision ??
        current.lifecycleRevision) ||
    (receipt
      ? receipt.accessRevision !== null && integration.accessRevision !== receipt.accessRevision
      : integration.accessRevision !== readCredential?.accessRevision) ||
    projectBinding.bindingRevision !==
      (receipt?.projectBindingRevision ??
        readCredential?.bindingRevision ??
        current.projectBindingRevision)
  )
    throw new ProviderDispatchLeaseExpired();
  if (integration.accessMode === "selected_projects") {
    const [grant] = await tx
      .select({ projectId: accountIntegrationProjects.projectId })
      .from(accountIntegrationProjects)
      .where(
        and(
          eq(accountIntegrationProjects.accountIntegrationId, integration.id),
          eq(accountIntegrationProjects.accountId, binding.accountId),
          eq(accountIntegrationProjects.projectId, binding.projectId),
        ),
      );
    if (!grant) throw new ProviderDispatchLeaseExpired();
  }
}

/** Commit a read/work attempt on its existing durable owner before any provider call. */
export async function beginCanvasProviderDispatch(
  db: AppDb,
  binding: CanvasEntitlementBinding,
  canvasId: string | null,
  owner: ProviderDispatchOwner,
  readCredential?: CanvasReadCredential,
): Promise<CanvasDispatchLease> {
  const frozenReadCredential = readCredential ? Object.freeze({ ...readCredential }) : undefined;
  return withCanvasAccessState(
    db,
    binding,
    canvasId,
    async (tx, state) => {
      await assertCanvasOwner(tx, binding, canvasId, owner);
      if (owner.kind === "action_step")
        return leaseProviderActionStepRecovery(tx, {
          projectId: binding.projectId,
          receiptId: owner.receiptId,
          stepId: owner.id,
          dispatchToken: owner.dispatchToken,
          maxCallMs: SLACK_PROVIDER_CALL_MAX_MS,
        });
      await assertNormalCanvasCredential(tx, binding, null, frozenReadCredential);
      // These exact projects already hold SHARE in the canonical prefix, before task/entity owners.
      for (const projectId of [
        ...new Set([
          binding.projectId,
          ...state.inventory.bindings.map((peer) => peer.projectId),
          ...state.entitlements.authorities.map((authority) => authority.installation.projectId),
        ]),
      ].sort())
        await assertNormalProviderDispatch(tx, binding.accountId, projectId);
      return {
        ...(await beginProviderDispatchLease(tx, owner, SLACK_PROVIDER_CALL_MAX_MS)),
        canvasReadCredential: frozenReadCredential,
      };
    },
    { additionalAuthorityFences: [canvasDispatchCredentialFence(binding)] },
  );
}

/** Additional conversion checks run read-only under the complete physical dispatch prefix. */
export interface CanvasProviderAttemptGuard {
  workFence: BindingWorkFence;
  additionalTaskIds: readonly string[];
  additionalProjectIds: readonly string[];
  assert(tx: Tx, state: Awaited<ReturnType<typeof readCanvasAccessState>>): Promise<void>;
}

/** Exact committed journal proof and DB-clock budget at each synchronous HTTP initiation. */
export async function canvasProviderAttempt(
  db: AppDb,
  binding: CanvasEntitlementBinding,
  canvasId: string | null,
  lease: CanvasDispatchLease,
  guard?: CanvasProviderAttemptGuard,
): Promise<SlackAttemptOptions> {
  const signal = await providerDispatchSignal(db, lease);
  const [step] =
    lease.owner.kind === "action_step"
      ? await db
          .select({
            normalContent: sql<boolean>`${lease.startedAt}::timestamptz
              <= ${integrationActionReceiptSteps.dispatchedAt}`,
            operation: integrationActionReceipts.providerOperation,
            taskId: integrationActionReceipts.taskId,
            actingTaskProjectId: integrationActionReceipts.actingTaskProjectId,
          })
          .from(integrationActionReceiptSteps)
          .innerJoin(
            integrationActionReceipts,
            eq(integrationActionReceipts.id, integrationActionReceiptSteps.receiptId),
          )
          .where(eq(integrationActionReceiptSteps.id, lease.owner.id))
      : [];
  const normalContent =
    step?.normalContent &&
    ["document_write", "canvases.create", "canvases.edit"].includes(step.operation);
  // A historical create must reconcile its unknown outcome, never fall back to a blind send.
  const withAuthority: typeof withCanvasContentDispatch =
    normalContent || step?.operation === "canvases.create"
      ? withCanvasContentDispatch
      : withCanvasAccessState;
  return {
    signal,
    async dispatch<T>(send: () => Promise<T>): Promise<T> {
      const started: { response?: Promise<T> } = {};
      await withAuthority(
        db,
        binding,
        canvasId,
        async (tx, state) => {
          const receipt = await assertCanvasOwner(tx, binding, canvasId, lease.owner);
          const admission = await assertProviderDispatchLease(tx, lease, {
            accountId: binding.accountId,
            projectId: binding.projectId,
          });
          if (receipt?.providerOperation === "canvases.create" && !admission.freshActionStep)
            throw new ProviderDispatchLeaseExpired();
          if (receipt?.accessKey) {
            const operation = state.inventory.operations.find((op) => op.receipt.id === receipt.id);
            if (!operation) throw new ProviderDispatchLeaseExpired();
            const unknown = state.inventory.operations
              .filter(
                (op) =>
                  op.status === "dispatch_unknown" && sameCanvasPhysicalPrincipal(operation, op),
              )
              .sort((a, b) => a.receipt.id.localeCompare(b.receipt.id));
            const otherIds = unknown.flatMap((op) =>
              op.receipt.id !== receipt.id && op.step ? [op.step.id] : [],
            );
            const [active] = otherIds.length
              ? await tx
                  .select({ id: integrationActionReceiptSteps.id })
                  .from(integrationActionReceiptSteps)
                  .where(
                    and(
                      inArray(integrationActionReceiptSteps.id, otherIds),
                      eq(integrationActionReceiptSteps.state, "dispatch_unknown"),
                      sql`${integrationActionReceiptSteps.dispatchClaimExpiresAt} > clock_timestamp()`,
                    ),
                  )
                  .limit(1)
              : [];
            if (unknown[0]?.receipt.id !== receipt.id || active)
              throw new ProviderDispatchLeaseExpired();
            if (!admission.original && receipt.accessIntent === "grant") {
              const desired = (kind: string | null, id: string | null) =>
                state.entitlements.desired.some((p) => p.kind === kind && p.id === id);
              if (
                !desired(receipt.principalKind, receipt.principalId) ||
                !canvasAccessWitnessMatches(operation, state.inventory.operations) ||
                state.inventory.outstanding.some((op) => !desired(op.kind, op.id)) ||
                state.inventory.readyGrants.some(
                  (op) => !desired(op.receipt.principalKind, op.receipt.principalId),
                )
              )
                throw new ProviderDispatchLeaseExpired();
            }
          }
          if (!admission.original) {
            await assertNormalCanvasCredential(tx, binding, receipt, lease.canvasReadCredential);
            for (const projectId of [
              ...new Set([
                binding.projectId,
                ...(receipt?.actingTaskProjectId ? [receipt.actingTaskProjectId] : []),
                ...state.inventory.bindings.map((peer) => peer.projectId),
                ...state.entitlements.authorities.map(
                  (authority) => authority.installation.projectId,
                ),
              ]),
            ].sort())
              await assertNormalProviderDispatch(tx, binding.accountId, projectId);
          }
          if (guard) await guard.assert(tx, state);
          signal.throwIfAborted();
          started.response = send();
          // Commit failures do not erase the earlier committed lease or leave an unhandled rejection.
          started.response.catch(() => undefined);
        },
        {
          providerDispatchLease: lease,
          ...(guard ? { workFence: guard.workFence } : {}),
          additionalAuthorityFences: [canvasDispatchCredentialFence(binding)],
          additionalTaskIds: [
            ...(step?.taskId ? [step.taskId] : []),
            ...(guard?.additionalTaskIds ?? []),
          ],
          additionalProjectIds: [
            ...(step?.actingTaskProjectId ? [step.actingTaskProjectId] : []),
            ...(guard?.additionalProjectIds ?? []),
          ],
        },
      );
      if (!started.response) throw new ProviderDispatchLeaseExpired();
      return started.response;
    },
  };
}
