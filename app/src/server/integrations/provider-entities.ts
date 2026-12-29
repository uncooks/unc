import {
  beginProviderDispatchLease,
  type ProviderDispatchLease,
} from "@/server/db/provider-dispatch-lease";
import { assertAccountNotDeletingAuthorityHeld } from "@/server/db/account-deletion-authority";
import { and, asc, eq, gt, isNull, lte, or, sql } from "drizzle-orm";
import { createHash } from "node:crypto";
import { ulid } from "ulid";
import type { JsonValue } from "@/lib/json-value";
import { canonicalSha256 } from "@/server/task-state/effective-launch";
import type { AppDb } from "@/server/db/client";
import type { IntegrationTx, ProviderBindingContext } from "./access";
import {
  documentBindings,
  documents,
  integrationActionReceipts,
  integrationActionReceiptSteps,
  integrationEntities,
  providerScopes,
  type IntegrationEntityAvailability,
  type IntegrationProvider,
} from "@/server/db/schema";

export class ProviderEntityError extends Error {
  constructor(
    readonly code:
      | "invalid_provider_value"
      | "entity_scope_mismatch"
      | "document_scope_mismatch"
      | "binding_conflict"
      | "receipt_conflict"
      | "receipt_scope_mismatch",
  ) {
    super(code);
    this.name = "ProviderEntityError";
  }
}

function providerValue(value: string, max: number): string {
  const sanitized = value
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .trim()
    .slice(0, max);
  if (!sanitized) throw new ProviderEntityError("invalid_provider_value");
  return sanitized;
}

function displayName(value: string | null | undefined): string | null {
  if (value == null) return null;
  const sanitized = value
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .trim()
    .slice(0, 200);
  return sanitized || null;
}

export type ProviderScopeSource = Readonly<{
  id: string;
  accountId: string;
  provider: IntegrationProvider;
  displayName?: string | null;
  externalWorkspaceId?: string | null;
  externalWorkspaceName?: string | null;
}>;

/**
 * Provider scope identity of an integration. Slack keys it by workspace id.
 * Other providers, and a Slack integration without a workspace id, key it by
 * account integration id, so a reinstall of such a provider gets a new scope.
 */
export function providerScopeIdentity(integration: ProviderScopeSource): Readonly<{
  id: string;
  externalScopeId: string;
  workspaceId: string | null;
}> {
  const workspaceId = integration.provider === "slack" ? integration.externalWorkspaceId : null;
  const externalScopeId = workspaceId?.length ? workspaceId : integration.id;
  const id = `provider_scope_${createHash("md5")
    .update(`${integration.accountId}:${integration.provider}:${externalScopeId}`)
    .digest("hex")}`;
  return { id, externalScopeId, workspaceId: workspaceId?.length ? workspaceId : null };
}

/** Resolve, creating on first use, the provider scope an integration writes entities into. */
export async function resolveProviderScopeId(
  tx: AppDb | IntegrationTx,
  integration: ProviderScopeSource,
): Promise<string> {
  await assertAccountNotDeletingAuthorityHeld(tx, integration.accountId);
  const { id, externalScopeId, workspaceId } = providerScopeIdentity(integration);
  await tx
    .insert(providerScopes)
    .values({
      id,
      accountId: integration.accountId,
      provider: integration.provider,
      externalScopeId,
      displayName: displayName(
        workspaceId ? integration.externalWorkspaceName : integration.displayName,
      ),
    })
    .onConflictDoNothing();
  const [scope] = await tx
    .select({ id: providerScopes.id })
    .from(providerScopes)
    .where(
      and(
        eq(providerScopes.accountId, integration.accountId),
        eq(providerScopes.provider, integration.provider),
        eq(providerScopes.externalScopeId, externalScopeId),
      ),
    )
    .limit(1);
  if (!scope) throw new ProviderEntityError("entity_scope_mismatch");
  return scope.id;
}

