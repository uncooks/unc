import { createTestRuntime } from "../helpers/runtime-fixtures";
import { encryptSlackInstallationSecrets } from "@/server/app-secrets";
import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import {
  accountIntegrations,
  documentBindings,
  documentObservations,
  documentRevisions,
  integrationEntities,
  integrationActionReceipts,
  projectIntegrations,
  resultAttempts,
  slackInstallationSecrets,
  taskResults,
} from "@/server/db/schema";
import { describeDbError } from "@/server/db/error";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";
import { insertDocumentFixtures } from "../helpers/document-fixtures";
import { seedProviderScope } from "../helpers/provider";

async function expectConstraint(promise: PromiseLike<object>, name: string): Promise<void> {
  try {
    await promise;
    throw new Error(`expected ${name}`);
  } catch (error) {
    expect(describeDbError(error)?.constraint).toBe(name);
  }
}

describe("provider-neutral document schema constraints", () => {
  let db: TestDb;
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
  let s: ScaffoldResult;
  let other: ScaffoldResult;
  let acting: ScaffoldResult;
  let providerScopeId: string;

  beforeAll(async () => {
    ({ db, pglite } = await createTestDatabase());
    s = await scaffoldTask(db, { taskNumber: 1821, taskSlug: "provider-document-schema" });
    acting = await scaffoldTask(db, {
      accountId: s.accountId,
      userId: s.userId,
      taskNumber: 1823,
      taskSlug: "provider-document-schema-acting",
    });
    other = await scaffoldTask(db, {
      taskNumber: 1822,
      taskSlug: "provider-document-schema-other",
    });
    await createTestRuntime(db, {
      id: "provider-queue",
      accountId: s.accountId,
      name: "Provider",
    });
    await db.insert(accountIntegrations).values({
      id: "provider-installation",
      accountId: s.accountId,
      provider: "slack",
      displayName: "Slack",
    });
    await db.insert(slackInstallationSecrets).values({
      accountIntegrationId: "provider-installation",
      accountId: s.accountId,
      provider: "slack",
      externalWorkspaceId: "T-provider",
      ...encryptSlackInstallationSecrets(
        "provider-installation",
        "xoxb-provider",
        "signing-provider",
      ),
      botUserId: "U-provider",
      selfServeClaimEnabled: true,
    });
    await db.insert(projectIntegrations).values({
      id: "provider-binding",
      accountId: s.accountId,
      projectId: s.projectId,
      accountIntegrationId: "provider-installation",
      runtimeId: "provider-queue",
      workflowId: s.workflowId,
      createdBy: s.userId,
    });
    providerScopeId = await seedProviderScope(db, {
      id: "provider-installation",
      accountId: s.accountId,
      provider: "slack",
      displayName: "Slack",
      externalWorkspaceId: "T-provider",
    });
    await db.insert(integrationEntities).values([
      {
        id: "provider-entity-a",
        accountId: s.accountId,
        providerScopeId,
        accountIntegrationId: "provider-installation",
        entityKind: "document",
        externalId: "canvas-a",
      },
      {
        id: "provider-entity-b",
        accountId: s.accountId,
        providerScopeId,
        accountIntegrationId: "provider-installation",
        entityKind: "document",
        externalId: "canvas-b",
      },
    ]);
    for (const [id, seq] of [
      ["provider-doc-a", 1],
      ["provider-doc-b", 2],
    ] as const) {
      await insertDocumentFixtures(db, {
        id,
        projectId: s.projectId,
        taskId: s.taskId,
        seq,
        title: id,
        body: id,
        sourceTaskId: s.taskId,
        sourceTaskNumber: s.taskNumber,
        sourceTaskTitle: "Provider document source",
        currentRevisionId: `${id}-revision`,
      });
      await db.insert(documentRevisions).values({
        id: `${id}-revision`,
        projectId: s.projectId,
        documentId: id,
        version: 1,
        canonicalMarkdown: id,
        contentHash: `sha256:${createHash("sha256").update(`${id}\n${id}`).digest("hex")}`,
        title: id,
        rationale: "Fixture",
        sourceKind: "backfill",
      });
    }
    await db.insert(documentBindings).values({
      id: "document-binding-a",
      accountId: s.accountId,
      projectId: s.projectId,
      documentId: "provider-doc-a",
      accountIntegrationId: "provider-installation",
      providerScopeId,
      integrationEntityId: "provider-entity-a",
      projectIntegrationId: "provider-binding",
      creationProvenance: "fixture",
      createdByUserId: s.userId,
    });
    await createTestRuntime(db, {
      id: "provider-queue-other",
      accountId: other.accountId,
      name: "Provider other",
    });
    await db.insert(accountIntegrations).values({
      id: "provider-installation-other",
      accountId: other.accountId,
      provider: "slack",
      displayName: "Slack other",
    });
    await db.insert(slackInstallationSecrets).values({
      accountIntegrationId: "provider-installation-other",
      accountId: other.accountId,
      provider: "slack",
      externalWorkspaceId: "T-provider-other",
      ...encryptSlackInstallationSecrets(
        "provider-installation-other",
        "xoxb-provider-other",
        "signing-provider-other",
      ),
      botUserId: "U-provider-other",
      selfServeClaimEnabled: true,
    });
    await db.insert(projectIntegrations).values({
      id: "provider-binding-other",
      accountId: other.accountId,
      projectId: other.projectId,
      accountIntegrationId: "provider-installation-other",
      runtimeId: "provider-queue-other",
      workflowId: other.workflowId,
      createdBy: other.userId,
    });
    await db.insert(taskResults).values({
      id: "provider-result-other",
      projectId: other.projectId,
      taskId: other.taskId,
      cycle: 1,
      number: 1,
    });
    await db.insert(resultAttempts).values({
      id: "provider-attempt-other",
      projectId: other.projectId,
      taskId: other.taskId,
      cycle: 1,
      resultId: "provider-result-other",
      attemptNumber: 1,
      commandId: "provider-submit-other",
      summary: "Provider result other",
      requestHash: "b".repeat(64),
      validationRequired: false,
    });
  });

  afterAll(async () => destroyTestDatabase(pglite));

  it("allows only one live entity per document and one live document per entity", async () => {
    await expectConstraint(
      db.insert(documentBindings).values({
        id: "document-binding-same-document",
        accountId: s.accountId,
        projectId: s.projectId,
        documentId: "provider-doc-a",
        accountIntegrationId: "provider-installation",
        providerScopeId,
        integrationEntityId: "provider-entity-b",
        projectIntegrationId: "provider-binding",
        creationProvenance: "fixture",
      }),
      "document_bindings_live_document_uidx",
    );
    await expectConstraint(
      db.insert(documentBindings).values({
        id: "document-binding-same-entity",
        accountId: s.accountId,
        projectId: s.projectId,
        documentId: "provider-doc-b",
        accountIntegrationId: "provider-installation",
        providerScopeId,
        integrationEntityId: "provider-entity-a",
        projectIntegrationId: "provider-binding",
        creationProvenance: "fixture",
      }),
      "document_bindings_live_entity_uidx",
    );
  });

  it("stores the action receipt access fence and rejects negative revisions", async () => {
    const base = {
      accountId: s.accountId,
      projectId: s.projectId,
      accountIntegrationId: "provider-installation",
      projectIntegrationId: "provider-binding",
      authorizingUserId: s.userId,
      actingTaskProjectId: s.projectId,
      taskId: s.taskId,
      providerOperation: "update_document",
      target: "canvas-a",
      targetKind: "external" as const,
      providerScopeId,
      integrationEntityId: "provider-entity-a",
      documentBindingId: "document-binding-a",
      lifecycleRevision: 0,
      bindingRevision: 0,
      preparedPayloadHash: "a".repeat(64),
      state: "ambiguous" as const,
    };
    const [stored] = await db
      .insert(integrationActionReceipts)
      .values({
        ...base,
        id: "provider-action-access-fence",
        idempotencyKey: "provider-action-access-fence",
        accessRevision: 7,
      })
      .returning();
    expect(stored?.accessRevision).toBe(7);
    await expectConstraint(
      db.insert(integrationActionReceipts).values({
        ...base,
        id: "provider-action-negative-access",
        idempotencyKey: "provider-action-negative-access",
        accessRevision: -1,
      }),
      "integration_action_receipts_target_fence_check",
    );
  });

  it("separates provider ownership from a same-account acting task project", async () => {
    const base = {
      accountId: s.accountId,
      projectId: s.projectId,
      accountIntegrationId: "provider-installation",
      projectIntegrationId: "provider-binding",
      authorizingUserId: s.userId,
      providerOperation: "update_document",
      target: "canvas-a",
      targetKind: "external" as const,
      preparedPayloadHash: "c".repeat(64),
      state: "ambiguous" as const,
    };
    await expect(
      db.insert(integrationActionReceipts).values({
        ...base,
        id: "provider-action-cross-project",
        idempotencyKey: "provider-action-cross-project",
        actingTaskProjectId: acting.projectId,
        taskId: acting.taskId,
      }),
    ).resolves.toBeDefined();
    await expectConstraint(
      db.insert(integrationActionReceipts).values({
        ...base,
        id: "provider-action-wrong-task-project",
        idempotencyKey: "provider-action-wrong-task-project",
        actingTaskProjectId: s.projectId,
        taskId: acting.taskId,
      }),
      "integration_action_receipts_acting_task_fkey",
    );
    await expectConstraint(
      db.insert(integrationActionReceipts).values({
        ...base,
        id: "provider-action-half-task-owner",
        idempotencyKey: "provider-action-half-task-owner",
        taskId: acting.taskId,
      }),
      "integration_action_receipts_task_project_pair_check",
    );
  });

  it("fences an observation to an exact revision", async () => {
    await db.insert(documentObservations).values({
      id: "observation-a",
      projectId: s.projectId,
      number: 10001,
      bindingId: "document-binding-a",
      documentId: "provider-doc-a",
      documentRevisionId: "provider-doc-a-revision",
      cause: "fixture",
      observedAt: new Date(),
      availability: "available",
    });
    await expectConstraint(
      db.insert(documentObservations).values({
        id: "observation-wrong-revision",
        projectId: s.projectId,
        number: 10002,
        bindingId: "document-binding-a",
        documentId: "provider-doc-a",
        documentRevisionId: "provider-doc-b-revision",
        cause: "fixture",
        observedAt: new Date(),
        availability: "available",
      }),
      "document_observations_revision_fkey",
    );
  });

  it("fences the current observation to its own binding and document", async () => {
    await db.insert(documentBindings).values({
      id: "document-binding-b",
      accountId: s.accountId,
      projectId: s.projectId,
      documentId: "provider-doc-b",
      accountIntegrationId: "provider-installation",
      providerScopeId,
      integrationEntityId: "provider-entity-b",
      projectIntegrationId: "provider-binding",
      creationProvenance: "fixture",
    });
    await db.insert(documentObservations).values([
      {
        id: "observation-current-a",
        projectId: s.projectId,
        number: 10003,
        bindingId: "document-binding-a",
        documentId: "provider-doc-a",
        documentRevisionId: "provider-doc-a-revision",
        cause: "fixture",
        observedAt: new Date(),
        availability: "available",
      },
      {
        id: "observation-current-b",
        projectId: s.projectId,
        number: 10004,
        bindingId: "document-binding-b",
        documentId: "provider-doc-b",
        documentRevisionId: "provider-doc-b-revision",
        cause: "fixture",
        observedAt: new Date(),
        availability: "available",
      },
    ]);
    await expectConstraint(
      db
        .update(documentBindings)
        .set({ currentObservationId: "observation-current-b" })
        .where(eq(documentBindings.id, "document-binding-a")),
      "document_bindings_current_observation_fkey",
    );
    await db
      .update(documentBindings)
      .set({ currentObservationId: "observation-current-a" })
      .where(eq(documentBindings.id, "document-binding-a"));
  });
});
