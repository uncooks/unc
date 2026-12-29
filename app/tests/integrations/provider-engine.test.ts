import {
  confirmProviderDocumentObservation,
  recordImportedProviderObservationInTransaction,
} from "@/server/engine/documents";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { lockAccountNotDeleting } from "@/server/db/account-deletion-authority";
import { encryptSlackInstallationSecrets } from "@/server/app-secrets";
import { seedMcpSecrets } from "../helpers/secrets";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import {
  accountIntegrationProjects,
  accountIntegrations,
  documentBindings,
  documentObservations,
  documentRevisions,
  externalIdentities,
  integrationEntities,
  resultInputInvalidationIntents,
  projectIntegrations,
  projects,
  roles,
  slackInstallationSecrets,
  slackProjectBindingSettings,
  workflows,
} from "@/server/db/schema";
import {
  listAccessibleIntegrations,
  lockProviderBindingContext,
  resolveAccessibleIntegration,
} from "@/server/integrations/access";
import {
  ProviderEntityError,
  bindProviderDocument,
  setProviderEntityAvailability,
  upsertProviderEntity,
} from "@/server/integrations/provider-entities";
import {
  loadSlackInstallationAdminProjection,
  updateSlackBindingPolicy,
} from "@/server/integrations/slack/provider-storage";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { must } from "../helpers/assert";
import { scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";
import { insertDocumentFixtures } from "../helpers/document-fixtures";

describe("provider-neutral integration engine", () => {
  let db: TestDb;
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
  let s: ScaffoldResult;
  let other: ScaffoldResult;
  beforeAll(async () => {
    ({ db, pglite } = await createTestDatabase());
    s = await scaffoldTask(db, { taskNumber: 5471, taskSlug: "provider-engine" });
    other = await scaffoldTask(db, { taskNumber: 5472, taskSlug: "provider-engine-other" });
    await createTestRuntime(db, {
      id: "provider-engine-queue",
      accountId: s.accountId,
      name: "Provider engine",
    });
    await db.insert(accountIntegrations).values({
      id: "provider-engine-installation",
      accountId: s.accountId,
      provider: "slack",
      displayName: "Provider workspace",
      lifecycleRevision: 2,
      accessRevision: 3,
    });
    const [providerInstallation] = await db
      .select()
      .from(accountIntegrations)
      .where(eq(accountIntegrations.id, "provider-engine-installation"));
    if (!providerInstallation) throw new Error("provider installation fixture missing");
    await db.insert(slackInstallationSecrets).values({
      accountIntegrationId: providerInstallation.id,
      accountId: providerInstallation.accountId,
      provider: "slack",
      externalWorkspaceId: "T_PROVIDER_ENGINE",
      externalWorkspaceName: "Provider workspace",
      ...encryptSlackInstallationSecrets(
        providerInstallation.id,
        "xoxb-provider-engine",
        "provider-engine-secret",
      ),
      botUserId: "U_PROVIDER_BOT",
      appId: "A_PROVIDER",
      selfServeClaimEnabled: true,
      defaultProjectId: s.projectId,
      rateLimitedAt: new Date("2026-08-29T00:00:00Z"),
      rateLimitedMinute: 7,
      lastInboundEventAt: new Date("2026-08-30T00:00:00Z"),
      lastInboundEventType: "message",
      lastInboundEventChannelId: "C_PROVIDER",
      healthCheckedAt: new Date("2026-08-30T00:00:00Z"),
      healthError: null,
      createdAt: providerInstallation.createdAt,
      updatedAt: providerInstallation.updatedAt,
    });
    await db.insert(accountIntegrations).values({
      id: "provider-engine-mcp",
      accountId: s.accountId,
      provider: "mcp",
      mcpTransport: "http",
      displayName: "Private MCP",
      alias: "private-mcp",
      url: "https://mcp.example.test",
      authType: "bearer",
    });
    await seedMcpSecrets(db, {
      accountId: s.accountId,
      integrationId: "provider-engine-mcp",
      bearerToken: "mcp-bearer-secret",
      staticHeaders: { "x-private-key": "mcp-static-secret" },
    });
    await db.insert(externalIdentities).values({
      id: "provider-engine-identity",
      accountId: s.accountId,
      provider: "slack",
      externalWorkspaceId: "T_PROVIDER_ENGINE",
      externalUserId: "U_PROVIDER_ACTOR",
      userId: s.userId,
      provenance: "admin_mapping",
      mappedByUserId: s.userId,
    });
    await db.insert(projectIntegrations).values({
      id: "provider-engine-binding",
      accountId: s.accountId,
      projectId: s.projectId,
      accountIntegrationId: "provider-engine-installation",
      runtimeId: "provider-engine-queue",
      workflowId: s.workflowId,
      bindingRevision: 4,
      createdBy: s.userId,
    });
    const [providerBinding] = await db
      .select()
      .from(projectIntegrations)
      .where(eq(projectIntegrations.id, "provider-engine-binding"));
    if (!providerBinding) throw new Error("provider binding fixture missing");
    await db.insert(slackProjectBindingSettings).values({
      projectIntegrationId: providerBinding.id,
      projectId: providerBinding.projectId,
      taskNotificationsEnabled: false,
      rosterScanState: "done",
      rosterScanStartedAt: new Date("2026-08-29T01:00:00Z"),
      rosterScanCompletedAt: new Date("2026-08-29T02:00:00Z"),
      rosterScanError: null,
      rosterScanTruncated: true,
      rosterWarningsOverflow: 2,
      rosterWarnings: [],
      createdAt: providerBinding.createdAt,
      updatedAt: providerBinding.updatedAt,
    });
    await db.insert(projects).values({
      id: "provider-engine-project-b",
      accountId: s.accountId,
      slug: "provider-engine-project-b",
    });
    await db.insert(roles).values({
      id: "provider-engine-role-b",
      projectId: "provider-engine-project-b",
      name: "Coordinator",
      description: "",
      systemPrompt: "",
      agent: { type: "claude", model: "sonnet" },
    });
    await db.insert(workflows).values({
      id: "provider-engine-workflow-b",
      projectId: "provider-engine-project-b",
      name: "Default",
      coordinatorRoleId: "provider-engine-role-b",
    });
    await createTestRuntime(db, {
      id: "provider-engine-queue-b",
      accountId: s.accountId,
      name: "Provider engine B",
    });
    await db.insert(projectIntegrations).values({
      id: "provider-engine-binding-b",
      accountId: s.accountId,
      projectId: "provider-engine-project-b",
      accountIntegrationId: "provider-engine-installation",
      runtimeId: "provider-engine-queue-b",
      workflowId: "provider-engine-workflow-b",
      bindingRevision: 1,
      createdBy: s.userId,
    });
    const [bindingB] = await db
      .select()
      .from(projectIntegrations)
      .where(eq(projectIntegrations.id, "provider-engine-binding-b"));
    if (!bindingB) throw new Error("second binding fixture missing");
    await db.insert(slackProjectBindingSettings).values({
      projectIntegrationId: bindingB.id,
      projectId: bindingB.projectId,
      taskNotificationsEnabled: true,
      rosterScanState: "pending",
      rosterScanStartedAt: null,
      rosterScanCompletedAt: null,
      rosterScanError: null,
      rosterScanTruncated: false,
      rosterWarningsOverflow: 0,
      rosterWarnings: [],
      createdAt: bindingB.createdAt,
      updatedAt: bindingB.updatedAt,
    });
    await insertDocumentFixtures(db, {
      id: "provider-engine-document",
      projectId: s.projectId,
      taskId: s.taskId,
      sourceTaskId: s.taskId,
      sourceTaskNumber: s.taskNumber,
      sourceTaskTitle: "Provider document",
      seq: 1,
      title: "Provider document",
      body: "# First",
      currentRevisionId: "provider-engine-revision-1",
    });
    await db.insert(documentRevisions).values({
      id: "provider-engine-revision-1",
      projectId: s.projectId,
      documentId: "provider-engine-document",
      version: 1,
      canonicalMarkdown: "# First",
      contentHash: `sha256:${"1".repeat(64)}`,
      title: "Provider document",
      rationale: "Provider fixture",
      sourceKind: "provider",
    });
  });

  afterAll(async () => destroyTestDatabase(pglite));

  const lockArgs = () => ({
    accountIntegrationId: "provider-engine-installation",
    bindingId: "provider-engine-binding",
    projectId: s.projectId,
    provider: "slack" as const,
    lifecycleRevision: 2,
    accessRevision: 3,
    bindingRevision: 4,
    actorUserId: s.userId,
  });

  it("fails closed on actor, provider, health, access, and revision fences", async () => {
    await db.transaction(async (tx) => {
      await lockAccountNotDeleting(tx, s.accountId);
      expect(
        await lockProviderBindingContext(tx, { ...lockArgs(), actorUserId: other.userId }),
      ).toBeNull();
      expect(await lockProviderBindingContext(tx, { ...lockArgs(), provider: "mcp" })).toBeNull();
      expect(
        await lockProviderBindingContext(tx, { ...lockArgs(), lifecycleRevision: 1 }),
      ).toBeNull();
      expect(await lockProviderBindingContext(tx, { ...lockArgs(), accessRevision: 2 })).toBeNull();
      expect(
        await lockProviderBindingContext(tx, { ...lockArgs(), bindingRevision: 3 }),
      ).toBeNull();
    });

    await db
      .update(slackInstallationSecrets)
      .set({ healthError: "invalid_auth" })
      .where(eq(slackInstallationSecrets.accountIntegrationId, "provider-engine-installation"));
    await db.transaction(async (tx) => {
      await lockAccountNotDeleting(tx, s.accountId);
      expect(await lockProviderBindingContext(tx, lockArgs())).toBeNull();
    });
    await db
      .update(slackInstallationSecrets)
      .set({ healthError: null })
      .where(eq(slackInstallationSecrets.accountIntegrationId, "provider-engine-installation"));
    await db
      .update(accountIntegrations)
      .set({ accessMode: "selected_projects" })
      .where(eq(accountIntegrations.id, "provider-engine-installation"));
    await db.transaction(async (tx) => {
      await lockAccountNotDeleting(tx, s.accountId);
      expect(await lockProviderBindingContext(tx, lockArgs())).toBeNull();
    });
    await db.insert(accountIntegrationProjects).values({
      accountIntegrationId: "provider-engine-installation",
      accountId: s.accountId,
      projectId: s.projectId,
    });
    await db.transaction(async (tx) => {
      await lockAccountNotDeleting(tx, s.accountId);
      expect(await lockProviderBindingContext(tx, lockArgs())).not.toBeNull();
    });
    await db
      .update(accountIntegrations)
      .set({ accessMode: "all_projects" })
      .where(eq(accountIntegrations.id, "provider-engine-installation"));
  });

  it("keeps provider credentials out of every shared access context", async () => {
    await db.transaction(async (tx) => {
      await lockAccountNotDeleting(tx, s.accountId);
      const context = await lockProviderBindingContext(tx, lockArgs());
      expect(context).not.toBeNull();
      expect(context?.integration).not.toHaveProperty("botToken");
      expect(context?.integration).not.toHaveProperty("signingSecret");
      expect(JSON.stringify(context)).not.toContain("xoxb-provider-engine");
      expect(JSON.stringify(context)).not.toContain("provider-engine-secret");
    });
    const slack = await resolveAccessibleIntegration(db, {
      accountIntegrationId: "provider-engine-installation",
      projectId: s.projectId,
      provider: "slack",
    });
    expect(slack).not.toHaveProperty("botToken");
    expect(slack).not.toHaveProperty("signingSecret");
    const mcp = await resolveAccessibleIntegration(db, {
      accountIntegrationId: "provider-engine-mcp",
      projectId: s.projectId,
      provider: "mcp",
    });
    expect(mcp).not.toHaveProperty("bearerToken");
    expect(mcp).not.toHaveProperty("staticHeaders");
    expect(mcp).not.toHaveProperty("env");
    expect(JSON.stringify(mcp)).not.toContain("mcp-bearer-secret");
    expect(JSON.stringify(mcp)).not.toContain("mcp-static-secret");
    const listed = await listAccessibleIntegrations(db, { projectId: s.projectId });
    expect(JSON.stringify(listed)).not.toContain("xoxb-provider-engine");
    expect(JSON.stringify(listed)).not.toContain("provider-engine-secret");
    expect(JSON.stringify(listed)).not.toContain("mcp-bearer-secret");
    expect(JSON.stringify(listed)).not.toContain("mcp-static-secret");
  });

  it("writes provider-owned Slack storage with redacted reads", async () => {
    const sharedStorageSource = readFileSync(
      new URL("../../src/server/integrations/provider-storage.ts", import.meta.url),
      "utf8",
    );
    expect(sharedStorageSource).not.toContain("slackInstallationSecrets");
    expect(sharedStorageSource).not.toContain("botToken");
    expect(sharedStorageSource).not.toContain("signingSecret");
    expect(sharedStorageSource).not.toContain("checkSlackProviderStorageParity");

    const fence = {
      accountIntegrationId: "provider-engine-installation",
      accountId: s.accountId,
      projectId: s.projectId,
      bindingId: "provider-engine-binding",
      lifecycleRevision: 2,
      accessRevision: 3,
      bindingRevision: 4,
    };
    expect(
      await updateSlackBindingPolicy(db, fence, { taskNotificationsEnabled: true }),
    ).toMatchObject({ changed: true });
    const summary = await loadSlackInstallationAdminProjection(db, fence.accountIntegrationId);
    expect(summary).toMatchObject({
      accountId: s.accountId,
      externalWorkspaceId: "T_PROVIDER_ENGINE",
    });
    expect(summary).not.toHaveProperty("botToken");
    expect(summary).not.toHaveProperty("signingSecret");
    expect(JSON.stringify(summary)).not.toContain("xoxb-provider-engine");
    expect(JSON.stringify(summary)).not.toContain("provider-engine-secret");
    expect(
      await updateSlackBindingPolicy(
        db,
        { ...fence, lifecycleRevision: 99 },
        { taskNotificationsEnabled: false },
      ),
    ).toBeNull();
    expect(
      (
        await db
          .select()
          .from(slackProjectBindingSettings)
          .where(eq(slackProjectBindingSettings.projectIntegrationId, fence.bindingId))
      )[0]?.taskNotificationsEnabled,
    ).toBe(true);
  });

  it("preserves exact observation history when an entity is removed", async () => {
    await db.transaction(async (tx) => {
      await lockAccountNotDeleting(tx, s.accountId);
      const context = await lockProviderBindingContext(tx, lockArgs());
      if (!context) throw new Error("fixture context missing");
      const entity = await upsertProviderEntity(tx, context, {
        entityKind: "document",
        externalId: "canvas-547",
        cachedDisplayName: "  Product\u0000 brief  ",
      });
      const replay = await upsertProviderEntity(tx, context, {
        entityKind: "document",
        externalId: "canvas-547",
        cachedDisplayName: "Product brief",
      });
      expect(replay.id).toBe(entity.id);
      expect(replay.cachedDisplayName).toBe("Product brief");
      await bindProviderDocument(tx, context, {
        bindingId: "provider-document-binding",
        documentId: "provider-engine-document",
        entityId: entity.id,
        creationProvenance: "provider_read",
        createdByUserId: s.userId,
      });
      const firstId = await recordImportedProviderObservationInTransaction(tx, {
        projectId: s.projectId,
        bindingId: "provider-document-binding",
        documentId: "provider-engine-document",
        documentRevisionId: "provider-engine-revision-1",
        providerRevisionToken: "rev-1",
        providerContentHash: "first-content",
        providerMetadata: {
          exactFingerprint: "rev-1",
          semanticFingerprint: "first-content",
          blocks: [{ id: "S1", tag: "h1", markdown: "# First" }],
          losses: [],
          unresolvedContainers: false,
        },
        cause: "provider_read",
        providerActorExternalId: "U_PROVIDER_ACTOR",
        observedAt: new Date("2026-08-30T01:00:00Z"),
      });
      expect(
        await tx
          .select({ observationId: resultInputInvalidationIntents.observationId })
          .from(resultInputInvalidationIntents)
          .where(eq(resultInputInvalidationIntents.bindingId, "provider-document-binding")),
      ).toEqual([{ observationId: firstId }]);
      const otherProjectContext = await lockProviderBindingContext(tx, {
        ...lockArgs(),
        bindingId: "provider-engine-binding-b",
        projectId: "provider-engine-project-b",
        bindingRevision: 1,
      });
      if (!otherProjectContext) throw new Error("second project context missing");
      await expect(
        setProviderEntityAvailability(tx, otherProjectContext, {
          entityId: entity.id,
          availability: "removed",
        }),
      ).rejects.toEqual(
        expect.objectContaining<Partial<ProviderEntityError>>({ code: "entity_scope_mismatch" }),
      );
    });

    const authority = lockArgs();
    const second = await confirmProviderDocumentObservation(db, {
      projectId: s.projectId,
      documentId: "provider-engine-document",
      bindingId: "provider-document-binding",
      expectedDocumentVersion: 1,
      expectedLifecycleRevision: authority.lifecycleRevision,
      expectedBindingRevision: authority.bindingRevision,
      title: "Provider document",
      markdown: "# Second",
      rationale: "Provider update",
      cause: "provider_change",
      providerRevisionToken: "rev-2",
      providerActorExternalId: "U_PROVIDER_ACTOR",
      observedAt: new Date("2026-08-30T02:00:00Z"),
    });

    await db.transaction(async (tx) => {
      await lockAccountNotDeleting(tx, s.accountId);
      const context = await lockProviderBindingContext(tx, lockArgs());
      if (!context) throw new Error("fixture context missing");
      const [entity] = await tx
        .select()
        .from(integrationEntities)
        .where(eq(integrationEntities.externalId, "canvas-547"));
      await setProviderEntityAvailability(tx, context, {
        entityId: must(entity, "provider entity").id,
        availability: "unavailable",
      });
      await setProviderEntityAvailability(tx, context, {
        entityId: must(entity, "provider entity").id,
        availability: "removed",
      });
    });
    const observations = await db
      .select()
      .from(documentObservations)
      .orderBy(documentObservations.observedAt);
    expect(observations.map((row) => row.documentRevisionId)).toEqual([
      "provider-engine-revision-1",
      second.document.revision.id,
    ]);
    const [binding] = await db
      .select()
      .from(documentBindings)
      .where(eq(documentBindings.id, "provider-document-binding"));
    expect(binding?.state).toBe("removed");
    expect(binding?.currentObservationId).toBe(second.observationId);
  });

  it("refuses cross-project document and entity combinations", async () => {
    await db.transaction(async (tx) => {
      await lockAccountNotDeleting(tx, s.accountId);
      const context = await lockProviderBindingContext(tx, lockArgs());
      if (!context) throw new Error("fixture context missing");
      await expect(
        bindProviderDocument(tx, context, {
          bindingId: "cross-project-binding",
          documentId: "missing-document",
          entityId: "missing-entity",
          creationProvenance: "provider_read",
          createdByUserId: s.userId,
        }),
      ).rejects.toEqual(
        expect.objectContaining<Partial<ProviderEntityError>>({ code: "document_scope_mismatch" }),
      );
    });
    expect(
      await db
        .select({ count: integrationEntities.id })
        .from(integrationEntities)
        .where(
          and(
            eq(integrationEntities.accountIntegrationId, "provider-engine-installation"),
            eq(integrationEntities.externalId, "canvas-547"),
          ),
        ),
    ).toHaveLength(1);
  });
});
