import { e2eFixturesEnabled } from "@/lib/e2e-mode";
import { prepareHardDelete, HardDeleteCleanupPending } from "@/server/engine/hard-delete";
import { runProjectDeletionTransaction } from "@/server/artifacts/project-serial";
import { lockAccountNotDeleting } from "@/server/db/account-deletion-authority";
import { settleExactTaskDeletion } from "@/server/engine/hard-deletion";
import { prelockTaskHandoffDeletion } from "@/server/engine/handoff-return";
import { registerLegacyFilesBeforeCascade } from "@/server/storage/legacy-registration";
import { mcpSecretBinding, computeLast4, sealSecret } from "@/lib/sealed-secret";

import { LocalKbsBroker } from "@/server/kbs/key-broker";
import { putSealedSecret, SECRET_NAMES } from "@/server/kbs/secrets-store";
import { and, eq, inArray } from "drizzle-orm";
import { ulid } from "ulid";
import type { AppDb } from "@/server/db/client";
import { armObservationInvalidationIntent } from "@/server/engine/results/input-invalidation-intents";
import {
  accountIntegrationProjects,
  accountIntegrations,
  documentBindings,
  documentObservations,
  documentRevisions,
  documents,
  integrationEntities,
  projectIntegrations,
  projects,
  resultAttempts,
  resultItems,
  taskResults,
  taskStates,
  tasks,
  workflows,
} from "@/server/db/schema";
import {
  allocateProjectOwnedSerial,
  allocateTaskOwnedProjectSerial,
} from "@/server/engine/serials";
import { lockProviderBindingContext } from "./access";
import {
  bindProviderDocument,
  providerScopeIdentity,
  setProviderEntityAvailability,
  upsertProviderEntity,
} from "./provider-entities";
import {
  allocateAccessOp,
  attachBindingEntity,
  claimBindingWork,
  confirmSystemOp,
  createOwnedBinding,
  dispatchSystemOp,
  markBindingWork,
  ownedBindingId,
  releaseBindingWork,
  setBindingRevisions,
} from "./provider-sync-storage";
import { ensureCanvasBindingState, writeCanvasBindingState } from "./slack/canvas-binding-state";
import {
  applyEnvGatedSlackFakeCanvasHumanEdit,
  inspectEnvGatedSlackFakeCanvasEditFault,
  readEnvGatedSlackFakeCanvas,
  setEnvGatedSlackFakeCanvasDownloadDelay,
  setEnvGatedSlackFakeCanvasEditFault,
  type EnvGatedSlackFakeCanvasEditFault,
  type EnvGatedSlackFakeCanvasEditFaultState,
  type EnvGatedSlackFakeCanvasHumanEdit,
} from "./slack/client";

export class ProviderE2eFixtureError extends Error {
  constructor(
    readonly code:
      | "provider_fixture_forbidden"
      | "provider_fixture_target_missing"
      | "provider_fixture_authority_stale"
      | "provider_fixture_write_failed",
  ) {
    super(code);
    this.name = "ProviderE2eFixtureError";
  }
}

function assertProviderFixtureGate(): void {
  if (!e2eFixturesEnabled() || process.env.UNC_SLACK_FAKE !== "1") {
    throw new ProviderE2eFixtureError("provider_fixture_forbidden");
  }
}

function assertLiveFixtureContext(
  context: Awaited<ReturnType<typeof lockProviderBindingContext>>,
): asserts context is NonNullable<typeof context> {
  if (
    context?.integration.teardownPendingAt !== null ||
    context.binding.teardownPendingAt !== null
  ) {
    throw new Error("e2e_provider_fixture_authority_stale");
  }
}

type ProviderFixtureTx = Parameters<Parameters<AppDb["transaction"]>[0]>[0];

