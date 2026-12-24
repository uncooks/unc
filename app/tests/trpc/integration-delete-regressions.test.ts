import { removalPending, requestAgentDataRemoval } from "@/server/engine/agent-data-removal";
import { connectTestRuntime, createTestRuntime } from "../helpers/runtime-fixtures";
import * as runtimeCommands from "@/server/runtime/commands";
import { acceptRuntimeCommand, checkedSpyOn } from "../helpers/runtime-command-mocks";
import { claimDueWakeups, completeWakeup } from "@/server/scheduler/wakeups";
import { runRuntimeServicePass } from "@/server/scheduler/runtime-service-pass";
import { lockAccountNotDeleting } from "@/server/db/account-deletion-authority";
import { seedCoreProviderUpload } from "../helpers/slack";
import { readAuthConfigRevision } from "@/server/auth/auth-config-revision";
import { encryptSlackInstallationSecrets } from "@/server/app-secrets";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import { GENERAL_DOCUMENT_KIND_NAME } from "@/lib/document-markdown";
import {
  accountIntegrations,
  accounts,
  agents,
  artifacts,
  integrationDeliveryAttachments,
  uploads,
  documentBindings,
  documentObservations,
  hardDeletionRequests,
  documentProposals,
  documentRevisions,
  documents,
  integrationActionReceipts,
  integrationActionReceiptSteps,
  integrationEntities,
  integrationOutbox,
  members,
  projectIntegrations,
  projects,
  runtimes,
  resultAttempts,
  resultAttemptPublications,
  resultInputInvalidationIntents,
  resultItems,
  resultReviews,
  slackCanvasBindingState,
  slackInstallationSecrets,
  slackProjectBindingSettings,
  taskAttachments,
  tasks,
  wireframes,
  taskChannels,
  taskResults,
  users,
} from "@/server/db/schema";
import { accountRouter } from "@/server/trpc/routers/account";
import { preDeleteWave1ProjectData } from "@/server/db/wave1-deletion";
import { memberRouter } from "@/server/trpc/routers/member";
import { projectRouter } from "@/server/trpc/routers/project";

import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";
import { readUploadText } from "../helpers/upload-storage";
import { drainDueJob } from "../helpers/drain-due-job";
import { deleteProjectTaskUploads } from "@/server/engine/upload-detach";
import { writeUpload } from "@/server/storage/uploads";
import * as slackClient from "@/server/integrations/slack/client";
import { insertDocumentFixtures } from "../helpers/document-fixtures";
import { loadResultAttemptView } from "@/server/engine/results/view";
import { loadExternalResultForAttempt } from "@/server/engine/results/external-view";
import {
  readCanvasDeletionFence,
  seedCanvasSystemOp,
  seedPendingCreateOp,
  seedProviderDocumentBinding,
  seedProviderScope,
} from "../helpers/provider";

async function seedDetachedCleanupCanvas(
  db: TestDb,
  input: Readonly<{
    scaffold: ScaffoldResult;
    accountIntegrationId: string;
    projectIntegrationId: string;
    externalWorkspaceId: string;
    bindingId: string;
    refId: string;
    canvasId: string;
    principalId: string;
  }>,
) {
  const seeded = await seedProviderDocumentBinding(db, {
    integration: {
      id: input.accountIntegrationId,
      accountId: input.scaffold.accountId,
      provider: "slack",
      externalWorkspaceId: input.externalWorkspaceId,
    },
    projectId: input.scaffold.projectId,
    projectIntegrationId: input.projectIntegrationId,
    documentId: null,
    externalId: input.canvasId,
    binding: { id: input.bindingId, creationProvenance: "deletion_regression" },
  });
  await db.insert(slackCanvasBindingState).values({
    bindingId: seeded.binding.id,
    projectId: input.scaffold.projectId,
    generation: 1,
    mirrorStatus: "active",
    refId: input.refId,
  });
  await seedCanvasSystemOp(db, {
    accountId: input.scaffold.accountId,
    projectId: input.scaffold.projectId,
    bindingId: seeded.binding.id,
    generation: 1,
    boundary: "confirmed",
    accountIntegrationId: input.accountIntegrationId,
    projectIntegrationId: input.projectIntegrationId,
    providerScopeId: seeded.providerScopeId,
    integrationEntityId: seeded.entity.id,
    target: input.canvasId,
    principal: { kind: "channel", id: input.principalId },
    intent: "grant",
  });
}

