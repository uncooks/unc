import { ulid } from "ulid";
import { and, desc, eq } from "drizzle-orm";
import type { JsonValue } from "@/lib/json-value";
import type { AppDb } from "@/server/db/client";
import { lockAccountNotDeleting } from "@/server/db/account-deletion-authority";
import type { Tx } from "@/server/task-state/tx";
import {
  documentBindings,
  documentBindingWork,
  integrationActionReceipts,
  integrationActionReceiptSteps,
  integrationEntities,
  projects,
  slackCanvasBindingState,
  type DocumentBindingWorkKind,
  type IntegrationAccessIntent,
  type IntegrationActionReceiptOperation,
  type IntegrationActionReceiptStepState,
  type IntegrationProvider,
} from "@/server/db/schema";
import { resolveProviderScopeId } from "@/server/integrations/provider-entities";
import {
  bindingWorkId,
  canvasAccessKey,
  canvasOpKey,
  type AccessPrincipal,
} from "@/server/integrations/provider-sync-storage";

export interface ProviderScopeFixtureInput {
  id: string;
  accountId: string;
  provider: IntegrationProvider;
  displayName?: string | null;
  externalWorkspaceId?: string | null;
  externalWorkspaceName?: string | null;
}

export async function seedProviderScope(
  db: AppDb | Tx,
  integration: ProviderScopeFixtureInput,
): Promise<string> {
  // Transaction callers must retain their root's real account admission.
  if (!("$client" in db)) return resolveProviderScopeId(db, integration);
  // Setup-only scope seeding precedes Canvas creation and owns a short root transaction.
  return db.transaction(async (tx) => {
    await lockAccountNotDeleting(tx, integration.accountId);
    return resolveProviderScopeId(tx, integration);
  });
}

export async function seedProviderDocumentBinding(
  db: AppDb,
  input: Readonly<{
    integration: ProviderScopeFixtureInput;
    projectId: string;
    projectIntegrationId: string;
    documentId: string | null;
    externalId: string;
    entity?: Partial<typeof integrationEntities.$inferInsert>;
    binding?: Partial<typeof documentBindings.$inferInsert>;
  }>,
): Promise<{
  providerScopeId: string;
  entity: typeof integrationEntities.$inferSelect;
  binding: typeof documentBindings.$inferSelect;
}> {
  const providerScopeId = await seedProviderScope(db, input.integration);
  const [entity] = await db
    .insert(integrationEntities)
    .values({
      ...input.entity,
      id: input.entity?.id ?? `integration_entity_${ulid()}`,
      accountId: input.integration.accountId,
      providerScopeId,
      accountIntegrationId: input.integration.id,
      entityKind: input.entity?.entityKind ?? "document",
      externalId: input.externalId,
    })
    .returning();
  if (!entity) throw new Error("seedProviderDocumentBinding: entity insert failed");
  const [binding] = await db
    .insert(documentBindings)
    .values({
      ...input.binding,
      id: input.binding?.id ?? `document_binding_${ulid()}`,
      accountId: input.integration.accountId,
      projectId: input.projectId,
      documentId: input.documentId,
      accountIntegrationId: input.integration.id,
      providerScopeId,
      integrationEntityId: entity.id,
      projectIntegrationId: input.projectIntegrationId,
      creationProvenance: input.binding?.creationProvenance ?? "test_fixture",
    })
    .returning();
  if (!binding) throw new Error("seedProviderDocumentBinding: binding insert failed");
  return { providerScopeId, entity, binding };
}

export async function readCanvasBindingRow(db: AppDb, bindingId: string) {
  const [row] = await db
    .select({ binding: documentBindings, state: slackCanvasBindingState })
    .from(documentBindings)
    .leftJoin(
      slackCanvasBindingState,
      and(
        eq(slackCanvasBindingState.bindingId, documentBindings.id),
        eq(slackCanvasBindingState.projectId, documentBindings.projectId),
      ),
    )
    .where(eq(documentBindings.id, bindingId))
    .limit(1);
  return row ?? null;
}

export async function readCanvasWorkRow(
  db: AppDb,
  bindingId: string,
  workKind: DocumentBindingWorkKind = "reconcile",
) {
  const [row] = await db
    .select()
    .from(documentBindingWork)
    .where(
      and(eq(documentBindingWork.bindingId, bindingId), eq(documentBindingWork.workKind, workKind)),
    )
    .limit(1);
  return row ?? null;
}

export async function readCanvasDeletionFence(db: AppDb, projectId: string): Promise<Date | null> {
  const [row] = await db
    .select({ startedAt: projects.canvasDeletionStartedAt })
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1);
  return row?.startedAt ?? null;
}