async function lockEditableSlackCanvasFixture(
  tx: ProviderFixtureTx,
  input: Readonly<{
    accountId: string;
    projectId: string;
    documentId: string;
    actorUserId: string;
  }>,
  operation: "fake_provider_write" | "availability_change",
) {
  const availabilityFence =
    operation === "fake_provider_write"
      ? eq(integrationEntities.availability, "available")
      : undefined;
  const [candidate] = await tx
    .select({
      bindingId: documentBindings.id,
      accountIntegrationId: documentBindings.accountIntegrationId,
      projectIntegrationId: documentBindings.projectIntegrationId,
      integrationEntityId: documentBindings.integrationEntityId,
      lifecycleRevision: documentBindings.lifecycleRevision,
      bindingRevision: documentBindings.bindingRevision,
      projectBindingRevision: documentBindings.projectBindingRevision,
      documentBindingRevision: documentBindings.documentBindingRevision,
      accessRevision: accountIntegrations.accessRevision,
      canvasId: integrationEntities.externalId,
    })
    .from(documentBindings)
    .innerJoin(
      accountIntegrations,
      and(
        eq(accountIntegrations.id, documentBindings.accountIntegrationId),
        eq(accountIntegrations.accountId, documentBindings.accountId),
      ),
    )
    .innerJoin(
      projectIntegrations,
      and(
        eq(projectIntegrations.id, documentBindings.projectIntegrationId),
        eq(projectIntegrations.accountId, documentBindings.accountId),
        eq(projectIntegrations.projectId, documentBindings.projectId),
        eq(projectIntegrations.accountIntegrationId, documentBindings.accountIntegrationId),
      ),
    )
    .innerJoin(
      integrationEntities,
      and(
        eq(integrationEntities.id, documentBindings.integrationEntityId),
        eq(integrationEntities.accountId, documentBindings.accountId),
        eq(integrationEntities.providerScopeId, documentBindings.providerScopeId),
      ),
    )
    .where(
      and(
        eq(documentBindings.accountId, input.accountId),
        eq(documentBindings.projectId, input.projectId),
        eq(documentBindings.documentId, input.documentId),
        eq(documentBindings.state, "live"),
        eq(accountIntegrations.provider, "slack"),
        eq(integrationEntities.entityKind, "document"),
        availabilityFence,
      ),
    )
    .limit(1);
  if (
    !candidate?.accountIntegrationId ||
    !candidate.projectIntegrationId ||
    !candidate.integrationEntityId
  ) {
    throw new ProviderE2eFixtureError("provider_fixture_target_missing");
  }
  const context = await lockProviderBindingContext(tx, {
    accountIntegrationId: candidate.accountIntegrationId,
    bindingId: candidate.projectIntegrationId,
    projectId: input.projectId,
    provider: "slack",
    lifecycleRevision: candidate.lifecycleRevision,
    accessRevision: candidate.accessRevision,
    bindingRevision: candidate.projectBindingRevision,
    actorUserId: input.actorUserId,
  });
  if (
    !context ||
    context.integration.accountId !== input.accountId ||
    candidate.bindingRevision !== context.binding.bindingRevision ||
    context.integration.teardownPendingAt !== null ||
    context.binding.teardownPendingAt !== null
  ) {
    throw new ProviderE2eFixtureError("provider_fixture_authority_stale");
  }
  const [lockedBinding] = await tx
    .select({ documentBindingRevision: documentBindings.documentBindingRevision })
    .from(documentBindings)
    .where(eq(documentBindings.id, candidate.bindingId))
    .for("update");
  if (!lockedBinding) throw new ProviderE2eFixtureError("provider_fixture_authority_stale");
  if (lockedBinding.documentBindingRevision !== candidate.documentBindingRevision) {
    console.info("[provider-e2e-fixture] document binding revision changed under authority lock", {
      bindingId: candidate.bindingId,
      discoveredRevision: candidate.documentBindingRevision,
      lockedRevision: lockedBinding.documentBindingRevision,
    });
  }
  const [target] = await tx
    .select({
      bindingId: documentBindings.id,
      integrationEntityId: integrationEntities.id,
      canvasId: integrationEntities.externalId,
    })
    .from(documentBindings)
    .innerJoin(
      integrationEntities,
      and(
        eq(integrationEntities.id, documentBindings.integrationEntityId),
        eq(integrationEntities.accountId, context.integration.accountId),
        eq(integrationEntities.providerScopeId, providerScopeIdentity(context.integration).id),
      ),
    )
    .where(
      and(
        eq(documentBindings.id, candidate.bindingId),
        eq(documentBindings.accountId, context.integration.accountId),
        eq(documentBindings.projectId, context.project.id),
        eq(documentBindings.documentId, input.documentId),
        eq(documentBindings.accountIntegrationId, context.integration.id),
        eq(documentBindings.projectIntegrationId, context.binding.id),
        eq(documentBindings.integrationEntityId, candidate.integrationEntityId),
        eq(documentBindings.lifecycleRevision, context.integration.lifecycleRevision),
        eq(documentBindings.bindingRevision, candidate.bindingRevision),
        eq(documentBindings.projectBindingRevision, context.binding.bindingRevision),
        eq(documentBindings.documentBindingRevision, lockedBinding.documentBindingRevision),
        eq(documentBindings.state, "live"),
        eq(integrationEntities.entityKind, "document"),
        eq(integrationEntities.externalId, candidate.canvasId),
        availabilityFence,
      ),
    )
    .limit(1)
    .for("update", { of: [documentBindings, integrationEntities] });
  if (!target) {
    throw new ProviderE2eFixtureError("provider_fixture_authority_stale");
  }
  return { context, target };
}

