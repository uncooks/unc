import { updateTaskPolicy } from "../helpers/fixtures";
import { runCanvasMirrorLanes, runCanvasSyncDrainLane } from "../helpers/canvas-due-work";
import { createHash } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isJsonObject, type JsonValue } from "@/lib/json-value";
import { CANVAS_DOCUMENT_KIND_NAME } from "@/lib/document-markdown";
import { splitMarkdownBlocks } from "@/lib/markdown-merge";
import {
  documentBindings,
  documentObservations,
  documents,
  integrationActionReceipts,
  integrationActionReceiptSteps,
  projectIntegrations,
  slackCanvasBindingState,
} from "@/server/db/schema";
import { runTasklessExpiry } from "@/server/scheduler/taskless-expiry";
import { canonicalSha256 } from "@/server/task-state/effective-launch";
import { mcpCreateDocument, mcpUpdateDocument } from "@/server/engine/documents";
import { prepareNormalWorkProjectParticipants } from "@/server/db/normal-work-authority";
import { lockRoutingAuthorityFences } from "@/server/integrations/routing/access-fence";
import { slackCanvasAuthorityFences } from "@/server/integrations/slack/canvas-authority";
import { withCanvasDocumentLocks } from "@/server/integrations/slack/canvas-document-lock";
import {
  allocateAccessOp,
  allocateSystemOp,
  claimBindingWork,
  canvasAccessKey,
  markBindingWork,
  ownedBindingId,
  readAccessOps,
  readSystemOps,
  releaseBindingWork,
  type SystemOp,
} from "@/server/integrations/provider-sync-storage";
import {
  canvasAccessOppositeWitness,
  canvasAccessWitnessMatches,
  readCanvasAccessInventory,
  sameCanvasPhysicalPrincipal,
  withCanvasAccessState,
} from "@/server/integrations/slack/canvas-access-entitlements";
import {
  provisionCanvasBinding,
  readCanvasMirror,
  resolveCanvasBindingHost,
} from "@/server/integrations/slack/canvas-binding-state";
import {
  canvasSemanticHash,
  canvasTitleText,
  cleanupProjectCanvasMirrors,
  clearProjectCanvasDeletionFence,
  remirrorCanvasDocument,
  renderCanvasDocument,
} from "@/server/integrations/slack/canvas-mirror";

import { mutateEditableSlackCanvas } from "@/server/integrations/slack/canvas-mutation-service";
import { pullEditableSlackCanvas } from "@/server/integrations/slack/canvas-round-trip-service";
import type {
  ProviderBindingIdentity,
  ProviderDocumentResult,
  ProviderEntityIdentity,
} from "@/server/integrations/provider-registry";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { buildMcpSession, scaffoldTask, scaffoldTaskView } from "../helpers/fixtures";
import { SlackApiError, type SlackAttemptOptions } from "@/server/integrations/slack/client";
import { loadSlackBindingContext } from "@/server/integrations/slack/access";
import { slackCoordinatesSchema } from "@/server/integrations/slack/routing-types";
import { createFakeSlackClient, type FakeSlackClient } from "../helpers/fake-slack";
import {
  readCanvasBindingRow,
  readCanvasWorkRow,
  seedActiveCanvasBinding,
  seedCanvasSystemOp,
  seedPendingCreateOp,
} from "../helpers/provider";
import { seedSlackTaskChannel, seedSlackIntegration } from "../helpers/slack";
import { createSlackCanvasImportSource, slackCoreMessage, SLACK_CORE } from "../helpers/slack-core";

type Fixture = Awaited<ReturnType<typeof seedFixture>>;

async function seedFixture(db: TestDb, suffix = "state") {
  const scaffold = await scaffoldTask(db, {
    withWorker: false,
    taskNumber: 9910,
    taskSlug: `canvas-${suffix.replaceAll("_", "-")}`.slice(0, 32),
  });
  const slack = await seedSlackIntegration(db, scaffold, {
    integration: { externalWorkspaceId: `T_${suffix.toUpperCase()}` },
  });
  await updateTaskPolicy(db, scaffold.taskId, {
    deliveryCode: "not_required",
    resultRequirement: "optional",
  });
  const channelId = `C${suffix.replaceAll(/[^a-z0-9]/gi, "").toUpperCase()}`;
  const ref = await seedSlackTaskChannel(db, scaffold, {
    channel: channelId,
    ts: "1700000000.000001",
  });
  const document = await mcpCreateDocument(
    db,
    buildMcpSession(scaffold, "coordinator", { taskDeliveryCode: "not_required" }),
    {
      title: `Canvas ${suffix}`,
      kind: CANVAS_DOCUMENT_KIND_NAME,
      body: "## Goal\n\nShip safely.",
      rationale: "Seed Canvas storage recovery.",
    },
  );
  await runCanvasSyncDrainLane(db);
  const bindingId = ownedBindingId(document.id, 1);
  await db
    .update(slackCanvasBindingState)
    .set({
      refId: ref.id,
    })
    .where(eq(slackCanvasBindingState.bindingId, bindingId));
  return { scaffold, slack, ref, document, bindingId, channelId };
}

/** Setup-only durable storage, not evidence of current Slack source admission. */
async function seedHistoricalStorageFixture(db: TestDb, suffix: string) {
  const scaffold = await scaffoldTask(db, {
    withWorker: false,
    taskNumber: 9910,
    taskSlug: `canvas-${suffix.replaceAll("_", "-")}`.slice(0, 32),
  });
  const slack = await seedSlackIntegration(db, scaffold, {
    integration: { externalWorkspaceId: `T_${suffix.toUpperCase()}` },
  });
  await updateTaskPolicy(db, scaffold.taskId, {
    deliveryCode: "not_required",
    resultRequirement: "optional",
  });
  const channelId = `C${suffix.replaceAll(/[^a-z0-9]/gi, "").toUpperCase()}`;
  const ref = await seedSlackTaskChannel(db, scaffold, {
    channel: channelId,
    ts: "1700000000.000001",
  });
  const document = await mcpCreateDocument(
    db,
    buildMcpSession(scaffold, "coordinator", { taskDeliveryCode: "not_required" }),
    {
      title: `Canvas ${suffix}`,
      kind: CANVAS_DOCUMENT_KIND_NAME,
      body: "## Goal\n\nShip safely.",
      rationale: "Seed Canvas storage recovery.",
    },
  );
  // Model a pre-create historical binding without manufacturing a provider entity.
  const [binding] = await db
    .insert(documentBindings)
    .values({
      id: ownedBindingId(document.id, 1),
      accountId: scaffold.accountId,
      projectId: scaffold.projectId,
      documentId: document.id,
      accountIntegrationId: slack.integration.id,
      projectIntegrationId: slack.binding.id,
      providerScopeId: slack.providerScopeId,
      integrationEntityId: null,
      state: "provisioning",
      origin: "owned",
      desiredDocumentRevisionId: document.revision.id,
      appliedDocumentRevisionId: null,
      creationProvenance: "historical_storage_fixture",
      lifecycleRevision: slack.integration.lifecycleRevision,
      projectBindingRevision: slack.binding.bindingRevision,
      createdByUserId: scaffold.userId,
    })
    .returning();
  if (!binding) throw new Error("historical recovery binding insert failed");
  const [state] = await db
    .insert(slackCanvasBindingState)
    .values({
      bindingId: binding.id,
      projectId: scaffold.projectId,
      generation: 1,
      mirrorStatus: "provisioning",
      refId: ref.id,
    })
    .returning();
  if (!state) throw new Error("historical recovery Slack state insert failed");
  const row = await readCanvasBindingRow(db, binding.id);
  if (!row?.state) throw new Error("historical recovery binding/state read missing");
  expect(row.binding).toMatchObject({
    id: binding.id,
    documentId: document.id,
    desiredDocumentRevisionId: document.revision.id,
    integrationEntityId: null,
    creationProvenance: "historical_storage_fixture",
  });
  expect(row.state).toMatchObject({ bindingId: binding.id, generation: 1, refId: ref.id });
  // Exercise the queued reconcile against the case's historical lifecycle overlay.
  await markBindingWork(db, {
    projectId: scaffold.projectId,
    bindingId: binding.id,
    workKind: "reconcile",
    targetVersion: document.version,
  });
  return {
    scaffold,
    slack,
    ref,
    document,
    binding: row.binding,
    state: row.state,
    bindingId: row.binding.id,
    channelId,
  };
}

/** Provision only from a signed, admitted core source on its actual started task. */
async function seedHostedFixture(db: TestDb, suffix: string) {
  const channelId = `CRECOVERY${ulid()}`;
  const messageTs = `${String(Math.floor(Date.now() / 1000))}.000001`;
  const event = slackCoreMessage({
    channel: channelId,
    ts: messageTs,
    text: `<@${SLACK_CORE.botUserId}> recover Canvas ${suffix}`,
  });
  const core = await createSlackCanvasImportSource(db, {
    event,
    fake: {
      members: { [channelId]: [SLACK_CORE.botUserId, SLACK_CORE.humanUserId] },
      replies: { [`${channelId}:${messageTs}`]: [event] },
    },
  });
  try {
    await core.startTask(core.task.id);
    const scaffold = await scaffoldTaskView(db, core.scaffold, core.task.id);
    const context = await loadSlackBindingContext(db, {
      bindingId: core.sourceAuthority.installation.projectIntegrationId,
      projectId: scaffold.projectId,
    });
    if (!context) throw new Error("hosted recovery Slack binding context missing");
    const coordinates = slackCoordinatesSchema.parse(core.sourceAuthority.channel.coordinates);
    expect(coordinates).toMatchObject({
      installationId: context.integration.id,
      channel: channelId,
      thread_ts: messageTs,
    });
    const document = await mcpCreateDocument(
      db,
      buildMcpSession(scaffold, "coordinator", { taskDeliveryCode: "not_required" }),
      {
        title: `Canvas ${suffix}`,
        kind: CANVAS_DOCUMENT_KIND_NAME,
        body: "## Goal\n\nShip safely.",
        rationale: "Seed Canvas storage recovery.",
      },
    );
    await runCanvasSyncDrainLane(db);
    const bindings = await db
      .select()
      .from(documentBindings)
      .where(
        and(
          eq(documentBindings.projectId, scaffold.projectId),
          eq(documentBindings.documentId, document.id),
          eq(documentBindings.origin, "owned"),
        ),
      );
    expect(bindings).toHaveLength(1);
    const binding = bindings[0];
    if (!binding) throw new Error("hosted recovery owned binding not provisioned");
    expect(binding).toMatchObject({
      accountId: scaffold.accountId,
      accountIntegrationId: context.integration.id,
      projectIntegrationId: context.binding.id,
      lifecycleRevision: context.integration.lifecycleRevision,
      projectBindingRevision: context.binding.bindingRevision,
      state: "provisioning",
      integrationEntityId: null,
    });
    expect(binding.providerScopeId).toEqual(expect.any(String));
    const row = await readCanvasBindingRow(db, binding.id);
    if (!row?.state) throw new Error("hosted recovery Slack Canvas state missing");
    expect(row.state).toMatchObject({
      bindingId: binding.id,
      projectId: scaffold.projectId,
      generation: 1,
      mirrorStatus: "provisioning",
    });
    expect(binding.id).toBe(ownedBindingId(document.id, row.state.generation));
    return {
      scaffold,
      context,
      sourceAuthority: core.sourceAuthority,
      coordinates,
      document,
      binding,
      state: row.state,
      bindingId: binding.id,
      dispose: () => {
        core.dispose();
      },
    };
  } catch (error) {
    core.dispose();
    throw error;
  }
}

async function seedActive(
  db: TestDb,
  fixture: Fixture,
  input: Readonly<{
    canvasId?: string;
    principal?: { kind: "channel" | "user"; id: string };
    bindingState?: "provisioning" | "live" | "retiring" | "cleanup_unavailable";
    mirrorStatus?: typeof slackCanvasBindingState.$inferInsert.mirrorStatus;
    conversionPhase?: typeof slackCanvasBindingState.$inferInsert.conversionPhase;
    seedGrant?: boolean;
  }> = {},
) {
  const principal = input.principal ?? { kind: "channel" as const, id: "C_STATE" };
  return seedActiveCanvasBinding(db, {
    accountId: fixture.scaffold.accountId,
    projectId: fixture.scaffold.projectId,
    bindingId: fixture.bindingId,
    documentId: fixture.document.id,
    documentRevisionId: fixture.document.revision.id,
    accountIntegrationId: fixture.slack.integration.id,
    projectIntegrationId: fixture.slack.binding.id,
    providerScopeId: fixture.slack.providerScopeId,
    externalId: input.canvasId ?? `F_${fixture.bindingId}`,
    refId: fixture.ref.id,
    principal,
    bindingState: input.bindingState,
    mirrorStatus: input.mirrorStatus,
    conversionPhase: input.conversionPhase,
    seedGrant: input.seedGrant,
  });
}

/** Historical entity/grant inventory on a genuinely hosted binding, not source admission. */
async function seedHostedActiveHistory(
  db: TestDb,
  fixture: Awaited<ReturnType<typeof seedHostedFixture>>,
  input: Readonly<{
    canvasId: string;
    principal: { kind: "channel" | "user"; id: string };
    bindingState?: "retiring";
    mirrorStatus?: "quarantined";
    seedGrant?: boolean;
  }>,
) {
  const providerScopeId = fixture.binding.providerScopeId;
  if (!providerScopeId) throw new Error("hosted historical inventory scope missing");
  expect(fixture.sourceAuthority.channel).toMatchObject({
    taskId: fixture.scaffold.taskId,
    privacy: "public",
    status: "active",
  });
  const active = await seedActiveCanvasBinding(db, {
    accountId: fixture.scaffold.accountId,
    projectId: fixture.scaffold.projectId,
    bindingId: fixture.bindingId,
    documentId: fixture.document.id,
    documentRevisionId: fixture.document.revision.id,
    accountIntegrationId: fixture.context.integration.id,
    projectIntegrationId: fixture.context.binding.id,
    providerScopeId,
    externalId: input.canvasId,
    refId: fixture.sourceAuthority.channel.id,
    principal: input.principal,
    bindingState: input.bindingState,
    mirrorStatus: input.mirrorStatus,
    seedGrant: input.seedGrant,
  });
  if (input.seedGrant === false) {
    expect(active.grant).toBeNull();
  } else {
    expect(active.grant?.receipt).toMatchObject({
      state: "confirmed",
      target: input.canvasId,
      documentBindingId: fixture.bindingId,
      principalKind: input.principal.kind,
      principalId: input.principal.id,
      accessIntent: "grant",
    });
  }
  return active;
}