export async function seedCorruptCanvasLease(
  db: AppDb,
  input: Readonly<{
    projectId: string;
    bindingId: string;
    token?: string;
    expiredAt?: Date;
  }>,
) {
  const [row] = await db
    .insert(documentBindingWork)
    .values({
      id: bindingWorkId(input.bindingId, "reconcile"),
      projectId: input.projectId,
      bindingId: input.bindingId,
      workKind: "reconcile",
      dirtySince: new Date("2026-09-01T00:00:00Z"),
      writtenAt: new Date("2026-09-01T00:00:01Z"),
      targetVersion: 1,
      leaseToken: input.token ?? "corrupt-lease",
      leaseExpiresAt: input.expiredAt ?? new Date("2000-01-01T00:00:00Z"),
    })
    .onConflictDoUpdate({
      target: [documentBindingWork.bindingId, documentBindingWork.workKind],
      set: {
        leaseToken: input.token ?? "corrupt-lease",
        leaseExpiresAt: input.expiredAt ?? new Date("2000-01-01T00:00:00Z"),
      },
    })
    .returning();
  if (!row) throw new Error("seedCorruptCanvasLease: insert failed");
  return row;
}

export type CanvasSystemOpBoundary = IntegrationActionReceiptStepState;

export async function seedCanvasSystemOp(
  db: AppDb,
  input: Readonly<{
    accountId: string;
    projectId: string;
    bindingId: string;
    generation: number;
    boundary: CanvasSystemOpBoundary;
    accountIntegrationId?: string | null;
    projectIntegrationId?: string | null;
    providerScopeId?: string | null;
    integrationEntityId?: string | null;
    target?: string;
    operation?: IntegrationActionReceiptOperation;
    principal?: AccessPrincipal;
    intent?: IntegrationAccessIntent;
    ordinal?: number;
    legacyUnresolved?: boolean;
    withStep?: boolean;
    createdAt?: Date;
    preparedPayload?: JsonValue;
    logicalIntent?: JsonValue;
    providerTargetId?: string | null;
  }>,
) {
  const ordinal = input.ordinal ?? 0;
  const operation = input.operation;
  const principal = input.principal;
  if ((operation === undefined) === (principal === undefined)) {
    throw new Error("seedCanvasSystemOp: choose exactly one operation or principal");
  }
  const accessPrincipal = principal ?? { kind: "channel" as const, id: "invalid" };
  const key = operation
    ? canvasOpKey(input.bindingId, input.generation, operation, ordinal)
    : canvasAccessKey(input.bindingId, input.generation, accessPrincipal, ordinal);
  const receiptId = `receipt_${ulid()}`;
  const confirmed = input.boundary === "confirmed";
  const legacyUnresolved = input.legacyUnresolved === true;
  const [receipt] = await db
    .insert(integrationActionReceipts)
    .values({
      id: receiptId,
      accountId: input.accountId,
      projectId: input.projectId,
      accountIntegrationId: legacyUnresolved ? null : input.accountIntegrationId,
      projectIntegrationId: legacyUnresolved ? null : input.projectIntegrationId,
      providerScopeId: legacyUnresolved ? null : input.providerScopeId,
      idempotencyKey: key,
      actorKind: "system",
      providerOperation: operation ? `canvases.${operation}` : "canvases.access.set",
      target: input.target ?? input.bindingId,
      targetKind: input.target === undefined ? "binding" : "external",
      integrationEntityId: legacyUnresolved ? null : input.integrationEntityId,
      documentBindingId: input.bindingId,
      preparedPayload: input.preparedPayload ?? {},
      preparedPayloadHash: "a".repeat(64),
      state: confirmed ? "confirmed" : "ambiguous",
      confirmedProviderIdentity: confirmed ? (input.target ?? input.bindingId) : null,
      confirmedAt: confirmed ? new Date() : null,
      ...(operation
        ? {
            operation,
            operationGeneration: input.generation,
            operationOrdinal: ordinal,
            opKey: key,
          }
        : {
            accessGeneration: input.generation,
            principalKind: accessPrincipal.kind,
            principalId: accessPrincipal.id,
            accessIntent: input.intent ?? "grant",
            accessOrdinal: ordinal,
            accessKey: key,
          }),
      legacyUnresolved,
      createdAt: input.createdAt ?? new Date(),
    })
    .returning();
  if (!receipt) throw new Error("seedCanvasSystemOp: receipt insert failed");
  const withStep = input.withStep ?? !legacyUnresolved;
  if (!withStep) return { receipt, step: null };
  const dispatched = input.boundary === "dispatch_unknown" || input.boundary === "confirmed";
  const [step] = await db
    .insert(integrationActionReceiptSteps)
    .values({
      id: `receipt_step_${ulid()}`,
      projectId: input.projectId,
      receiptId,
      sequence: 1,
      logicalRegionKind: operation ? "canvas" : "canvas_access",
      logicalRegionId: input.bindingId,
      logicalIntentHash: "b".repeat(64),
      logicalIntent: input.logicalIntent ?? { action: operation ?? input.intent ?? "grant" },
      logicalStepKey: "c".repeat(64),
      state: input.boundary,
      providerTargetId:
        input.providerTargetId === undefined
          ? dispatched
            ? (input.target ?? input.bindingId)
            : null
          : input.providerTargetId,
      providerPayload: dispatched ? {} : null,
      providerPayloadHash: dispatched ? "d".repeat(64) : null,
      dispatchedAt: dispatched ? new Date() : null,
      confirmedAt: input.boundary === "confirmed" ? new Date() : null,
    })
    .returning();
  if (!step) throw new Error("seedCanvasSystemOp: step insert failed");
  return { receipt, step };
}