export async function upsertProviderEntity(
  tx: IntegrationTx,
  context: ProviderBindingContext,
  input: Readonly<{
    entityKind: string;
    externalId: string;
    cachedDisplayName?: string | null;
    availability?: Exclude<IntegrationEntityAvailability, "removed">;
  }>,
): Promise<typeof integrationEntities.$inferSelect> {
  const entityKind = providerValue(input.entityKind, 80);
  const externalId = providerValue(input.externalId, 512);
  const availability = input.availability ?? "available";
  const providerScopeId = await resolveProviderScopeId(tx, context.integration);
  const now = new Date();
  const [row] = await tx
    .insert(integrationEntities)
    .values({
      id: ulid(),
      accountId: context.integration.accountId,
      providerScopeId,
      accountIntegrationId: context.integration.id,
      entityKind,
      externalId,
      availability,
      cachedDisplayName: displayName(input.cachedDisplayName),
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: [
        integrationEntities.providerScopeId,
        integrationEntities.entityKind,
        integrationEntities.externalId,
      ],
      set: {
        availability,
        removedAt: null,
        cachedDisplayName: displayName(input.cachedDisplayName),
        updatedAt: now,
      },
    })
    .returning();
  if (!row) throw new ProviderEntityError("entity_scope_mismatch");
  return row;
}

export async function setProviderEntityAvailability(
  tx: IntegrationTx,
  context: ProviderBindingContext,
  input: Readonly<{ entityId: string; availability: IntegrationEntityAvailability }>,
): Promise<typeof integrationEntities.$inferSelect> {
  const now = new Date();
  const [current] = await tx
    .select()
    .from(integrationEntities)
    .where(
      and(
        eq(integrationEntities.id, input.entityId),
        eq(integrationEntities.accountId, context.integration.accountId),
        eq(integrationEntities.providerScopeId, providerScopeIdentity(context.integration).id),
      ),
    )
    .limit(1)
    .for("update");
  if (!current) throw new ProviderEntityError("entity_scope_mismatch");
  const [liveBinding] = await tx
    .select({
      id: documentBindings.id,
      projectId: documentBindings.projectId,
      projectIntegrationId: documentBindings.projectIntegrationId,
    })
    .from(documentBindings)
    .where(
      and(eq(documentBindings.integrationEntityId, current.id), eq(documentBindings.state, "live")),
    )
    .limit(1)
    .for("update");
  if (
    liveBinding &&
    (liveBinding.projectId !== context.project.id ||
      liveBinding.projectIntegrationId !== context.binding.id)
  ) {
    throw new ProviderEntityError("entity_scope_mismatch");
  }
  const [entity] = await tx
    .update(integrationEntities)
    .set({
      availability: input.availability,
      removedAt: input.availability === "removed" ? now : null,
      updatedAt: now,
    })
    .where(eq(integrationEntities.id, current.id))
    .returning();
  if (!entity) throw new ProviderEntityError("entity_scope_mismatch");
  if (input.availability === "removed" && liveBinding) {
    await tx
      .update(documentBindings)
      .set({ state: "removed", removedAt: now, updatedAt: now })
      .where(and(eq(documentBindings.id, liveBinding.id), eq(documentBindings.state, "live")));
  }
  return entity;
}