function ctxFor(db: TestDb, s: ScaffoldResult) {
  return {
    db,
    session: {
      session: {
        id: "sess-test",
        userId: s.userId,
        expiresAt: new Date(Date.now() + 86_400_000),
        token: "test",
        createdAt: new Date(),
        updatedAt: new Date(),
        activeOrganizationId: s.accountId,
      },
      user: {
        id: s.userId,
        name: "testuser",
        email: "test@test.local",
        emailVerified: true,
        image: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    },
  };
}

async function bindIntegration(
  db: TestDb,
  s: ScaffoldResult,
): Promise<{
  integrationId: string;
  accountIntegrationId: string;
  providerScopeId: string;
}> {
  const integrationId = crypto.randomUUID();
  const { runtimeId } = await createTestRuntime(db, { accountId: s.accountId });

  const accountIntegrationId = crypto.randomUUID();
  await db.insert(accountIntegrations).values({
    id: accountIntegrationId,
    accountId: s.accountId,
    provider: "slack",
    displayName: `T-${accountIntegrationId}`,
    createdBy: s.userId,
  });
  await db.insert(slackInstallationSecrets).values({
    accountIntegrationId,
    accountId: s.accountId,
    provider: "slack",
    externalWorkspaceId: `T-${accountIntegrationId}`,
    ...encryptSlackInstallationSecrets(accountIntegrationId, "xoxb-secret", "signing-secret"),
    botUserId: "U-BOT",
    selfServeClaimEnabled: true,
  });
  await db.insert(projectIntegrations).values({
    id: integrationId,
    accountId: s.accountId,
    accountIntegrationId,
    projectId: s.projectId,
    runtimeId,
    workflowId: s.workflowId,
    createdBy: s.userId,
  });
  await db.insert(slackProjectBindingSettings).values({
    projectIntegrationId: integrationId,
    projectId: s.projectId,
    taskNotificationsEnabled: true,
    rosterScanState: "pending",
    rosterScanTruncated: false,
    rosterWarningsOverflow: 0,
    rosterWarnings: [],
  });
  const providerScopeId = await seedProviderScope(db, {
    id: accountIntegrationId,
    accountId: s.accountId,
    provider: "slack",
    displayName: `T-${accountIntegrationId}`,
    externalWorkspaceId: `T-${accountIntegrationId}`,
  });
  return { integrationId, accountIntegrationId, providerScopeId };
}

async function seedWave1DeletionGraph(db: TestDb, s: ScaffoldResult) {
  const { integrationId, accountIntegrationId, providerScopeId } = await bindIntegration(db, s);
  const documentId = crypto.randomUUID();
  const revisionId = crypto.randomUUID();
  const entityId = crypto.randomUUID();
  const bindingId = crypto.randomUUID();
  const observationId = crypto.randomUUID();
  const actionReceiptId = crypto.randomUUID();
  const resultId = crypto.randomUUID();
  const attemptId = crypto.randomUUID();

  await insertDocumentFixtures(db, {
    id: documentId,
    projectId: s.projectId,
    taskId: s.taskId,
    sourceTaskId: s.taskId,
    sourceTaskNumber: s.taskNumber,
    sourceTaskTitle: "Deletion graph source",
    currentRevisionId: revisionId,
    seq: 1,
    title: "Pinned deletion document",
    body: "Pinned",
  });
  await db.insert(documentRevisions).values({
    id: revisionId,
    projectId: s.projectId,
    documentId,
    version: 1,
    canonicalMarkdown: "Pinned",
    contentHash: `md5:${"a".repeat(32)}`,
    title: "Pinned deletion document",
    rationale: "Deletion graph fixture",
    sourceKind: "backfill",
  });
  await db
    .update(documents)
    .set({ currentRevisionId: revisionId })
    .where(eq(documents.id, documentId));
  await db.insert(taskAttachments).values({
    id: crypto.randomUUID(),
    accountId: s.accountId,
    sourceProjectId: s.projectId,
    taskProjectId: s.projectId,
    kind: "document",
    independent: true,
    documentId,
    taskId: s.taskId,
    role: "reference",
    agentAccess: "read",
    consumedRevisionId: revisionId,
    firstConsumedRevisionId: revisionId,
    grantedByUserId: s.userId,
  });
  await db.insert(integrationEntities).values({
    id: entityId,
    accountId: s.accountId,
    providerScopeId,
    accountIntegrationId,
    entityKind: "document",
    externalId: `canvas-${entityId}`,
  });
  await db.insert(documentBindings).values({
    id: bindingId,
    accountId: s.accountId,
    projectId: s.projectId,
    documentId,
    accountIntegrationId,
    providerScopeId,
    integrationEntityId: entityId,
    projectIntegrationId: integrationId,
    creationProvenance: "fixture",
  });
  await db.insert(documentObservations).values({
    id: observationId,
    projectId: s.projectId,
    number: 10001,
    bindingId,
    documentId,
    documentRevisionId: revisionId,
    cause: "fixture",
    observedAt: new Date(),
    availability: "available",
  });
  await db
    .update(documentBindings)
    .set({ currentObservationId: observationId })
    .where(eq(documentBindings.id, bindingId));
  await db.insert(integrationActionReceipts).values({
    id: actionReceiptId,
    accountId: s.accountId,
    projectId: s.projectId,
    accountIntegrationId,
    projectIntegrationId: integrationId,
    idempotencyKey: `delete-${actionReceiptId}`,
    authorizingUserId: s.userId,
    actingTaskProjectId: s.projectId,
    taskId: s.taskId,
    providerOperation: "fixture",
    target: documentId,
    targetKind: "external",
    preparedPayloadHash: "b".repeat(64),
    resultingObservationId: observationId,
    state: "ambiguous",
  });
  await db.insert(taskResults).values({
    id: resultId,
    projectId: s.projectId,
    taskId: s.taskId,
    cycle: 1,
    number: 1,
    state: "accepted",
    acceptanceCause: "historical_success",
    acceptedAt: new Date(),
  });
  await db.insert(resultAttempts).values({
    id: attemptId,
    projectId: s.projectId,
    taskId: s.taskId,
    cycle: 1,
    resultId,
    attemptNumber: 1,
    commandId: `backfill-${attemptId}`,
    summary: "Historical Result",
    requestHash: "c".repeat(64),
    validationRequired: false,
    state: "accepted",
  });
  await db
    .update(taskResults)
    .set({ currentAttemptId: attemptId })
    .where(eq(taskResults.id, resultId));
  await db.insert(resultItems).values({
    id: crypto.randomUUID(),
    projectId: s.projectId,
    attemptId,
    position: 0,
    registeredType: "action_receipt",
    role: "receipt",
    title: "Provider receipt",
    displayMetadata: {},
    actionReceiptId,
  });
  const [resultChannel] = await db
    .insert(taskChannels)
    .values({
      taskId: s.taskId,
      provider: "slack",
      kind: "thread",
      logicalKey: "delete-test",
      coordinates: { installationId: accountIntegrationId, channel: "C_DELETE", thread_ts: "1.0" },
    })
    .returning();
  if (!resultChannel) throw new Error("result channel missing");
  await db.insert(integrationOutbox).values({
    channelId: resultChannel.id,
    id: crypto.randomUUID(),
    projectId: s.projectId,
    taskId: s.taskId,
    accountId: s.accountId,
    destination: {
      provider: "slack",
      kind: "thread",
      connection: {
        accountId: s.accountId,
        provider: "slack",
        connectionKey: accountIntegrationId,
      },
      coordinates: { channel: "C_DELETE" },
      logicalKey: "delete-test",
    },
    op: "post",
    payload: { op: "post", text: "Result" },
    idempotencyKey: crypto.randomUUID(),
  });
  return { attemptId, bindingId };
}

async function leaseOneCoreDispatch(db: TestDb, projectId: string): Promise<void> {
  const [card] = await db
    .select({ id: integrationOutbox.id })
    .from(integrationOutbox)
    .where(eq(integrationOutbox.projectId, projectId))
    .limit(1);
  if (!card) throw new Error("provider card fixture missing");
  await db
    .update(integrationOutbox)
    .set({
      providerDispatchStartedAt: new Date(),
      providerDispatchLeaseUntil: new Date(Date.now() + 60_000),
    })
    .where(eq(integrationOutbox.id, card.id));
}

async function seedCrossProjectDocumentResult(
  db: TestDb,
  consumer: ScaffoldResult,
  source: ScaffoldResult,
) {
  const { integrationId, accountIntegrationId, providerScopeId } = await bindIntegration(
    db,
    source,
  );
  const documentId = `cross-source-document-${ulid()}`;
  const revisionId = `cross-source-revision-${ulid()}`;
  const entityId = `cross-source-entity-${ulid()}`;
  const bindingId = `cross-source-binding-${ulid()}`;
  const observationId = `cross-source-observation-${ulid()}`;
  const resultId = `cross-consumer-result-${ulid()}`;
  const attemptId = `cross-consumer-attempt-${ulid()}`;
  const revisionItemId = `cross-revision-item-${ulid()}`;
  const observationItemId = `cross-observation-item-${ulid()}`;
  const proposalId = `cross-source-proposal-${ulid()}`;
  const proposalItemId = `cross-proposal-item-${ulid()}`;
  const publicationId = `cross-publication-${ulid()}`;
  const reviewId = `cross-review-${ulid()}`;

  await insertDocumentFixtures(db, {
    id: documentId,
    projectId: source.projectId,
    taskId: source.taskId,
    sourceTaskId: source.taskId,
    sourceTaskNumber: source.taskNumber,
    sourceTaskTitle: "Cross-project source",
    currentRevisionId: revisionId,
    seq: 71,
    title: "External evidence",
    body: "Frozen external evidence.",
  });
  await db.insert(documentRevisions).values({
    id: revisionId,
    projectId: source.projectId,
    documentId,
    version: 1,
    canonicalMarkdown: "Frozen external evidence.",
    contentHash: `sha256:${"8".repeat(64)}`,
    title: "External evidence",
    kind: "general",
    rationale: "Cross-project source.",
    sourceKind: "backfill",
  });
  await db.insert(integrationEntities).values({
    id: entityId,
    accountId: source.accountId,
    providerScopeId,
    accountIntegrationId,
    entityKind: "document",
    externalId: `canvas-${entityId}`,
  });
  await db.insert(documentBindings).values({
    id: bindingId,
    accountId: source.accountId,
    projectId: source.projectId,
    documentId,
    accountIntegrationId,
    providerScopeId,
    integrationEntityId: entityId,
    projectIntegrationId: integrationId,
    creationProvenance: "cross_project_result_test",
  });
  await db.insert(documentObservations).values({
    id: observationId,
    projectId: source.projectId,
    number: 17_001,
    bindingId,
    documentId,
    documentRevisionId: revisionId,
    cause: "cross_project_result_test",
    observedAt: new Date(),
    availability: "available",
  });
  await db.insert(documentProposals).values({
    id: proposalId,
    accountId: source.accountId,
    documentProjectId: source.projectId,
    documentId,
    number: 1,
    taskProjectId: consumer.projectId,
    taskId: consumer.taskId,
    taskCycle: 1,
    baseRevisionId: revisionId,
    rootProposalId: proposalId,
    title: "External proposal",
    kind: "general",
    canonicalMarkdown: "Proposed external evidence.",
    contentHash: `sha256:${"d".repeat(64)}`,
    rationale: "Cross-project proposal source.",
    createdByAgentId: consumer.coordinator.id,
    createdByAgentWireName: consumer.coordinator.wireName,
  });

  await db.insert(taskResults).values({
    id: resultId,
    projectId: consumer.projectId,
    taskId: consumer.taskId,
    cycle: 1,
    number: 1,
    state: "accepted",
    acceptanceCause: "historical_success",
    acceptedAt: new Date(),
  });
  await db.insert(resultAttempts).values({
    id: attemptId,
    projectId: consumer.projectId,
    taskId: consumer.taskId,
    cycle: 1,
    resultId,
    attemptNumber: 1,
    commandId: `cross-submit-${attemptId}`,
    summary: "Consumer history",
    requestHash: "9".repeat(64),
    validationRequired: false,
    state: "accepted",
  });
  await db
    .update(taskResults)
    .set({ currentAttemptId: attemptId })
    .where(eq(taskResults.id, resultId));
  await db.insert(resultItems).values([
    {
      id: revisionItemId,
      projectId: consumer.projectId,
      attemptId,
      position: 0,
      registeredType: "document_revision",
      role: "primary",
      title: "External revision",
      displayMetadata: {
        ref: `unc://${source.projectSlug}/document/71-1`,
        contentHash: `sha256:${"8".repeat(64)}`,
      },
      documentId,
      documentRevisionId: revisionId,
    },
    {
      id: observationItemId,
      projectId: consumer.projectId,
      attemptId,
      position: 1,
      registeredType: "provider_observation",
      role: "supporting",
      title: "External observation",
      displayMetadata: { ref: `unc://${source.projectSlug}/slack/17001` },
      documentId,
      providerObservationId: observationId,
    },
    {
      id: proposalItemId,
      projectId: consumer.projectId,
      attemptId,
      position: 2,
      registeredType: "document_proposal",
      role: "primary",
      title: "External proposal",
      displayMetadata: {
        ref: `unc://${source.projectSlug}/document/71-1/proposal/1`,
        contentHash: `sha256:${"d".repeat(64)}`,
      },
      documentId,
      documentProposalId: proposalId,
    },
  ]);
  await db.insert(resultAttemptPublications).values({
    id: publicationId,
    projectId: consumer.projectId,
    taskId: consumer.taskId,
    resultId,
    attemptId,
    primaryItemId: revisionItemId,
    provider: "github",
    providerPullRequestId: `pr-${publicationId}`,
    providerPullRequestNumber: 17_001,
    providerPullRequestUrl: "https://github.com/example/repo/pull/17001",
    baseBranch: "main",
    headBranch: "unc/cross-project-result",
    submittedHeadSha: "a".repeat(40),
    publicationCommandId: `publish-${publicationId}`,
  });
  await db.insert(resultReviews).values({
    id: reviewId,
    projectId: consumer.projectId,
    taskId: consumer.taskId,
    resultId,
    attemptId,
    itemId: revisionItemId,
    decision: "accept",
    actorUserId: consumer.userId,
    ingress: "browser",
    providerObservationId: observationId,
    commandId: `review-${reviewId}`,
    requestHash: "b".repeat(64),
    actionRevision: 1,
  });

  return {
    documentId,
    revisionId,
    observationId,
    attemptId,
    revisionItemId,
    observationItemId,
    proposalItemId,
    publicationId,
    reviewId,
  };
}

describe("integration deletion regressions", () => {
  let db: TestDb;
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];

  beforeAll(async () => {
    ({ db, pglite } = await createTestDatabase());
  });
  afterAll(async () => {
    await destroyTestDatabase(pglite);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function withoutCheckout(options: Parameters<typeof scaffoldTask>[1]) {
    const s = await scaffoldTask(db, options);
    await db
      .update(agents)
      .set({ worktreePath: "", branchName: "" })
      .where(eq(agents.taskId, s.taskId));
    return s;
  }

  async function deleteProject(s: ScaffoldResult, id = s.projectId) {
    await expect(
      projectRouter.createCaller(ctxFor(db, s)).deleteForAccount({
        accountId: s.accountId,
        id,
      }),
    ).resolves.toEqual({ status: "deleted" });
    expect(await db.select().from(projects).where(eq(projects.id, id))).toEqual([]);
  }

  async function deleteAccount(s: ScaffoldResult) {
    await expect(
      accountRouter.createCaller(ctxFor(db, s)).delete({ accountId: s.accountId }),
    ).resolves.toEqual({ status: "deleted" });
  }

  it.each(["project", "account"] as const)(
    "%s deletion removes a cited provider unit after preserving it through preliminary cleanup",
    async (scope) => {
      const s = await withoutCheckout({ withWorker: false });
      await db.update(members).set({ role: "owner" }).where(eq(members.userId, s.userId));
      vi.spyOn(slackClient, "createSlackTeardownRevokeClient").mockReturnValue({
        authRevoke: async (_options, attempt) => {
          await attempt?.beforeAttempt?.();
          return { revoked: true };
        },
      });
      const provider = await seedCoreProviderUpload(db, s);
      const documentId = ulid();
      const revisionId = ulid();
      const body = `[provider](upload://${provider.upload.id})`;
      await insertDocumentFixtures(db, {
        id: documentId,
        projectId: s.projectId,
        seq: 901,
        placement: "library",
        title: "Provider reference",
        body,
        currentRevisionId: revisionId,
      });
      await db.insert(documentRevisions).values({
        id: revisionId,
        projectId: s.projectId,
        documentId,
        version: 1,
        canonicalMarkdown: body,
        contentHash: `sha256:${"a".repeat(64)}`,
        title: "Provider reference",
        rationale: "Deletion fixture",
        sourceKind: "backfill",
      });
      const ordinary = await writeUpload(db, {
        projectId: s.projectId,
        taskId: s.taskId,
        uploadedBy: s.userId,
        filename: "ordinary.txt",
        mimeType: "text/plain",
        body: Buffer.from("ordinary bytes"),
      });
      await db.transaction((tx) => deleteProjectTaskUploads(tx, [s.projectId]));
      expect(await db.select().from(uploads).where(eq(uploads.id, ordinary))).toEqual([]);
      expect(
        await db.select().from(uploads).where(eq(uploads.id, provider.upload.id)),
      ).toHaveLength(1);
      expect(
        await db.select().from(artifacts).where(eq(artifacts.id, provider.artifact.id)),
      ).toHaveLength(1);
      expect(
        await db
          .select()
          .from(integrationDeliveryAttachments)
          .where(eq(integrationDeliveryAttachments.id, provider.checkpoint.id)),
      ).toHaveLength(1);
      expect(await readUploadText(db, provider.upload)).toBe("provider bytes");

      if (scope === "project") {
        await deleteProject(s);
      } else {
        await deleteAccount(s);
      }
      expect(await db.select().from(uploads).where(eq(uploads.id, provider.upload.id))).toEqual([]);
      expect(
        await db.select().from(artifacts).where(eq(artifacts.id, provider.artifact.id)),
      ).toEqual([]);
      expect(
        await db
          .select()
          .from(integrationDeliveryAttachments)
          .where(eq(integrationDeliveryAttachments.id, provider.checkpoint.id)),
      ).toEqual([]);
      expect(await db.select().from(documents).where(eq(documents.id, documentId))).toEqual([]);
    },
  );

  it("project deletion pre-deletes integration bindings before workflows", async () => {
    const s = await withoutCheckout({ taskNumber: 701, taskSlug: "delete-project-integration" });
    await bindIntegration(db, s);
    await deleteProject(s);
    expect(
      await db
        .select()
        .from(projectIntegrations)
        .where(eq(projectIntegrations.projectId, s.projectId)),
    ).toHaveLength(0);
  });

  it("project deletion fails closed while a remote canvas cannot be cleaned through a revoked integration", async () => {
    const s = await withoutCheckout({
      taskNumber: 707,
      taskSlug: "delete-project-revoked-canvas",
    });
    await bindIntegration(db, s);
    const [integration] = await db
      .select({
        id: projectIntegrations.id,
        accountIntegrationId: projectIntegrations.accountIntegrationId,
        externalWorkspaceId: slackInstallationSecrets.externalWorkspaceId,
      })
      .from(projectIntegrations)
      .innerJoin(
        accountIntegrations,
        eq(accountIntegrations.id, projectIntegrations.accountIntegrationId),
      )
      .innerJoin(
        slackInstallationSecrets,
        eq(slackInstallationSecrets.accountIntegrationId, accountIntegrations.id),
      )
      .where(eq(projectIntegrations.projectId, s.projectId))
      .limit(1);
    const integrationId = integration?.id ?? "missing";
    const externalWorkspaceId = integration?.externalWorkspaceId ?? "missing";
    await db
      .update(projectIntegrations)
      .set({ disabledAt: new Date(), disabledReason: "revoked" })
      .where(eq(projectIntegrations.id, integrationId));
    await seedDetachedCleanupCanvas(db, {
      scaffold: s,
      accountIntegrationId: integration?.accountIntegrationId ?? "missing",
      projectIntegrationId: integrationId,
      externalWorkspaceId,
      bindingId: "binding_deleted_canvas",
      refId: "ref_deleted",
      canvasId: "F_UNREACHABLE",
      principalId: "C_DELETED",
    });

    await expect(
      projectRouter
        .createCaller(ctxFor(db, s))
        .deleteForAccount({ accountId: s.accountId, id: s.projectId }),
    ).resolves.toEqual({
      status: "blocked",
      reason: "canvas_cleanup_permanent",
      ownerForceAvailable: true,
    });
    const [surviving] = await db.select().from(projects).where(eq(projects.id, s.projectId));
    expect(surviving).toBeDefined();
    // The refused deletion stays recorded and keeps normal work fenced until the owner decides.
    expect(await readCanvasDeletionFence(db, s.projectId)).not.toBeNull();
    expect(
      await db
        .select({ blockedReason: hardDeletionRequests.blockedReason })
        .from(hardDeletionRequests)
        .where(eq(hardDeletionRequests.id, s.projectId)),
    ).toEqual([{ blockedReason: "canvas_cleanup_permanent" }]);
    // Reopened settings read a fresh list that still shows the blocked deletion.
    const listed = async () =>
      (
        await projectRouter.createCaller(ctxFor(db, s)).listForAccount({ accountId: s.accountId })
      ).find((row) => row.id === s.projectId);
    expect((await listed())?.deletion).toMatchObject({
      state: "blocked",
      reason: "canvas_cleanup_permanent",
      abandonedHooks: [],
    });

    await expect(
      projectRouter.createCaller(ctxFor(db, s)).deleteForAccount({
        accountId: s.accountId,
        id: s.projectId,
        forceAbandonSlackCanvases: true,
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    await db.update(members).set({ role: "owner" }).where(eq(members.userId, s.userId));
    const audit = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await expect(
      projectRouter.createCaller(ctxFor(db, s)).deleteForAccount({
        accountId: s.accountId,
        id: s.projectId,
        forceAbandonSlackCanvases: true,
      }),
    ).resolves.toEqual({ status: "deleted" });
    expect(await db.select().from(projects).where(eq(projects.id, s.projectId))).toHaveLength(0);
    expect(await listed()).toBeUndefined();
    expect(audit).toHaveBeenCalledWith(
      "[slack-canvas-audit] owner forced project deletion with abandoned canvases",
      expect.objectContaining({
        actorUserId: s.userId,
        projectId: s.projectId,
        canvases: [
          expect.objectContaining({
            canvasId: "F_UNREACHABLE",
            externalWorkspaceId,
            reason: "revoked",
          }),
        ],
      }),
    );
  });

  it("project deletion waits for a dispatch_unknown canvas create and completes once it settles", async () => {
    const s = await withoutCheckout({
      taskNumber: 709,
      taskSlug: "delete-unknown-canvas",
      repository: false,
    });
    const { integrationId, accountIntegrationId } = await bindIntegration(db, s);
    const [secret] = await db
      .select({ externalWorkspaceId: slackInstallationSecrets.externalWorkspaceId })
      .from(slackInstallationSecrets)
      .where(eq(slackInstallationSecrets.accountIntegrationId, accountIntegrationId));
    const seeded = await seedProviderDocumentBinding(db, {
      integration: {
        id: accountIntegrationId,
        accountId: s.accountId,
        provider: "slack",
        externalWorkspaceId: secret?.externalWorkspaceId ?? "missing",
      },
      projectId: s.projectId,
      projectIntegrationId: integrationId,
      documentId: null,
      externalId: "F_UNKNOWN_CREATE",
      binding: { id: "binding_unknown_create", creationProvenance: "deletion_regression" },
    });
    // The create's canvas id is not known yet: the provisioning binding names no entity.
    await db
      .update(documentBindings)
      .set({ integrationEntityId: null, state: "provisioning" })
      .where(eq(documentBindings.id, seeded.binding.id));
    await db.insert(slackCanvasBindingState).values({
      bindingId: seeded.binding.id,
      projectId: s.projectId,
      generation: 1,
      mirrorStatus: "active",
      refId: "ref_unknown_create",
    });
    const { step } = await seedPendingCreateOp(db, {
      accountId: s.accountId,
      projectId: s.projectId,
      bindingId: seeded.binding.id,
      generation: 1,
      boundary: "dispatch_unknown",
      accountIntegrationId,
      projectIntegrationId: integrationId,
      providerScopeId: seeded.providerScopeId,
      integrationEntityId: seeded.entity.id,
    });

    await expect(
      projectRouter
        .createCaller(ctxFor(db, s))
        .deleteForAccount({ accountId: s.accountId, id: s.projectId }),
    ).resolves.toEqual({ status: "deleting" });
    expect(await db.select().from(projects).where(eq(projects.id, s.projectId))).toHaveLength(1);
    // One retry while the provider outcome is unknown. A later pass may
    // finish only after reconciliation settles the operation.
    const pending = await drainDueJob(
      db,
      "hard-deletion-completion",
      new Date(Date.now() + 3_600_000),
      { maxBatches: 1 },
    );
    expect(pending).toMatchObject({ claimed: 1, failed: 0, errors: [] });
    expect(await db.select().from(projects).where(eq(projects.id, s.projectId))).toHaveLength(1);

    // Reconciliation settles the create without a canvas.
    if (!step) throw new Error("create step missing");
    await db
      .update(integrationActionReceiptSteps)
      .set({ state: "superseded" })
      .where(eq(integrationActionReceiptSteps.id, step.id));
    await drainDueJob(db, "hard-deletion-completion", new Date(Date.now() + 7_200_000));
    expect(await db.select().from(projects).where(eq(projects.id, s.projectId))).toHaveLength(0);
    expect(
      await db.select().from(hardDeletionRequests).where(eq(hardDeletionRequests.id, s.projectId)),
    ).toEqual([]);
  });

  it("account deletion pre-deletes integration bindings before workflows", async () => {
    const s = await withoutCheckout({ taskNumber: 702, taskSlug: "delete-account-integration" });
    await db.update(members).set({ role: "owner" }).where(eq(members.userId, s.userId));
    await bindIntegration(db, s);
    const revision = await readAuthConfigRevision(db);
    await deleteAccount(s);
    expect(await readAuthConfigRevision(db)).toBe(revision + 1);
    expect(await db.select().from(accounts).where(eq(accounts.id, s.accountId))).toHaveLength(0);
  });

  it("project deletion removes the complete Wave 1 Result and provider graph", async () => {
    const s = await withoutCheckout({ taskNumber: 709, taskSlug: "delete-project-wave-one" });
    await seedWave1DeletionGraph(db, s);
    await deleteProject(s);
    expect(await db.select().from(projects).where(eq(projects.id, s.projectId))).toHaveLength(0);
  });

  it("releases both project sides, wakes a foreign source task and collects only released foreign orphans", async () => {
    const doomed = await withoutCheckout({ taskSlug: "attachment-deletion-holder" });
    const foreign = await withoutCheckout({
      accountId: doomed.accountId,
      userId: doomed.userId,
      taskSlug: "attachment-deletion-source",
      taskStatus: "completed",
    });
    const orphanId = ulid();
    const survivorId = ulid();
    const draftId = ulid();
    await db.insert(wireframes).values([
      {
        id: orphanId,
        projectId: foreign.projectId,
        seq: 1,
        title: "Released orphan",
        currentRevisionId: ulid(),
        currentVersion: 1,
      },
      {
        id: survivorId,
        projectId: foreign.projectId,
        seq: 2,
        title: "Has another citation",
        currentRevisionId: ulid(),
        currentVersion: 1,
      },
      {
        id: draftId,
        projectId: foreign.projectId,
        seq: 3,
        title: "Unrelated draft",
        currentRevisionId: ulid(),
        currentVersion: 1,
      },
    ]);
    const doomedGrant = {
      accountId: doomed.accountId,
      taskProjectId: doomed.projectId,
      taskId: doomed.taskId,
      sourceProjectId: foreign.projectId,
      independent: true,
    };
    await db.insert(taskAttachments).values([
      { ...doomedGrant, id: ulid(), kind: "task", retentionSourceTaskId: foreign.taskId },
      {
        ...doomedGrant,
        id: ulid(),
        kind: "wireframe",
        wireframeId: orphanId,
        wireframeRole: "citation",
      },
      {
        ...doomedGrant,
        id: ulid(),
        kind: "wireframe",
        wireframeId: survivorId,
        wireframeRole: "citation",
      },
      {
        ...doomedGrant,
        id: ulid(),
        kind: "wireframe",
        taskProjectId: foreign.projectId,
        taskId: foreign.taskId,
        wireframeId: survivorId,
        wireframeRole: "citation",
      },
      {
        ...doomedGrant,
        id: ulid(),
        kind: "task",
        taskProjectId: foreign.projectId,
        taskId: foreign.taskId,
        sourceProjectId: doomed.projectId,
        retentionSourceTaskId: doomed.taskId,
      },
    ]);
    await db
      .update(tasks)
      .set({ taskDataRetentionDueAt: null })
      .where(eq(tasks.id, foreign.taskId));

    await deleteProject(doomed);

    expect(await db.select().from(projects).where(eq(projects.id, doomed.projectId))).toEqual([]);
    expect(
      await db
        .select({ wireframeId: taskAttachments.wireframeId })
        .from(taskAttachments)
        .where(eq(taskAttachments.accountId, doomed.accountId)),
    ).toEqual([{ wireframeId: survivorId }]);
    expect(
      (
        await db
          .select({ id: wireframes.id })
          .from(wireframes)
          .where(eq(wireframes.projectId, foreign.projectId))
      )
        .map(({ id }) => id)
        .sort(),
    ).toEqual([survivorId, draftId].sort());
    expect(
      (
        await db
          .select({ due: tasks.taskDataRetentionDueAt })
          .from(tasks)
          .where(eq(tasks.id, foreign.taskId))
      )[0]?.due,
    ).toBeInstanceOf(Date);
  });

  it("clears Wave 1 observation pointers only after deleting their attempts", async () => {
    const s = await scaffoldTask(db, { taskNumber: 711, taskSlug: "wave-one-clear-exemption" });
    const seeded = await seedWave1DeletionGraph(db, s);
    await db.transaction((tx) => preDeleteWave1ProjectData(tx, [s.projectId]));
    expect(
      await db.select().from(resultAttempts).where(eq(resultAttempts.id, seeded.attemptId)),
    ).toHaveLength(0);
    expect(
      await db.select().from(documentBindings).where(eq(documentBindings.id, seeded.bindingId)),
    ).toHaveLength(0);
    expect(
      await db
        .select()
        .from(resultInputInvalidationIntents)
        .where(eq(resultInputInvalidationIntents.projectId, s.projectId)),
    ).toHaveLength(0);
  });

  it("account deletion removes the complete Wave 1 Result and provider graph", async () => {
    const s = await withoutCheckout({ taskNumber: 710, taskSlug: "delete-account-wave-one" });
    await db.update(members).set({ role: "owner" }).where(eq(members.userId, s.userId));
    await seedWave1DeletionGraph(db, s);
    await deleteAccount(s);
    expect(await db.select().from(accounts).where(eq(accounts.id, s.accountId))).toHaveLength(0);
  });

  it("deletes a source project while preserving consumer Result reviews and publications", async () => {
    const consumer = await scaffoldTask(db, {
      taskNumber: 17_101,
      taskSlug: "cross-result-consumer",
    });
    const source = await withoutCheckout({
      accountId: consumer.accountId,
      userId: consumer.userId,
      taskNumber: 17_102,
      taskSlug: "cross-result-source",
    });
    const seeded = await seedCrossProjectDocumentResult(db, consumer, source);

    await deleteProject(consumer, source.projectId);

    const items = await db
      .select()
      .from(resultItems)
      .where(eq(resultItems.attemptId, seeded.attemptId));
    expect(items).toHaveLength(3);
    expect(items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: seeded.revisionItemId,
          registeredType: "document_revision",
          documentId: null,
          documentRevisionId: null,
          title: "External revision",
        }),
        expect.objectContaining({
          id: seeded.observationItemId,
          registeredType: "provider_observation",
          documentId: null,
          providerObservationId: null,
          title: "External observation",
        }),
        expect.objectContaining({
          id: seeded.proposalItemId,
          registeredType: "document_proposal",
          documentId: null,
          documentProposalId: null,
          title: "External proposal",
        }),
      ]),
    );
    const [review] = await db
      .select()
      .from(resultReviews)
      .where(eq(resultReviews.id, seeded.reviewId));
    expect(review).toMatchObject({
      itemId: seeded.revisionItemId,
      providerObservationId: null,
      decision: "accept",
    });
    expect(
      await db
        .select()
        .from(resultAttemptPublications)
        .where(eq(resultAttemptPublications.id, seeded.publicationId)),
    ).toHaveLength(1);

    const attemptView = await loadResultAttemptView(db, {
      taskId: consumer.taskId,
      attemptId: seeded.attemptId,
      validationRequired: false,
    });
    expect(attemptView.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "document_revision",
          title: "External revision",
          source: "source unavailable",
          displayMetadata: {
            ref: `unc://${source.projectSlug}/document/71-1`,
            contentHash: `sha256:${"8".repeat(64)}`,
          },
        }),
        expect.objectContaining({
          type: "provider_observation",
          title: "External observation",
          source: "source unavailable",
        }),
        expect.objectContaining({
          type: "document_proposal",
          title: "External proposal",
          source: "source unavailable",
        }),
      ]),
    );
    expect(attemptView.publication).toMatchObject({
      state: "designated",
      designation: { id: seeded.publicationId },
    });
    expect(attemptView.review).toBe("accepted");

    const external = await loadExternalResultForAttempt(db, consumer.taskId, seeded.attemptId);
    expect(external?.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "document_revision",
          title: "External revision",
          source: "source unavailable",
        }),
        expect.objectContaining({
          type: "provider_observation",
          title: "External observation",
          source: "source unavailable",
        }),
        expect.objectContaining({
          type: "document_proposal",
          title: "External proposal",
          source: "source unavailable",
        }),
      ]),
    );
    expect(external?.publication).toMatchObject({
      state: "designated",
      designation: { id: seeded.publicationId },
    });
  });

  it("deletes a consumer project without collecting cross-project source data", async () => {
    const consumer = await withoutCheckout({
      taskNumber: 17_103,
      taskSlug: "deleted-cross-result-consumer",
    });
    const source = await scaffoldTask(db, {
      accountId: consumer.accountId,
      userId: consumer.userId,
      taskNumber: 17_104,
      taskSlug: "surviving-cross-result-source",
    });
    const seeded = await seedCrossProjectDocumentResult(db, consumer, source);

    await deleteProject(consumer);

    expect(
      await db.select().from(documents).where(eq(documents.id, seeded.documentId)),
    ).toHaveLength(1);
    expect(
      await db.select().from(documentRevisions).where(eq(documentRevisions.id, seeded.revisionId)),
    ).toHaveLength(1);
    expect(
      await db
        .select()
        .from(documentObservations)
        .where(eq(documentObservations.id, seeded.observationId)),
    ).toHaveLength(1);
  });

  it("project deletion refuses an in-flight card before tearing down the project", async () => {
    const s = await withoutCheckout({ taskNumber: 711, taskSlug: "delete-project-card-lease" });
    await seedWave1DeletionGraph(db, s);
    await leaseOneCoreDispatch(db, s.projectId);
    const refId = crypto.randomUUID();
    await db.insert(taskChannels).values({
      id: refId,
      taskId: s.taskId,
      provider: "slack",
      logicalKey: `slack:T_DELETE:C_DELETE:${crypto.randomUUID()}`,
      kind: "thread",
      coordinates: {},
    });

    await expect(
      projectRouter.createCaller(ctxFor(db, s)).deleteForAccount({
        accountId: s.accountId,
        id: s.projectId,
      }),
    ).resolves.toEqual({ status: "deleting" });

    const [project] = await db.select().from(projects).where(eq(projects.id, s.projectId));
    const [binding] = await db
      .select()
      .from(projectIntegrations)
      .where(eq(projectIntegrations.projectId, s.projectId));
    const [ref] = await db.select().from(taskChannels).where(eq(taskChannels.id, refId));
    expect(project).toBeDefined();
    expect(await readCanvasDeletionFence(db, s.projectId)).not.toBeNull();
    expect(project?.flags?.providerReportDeletionToken).toBeUndefined();
    expect(binding?.disabledAt).toBeNull();
    expect(ref?.status).toBe("closed");
    expect(ref?.closedAt).toBeInstanceOf(Date);
  });

  it("an accepted account removal runs while an in-flight card blocks deletion", async () => {
    const s = await withoutCheckout({ taskNumber: 712, taskSlug: "delete-account-card-lease" });
    const { runtimeId } = await createTestRuntime(db, { accountId: s.accountId });
    await db.update(agents).set({ runtimeId }).where(eq(agents.id, s.coordinator.id));
    const session = await connectTestRuntime(db, runtimeId);
    const send = checkedSpyOn(runtimeCommands, "sendRuntimeCommand").mockImplementation(
      async (...args) => {
        const ack = await acceptRuntimeCommand(...args);
        if (args[1].type === "RemoveAgent") return { ...ack, result: { done: true } };
        if (args[1].type === "ListAgentIds") return { ...ack, result: { ids: [], next: null } };
        return ack;
      },
    );
    const caller = accountRouter.createCaller(ctxFor(db, s));
    await db.update(members).set({ role: "member" }).where(eq(members.userId, s.userId));
    await expect(caller.delete({ accountId: s.accountId })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    expect(await removalPending(db, runtimeId, s.coordinator.id)).toBeUndefined();
    const [notAccepted] = await db.select().from(accounts).where(eq(accounts.id, s.accountId));
    expect(notAccepted?.deletionStartedAt).toBeNull();
    expect(send).not.toHaveBeenCalled();

    await db.update(members).set({ role: "owner" }).where(eq(members.userId, s.userId));
    await seedWave1DeletionGraph(db, s);
    await leaseOneCoreDispatch(db, s.projectId);
    const [binding] = await db
      .select()
      .from(projectIntegrations)
      .where(eq(projectIntegrations.projectId, s.projectId));
    if (!binding) throw new Error("provider binding fixture missing");

    await expect(
      accountRouter.createCaller(ctxFor(db, s)).delete({ accountId: s.accountId }),
    ).resolves.toEqual({ status: "deleting" });

    const [accepted] = await db.select().from(accounts).where(eq(accounts.id, s.accountId));
    expect(accepted?.deletionStartedAt).toBeInstanceOf(Date);
    expect(await removalPending(db, runtimeId, s.coordinator.id)).toMatchObject({ scope: "agent" });

    const [installation] = await db
      .select()
      .from(accountIntegrations)
      .where(eq(accountIntegrations.id, binding.accountIntegrationId));
    const [project] = await db.select().from(projects).where(eq(projects.id, s.projectId));
    expect(installation?.disabledAt).toBeNull();
    expect(project).toBeDefined();
    expect(await readCanvasDeletionFence(db, s.projectId)).not.toBeNull();
    expect(project?.flags?.providerReportDeletionToken).toBeUndefined();

    const [lease] = await claimDueWakeups(db, {
      lane: "service",
      localSessions: [session],
      limit: 1,
    });
    if (!lease) throw new Error("Missing ordinary removal lease");
    try {
      await runRuntimeServicePass(lease, { db });
    } finally {
      await completeWakeup(db, runtimeId, lease.leaseToken, {
        lane: "service",
        nextDueAt: null,
        failed: false,
        interrupted: true,
      });
    }
    expect(send.mock.calls.map(([, command]) => command)).toContainEqual({
      type: "RemoveAgent",
      agentId: s.coordinator.id,
    });
    expect(await removalPending(db, runtimeId, s.coordinator.id)).toBeUndefined();
    await expect(
      db.transaction((tx) => lockAccountNotDeleting(tx, s.accountId)),
    ).rejects.toMatchObject({
      code: "account_deletion_started",
    });

    await db
      .update(integrationOutbox)
      .set({ providerDispatchStartedAt: null, providerDispatchLeaseUntil: null })
      .where(eq(integrationOutbox.projectId, s.projectId));
    await db
      .update(hardDeletionRequests)
      .set({ retryNotBefore: null })
      .where(eq(hardDeletionRequests.id, s.accountId));
    vi.spyOn(slackClient, "createSlackTeardownRevokeClient").mockReturnValue({
      authRevoke: async (_options, attempt) => {
        await attempt?.beforeAttempt?.();
        return { revoked: true };
      },
    });
    await deleteAccount(s);
    expect(await db.select().from(accounts).where(eq(accounts.id, s.accountId))).toEqual([]);
  });

  it("account owner can explicitly abandon canvases after permanent cleanup failure", async () => {
    const s = await withoutCheckout({
      taskNumber: 708,
      taskSlug: "delete-account-revoked-canvas",
    });
    await db.update(members).set({ role: "owner" }).where(eq(members.userId, s.userId));
    await bindIntegration(db, s);
    const [integration] = await db
      .select({
        id: projectIntegrations.id,
        accountIntegrationId: projectIntegrations.accountIntegrationId,
        externalWorkspaceId: slackInstallationSecrets.externalWorkspaceId,
      })
      .from(projectIntegrations)
      .innerJoin(
        accountIntegrations,
        eq(accountIntegrations.id, projectIntegrations.accountIntegrationId),
      )
      .innerJoin(
        slackInstallationSecrets,
        eq(slackInstallationSecrets.accountIntegrationId, accountIntegrations.id),
      )
      .where(eq(projectIntegrations.projectId, s.projectId))
      .limit(1);
    const integrationId = integration?.id ?? "missing";
    const externalWorkspaceId = integration?.externalWorkspaceId ?? "missing";
    await db
      .update(projectIntegrations)
      .set({ disabledAt: new Date(), disabledReason: "revoked" })
      .where(eq(projectIntegrations.id, integrationId));
    await seedDetachedCleanupCanvas(db, {
      scaffold: s,
      accountIntegrationId: integration?.accountIntegrationId ?? "missing",
      projectIntegrationId: integrationId,
      externalWorkspaceId,
      bindingId: "binding_abandoned_account_canvas",
      refId: "ref_account_deleted",
      canvasId: "F_ACCOUNT_UNREACHABLE",
      principalId: "C_ACCOUNT",
    });

    await expect(
      accountRouter.createCaller(ctxFor(db, s)).delete({ accountId: s.accountId }),
    ).resolves.toEqual({
      status: "blocked",
      reason: "canvas_cleanup_permanent",
      ownerForceAvailable: true,
    });
    expect(await db.select().from(accounts).where(eq(accounts.id, s.accountId))).toHaveLength(1);

    const audit = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await expect(
      accountRouter.createCaller(ctxFor(db, s)).delete({
        accountId: s.accountId,
        forceAbandonSlackCanvases: true,
      }),
    ).resolves.toEqual({ status: "deleted" });
    expect(await db.select().from(accounts).where(eq(accounts.id, s.accountId))).toHaveLength(0);
    expect(audit).toHaveBeenCalledWith(
      "[slack-canvas-audit] owner forced account deletion with abandoned canvases",
      expect.objectContaining({
        actorUserId: s.userId,
        canvases: [
          expect.objectContaining({
            projectId: s.projectId,
            canvasId: "F_ACCOUNT_UNREACHABLE",
            externalWorkspaceId,
            reason: "revoked",
          }),
        ],
      }),
    );
  });

  // `documents.task_id` is ON DELETE SET NULL so a spec outlives its task — which
  // means the project/account delete paths (which pre-delete `tasks`, then let the
  // project cascade run) must still be able to drop the project. A RESTRICT edge or
  // a wrong cascade order here would make project deletion impossible; W5 failed a
  // validation round on exactly that class of FK.
  async function seedDocument(s: ScaffoldResult): Promise<string> {
    const documentId = crypto.randomUUID();
    await insertDocumentFixtures(db, {
      id: documentId,
      projectId: s.projectId,
      taskId: s.taskId,
      sourceTaskId: s.taskId,
      sourceTaskNumber: s.taskNumber,
      sourceTaskTitle: "Deletion source",
      seq: 1,
      kind: GENERAL_DOCUMENT_KIND_NAME,
      title: "Spec",
      body: "## Goals\n\nShip it.",
    });
    return documentId;
  }

  it.each(["project", "account"] as const)(
    "%s deletion finishes with an offline runtime and does not invent an owner for a path",
    async (scope) => {
      const owned = await scaffoldTask(db, { withWorker: true });
      const pathOnly = owned.worker;
      if (!pathOnly) throw new Error("Missing path-only worker");
      const { runtimeId } = await createTestRuntime(db, { accountId: owned.accountId });
      await db
        .update(agents)
        .set({ runtimeId, state: "working" })
        .where(eq(agents.id, owned.coordinator.id));
      const documentId = await seedDocument(owned);
      await db.update(members).set({ role: "owner" }).where(eq(members.userId, owned.userId));

      if (scope === "project") await deleteProject(owned);
      else await deleteAccount(owned);

      expect(await db.select().from(agents).where(eq(agents.taskId, owned.taskId))).toEqual([]);
      expect(await db.select().from(documents).where(eq(documents.id, documentId))).toEqual([]);
      const removal = await removalPending(db, runtimeId, owned.coordinator.id);
      expect(await removalPending(db, runtimeId, pathOnly.id)).toBeUndefined();
      if (scope === "project") {
        expect(removal).toMatchObject({ scope: "agent", attemptedAt: null });
        await deleteAccount(owned);
      }
      expect(await removalPending(db, runtimeId, owned.coordinator.id)).toBeUndefined();
    },
  );

  it("keeps cross-account removal scope tied to the task, not the runtime", async () => {
    const doomed = await withoutCheckout({ withWorker: false });
    const stays = await withoutCheckout({ withWorker: false });
    const { runtimeId: deletedRuntime } = await createTestRuntime(db, {
      accountId: doomed.accountId,
    });
    const { runtimeId: retainedRuntime } = await createTestRuntime(db, {
      accountId: stays.accountId,
    });
    await db
      .update(agents)
      .set({ runtimeId: retainedRuntime })
      .where(eq(agents.id, doomed.coordinator.id));
    await db
      .update(agents)
      .set({ runtimeId: deletedRuntime })
      .where(eq(agents.id, stays.coordinator.id));
    await db.transaction((tx) =>
      requestAgentDataRemoval(tx, [
        { agentId: doomed.coordinator.id, runtimeId: retainedRuntime, scope: "checkout" },
      ]),
    );
    await db.update(members).set({ role: "owner" }).where(eq(members.userId, doomed.userId));

    await deleteAccount(doomed);

    expect(await removalPending(db, retainedRuntime, doomed.coordinator.id)).toMatchObject({
      scope: "agent",
    });
    expect(await removalPending(db, retainedRuntime, stays.coordinator.id)).toBeUndefined();
    expect(await db.select().from(runtimes).where(eq(runtimes.id, deletedRuntime))).toEqual([]);
    expect(await db.select().from(agents).where(eq(agents.id, doomed.coordinator.id))).toEqual([]);
    const [stranded] = await db.select().from(agents).where(eq(agents.id, stays.coordinator.id));
    expect(stranded).toMatchObject({ runtimeId: null });
  });

  it("project deletion drops the documents it owns", async () => {
    const s = await withoutCheckout({ taskNumber: 705, taskSlug: "delete-project-documents" });
    const documentId = await seedDocument(s);
    await deleteProject(s);
    expect(await db.select().from(documents).where(eq(documents.id, documentId))).toHaveLength(0);
  });

  it("account deletion drops the documents its projects own", async () => {
    const s = await withoutCheckout({ taskNumber: 706, taskSlug: "delete-account-documents" });
    await db.update(members).set({ role: "owner" }).where(eq(members.userId, s.userId));
    const documentId = await seedDocument(s);
    await deleteAccount(s);
    expect(await db.select().from(accounts).where(eq(accounts.id, s.accountId))).toHaveLength(0);
    expect(await db.select().from(documents).where(eq(documents.id, documentId))).toHaveLength(0);
  });

  it("member removal closes owned side channels and preserves their historical ownership", async () => {
    const s = await scaffoldTask(db, { taskNumber: 703, taskSlug: "remove-breakout-owner" });
    await db.update(members).set({ role: "owner" }).where(eq(members.userId, s.userId));
    const userId = crypto.randomUUID();
    const memberId = crypto.randomUUID();
    await db.insert(users).values({ id: userId, name: "departed", email: `${userId}@test.local` });
    await db.insert(members).values({
      id: memberId,
      organizationId: s.accountId,
      userId,
      role: "member",
      createdAt: new Date(),
    });
    const closedAt = new Date("2026-01-02T03:04:05.000Z");
    await db.insert(taskChannels).values({
      id: crypto.randomUUID(),
      taskId: s.taskId,
      provider: "slack",
      logicalKey: `T:D:${crypto.randomUUID()}`,
      kind: "dm",
      side: true,
      privacy: "private",
      ownerUserId: userId,
      closedAt,
      coordinates: {},
      status: "closed",
    });
    const activeExternalId = `T:D:${crypto.randomUUID()}`;
    await db.insert(taskChannels).values({
      id: crypto.randomUUID(),
      taskId: s.taskId,
      provider: "slack",
      logicalKey: activeExternalId,
      kind: "dm",
      side: true,
      privacy: "private",
      ownerUserId: userId,
      coordinates: {},
    });
    await memberRouter.createCaller(ctxFor(db, s)).remove({ accountId: s.accountId, memberId });
    const refs = await db.select().from(taskChannels).where(eq(taskChannels.taskId, s.taskId));
    const alreadyClosed = refs.find((ref) => ref.logicalKey !== activeExternalId);
    const closedDuringOffboarding = refs.find((ref) => ref.logicalKey === activeExternalId);
    expect(alreadyClosed?.ownerUserId).toBe(userId);
    expect(alreadyClosed?.closedAt).toEqual(closedAt);
    expect(closedDuringOffboarding?.ownerUserId).toBe(userId);
    expect(closedDuringOffboarding?.status).toBe("closed");
    expect(closedDuringOffboarding?.closedAt).toBeInstanceOf(Date);
  });
});