/** Allocate a valid pending restrictive receipt under this historical fixture's real work lease. */
async function seedReadyHistoricalRevoke(
  db: TestDb,
  active: Awaited<ReturnType<typeof seedActive>>,
  principal: { kind: "channel"; id: string },
) {
  const { binding, entity, state } = active;
  if (!binding.accountIntegrationId || !binding.projectIntegrationId || !binding.providerScopeId)
    throw new Error("historical revoke credential missing");
  const work = await claimBindingWork(db, {
    bindingId: binding.id,
    workKind: "reconcile",
    token: ulid(),
  });
  if (!work?.leaseToken) throw new Error("historical revoke setup work lease missing");
  const fence = { workId: work.id, token: work.leaseToken };
  const target = {
    accountId: binding.accountId,
    projectId: binding.projectId,
    bindingId: binding.id,
    generation: state.generation,
    accountIntegrationId: binding.accountIntegrationId,
    projectIntegrationId: binding.projectIntegrationId,
    providerScopeId: binding.providerScopeId,
    integrationEntityId: entity.id,
    target: entity.externalId,
    targetKind: "external" as const,
    lifecycleRevision: binding.lifecycleRevision,
    projectBindingRevision: binding.projectBindingRevision,
  };
  try {
    return await withCanvasAccessState(
      db,
      binding,
      entity.externalId,
      async (tx, current) => {
        const witness = canvasAccessOppositeWitness(
          {
            receipt: {
              ...target,
              principalKind: principal.kind,
              principalId: principal.id,
              accessIntent: "revoke",
            },
          },
          current.inventory.operations,
        );
        const allocated = await allocateAccessOp(tx, fence, {
          target,
          principal,
          intent: "revoke",
          providerOperation: "canvases.access.delete",
          payload: { canvas_id: entity.externalId, channel_ids: [principal.id] },
          settledOppositeEffect: witness,
        });
        expect(allocated.joined).toBe(false);
        expect(allocated.op).toMatchObject({
          status: "ready",
          receipt: {
            accessIntent: "revoke",
            accessOrdinal: 1,
            providerOperation: "canvases.access.delete",
          },
          step: {
            state: "ready",
            logicalIntent: { action: "revoke", settledOppositeEffect: witness },
          },
        });
        expect(canvasAccessWitnessMatches(allocated.op, current.inventory.operations)).toBe(true);
        if (!allocated.op.step) throw new Error("historical revoke allocated step missing");
        return { receipt: allocated.op.receipt, step: allocated.op.step };
      },
      { workFence: fence, allocationFence: true },
    );
  } finally {
    expect(await releaseBindingWork(db, fence)).toBe("released");
  }
}

/** Access history is constructed under the same complete prefix as a current allocation. */
async function seedRecoveryAccessOp(
  db: TestDb,
  active: Awaited<ReturnType<typeof seedActive>>,
  input: {
    intent: "grant" | "revoke";
    principal: { kind: "channel"; id: string };
    phase: "ready" | "before_io" | "after_success";
  },
) {
  const { binding, entity, state } = active;
  if (!binding.accountIntegrationId || !binding.projectIntegrationId || !binding.providerScopeId)
    throw new Error("access recovery credential missing");
  const work = await claimBindingWork(db, {
    bindingId: binding.id,
    workKind: "reconcile",
    token: ulid(),
  });
  if (!work?.leaseToken) throw new Error("access recovery setup work lease missing");
  const fence = { workId: work.id, token: work.leaseToken };
  const target = {
    accountId: binding.accountId,
    projectId: binding.projectId,
    bindingId: binding.id,
    generation: state.generation,
    accountIntegrationId: binding.accountIntegrationId,
    projectIntegrationId: binding.projectIntegrationId,
    providerScopeId: binding.providerScopeId,
    integrationEntityId: entity.id,
    target: entity.externalId,
    targetKind: "external" as const,
    lifecycleRevision: binding.lifecycleRevision,
    projectBindingRevision: binding.projectBindingRevision,
  };
  const ordinal = input.intent === "grant" ? 0 : 1;
  const providerOperation =
    input.intent === "grant" ? "canvases.access.set" : "canvases.access.delete";
  const payload: JsonValue =
    input.intent === "grant"
      ? { canvas_id: entity.externalId, access_level: "write", channel_ids: [input.principal.id] }
      : { canvas_id: entity.externalId, channel_ids: [input.principal.id] };
  try {
    return await withCanvasAccessState(
      db,
      binding,
      entity.externalId,
      async (tx, current) => {
        const physical = {
          receipt: {
            ...target,
            principalKind: input.principal.kind,
            principalId: input.principal.id,
            accessIntent: input.intent,
          },
        };
        const predecessors = current.inventory.operations.filter((op) =>
          sameCanvasPhysicalPrincipal(physical, op),
        );
        if (input.intent === "grant") {
          expect(active.grant).toBeNull();
          expect(predecessors).toEqual([]);
        } else {
          if (!active.grant) throw new Error("access recovery predecessor grant missing");
          expect(predecessors).toHaveLength(1);
          expect(predecessors[0]).toMatchObject({
            status: "confirmed",
            step: active.grant.step,
            receipt: {
              id: active.grant.receipt.id,
              accessIntent: "grant",
              accessOrdinal: 0,
              principalKind: input.principal.kind,
              principalId: input.principal.id,
              target: entity.externalId,
            },
          });
        }
        const witness = canvasAccessOppositeWitness(physical, current.inventory.operations);
        const logicalIntent: JsonValue = {
          action: input.intent,
          settledOppositeEffect: { ...witness },
        };
        const payloadHash = await canonicalSha256(payload);
        const logicalIntentHash = await canonicalSha256(logicalIntent);
        const key = canvasAccessKey(binding.id, state.generation, input.principal, ordinal);
        let op: SystemOp;
        if (input.phase === "ready") {
          const allocated = await allocateAccessOp(tx, fence, {
            target,
            principal: input.principal,
            intent: input.intent,
            providerOperation,
            payload,
            settledOppositeEffect: witness,
          });
          expect(allocated.joined).toBe(false);
          op = allocated.op;
        } else {
          // Current-format historical uncertainty, not a real dispatch or a live claim.
          const receiptId = `receipt_${ulid()}`;
          const [receipt] = await tx
            .insert(integrationActionReceipts)
            .values({
              id: receiptId,
              accountId: target.accountId,
              projectId: target.projectId,
              accountIntegrationId: target.accountIntegrationId,
              projectIntegrationId: target.projectIntegrationId,
              providerScopeId: target.providerScopeId,
              idempotencyKey: key,
              actorKind: "system",
              providerOperation,
              target: entity.externalId,
              targetKind: "external",
              integrationEntityId: entity.id,
              documentBindingId: binding.id,
              lifecycleRevision: target.lifecycleRevision,
              accessRevision: null,
              bindingRevision: target.projectBindingRevision,
              projectBindingRevision: target.projectBindingRevision,
              documentBindingRevision: null,
              preparedPayload: payload,
              preparedPayloadHash: payloadHash,
              state: "ambiguous",
              confirmedProviderIdentity: null,
              confirmedAt: null,
              accessGeneration: state.generation,
              principalKind: input.principal.kind,
              principalId: input.principal.id,
              accessIntent: input.intent,
              accessOrdinal: ordinal,
              accessKey: key,
              legacyUnresolved: false,
              createdAt: sql`CURRENT_TIMESTAMP`,
            })
            .returning();
          if (!receipt) throw new Error("historical access receipt insert failed");
          const [step] = await tx
            .insert(integrationActionReceiptSteps)
            .values({
              id: `receipt_step_${ulid()}`,
              projectId: target.projectId,
              receiptId,
              sequence: 1,
              logicalRegionKind: "canvas_access",
              logicalRegionId: binding.id,
              logicalIntent,
              logicalIntentHash,
              logicalStepKey: await canonicalSha256([
                receiptId,
                1,
                "canvas_access",
                binding.id,
                logicalIntentHash,
              ]),
              state: "dispatch_unknown",
              providerTargetId: entity.externalId,
              providerPayload: payload,
              providerPayloadHash: payloadHash,
              dispatchedAt: sql`CURRENT_TIMESTAMP`,
              confirmedAt: null,
              dispatchToken: null,
              dispatchClaimExpiresAt: null,
              providerDispatchStartedAt: null,
              providerDispatchLeaseUntil: null,
              readBackObservationId: null,
              plannedObservationId: null,
              createdAt: sql`CURRENT_TIMESTAMP`,
            })
            .returning();
          if (!step) throw new Error("historical access step insert failed");
          op = { receipt, step, status: "dispatch_unknown" };
        }
        expect(op.receipt).toMatchObject({
          accountId: target.accountId,
          projectId: target.projectId,
          accountIntegrationId: target.accountIntegrationId,
          projectIntegrationId: target.projectIntegrationId,
          providerScopeId: target.providerScopeId,
          integrationEntityId: entity.id,
          documentBindingId: binding.id,
          targetKind: "external",
          target: entity.externalId,
          lifecycleRevision: target.lifecycleRevision,
          projectBindingRevision: target.projectBindingRevision,
          accessGeneration: state.generation,
          accessOrdinal: ordinal,
          accessKey: key,
          idempotencyKey: key,
          principalKind: input.principal.kind,
          principalId: input.principal.id,
          accessIntent: input.intent,
          providerOperation,
          preparedPayload: payload,
          preparedPayloadHash: payloadHash,
          state: "ambiguous",
          confirmedProviderIdentity: null,
          confirmedAt: null,
        });
        if (!op.step) throw new Error("access recovery step missing");
        expect(op.step).toMatchObject({
          receiptId: op.receipt.id,
          sequence: 1,
          logicalRegionKind: "canvas_access",
          logicalRegionId: binding.id,
          logicalIntent,
          logicalIntentHash,
          logicalStepKey: await canonicalSha256([
            op.receipt.id,
            1,
            "canvas_access",
            binding.id,
            logicalIntentHash,
          ]),
          state: input.phase === "ready" ? "ready" : "dispatch_unknown",
          confirmedAt: null,
          providerDispatchStartedAt: null,
          providerDispatchLeaseUntil: null,
        });
        if (input.phase === "ready") {
          expect(op.status).toBe("ready");
          expect(op.step).toMatchObject({
            providerTargetId: null,
            providerPayload: null,
            providerPayloadHash: null,
            dispatchedAt: null,
            dispatchToken: fence.token,
          });
          expect(op.step.dispatchClaimExpiresAt).toBeInstanceOf(Date);
        } else {
          expect(op.status).toBe("dispatch_unknown");
          expect(op.step).toMatchObject({
            providerTargetId: entity.externalId,
            providerPayload: payload,
            providerPayloadHash: payloadHash,
            dispatchToken: null,
            dispatchClaimExpiresAt: null,
          });
          expect(op.step.dispatchedAt).toBeInstanceOf(Date);
        }
        expect(canvasAccessWitnessMatches(op, current.inventory.operations)).toBe(true);
        return { receipt: op.receipt, step: op.step };
      },
      { workFence: fence, allocationFence: true },
    );
  } finally {
    expect(await releaseBindingWork(db, fence)).toBe("released");
  }
}

/** READY content uses the production journal identity and no provider outcome. */
async function seedReadyHostedContent(
  db: TestDb,
  active: Awaited<ReturnType<typeof seedHostedActiveHistory>>,
  input: { operation: "replace"; desiredHash: string } | { operation: "rename"; title: string },
) {
  const { binding, entity, state } = active;
  const payload: JsonValue =
    input.operation === "replace" ? { desiredHash: input.desiredHash } : { title: input.title };
  if (!binding.accountIntegrationId || !binding.projectIntegrationId || !binding.providerScopeId)
    throw new Error("hosted content credential missing");
  const work = await claimBindingWork(db, {
    bindingId: binding.id,
    workKind: "reconcile",
    token: ulid(),
  });
  if (!work?.leaseToken) throw new Error("hosted content setup work lease missing");
  const fence = { workId: work.id, token: work.leaseToken };
  const target = {
    accountId: binding.accountId,
    projectId: binding.projectId,
    bindingId: binding.id,
    generation: state.generation,
    accountIntegrationId: binding.accountIntegrationId,
    projectIntegrationId: binding.projectIntegrationId,
    providerScopeId: binding.providerScopeId,
    integrationEntityId: entity.id,
    target: entity.externalId,
    targetKind: "external" as const,
    lifecycleRevision: binding.lifecycleRevision,
    projectBindingRevision: binding.projectBindingRevision,
  };
  try {
    return await withCanvasAccessState(
      db,
      binding,
      entity.externalId,
      async (tx) => {
        const allocated = await allocateSystemOp(tx, fence, {
          target,
          operation: input.operation,
          providerOperation: "canvases.edit",
          payload,
        });
        expect(allocated.joined).toBe(false);
        expect(allocated.op).toMatchObject({
          status: "ready",
          receipt: {
            documentBindingId: binding.id,
            operation: input.operation,
            operationGeneration: 1,
            operationOrdinal: 0,
            providerOperation: "canvases.edit",
            target: entity.externalId,
            targetKind: "external",
            preparedPayload: payload,
          },
          step: { state: "ready", dispatchedAt: null },
        });
        if (!allocated.op.step) throw new Error("hosted content allocated step missing");
        expect(allocated.op.step.receiptId).toBe(allocated.op.receipt.id);
        expect(allocated.op.step.logicalIntent).toEqual({ action: input.operation });
        return { receipt: allocated.op.receipt, step: allocated.op.step };
      },
      { workFence: fence, allocationFence: true },
    );
  } finally {
    expect(await releaseBindingWork(db, fence)).toBe("released");
  }
}