export async function bindProviderDocument(
  tx: IntegrationTx,
  context: ProviderBindingContext,
  input: Readonly<{
    bindingId: string;
    documentId: string;
    entityId: string;
    creationProvenance: string;
    createdByUserId: string;
  }>,
): Promise<typeof documentBindings.$inferSelect> {
  await assertAccountNotDeletingAuthorityHeld(tx, context.integration.accountId);
  if (context.actorUserId !== input.createdByUserId) {
    throw new ProviderEntityError("document_scope_mismatch");
  }
  // Lock order: entity before document.
  const [entity] = await tx
    .select({ id: integrationEntities.id })
    .from(integrationEntities)
    .where(
      and(
        eq(integrationEntities.id, input.entityId),
        eq(integrationEntities.accountId, context.integration.accountId),
        eq(integrationEntities.providerScopeId, providerScopeIdentity(context.integration).id),
        eq(integrationEntities.availability, "available"),
      ),
    )
    .limit(1)
    .for("share");
  const [document] = await tx
    .select({ id: documents.id })
    .from(documents)
    .where(
      and(
        eq(documents.id, input.documentId),
        eq(documents.projectId, context.project.id),
        eq(documents.state, "live"),
      ),
    )
    .limit(1)
    .for("share");
  if (!document) throw new ProviderEntityError("document_scope_mismatch");
  if (!entity) throw new ProviderEntityError("entity_scope_mismatch");

  const [existing] = await tx
    .select()
    .from(documentBindings)
    .where(eq(documentBindings.id, input.bindingId))
    .limit(1);
  if (existing) {
    if (
      existing.projectId !== context.project.id ||
      existing.projectIntegrationId !== context.binding.id ||
      existing.documentId !== input.documentId ||
      existing.integrationEntityId !== input.entityId ||
      existing.state !== "live"
    ) {
      throw new ProviderEntityError("binding_conflict");
    }
    return existing;
  }
  const [binding] = await tx
    .insert(documentBindings)
    .values({
      id: input.bindingId,
      accountId: context.integration.accountId,
      projectId: context.project.id,
      documentId: input.documentId,
      accountIntegrationId: context.integration.id,
      providerScopeId: await resolveProviderScopeId(tx, context.integration),
      integrationEntityId: input.entityId,
      projectIntegrationId: context.binding.id,
      origin: "imported",
      creationProvenance: providerValue(input.creationProvenance, 120),
      lifecycleRevision: context.integration.lifecycleRevision,
      projectBindingRevision: context.binding.bindingRevision,
      documentBindingRevision: 0,
      bindingRevision: context.binding.bindingRevision,
      createdByUserId: input.createdByUserId,
    })
    .returning();
  if (!binding) throw new ProviderEntityError("binding_conflict");
  return binding;
}

export async function createProviderActionStep(
  tx: IntegrationTx,
  input: Readonly<{
    projectId: string;
    receiptId: string;
    sequence: number;
    logicalRegionKind: string;
    logicalRegionId: string;
    logicalIntent: JsonValue;
    dispatchToken: string;
    dispatchClaimTtlMs: number;
  }>,
): Promise<{
  step: typeof integrationActionReceiptSteps.$inferSelect;
  ownsReady: boolean;
}> {
  const logicalRegionKind = providerValue(input.logicalRegionKind, 40);
  const logicalRegionId = providerValue(input.logicalRegionId, 512);
  const logicalIntentHash = await canonicalSha256(input.logicalIntent);
  const logicalStepKey = await canonicalSha256([
    input.receiptId,
    input.sequence,
    logicalRegionKind,
    logicalRegionId,
    logicalIntentHash,
  ]);
  const [receipt] = await tx
    .select({ id: integrationActionReceipts.id })
    .from(integrationActionReceipts)
    .where(
      and(
        eq(integrationActionReceipts.id, input.receiptId),
        eq(integrationActionReceipts.projectId, input.projectId),
        eq(integrationActionReceipts.state, "ambiguous"),
      ),
    )
    .limit(1)
    .for("update");
  if (!receipt) throw new ProviderEntityError("receipt_scope_mismatch");
  const existing = await tx
    .select()
    .from(integrationActionReceiptSteps)
    .where(eq(integrationActionReceiptSteps.receiptId, receipt.id))
    .orderBy(asc(integrationActionReceiptSteps.sequence))
    .for("update");
  const requested = existing.find((step) => step.sequence === input.sequence);
  if (requested) {
    if (
      requested.logicalRegionKind !== logicalRegionKind ||
      requested.logicalRegionId !== logicalRegionId ||
      requested.logicalIntentHash !== logicalIntentHash ||
      requested.logicalStepKey !== logicalStepKey
    ) {
      throw new ProviderEntityError("receipt_conflict");
    }
    if (requested.state === "ready") {
      const [claimed] = await tx
        .update(integrationActionReceiptSteps)
        .set({
          dispatchToken: input.dispatchToken,
          dispatchClaimExpiresAt: sql`CURRENT_TIMESTAMP + (${input.dispatchClaimTtlMs} * INTERVAL '1 millisecond')`,
        })
        .where(
          and(
            eq(integrationActionReceiptSteps.id, requested.id),
            eq(integrationActionReceiptSteps.state, "ready"),
            or(
              isNull(integrationActionReceiptSteps.dispatchClaimExpiresAt),
              lte(integrationActionReceiptSteps.dispatchClaimExpiresAt, sql`CURRENT_TIMESTAMP`),
            ),
          ),
        )
        .returning();
      if (claimed) return { step: claimed, ownsReady: true };
      return { step: requested, ownsReady: false };
    }
    return { step: requested, ownsReady: false };
  }
  if (
    input.sequence < 1 ||
    existing.some((step) => step.sequence > input.sequence) ||
    existing.length !== input.sequence - 1 ||
    existing.some((step) => step.state !== "confirmed")
  ) {
    throw new ProviderEntityError("receipt_conflict");
  }
  const [step] = await tx
    .insert(integrationActionReceiptSteps)
    .values({
      id: ulid(),
      projectId: input.projectId,
      receiptId: receipt.id,
      sequence: input.sequence,
      logicalRegionKind,
      logicalRegionId,
      logicalIntentHash,
      logicalIntent: input.logicalIntent,
      logicalStepKey,
      dispatchToken: input.dispatchToken,
      dispatchClaimExpiresAt: sql`CURRENT_TIMESTAMP + (${input.dispatchClaimTtlMs} * INTERVAL '1 millisecond')`,
    })
    .returning();
  if (!step) throw new ProviderEntityError("receipt_conflict");
  return { step, ownsReady: true };
}