interface EditableSlackCanvasFixtureInput {
  accountId: string;
  projectId: string;
  documentId: string;
  actorUserId: string;
}

async function withEditableSlackCanvasFixture<T>(
  db: AppDb,
  input: Readonly<EditableSlackCanvasFixtureInput>,
  operation: "fake_provider_write" | "availability_change",
  run: (
    tx: ProviderFixtureTx,
    locked: Awaited<ReturnType<typeof lockEditableSlackCanvasFixture>>,
  ) => Promise<T> | T,
): Promise<T> {
  assertProviderFixtureGate();
  try {
    return await db.transaction(async (tx) => {
      const locked = await lockEditableSlackCanvasFixture(tx, input, operation);
      return run(tx, locked);
    });
  } catch (error) {
    if (error instanceof ProviderE2eFixtureError) throw error;
    throw new ProviderE2eFixtureError("provider_fixture_write_failed");
  }
}

async function runEditableSlackCanvasFixture(
  db: AppDb,
  input: Readonly<EditableSlackCanvasFixtureInput>,
  operation: "fake_provider_write" | "availability_change",
  mutate: (
    tx: ProviderFixtureTx,
    locked: Awaited<ReturnType<typeof lockEditableSlackCanvasFixture>>,
  ) => Promise<void> | void,
): Promise<{ ok: true }> {
  await withEditableSlackCanvasFixture(db, input, operation, mutate);
  return { ok: true };
}

/** The bound fake Canvas as Slack shows it: title and visible block text. */
export function readSlackCanvasFixture(
  db: AppDb,
  input: Readonly<EditableSlackCanvasFixtureInput>,
): Promise<ReturnType<typeof readEnvGatedSlackFakeCanvas>> {
  return withEditableSlackCanvasFixture(db, input, "fake_provider_write", (_tx, locked) =>
    readEnvGatedSlackFakeCanvas(locked.context.binding.id, locked.target.canvasId),
  );
}

/** Fault the fake `canvases.edit` of the binding behind this Canvas document. */
export function setSlackCanvasFixtureEditFault(
  db: AppDb,
  input: Readonly<
    EditableSlackCanvasFixtureInput & { fault: EnvGatedSlackFakeCanvasEditFault | null }
  >,
): Promise<EnvGatedSlackFakeCanvasEditFaultState | null> {
  return withEditableSlackCanvasFixture(db, input, "fake_provider_write", (_tx, { context }) =>
    setEnvGatedSlackFakeCanvasEditFault(context.binding.id, input.fault),
  );
}

/** The current fake `canvases.edit` fault of the binding behind this Canvas document. */
export function inspectSlackCanvasFixtureEditFault(
  db: AppDb,
  input: Readonly<EditableSlackCanvasFixtureInput>,
): Promise<EnvGatedSlackFakeCanvasEditFaultState | null> {
  return withEditableSlackCanvasFixture(db, input, "fake_provider_write", (_tx, { context }) =>
    inspectEnvGatedSlackFakeCanvasEditFault(context.binding.id),
  );
}

export function editSlackCanvasFixture(
  db: AppDb,
  input: Readonly<EditableSlackCanvasFixtureInput & { edit: EnvGatedSlackFakeCanvasHumanEdit }>,
): Promise<{ ok: true }> {
  return runEditableSlackCanvasFixture(
    db,
    input,
    "fake_provider_write",
    (_tx, { context, target }) => {
      applyEnvGatedSlackFakeCanvasHumanEdit(context.binding.id, target.canvasId, input.edit);
    },
  );
}

export function setSlackCanvasFixtureDownloadDelay(
  db: AppDb,
  input: Readonly<EditableSlackCanvasFixtureInput & { delayMs: number }>,
): Promise<{ ok: true }> {
  return runEditableSlackCanvasFixture(db, input, "fake_provider_write", (_tx, { context }) => {
    setEnvGatedSlackFakeCanvasDownloadDelay(context.binding.id, input.delayMs);
  });
}