/** Allocate a pending create for the actual pre-create binding, without admitting any send. */
async function seedReadyHostedCreate(
  db: TestDb,
  fixture: Awaited<ReturnType<typeof seedHostedFixture>>,
  title: string,
) {
  const { binding, state } = fixture;
  expect(binding.integrationEntityId).toBeNull();
  if (!binding.accountIntegrationId || !binding.projectIntegrationId || !binding.providerScopeId)
    throw new Error("hosted create credential missing");
  const work = await claimBindingWork(db, {
    bindingId: binding.id,
    workKind: "reconcile",
    token: ulid(),
  });
  if (!work?.leaseToken) throw new Error("hosted create setup work lease missing");
  const fence = { workId: work.id, token: work.leaseToken };
  const target = {
    accountId: binding.accountId,
    projectId: binding.projectId,
    bindingId: binding.id,
    generation: state.generation,
    accountIntegrationId: binding.accountIntegrationId,
    projectIntegrationId: binding.projectIntegrationId,
    providerScopeId: binding.providerScopeId,
    integrationEntityId: null,
    target: binding.id,
    targetKind: "binding" as const,
    lifecycleRevision: binding.lifecycleRevision,
    projectBindingRevision: binding.projectBindingRevision,
  };
  try {
    return await withCanvasAccessState(
      db,
      binding,
      null,
      async (tx) => {
        const allocated = await allocateSystemOp(tx, fence, {
          target,
          operation: "create",
          providerOperation: "canvases.create",
          payload: { title },
        });
        expect(allocated.joined).toBe(false);
        expect(allocated.op).toMatchObject({
          status: "ready",
          receipt: {
            documentBindingId: binding.id,
            operation: "create",
            operationGeneration: 1,
            operationOrdinal: 0,
            providerOperation: "canvases.create",
            target: binding.id,
            targetKind: "binding",
            integrationEntityId: null,
            confirmedProviderIdentity: null,
            preparedPayload: { title },
          },
          step: {
            state: "ready",
            dispatchedAt: null,
            providerTargetId: null,
            providerDispatchStartedAt: null,
            providerDispatchLeaseUntil: null,
          },
        });
        if (!allocated.op.step) throw new Error("hosted create allocated step missing");
        expect(allocated.op.step.receiptId).toBe(allocated.op.receipt.id);
        expect(allocated.op.step.logicalIntent).toEqual({ action: "create" });
        return { receipt: allocated.op.receipt, step: allocated.op.step };
      },
      { workFence: fence, allocationFence: true },
    );
  } finally {
    expect(await releaseBindingWork(db, fence)).toBe("released");
  }
}

async function readCleanupAttempt(
  db: TestDb,
  owner: { projectId: string; receiptId: string; stepId: string },
) {
  const step = integrationActionReceiptSteps;
  const rows = await db
    .select({
      immutable: {
        id: step.id,
        projectId: step.projectId,
        receiptId: step.receiptId,
        sequence: step.sequence,
        logicalRegionKind: step.logicalRegionKind,
        logicalRegionId: step.logicalRegionId,
        logicalIntent: step.logicalIntent,
        logicalIntentHash: step.logicalIntentHash,
        logicalStepKey: step.logicalStepKey,
        state: step.state,
        providerTargetId: step.providerTargetId,
        providerPayload: step.providerPayload,
        providerPayloadHash: step.providerPayloadHash,
        dispatchToken: step.dispatchToken,
        readBackObservationId: step.readBackObservationId,
        plannedObservationId: step.plannedObservationId,
        confirmedAt: step.confirmedAt,
        createdAt: step.createdAt,
      },
      dispatchedAt: sql<string | null>`${step.dispatchedAt}::text`,
      startedAt: sql<string | null>`${step.providerDispatchStartedAt}::text`,
      leaseUntil: sql<string | null>`${step.providerDispatchLeaseUntil}::text`,
      claimUntil: sql<string | null>`${step.dispatchClaimExpiresAt}::text`,
      claimLive: sql<boolean>`${step.dispatchClaimExpiresAt} > clock_timestamp()`,
      leaseLive: sql<boolean>`${step.providerDispatchLeaseUntil} > clock_timestamp()`,
      dispatchLag: sql<string>`(${step.dispatchedAt} - ${step.providerDispatchStartedAt})::text`,
      leaseSpan: sql<string>`(${step.providerDispatchLeaseUntil} - ${step.providerDispatchStartedAt})::text`,
      claimSpan: sql<string>`(${step.dispatchClaimExpiresAt} - ${step.dispatchedAt})::text`,
      ordered: sql<boolean>`${step.providerDispatchStartedAt} <= ${step.dispatchedAt}
        AND ${step.dispatchedAt} < ${step.providerDispatchLeaseUntil}
        AND ${step.providerDispatchLeaseUntil} < ${step.dispatchClaimExpiresAt}`,
    })
    .from(step)
    .where(
      and(
        eq(step.projectId, owner.projectId),
        eq(step.receiptId, owner.receiptId),
        eq(step.id, owner.stepId),
      ),
    );
  expect(rows).toHaveLength(1);
  const row = rows[0];
  if (
    !row?.immutable.dispatchToken ||
    !row.dispatchedAt ||
    !row.startedAt ||
    !row.leaseUntil ||
    !row.claimUntil
  )
    throw new Error("cleanup attempt owner or timing missing");
  return { ...row, token: row.immutable.dispatchToken };
}

/** Test-only elapsed ATTEMPT-window simulation, not full audit chronology or a production writer. */
async function ageCleanupAttempt(
  db: TestDb,
  before: Awaited<ReturnType<typeof readCleanupAttempt>>,
) {
  const step = integrationActionReceiptSteps;
  const aged = await db
    .update(step)
    .set({
      dispatchedAt: sql`${step.dispatchedAt} - INTERVAL '1 hour'`,
      providerDispatchStartedAt: sql`${step.providerDispatchStartedAt} - INTERVAL '1 hour'`,
      providerDispatchLeaseUntil: sql`${step.providerDispatchLeaseUntil} - INTERVAL '1 hour'`,
      dispatchClaimExpiresAt: sql`${step.dispatchClaimExpiresAt} - INTERVAL '1 hour'`,
    })
    .where(
      and(
        eq(step.projectId, before.immutable.projectId),
        eq(step.receiptId, before.immutable.receiptId),
        eq(step.id, before.immutable.id),
        eq(step.state, "dispatch_unknown"),
        eq(step.dispatchToken, before.token),
        sql`${step.dispatchedAt}::text = ${before.dispatchedAt}`,
        sql`${step.providerDispatchStartedAt}::text = ${before.startedAt}`,
        sql`${step.providerDispatchLeaseUntil}::text = ${before.leaseUntil}`,
        sql`${step.dispatchClaimExpiresAt}::text = ${before.claimUntil}`,
      ),
    )
    .returning({ id: step.id });
  expect(aged).toEqual([{ id: before.immutable.id }]);
  const after = await readCleanupAttempt(db, {
    projectId: before.immutable.projectId,
    receiptId: before.immutable.receiptId,
    stepId: before.immutable.id,
  });
  expect(after).toMatchObject({ claimLive: false, leaseLive: false, ordered: true });
  expect(after.immutable).toEqual(before.immutable);
  expect([after.dispatchLag, after.leaseSpan, after.claimSpan]).toEqual([
    before.dispatchLag,
    before.leaseSpan,
    before.claimSpan,
  ]);
}

function sweepDeps(client: FakeSlackClient, now = new Date(Date.now() + 120_000)) {
  return {
    now: () => now,
    clientFactory: () => client,
    postMessage: () =>
      Promise.resolve({ status: "posted" as const, ts: "1.1", mentionScope: "none" as const }),
  };
}