/** Commit the uncertainty fence before the caller crosses the provider boundary. */
export async function dispatchProviderActionStep(
  tx: IntegrationTx,
  input: Readonly<{
    projectId: string;
    receiptId: string;
    stepId: string;
    providerTargetId: string | null;
    providerPayload: JsonValue;
    dispatchToken: string;
    /** The observation the step was planned against, when the caller fenced on one. */
    plannedObservationId?: string;
    /** Adoption requires root account/project authority; commit before using the descriptor. */
    maxCallMs?: number;
  }>,
): Promise<{
  step: typeof integrationActionReceiptSteps.$inferSelect;
  ownsDispatch: boolean;
  dispatchLease?: ProviderDispatchLease;
}> {
  const payloadHash = await canonicalSha256(input.providerPayload);
  const providerTargetId =
    input.providerTargetId === null ? null : providerValue(input.providerTargetId, 512);
  // Allocate while still READY: a fresh positive call cannot borrow original-unknown authority.
  let dispatchLease: ProviderDispatchLease | undefined;
  if (input.maxCallMs !== undefined) {
    const [ready] = await tx
      .select({ id: integrationActionReceiptSteps.id })
      .from(integrationActionReceiptSteps)
      .where(
        and(
          eq(integrationActionReceiptSteps.id, input.stepId),
          eq(integrationActionReceiptSteps.projectId, input.projectId),
          eq(integrationActionReceiptSteps.receiptId, input.receiptId),
          eq(integrationActionReceiptSteps.state, "ready"),
          eq(integrationActionReceiptSteps.dispatchToken, input.dispatchToken),
          gt(integrationActionReceiptSteps.dispatchClaimExpiresAt, sql`clock_timestamp()`),
        ),
      )
      .for("update");
    if (ready)
      dispatchLease = await beginProviderDispatchLease(
        tx,
        {
          kind: "action_step",
          id: input.stepId,
          receiptId: input.receiptId,
          dispatchToken: input.dispatchToken,
        },
        input.maxCallMs,
      );
  }
  const [step] = await tx
    .update(integrationActionReceiptSteps)
    .set({
      state: "dispatch_unknown",
      providerTargetId,
      providerPayload: input.providerPayload,
      providerPayloadHash: payloadHash,
      plannedObservationId: input.plannedObservationId ?? null,
      dispatchedAt: sql`clock_timestamp()`,
    })
    .where(
      and(
        eq(integrationActionReceiptSteps.id, input.stepId),
        eq(integrationActionReceiptSteps.projectId, input.projectId),
        eq(integrationActionReceiptSteps.receiptId, input.receiptId),
        eq(integrationActionReceiptSteps.state, "ready"),
        input.maxCallMs !== undefined && !dispatchLease ? sql`false` : undefined,
        eq(integrationActionReceiptSteps.dispatchToken, input.dispatchToken),
        gt(integrationActionReceiptSteps.dispatchClaimExpiresAt, sql`CURRENT_TIMESTAMP`),
      ),
    )
    .returning();
  if (step) return { step, ownsDispatch: true, ...(dispatchLease ? { dispatchLease } : {}) };
  const [existing] = await tx
    .select()
    .from(integrationActionReceiptSteps)
    .where(
      and(
        eq(integrationActionReceiptSteps.id, input.stepId),
        eq(integrationActionReceiptSteps.projectId, input.projectId),
        eq(integrationActionReceiptSteps.receiptId, input.receiptId),
      ),
    )
    .limit(1)
    .for("update");
  if (
    !existing ||
    (existing.state !== "ready" &&
      (existing.providerTargetId !== providerTargetId ||
        existing.providerPayloadHash !== payloadHash))
  ) {
    throw new ProviderEntityError("receipt_conflict");
  }
  return { step: existing, ownsDispatch: false };
}

