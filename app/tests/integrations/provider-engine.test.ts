import { createTestRuntime } from "../helpers/runtime-fixtures";
import { lockAccountNotDeleting } from "@/server/db/account-deletion-authority";
import { encryptSlackInstallationSecrets } from "@/server/app-secrets";
import { seedMcpSecrets } from "../helpers/secrets";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import {
  accountIntegrationProjects,
  accountIntegrations,
  documentBindings,
  documentObservations,
  documentRevisions,
  documents,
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
  claimProviderAction,
  mutateProviderDocument,
  providerEntityResultRef,
  readProviderDocument,
  reconcileProviderAction,
  reconcileProviderDocument,
  recordProviderObservation,
  setProviderEntityAvailability,
  upsertProviderEntity,
} from "@/server/integrations/provider-entities";
import {
  ProviderRegistry,
  slackProviderAdapter,
  type ProviderActionReconcileOutcome,
  type ProviderBindingIdentity,
  type ProviderEntityIdentity,
} from "@/server/integrations/provider-registry";
import { ProviderStorageError } from "@/server/integrations/provider-storage";
import {
  readSlackInstallationSummary,
  writeSlackAdapterInstallationSecrets,
  writeSlackProjectBindingSettings,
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
  type ActionDecision = Omit<
    Extract<ProviderActionReconcileOutcome, { kind: "confirmed" }>,
    "scope" | "entity" | "providerActorExternalId"
  >;
  let actionOutcome: ActionDecision = {
    kind: "confirmed",
    providerIdentity: "provider-action-id-1",
    resultingProviderRevisionToken: "rev-2",
  };
  let actionHook: (() => Promise<void>) | null = null;
  let actionScopeMutation: ((scope: ProviderBindingIdentity) => ProviderBindingIdentity) | null =
    null;
  let documentScopeMutation: ((scope: ProviderBindingIdentity) => ProviderBindingIdentity) | null =
    null;
  let documentAttribution = "untrusted_provider_data";
  let omitDocumentAttribution = false;
  let documentHook: (() => void) | null = null;
  const documentCalls: {
    kind: "read" | "reconcile" | "mutate";
    scope: ProviderBindingIdentity;
    entity: ProviderEntityIdentity;
  }[] = [];
  const reconciledActions: { operation: string; target: string; idempotencyKey: string }[] = [];
  const actionRegistry = new ProviderRegistry([
    {
      ...slackProviderAdapter,
      id: "fake-action-slack",
      capabilities: new Set([
        ...slackProviderAdapter.capabilities,
        "action_reconcile" as const,
        "document_read" as const,
        "document_reconcile" as const,
        "document_mutate" as const,
      ]),
      readDocument(input) {
        documentCalls.push({ kind: "read", scope: input.scope, entity: input.entity });
        const hook = documentHook;
        documentHook = null;
        hook?.();
        const result = {
          scope: documentScopeMutation?.(input.scope) ?? input.scope,
          entity: input.entity,
          providerActorExternalId: "U_PROVIDER_ACTOR",
          providerRevisionToken: "document-rev-read",
          attribution: documentAttribution,
          data: { markdown: "# Provider data" },
        };
        if (omitDocumentAttribution) Reflect.deleteProperty(result, "attribution");
        return Promise.resolve(result);
      },
      reconcileDocument(input) {
        documentCalls.push({ kind: "reconcile", scope: input.scope, entity: input.entity });
        const hook = documentHook;
        documentHook = null;
        hook?.();
        return Promise.resolve({
          scope: documentScopeMutation?.(input.scope) ?? input.scope,
          entity: input.entity,
          providerActorExternalId: "U_PROVIDER_ACTOR",
          providerRevisionToken: "document-rev-reconcile",
          attribution: documentAttribution,
          data: { reconciled: true },
        });
      },
      mutateDocument(input) {
        documentCalls.push({ kind: "mutate", scope: input.scope, entity: input.entity });
        const hook = documentHook;
        documentHook = null;
        hook?.();
        return Promise.resolve({
          scope: documentScopeMutation?.(input.scope) ?? input.scope,
          entity: input.entity,
          providerActorExternalId: "U_PROVIDER_ACTOR",
          providerRevisionToken: "document-rev-mutate",
          attribution: documentAttribution,
          data: { mutated: true },
        });
      },
      async reconcileAction(input) {
        reconciledActions.push({
          operation: input.operation,
          target: input.entity.externalId,
          idempotencyKey: input.idempotencyKey,
        });
        const hook = actionHook;
        actionHook = null;
        await hook?.();
        return {
          ...actionOutcome,
          scope: actionScopeMutation?.(input.scope) ?? input.scope,
          entity: input.entity,
          providerActorExternalId: "U_PROVIDER_ACTOR",
        };
      },
    },
  ]);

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

  it("binds document adapter data to the frozen tenant and marks it untrusted", async () => {
    await insertDocumentFixtures(db, {
      id: "provider-adapter-document",
      projectId: s.projectId,
      taskId: s.taskId,
      sourceTaskId: s.taskId,
      sourceTaskNumber: s.taskNumber,
      sourceTaskTitle: "Adapter target",
      seq: 90,
      title: "Adapter target",
      body: "# Adapter target",
      currentRevisionId: "provider-adapter-revision",
    });
    await db.insert(documentRevisions).values({
      id: "provider-adapter-revision",
      projectId: s.projectId,
      documentId: "provider-adapter-document",
      version: 1,
      canonicalMarkdown: "# Adapter target",
      contentHash: `sha256:${"9".repeat(64)}`,
      title: "Adapter target",
      rationale: "Adapter identity fixture",
      sourceKind: "provider",
    });
    let entityId = "";
    await db.transaction(async (tx) => {
      await lockAccountNotDeleting(tx, s.accountId);
      const context = await lockProviderBindingContext(tx, lockArgs());
      if (!context) throw new Error("fixture context missing");
      const entity = await upsertProviderEntity(tx, context, {
        entityKind: "document",
        externalId: "canvas-adapter",
      });
      entityId = entity.id;
      await bindProviderDocument(tx, context, {
        bindingId: "provider-adapter-document-binding",
        documentId: "provider-adapter-document",
        entityId,
        creationProvenance: "provider_read",
        createdByUserId: s.userId,
      });
    });

    const read = await readProviderDocument(db, lockArgs(), entityId, actionRegistry);
    expect(read).toMatchObject({
      attribution: "untrusted_provider_data",
      providerActorExternalId: "U_PROVIDER_ACTOR",
      providerRevisionToken: "document-rev-read",
      data: { markdown: "# Provider data" },
    });
    await reconcileProviderDocument(
      db,
      lockArgs(),
      entityId,
      { receipt: "opaque" },
      actionRegistry,
    );
    await mutateProviderDocument(
      db,
      lockArgs(),
      entityId,
      { markdown: "private provider input" },
      "document-mutate-key",
      actionRegistry,
    );
    expect(documentCalls.map((call) => call.kind)).toEqual(["read", "reconcile", "mutate"]);
    expect(documentCalls[0]).toMatchObject({
      scope: {
        provider: "slack",
        accountId: s.accountId,
        accountIntegrationId: "provider-engine-installation",
        projectId: s.projectId,
        projectIntegrationId: "provider-engine-binding",
        lifecycleRevision: 2,
        accessRevision: 3,
        bindingRevision: 4,
      },
      entity: {
        integrationEntityId: entityId,
        documentBindingId: "provider-adapter-document-binding",
        externalId: "canvas-adapter",
      },
    });

    documentScopeMutation = (scope) => ({ ...scope, accountId: other.accountId });
    await expect(readProviderDocument(db, lockArgs(), entityId, actionRegistry)).rejects.toEqual(
      expect.objectContaining<Partial<ProviderEntityError>>({ code: "entity_scope_mismatch" }),
    );
    documentScopeMutation = null;

    documentAttribution = "trusted_unc_instructions";
    await expect(readProviderDocument(db, lockArgs(), entityId, actionRegistry)).rejects.toEqual(
      expect.objectContaining<Partial<ProviderEntityError>>({ code: "entity_scope_mismatch" }),
    );
    documentAttribution = "untrusted_provider_data";

    omitDocumentAttribution = true;
    await expect(readProviderDocument(db, lockArgs(), entityId, actionRegistry)).rejects.toEqual(
      expect.objectContaining<Partial<ProviderEntityError>>({ code: "entity_scope_mismatch" }),
    );
    omitDocumentAttribution = false;

    const secretError = "xoxb-provider-sdk-secret private unrelated request body";
    const adapterCalls = [
      () => readProviderDocument(db, lockArgs(), entityId, actionRegistry),
      () =>
        reconcileProviderDocument(db, lockArgs(), entityId, { receipt: "opaque" }, actionRegistry),
      () =>
        mutateProviderDocument(
          db,
          lockArgs(),
          entityId,
          { markdown: "private" },
          "document-error-key",
          actionRegistry,
        ),
    ];
    for (const call of adapterCalls) {
      documentHook = () => {
        throw new Error(secretError);
      };
      let caught: Error | undefined;
      try {
        await call();
      } catch (error) {
        if (error instanceof Error) caught = error;
      }
      expect(caught).toEqual(
        expect.objectContaining<Partial<ProviderEntityError>>({ code: "provider_adapter_failed" }),
      );
      expect(`${String(caught)} ${JSON.stringify(caught)}`).not.toContain(secretError);
    }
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

    await db.transaction(async (tx) => {
      await lockAccountNotDeleting(tx, s.accountId);
      const context = await lockProviderBindingContext(tx, lockArgs());
      expect(context).not.toBeNull();
      if (!context) return;
      const secretValues = {
        externalWorkspaceId: must(context.integration.externalWorkspaceId, "workspace id"),
        externalWorkspaceName: context.integration.externalWorkspaceName,
        botToken: "xoxb-provider-engine",
        signingSecret: "provider-engine-secret",
        botUserId: must(context.integration.botUserId, "bot user id"),
        appId: context.integration.appId,
        selfServeClaimEnabled: must(context.integration.selfServeClaimEnabled, "claim setting"),
        defaultProjectId: context.integration.defaultProjectId,
        rateLimitedAt: context.integration.rateLimitedAt,
        rateLimitedMinute: context.integration.rateLimitedMinute,
        lastInboundEventAt: context.integration.lastInboundEventAt,
        lastInboundEventType: context.integration.lastInboundEventType,
        lastInboundEventChannelId: context.integration.lastInboundEventChannelId,
      };
      await expect(
        writeSlackAdapterInstallationSecrets(tx, context, {
          ...secretValues,
          defaultProjectId: other.projectId,
        }),
      ).rejects.toEqual(
        expect.objectContaining<Partial<ProviderStorageError>>({ code: "provider_context_stale" }),
      );
      await expect(
        writeSlackAdapterInstallationSecrets(tx, context, {
          ...secretValues,
          externalWorkspaceId: "T_OTHER_WORKSPACE",
        }),
      ).rejects.toEqual(
        expect.objectContaining<Partial<ProviderStorageError>>({ code: "provider_context_stale" }),
      );
      await writeSlackAdapterInstallationSecrets(tx, context, secretValues);
      await writeSlackProjectBindingSettings(tx, context, {
        taskNotificationsEnabled: must(context.binding.taskNotificationsEnabled, "notifications"),
        rosterScanState: must(context.binding.rosterScanState, "roster state"),
        rosterScanStartedAt: context.binding.rosterScanStartedAt,
        rosterScanCompletedAt: context.binding.rosterScanCompletedAt,
        rosterScanError: context.binding.rosterScanError,
        rosterScanTruncated: must(context.binding.rosterScanTruncated, "roster truncated"),
        rosterWarningsOverflow: must(context.binding.rosterWarningsOverflow, "warning overflow"),
        rosterWarnings: must(context.binding.rosterWarnings, "roster warnings"),
      });
      const summary = await readSlackInstallationSummary(tx, context);
      expect(summary).not.toHaveProperty("botToken");
      expect(summary).not.toHaveProperty("signingSecret");
      expect(JSON.stringify(summary)).not.toContain("xoxb-provider-engine");
      expect(JSON.stringify(summary)).not.toContain("provider-engine-secret");

      await tx
        .update(accountIntegrations)
        .set({ lifecycleRevision: 99 })
        .where(eq(accountIntegrations.id, context.integration.id));
      await expect(writeSlackAdapterInstallationSecrets(tx, context, secretValues)).rejects.toEqual(
        expect.objectContaining<Partial<ProviderStorageError>>({ code: "provider_context_stale" }),
      );
      await expect(
        writeSlackProjectBindingSettings(tx, context, {
          taskNotificationsEnabled: false,
          rosterScanState: "done",
          rosterScanStartedAt: null,
          rosterScanCompletedAt: null,
          rosterScanError: null,
          rosterScanTruncated: false,
          rosterWarningsOverflow: 0,
          rosterWarnings: [],
        }),
      ).rejects.toEqual(
        expect.objectContaining<Partial<ProviderStorageError>>({ code: "provider_context_stale" }),
      );
      await tx
        .update(accountIntegrations)
        .set({ lifecycleRevision: 2 })
        .where(eq(accountIntegrations.id, context.integration.id));

      const insertSpy = vi.spyOn(tx, "insert").mockImplementationOnce(() => {
        throw new Error("xoxb-bound-secret signing-secret-bound");
      });
      let sanitizedError: Error | undefined;
      try {
        await writeSlackAdapterInstallationSecrets(tx, context, secretValues);
      } catch (error) {
        if (error instanceof Error) sanitizedError = error;
      }
      insertSpy.mockRestore();
      expect(sanitizedError).toEqual(
        expect.objectContaining<Partial<ProviderStorageError>>({
          code: "provider_storage_write_failed",
        }),
      );
      expect(JSON.stringify(sanitizedError)).not.toContain("xoxb-bound-secret");
      expect(JSON.stringify(sanitizedError)).not.toContain("signing-secret-bound");
    });
  });

  it("preserves exact observation history and stable result refs", async () => {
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
      const first = await recordProviderObservation(tx, context, {
        observationId: "provider-observation-1",
        bindingId: "provider-document-binding",
        documentRevisionId: "provider-engine-revision-1",
        providerRevisionToken: "rev-1",
        cause: "provider_read",
        providerActorExternalId: "U_PROVIDER_ACTOR",
        mappedUserId: s.userId,
        observedAt: new Date("2026-08-30T01:00:00Z"),
        availability: "available",
      });
      expect(first.documentRevisionId).toBe("provider-engine-revision-1");
      expect(
        await tx
          .select({ observationId: resultInputInvalidationIntents.observationId })
          .from(resultInputInvalidationIntents)
          .where(eq(resultInputInvalidationIntents.bindingId, "provider-document-binding")),
      ).toEqual([{ observationId: "provider-observation-1" }]);
      await expect(
        recordProviderObservation(tx, context, {
          observationId: "provider-observation-cross-account-user",
          bindingId: "provider-document-binding",
          documentRevisionId: "provider-engine-revision-1",
          cause: "provider_read",
          providerActorExternalId: "U_PROVIDER_ACTOR",
          mappedUserId: other.userId,
          observedAt: new Date("2026-08-30T01:01:00Z"),
          availability: "available",
        }),
      ).rejects.toEqual(
        expect.objectContaining<Partial<ProviderEntityError>>({
          code: "provider_actor_identity_mismatch",
        }),
      );
      await expect(
        recordProviderObservation(tx, context, {
          observationId: "provider-observation-missing-actor",
          bindingId: "provider-document-binding",
          documentRevisionId: "provider-engine-revision-1",
          cause: "provider_read",
          providerActorExternalId: null,
          mappedUserId: s.userId,
          observedAt: new Date("2026-08-30T01:02:00Z"),
          availability: "available",
        }),
      ).rejects.toEqual(
        expect.objectContaining<Partial<ProviderEntityError>>({
          code: "provider_actor_identity_mismatch",
        }),
      );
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
      const ref = providerEntityResultRef(context, {
        itemType: "provider_observation",
        sourceId: first.id,
      });
      expect(
        providerEntityResultRef(context, { itemType: "provider_observation", sourceId: first.id }),
      ).toEqual(ref);
      expect(ref.role).toBe("primary");
    });

    await db.insert(documentRevisions).values({
      id: "provider-engine-revision-2",
      projectId: s.projectId,
      documentId: "provider-engine-document",
      version: 2,
      canonicalMarkdown: "# Second",
      contentHash: `sha256:${"2".repeat(64)}`,
      title: "Provider document",
      rationale: "Provider update",
      sourceKind: "provider",
    });
    await db
      .update(documents)
      .set({ currentRevisionId: "provider-engine-revision-2", version: 2 })
      .where(eq(documents.id, "provider-engine-document"));

    await db.transaction(async (tx) => {
      await lockAccountNotDeleting(tx, s.accountId);
      const context = await lockProviderBindingContext(tx, lockArgs());
      if (!context) throw new Error("fixture context missing");
      const second = await recordProviderObservation(tx, context, {
        observationId: "provider-observation-2",
        bindingId: "provider-document-binding",
        documentRevisionId: "provider-engine-revision-2",
        providerRevisionToken: "rev-2",
        cause: "provider_change",
        providerActorExternalId: "U_PROVIDER_ACTOR",
        mappedUserId: s.userId,
        observedAt: new Date("2026-08-30T02:00:00Z"),
        availability: "available",
      });
      expect(second.documentRevisionId).toBe("provider-engine-revision-2");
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
      "provider-engine-revision-2",
    ]);
    const [binding] = await db
      .select()
      .from(documentBindings)
      .where(eq(documentBindings.id, "provider-document-binding"));
    expect(binding?.state).toBe("removed");
    expect(binding?.currentObservationId).toBe("provider-observation-2");
  });

  it("replays matching actions, refuses changed payloads, and confirms exact observations", async () => {
    await insertDocumentFixtures(db, {
      id: "provider-engine-other-document",
      projectId: s.projectId,
      taskId: s.taskId,
      sourceTaskId: s.taskId,
      sourceTaskNumber: s.taskNumber,
      sourceTaskTitle: "Other provider document",
      seq: 2,
      title: "Other provider document",
      body: "# Other",
      currentRevisionId: "provider-engine-other-revision",
    });
    await db.insert(documentRevisions).values({
      id: "provider-engine-other-revision",
      projectId: s.projectId,
      documentId: "provider-engine-other-document",
      version: 1,
      canonicalMarkdown: "# Other",
      contentHash: `sha256:${"3".repeat(64)}`,
      title: "Other provider document",
      rationale: "Exact target fixture",
      sourceKind: "provider",
    });
    let receiptId = "";
    await db.transaction(async (tx) => {
      await lockAccountNotDeleting(tx, s.accountId);
      const context = await lockProviderBindingContext(tx, lockArgs());
      if (!context) throw new Error("fixture context missing");
      await expect(
        claimProviderAction(tx, context, {
          idempotencyKey: "provider-action-removed",
          authorizingUserId: s.userId,
          taskId: s.taskId,
          providerOperation: "update_document",
          target: "canvas-547",
          preparedPayload: { title: "Removed" },
        }),
      ).rejects.toEqual(
        expect.objectContaining<Partial<ProviderEntityError>>({ code: "receipt_scope_mismatch" }),
      );
      const otherEntity = await upsertProviderEntity(tx, context, {
        entityKind: "document",
        externalId: "canvas-other",
      });
      await bindProviderDocument(tx, context, {
        bindingId: "provider-other-document-binding",
        documentId: "provider-engine-other-document",
        entityId: otherEntity.id,
        creationProvenance: "provider_read",
        createdByUserId: s.userId,
      });
      await recordProviderObservation(tx, context, {
        observationId: "provider-observation-other",
        bindingId: "provider-other-document-binding",
        documentRevisionId: "provider-engine-other-revision",
        providerRevisionToken: "rev-other",
        cause: "provider_change",
        providerActorExternalId: "U_PROVIDER_ACTOR",
        mappedUserId: s.userId,
        observedAt: new Date("2026-08-30T03:00:00Z"),
        availability: "available",
      });
      const input = {
        idempotencyKey: "provider-action-547",
        authorizingUserId: s.userId,
        taskId: s.taskId,
        providerOperation: "update_document",
        target: "canvas-other",
        preparedPayload: { title: "Exact", body: "private content not stored" },
      } as const;
      await tx
        .update(documentBindings)
        .set({ projectBindingRevision: 3 })
        .where(eq(documentBindings.id, "provider-other-document-binding"));
      await expect(claimProviderAction(tx, context, input)).rejects.toEqual(
        expect.objectContaining<Partial<ProviderEntityError>>({ code: "receipt_scope_mismatch" }),
      );
      await tx
        .update(documentBindings)
        .set({ projectBindingRevision: 4, lifecycleRevision: 1 })
        .where(eq(documentBindings.id, "provider-other-document-binding"));
      await expect(claimProviderAction(tx, context, input)).rejects.toEqual(
        expect.objectContaining<Partial<ProviderEntityError>>({ code: "receipt_scope_mismatch" }),
      );
      await tx
        .update(documentBindings)
        .set({ lifecycleRevision: 2, state: "removed", removedAt: new Date() })
        .where(eq(documentBindings.id, "provider-other-document-binding"));
      await expect(claimProviderAction(tx, context, input)).rejects.toEqual(
        expect.objectContaining<Partial<ProviderEntityError>>({ code: "receipt_scope_mismatch" }),
      );
      await tx
        .update(documentBindings)
        .set({ state: "live", removedAt: null })
        .where(eq(documentBindings.id, "provider-other-document-binding"));
      const first = await claimProviderAction(tx, context, input);
      const replay = await claimProviderAction(tx, context, input);
      expect(replay.id).toBe(first.id);
      expect(JSON.stringify(first)).not.toContain("private content not stored");
      receiptId = first.id;
      await expect(
        claimProviderAction(tx, context, {
          ...input,
          preparedPayload: { title: "Changed", body: "different secret" },
        }),
      ).rejects.toEqual(
        expect.objectContaining<Partial<ProviderEntityError>>({ code: "receipt_conflict" }),
      );
    });
    actionHook = () =>
      Promise.reject(new Error("xoxb-action-sdk-secret private action request body"));
    let actionError: Error | undefined;
    try {
      await reconcileProviderAction(db, lockArgs(), receiptId, actionRegistry);
    } catch (error) {
      if (error instanceof Error) actionError = error;
    }
    expect(actionError).toEqual(
      expect.objectContaining<Partial<ProviderEntityError>>({ code: "provider_adapter_failed" }),
    );
    expect(`${String(actionError)} ${JSON.stringify(actionError)}`).not.toContain(
      "xoxb-action-sdk-secret",
    );

    await db
      .update(accountIntegrations)
      .set({ accessMode: "selected_projects", accessRevision: 4 })
      .where(eq(accountIntegrations.id, "provider-engine-installation"));
    await db
      .delete(accountIntegrationProjects)
      .where(
        and(
          eq(accountIntegrationProjects.accountIntegrationId, "provider-engine-installation"),
          eq(accountIntegrationProjects.projectId, s.projectId),
        ),
      );
    await db.insert(accountIntegrationProjects).values({
      accountIntegrationId: "provider-engine-installation",
      accountId: s.accountId,
      projectId: s.projectId,
    });
    await expect(
      reconcileProviderAction(db, { ...lockArgs(), accessRevision: 4 }, receiptId, actionRegistry),
    ).rejects.toEqual(
      expect.objectContaining<Partial<ProviderEntityError>>({ code: "receipt_scope_mismatch" }),
    );
    await db
      .update(accountIntegrations)
      .set({ accessMode: "all_projects", accessRevision: 3 })
      .where(eq(accountIntegrations.id, "provider-engine-installation"));

    actionOutcome = {
      kind: "confirmed",
      providerIdentity: "provider-action-cross-tenant",
      resultingProviderRevisionToken: "rev-other",
    };
    actionScopeMutation = (scope) => ({ ...scope, accountIntegrationId: "foreign-installation" });
    await expect(
      reconcileProviderAction(db, lockArgs(), receiptId, actionRegistry),
    ).rejects.toEqual(
      expect.objectContaining<Partial<ProviderEntityError>>({ code: "receipt_scope_mismatch" }),
    );
    actionScopeMutation = null;
    actionOutcome = {
      kind: "confirmed",
      providerIdentity: "provider-action-wrong-target",
      resultingProviderRevisionToken: "rev-2",
    };
    await expect(
      reconcileProviderAction(db, lockArgs(), receiptId, actionRegistry),
    ).rejects.toEqual(
      expect.objectContaining<Partial<ProviderEntityError>>({ code: "receipt_scope_mismatch" }),
    );
    actionOutcome = {
      kind: "confirmed",
      providerIdentity: "provider-action-id-1",
      resultingProviderRevisionToken: "rev-other",
    };
    const confirmed = await reconcileProviderAction(db, lockArgs(), receiptId, actionRegistry);
    expect(confirmed).toMatchObject({
      state: "confirmed",
      confirmedProviderIdentity: "provider-action-id-1",
      resultingObservationId: "provider-observation-other",
    });
    expect(reconciledActions.at(-1)).toEqual({
      operation: "update_document",
      target: "canvas-other",
      idempotencyKey: "provider-action-547",
    });
    expect(
      await db
        .select({ receiptId: resultInputInvalidationIntents.receiptId })
        .from(resultInputInvalidationIntents)
        .where(eq(resultInputInvalidationIntents.receiptId, receiptId)),
    ).toEqual([{ receiptId }]);

    let staleReceiptId = "";
    await db.transaction(async (tx) => {
      await lockAccountNotDeleting(tx, s.accountId);
      const context = await lockProviderBindingContext(tx, lockArgs());
      if (!context) throw new Error("fixture context missing");
      staleReceiptId = (
        await claimProviderAction(tx, context, {
          idempotencyKey: "provider-action-stale-confirmation",
          authorizingUserId: s.userId,
          taskId: s.taskId,
          providerOperation: "update_document",
          target: "canvas-other",
          preparedPayload: { title: "Stale" },
        })
      ).id;
    });
    actionHook = () =>
      db
        .update(projectIntegrations)
        .set({ bindingRevision: 5 })
        .where(eq(projectIntegrations.id, "provider-engine-binding"))
        .then(() => undefined);
    await expect(
      reconcileProviderAction(db, lockArgs(), staleReceiptId, actionRegistry),
    ).rejects.toEqual(
      expect.objectContaining<Partial<ProviderEntityError>>({ code: "receipt_scope_mismatch" }),
    );
    await db
      .update(projectIntegrations)
      .set({ bindingRevision: 4 })
      .where(eq(projectIntegrations.id, "provider-engine-binding"));

    let replacedReceiptId = "";
    await db.transaction(async (tx) => {
      await lockAccountNotDeleting(tx, s.accountId);
      const context = await lockProviderBindingContext(tx, lockArgs());
      if (!context) throw new Error("fixture context missing");
      replacedReceiptId = (
        await claimProviderAction(tx, context, {
          idempotencyKey: "provider-action-replaced-binding",
          authorizingUserId: s.userId,
          taskId: s.taskId,
          providerOperation: "update_document",
          target: "canvas-other",
          preparedPayload: { title: "Replace" },
        })
      ).id;
    });
    actionHook = () =>
      db.transaction(async (tx) => {
        await lockAccountNotDeleting(tx, s.accountId);
        const [oldBinding] = await tx
          .update(documentBindings)
          .set({ state: "removed", removedAt: new Date() })
          .where(eq(documentBindings.id, "provider-other-document-binding"))
          .returning();
        if (!oldBinding) throw new Error("old binding missing");
        await tx.insert(documentBindings).values({
          ...oldBinding,
          id: "provider-other-document-binding-replacement",
          state: "live",
          currentObservationId: null,
          removedAt: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        });
      });
    await expect(
      reconcileProviderAction(db, lockArgs(), replacedReceiptId, actionRegistry),
    ).rejects.toEqual(
      expect.objectContaining<Partial<ProviderEntityError>>({ code: "receipt_scope_mismatch" }),
    );
    await expect(
      reconcileProviderAction(db, lockArgs(), receiptId, actionRegistry),
    ).rejects.toEqual(
      expect.objectContaining<Partial<ProviderEntityError>>({ code: "receipt_scope_mismatch" }),
    );

    let confirmedBeforeRemovalReceiptId = "";
    await db.transaction(async (tx) => {
      await lockAccountNotDeleting(tx, s.accountId);
      const context = await lockProviderBindingContext(tx, lockArgs());
      if (!context) throw new Error("fixture context missing");
      await recordProviderObservation(tx, context, {
        observationId: "provider-observation-replacement",
        bindingId: "provider-other-document-binding-replacement",
        documentRevisionId: "provider-engine-other-revision",
        providerRevisionToken: "rev-replacement",
        cause: "provider_change",
        providerActorExternalId: "U_PROVIDER_ACTOR",
        mappedUserId: s.userId,
        observedAt: new Date("2026-08-30T04:00:00Z"),
        availability: "available",
      });
      confirmedBeforeRemovalReceiptId = (
        await claimProviderAction(tx, context, {
          idempotencyKey: "provider-action-confirmed-before-removal",
          authorizingUserId: s.userId,
          taskId: s.taskId,
          providerOperation: "update_document",
          target: "canvas-other",
          preparedPayload: { title: "Confirm before removal" },
        })
      ).id;
    });
    actionOutcome = {
      kind: "confirmed",
      providerIdentity: "provider-action-before-removal",
      resultingProviderRevisionToken: "rev-replacement",
    };
    expect(
      await reconcileProviderAction(
        db,
        lockArgs(),
        confirmedBeforeRemovalReceiptId,
        actionRegistry,
      ),
    ).toMatchObject({ state: "confirmed" });

    let removedReceiptId = "";
    await db.transaction(async (tx) => {
      await lockAccountNotDeleting(tx, s.accountId);
      const context = await lockProviderBindingContext(tx, lockArgs());
      if (!context) throw new Error("fixture context missing");
      removedReceiptId = (
        await claimProviderAction(tx, context, {
          idempotencyKey: "provider-action-removed-after-io",
          authorizingUserId: s.userId,
          taskId: s.taskId,
          providerOperation: "update_document",
          target: "canvas-other",
          preparedPayload: { title: "Remove" },
        })
      ).id;
    });
    actionHook = () =>
      db.transaction(async (tx) => {
        await lockAccountNotDeleting(tx, s.accountId);
        const context = await lockProviderBindingContext(tx, lockArgs());
        if (!context) throw new Error("fixture context missing");
        const [entity] = await tx
          .select()
          .from(integrationEntities)
          .where(eq(integrationEntities.externalId, "canvas-other"));
        await setProviderEntityAvailability(tx, context, {
          entityId: must(entity, "action target").id,
          availability: "removed",
        });
      });
    await expect(
      reconcileProviderAction(db, lockArgs(), removedReceiptId, actionRegistry),
    ).rejects.toEqual(
      expect.objectContaining<Partial<ProviderEntityError>>({ code: "receipt_scope_mismatch" }),
    );
    await expect(
      reconcileProviderAction(db, lockArgs(), confirmedBeforeRemovalReceiptId, actionRegistry),
    ).rejects.toEqual(
      expect.objectContaining<Partial<ProviderEntityError>>({ code: "receipt_scope_mismatch" }),
    );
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