function createRecoveryClient(
  options: Parameters<typeof createFakeSlackClient>[0] = {},
  initial?: { title: string; markdown: string },
): FakeSlackClient {
  const client = createFakeSlackClient(options);
  let title = initial?.title ?? options.canvasTitle ?? "Untitled";
  let markdown = initial?.markdown ?? "";
  const create = client.canvasesCreate.bind(client);
  client.canvasesCreate = async (input, attempt) => {
    const result = await create(input, attempt);
    title = input.title;
    markdown = input.document_content.markdown;
    return result;
  };
  const edit = client.canvasesEdit.bind(client);
  client.canvasesEdit = async (input, attempt) => {
    await edit(input, attempt);
    for (const change of input.changes) {
      if (change.operation === "rename") {
        title = change.title_content.markdown.replace(/\\(.)/g, "$1");
      } else if (change.operation === "replace" && change.section_id === undefined) {
        markdown = change.document_content.markdown;
      }
    }
  };
  client.canvasesDownloadHtml = (input) => {
    client.calls.push({ method: "canvases.download", args: input });
    const escape = (value: string) =>
      value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    const blocks = splitMarkdownBlocks(markdown)
      .map((block, index) => {
        const heading = /^(#{1,6})\s+(.*)$/.exec(block);
        if (heading) {
          const level = Math.min(heading[1]?.length ?? 1, 6);
          return `<h${String(level)} id="S_${String(index)}">${escape(heading[2] ?? "")}</h${String(level)}>`;
        }
        return `<p id="S_${String(index)}">${escape(block).replace(/\n/g, "<br>")}</p>`;
      })
      .join("");
    return Promise.resolve({
      html: `<html><body><h1 id="S_TITLE">${escape(title)}</h1>${blocks}</body></html>`,
      title,
    });
  };
  return client;
}

function dispatchRecoveryAttempt<T>(
  attempt: SlackAttemptOptions | undefined,
  send: (forwarded: SlackAttemptOptions) => Promise<T>,
): Promise<T> {
  if (!attempt?.dispatch) throw new Error("hosted recovery provider attempt missing");
  attempt.signal?.throwIfAborted();
  // The fake initiates the same send once; it must not recursively dispatch it.
  const forwarded = { ...attempt, dispatch: undefined };
  return attempt.dispatch(() => send(forwarded));
}

/** Deliberately ported physical-I/O cases use the production synchronous send boundary. */
function createDispatchedRecoveryClient(
  options: Parameters<typeof createFakeSlackClient>[0] = {},
  initial?: { title: string; markdown: string },
): FakeSlackClient {
  const client = createRecoveryClient(options, initial);
  const create = client.canvasesCreate.bind(client);
  client.canvasesCreate = (input, attempt) =>
    dispatchRecoveryAttempt(attempt, (forwarded) => create(input, forwarded));
  const edit = client.canvasesEdit.bind(client);
  client.canvasesEdit = (input, attempt) =>
    dispatchRecoveryAttempt(attempt, (forwarded) => edit(input, forwarded));
  const grant = client.canvasesAccessSet.bind(client);
  client.canvasesAccessSet = (input, attempt) =>
    dispatchRecoveryAttempt(attempt, (forwarded) => grant(input, forwarded));
  const revoke = client.canvasesAccessDelete.bind(client);
  client.canvasesAccessDelete = (input, attempt) =>
    dispatchRecoveryAttempt(attempt, (forwarded) => revoke(input, forwarded));
  const remove = client.canvasesDelete.bind(client);
  client.canvasesDelete = (input, attempt) =>
    dispatchRecoveryAttempt(attempt, (forwarded) => remove(input, forwarded));
  const info = client.filesInfoCanvas.bind(client);
  client.filesInfoCanvas = (input, attempt) =>
    dispatchRecoveryAttempt(attempt, (forwarded) => info(input, forwarded));
  const download = client.canvasesDownloadHtml.bind(client);
  client.canvasesDownloadHtml = (input, attempt) =>
    dispatchRecoveryAttempt(attempt, (forwarded) => download(input, forwarded));
  const lookup = client.canvasesSectionsLookup.bind(client);
  client.canvasesSectionsLookup = (input, attempt) =>
    dispatchRecoveryAttempt(attempt, (forwarded) => lookup(input, forwarded));
  return client;
}

async function sweep(db: TestDb, client: FakeSlackClient, count = 1) {
  const base = Date.now() + 120_000;
  for (let index = 0; index < count; index += 1) {
    await runCanvasMirrorLanes(db, sweepDeps(client, new Date(base + index * 120_000)));
  }
}

function remoteDocument(input: {
  title: string;
  body: string;
  token: string;
  scope: ProviderBindingIdentity;
  entity: ProviderEntityIdentity;
}): ProviderDocumentResult {
  const blocks = splitMarkdownBlocks(input.body).map((markdown, index) => ({
    id: `S_${String(index + 1)}`,
    tag: markdown.startsWith("#") ? "h2" : "p",
    markdown,
  }));
  const fingerprint = createHash("sha256")
    .update(JSON.stringify({ title: input.title, blocks }))
    .digest("hex");
  return {
    scope: input.scope,
    entity: input.entity,
    providerActorExternalId: "U_REMOTE",
    providerRevisionToken: input.token,
    attribution: "untrusted_provider_data",
    data: {
      title: input.title,
      markdown: input.body,
      exactFingerprint: input.token,
      semanticFingerprint: fingerprint,
      blocks,
      losses: [],
      unresolvedContainers: false,
    },
  };
}

describe("post-migration Canvas storage recovery", () => {
  let db: TestDb;
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];

  beforeEach(async () => {
    ({ db, pglite } = await createTestDatabase());
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await destroyTestDatabase(pglite);
  });

  it("keeps an editable binding out of provisioning and supports pull then mutation", async () => {
    const fixture = await seedHistoricalStorageFixture(db, "editable");
    const active = await seedActive(db, fixture, {
      canvasId: "F_EDITABLE",
      bindingState: "live",
      conversionPhase: "editable",
    });
    const initialBlocks = splitMarkdownBlocks(fixture.document.body).map((markdown, index) => ({
      id: `S_INITIAL_${String(index + 1)}`,
      tag: markdown.startsWith("#") ? "h2" : "p",
      markdown,
    }));
    const [observation] = await db
      .insert(documentObservations)
      .values({
        id: "observation-storage-editable",
        projectId: fixture.scaffold.projectId,
        number: 9910,
        bindingId: fixture.bindingId,
        documentId: fixture.document.id,
        documentRevisionId: fixture.document.revision.id,
        providerRevisionToken: "editable-initial",
        providerContentHash: "editable-initial",
        providerMetadata: {
          exactFingerprint: "editable-initial",
          semanticFingerprint: "editable-initial",
          blocks: initialBlocks,
          losses: [],
          unresolvedContainers: false,
        },
        cause: "canvas_mirror_conversion",
        observedAt: new Date(),
        verifiedCurrentAt: new Date(),
        availability: "available",
      })
      .returning();
    if (!observation) throw new Error("missing editable observation");
    await db
      .update(documentBindings)
      .set({ currentObservationId: observation.id, nextPullAt: new Date() })
      .where(eq(documentBindings.id, fixture.bindingId));

    const mirrorClient = createDispatchedRecoveryClient();
    await sweep(db, mirrorClient);
    expect(mirrorClient.callsTo("canvases.create")).toHaveLength(0);
    expect(mirrorClient.callsTo("canvases.access.set")).toHaveLength(0);

    const remoteTitle = fixture.document.title;
    let remoteBody = "## Goal\n\nA human changed Slack.";
    let remoteToken = "editable-human-change";
    const snapshot = (input: { scope: ProviderBindingIdentity; entity: ProviderEntityIdentity }) =>
      remoteDocument({
        ...input,
        title: remoteTitle,
        body: remoteBody,
        token: remoteToken,
      });
    const read = (
      input: { scope: ProviderBindingIdentity; entity: ProviderEntityIdentity },
      attempt?: SlackAttemptOptions,
    ) => dispatchRecoveryAttempt(attempt, () => Promise.resolve(snapshot(input)));
    const pulled = await pullEditableSlackCanvas(
      db,
      {
        projectId: fixture.scaffold.projectId,
        documentId: fixture.document.id,
        force: true,
        actor: { kind: "system" },
      },
      { readDocument: read },
    );
    expect(pulled).toMatchObject({ kind: "content_changed" });
    if (pulled.kind === "busy" || pulled.kind === "not_provider_backed") {
      throw new Error("editable pull did not load the Canvas");
    }
    const mutate = (
      input: {
        scope: ProviderBindingIdentity;
        entity: ProviderEntityIdentity;
        mutation: JsonValue;
      },
      attempt?: SlackAttemptOptions,
    ) =>
      dispatchRecoveryAttempt(attempt, () => {
        if (!isJsonObject(input.mutation)) throw new Error("invalid mutation fixture");
        remoteBody = "## Goal\n\nRound-tripped from unc.";
        remoteToken = "editable-unc-change";
        return Promise.resolve(snapshot(input));
      });
    await expect(
      mutateEditableSlackCanvas(
        db,
        {
          projectId: fixture.scaffold.projectId,
          documentId: fixture.document.id,
          baseRevisionId: pulled.documentRevisionId,
          baseObservationId: pulled.observationId,
          commandId: "storage-editable-round-trip",
          proposed: { title: remoteTitle, body: "## Goal\n\nRound-tripped from unc." },
          actor: { kind: "user", userId: fixture.scaffold.userId },
        },
        { readDocument: read, mutateDocument: mutate },
      ),
    ).resolves.toMatchObject({ kind: "saved" });
    expect(active.binding.state).toBe("live");
  });

  it("provisions an eligible row and parks a binding whose only integration is disabled", async () => {
    const eligible = await seedHostedFixture(db, "eligible");
    const client = createDispatchedRecoveryClient({ canvasId: "F_ELIGIBLE" });
    try {
      await sweep(db, client, 4);
      expect(client.callsTo("canvases.create")).toHaveLength(1);
      expect(client.callsTo("canvases.access.set")).toHaveLength(1);
    } finally {
      eligible.dispose();
    }

    const ineligible = await seedHostedFixture(db, "ineligible");
    try {
      await db
        .update(projectIntegrations)
        .set({ disabledAt: new Date(), disabledReason: "revoked" })
        .where(eq(projectIntegrations.id, ineligible.context.binding.id));
      const before = client.calls.length;
      await sweep(db, client, 2);
      expect(client.calls).toHaveLength(before);
      expect(await readCanvasBindingRow(db, ineligible.bindingId)).toMatchObject({
        binding: { state: "provisioning" },
        state: { mirrorStatus: "cleanup_unavailable" },
      });
    } finally {
      ineligible.dispose();
    }
  });

  it("revives a parked binding when its integration is reinstalled", async () => {
    const fixture = await seedHostedFixture(db, "reinstalled");
    try {
      await db
        .update(projectIntegrations)
        .set({ disabledAt: new Date(), disabledReason: "revoked" })
        .where(eq(projectIntegrations.id, fixture.context.binding.id));
      const client = createDispatchedRecoveryClient({ canvasId: "F_REINSTALLED" });
      await sweep(db, client, 2);
      expect(client.calls).toHaveLength(0);
      expect(await readCanvasBindingRow(db, fixture.bindingId)).toMatchObject({
        binding: { state: "provisioning" },
        state: { mirrorStatus: "cleanup_unavailable" },
      });

      // A reinstall re-enables the same installation; the reprobe finds it live.
      await db
        .update(projectIntegrations)
        .set({ disabledAt: null, disabledReason: null })
        .where(eq(projectIntegrations.id, fixture.context.binding.id));
      const reprobe = Date.now() + 25 * 60 * 60 * 1_000;
      for (let index = 0; index < 4; index += 1) {
        await runCanvasMirrorLanes(db, sweepDeps(client, new Date(reprobe + index * 120_000)));
      }
      expect(client.callsTo("canvases.create")).toHaveLength(1);
      expect(client.callsTo("canvases.access.set")).toHaveLength(1);
      expect(await readCanvasBindingRow(db, fixture.bindingId)).toMatchObject({
        binding: { state: "live" },
      });
    } finally {
      fixture.dispose();
    }
  });

  it("supersedes a pending create and quarantines it as ambiguous without redispatch", async () => {
    const fixture = await seedHostedFixture(db, "pending-create");
    try {
      await seedPendingCreateOp(db, {
        accountId: fixture.scaffold.accountId,
        projectId: fixture.scaffold.projectId,
        bindingId: fixture.bindingId,
        generation: 1,
        boundary: "dispatch_unknown",
        accountIntegrationId: fixture.context.integration.id,
        projectIntegrationId: fixture.context.binding.id,
        providerScopeId: fixture.binding.providerScopeId,
        integrationEntityId: null,
        preparedPayload: { title: fixture.document.title },
      });
      const client = createDispatchedRecoveryClient();
      await sweep(db, client);
      expect(client.callsTo("canvases.create")).toHaveLength(0);
      const [create] = await readSystemOps(db, {
        projectId: fixture.scaffold.projectId,
        bindingId: fixture.bindingId,
        generation: 1,
      });
      expect(create?.status).toBe("superseded");
      expect((await readCanvasMirror(db, fixture.document.id)).mirror?.status).toBe(
        "ambiguous_create",
      );
    } finally {
      fixture.dispose();
    }
  });

  it("expires an ambiguous Canvas create after its leases and never repeats the create", async () => {
    const fixture = await seedHostedFixture(db, "expired-create");
    try {
      const now = new Date();
      const lease = new Date(now.getTime() + 60_000);
      const { receipt, step } = await seedPendingCreateOp(db, {
        accountId: fixture.scaffold.accountId,
        projectId: fixture.scaffold.projectId,
        bindingId: fixture.bindingId,
        generation: 1,
        boundary: "dispatch_unknown",
        accountIntegrationId: fixture.context.integration.id,
        projectIntegrationId: fixture.context.binding.id,
        providerScopeId: fixture.binding.providerScopeId,
        integrationEntityId: null,
        preparedPayload: { title: fixture.document.title },
        createdAt: new Date(now.getTime() - 24 * 3600_000),
      });
      if (!step) throw new Error("create step missing");
      await db
        .update(integrationActionReceiptSteps)
        .set({
          providerDispatchStartedAt: now,
          providerDispatchLeaseUntil: lease,
        })
        .where(eq(integrationActionReceiptSteps.id, step.id));
      const tables = ["integration_action_receipts"];
      expect(await runTasklessExpiry(db, { tables, now })).toMatchObject({ deleted: 0 });
      await markBindingWork(db, {
        projectId: fixture.scaffold.projectId,
        bindingId: fixture.bindingId,
        workKind: "reconcile",
        targetVersion: fixture.document.version,
      });
      const token = ulid();
      const work = await claimBindingWork(db, {
        bindingId: fixture.bindingId,
        workKind: "reconcile",
        token,
      });
      if (!work) throw new Error("reconcile work missing");
      const afterStepLease = new Date(lease.getTime() + 1);
      expect(await runTasklessExpiry(db, { tables, now: afterStepLease })).toMatchObject({
        deleted: 0,
      });
      await releaseBindingWork(db, { workId: work.id, token });
      expect(await runTasklessExpiry(db, { tables, now: afterStepLease })).toMatchObject({
        deleted: 1,
      });
      expect(
        await db
          .select()
          .from(integrationActionReceipts)
          .where(eq(integrationActionReceipts.id, receipt.id)),
      ).toEqual([]);
      expect(await readCanvasBindingRow(db, fixture.bindingId)).toMatchObject({
        state: { mirrorStatus: "ambiguous_create" },
      });

      await db
        .update(projectIntegrations)
        .set({ disabledAt: now, disabledReason: "revoked" })
        .where(eq(projectIntegrations.id, fixture.context.binding.id));
      const client = createDispatchedRecoveryClient();
      await sweep(db, client);
      expect(await readCanvasBindingRow(db, fixture.bindingId)).toMatchObject({
        state: { mirrorStatus: "ambiguous_create" },
      });

      await db
        .update(projectIntegrations)
        .set({ disabledAt: null, disabledReason: null })
        .where(eq(projectIntegrations.id, fixture.context.binding.id));
      await runCanvasMirrorLanes(db, sweepDeps(client, new Date(now.getTime() + 25 * 3600_000)));
      expect(client.callsTo("canvases.create")).toHaveLength(0);
      expect((await readCanvasMirror(db, fixture.document.id)).mirror?.status).toBe(
        "ambiguous_create",
      );
    } finally {
      fixture.dispose();
    }
  });

  it("leaves quarantined content alone until remirror deletes and recreates it", async () => {
    const fixture = await seedHostedFixture(db, "quarantined");
    try {
      const active = await seedHostedActiveHistory(db, fixture, {
        canvasId: "F_QUARANTINED_STORAGE",
        principal: { kind: "channel", id: "C_STATE" },
        mirrorStatus: "quarantined",
      });
      expect(active.state.refId).toBe(fixture.sourceAuthority.channel.id);
      expect(active.state.mirrorStatus).toBe("quarantined");
      const client = createDispatchedRecoveryClient({ canvasId: "F_REMIRRORED" });
      await sweep(db, client);
      expect(client.callsTo("canvases.edit")).toHaveLength(0);
      await expect(
        remirrorCanvasDocument(db, fixture.scaffold.projectId, fixture.document.id, {
          clientFactory: () => client,
        }),
      ).resolves.toBe("restarted");
      expect(client.callsTo("canvases.delete")).toHaveLength(1);
      await sweep(db, client, 4);
      expect(client.callsTo("canvases.create")).toHaveLength(1);
    } finally {
      fixture.dispose();
    }
  });

  it.each([
    ["channel", "C_LEDGER_OLD"],
    ["user", "U_LEDGER_OLD"],
  ] as const)(
    "confirms a %s ledger revoke before dispatching the replacement grant",
    async (oldKind, oldId) => {
      const fixture = await seedHostedFixture(db, `grant-${oldKind}`);
      try {
        await seedHostedActiveHistory(db, fixture, {
          canvasId: `F_GRANT_${oldKind.toUpperCase()}`,
          principal: { kind: oldKind, id: oldId },
        });
        await markBindingWork(db, {
          projectId: fixture.scaffold.projectId,
          bindingId: fixture.bindingId,
          workKind: "reconcile",
          targetVersion: fixture.document.version,
        });
        const client = createDispatchedRecoveryClient(
          {},
          { title: fixture.document.title, markdown: fixture.document.body },
        );
        await sweep(db, client, 4);
        expect(client.callsTo("canvases.access.delete")).toHaveLength(1);
        expect(client.callsTo("canvases.access.set")).toHaveLength(1);
        expect(
          client.calls.findIndex((call) => call.method === "canvases.access.delete"),
        ).toBeLessThan(client.calls.findIndex((call) => call.method === "canvases.access.set"));
        const access = await readAccessOps(db, {
          projectId: fixture.scaffold.projectId,
          bindingId: fixture.bindingId,
        });
        expect(
          access.find(
            (op) => op.receipt.principalKind === oldKind && op.receipt.accessIntent === "revoke",
          )?.status,
        ).toBe("confirmed");
      } finally {
        fixture.dispose();
      }
    },
  );

  it("keeps a null-scope orphan offline and uses its legacy grant for forced cleanup audit", async () => {
    const fixture = await seedHistoricalStorageFixture(db, "null-scope");
    await db
      .update(documentBindings)
      .set({
        accountIntegrationId: null,
        projectIntegrationId: null,
        providerScopeId: null,
        integrationEntityId: null,
        state: "cleanup_unavailable",
        failureCode: "integration_missing",
      })
      .where(eq(documentBindings.id, fixture.bindingId));
    await db
      .update(slackCanvasBindingState)
      .set({
        mirrorStatus: "cleanup_unavailable",
        orphanCanvasId: "F_ORPHAN_STORAGE",
      })
      .where(eq(slackCanvasBindingState.bindingId, fixture.bindingId));
    await seedCanvasSystemOp(db, {
      accountId: fixture.scaffold.accountId,
      projectId: fixture.scaffold.projectId,
      bindingId: fixture.bindingId,
      generation: 1,
      boundary: "confirmed",
      target: "F_ORPHAN_STORAGE",
      principal: { kind: "channel", id: "C_ORPHAN_STORAGE" },
      intent: "grant",
      legacyUnresolved: true,
      withStep: false,
    });
    const client = createFakeSlackClient();
    await sweep(db, client);
    expect(client.calls).toHaveLength(0);
    await expect(
      cleanupProjectCanvasMirrors(db, fixture.scaffold.projectId, {
        clientFactory: () => client,
      }),
    ).rejects.toMatchObject({ disposition: "permanent" });
    await expect(
      cleanupProjectCanvasMirrors(db, fixture.scaffold.projectId, {
        clientFactory: () => client,
        forceAbandon: true,
      }),
    ).resolves.toMatchObject({
      abandoned: [
        expect.objectContaining({
          canvasId: "F_ORPHAN_STORAGE",
          grantedPrincipals: [{ kind: "channel", id: "C_ORPHAN_STORAGE" }],
        }),
      ],
    });
    expect(client.calls).toHaveLength(0);
  });

  it("recovers project deletion cleanup from crashes after Slack accepted the revoke and the delete", async () => {
    const fixture = await seedHistoricalStorageFixture(db, "delete-crash");
    await seedActive(db, fixture, {
      canvasId: "F_DELETE_CRASH",
      principal: { kind: "channel", id: "C_DELETE_CRASH" },
    });
    const ids = { projectId: fixture.scaffold.projectId, bindingId: fixture.bindingId };
    const client = createDispatchedRecoveryClient();
    // Slack applies the call, then the process dies before recording it.
    const crashAfter = <T>(call: () => Promise<T>) =>
      call().then(() => Promise.reject(new Error("worker crashed")));
    const revoke = client.canvasesAccessDelete.bind(client);
    const remove = client.canvasesDelete.bind(client);
    client.canvasesAccessDelete = (input, attempt) => crashAfter(() => revoke(input, attempt));
    client.canvasesDelete = (input, attempt) => crashAfter(() => remove(input, attempt));
    const cleanup = () =>
      cleanupProjectCanvasMirrors(db, fixture.scaffold.projectId, {
        clientFactory: () => client,
      });
    const revokes = async () =>
      (await readAccessOps(db, ids)).filter((op) => op.receipt.accessIntent === "revoke");
    const deletes = async () =>
      (await readSystemOps(db, ids)).filter((op) => op.receipt.operation === "delete");

    await expect(cleanup()).rejects.toMatchObject({ disposition: "transient" });
    expect((await revokes()).map((op) => op.step?.state)).toEqual(["dispatch_unknown"]);
    expect(await deletes()).toHaveLength(0);
    expect(client.callsTo("canvases.access.delete")).toHaveLength(1);
    expect(client.callsTo("canvases.delete")).toHaveLength(0);
    const [originalRevoke] = await revokes();
    if (!originalRevoke?.step) throw new Error("original crashed revoke step missing");
    const attemptOwner = {
      projectId: fixture.scaffold.projectId,
      receiptId: originalRevoke.receipt.id,
      stepId: originalRevoke.step.id,
    };
    const originalAttempt = await readCleanupAttempt(db, attemptOwner);
    expect(originalAttempt).toMatchObject({ claimLive: true, leaseLive: true, ordered: true });
    await clearProjectCanvasDeletionFence(db, fixture.scaffold.projectId);

    client.canvasesAccessDelete = revoke;
    // A new deletion owner cannot steal this still-live unknown access attempt.
    await expect(cleanup()).rejects.toMatchObject({ disposition: "transient" });
    expect(await readCleanupAttempt(db, attemptOwner)).toEqual(originalAttempt);
    expect((await revokes()).map((op) => op.receipt)).toEqual([originalRevoke.receipt]);
    expect((await revokes()).map((op) => [op.status, op.step?.state])).toEqual([
      ["dispatch_unknown", "dispatch_unknown"],
    ]);
    expect(await deletes()).toHaveLength(0);
    expect(client.callsTo("canvases.access.delete")).toHaveLength(1);
    expect(client.callsTo("canvases.delete")).toHaveLength(0);
    await clearProjectCanvasDeletionFence(db, fixture.scaffold.projectId);

    // The crashed fake request is settled before simulating elapsed ownership and HTTP budgets.
    await ageCleanupAttempt(db, originalAttempt);
    expect((await revokes()).map((op) => op.receipt)).toEqual([originalRevoke.receipt]);
    expect(client.callsTo("canvases.access.delete")).toHaveLength(1);
    expect(client.callsTo("canvases.delete")).toHaveLength(0);
    await expect(cleanup()).rejects.toMatchObject({ disposition: "transient" });
    expect((await revokes()).map((op) => [op.status, op.step?.state])).toEqual([
      ["confirmed", "confirmed"],
    ]);
    expect((await deletes()).map((op) => op.step?.state)).toEqual(["dispatch_unknown"]);
    expect(client.callsTo("canvases.access.delete")).toHaveLength(2);
    expect(client.callsTo("canvases.delete")).toHaveLength(1);
    await clearProjectCanvasDeletionFence(db, fixture.scaffold.projectId);

    // The Canvas is already gone when the retry sends the delete again.
    client.canvasesDelete = async (input, attempt) => {
      await remove(input, attempt);
      throw new SlackApiError("canvases.delete", "canvas_not_found");
    };
    await expect(cleanup()).resolves.toEqual({ deleted: 1, abandoned: [] });
    expect((await revokes()).map((op) => op.status)).toEqual(["confirmed"]);
    expect((await deletes()).map((op) => [op.status, op.step?.state])).toEqual([
      ["confirmed", "confirmed"],
    ]);
    expect(client.callsTo("canvases.access.delete")).toHaveLength(2);
    expect(client.callsTo("canvases.delete")).toHaveLength(2);

    // Local deletion failed after the remote cleanup: a later retry calls
    // nothing and allocates nothing.
    await clearProjectCanvasDeletionFence(db, fixture.scaffold.projectId);
    await expect(cleanup()).resolves.toEqual({ deleted: 1, abandoned: [] });
    expect(await revokes()).toHaveLength(1);
    expect(await deletes()).toHaveLength(1);
    expect(client.calls.map((call) => call.method)).toEqual([
      "canvases.access.delete",
      "canvases.access.delete",
      "canvases.delete",
      "canvases.delete",
    ]);
  });

  it("commits grant_unknown before recovering the original unknown conversion grant", async () => {
    const fixture = await seedHostedFixture(db, "conversion-marker");
    try {
      const principal = { kind: "channel" as const, id: fixture.coordinates.channel };
      const active = await seedHostedActiveHistory(db, fixture, {
        canvasId: "F_CONVERSION_MARKER",
        principal,
        seedGrant: false,
      });
      // Eligible historical UNKNOWN inventory is not evidence of an earlier physical send.
      const original = await seedRecoveryAccessOp(db, active, {
        intent: "grant",
        principal,
        phase: "before_io",
      });
      const client = createDispatchedRecoveryClient(
        {},
        {
          title: canvasTitleText(fixture.document.title),
          markdown: renderCanvasDocument(fixture.document.body),
        },
      );
      const evidence: { marker: boolean; observation: boolean; originalUnknown: boolean }[] = [];
      const grant = client.canvasesAccessSet.bind(client);
      client.canvasesAccessSet = async (input, attempt) => {
        // accessWriter has committed its fences; actual attempt.dispatch has not begun.
        const row = await readCanvasBindingRow(db, fixture.bindingId);
        const ops = await readAccessOps(db, {
          projectId: fixture.scaffold.projectId,
          bindingId: fixture.bindingId,
        });
        const [document] = await db
          .select()
          .from(documents)
          .where(eq(documents.id, fixture.document.id));
        const observations = await db
          .select()
          .from(documentObservations)
          .where(eq(documentObservations.bindingId, fixture.bindingId));
        evidence.push({
          marker:
            row?.state?.conversionPhase === "grant_unknown" &&
            row.state.generation === active.state.generation &&
            row.binding.id === fixture.bindingId,
          observation: observations.some(
            (observation) =>
              observation.id === row?.state?.conversionObservationId &&
              observation.id === row.binding.currentObservationId &&
              observation.documentId === fixture.document.id &&
              observation.documentRevisionId === document?.currentRevisionId &&
              observation.cause === "canvas_conversion" &&
              observation.availability === "available",
          ),
          originalUnknown:
            ops.length === 1 &&
            ops[0]?.receipt.id === original.receipt.id &&
            ops[0].step?.id === original.step.id &&
            ops[0].status === "dispatch_unknown",
        });
        return grant(input, attempt);
      };
      await sweep(db, client, 3);
      expect(evidence).toEqual([{ marker: true, observation: true, originalUnknown: true }]);
      expect(client.callsTo("canvases.access.set")).toHaveLength(1);
      expect(client.callsTo("canvases.access.delete")).toHaveLength(0);
      expect(client.callsTo("canvases.create")).toHaveLength(0);
      expect(client.callsTo("canvases.edit")).toHaveLength(0);
      const inventory = await readCanvasAccessInventory(
        db,
        active.binding,
        active.entity.externalId,
      );
      expect(inventory.operations).toHaveLength(1);
      const recovered = inventory.operations[0];
      if (!recovered?.step) throw new Error("conversion marker original grant missing");
      expect(recovered.status).toBe("confirmed");
      expect(recovered.receipt.id === original.receipt.id).toBe(true);
      expect(recovered.step.id === original.step.id).toBe(true);
      expect(recovered.receipt).toMatchObject({
        state: "confirmed",
        accessGeneration: active.state.generation,
        accessOrdinal: 0,
        accessIntent: "grant",
        preparedPayload: original.receipt.preparedPayload,
        preparedPayloadHash: original.receipt.preparedPayloadHash,
      });
      expect(recovered.step).toMatchObject({
        state: "confirmed",
        logicalIntent: original.step.logicalIntent,
        logicalIntentHash: original.step.logicalIntentHash,
        providerPayload: original.receipt.preparedPayload,
        providerPayloadHash: original.receipt.preparedPayloadHash,
      });
      expect(recovered.step.providerTargetId === active.entity.externalId).toBe(true);
      expect(canvasAccessWitnessMatches(recovered, inventory.operations)).toBe(true);
      expect(inventory.effectiveAccess).toHaveLength(1);
      expect(inventory.effectiveAccess[0]).toMatchObject({
        principal,
        confirmed: true,
        unresolved: false,
        revoked: false,
      });
      const row = await readCanvasBindingRow(db, fixture.bindingId);
      expect(row?.binding.state).toBe("live");
      expect(row?.state?.conversionPhase).toBe("editable");
      const [document] = await db
        .select()
        .from(documents)
        .where(eq(documents.id, fixture.document.id));
      const observations = await db
        .select()
        .from(documentObservations)
        .where(eq(documentObservations.bindingId, fixture.bindingId));
      expect(
        observations.some(
          (observation) =>
            observation.id === row?.binding.currentObservationId &&
            observation.documentRevisionId === document?.currentRevisionId &&
            observation.availability === "available",
        ),
      ).toBe(true);
    } finally {
      fixture.dispose();
    }
  });

  it("retains the original unknown conversion grant after an accepted response is lost", async () => {
    const fixture = await seedHostedFixture(db, "conversion-response-loss");
    try {
      const principal = { kind: "channel" as const, id: fixture.coordinates.channel };
      const active = await seedHostedActiveHistory(db, fixture, {
        canvasId: "F_CONVERSION_RESPONSE_LOSS",
        principal,
        seedGrant: false,
      });
      const client = createDispatchedRecoveryClient(
        {},
        {
          title: canvasTitleText(fixture.document.title),
          markdown: renderCanvasDocument(fixture.document.body),
        },
      );
      const responseLoss: { lost: boolean } = { lost: false };
      const grant = client.canvasesAccessSet.bind(client);
      client.canvasesAccessSet = async (input, attempt) => {
        await grant(input, attempt);
        if (!responseLoss.lost) {
          responseLoss.lost = true;
          // Actual dispatch and provider acceptance complete before local confirmation can run.
          throw new Error("conversion grant response lost");
        }
      };
      const snapshots: { op: SystemOp; attempt: Awaited<ReturnType<typeof readCleanupAttempt>> }[] =
        [];
      const base = Date.now() + 120_000;
      for (let index = 0; index < 3; index += 1) {
        await runCanvasMirrorLanes(db, sweepDeps(client, new Date(base + index * 120_000)));
        const ops = await readAccessOps(db, {
          projectId: fixture.scaffold.projectId,
          bindingId: fixture.bindingId,
        });
        if (responseLoss.lost) {
          expect(ops).toHaveLength(1);
          const op = ops[0];
          if (!op?.step) throw new Error("response-loss original conversion grant missing");
          const attempt = await readCleanupAttempt(db, {
            projectId: fixture.scaffold.projectId,
            receiptId: op.receipt.id,
            stepId: op.step.id,
          });
          snapshots.push({ op, attempt });
          expect(client.callsTo("canvases.access.set")).toHaveLength(1);
          expect(op.status).toBe("dispatch_unknown");
          expect(op.receipt.state).toBe("ambiguous");
          expect(op.step.state).toBe("dispatch_unknown");
          expect(attempt).toMatchObject({ claimLive: true, leaseLive: true, ordered: true });
          const row = await readCanvasBindingRow(db, fixture.bindingId);
          expect(row?.state?.conversionPhase).toBe("grant_unknown");
          expect(row?.binding.state).toBe("provisioning");
          expect(row?.binding.creationProvenance).toBe("slack_canvas_mirror_conversion");
          expect(row?.state?.conversionObservationId).toEqual(expect.any(String));
          const observations = await db
            .select()
            .from(documentObservations)
            .where(eq(documentObservations.bindingId, fixture.bindingId));
          expect(
            observations.some(
              (observation) =>
                observation.id === row?.state?.conversionObservationId &&
                observation.id === row.binding.currentObservationId &&
                observation.documentRevisionId === fixture.document.revision.id &&
                observation.cause === "canvas_conversion" &&
                observation.availability === "available",
            ),
          ).toBe(true);
          const inventory = await readCanvasAccessInventory(
            db,
            active.binding,
            active.entity.externalId,
          );
          expect(inventory.effectiveAccess.some((entry) => entry.confirmed)).toBe(false);
          expect(canvasAccessWitnessMatches(op, inventory.operations)).toBe(true);
        }
      }
      expect(responseLoss.lost).toBe(true);
      expect(snapshots.length).toBeGreaterThan(1);
      const original = snapshots[0];
      if (!original?.op.step) throw new Error("response-loss first settled snapshot missing");
      for (const snapshot of snapshots) {
        expect(snapshot.op.receipt.id === original.op.receipt.id).toBe(true);
        expect(snapshot.op.step?.id === original.op.step.id).toBe(true);
        expect(snapshot.op.receipt.accessOrdinal).toBe(0);
        expect(snapshot.op.receipt.accessGeneration).toBe(active.state.generation);
        expect(
          snapshot.op.receipt.preparedPayloadHash === original.op.receipt.preparedPayloadHash,
        ).toBe(true);
        expect(snapshot.op.step?.logicalIntentHash === original.op.step.logicalIntentHash).toBe(
          true,
        );
        expect(snapshot.op.step?.providerTargetId === active.entity.externalId).toBe(true);
        expect(
          snapshot.op.step?.providerPayloadHash === original.op.receipt.preparedPayloadHash,
        ).toBe(true);
        expect(snapshot.attempt).toEqual(original.attempt);
      }
      expect(client.callsTo("canvases.access.set")).toHaveLength(1);
      expect(client.callsTo("canvases.access.delete")).toHaveLength(0);
      expect(client.callsTo("canvases.create")).toHaveLength(0);
      expect(client.callsTo("canvases.edit")).toHaveLength(0);
      // No expiry is simulated: eventual SAME-original recovery is a separate historical boundary.
    } finally {
      fixture.dispose();
    }
  });

  it("does not make a conversion editable when access.set returns without dispatch", async () => {
    const fixture = await seedHostedFixture(db, "conversion-no-dispatch");
    try {
      const principal = { kind: "channel" as const, id: fixture.coordinates.channel };
      const active = await seedHostedActiveHistory(db, fixture, {
        canvasId: "F_CONVERSION_NO_DISPATCH",
        principal,
        seedGrant: false,
      });
      const client = createDispatchedRecoveryClient(
        {},
        {
          title: canvasTitleText(fixture.document.title),
          markdown: renderCanvasDocument(fixture.document.body),
        },
      );
      const methodEntries: {
        input: Parameters<FakeSlackClient["canvasesAccessSet"]>[0];
        hasDispatch: boolean;
      }[] = [];
      client.canvasesAccessSet = (input, attempt): Promise<void> => {
        methodEntries.push({ input, hasDispatch: typeof attempt?.dispatch === "function" });
        // Incomplete adapter success is deliberately NOT a provider send or grant proof.
        return Promise.resolve();
      };
      const snapshots: SystemOp[] = [];
      const base = Date.now() + 120_000;
      for (let index = 0; index < 3; index += 1) {
        await runCanvasMirrorLanes(db, sweepDeps(client, new Date(base + index * 120_000)));
        expect(client.callsTo("canvases.access.set")).toHaveLength(0);
        if (methodEntries.length > 0) {
          const ops = await readAccessOps(db, {
            projectId: fixture.scaffold.projectId,
            bindingId: fixture.bindingId,
          });
          expect(ops).toHaveLength(1);
          const op = ops[0];
          if (!op?.step) throw new Error("no-dispatch original conversion grant missing");
          snapshots.push(op);
          expect(op.status).toBe("dispatch_unknown");
          expect(op.receipt.state).toBe("ambiguous");
          expect(op.step.state).toBe("dispatch_unknown");
          expect(op.receipt.confirmedAt).toBeNull();
          expect(op.step.confirmedAt).toBeNull();
          const row = await readCanvasBindingRow(db, fixture.bindingId);
          expect(row?.state?.conversionPhase).toBe("grant_unknown");
          expect(row?.binding.state).toBe("provisioning");
          expect(row?.binding.creationProvenance).toBe("slack_canvas_mirror_conversion");
          expect(row?.state?.conversionObservationId).toEqual(expect.any(String));
          const observations = await db
            .select()
            .from(documentObservations)
            .where(eq(documentObservations.bindingId, fixture.bindingId));
          expect(
            observations.some(
              (observation) =>
                observation.id === row?.state?.conversionObservationId &&
                observation.id === row.binding.currentObservationId &&
                observation.documentRevisionId === fixture.document.revision.id &&
                observation.cause === "canvas_conversion" &&
                observation.availability === "available",
            ),
          ).toBe(true);
          const inventory = await readCanvasAccessInventory(
            db,
            active.binding,
            active.entity.externalId,
          );
          expect(inventory.effectiveAccess.some((entry) => entry.confirmed)).toBe(false);
          expect(canvasAccessWitnessMatches(op, inventory.operations)).toBe(true);
        }
      }
      expect(methodEntries.length).toBeGreaterThan(0);
      expect(
        methodEntries.every(
          (entry) =>
            entry.hasDispatch &&
            entry.input.canvas_id === active.entity.externalId &&
            entry.input.access_level === "write" &&
            entry.input.channel_ids?.length === 1 &&
            entry.input.channel_ids[0] === principal.id,
        ),
      ).toBe(true);
      expect(snapshots.length).toBeGreaterThan(1);
      const original = snapshots[0];
      if (!original?.step) throw new Error("no-dispatch first settled snapshot missing");
      for (const op of snapshots) {
        expect(op.receipt.id === original.receipt.id).toBe(true);
        expect(op.step?.id === original.step.id).toBe(true);
        expect(op.receipt.accessOrdinal).toBe(0);
        expect(op.receipt.accessGeneration).toBe(active.state.generation);
        expect(op.receipt.preparedPayloadHash === original.receipt.preparedPayloadHash).toBe(true);
        expect(op.step?.logicalIntentHash === original.step.logicalIntentHash).toBe(true);
      }
      expect(client.callsTo("canvases.access.set")).toHaveLength(0);
      expect(client.callsTo("canvases.access.delete")).toHaveLength(0);
      expect(client.callsTo("canvases.create")).toHaveLength(0);
      expect(client.callsTo("canvases.edit")).toHaveLength(0);
    } finally {
      fixture.dispose();
    }
  });

  it("resumes a pending legacy revoke without allocating a conflicting receipt", async () => {
    const fixture = await seedHistoricalStorageFixture(db, "legacy-revoke");
    const active = await seedActive(db, fixture, {
      canvasId: "F_LEGACY_REVOKE",
      principal: { kind: "channel", id: "C_LEGACY_OLD" },
    });
    const pending = await seedReadyHistoricalRevoke(db, active, {
      kind: "channel",
      id: "C_LEGACY_OLD",
    });
    const client = createDispatchedRecoveryClient();
    await sweep(db, client, 4);
    expect(client.callsTo("canvases.access.delete")).toHaveLength(1);
    const ops = await readAccessOps(db, {
      projectId: fixture.scaffold.projectId,
      bindingId: fixture.bindingId,
    });
    expect(ops.filter((op) => op.receipt.accessIntent === "revoke")).toHaveLength(1);
    expect(ops.find((op) => op.receipt.accessIntent === "revoke")?.status).toBe("confirmed");
    const recovered = ops.find((op) => op.receipt.accessIntent === "revoke");
    expect(recovered?.receipt.id).toBe(pending.receipt.id);
    expect(recovered?.step?.id).toBe(pending.step.id);
  });
});