/** A separate committed attempt for exact original read/replay; never rewrites immutable payloads. */
export async function leaseProviderActionStepRecovery(
  tx: IntegrationTx,
  input: Readonly<{
    projectId: string;
    receiptId: string;
    stepId: string;
    dispatchToken: string;
    maxCallMs: number;
  }>,
): Promise<ProviderDispatchLease> {
  const [step] = await tx
    .select({ id: integrationActionReceiptSteps.id })
    .from(integrationActionReceiptSteps)
    .where(
      and(
        eq(integrationActionReceiptSteps.id, input.stepId),
        eq(integrationActionReceiptSteps.projectId, input.projectId),
        eq(integrationActionReceiptSteps.receiptId, input.receiptId),
        or(
          eq(integrationActionReceiptSteps.state, "dispatch_unknown"),
          eq(integrationActionReceiptSteps.state, "confirmed"),
        ),
        eq(integrationActionReceiptSteps.dispatchToken, input.dispatchToken),
        gt(integrationActionReceiptSteps.dispatchClaimExpiresAt, sql`clock_timestamp()`),
      ),
    )
    .for("update");
  if (!step) throw new ProviderEntityError("receipt_conflict");
  return beginProviderDispatchLease(
    tx,
    {
      kind: "action_step",
      id: input.stepId,
      receiptId: input.receiptId,
      dispatchToken: input.dispatchToken,
    },
    input.maxCallMs,
  );
}

export async function claimProviderActionStepReconciliation(
  tx: IntegrationTx,
  input: Readonly<{
    projectId: string;
    receiptId: string;
    stepId: string;
    dispatchToken: string;
    dispatchClaimTtlMs: number;
  }>,
): Promise<{
  step: typeof integrationActionReceiptSteps.$inferSelect;
  ownsReconciliation: boolean;
}> {
  const [claimed] = await tx
    .update(integrationActionReceiptSteps)
    .set({
      dispatchToken: input.dispatchToken,
      dispatchClaimExpiresAt: sql`CURRENT_TIMESTAMP + (${input.dispatchClaimTtlMs} * INTERVAL '1 millisecond')`,
    })
    .where(
      and(
        eq(integrationActionReceiptSteps.id, input.stepId),
        eq(integrationActionReceiptSteps.projectId, input.projectId),
        eq(integrationActionReceiptSteps.receiptId, input.receiptId),
        eq(integrationActionReceiptSteps.state, "dispatch_unknown"),
        or(
          isNull(integrationActionReceiptSteps.dispatchClaimExpiresAt),
          lte(integrationActionReceiptSteps.dispatchClaimExpiresAt, sql`CURRENT_TIMESTAMP`),
        ),
      ),
    )
    .returning();
  if (claimed) return { step: claimed, ownsReconciliation: true };
  const [existing] = await tx
    .select()
    .from(integrationActionReceiptSteps)
    .where(
      and(
        eq(integrationActionReceiptSteps.id, input.stepId),
        eq(integrationActionReceiptSteps.projectId, input.projectId),
        eq(integrationActionReceiptSteps.receiptId, input.receiptId),
      ),
    )
    .limit(1);
  if (!existing) throw new ProviderEntityError("receipt_conflict");
  return { step: existing, ownsReconciliation: false };
}