export function setSlackCanvasFixtureAvailability(
  db: AppDb,
  input: Readonly<EditableSlackCanvasFixtureInput & { availability: "available" | "unavailable" }>,
): Promise<{ ok: true }> {
  return runEditableSlackCanvasFixture(
    db,
    input,
    "availability_change",
    async (tx, { context, target }) => {
      await setProviderEntityAvailability(tx, context, {
        entityId: target.integrationEntityId,
        availability: input.availability,
      });
    },
  );
}

export interface ProviderDocumentLibraryFixtureInput {
  projectId: string;
  actorUserId: string;
  pinnedDocumentId: string;
  resultPinnedDocumentId: string;
  providerDocumentId: string;
  canvasDocumentId: string;
  deletedSourceDocumentId: string;
  deletedSourceTaskId: string;
  sourceTaskId: string;
}

/**
 * An active one-way Canvas mirror of `documentId`, as a finished mirror pass
 * leaves it: owned binding with its Canvas entity, Slack state, applied
 * revision and a confirmed channel grant. The work lease used for the writes
 * is released and cleared.
 */
async function seedActiveCanvasMirror(
  tx: ProviderFixtureTx,
  context: NonNullable<Awaited<ReturnType<typeof lockProviderBindingContext>>>,
  input: Readonly<{
    accountId: string;
    projectId: string;
    documentId: string;
    documentVersion: number;
    documentRevisionId: string;
    actorUserId: string;
  }>,
): Promise<void> {
  const generation = 1;
  const canvasId = "F-e2e-canvas";
  const entity = await upsertProviderEntity(tx, context, {
    entityKind: "document",
    externalId: canvasId,
    cachedDisplayName: "E2E Canvas mirror",
  });
  const binding = await createOwnedBinding(tx, {
    id: ownedBindingId(input.documentId, generation),
    accountId: input.accountId,
    projectId: input.projectId,
    documentId: input.documentId,
    accountIntegrationId: context.integration.id,
    providerScopeId: entity.providerScopeId,
    projectIntegrationId: context.binding.id,
    creationProvenance: "e2e_fixture",
    lifecycleRevision: context.integration.lifecycleRevision,
    projectBindingRevision: context.binding.bindingRevision,
    createdByUserId: input.actorUserId,
    desiredDocumentRevisionId: input.documentRevisionId,
  });
  if (!binding) throw new Error("e2e_provider_fixture_write_failed");
  const ids = { projectId: input.projectId, bindingId: binding.id };
  const attached = await attachBindingEntity(tx, {
    ...ids,
    providerScopeId: entity.providerScopeId,
    integrationEntityId: entity.id,
  });
  const revisions = await setBindingRevisions(tx, {
    ...ids,
    desiredDocumentRevisionId: input.documentRevisionId,
    appliedDocumentRevisionId: input.documentRevisionId,
  });
  const state = await ensureCanvasBindingState(tx, {
    ...ids,
    initial: { generation, mirrorStatus: "active" },
  });
  if (!attached || !revisions || !state) throw new Error("e2e_provider_fixture_write_failed");
  await markBindingWork(tx, {
    ...ids,
    workKind: "reconcile",
    targetVersion: input.documentVersion,
  });
  const token = `e2e-canvas-fixture-${ulid()}`;
  const work = await claimBindingWork(tx, { token, bindingId: binding.id, workKind: "reconcile" });
  if (!work) throw new Error("e2e_provider_fixture_write_failed");
  const fence = { workId: work.id, token };
  const principal = { kind: "channel" as const, id: "C-e2e-main" };
  const written = await writeCanvasBindingState(tx, fence, ids, {
    mirrorStatus: "active",
    refId: "e2e-main-ref",
    title: "E2E Canvas mirror",
  });
  if (!written) throw new Error("e2e_provider_fixture_write_failed");
  const payload = { access_level: "write", canvas_id: canvasId, channel_ids: [principal.id] };
  const { op } = await allocateAccessOp(tx, fence, {
    target: {
      accountId: input.accountId,
      projectId: input.projectId,
      bindingId: binding.id,
      generation,
      accountIntegrationId: context.integration.id,
      projectIntegrationId: context.binding.id,
      providerScopeId: entity.providerScopeId,
      integrationEntityId: entity.id,
      target: canvasId,
      targetKind: "external",
    },
    principal,
    intent: "grant",
    providerOperation: "canvases.access.set",
    payload,
  });
  const { op: dispatched } = await dispatchSystemOp(tx, fence, {
    op,
    providerTargetId: canvasId,
    providerPayload: payload,
  });
  await confirmSystemOp(tx, fence, { op: dispatched, confirmedProviderIdentity: canvasId });
  const released = await releaseBindingWork(tx, fence, {
    clear: { writtenAt: work.writtenAt, version: input.documentVersion },
  });
  if (released !== "cleared") throw new Error("e2e_provider_fixture_write_failed");
}