const operations = ["create", "replace", "rename", "grant", "revoke", "delete"] as const;
const recoveryCases = ["ready", "before_io", "after_success"] as const;

async function recoverHostedCreate(db: TestDb, phase: (typeof recoveryCases)[number]) {
  const fixture = await seedHostedFixture(db, `create-${phase}`);
  try {
    const desiredTitle = canvasTitleText(fixture.document.title);
    const desiredMarkdown = renderCanvasDocument(fixture.document.body);
    const seededOp =
      phase === "ready"
        ? await seedReadyHostedCreate(db, fixture, desiredTitle)
        : await seedCanvasSystemOp(db, {
            accountId: fixture.scaffold.accountId,
            projectId: fixture.scaffold.projectId,
            bindingId: fixture.bindingId,
            generation: 1,
            boundary: "dispatch_unknown",
            accountIntegrationId: fixture.context.integration.id,
            projectIntegrationId: fixture.context.binding.id,
            providerScopeId: fixture.binding.providerScopeId,
            integrationEntityId: null,
            target: fixture.bindingId,
            operation: "create",
            preparedPayload: { title: desiredTitle },
            logicalIntent: {
              action: "create",
              title: fixture.document.title,
              markdown: fixture.document.body,
            },
          });
    if (!seededOp.step) throw new Error("create recovery seeded step missing");
    if (phase !== "ready") {
      // Historical unknown inventory cannot prove a fresh send or a known remote Canvas ID.
      expect(seededOp.receipt).toMatchObject({
        providerOperation: "canvases.create",
        target: fixture.bindingId,
        targetKind: "external",
        integrationEntityId: null,
        confirmedProviderIdentity: null,
      });
      expect(seededOp.step).toMatchObject({
        state: "dispatch_unknown",
        providerTargetId: fixture.bindingId,
        providerPayload: {},
        dispatchToken: null,
        dispatchClaimExpiresAt: null,
        providerDispatchStartedAt: null,
        providerDispatchLeaseUntil: null,
      });
    }
    await markBindingWork(db, {
      projectId: fixture.scaffold.projectId,
      bindingId: fixture.bindingId,
      workKind: "reconcile",
      targetVersion: fixture.document.version,
    });
    const client = createDispatchedRecoveryClient(
      phase === "ready" ? { canvasId: "F_RECOVERED_CREATE" } : {},
      { title: desiredTitle, markdown: desiredMarkdown },
    );
    await sweep(db, client, 3);
    expect(client.callsTo("canvases.create")).toHaveLength(phase === "ready" ? 1 : 0);
    const rows = await readSystemOps(db, {
      projectId: fixture.scaffold.projectId,
      bindingId: fixture.bindingId,
      generation: 1,
    });
    const seeded = rows.find((op) => op.receipt.id === seededOp.receipt.id);
    const expectedStatus = phase === "ready" ? "confirmed" : "superseded";
    expect(seeded?.status).toBe(expectedStatus);
    expect(seeded?.step).toMatchObject({ id: seededOp.step.id, state: expectedStatus });
    if (phase === "ready") {
      expect(seeded?.receipt.confirmedProviderIdentity).toBe("F_RECOVERED_CREATE");
    } else {
      expect((await readCanvasMirror(db, fixture.document.id)).mirror?.status).toBe(
        "ambiguous_create",
      );
    }
  } finally {
    fixture.dispose();
  }
}