export function seedPendingCreateOp(
  db: AppDb,
  input: Omit<Parameters<typeof seedCanvasSystemOp>[1], "operation" | "boundary"> & {
    boundary?: CanvasSystemOpBoundary;
  },
) {
  return seedCanvasSystemOp(db, {
    ...input,
    operation: "create",
    boundary: input.boundary ?? "ready",
  });
}

export async function seedActiveCanvasBinding(
  db: AppDb,
  input: Readonly<{
    accountId: string;
    projectId: string;
    bindingId: string;
    documentId: string;
    documentRevisionId: string;
    accountIntegrationId: string;
    projectIntegrationId: string;
    providerScopeId: string;
    externalId: string;
    refId: string | null;
    principal: AccessPrincipal;
    generation?: number;
    bindingState?: "provisioning" | "live" | "retiring" | "cleanup_unavailable";
    mirrorStatus?: typeof slackCanvasBindingState.$inferInsert.mirrorStatus;
    conversionPhase?: typeof slackCanvasBindingState.$inferInsert.conversionPhase;
    grantBoundary?: CanvasSystemOpBoundary;
    seedGrant?: boolean;
  }>,
) {
  const [entity] = await db
    .insert(integrationEntities)
    .values({
      id: `integration_entity_${ulid()}`,
      accountId: input.accountId,
      providerScopeId: input.providerScopeId,
      accountIntegrationId: input.accountIntegrationId,
      entityKind: "document",
      externalId: input.externalId,
    })
    .returning();
  if (!entity) throw new Error("seedActiveCanvasBinding: entity insert failed");
  const [binding] = await db
    .update(documentBindings)
    .set({
      documentId: input.documentId,
      accountIntegrationId: input.accountIntegrationId,
      projectIntegrationId: input.projectIntegrationId,
      providerScopeId: input.providerScopeId,
      integrationEntityId: entity.id,
      state: input.bindingState ?? "provisioning",
      desiredDocumentRevisionId: input.documentRevisionId,
      appliedDocumentRevisionId: input.documentRevisionId,
    })
    .where(eq(documentBindings.id, input.bindingId))
    .returning();
  if (!binding) throw new Error("seedActiveCanvasBinding: binding update failed");
  const generation = input.generation ?? 1;
  const [state] = await db
    .insert(slackCanvasBindingState)
    .values({
      bindingId: input.bindingId,
      projectId: input.projectId,
      generation,
      mirrorStatus: input.mirrorStatus ?? "active",
      refId: input.refId,
      conversionPhase: input.conversionPhase,
    })
    .onConflictDoUpdate({
      target: slackCanvasBindingState.bindingId,
      set: {
        generation,
        mirrorStatus: input.mirrorStatus ?? "active",
        refId: input.refId,
        conversionPhase: input.conversionPhase,
      },
    })
    .returning();
  if (!state) throw new Error("seedActiveCanvasBinding: state upsert failed");
  const grant =
    input.seedGrant === false
      ? null
      : await seedCanvasSystemOp(db, {
          accountId: input.accountId,
          projectId: input.projectId,
          bindingId: input.bindingId,
          generation,
          boundary: input.grantBoundary ?? "confirmed",
          accountIntegrationId: input.accountIntegrationId,
          projectIntegrationId: input.projectIntegrationId,
          providerScopeId: input.providerScopeId,
          integrationEntityId: entity.id,
          target: input.externalId,
          principal: input.principal,
          intent: "grant",
        });
  return { binding, entity, state, grant };
}

export async function seedOrderedCanvasWork(
  db: AppDb,
  rows: readonly (typeof documentBindingWork.$inferInsert)[],
) {
  if (rows.length === 0) return [];
  await db.insert(documentBindingWork).values([...rows]);
  return db
    .select()
    .from(documentBindingWork)
    .where(eq(documentBindingWork.projectId, rows[0]?.projectId ?? ""))
    .orderBy(desc(documentBindingWork.nextAttemptAt), desc(documentBindingWork.id));
}
