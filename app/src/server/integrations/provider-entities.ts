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
import {
  lockProviderBindingContext,
  type IntegrationTx,
  type LockedProviderBindingTarget,
  type ProviderBindingContext,
} from "./access";
import {
  issueProviderResultRef,
  type ProviderBindingIdentity,
  type ProviderDocumentResult,
  type ProviderEntityIdentity,
  type ProviderRegistry,
} from "./provider-registry";
import {
  documentBindings,
  documentObservations,
  documentRevisions,
  documents,
  externalIdentities,
  integrationActionReceipts,
  integrationActionReceiptSteps,
  integrationEntities,
  members,
  providerScopes,
  tasks,
  type DocumentObservationAvailability,
  type IntegrationEntityAvailability,
  type IntegrationProvider,
} from "@/server/db/schema";
import { allocateProjectOwnedSerial } from "@/server/engine/serials";
import { lockCanvasTasksInTransaction } from "@/server/integrations/slack/canvas-lock";
import {
  armObservationInvalidationIntent,
  armResultInputInvalidationIntent,
  withResultInputInvalidationDrain,
} from "@/server/engine/results/input-invalidation-intents";

export class ProviderEntityError extends Error {
  constructor(
    readonly code:
      | "invalid_provider_value"
      | "entity_scope_mismatch"
      | "document_scope_mismatch"
      | "binding_conflict"
      | "binding_not_live"
      | "revision_not_current"
      | "mapped_user_scope_mismatch"
      | "provider_actor_identity_mismatch"
      | "observation_conflict"
      | "provider_adapter_failed"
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

async function callProviderAdapter<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (error instanceof ProviderEntityError) throw error;
    throw new ProviderEntityError("provider_adapter_failed");
  }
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
 * The id formula matches the provider sync backfill migration.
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

export async function recordProviderObservation(
  tx: IntegrationTx,
  context: ProviderBindingContext,
  input: Readonly<{
    observationId: string;
    bindingId: string;
    documentRevisionId: string;
    providerRevisionToken?: string | null;
    providerContentHash?: string | null;
    cause: string;
    providerActorExternalId: string | null;
    mappedUserId: string | null;
    observedAt: Date;
    verifiedCurrentAt?: Date | null;
    availability: DocumentObservationAvailability;
  }>,
): Promise<typeof documentObservations.$inferSelect> {
  const [bindingSnapshot] = await tx
    .select({
      integrationEntityId: documentBindings.integrationEntityId,
      taskId: documents.taskId,
    })
    .from(documentBindings)
    .leftJoin(
      documents,
      and(
        eq(documents.id, documentBindings.documentId),
        eq(documents.projectId, documentBindings.projectId),
      ),
    )
    .where(
      and(
        eq(documentBindings.id, input.bindingId),
        eq(documentBindings.projectId, context.project.id),
        eq(documentBindings.accountIntegrationId, context.integration.id),
        eq(documentBindings.projectIntegrationId, context.binding.id),
        eq(documentBindings.state, "live"),
        eq(documentBindings.lifecycleRevision, context.integration.lifecycleRevision),
        eq(documentBindings.projectBindingRevision, context.binding.bindingRevision),
      ),
    )
    .limit(1);
  if (!bindingSnapshot?.integrationEntityId) throw new ProviderEntityError("binding_not_live");
  // Deletion's order: Canvas lock, entity, binding, document. The owner read
  // above takes no row lock. Against a stale owner the binding still locks
  // before the document.
  await lockCanvasTasksInTransaction(
    tx,
    bindingSnapshot.taskId === null ? [] : [bindingSnapshot.taskId],
  );
  const [entity] = await tx
    .select({ id: integrationEntities.id })
    .from(integrationEntities)
    .where(
      and(
        eq(integrationEntities.id, bindingSnapshot.integrationEntityId),
        eq(integrationEntities.accountId, context.integration.accountId),
        eq(integrationEntities.providerScopeId, providerScopeIdentity(context.integration).id),
        eq(integrationEntities.availability, "available"),
      ),
    )
    .limit(1)
    .for("update");
  if (!entity) throw new ProviderEntityError("binding_not_live");
  const [bindingRow] = await tx
    .select()
    .from(documentBindings)
    .where(
      and(
        eq(documentBindings.id, input.bindingId),
        eq(documentBindings.integrationEntityId, entity.id),
        eq(documentBindings.projectId, context.project.id),
        eq(documentBindings.accountIntegrationId, context.integration.id),
        eq(documentBindings.projectIntegrationId, context.binding.id),
        eq(documentBindings.state, "live"),
        eq(documentBindings.lifecycleRevision, context.integration.lifecycleRevision),
        eq(documentBindings.projectBindingRevision, context.binding.bindingRevision),
      ),
    )
    .limit(1)
    .for("update");
  if (!bindingRow?.documentId) throw new ProviderEntityError("binding_not_live");
  const bindingDocumentId = bindingRow.documentId;
  if (!input.providerActorExternalId || !input.mappedUserId) {
    throw new ProviderEntityError("provider_actor_identity_mismatch");
  }
  const providerActorExternalId = providerValue(input.providerActorExternalId, 512);
  const workspaceId = context.integration.externalWorkspaceId;
  if (context.integration.provider !== "slack" || !workspaceId) {
    throw new ProviderEntityError("provider_actor_identity_mismatch");
  }
  const [mappedIdentity] = await tx
    .select({ userId: externalIdentities.userId })
    .from(externalIdentities)
    .innerJoin(
      members,
      and(
        eq(members.organizationId, externalIdentities.accountId),
        eq(members.userId, externalIdentities.userId),
      ),
    )
    .where(
      and(
        eq(externalIdentities.accountId, context.integration.accountId),
        eq(externalIdentities.provider, "slack"),
        eq(externalIdentities.externalWorkspaceId, workspaceId),
        eq(externalIdentities.externalUserId, providerActorExternalId),
        eq(externalIdentities.userId, input.mappedUserId),
      ),
    )
    .limit(1)
    .for("share");
  if (!mappedIdentity) throw new ProviderEntityError("provider_actor_identity_mismatch");
  const [revision] = await tx
    .select({ id: documentRevisions.id })
    .from(documentRevisions)
    .innerJoin(
      documents,
      and(
        eq(documents.id, documentRevisions.documentId),
        eq(documents.projectId, context.project.id),
      ),
    )
    .where(
      and(
        eq(documentRevisions.id, input.documentRevisionId),
        eq(documentRevisions.documentId, bindingDocumentId),
        eq(documents.currentRevisionId, input.documentRevisionId),
      ),
    )
    .limit(1)
    .for("share");
  if (!revision) throw new ProviderEntityError("revision_not_current");

  const providerRevisionToken = input.providerRevisionToken
    ? providerValue(input.providerRevisionToken, 512)
    : null;
  const providerContentHash = input.providerContentHash
    ? providerValue(input.providerContentHash, 256)
    : null;
  const cause = providerValue(input.cause, 120);
  const verifiedCurrentAt = input.verifiedCurrentAt ?? null;
  const [existingObservation] = await tx
    .select({ id: documentObservations.id })
    .from(documentObservations)
    .where(eq(documentObservations.id, input.observationId))
    .limit(1);
  const number =
    existingObservation === undefined
      ? await allocateProjectOwnedSerial(tx, context.project.id, "observation")
      : null;

  if (number !== null)
    await tx
      .insert(documentObservations)
      .values({
        id: input.observationId,
        projectId: context.project.id,
        number,
        bindingId: bindingRow.id,
        documentId: bindingDocumentId,
        documentRevisionId: input.documentRevisionId,
        providerRevisionToken,
        providerContentHash,
        cause,
        providerActorExternalId,
        mappedUserId: input.mappedUserId,
        observedAt: input.observedAt,
        verifiedCurrentAt,
        availability: input.availability,
      })
      .onConflictDoNothing({ target: documentObservations.id });
  const [observation] = await tx
    .select()
    .from(documentObservations)
    .where(
      and(
        eq(documentObservations.id, input.observationId),
        eq(documentObservations.projectId, context.project.id),
        eq(documentObservations.bindingId, bindingRow.id),
        eq(documentObservations.documentRevisionId, input.documentRevisionId),
      ),
    )
    .limit(1);
  if (!observation) throw new ProviderEntityError("revision_not_current");
  if (
    observation.providerRevisionToken !== providerRevisionToken ||
    observation.providerContentHash !== providerContentHash ||
    observation.cause !== cause ||
    observation.providerActorExternalId !== providerActorExternalId ||
    observation.mappedUserId !== input.mappedUserId ||
    observation.observedAt.getTime() !== input.observedAt.getTime() ||
    observation.verifiedCurrentAt?.getTime() !== verifiedCurrentAt?.getTime() ||
    observation.availability !== input.availability
  ) {
    throw new ProviderEntityError("observation_conflict");
  }
  await tx
    .update(documentBindings)
    .set({ currentObservationId: observation.id, updatedAt: new Date() })
    .where(and(eq(documentBindings.id, bindingRow.id), eq(documentBindings.state, "live")));
  await armObservationInvalidationIntent(tx, {
    projectId: context.project.id,
    documentId: bindingDocumentId,
    bindingId: bindingRow.id,
    change: { kind: "advance", observationId: observation.id },
  });
  return observation;
}

export async function claimProviderAction(
  tx: IntegrationTx,
  context: ProviderBindingContext,
  input: Readonly<{
    idempotencyKey: string;
    authorizingUserId: string;
    taskId: string;
    providerOperation: string;
    target: string;
    preparedPayload: JsonValue;
  }>,
): Promise<typeof integrationActionReceipts.$inferSelect> {
  if (context.actorUserId !== input.authorizingUserId) {
    throw new ProviderEntityError("receipt_scope_mismatch");
  }
  const [task] = await tx
    .select({ id: tasks.id })
    .from(tasks)
    .where(and(eq(tasks.id, input.taskId), eq(tasks.projectId, context.project.id)))
    .limit(1)
    .for("share");
  if (!task) throw new ProviderEntityError("receipt_scope_mismatch");
  const idempotencyKey = providerValue(input.idempotencyKey, 256);
  const operation = providerValue(input.providerOperation, 120);
  const target = providerValue(input.target, 512);
  const [targetEntity] = await tx
    .select({
      entityId: integrationEntities.id,
      providerScopeId: integrationEntities.providerScopeId,
      documentBindingId: documentBindings.id,
      documentBindingRevision: documentBindings.documentBindingRevision,
    })
    .from(integrationEntities)
    .innerJoin(
      documentBindings,
      and(
        eq(documentBindings.integrationEntityId, integrationEntities.id),
        eq(documentBindings.projectId, context.project.id),
        eq(documentBindings.accountIntegrationId, context.integration.id),
        eq(documentBindings.projectIntegrationId, context.binding.id),
        eq(documentBindings.state, "live"),
        eq(documentBindings.lifecycleRevision, context.integration.lifecycleRevision),
        eq(documentBindings.projectBindingRevision, context.binding.bindingRevision),
      ),
    )
    .where(
      and(
        eq(integrationEntities.accountId, context.integration.accountId),
        eq(integrationEntities.providerScopeId, providerScopeIdentity(context.integration).id),
        eq(integrationEntities.entityKind, "document"),
        eq(integrationEntities.externalId, target),
        eq(integrationEntities.availability, "available"),
      ),
    )
    .limit(1)
    .for("share");
  if (!targetEntity) throw new ProviderEntityError("receipt_scope_mismatch");
  const payloadHash = await canonicalSha256(input.preparedPayload);
  await tx
    .insert(integrationActionReceipts)
    .values({
      id: ulid(),
      accountId: context.integration.accountId,
      projectId: context.project.id,
      accountIntegrationId: context.integration.id,
      projectIntegrationId: context.binding.id,
      idempotencyKey,
      authorizingUserId: input.authorizingUserId,
      actingTaskProjectId: context.project.id,
      taskId: input.taskId,
      providerOperation: operation,
      providerScopeId: targetEntity.providerScopeId,
      target,
      targetKind: "external",
      integrationEntityId: targetEntity.entityId,
      documentBindingId: targetEntity.documentBindingId,
      lifecycleRevision: context.integration.lifecycleRevision,
      accessRevision: context.integration.accessRevision,
      bindingRevision: context.binding.bindingRevision,
      projectBindingRevision: context.binding.bindingRevision,
      documentBindingRevision: targetEntity.documentBindingRevision,
      preparedPayloadHash: payloadHash,
      state: "ambiguous",
    })
    .onConflictDoNothing({
      target: [
        integrationActionReceipts.projectIntegrationId,
        integrationActionReceipts.idempotencyKey,
      ],
    });
  const [receipt] = await tx
    .select()
    .from(integrationActionReceipts)
    .where(
      and(
        eq(integrationActionReceipts.projectIntegrationId, context.binding.id),
        eq(integrationActionReceipts.idempotencyKey, idempotencyKey),
      ),
    )
    .limit(1);
  if (
    !receipt ||
    receipt.accountIntegrationId !== context.integration.id ||
    receipt.projectId !== context.project.id ||
    receipt.taskId !== input.taskId ||
    receipt.authorizingUserId !== input.authorizingUserId ||
    receipt.providerOperation !== operation ||
    receipt.target !== target ||
    receipt.integrationEntityId !== targetEntity.entityId ||
    receipt.documentBindingId !== targetEntity.documentBindingId ||
    receipt.lifecycleRevision !== context.integration.lifecycleRevision ||
    receipt.accessRevision !== context.integration.accessRevision ||
    receipt.bindingRevision !== context.binding.bindingRevision ||
    receipt.projectBindingRevision !== context.binding.bindingRevision ||
    receipt.documentBindingRevision !== targetEntity.documentBindingRevision ||
    receipt.preparedPayloadHash !== payloadHash
  ) {
    throw new ProviderEntityError("receipt_conflict");
  }
  return receipt;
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

async function confirmReconciledProviderAction(
  tx: IntegrationTx,
  context: ProviderBindingContext,
  input: Readonly<{
    receiptId: string;
    providerIdentity: string;
    providerActorExternalId: string;
    resultingProviderRevisionToken: string;
  }>,
): Promise<typeof integrationActionReceipts.$inferSelect> {
  const [current] = await tx
    .select()
    .from(integrationActionReceipts)
    .where(
      and(
        eq(integrationActionReceipts.id, input.receiptId),
        eq(integrationActionReceipts.projectId, context.project.id),
        eq(integrationActionReceipts.accountIntegrationId, context.integration.id),
        eq(integrationActionReceipts.projectIntegrationId, context.binding.id),
      ),
    )
    .limit(1)
    .for("update");
  if (!current) throw new ProviderEntityError("receipt_scope_mismatch");
  if (
    !current.integrationEntityId ||
    !current.documentBindingId ||
    current.lifecycleRevision !== context.integration.lifecycleRevision ||
    current.accessRevision !== context.integration.accessRevision ||
    current.bindingRevision !== context.binding.bindingRevision ||
    current.projectBindingRevision !== context.binding.bindingRevision ||
    current.documentBindingRevision === null
  ) {
    throw new ProviderEntityError("receipt_scope_mismatch");
  }
  const identity = providerValue(input.providerIdentity, 512);
  const providerRevisionToken = providerValue(input.resultingProviderRevisionToken, 512);
  const observations = await tx
    .select({
      id: documentObservations.id,
      providerActorExternalId: documentObservations.providerActorExternalId,
    })
    .from(documentObservations)
    .innerJoin(documentBindings, eq(documentBindings.id, documentObservations.bindingId))
    .innerJoin(
      integrationEntities,
      eq(integrationEntities.id, documentBindings.integrationEntityId),
    )
    .where(
      and(
        eq(documentObservations.projectId, context.project.id),
        eq(documentObservations.providerRevisionToken, providerRevisionToken),
        eq(documentBindings.accountIntegrationId, context.integration.id),
        eq(documentBindings.projectIntegrationId, context.binding.id),
        eq(documentBindings.id, current.documentBindingId),
        eq(documentBindings.integrationEntityId, current.integrationEntityId),
        eq(documentBindings.state, "live"),
        eq(documentBindings.lifecycleRevision, current.lifecycleRevision),
        eq(documentBindings.projectBindingRevision, current.projectBindingRevision),
        eq(documentBindings.documentBindingRevision, current.documentBindingRevision),
        eq(integrationEntities.providerScopeId, providerScopeIdentity(context.integration).id),
        eq(integrationEntities.id, current.integrationEntityId),
        eq(integrationEntities.externalId, current.target),
        eq(integrationEntities.availability, "available"),
      ),
    )
    .limit(2);
  const [observation] = observations;
  if (observations.length !== 1 || !observation) {
    throw new ProviderEntityError("receipt_scope_mismatch");
  }
  if (observation.providerActorExternalId !== providerValue(input.providerActorExternalId, 512)) {
    throw new ProviderEntityError("receipt_scope_mismatch");
  }
  const observationId = observation.id;
  if (current.state === "confirmed") {
    if (
      current.confirmedProviderIdentity !== identity ||
      current.resultingObservationId !== observationId
    ) {
      throw new ProviderEntityError("receipt_conflict");
    }
    return current;
  }
  const [confirmed] = await tx
    .update(integrationActionReceipts)
    .set({
      state: "confirmed",
      confirmedProviderIdentity: identity,
      resultingObservationId: observationId,
      confirmedAt: new Date(),
    })
    .where(
      and(
        eq(integrationActionReceipts.id, current.id),
        eq(integrationActionReceipts.state, "ambiguous"),
      ),
    )
    .returning();
  if (!confirmed) throw new ProviderEntityError("receipt_conflict");
  // The confirmation holds the binding context; it arms an intent instead of
  // locking the acting task, and the drain invalidates that task after commit.
  if (confirmed.taskId !== null) {
    await armResultInputInvalidationIntent(tx, {
      source: "action_receipt",
      projectId: confirmed.actingTaskProjectId ?? confirmed.projectId,
      taskId: confirmed.taskId,
      receiptId: confirmed.id,
    });
  }
  return confirmed;
}

function providerActionScope(context: ProviderBindingContext): ProviderBindingIdentity {
  return {
    provider: context.integration.provider,
    accountId: context.integration.accountId,
    accountIntegrationId: context.integration.id,
    projectId: context.project.id,
    projectIntegrationId: context.binding.id,
    lifecycleRevision: context.integration.lifecycleRevision,
    accessRevision: context.integration.accessRevision,
    bindingRevision: context.binding.bindingRevision,
  };
}

function providerActionEntity(
  receipt: typeof integrationActionReceipts.$inferSelect,
): ProviderEntityIdentity | null {
  return receipt.integrationEntityId && receipt.documentBindingId
    ? {
        integrationEntityId: receipt.integrationEntityId,
        documentBindingId: receipt.documentBindingId,
        documentBindingRevision: receipt.documentBindingRevision ?? 0,
        externalId: receipt.target,
      }
    : null;
}

function sameProviderIdentity<T>(left: T, right: T): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

async function prepareProviderDocumentCall(
  db: AppDb,
  target: LockedProviderBindingTarget,
  integrationEntityId: string,
): Promise<Readonly<{ scope: ProviderBindingIdentity; entity: ProviderEntityIdentity }>> {
  return db.transaction(async (tx) => {
    const context = await lockProviderBindingContext(tx, target);
    if (!context) throw new ProviderEntityError("entity_scope_mismatch");
    const [row] = await tx
      .select({
        documentBindingId: documentBindings.id,
        documentBindingRevision: documentBindings.documentBindingRevision,
        externalId: integrationEntities.externalId,
      })
      .from(integrationEntities)
      .innerJoin(
        documentBindings,
        and(
          eq(documentBindings.integrationEntityId, integrationEntities.id),
          eq(documentBindings.projectId, context.project.id),
          eq(documentBindings.accountIntegrationId, context.integration.id),
          eq(documentBindings.projectIntegrationId, context.binding.id),
          eq(documentBindings.state, "live"),
          eq(documentBindings.lifecycleRevision, context.integration.lifecycleRevision),
          eq(documentBindings.projectBindingRevision, context.binding.bindingRevision),
        ),
      )
      .where(
        and(
          eq(integrationEntities.id, integrationEntityId),
          eq(integrationEntities.accountId, context.integration.accountId),
          eq(integrationEntities.providerScopeId, providerScopeIdentity(context.integration).id),
          eq(integrationEntities.availability, "available"),
        ),
      )
      .limit(1)
      .for("share");
    if (!row) throw new ProviderEntityError("entity_scope_mismatch");
    return {
      scope: providerActionScope(context),
      entity: {
        integrationEntityId,
        documentBindingId: row.documentBindingId,
        documentBindingRevision: row.documentBindingRevision,
        externalId: row.externalId,
      },
    };
  });
}

async function verifyProviderDocumentResult(
  db: AppDb,
  target: LockedProviderBindingTarget,
  expected: Readonly<{ scope: ProviderBindingIdentity; entity: ProviderEntityIdentity }>,
  result: ProviderDocumentResult,
): Promise<ProviderDocumentResult> {
  if (
    !sameProviderIdentity(result.scope, expected.scope) ||
    !sameProviderIdentity(result.entity, expected.entity) ||
    result.attribution !== "untrusted_provider_data" ||
    !providerValue(result.providerActorExternalId, 512) ||
    !providerValue(result.providerRevisionToken, 512)
  ) {
    throw new ProviderEntityError("entity_scope_mismatch");
  }
  const current = await prepareProviderDocumentCall(
    db,
    target,
    expected.entity.integrationEntityId,
  );
  if (
    !sameProviderIdentity(current.scope, expected.scope) ||
    !sameProviderIdentity(current.entity, expected.entity)
  ) {
    throw new ProviderEntityError("entity_scope_mismatch");
  }
  return result;
}

export async function readProviderDocument(
  db: AppDb,
  target: LockedProviderBindingTarget,
  integrationEntityId: string,
  registry: ProviderRegistry,
): Promise<ProviderDocumentResult> {
  const prepared = await prepareProviderDocumentCall(db, target, integrationEntityId);
  const adapter = registry.require(target.provider, "document_read");
  if (!adapter.readDocument) throw new ProviderEntityError("entity_scope_mismatch");
  return callProviderAdapter(async () => {
    if (!adapter.readDocument) throw new ProviderEntityError("entity_scope_mismatch");
    const result = await adapter.readDocument(prepared);
    return verifyProviderDocumentResult(db, target, prepared, result);
  });
}

export async function reconcileProviderDocument(
  db: AppDb,
  target: LockedProviderBindingTarget,
  integrationEntityId: string,
  receipt: JsonValue,
  registry: ProviderRegistry,
): Promise<ProviderDocumentResult> {
  const prepared = await prepareProviderDocumentCall(db, target, integrationEntityId);
  const adapter = registry.require(target.provider, "document_reconcile");
  if (!adapter.reconcileDocument) throw new ProviderEntityError("entity_scope_mismatch");
  return callProviderAdapter(async () => {
    if (!adapter.reconcileDocument) throw new ProviderEntityError("entity_scope_mismatch");
    const result = await adapter.reconcileDocument({ ...prepared, receipt });
    return verifyProviderDocumentResult(db, target, prepared, result);
  });
}

export async function mutateProviderDocument(
  db: AppDb,
  target: LockedProviderBindingTarget,
  integrationEntityId: string,
  mutation: JsonValue,
  idempotencyKey: string,
  registry: ProviderRegistry,
): Promise<ProviderDocumentResult> {
  const prepared = await prepareProviderDocumentCall(db, target, integrationEntityId);
  const adapter = registry.require(target.provider, "document_mutate");
  if (!adapter.mutateDocument) throw new ProviderEntityError("entity_scope_mismatch");
  return callProviderAdapter(async () => {
    if (!adapter.mutateDocument) throw new ProviderEntityError("entity_scope_mismatch");
    const result = await adapter.mutateDocument({
      ...prepared,
      mutation,
      idempotencyKey: providerValue(idempotencyKey, 256),
    });
    return verifyProviderDocumentResult(db, target, prepared, result);
  });
}

async function providerActionTargetStillLive(
  tx: IntegrationTx,
  context: ProviderBindingContext,
  receipt: typeof integrationActionReceipts.$inferSelect,
): Promise<boolean> {
  if (
    !receipt.integrationEntityId ||
    !receipt.documentBindingId ||
    receipt.lifecycleRevision !== context.integration.lifecycleRevision ||
    receipt.accessRevision !== context.integration.accessRevision ||
    receipt.bindingRevision !== context.binding.bindingRevision ||
    receipt.projectBindingRevision !== context.binding.bindingRevision ||
    receipt.documentBindingRevision === null
  ) {
    return false;
  }
  const [target] = await tx
    .select({ id: documentBindings.id })
    .from(documentBindings)
    .innerJoin(
      integrationEntities,
      eq(integrationEntities.id, documentBindings.integrationEntityId),
    )
    .where(
      and(
        eq(documentBindings.id, receipt.documentBindingId),
        eq(documentBindings.projectId, context.project.id),
        eq(documentBindings.accountIntegrationId, context.integration.id),
        eq(documentBindings.projectIntegrationId, context.binding.id),
        eq(documentBindings.integrationEntityId, receipt.integrationEntityId),
        eq(documentBindings.state, "live"),
        eq(documentBindings.lifecycleRevision, receipt.lifecycleRevision),
        eq(documentBindings.projectBindingRevision, receipt.projectBindingRevision),
        eq(documentBindings.documentBindingRevision, receipt.documentBindingRevision),
        eq(integrationEntities.providerScopeId, providerScopeIdentity(context.integration).id),
        eq(integrationEntities.externalId, receipt.target),
        eq(integrationEntities.availability, "available"),
      ),
    )
    .limit(1)
    .for("share");
  return Boolean(target);
}

export async function reconcileProviderAction(
  db: AppDb,
  target: LockedProviderBindingTarget,
  receiptId: string,
  registry: ProviderRegistry,
): Promise<typeof integrationActionReceipts.$inferSelect> {
  const prepared = await db.transaction(async (tx) => {
    const context = await lockProviderBindingContext(tx, target);
    if (!context) throw new ProviderEntityError("receipt_scope_mismatch");
    const [receipt] = await tx
      .select()
      .from(integrationActionReceipts)
      .where(
        and(
          eq(integrationActionReceipts.id, receiptId),
          eq(integrationActionReceipts.accountIntegrationId, context.integration.id),
          eq(integrationActionReceipts.projectIntegrationId, context.binding.id),
          eq(integrationActionReceipts.projectId, context.project.id),
          eq(integrationActionReceipts.authorizingUserId, target.actorUserId),
        ),
      )
      .limit(1)
      .for("update");
    if (!receipt) throw new ProviderEntityError("receipt_scope_mismatch");
    if (
      receipt.lifecycleRevision !== context.integration.lifecycleRevision ||
      receipt.accessRevision !== context.integration.accessRevision ||
      receipt.bindingRevision !== context.binding.bindingRevision
    ) {
      throw new ProviderEntityError("receipt_scope_mismatch");
    }
    if (!(await providerActionTargetStillLive(tx, context, receipt))) {
      throw new ProviderEntityError("receipt_scope_mismatch");
    }
    if (receipt.state === "confirmed") return { receipt, adapter: null };
    const adapter = registry.require(context.integration.provider, "action_reconcile");
    const entity = providerActionEntity(receipt);
    if (!entity) throw new ProviderEntityError("receipt_scope_mismatch");
    return { receipt, adapter, scope: providerActionScope(context), entity };
  });
  if (!prepared.adapter?.reconcileAction) return prepared.receipt;
  const scope = prepared.scope;
  const entity = prepared.entity;
  const outcome = await callProviderAdapter(async () => {
    const result = await prepared.adapter.reconcileAction?.({
      scope,
      entity,
      operation: prepared.receipt.providerOperation,
      idempotencyKey: prepared.receipt.idempotencyKey,
    });
    if (!result) throw new ProviderEntityError("receipt_scope_mismatch");
    if (
      !sameProviderIdentity(result.scope, scope) ||
      !sameProviderIdentity(result.entity, entity)
    ) {
      throw new ProviderEntityError("receipt_scope_mismatch");
    }
    return result.kind === "confirmed"
      ? {
          kind: "confirmed" as const,
          providerIdentity: providerValue(result.providerIdentity, 512),
          providerActorExternalId: providerValue(result.providerActorExternalId, 512),
          resultingProviderRevisionToken: providerValue(result.resultingProviderRevisionToken, 512),
        }
      : { kind: "not_confirmed" as const };
  });
  if (outcome.kind !== "confirmed") return prepared.receipt;
  return withResultInputInvalidationDrain(db, () =>
    db.transaction(async (tx) => {
      const context = await lockProviderBindingContext(tx, target);
      if (!context) throw new ProviderEntityError("receipt_scope_mismatch");
      return confirmReconciledProviderAction(tx, context, {
        receiptId,
        providerIdentity: outcome.providerIdentity,
        providerActorExternalId: outcome.providerActorExternalId,
        resultingProviderRevisionToken: outcome.resultingProviderRevisionToken,
      });
    }),
  );
}

export function providerEntityResultRef(
  context: ProviderBindingContext,
  input: Readonly<{ itemType: string; sourceId: string }>,
  registry?: ProviderRegistry,
) {
  return issueProviderResultRef(
    {
      provider: context.integration.provider,
      accountIntegrationId: context.integration.id,
      itemType: input.itemType,
      sourceId: input.sourceId,
    },
    registry,
  );
}