async function recoverHostedReplace(db: TestDb, phase: (typeof recoveryCases)[number]) {
  const fixture = await seedHostedFixture(db, `replace-${phase}`);
  try {
    const active = await seedHostedActiveHistory(db, fixture, {
      canvasId: `F_REPLACE_${phase.toUpperCase()}`,
      principal: { kind: "channel", id: fixture.coordinates.channel },
    });
    const desiredTitle = canvasTitleText(fixture.document.title);
    const desiredMarkdown = renderCanvasDocument(fixture.document.body);
    const desiredHash = canvasSemanticHash(desiredMarkdown);
    const seededOp =
      phase === "ready"
        ? await seedReadyHostedContent(db, active, { operation: "replace", desiredHash })
        : await seedCanvasSystemOp(db, {
            accountId: fixture.scaffold.accountId,
            projectId: fixture.scaffold.projectId,
            bindingId: fixture.bindingId,
            generation: 1,
            boundary: "dispatch_unknown",
            accountIntegrationId: fixture.context.integration.id,
            projectIntegrationId: fixture.context.binding.id,
            providerScopeId: fixture.binding.providerScopeId,
            integrationEntityId: active.entity.id,
            target: active.entity.externalId,
            operation: "replace",
            preparedPayload: { desiredHash },
            logicalIntent: {
              action: "replace",
              title: fixture.document.title,
              markdown: fixture.document.body,
            },
          });
    if (!seededOp.step) throw new Error("replace recovery seeded step missing");
    if (phase !== "ready") {
      // Legacy read-back inventory, not evidence of a currently in-flight provider attempt.
      expect(seededOp.receipt.providerOperation).toBe("canvases.replace");
      expect(seededOp.step).toMatchObject({
        state: "dispatch_unknown",
        dispatchToken: null,
        dispatchClaimExpiresAt: null,
        providerDispatchStartedAt: null,
        providerDispatchLeaseUntil: null,
      });
    }
    await markBindingWork(db, {
      projectId: fixture.scaffold.projectId,
      bindingId: fixture.bindingId,
      workKind: "reconcile",
      targetVersion: fixture.document.version,
    });
    const client = createDispatchedRecoveryClient(
      { canvasId: "F_RECOVERED_CREATE" },
      {
        title: desiredTitle,
        markdown: phase === "after_success" ? desiredMarkdown : "Old body.",
      },
    );
    await sweep(db, client, 3);
    expect(client.callsTo("canvases.edit")).toHaveLength(phase === "after_success" ? 0 : 1);
    const rows = await readSystemOps(db, {
      projectId: fixture.scaffold.projectId,
      bindingId: fixture.bindingId,
      generation: 1,
    });
    const seeded = rows.find((op) => op.receipt.id === seededOp.receipt.id);
    expect(seeded?.status).toBe(phase === "before_io" ? "superseded" : "confirmed");
    expect(seeded?.step?.id).toBe(seededOp.step.id);
    if (phase === "before_io") {
      expect(
        rows.some((op) => op.receipt.operation === "replace" && op.status === "confirmed"),
      ).toBe(true);
      expect(
        rows.find((op) => op.receipt.operation === "replace" && op.status === "confirmed")?.receipt
          .providerOperation,
      ).toBe("canvases.edit");
    }
  } finally {
    fixture.dispose();
  }
}