export async function seedProviderDocumentLibraryFixture(
  db: AppDb,
  input: ProviderDocumentLibraryFixtureInput,
) {
  assertProviderFixtureGate();
  const suffix = ulid();
  const accountIntegrationId = `e2e-document-integration-${suffix}`;
  const projectIntegrationId = `e2e-document-project-integration-${suffix}`;
  const bindingId = `e2e-document-binding-${suffix}`;
  const exactObservationId = `e2e-document-observation-${suffix}`;
  const currentProviderRevisionId = `e2e-document-current-revision-${suffix}`;
  const currentObservationId = `e2e-document-current-observation-${suffix}`;
  const resultId = `e2e-document-result-${suffix}`;
  const attemptId = `e2e-document-attempt-${suffix}`;
  const fixtureTime = new Date("2026-01-02T03:04:05.000Z");
  const currentTime = new Date("2026-01-03T03:04:05.000Z");

  const fixtureDocumentIds = [
    input.pinnedDocumentId,
    input.resultPinnedDocumentId,
    input.providerDocumentId,
    input.canvasDocumentId,
    input.deletedSourceDocumentId,
  ];
  const settled = await runProjectDeletionTransaction(() =>
    db.transaction(async (tx) => {
      const [account] = await tx
        .select({ accountId: projects.accountId })
        .from(projects)
        .where(eq(projects.id, input.projectId))
        .limit(1);
      if (!account) throw new Error("e2e_provider_fixture_project_missing");
      const owners = await tx
        .select({
          id: documents.id,
          taskId: documents.taskId,
          sourceTaskId: documents.sourceTaskId,
        })
        .from(documents)
        .where(
          and(eq(documents.projectId, input.projectId), inArray(documents.id, fixtureDocumentIds)),
        );
      await prepareHardDelete(tx, {
        taskIds: [input.deletedSourceTaskId],
        projectIds: [],
        authorityTaskIds: [
          input.sourceTaskId,
          ...owners.flatMap((row) =>
            [row.taskId, row.sourceTaskId].filter((id): id is string => id !== null),
          ),
        ],
      });
      await lockAccountNotDeleting(tx, account.accountId);
      await prelockTaskHandoffDeletion(tx, [input.deletedSourceTaskId]);
      const [project] = await tx
        .select({ id: projects.id, accountId: projects.accountId })
        .from(projects)
        .where(eq(projects.id, input.projectId))
        .limit(1)
        .for("share");
      if (!project) throw new Error("e2e_provider_fixture_project_missing");
      await tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(and(eq(tasks.projectId, input.projectId), eq(tasks.id, input.deletedSourceTaskId)))
        // oxlint-disable-next-line unc/no-task-row-for-update -- Hard deletion fences new references before fixture counters.
        .for("update", { noWait: true });
      const authority = await settleExactTaskDeletion(tx, [input.deletedSourceTaskId]);
      if (authority.status === "deferred") return authority;
      const documentRows = await tx
        .select({
          id: documents.id,
          version: documents.version,
          revisionId: documents.currentRevisionId,
          taskId: documents.taskId,
          sourceTaskId: documents.sourceTaskId,
        })
        .from(documents)
        .where(
          and(
            eq(documents.projectId, input.projectId),
            eq(documents.state, "live"),
            inArray(documents.id, [
              input.pinnedDocumentId,
              input.resultPinnedDocumentId,
              input.providerDocumentId,
              input.canvasDocumentId,
              input.deletedSourceDocumentId,
            ]),
          ),
        )
        .for("update");
      if (documentRows.length !== 5) throw new Error("e2e_provider_fixture_document_missing");
      for (const row of documentRows) {
        const owner = owners.find((candidate) => candidate.id === row.id);
        if (!owner || owner.taskId !== row.taskId || owner.sourceTaskId !== row.sourceTaskId) {
          throw new Error("e2e_provider_fixture_document_owner_changed");
        }
      }
      const liveDocumentRows = documentRows.map((row) => {
        if (row.version === null || row.revisionId === null) {
          throw new Error("e2e_provider_fixture_document_missing");
        }
        return { ...row, version: row.version, revisionId: row.revisionId };
      });
      const providerDocument = liveDocumentRows.find((row) => row.id === input.providerDocumentId);
      const canvasDocument = liveDocumentRows.find((row) => row.id === input.canvasDocumentId);
      const resultPinnedDocument = liveDocumentRows.find(
        (row) => row.id === input.resultPinnedDocumentId,
      );
      if (!providerDocument || !canvasDocument || !resultPinnedDocument) {
        throw new Error("e2e_provider_fixture_document_missing");
      }
      const [providerRevision] = await tx
        .select()
        .from(documentRevisions)
        .where(
          and(
            eq(documentRevisions.projectId, input.projectId),
            eq(documentRevisions.documentId, providerDocument.id),
            eq(documentRevisions.id, providerDocument.revisionId),
          ),
        )
        .limit(1)
        .for("share");
      const [workflow] = await tx
        .select({ id: workflows.id })
        .from(workflows)
        .where(eq(workflows.projectId, input.projectId))
        .limit(1)
        .for("share");
      const [sourceTaskState] = await tx
        .select({ cycle: taskStates.cycle })
        .from(taskStates)
        .where(eq(taskStates.taskId, input.sourceTaskId))
        .limit(1)
        .for("share");
      if (!providerRevision || !workflow || !sourceTaskState) {
        throw new Error("e2e_provider_fixture_source_missing");
      }

      await tx
        .update(documents)
        .set({ retentionState: "pinned" })
        .where(
          and(
            eq(documents.projectId, input.projectId),
            inArray(documents.id, [input.pinnedDocumentId, input.deletedSourceDocumentId]),
          ),
        );
      await tx.insert(accountIntegrations).values({
        id: accountIntegrationId,
        accountId: project.accountId,
        provider: "mcp",
        mcpTransport: "http",
        accessMode: "selected_projects",
        displayName: "Notion workspace",
        alias: `notion-${suffix.toLowerCase()}`,
        url: "https://mcp.notion.example.test",
        authType: "bearer",
        healthCheckedAt: fixtureTime,
        healthError: null,
        createdBy: input.actorUserId,
      });
      const key = await new LocalKbsBroker(tx).provisionAccount(tx, project.accountId);
      await putSealedSecret(tx, {
        accountId: project.accountId,
        scope: "account",
        scopeId: accountIntegrationId,
        name: SECRET_NAMES.mcpBearerToken,
        envelope: await sealSecret(
          key.publicKey,
          key.kid,
          "e2e-notion-token",
          mcpSecretBinding("mcp-bearer", "https://mcp.notion.example.test"),
        ),
        last4: computeLast4("e2e-notion-token"),
      });
      await tx.insert(accountIntegrationProjects).values({
        accountId: project.accountId,
        accountIntegrationId,
        projectId: input.projectId,
      });
      await tx.insert(projectIntegrations).values({
        id: projectIntegrationId,
        accountId: project.accountId,
        projectId: input.projectId,
        accountIntegrationId,
        runtimeId: null,
        workflowId: workflow.id,
        createdBy: input.actorUserId,
      });
      const context = await lockProviderBindingContext(tx, {
        accountIntegrationId,
        bindingId: projectIntegrationId,
        projectId: input.projectId,
        provider: "mcp",
        lifecycleRevision: 0,
        accessRevision: 0,
        bindingRevision: 0,
        actorUserId: input.actorUserId,
      });
      assertLiveFixtureContext(context);
      const entity = await upsertProviderEntity(tx, context, {
        entityKind: "notion_page",
        externalId:
          "notion-page:e2e-project-launch-brief-with-a-deliberately-long-external-identifier",
        cachedDisplayName: "Provider launch brief",
      });
      const binding = await bindProviderDocument(tx, context, {
        bindingId,
        documentId: providerDocument.id,
        entityId: entity.id,
        creationProvenance: "e2e_fixture",
        createdByUserId: input.actorUserId,
      });
      const exactObservationNumber = await allocateProjectOwnedSerial(
        tx,
        input.projectId,
        "observation",
      );
      await tx.insert(documentObservations).values({
        id: exactObservationId,
        projectId: input.projectId,
        number: exactObservationNumber,
        bindingId: binding.id,
        documentId: providerDocument.id,
        documentRevisionId: providerDocument.revisionId,
        providerRevisionToken:
          "notion-e2e-revision-with-a-deliberately-long-provider-version-token",
        cause: "e2e_fixture",
        observedAt: fixtureTime,
        verifiedCurrentAt: fixtureTime,
        availability: "available",
      });
      await tx.insert(documentRevisions).values({
        id: currentProviderRevisionId,
        projectId: input.projectId,
        documentId: providerDocument.id,
        version: providerDocument.version + 1,
        canonicalMarkdown: providerRevision.canonicalMarkdown,
        contentHash: providerRevision.contentHash,
        title: providerRevision.title,
        kind: providerRevision.kind,
        actorUserId: input.actorUserId,
        rationale: "Advance the provider fixture to an available, unverified observation.",
        sourceKind: "provider",
        createdAt: currentTime,
      });
      const currentObservationNumber = await allocateProjectOwnedSerial(
        tx,
        input.projectId,
        "observation",
      );
      await tx.insert(documentObservations).values({
        id: currentObservationId,
        projectId: input.projectId,
        number: currentObservationNumber,
        bindingId: binding.id,
        documentId: providerDocument.id,
        documentRevisionId: currentProviderRevisionId,
        providerRevisionToken:
          "notion-e2e-current-unverified-revision-with-a-deliberately-long-provider-version-token",
        cause: "e2e_fixture",
        observedAt: currentTime,
        verifiedCurrentAt: null,
        availability: "available",
      });
      const currentDocument = await tx
        .update(documents)
        .set({
          version: providerDocument.version + 1,
          currentRevisionId: currentProviderRevisionId,
          body: providerRevision.canonicalMarkdown,
          updatedAt: currentTime,
        })
        .where(
          and(
            eq(documents.id, providerDocument.id),
            eq(documents.projectId, input.projectId),
            eq(documents.version, providerDocument.version),
            eq(documents.currentRevisionId, providerDocument.revisionId),
          ),
        )
        .returning({ id: documents.id });
      const currentBinding = await tx
        .update(documentBindings)
        .set({ currentObservationId })
        .where(
          and(
            eq(documentBindings.id, binding.id),
            eq(documentBindings.projectId, input.projectId),
            eq(documentBindings.accountIntegrationId, accountIntegrationId),
            eq(documentBindings.projectIntegrationId, projectIntegrationId),
            eq(documentBindings.lifecycleRevision, context.integration.lifecycleRevision),
            eq(documentBindings.bindingRevision, context.binding.bindingRevision),
            eq(documentBindings.state, "live"),
          ),
        )
        .returning({ id: documentBindings.id });
      if (currentDocument.length !== 1 || currentBinding.length !== 1) {
        throw new Error("e2e_provider_fixture_authority_stale");
      }
      await armObservationInvalidationIntent(tx, {
        projectId: input.projectId,
        documentId: providerDocument.id,
        bindingId: binding.id,
        change: { kind: "advance", observationId: currentObservationId },
      });

      const resultSerial = await allocateTaskOwnedProjectSerial(tx, input.sourceTaskId, "result");
      await tx.insert(taskResults).values({
        id: resultId,
        projectId: input.projectId,
        taskId: input.sourceTaskId,
        cycle: sourceTaskState.cycle,
        number: resultSerial.number,
      });
      await tx.insert(resultAttempts).values({
        id: attemptId,
        projectId: input.projectId,
        taskId: input.sourceTaskId,
        resultId,
        cycle: sourceTaskState.cycle,
        attemptNumber: 1,
        commandId: `e2e-document-command-${suffix}`,
        summary: "E2E document result pin",
        requestHash: "d".repeat(64),
        validationRequired: false,
      });
      await tx.insert(resultItems).values({
        id: `e2e-document-result-item-${suffix}`,
        projectId: input.projectId,
        attemptId,
        position: 0,
        registeredType: "document_revision",
        role: "primary",
        title: "Result-pinned document",
        displayMetadata: {},
        documentId: resultPinnedDocument.id,
        documentRevisionId: resultPinnedDocument.revisionId,
        // The fixture pins retention only; nobody reads this item's diff.
        baseDocumentRevisionId: null,
      });
      await tx
        .update(taskResults)
        .set({ currentAttemptId: attemptId })
        .where(eq(taskResults.id, resultId));
      await seedActiveCanvasMirror(tx, context, {
        accountId: project.accountId,
        projectId: input.projectId,
        documentId: canvasDocument.id,
        documentVersion: canvasDocument.version,
        documentRevisionId: canvasDocument.revisionId,
        actorUserId: input.actorUserId,
      });
      await registerLegacyFilesBeforeCascade(tx, { taskId: input.deletedSourceTaskId });
      await tx
        .delete(tasks)
        .where(and(eq(tasks.projectId, input.projectId), eq(tasks.id, input.deletedSourceTaskId)));

      return {
        status: "ready" as const,
        value: {
          providerDocumentId: providerDocument.id,
          canvasDocumentId: canvasDocument.id,
          exactProviderRevisionId: providerDocument.revisionId,
          exactProviderObservationId: exactObservationId,
          currentProviderRevisionId,
          currentProviderObservationId: currentObservationId,
        },
      };
    }),
  );
  if (settled.status === "deferred") throw new HardDeleteCleanupPending();
  return settled.value;
}