/** Relinquish only the caller's read-back claim; send evidence and recovery high-waters remain intact. */
export async function releaseProviderActionStepRecoveryClaim(
  tx: IntegrationTx,
  input: Readonly<ProviderActionStepClaim>,
): Promise<boolean> {
  const [released] = await tx
    .update(integrationActionReceiptSteps)
    .set({
      dispatchClaimExpiresAt: sql`clock_timestamp()`,
    })
    .where(
      and(
        eq(integrationActionReceiptSteps.id, input.stepId),
        eq(integrationActionReceiptSteps.projectId, input.projectId),
        eq(integrationActionReceiptSteps.receiptId, input.receiptId),
        eq(integrationActionReceiptSteps.dispatchToken, input.dispatchToken),
        or(
          eq(integrationActionReceiptSteps.state, "dispatch_unknown"),
          eq(integrationActionReceiptSteps.state, "confirmed"),
        ),
      ),
    )
    .returning({ id: integrationActionReceiptSteps.id });
  return released !== undefined;
}

export async function claimProviderActionStepContinuation(
  tx: IntegrationTx,
  input: Readonly<{
    projectId: string;
    receiptId: string;
    stepId: string;
    dispatchToken: string;
    dispatchClaimTtlMs: number;
  }>,
): Promise<{
  step: typeof integrationActionReceiptSteps.$inferSelect;
  ownsContinuation: boolean;
}> {
  const [claimed] = await tx
    .update(integrationActionReceiptSteps)
    .set({
      dispatchToken: input.dispatchToken,
      dispatchClaimExpiresAt: sql`CURRENT_TIMESTAMP + (${input.dispatchClaimTtlMs} * INTERVAL '1 millisecond')`,
    })
    .where(
      and(
        eq(integrationActionReceiptSteps.id, input.stepId),
        eq(integrationActionReceiptSteps.projectId, input.projectId),
        eq(integrationActionReceiptSteps.receiptId, input.receiptId),
        eq(integrationActionReceiptSteps.state, "confirmed"),
        or(
          isNull(integrationActionReceiptSteps.dispatchClaimExpiresAt),
          lte(integrationActionReceiptSteps.dispatchClaimExpiresAt, sql`CURRENT_TIMESTAMP`),
        ),
      ),
    )
    .returning();
  if (claimed) return { step: claimed, ownsContinuation: true };
  const [existing] = await tx
    .select()
    .from(integrationActionReceiptSteps)
    .where(
      and(
        eq(integrationActionReceiptSteps.id, input.stepId),
        eq(integrationActionReceiptSteps.projectId, input.projectId),
        eq(integrationActionReceiptSteps.receiptId, input.receiptId),
      ),
    )
    .limit(1);
  if (!existing) throw new ProviderEntityError("receipt_conflict");
  return { step: existing, ownsContinuation: false };
}

export interface ProviderActionStepClaim {
  projectId: string;
  receiptId: string;
  stepId: string;
  dispatchToken: string;
}