async function recoverHostedRename(db: TestDb, phase: (typeof recoveryCases)[number]) {
  const fixture = await seedHostedFixture(db, `rename-${phase}`);
  try {
    const active = await seedHostedActiveHistory(db, fixture, {
      canvasId: `F_RENAME_${phase.toUpperCase()}`,
      principal: { kind: "channel", id: fixture.coordinates.channel },
    });
    const desiredTitle = canvasTitleText(fixture.document.title);
    const desiredMarkdown = renderCanvasDocument(fixture.document.body);
    const seededOp =
      phase === "ready"
        ? await seedReadyHostedContent(db, active, { operation: "rename", title: desiredTitle })
        : await seedCanvasSystemOp(db, {
            accountId: fixture.scaffold.accountId,
            projectId: fixture.scaffold.projectId,
            bindingId: fixture.bindingId,
            generation: 1,
            boundary: "dispatch_unknown",
            accountIntegrationId: fixture.context.integration.id,
            projectIntegrationId: fixture.context.binding.id,
            providerScopeId: fixture.binding.providerScopeId,
            integrationEntityId: active.entity.id,
            target: active.entity.externalId,
            operation: "rename",
            preparedPayload: { title: desiredTitle },
            logicalIntent: {
              action: "rename",
              title: fixture.document.title,
              markdown: fixture.document.body,
            },
          });
    if (!seededOp.step) throw new Error("rename recovery seeded step missing");
    if (phase !== "ready") {
      // Legacy read-back inventory, not evidence of a currently in-flight provider attempt.
      expect(seededOp.receipt.providerOperation).toBe("canvases.rename");
      expect(seededOp.step).toMatchObject({
        state: "dispatch_unknown",
        dispatchToken: null,
        dispatchClaimExpiresAt: null,
        providerDispatchStartedAt: null,
        providerDispatchLeaseUntil: null,
      });
    }
    await markBindingWork(db, {
      projectId: fixture.scaffold.projectId,
      bindingId: fixture.bindingId,
      workKind: "reconcile",
      targetVersion: fixture.document.version,
    });
    const client = createDispatchedRecoveryClient(
      { canvasId: "F_RECOVERED_CREATE" },
      {
        title: phase === "after_success" ? desiredTitle : "Old title",
        markdown: desiredMarkdown,
      },
    );
    await sweep(db, client, 3);
    expect(client.callsTo("canvases.edit")).toHaveLength(phase === "after_success" ? 0 : 1);
    const rows = await readSystemOps(db, {
      projectId: fixture.scaffold.projectId,
      bindingId: fixture.bindingId,
      generation: 1,
    });
    const seeded = rows.find((op) => op.receipt.id === seededOp.receipt.id);
    const expectedStatus = phase === "before_io" ? "superseded" : "confirmed";
    expect(seeded?.status).toBe(expectedStatus);
    expect(seeded?.step).toMatchObject({ id: seededOp.step.id, state: expectedStatus });
    if (phase === "before_io") {
      expect(
        rows.some((op) => op.receipt.operation === "rename" && op.status === "confirmed"),
      ).toBe(true);
      const replacement = rows.find(
        (op) => op.receipt.operation === "rename" && op.status === "confirmed",
      );
      expect(replacement?.receipt.id).not.toBe(seededOp.receipt.id);
      expect(replacement?.receipt.providerOperation).toBe("canvases.edit");
    }
  } finally {
    fixture.dispose();
  }
}

/** Restrictive cleanup recovers stored history without admitting a current source. */
async function recoverHistoricalDelete(db: TestDb, phase: (typeof recoveryCases)[number]) {
  const fixture = await seedHistoricalStorageFixture(db, `delete-${phase}`);
  const principal = { kind: "channel" as const, id: fixture.channelId };
  const active = await seedActive(db, fixture, {
    canvasId: `F_DELETE_${phase.toUpperCase()}`,
    principal,
    bindingState: "retiring",
  });
  expect(active.grant?.receipt).toMatchObject({
    state: "confirmed",
    target: active.entity.externalId,
    documentBindingId: fixture.bindingId,
    principalKind: principal.kind,
    principalId: principal.id,
    accessIntent: "grant",
  });
  const seededOp = await seedCanvasSystemOp(db, {
    accountId: fixture.scaffold.accountId,
    projectId: fixture.scaffold.projectId,
    bindingId: fixture.bindingId,
    generation: 1,
    boundary: phase === "ready" ? "ready" : "dispatch_unknown",
    accountIntegrationId: fixture.slack.integration.id,
    projectIntegrationId: fixture.slack.binding.id,
    providerScopeId: fixture.slack.providerScopeId,
    integrationEntityId: active.entity.id,
    target: active.entity.externalId,
    operation: "delete",
    preparedPayload: { canvas_id: active.entity.externalId },
    logicalIntent: {
      action: "delete",
      title: fixture.document.title,
      markdown: fixture.document.body,
    },
  });
  if (!seededOp.step) throw new Error("delete recovery seeded step missing");
  expect(seededOp.receipt).toMatchObject({
    providerOperation: "canvases.delete",
    targetKind: "external",
    target: active.entity.externalId,
  });
  if (phase !== "ready") {
    // Historical unknown metadata is not a live provider request or a simulated crash.
    expect(seededOp.step).toMatchObject({
      state: "dispatch_unknown",
      dispatchToken: null,
      dispatchClaimExpiresAt: null,
      providerDispatchStartedAt: null,
      providerDispatchLeaseUntil: null,
    });
  }
  await markBindingWork(db, {
    projectId: fixture.scaffold.projectId,
    bindingId: fixture.bindingId,
    workKind: "cleanup",
    targetVersion: fixture.document.version,
  });
  const client = createDispatchedRecoveryClient(
    { canvasId: "F_RECOVERED_CREATE" },
    {
      title: canvasTitleText(fixture.document.title),
      markdown: renderCanvasDocument(fixture.document.body),
    },
  );
  await sweep(db, client, 3);
  expect(client.callsTo("canvases.delete")).toHaveLength(1);
  const rows = await readSystemOps(db, {
    projectId: fixture.scaffold.projectId,
    bindingId: fixture.bindingId,
    generation: 1,
  });
  const seeded = rows.find((op) => op.receipt.id === seededOp.receipt.id);
  expect(seeded?.status).toBe("confirmed");
  expect(seeded?.step).toMatchObject({ id: seededOp.step.id, state: "confirmed" });
  expect((await readCanvasBindingRow(db, fixture.bindingId))?.binding.state).toBe("removed");
}

async function recoverHostedGrant(db: TestDb, phase: (typeof recoveryCases)[number]) {
  const fixture = await seedHostedFixture(db, `grant-${phase}`);
  try {
    const principal = { kind: "channel" as const, id: fixture.coordinates.channel };
    const active = await seedHostedActiveHistory(db, fixture, {
      canvasId: `F_GRANT_${phase.toUpperCase()}`,
      principal,
      seedGrant: false,
    });
    expect(active.binding.state).toBe("provisioning");
    const seededOp = await seedRecoveryAccessOp(db, active, { intent: "grant", principal, phase });
    await markBindingWork(db, {
      projectId: fixture.scaffold.projectId,
      bindingId: fixture.bindingId,
      workKind: "reconcile",
      targetVersion: fixture.document.version,
    });
    const client = createDispatchedRecoveryClient(
      { canvasId: "F_RECOVERED_CREATE" },
      {
        title: canvasTitleText(fixture.document.title),
        markdown: renderCanvasDocument(fixture.document.body),
      },
    );
    const snapshots: JsonValue[] = [];
    if (phase === "ready") {
      await sweep(db, client, 3);
    } else {
      const receiptAliases = new Map([[seededOp.receipt.id, "original"]]);
      const stepAliases = new Map([[seededOp.step.id, "original"]]);
      const alias = (aliases: Map<string, string>, id: string) => {
        const known = aliases.get(id);
        if (known) return known;
        const next = `new_${String(aliases.size)}`;
        aliases.set(id, next);
        return next;
      };
      const base = Date.now() + 120_000;
      for (let index = 0; index < 3; index += 1) {
        await runCanvasMirrorLanes(db, sweepDeps(client, new Date(base + index * 120_000)));
        try {
          const row = await readCanvasBindingRow(db, fixture.bindingId);
          const inventory = await readCanvasAccessInventory(
            db,
            active.binding,
            active.entity.externalId,
          );
          snapshots.push({
            sweep: index + 1,
            conversionPhase: row?.state?.conversionPhase ?? null,
            bindingState: row?.binding.state ?? null,
            mirrorStatus: row?.state?.mirrorStatus ?? null,
            cumulativeAccessSetCalls: client.callsTo("canvases.access.set").length,
            operations: inventory.operations.map((op) => ({
              receipt: alias(receiptAliases, op.receipt.id),
              step: op.step ? alias(stepAliases, op.step.id) : null,
              originalReceipt: op.receipt.id === seededOp.receipt.id,
              originalStep: op.step?.id === seededOp.step.id,
              ownBinding: op.receipt.documentBindingId === fixture.bindingId,
              generation: op.receipt.accessGeneration,
              ordinal: op.receipt.accessOrdinal,
              intent: op.receipt.accessIntent,
              status: op.status,
              receiptState: op.receipt.state,
              stepState: op.step?.state ?? null,
              samePhysicalPrincipal: sameCanvasPhysicalPrincipal(seededOp, op),
              method:
                op.receipt.providerOperation === "canvases.access.set" ||
                op.receipt.providerOperation === "canvases.access.delete"
                  ? op.receipt.providerOperation
                  : "other",
              preparedPayloadHashMatchesOriginal:
                op.receipt.preparedPayloadHash === seededOp.receipt.preparedPayloadHash,
              providerPayloadHashMatchesPrepared:
                op.step?.providerPayloadHash === op.receipt.preparedPayloadHash,
              providerTargetMatches: op.step?.providerTargetId === active.entity.externalId,
              logicalIntentHashMatchesOriginal:
                op.step?.logicalIntentHash === seededOp.step.logicalIntentHash,
              witnessMatches: canvasAccessWitnessMatches(op, inventory.operations),
            })),
            effectiveAccess: inventory.effectiveAccess.map((entry) => ({
              samePhysicalPrincipal:
                entry.accountId === active.binding.accountId &&
                entry.accountIntegrationId === active.binding.accountIntegrationId &&
                entry.providerScopeId === active.binding.providerScopeId &&
                entry.target === active.entity.externalId &&
                entry.principal.kind === principal.kind &&
                entry.principal.id === principal.id,
              confirmed: entry.confirmed,
              unresolved: entry.unresolved,
              revoked: entry.revoked,
              outstanding: entry.outstanding,
              receipts: entry.operations.map((op) => alias(receiptAliases, op.receipt.id)),
            })),
          });
        } catch {
          // Failure observation must not replace the original count assertion.
          snapshots.push({ sweep: index + 1, diagnosticUnavailable: true });
        }
      }
    }
    if (phase !== "ready" && client.callsTo("canvases.access.set").length !== 1) {
      console.error("canvas_unknown_grant_recovery_failed", JSON.stringify({ phase, snapshots }));
    }
    expect(client.callsTo("canvases.access.set")).toHaveLength(1);
    const rows = await readAccessOps(db, {
      projectId: fixture.scaffold.projectId,
      bindingId: fixture.bindingId,
    });
    const seeded = rows.find((op) => op.receipt.id === seededOp.receipt.id);
    expect(seeded?.status).toBe("confirmed");
    expect(seeded?.step).toMatchObject({
      id: seededOp.step.id,
      receiptId: seededOp.receipt.id,
      state: "confirmed",
      logicalIntent: seededOp.step.logicalIntent,
      providerTargetId: active.entity.externalId,
      providerPayload: seededOp.receipt.preparedPayload,
      providerPayloadHash: seededOp.receipt.preparedPayloadHash,
    });
  } finally {
    fixture.dispose();
  }
}

/** Restrictive access recovery retains the old principal without any current source. */
async function recoverHistoricalRevoke(db: TestDb, phase: (typeof recoveryCases)[number]) {
  const fixture = await seedHistoricalStorageFixture(db, `revoke-${phase}`);
  const principal = { kind: "channel" as const, id: "C_RECOVERY_OLD" };
  const active = await seedActive(db, fixture, {
    canvasId: `F_REVOKE_${phase.toUpperCase()}`,
    principal,
    bindingState: "provisioning",
  });
  expect(active.binding.state).toBe("provisioning");
  if (!active.grant) throw new Error("historical revoke grant missing");
  expect(active.grant.receipt).toMatchObject({
    state: "confirmed",
    accessIntent: "grant",
    accessOrdinal: 0,
    principalKind: principal.kind,
    principalId: principal.id,
    target: active.entity.externalId,
  });
  const seededOp = await seedRecoveryAccessOp(db, active, { intent: "revoke", principal, phase });
  await markBindingWork(db, {
    projectId: fixture.scaffold.projectId,
    bindingId: fixture.bindingId,
    workKind: "reconcile",
    targetVersion: fixture.document.version,
  });
  const client = createDispatchedRecoveryClient(
    { canvasId: "F_RECOVERED_CREATE" },
    {
      title: canvasTitleText(fixture.document.title),
      markdown: renderCanvasDocument(fixture.document.body),
    },
  );
  await sweep(db, client, 3);
  expect(client.callsTo("canvases.access.delete")).toHaveLength(1);
  const rows = await readAccessOps(db, {
    projectId: fixture.scaffold.projectId,
    bindingId: fixture.bindingId,
  });
  const seeded = rows.find((op) => op.receipt.id === seededOp.receipt.id);
  expect(seeded?.status).toBe("confirmed");
  expect(seeded?.step).toMatchObject({
    id: seededOp.step.id,
    receiptId: seededOp.receipt.id,
    state: "confirmed",
    logicalIntent: seededOp.step.logicalIntent,
    providerTargetId: active.entity.externalId,
    providerPayload: seededOp.receipt.preparedPayload,
    providerPayloadHash: seededOp.receipt.preparedPayloadHash,
  });
  const predecessor = rows.find((op) => op.receipt.id === active.grant?.receipt.id);
  expect(predecessor).toMatchObject({
    status: "confirmed",
    receipt: { ...active.grant.receipt, accessProjected: true },
    step: active.grant.step,
  });
}