export async function seedUnavailableProviderDocumentObservation(
  db: AppDb,
  input: Readonly<{ projectId: string; documentId: string; actorUserId: string }>,
) {
  assertProviderFixtureGate();
  return db.transaction(async (tx) => {
    const [target] = await tx
      .select({
        accountIntegrationId: documentBindings.accountIntegrationId,
        projectIntegrationId: documentBindings.projectIntegrationId,
        lifecycleRevision: documentBindings.lifecycleRevision,
        bindingRevision: documentBindings.bindingRevision,
      })
      .from(documentBindings)
      .where(
        and(
          eq(documentBindings.projectId, input.projectId),
          eq(documentBindings.documentId, input.documentId),
          eq(documentBindings.state, "live"),
        ),
      )
      .limit(1);
    if (!target?.accountIntegrationId || !target.projectIntegrationId)
      throw new Error("e2e_provider_fixture_binding_missing");
    const [integration] = await tx
      .select({
        provider: accountIntegrations.provider,
        accessRevision: accountIntegrations.accessRevision,
      })
      .from(accountIntegrations)
      .where(eq(accountIntegrations.id, target.accountIntegrationId))
      .limit(1);
    if (!integration) throw new Error("e2e_provider_fixture_binding_missing");
    const context = await lockProviderBindingContext(tx, {
      accountIntegrationId: target.accountIntegrationId,
      bindingId: target.projectIntegrationId,
      projectId: input.projectId,
      provider: integration.provider,
      lifecycleRevision: target.lifecycleRevision,
      accessRevision: integration.accessRevision,
      bindingRevision: target.bindingRevision,
      actorUserId: input.actorUserId,
    });
    assertLiveFixtureContext(context);
    const [binding] = await tx
      .select({
        id: documentBindings.id,
        revisionId: documents.currentRevisionId,
      })
      .from(documentBindings)
      .innerJoin(documents, eq(documents.id, documentBindings.documentId))
      .where(
        and(
          eq(documentBindings.projectId, input.projectId),
          eq(documentBindings.documentId, input.documentId),
          eq(documentBindings.accountIntegrationId, context.integration.id),
          eq(documentBindings.projectIntegrationId, context.binding.id),
          eq(documents.state, "live"),
          eq(documentBindings.lifecycleRevision, context.integration.lifecycleRevision),
          eq(documentBindings.bindingRevision, context.binding.bindingRevision),
          eq(documentBindings.state, "live"),
        ),
      )
      .limit(1)
      .for("update");
    if (!binding || binding.revisionId === null) {
      throw new Error("e2e_provider_fixture_binding_missing");
    }
    const observationId = `e2e-document-unavailable-${ulid()}`;
    const observationNumber = await allocateProjectOwnedSerial(tx, input.projectId, "observation");
    await tx.insert(documentObservations).values({
      id: observationId,
      projectId: input.projectId,
      number: observationNumber,
      bindingId: binding.id,
      documentId: input.documentId,
      documentRevisionId: binding.revisionId,
      cause: "e2e_provider_unavailable",
      observedAt: new Date("2026-01-03T03:04:05.000Z"),
      availability: "unavailable",
    });
    const updated = await tx
      .update(documentBindings)
      .set({ currentObservationId: observationId })
      .where(
        and(
          eq(documentBindings.id, binding.id),
          eq(documentBindings.projectId, input.projectId),
          eq(documentBindings.accountIntegrationId, context.integration.id),
          eq(documentBindings.projectIntegrationId, context.binding.id),
          eq(documentBindings.lifecycleRevision, context.integration.lifecycleRevision),
          eq(documentBindings.bindingRevision, context.binding.bindingRevision),
          eq(documentBindings.state, "live"),
        ),
      )
      .returning({ id: documentBindings.id });
    if (updated.length !== 1) throw new Error("e2e_provider_fixture_authority_stale");
    await armObservationInvalidationIntent(tx, {
      projectId: input.projectId,
      documentId: input.documentId,
      bindingId: binding.id,
      change: { kind: "advance", observationId },
    });
    return { observationId };
  });
}