/** Lock an unexpired step claim before publishing provider read-back evidence. */
export async function requireActiveProviderActionStepClaim(
  tx: IntegrationTx,
  input: Readonly<ProviderActionStepClaim & { state: "ready" | "dispatch_unknown" }>,
): Promise<typeof integrationActionReceiptSteps.$inferSelect> {
  const [step] = await tx
    .select()
    .from(integrationActionReceiptSteps)
    .where(
      and(
        eq(integrationActionReceiptSteps.id, input.stepId),
        eq(integrationActionReceiptSteps.projectId, input.projectId),
        eq(integrationActionReceiptSteps.receiptId, input.receiptId),
        eq(integrationActionReceiptSteps.state, input.state),
        eq(integrationActionReceiptSteps.dispatchToken, input.dispatchToken),
        gt(integrationActionReceiptSteps.dispatchClaimExpiresAt, sql`CURRENT_TIMESTAMP`),
      ),
    )
    .limit(1)
    .for("update");
  if (!step) throw new ProviderEntityError("receipt_conflict");
  return step;
}

export async function confirmProviderActionStep(
  tx: IntegrationTx,
  input: Readonly<{
    projectId: string;
    receiptId: string;
    stepId: string;
    /** NULL when the provider offers no read-back, as for access changes. */
    observationId: string | null;
    dispatchToken: string;
  }>,
): Promise<typeof integrationActionReceiptSteps.$inferSelect> {
  const [step] = await tx
    .update(integrationActionReceiptSteps)
    .set({
      state: "confirmed",
      readBackObservationId: input.observationId,
      confirmedAt: new Date(),
    })
    .where(
      and(
        eq(integrationActionReceiptSteps.id, input.stepId),
        eq(integrationActionReceiptSteps.projectId, input.projectId),
        eq(integrationActionReceiptSteps.receiptId, input.receiptId),
        eq(integrationActionReceiptSteps.state, "dispatch_unknown"),
        eq(integrationActionReceiptSteps.dispatchToken, input.dispatchToken),
        gt(integrationActionReceiptSteps.dispatchClaimExpiresAt, sql`CURRENT_TIMESTAMP`),
      ),
    )
    .returning();
  if (!step) throw new ProviderEntityError("receipt_conflict");
  return step;
}

/** Restore the admitted step only when the caller has proved that its physical call never began. */
export async function restoreUnsentProviderActionStep(
  tx: IntegrationTx,
  input: Readonly<ProviderActionStepClaim>,
): Promise<typeof integrationActionReceiptSteps.$inferSelect> {
  const [step] = await tx
    .update(integrationActionReceiptSteps)
    .set({
      state: "ready",
      providerTargetId: null,
      providerPayload: null,
      providerPayloadHash: null,
      plannedObservationId: null,
      dispatchedAt: null,
      dispatchClaimExpiresAt: sql`CURRENT_TIMESTAMP`,
    })
    .where(
      and(
        eq(integrationActionReceiptSteps.id, input.stepId),
        eq(integrationActionReceiptSteps.projectId, input.projectId),
        eq(integrationActionReceiptSteps.receiptId, input.receiptId),
        eq(integrationActionReceiptSteps.state, "dispatch_unknown"),
        eq(integrationActionReceiptSteps.dispatchToken, input.dispatchToken),
      ),
    )
    .returning();
  if (!step) throw new ProviderEntityError("receipt_conflict");
  return step;
}

export async function supersedeProviderActionStep(
  tx: IntegrationTx,
  input: Readonly<ProviderActionStepClaim & { state: "ready" | "dispatch_unknown" }>,
): Promise<typeof integrationActionReceiptSteps.$inferSelect | null> {
  const [step] = await tx
    .update(integrationActionReceiptSteps)
    .set({ state: "superseded" })
    .where(
      and(
        eq(integrationActionReceiptSteps.id, input.stepId),
        eq(integrationActionReceiptSteps.projectId, input.projectId),
        eq(integrationActionReceiptSteps.receiptId, input.receiptId),
        eq(integrationActionReceiptSteps.state, input.state),
        eq(integrationActionReceiptSteps.dispatchToken, input.dispatchToken),
        gt(integrationActionReceiptSteps.dispatchClaimExpiresAt, sql`CURRENT_TIMESTAMP`),
      ),
    )
    .returning();
  return step ?? null;
}