const hostedOperationRecovery: Partial<
  Record<
    (typeof operations)[number],
    (db: TestDb, phase: (typeof recoveryCases)[number]) => Promise<void>
  >
> = {
  create: recoverHostedCreate,
  replace: recoverHostedReplace,
  rename: recoverHostedRename,
  grant: recoverHostedGrant,
  revoke: recoverHistoricalRevoke,
  delete: recoverHistoricalDelete,
};

describe("Canvas operation recovery boundaries", () => {
  let db: TestDb;
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];

  beforeEach(async () => {
    ({ db, pglite } = await createTestDatabase());
  });

  afterEach(async () => {
    await destroyTestDatabase(pglite);
  });

  it.each(
    operations.flatMap((operation) => recoveryCases.map((phase) => [operation, phase] as const)),
  )("recovers %s from %s", async (operation, phase) => {
    const recoverHosted = hostedOperationRecovery[operation];
    if (recoverHosted) {
      await recoverHosted(db, phase);
      return;
    }
    const fixture = await seedFixture(db, `${operation}-${phase}`);
    const isCreate = operation === "create";
    const activePrincipal =
      operation === "revoke"
        ? { kind: "channel" as const, id: "C_RECOVERY_OLD" }
        : { kind: "channel" as const, id: fixture.channelId };
    const active = isCreate
      ? null
      : await seedActive(db, fixture, {
          canvasId: `F_${operation.toUpperCase()}_${phase.toUpperCase()}`,
          principal: activePrincipal,
          bindingState: operation === "delete" ? "retiring" : "provisioning",
          seedGrant: operation !== "grant",
        });
    const boundary = phase === "ready" ? "ready" : "dispatch_unknown";
    const target = active?.entity.externalId ?? fixture.bindingId;
    const desiredTitle = canvasTitleText(fixture.document.title);
    const desiredMarkdown = renderCanvasDocument(fixture.document.body);
    const principal = {
      kind: "channel" as const,
      id: activePrincipal.id,
    };
    const payload: JsonValue =
      operation === "create"
        ? { title: desiredTitle }
        : operation === "rename"
          ? { title: desiredTitle }
          : operation === "replace"
            ? { desiredHash: canvasSemanticHash(desiredMarkdown) }
            : { canvas_id: target };
    const seededOp =
      operation === "grant" || operation === "revoke"
        ? await seedCanvasSystemOp(db, {
            accountId: fixture.scaffold.accountId,
            projectId: fixture.scaffold.projectId,
            bindingId: fixture.bindingId,
            generation: 1,
            boundary,
            accountIntegrationId: fixture.slack.integration.id,
            projectIntegrationId: fixture.slack.binding.id,
            providerScopeId: fixture.slack.providerScopeId,
            integrationEntityId: active?.entity.id ?? null,
            target,
            principal,
            intent: operation,
            ordinal: operation === "revoke" ? 1 : 0,
            preparedPayload: payload,
          })
        : await seedCanvasSystemOp(db, {
            accountId: fixture.scaffold.accountId,
            projectId: fixture.scaffold.projectId,
            bindingId: fixture.bindingId,
            generation: 1,
            boundary,
            accountIntegrationId: fixture.slack.integration.id,
            projectIntegrationId: fixture.slack.binding.id,
            providerScopeId: fixture.slack.providerScopeId,
            integrationEntityId: active?.entity.id ?? null,
            target,
            operation,
            preparedPayload: payload,
            logicalIntent: {
              action: operation,
              title: fixture.document.title,
              markdown: fixture.document.body,
            },
          });
    await markBindingWork(db, {
      projectId: fixture.scaffold.projectId,
      bindingId: fixture.bindingId,
      workKind: operation === "delete" ? "cleanup" : "reconcile",
      targetVersion: fixture.document.version,
    });

    const remoteApplied = phase === "after_success";
    const initialTitle = operation === "rename" && !remoteApplied ? "Old title" : desiredTitle;
    const initialMarkdown =
      operation === "replace" && !remoteApplied ? "Old body." : desiredMarkdown;
    const client = createRecoveryClient(
      { canvasId: "F_RECOVERED_CREATE" },
      { title: initialTitle, markdown: initialMarkdown },
    );
    await sweep(db, client, 3);
    const method =
      operation === "create"
        ? "canvases.create"
        : operation === "replace" || operation === "rename"
          ? "canvases.edit"
          : operation === "grant"
            ? "canvases.access.set"
            : operation === "revoke"
              ? "canvases.access.delete"
              : "canvases.delete";
    const expectedCalls =
      operation === "create" && phase !== "ready"
        ? 0
        : (operation === "replace" || operation === "rename") && remoteApplied
          ? 0
          : 1;
    expect(client.callsTo(method)).toHaveLength(expectedCalls);
    const rows =
      operation === "grant" || operation === "revoke"
        ? await readAccessOps(db, {
            projectId: fixture.scaffold.projectId,
            bindingId: fixture.bindingId,
          })
        : await readSystemOps(db, {
            projectId: fixture.scaffold.projectId,
            bindingId: fixture.bindingId,
            generation: 1,
          });
    const seeded = rows.find((op) => op.receipt.id === seededOp.receipt.id);
    const superseded =
      (operation === "create" && phase !== "ready") ||
      ((operation === "replace" || operation === "rename") && phase === "before_io");
    expect(seeded?.status).toBe(superseded ? "superseded" : "confirmed");
    if (superseded && operation !== "create") {
      expect(
        rows.some((op) => op.receipt.operation === operation && op.status === "confirmed"),
      ).toBe(true);
    }
    if (operation === "delete") {
      expect((await readCanvasBindingRow(db, fixture.bindingId))?.binding.state).toBe("removed");
    }
  });

  it("confirms revoke before grant and settles an ambiguous retiring delete before replacement", async () => {
    const fixture = await seedHostedFixture(db, "retiring-delete");
    try {
      const active = await seedHostedActiveHistory(db, fixture, {
        canvasId: "F_RETIRING_DELETE",
        principal: { kind: "channel", id: "C_RETIRING" },
        bindingState: "retiring",
      });
      await seedCanvasSystemOp(db, {
        accountId: fixture.scaffold.accountId,
        projectId: fixture.scaffold.projectId,
        bindingId: fixture.bindingId,
        generation: 1,
        boundary: "dispatch_unknown",
        accountIntegrationId: fixture.context.integration.id,
        projectIntegrationId: fixture.context.binding.id,
        providerScopeId: fixture.binding.providerScopeId,
        integrationEntityId: active.entity.id,
        target: active.entity.externalId,
        operation: "delete",
        preparedPayload: { canvas_id: active.entity.externalId },
      });
      await markBindingWork(db, {
        projectId: fixture.scaffold.projectId,
        bindingId: fixture.bindingId,
        workKind: "cleanup",
        targetVersion: fixture.document.version,
      });
      const host = await resolveCanvasBindingHost(
        db,
        fixture.scaffold.projectId,
        fixture.scaffold.taskId,
      );
      if (!host) throw new Error("replacement binding host is unavailable");
      const replacementId = await withCanvasDocumentLocks(
        db,
        { id: fixture.document.id, projectId: fixture.scaffold.projectId },
        [fixture.scaffold.taskId],
        async (tx) => {
          await prepareNormalWorkProjectParticipants(
            tx,
            [
              fixture.scaffold.projectId,
              host.installation.projectId,
              host.sourceInstallation.projectId,
            ],
            [host.installation.accountId, host.sourceInstallation.accountId],
          );
          await lockRoutingAuthorityFences(
            tx,
            slackCanvasAuthorityFences(host.privateAuthority ? [host.privateAuthority] : [], [
              host.installation,
              host.sourceInstallation,
            ]),
          );
          expect(
            await resolveCanvasBindingHost(tx, fixture.scaffold.projectId, fixture.scaffold.taskId),
          ).toEqual(host);
          return provisionCanvasBinding(tx, {
            projectId: fixture.scaffold.projectId,
            documentId: fixture.document.id,
            source: { hostTaskId: fixture.scaffold.taskId },
            generation: 2,
            carry: {
              refId: fixture.sourceAuthority.channel.id,
            },
          });
        },
      );
      expect(replacementId).not.toBeNull();
      if (!replacementId) throw new Error("replacement binding was not provisioned");
      expect(await readCanvasBindingRow(db, replacementId)).toMatchObject({
        binding: {
          id: replacementId,
          projectId: fixture.scaffold.projectId,
          documentId: fixture.document.id,
          state: "provisioning",
        },
        state: { generation: 2, refId: fixture.sourceAuthority.channel.id },
      });
      await markBindingWork(db, {
        projectId: fixture.scaffold.projectId,
        bindingId: replacementId,
        workKind: "reconcile",
        targetVersion: fixture.document.version,
      });
      const client = createDispatchedRecoveryClient({
        canvasDeleteError: "canvas_not_found",
        canvasId: "F_REPLACEMENT",
      });
      await sweep(db, client, 8);
      expect((await readCanvasBindingRow(db, fixture.bindingId))?.binding.state).toBe("removed");
      expect(client.callsTo("canvases.delete")).toHaveLength(1);
      expect(client.calls.findIndex((call) => call.method === "canvases.delete")).toBeLessThan(
        client.calls.findIndex((call) => call.method === "canvases.create"),
      );
      expect(client.callsTo("canvases.create")).toHaveLength(1);
      expect(await readCanvasWorkRow(db, fixture.bindingId, "cleanup")).toBeNull();
    } finally {
      fixture.dispose();
    }
  });

  it("records grant dispatch only after the predecessor revoke is confirmed", async () => {
    const fixture = await seedHostedFixture(db, "revoke-before-grant");
    try {
      const active = await seedHostedActiveHistory(db, fixture, {
        canvasId: "F_REVOKE_BEFORE_GRANT",
        principal: { kind: "channel", id: "C_PREVIOUS" },
      });
      await markBindingWork(db, {
        projectId: fixture.scaffold.projectId,
        bindingId: fixture.bindingId,
        workKind: "reconcile",
        targetVersion: fixture.document.version,
      });
      const client = createDispatchedRecoveryClient(
        {},
        {
          title: canvasTitleText(fixture.document.title),
          markdown: renderCanvasDocument(fixture.document.body),
        },
      );
      await sweep(db, client, 4);
      const access = await readAccessOps(db, {
        projectId: fixture.scaffold.projectId,
        bindingId: fixture.bindingId,
      });
      const revoke = access.find((op) => op.receipt.accessIntent === "revoke");
      const grant = access.find(
        (op) =>
          op.receipt.accessIntent === "grant" &&
          op.receipt.principalId === fixture.coordinates.channel,
      );
      expect(revoke?.status).toBe("confirmed");
      expect(grant?.status).toBe("confirmed");
      expect(revoke?.step?.confirmedAt?.getTime()).toBeLessThanOrEqual(
        grant?.step?.dispatchedAt?.getTime() ?? 0,
      );
      expect(active.entity.externalId).toBe("F_REVOKE_BEFORE_GRANT");
    } finally {
      fixture.dispose();
    }
  });
});

describe("Canvas binding desired document revision", () => {
  let db: TestDb;
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];

  beforeEach(async () => {
    ({ db, pglite } = await createTestDatabase());
  });

  afterEach(async () => {
    await destroyTestDatabase(pglite);
  });

  async function readRevisions(bindingId: string, documentId: string) {
    const [binding] = await db
      .select({ desired: documentBindings.desiredDocumentRevisionId })
      .from(documentBindings)
      .where(eq(documentBindings.id, bindingId));
    const [document] = await db
      .select({ current: documents.currentRevisionId })
      .from(documents)
      .where(eq(documents.id, documentId));
    return { desired: binding?.desired ?? null, current: document?.current ?? null };
  }

  async function edit(fixture: Pick<Fixture, "scaffold" | "document">, body: string) {
    const session = buildMcpSession(fixture.scaffold, "coordinator", {
      taskDeliveryCode: "not_required",
    });
    const [live] = await db
      .select({ version: documents.version })
      .from(documents)
      .where(eq(documents.id, fixture.document.id));
    return mcpUpdateDocument(db, session, {
      document_id: fixture.document.wire,
      version: live?.version ?? 0,
      body,
      rationale: "Advance the document.",
    });
  }

  it("provisions a binding that desires the document's current revision", async () => {
    const fixture = await seedHostedFixture(db, "desired_provision");
    try {
      const revisions = await readRevisions(fixture.bindingId, fixture.document.id);
      expect(revisions.current).toBe(fixture.document.revision.id);
      expect(revisions.desired).toBe(revisions.current);
    } finally {
      fixture.dispose();
    }
  });

  it("advances the desired revision with a document edit and its mark", async () => {
    const fixture = await seedHostedFixture(db, "desired_edit");
    try {
      await edit(fixture, "## Goal\n\nShip the edit.");
      await runCanvasSyncDrainLane(db);
      const revisions = await readRevisions(fixture.bindingId, fixture.document.id);
      expect(revisions.current).not.toBe(fixture.document.revision.id);
      expect(revisions.desired).toBe(revisions.current);
      expect(await readCanvasWorkRow(db, fixture.bindingId)).toMatchObject({
        targetVersion: fixture.document.version + 1,
      });
    } finally {
      fixture.dispose();
    }
  });

  it("advances a migrated binding's desired revision after an edit", async () => {
    const fixture = await seedHistoricalStorageFixture(db, "desired_migrated");
    // The backfill leaves desired and applied at the revision it migrated.
    await seedActive(db, fixture);
    await edit(fixture, "## Goal\n\nShip after migration.");
    const revisions = await readRevisions(fixture.bindingId, fixture.document.id);
    expect(revisions.current).not.toBe(fixture.document.revision.id);
    expect(revisions.desired).toBe(revisions.current);
  });
});
